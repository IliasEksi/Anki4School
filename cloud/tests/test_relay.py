from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

import relay
import service

PNG = ("page.png", b"fake image bytes", "image/png")
TSV = "German\tEnglish\nder Baum\tthe tree\nder Hund\tthe dog\n"


@pytest.fixture
def store(monkeypatch):
    fresh = relay.MemoryStore()
    monkeypatch.setattr(relay, "_store", fresh)
    return fresh


@pytest.fixture
def client(monkeypatch, tmp_path, store):
    tokens = tmp_path / "tokens"
    tokens.write_text("lena-laptop aaa111\nmax-pc bbb222\n", encoding="utf-8")
    monkeypatch.setattr(service, "TOKENS_FILE", str(tokens))
    monkeypatch.setattr(service, "_token_cache", None)
    monkeypatch.setattr(service, "ALLOW_UNAUTHENTICATED", False)
    monkeypatch.setattr(service, "call_provider", lambda *args: TSV)
    service._request_times.clear()
    with TestClient(service.app) as test_client:
        test_client.tokens_file = tokens
        yield test_client


def bearer(secret):
    return {"Authorization": f"Bearer {secret}"}


def pair(client, token="aaa111"):
    response = client.post("/api/sessions", headers=bearer(token))
    assert response.status_code == 200, response.text
    return response.json()


def upload(client, session, secret=None, data=None, headers=None):
    return client.post(
        f"/api/sessions/{session['session_id']}/scans",
        data=data if data is not None else {"card_type": "vocabulary", "language_pair": "en-de"},
        files={"image": PNG},
        headers=headers if headers is not None else bearer(secret or session["phone_secret"]),
    )


def inbox(client, session, secret=None):
    return client.get(f"/api/sessions/{session['session_id']}/scans", headers=bearer(secret or session["pc_secret"]))


def test_creating_a_session_needs_the_install_token(client, store):
    assert client.post("/api/sessions").status_code == 401
    assert client.post("/api/sessions", headers=bearer("nope")).status_code == 401
    session = pair(client)
    assert set(session) == {"session_id", "pc_secret", "phone_secret"}
    stored = store.get_session(session["session_id"])
    assert stored["install"] == "lena-laptop"
    # The secrets are derived from the session id with the server key, never stored.
    assert session["pc_secret"] not in str(stored) and session["phone_secret"] not in str(stored)
    assert session["pc_secret"] != session["phone_secret"]


def test_phone_scan_reaches_the_pc_inbox_until_acknowledged(client):
    session = pair(client)
    response = upload(client, session)
    assert response.status_code == 200
    assert response.json()["rows"] == 2
    scan_id = response.json()["scan_id"]

    listed = inbox(client, session).json()
    assert [scan["id"] for scan in listed["scans"]] == [scan_id]
    scan = listed["scans"][0]
    assert scan["tsv"] == TSV and scan["card_type"] == "vocabulary" and scan["language_pair"] == "en-de"
    assert listed["phone_seen_at"]

    ack = client.delete(f"/api/sessions/{session['session_id']}/scans/{scan_id}", headers=bearer(session["pc_secret"]))
    assert ack.status_code == 200
    assert inbox(client, session).json()["scans"] == []


def test_textbook_scan_keeps_its_language_pair(client, monkeypatch):
    answer = '{"page": {"language": "ru", "kind": "word_list"}, "cards": [{"german": "Milch", "russian": "молоко"}]}'
    monkeypatch.setattr(service, "call_provider", lambda *args: answer)
    session = pair(client)
    response = upload(client, session, data={"card_type": "textbook", "language_pair": "ru-de", "instructions": "only nouns"})
    assert response.status_code == 200 and response.json()["page_kind"] == "word_list"
    scan = inbox(client, session).json()["scans"][0]
    # The detected page kind is relayed; the instruction is not stored.
    assert scan["page_kind"] == "word_list" and "instructions" not in scan
    assert scan["card_type"] == "textbook" and scan["language_pair"] == "ru-de" and scan["tsv"] == "German\tRussian\nMilch\tмолоко\n"
    assert upload(client, session, data={"card_type": "qa", "language_pair": "en-de"}).status_code == 422


