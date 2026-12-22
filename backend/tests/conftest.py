"""Test setup: a throwaway SQLite database and fake AI and storage.

The environment is set before the app is imported. load_dotenv() never overrides
variables that already exist, so tests can't reach the real database or Gemini.
"""
import os
import pathlib
import sys
import tempfile

_db_file = pathlib.Path(tempfile.mkdtemp(prefix="vault-tests-")) / "test.db"
os.environ.update({
    "DATABASE_URL": f"sqlite:///{_db_file.as_posix()}",
    "GEMINI_API_KEY": "test-key",
    "CLERK_BYPASS_VERIFICATION": "true",
    "ENVIRONMENT": "test",
    "STORAGE_ENDPOINT": "http://storage.invalid",
    "STORAGE_BUCKET": "test",
    "STORAGE_ACCESS_KEY": "test",
    "STORAGE_SECRET_KEY": "test",
})
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import pytest
from fastapi import Header
from fastapi.testclient import TestClient

import main
from auth import get_current_user
from database import Base, SessionLocal, engine
from extractors import ExtractionError
from extractors.base import ExtractedContent

assert engine.url.get_backend_name() == "sqlite", "tests must never use the real database"


class FakeAI:
    """Stands in for text extraction and Gemini, and counts summary calls."""

    def __init__(self):
        self.calls = 0
        self.text = "Some page text."
        self.extraction_error = None
        self.summary_error = None
        self.answer = ["Indexes ", "speed up reads [1]."]  # chat answer, in pieces
        self.answer_error_after = None  # fail once this many pieces are sent
        self.prompts = []

    def extract(self, *args):
        if self.extraction_error:
            raise ExtractionError(self.extraction_error)
        return ExtractedContent(title="Extracted title", text=self.text)

    async def extract_url(self, url):
        return self.extract()

    async def summarize(self, *args):
        self.calls += 1
        if self.summary_error:
            raise RuntimeError(self.summary_error)
        return {
            "summary": f"AI summary {self.calls}",
            "key_insight": f"AI insight {self.calls}",
            "category": "Tech",
            "tags": ["ai-tag"],
        }


@pytest.fixture
def ai(monkeypatch):
    fake = FakeAI()

    async def embed_texts(texts):
        return [[0.1] * 768 for _ in texts]

    class Models:
        async def embed_content(self, **kwargs):
            embedding = type("Embedding", (), {"values": [0.1] * 768})
            return type("Response", (), {"embeddings": [embedding]})

        async def generate_content(self, contents, **kwargs):
            fake.prompts.append(contents)
            return type("Response", (), {"text": "".join(fake.answer)})

        async def generate_content_stream(self, contents, **kwargs):
            fake.prompts.append(contents)

            async def pieces():
                for i, text in enumerate(fake.answer):
                    if i == fake.answer_error_after:
                        raise RuntimeError("model unavailable")
                    yield type("Part", (), {"text": text})
            return pieces()

    monkeypatch.setattr(main, "extract_url", fake.extract_url)
    monkeypatch.setattr(main, "extract_file", fake.extract)
    monkeypatch.setattr(main, "generate_summary", fake.summarize)
    monkeypatch.setattr(main, "embed_texts", embed_texts)
    monkeypatch.setattr(main, "client", type("Client", (), {"aio": type("Aio", (), {"models": Models()})}))
    monkeypatch.setattr(main.storage, "put_object", lambda *args: None)
    monkeypatch.setattr(main.storage, "get_object", lambda key: b"file bytes")
    return fake


@pytest.fixture
def db():
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    session = SessionLocal()
    yield session
    session.close()


@pytest.fixture
def api(db, ai):
    """API client. The X-Test-User header picks who is calling (default alice)."""
    main.app.dependency_overrides[get_current_user] = _test_user
    main.limiter.enabled = False
    yield TestClient(main.app)
    main.limiter.enabled = True
    main.app.dependency_overrides.clear()


def _test_user(x_test_user: str = Header(default="alice")) -> str:
    return x_test_user
