"""Editing, retrying and de-duplicating items. Background tasks run before
TestClient returns, so the item is already enriched when each request ends."""
import main

URL = "https://example.com/article"


def save_link(api, user="alice", **fields):
    body = {"title": "My title", "url": URL, **fields}
    res = api.post("/bookmarks", json=body, headers={"X-Test-User": user})
    assert res.status_code == 200, res.text
    return get(api, res.json()["data"]["id"], user)


def upload(api, user="alice", name="report.txt", content=b"hello"):
    res = api.post("/documents/upload", files={"file": (name, content, "text/plain")},
                   headers={"X-Test-User": user})
    assert res.status_code == 200, res.text
    return get(api, res.json()["data"]["id"], user)


def get(api, item_id, user="alice"):
    return api.get(f"/bookmarks/{item_id}", headers={"X-Test-User": user}).json()


# ── Editing ──────────────────────────────────────────────────────────────────

def test_document_can_be_edited_without_a_url_or_an_ai_call(api, ai):
    doc = upload(api)
    calls = ai.calls
    res = api.put(f"/bookmarks/{doc['id']}",
                  json={"title": "Renamed", "url": None, "category": "Work", "tags": ["mine"]})
    assert res.status_code == 200, res.text
    after = get(api, doc["id"])
    assert (after["title"], after["category"], after["tags"]) == ("Renamed", "Work", ["mine"])
    assert after["status"] == "completed"
    assert ai.calls == calls


def test_document_ignores_a_url(api):
    doc = upload(api)
    api.put(f"/bookmarks/{doc['id']}", json={"title": "x", "url": URL})
    assert get(api, doc["id"])["url"] is None


def test_link_still_needs_a_url(api):
    link = save_link(api)
    assert api.put(f"/bookmarks/{link['id']}", json={"title": "x", "url": None}).status_code == 400
    assert get(api, link["id"])["url"] == URL


# ── Tags ─────────────────────────────────────────────────────────────────────

def test_ai_fills_in_tags_when_left_blank(api):
    assert save_link(api, tags=[])["tags"] == ["ai-tag"]


def test_tags_the_user_typed_win(api):
    assert save_link(api, tags=["mine"])["tags"] == ["mine"]


# ── Retry and re-analyze ─────────────────────────────────────────────────────

def test_failed_document_can_be_retried(api, ai):
    ai.extraction_error = "This file could not be read."
    doc = upload(api)
    assert doc["status"] == "failed"
    assert doc["error_reason"] == "This file could not be read."
    assert doc["summary"] is None  # not stuck on "AI is analyzing..."

    ai.extraction_error = None
    assert api.post(f"/bookmarks/{doc['id']}/reanalyze").status_code == 200
    after = get(api, doc["id"])
    assert after["status"] == "completed"
    assert after["error_reason"] is None
    assert after["category"] == "Tech"
    assert after["tags"] == ["ai-tag"]


def test_reanalyze_runs_the_ai_again_and_keeps_user_edits(api, ai):
    link = save_link(api, category="Reading", tags=["mine"])
    save_link(api)  # an identical item must not short-circuit the re-run
    calls = ai.calls
    assert api.post(f"/bookmarks/{link['id']}/reanalyze").status_code == 200
    after = get(api, link["id"])
    assert ai.calls == calls + 1
    assert after["key_insight"] == f"AI insight {ai.calls}"
    assert (after["title"], after["category"], after["tags"]) == ("My title", "Reading", ["mine"])


def test_failed_reanalyze_keeps_the_earlier_result(api, ai):
    link = save_link(api)
    ai.summary_error = "model unavailable"
    api.post(f"/bookmarks/{link['id']}/reanalyze")
    after = get(api, link["id"])
    assert after["status"] == "completed"
    assert after["summary"] == link["summary"]
    assert after["error_reason"]


def test_reanalyze_over_quota_keeps_the_earlier_result(api, monkeypatch):
    link = save_link(api)
    monkeypatch.setattr(main, "GEMINI_DAILY_QUOTA_PER_USER", 0)
    api.post(f"/bookmarks/{link['id']}/reanalyze")
    after = get(api, link["id"])
    assert after["status"] == "completed"
    assert "limit" in after["error_reason"]


def test_cannot_reanalyze_someone_elses_item(api):
    link = save_link(api)
    res = api.post(f"/bookmarks/{link['id']}/reanalyze", headers={"X-Test-User": "bob"})
    assert res.status_code == 404


# ── Dedupe ───────────────────────────────────────────────────────────────────

def test_dedupe_does_not_leak_another_users_edits(api, ai):
    doc = upload(api, "alice", name="alice-private-name.txt")
    api.put(f"/bookmarks/{doc['id']}",
            json={"title": "Secret project", "category": "Divorce", "tags": ["secret"]})
    calls = ai.calls

    copy = upload(api, "bob", name="bob.txt")
    assert ai.calls == calls, "identical content must still cost no AI calls"
    assert copy["status"] == "completed"
    assert copy["summary"] == doc["summary"]
    assert (copy["title"], copy["category"], copy["tags"]) == ("bob.txt", "Other", ["ai-tag"])


def test_tags_typed_while_saving_do_not_leak(api):
    save_link(api, "alice", tags=["secret"])
    assert save_link(api, "bob")["tags"] == ["ai-tag"]


def test_items_from_before_ai_tags_are_not_shared(api, ai, db):
    link = save_link(api, "alice")
    db.query(main.Bookmark).filter_by(id=link["id"]).update({"ai_tags": None})
    db.commit()
    calls = ai.calls
    save_link(api, "bob")
    assert ai.calls == calls + 1


def test_result_based_only_on_the_users_title_is_not_shared(api, ai):
    ai.text = ""  # the page could not be read
    save_link(api, "alice", title="Something private")
    calls = ai.calls
    save_link(api, "bob")
    assert ai.calls == calls + 1


def test_own_duplicate_keeps_own_edits(api, ai):
    save_link(api, category="Reading", tags=["mine"])
    calls = ai.calls
    copy = save_link(api)
    assert ai.calls == calls
    assert (copy["category"], copy["tags"]) == ("Reading", ["mine"])