def test_secrets_are_not_interchangeable(client):
    session = pair(client)
    other = pair(client, "bbb222")
    # The PC secret cannot upload, the phone secret cannot read the inbox...
    assert upload(client, session, secret=session["pc_secret"]).status_code == 401
    assert inbox(client, session, secret=session["phone_secret"]).status_code == 401
    # ...the install token is not a session secret...
    assert inbox(client, session, secret="aaa111").status_code == 401
    # ...and one session's secret does not open another session.
    assert inbox(client, session, secret=other["pc_secret"]).status_code == 401
    assert upload(client, session, headers={}).status_code == 401
    assert client.get("/api/sessions/not-a-session/scans", headers=bearer(session["pc_secret"])).status_code == 401


def test_revoking_the_install_ends_its_sessions(client, monkeypatch):
    session = pair(client)
    assert inbox(client, session).status_code == 200
    client.tokens_file.write_text("max-pc bbb222\n", encoding="utf-8")
    monkeypatch.setattr(service, "_token_cache", None)
    response = inbox(client, session)
    assert response.status_code == 401 and "revoked" in response.json()["detail"]
    assert upload(client, session).status_code == 401


def test_expired_sessions_and_scans_are_ignored(client, store):
    session = pair(client)
    scan_id = upload(client, session).json()["scan_id"]
    store._scans[session["session_id"]][scan_id]["expires_at"] -= relay.SCAN_LIFETIME + timedelta(seconds=1)
    assert inbox(client, session).json()["scans"] == []
    store._sessions[session["session_id"]]["expires_at"] = relay.utcnow() - timedelta(seconds=1)
    assert inbox(client, session).status_code == 401


def test_polls_do_not_rewrite_the_session_every_time(client, store, monkeypatch):
    session = pair(client)
    writes = []
    original = store.update_session
    monkeypatch.setattr(store, "update_session", lambda *args: writes.append(args) or original(*args))
    for _ in range(3):
        assert inbox(client, session).status_code == 200
    assert writes == []  # pc_seen_at was set when the session was created


def test_phone_status_reports_the_pc(client):
    session = pair(client)
    response = client.get(f"/api/sessions/{session['session_id']}/status", headers=bearer(session["phone_secret"]))
    assert response.status_code == 200
    assert response.json()["pc_seen_at"] and response.json()["install"] == "lena-laptop"


def test_upload_is_checked_before_the_body_is_read(client, monkeypatch):
    called = []
    monkeypatch.setattr(service, "call_provider", lambda *args: called.append(args) or TSV)
    session = pair(client)
    path = f"/api/sessions/{session['session_id']}/scans"
    oversized = {"Content-Length": str(service.MAX_BODY_BYTES + 1)}
    assert client.post(path, content=b"x", headers={**oversized, **bearer(session["phone_secret"])}).status_code == 413
    assert client.post(path, content=b"x", headers=bearer("wrong")).status_code == 401
    assert called == []


def test_uploads_count_against_the_install_rate_limit(client, monkeypatch):
    session = pair(client)
    service._request_times.clear()
    monkeypatch.setattr(service, "RATE_LIMIT_PER_MINUTE", 1)
    assert upload(client, session).status_code == 200
    assert upload(client, session).status_code == 429


def test_pending_scans_are_capped(client, monkeypatch):
    monkeypatch.setattr(relay, "MAX_PENDING_SCANS", 2)
    session = pair(client)
    assert upload(client, session).status_code == 200
    assert upload(client, session).status_code == 200
    assert upload(client, session).status_code == 429


def test_bad_uploads_store_nothing(client):
    session = pair(client)
    assert upload(client, session, data={"card_type": "vocabulary", "language_pair": "de-es"}).status_code == 422
    assert inbox(client, session).json()["scans"] == []


def test_wrong_or_made_up_secrets_never_read_the_store(client, store, monkeypatch):
    session = pair(client)
    reads = []
    original = store.get_session
    monkeypatch.setattr(store, "get_session", lambda session_id: reads.append(session_id) or original(session_id))
    attempts = [
        (session["session_id"], "guess"),                    # real session, wrong secret
        (session["session_id"], session["phone_secret"]),   # the other role's secret
        ("0" * 32, session["pc_secret"]),                    # made-up session
    ]
    for session_id, secret in attempts:
        assert client.get(f"/api/sessions/{session_id}/scans", headers=bearer(secret)).status_code == 401
    assert reads == []
    assert inbox(client, session).status_code == 200
    assert reads == [session["session_id"]]


