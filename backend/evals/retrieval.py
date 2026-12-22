"""How often does chat find the passage that answers a question?

    python evals/retrieval.py             retrieval only
    python evals/retrieval.py --answers   also write and check the answers

The documents are the Next.js docs that ship with the frontend's `next` package
(run `npm ci` there first): every "getting started" page, and every top-level
guide under 20 KB. Many cover neighbouring topics, so the right passage has
close rivals.

The questions were written from sentences a seeded script picked at random, one
per document, before anything was measured. A passage counts as right only if it
contains the sentence its question came from (`evidence`). Another passage may
also answer the question, so the scores lean low.

Chunking, embedding, limits and prompt building are the app's own code. Ranking
is an exact cosine search in memory: production runs the same query in pgvector,
whose index is approximate. No database is touched. Vectors are cached in
evals/.cache, so only the first run spends embedding quota.
"""
import argparse
import asyncio
import hashlib
import json
import math
import os
import pathlib
import re
import sys
from collections import Counter
from datetime import datetime, timezone

HERE = pathlib.Path(__file__).resolve().parent
DOCS = HERE.parents[1] / "frontend/node_modules/next/dist/docs/app"
CACHE = HERE / ".cache" / "vectors.json"

os.environ["DATABASE_URL"] = "sqlite://"  # set before the app loads .env: never the real one
sys.path.insert(0, str(HERE.parent))
sys.stdout.reconfigure(encoding="utf-8")

import numpy as np
from google.genai import types

import chunking
import main
from extractors import SourceType, extract_file
from models.bookmark import Bookmark
from models.chunk import Chunk

REFUSAL = re.compile(r"(could ?n.t|could not|cannot|can.t|unable to) (find|be found|answer)|"
                     r"(does|do) ?n[o’']t (contain|mention|include|provide)|no information", re.I)


def load_chunks() -> list[tuple[Chunk, Bookmark]]:
    guides = [p for p in (DOCS / "guides").glob("*.md") if p.stat().st_size < 20_000]
    paths = sorted(p for p in [*(DOCS / "getting-started").glob("*.md"), *guides] if p.name != "index.md")
    if not paths:
        sys.exit(f"No documents in {DOCS}. Run `npm ci` in frontend first.")
    pairs = []
    for doc_id, path in enumerate(paths, 1):
        name = f"{path.parent.name}/{path.name}"
        doc = Bookmark(id=doc_id, title=name, summary="", category="Docs", status="completed", tags=[],
                       source_type="md", file_name=name, is_archived=False, created_at=datetime.now(timezone.utc))
        text = extract_file(SourceType.MD, path.read_bytes(), path.name).text
        pairs += [(Chunk(content=c.content, chunk_index=c.index), doc) for c in chunking.chunk_text(text)[0]]
    return pairs


async def embed(texts: list[str]) -> np.ndarray:
    """One unit-length row per text."""
    cache = json.loads(CACHE.read_text()) if CACHE.exists() else {}
    keys = [hashlib.sha256(t.encode()).hexdigest() for t in texts]
    missing = list({k: t for k, t in zip(keys, texts) if k not in cache}.items())
    CACHE.parent.mkdir(exist_ok=True)
    for start in range(0, len(missing), 20):
        batch = missing[start:start + 20]
        vectors = await main.embed_texts([t for _, t in batch])
        cache.update({k: v for (k, _), v in zip(batch, vectors) if v})
        CACHE.write_text(json.dumps(cache))
        if None in vectors:
            sys.exit(f"Embedding quota ran out with {len(missing) - start} texts left. Run this again later to continue.")
    rows = np.array([cache[k] for k in keys])
    return rows / np.linalg.norm(rows, axis=1, keepdims=True)


def keyword_ranking(question: str, passages: list[str]) -> list[int]:
    """BM25, the standard keyword search, to compare against."""
    split = lambda text: re.findall(r"[a-z0-9]+", text.lower())
    counts = [Counter(split(p)) for p in passages]
    lengths = [sum(c.values()) for c in counts]
    average = sum(lengths) / len(lengths)
    scores = [0.0] * len(passages)
    for word in set(split(question)):
        containing = sum(word in c for c in counts)
        idf = math.log(1 + (len(passages) - containing + 0.5) / (containing + 0.5))
        for i, c in enumerate(counts):
            scores[i] += idf * c[word] * 2.5 / (c[word] + 1.5 * (0.25 + 0.75 * lengths[i] / average))
    return sorted(range(len(passages)), key=lambda i: -scores[i])