def test_secrets_depend_on_the_signing_key(client, monkeypatch):
    session = pair(client)
    assert inbox(client, session).status_code == 200
    monkeypatch.setattr(relay, "_signing_key", b"k" * 32)  # the key was changed
    assert inbox(client, session).status_code == 401


def test_cloud_run_without_a_signing_key_refuses_to_pair(client, monkeypatch):
    monkeypatch.setattr(relay, "_signing_key", None)
    monkeypatch.delenv("RELAY_SIGNING_KEY", raising=False)
    monkeypatch.setenv("K_SERVICE", "wortkarten-extraction")
    response = client.post("/api/sessions", headers=bearer("aaa111"))
    assert response.status_code == 503 and "RELAY_SIGNING_KEY" in response.json()["detail"]


def test_a_session_has_a_call_budget(client, monkeypatch):
    monkeypatch.setattr(service, "RELAY_CALLS_PER_MINUTE", 3)
    session = pair(client)
    other = pair(client, "bbb222")
    for _ in range(3):
        assert inbox(client, session).status_code == 200
    assert inbox(client, session).status_code == 429
    status = client.get(f"/api/sessions/{session['session_id']}/status", headers=bearer(session["phone_secret"]))
    assert status.status_code == 429
    assert inbox(client, other).status_code == 200


def test_an_install_keeps_a_bounded_number_of_sessions(client, store, monkeypatch):
    monkeypatch.setattr(relay, "MAX_SESSIONS_PER_INSTALL", 2)
    first = pair(client)
    second = pair(client)
    other_install = pair(client, "bbb222")
    # Using the first session makes the second the least recently used.
    store._sessions[second["session_id"]]["expires_at"] -= timedelta(days=1)
    third = pair(client)
    assert inbox(client, second).status_code == 401
    assert inbox(client, first).status_code == 200
    assert inbox(client, third).status_code == 200
    assert inbox(client, other_install).status_code == 200
    assert len(store.list_sessions("lena-laptop")) == 2


@pytest.fixture
def site(monkeypatch, tmp_path):
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("<!doctype html><div id=root></div>", encoding="utf-8")
    (tmp_path / "assets" / "app-123.js").write_text("console.log(1)", encoding="utf-8")
    (tmp_path.parent / "secret.txt").write_text("nope", encoding="utf-8")
    monkeypatch.setattr(service, "FRONTEND_DIST", tmp_path.resolve())
    return tmp_path


def test_website_serves_the_app_for_client_routes(client, site):
    for path in ("/", "/phone"):
        response = client.get(path)
        assert response.status_code == 200 and "root" in response.text
        assert response.headers["cache-control"] == "no-cache"
        assert "connect-src 'self' http://127.0.0.1:8765" in response.headers["content-security-policy"]
        assert response.headers["referrer-policy"] == "no-referrer"
    asset = client.get("/assets/app-123.js")
    assert asset.status_code == 200 and "immutable" in asset.headers["cache-control"]
    assert client.get("/api/nothing").status_code == 404
    assert client.get("/health").json() == {"status": "ok"}
    assert "nope" not in client.get("/../secret.txt").text
    assert "nope" not in client.get("/%2e%2e/secret.txt").text


def test_multi_page_scan_keeps_its_page_count(client):
    session = pair(client)
    response = client.post(
        f"/api/sessions/{session['session_id']}/scans",
        data={"card_type": "vocabulary", "language_pair": "en-de"},
        files=[("image", PNG), ("image", PNG)],
        headers=bearer(session["phone_secret"]),
    )
    assert response.status_code == 200 and response.json()["pages"] == 2
    assert inbox(client, session).json()["scans"][0]["pages"] == 2
    upload(client, session)
    assert [scan["pages"] for scan in inbox(client, session).json()["scans"]] == [2, 1]