def squash(text: str) -> str:
    return " ".join(text.split())


def report(label: str, ranks: list[int | None]):
    found = lambda k: sum(r is not None and r <= k for r in ranks)
    parts = [f"top {k}: {found(k)}/{len(ranks)} ({found(k) / len(ranks):.0%})" for k in (1, 3, main.CHAT_CHUNK_TOP_K)]
    print(f"  {label:<18}{'   '.join(parts)}")


async def write_answer(question: str, context: str) -> str:
    contents, config = main.build_chat_prompt(question, context, [])
    for attempt in range(4):
        try:
            return (await main.client.aio.models.generate_content(
                model=main.CHAT_MODEL, contents=contents, config=config)).text or ""
        except Exception:
            if attempt == 3:
                raise
            await asyncio.sleep(15)


async def run(with_answers: bool):
    questions = json.loads((HERE / "questions.json").read_text(encoding="utf-8"))
    answerable, unanswerable = questions["answerable"], questions["unanswerable"]
    pairs = load_chunks()
    passages = [chunk.content for chunk, _ in pairs]
    normalized = [squash(p) for p in passages]
    for q in answerable:
        if not any(q["evidence"] in p and doc.title == q["document"] for p, (_, doc) in zip(normalized, pairs)):
            sys.exit(f"The docs have changed: evidence not found for {q['question']!r}")

    asked = [q["question"] for q in answerable] + unanswerable
    vectors = await embed(passages + asked)
    distances = 1 - vectors[len(passages):] @ vectors[:len(passages)].T

    def retrieve(row: int) -> list[int]:
        """What find_relevant_chunks returns: the closest few within the limit."""
        order = np.argsort(distances[row])[:main.CHAT_CHUNK_TOP_K]
        return [int(i) for i in order if distances[row][i] < main.CHAT_CHUNK_DISTANCE]

    def rank_of(q: dict, order: list[int]) -> int | None:
        return next((n for n, i in enumerate(order, 1) if q["evidence"] in normalized[i]), None)

    print(f"\n{len({doc.id for _, doc in pairs})} documents, {len(passages)} passages, {len(answerable)} questions\n")
    ranks = [rank_of(q, retrieve(n)) for n, q in enumerate(answerable)]
    contexts = [main.build_chat_context([pairs[i] for i in retrieve(n)])[0] for n in range(len(asked))]
    print("Right passage found in")
    report("semantic (ours)", ranks)
    report("keyword (BM25)", [rank_of(q, keyword_ranking(q["question"], passages)) for q in answerable])
    in_prompt = [q["evidence"] in squash(c) for q, c in zip(answerable, contexts)]
    print(f"\nRight passage reached the model: {sum(in_prompt)}/{len(in_prompt)} ({sum(in_prompt) / len(in_prompt):.0%})")
    for q, rank, reached in zip(answerable, ranks, in_prompt):
        if not reached:
            print(f"  missed (rank {rank or 'none'}): {q['question']}")
    nothing = sum(not retrieve(len(answerable) + n) for n in range(len(unanswerable)))
    print(f"\nQuestions with no answer in the docs: {nothing}/{len(unanswerable)} retrieved nothing")

    if with_answers:
        limit = asyncio.Semaphore(5)

        async def answer(n: int) -> str:
            async with limit:
                return await write_answer(asked[n], contexts[n]) if contexts[n] else "I couldn't find that."

        answers = await asyncio.gather(*map(answer, range(len(asked))))
        right = [any(m in a.lower() for m in q["answer_mentions"]) and not REFUSAL.search(a[:200])
                 for q, a in zip(answerable, answers)]
        refused = [bool(REFUSAL.search(a)) for a in answers[len(answerable):]]
        print(f"\nAnswer has the key fact: {sum(right)}/{len(right)} ({sum(right) / len(right):.0%})")
        for q, a, ok in zip(answerable, answers, right):
            if not ok:
                print(f"  {q['question']}\n    -> {squash(a)[:220]}")
        print(f"Admitted not knowing: {sum(refused)}/{len(refused)}")
        for q, a, ok in zip(unanswerable, answers[len(answerable):], refused):
            if not ok:
                print(f"  {q}\n    -> {squash(a)[:220]}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--answers", action="store_true", help="also generate and check answers (one AI call each)")
    asyncio.run(run(parser.parse_args().answers))
