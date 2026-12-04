import re

import pytest
from fastapi.testclient import TestClient

from app import config, main

SERVICE_URL = "https://extract.example"


@pytest.fixture(autouse=True)
def bridge_home(tmp_path, monkeypatch):
    # Self-contained settings per test; the token goes to a file, never the OS keychain.
    monkeypatch.setenv("WORTKARTEN_HOME", str(tmp_path))
    config.reset_cache()
    yield tmp_path
    config.reset_cache()


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "DATA_DIR", tmp_path)
    monkeypatch.setattr(main, "DB_PATH", tmp_path / "test.sqlite3")
    config.save_access(SERVICE_URL, "test-token", "test-pc")
    with TestClient(main.app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000)) as test_client:
        yield test_client


def test_cloud_preview_skips_duplicates_then_adds_new_notes_once(client, monkeypatch):
    notes = {
        11: {
            "noteId": 11,
            "fields": {
                "German": {"value": "das Haus"},
                "English": {"value": "the house"},
                "French": {"value": ""},
                "WortkartenID": {"value": ""},
            },
        }
    }
    add_calls = []
    extraction_calls = []

    def fake_extract(image, filename, content_type, language_pair, card_type):
        extraction_calls.append((image, filename, content_type, language_pair, card_type))
        return "German\tEnglish\ndas Haus\tthe house\nder Baum\tthe tree\n"

    def fake_anki(action, params=None, **_kwargs):
        params = params or {}
        if action == "version":
            return 6
        if action == "deckNamesAndIds":
            return {"Study::English": 123}
        if action == "findNotes":
            query = params["query"]
            if 'WortkartenID:"' in query:
                stable_id = query.rsplit('WortkartenID:"', 1)[1].split('"', 1)[0]
                return [note_id for note_id, note in notes.items() if note["fields"]["WortkartenID"]["value"] == stable_id]
            if query.startswith('deck:"Study::English"'):
                return [11]
            return []
        if action == "notesInfo":
            return [notes[note_id] for note_id in params["notes"] if note_id in notes]
        if action == "modelNames":
            return []
        if action == "createModel":
            return None
        if action == "addNotes":
            add_calls.append(params["notes"])
            added_ids = []
            for offset, note in enumerate(params["notes"], start=70):
                note_id = offset
                notes[note_id] = {"noteId": note_id, "fields": {name: {"value": value} for name, value in note["fields"].items()}}
                added_ids.append(note_id)
            return added_ids
        if action == "sync":
            return None
        raise AssertionError(f"Unexpected AnkiConnect action: {action}")

    monkeypatch.setattr(main, "extract_tsv", fake_extract)
    monkeypatch.setattr(main, "anki_request", fake_anki)

    response = client.post(
        "/api/scans",
        data={"deck_name": "Study::English", "language_pair": "en-de", "consent": "true"},
        files={"image": ("page.png", b"ephemeral image bytes", "image/png")},
    )
    assert response.status_code == 200
    preview = response.json()
    assert extraction_calls == [(b"ephemeral image bytes", "page.png", "image/png", "en-de", "vocabulary")]
    assert [entry["duplicate"] for entry in preview["entries"]] == [True, False]
    assert preview["entries"][0]["duplicate_note_id"] == 11

    # Selecting a flagged duplicate skips that row; the new pair is still added.
    duplicate_id, new_entry_id = (entry["id"] for entry in preview["entries"])
    result = client.post(f"/api/batches/{preview['id']}/confirm", json={"entry_ids": [duplicate_id, new_entry_id]})
    assert result.status_code == 200
    assert result.json()["results"] == [
        {"id": duplicate_id, "status": "duplicate", "note_id": None},
        {"id": new_entry_id, "status": "added", "note_id": 70},
    ]
    assert len(add_calls) == 1
    assert add_calls[0][0]["deckName"] == "Study::English"
    assert add_calls[0][0]["fields"]["German"] == "der Baum"
    assert add_calls[0][0]["fields"]["English"] == "the tree"
    assert add_calls[0][0]["fields"]["WortkartenID"] == new_entry_id

    # Replaying a successful confirmation returns its saved result, not another add.
    repeated = client.post(f"/api/batches/{preview['id']}/confirm", json={"entry_ids": [new_entry_id]})
    assert repeated.status_code == 200
    assert len(add_calls) == 1


def test_scan_requires_explicit_cloud_consent(client, monkeypatch):
    def should_not_call(*_args, **_kwargs):
        raise AssertionError("Extraction was invoked without consent")

    monkeypatch.setattr(main, "extract_tsv", should_not_call)
    monkeypatch.setattr(main, "anki_request", lambda action, params=None: {"Default": 1} if action == "deckNamesAndIds" else 6)
    response = client.post(
        "/api/scans",
        data={"deck_name": "Default", "language_pair": "fr-de", "consent": "false"},
        files={"image": ("page.jpg", b"image", "image/jpeg")},
    )
    assert response.status_code == 400
    assert "Consent is required" in response.json()["detail"]


def test_tsv_requires_correct_language_columns(client):
    assert main.parse_tsv("German\tFrench\nder Kater\tle chat", "fr-de") == [("der Kater", "le chat")]
    with pytest.raises(Exception):
        main.parse_tsv("German\tFrench\nder Kater", "en-de")
    with pytest.raises(Exception):
        main.parse_tsv("German\tEnglish\nder Kater\t", "en-de")


def test_bridge_serves_embedded_phone_frontend(client):
    response = client.get("/")
    assert response.status_code == 200
    assert "Wortkarten" in response.text
    assert "/assets/" in response.text


def test_access_code_round_trips_and_rejects_garbage():
    code = config.encode_access_code("https://svc.example/extract", "abc123")
    assert code.startswith("wk1-")
    # Copy/paste may wrap the code; the /extract suffix is tolerated.
    assert config.decode_access_code(code[:10] + "\n " + code[10:]) == ("https://svc.example", "abc123")
    for bad in ("", "hello", "wk1-!!!", config.encode_access_code("ftp://svc.example", "t"),
                config.encode_access_code("http://svc.example", "t"), config.encode_access_code("https://svc.example", "")):
        with pytest.raises(ValueError):
            config.decode_access_code(bad)
    # Plain HTTP is allowed only for a service on this machine (development).
    assert config.decode_access_code(config.encode_access_code("http://127.0.0.1:8080", "t")) == ("http://127.0.0.1:8080", "t")


def test_settings_persist_and_token_stays_out_of_settings_file(bridge_home):
    config.save_access(SERVICE_URL, "secret-token", "lena-laptop")
    config.set_lan_access(True)
    config.reset_cache()
    settings = config.load_settings()
    assert (settings.extraction_url, settings.install_name, settings.lan_access, settings.token_storage) == (SERVICE_URL, "lena-laptop", True, "file")
    assert config.get_token() == "secret-token"
    assert "secret-token" not in (bridge_home / "config" / "settings.json").read_text(encoding="utf-8")


def test_token_uses_keyring_and_falls_back_to_file(bridge_home, monkeypatch):
    store = {}
    monkeypatch.setattr(config, "_use_keyring", lambda: True)
    monkeypatch.setattr(config.keyring, "set_password", lambda service, user, value: store.__setitem__((service, user), value))
    monkeypatch.setattr(config.keyring, "get_password", lambda service, user: store.get((service, user)))
    assert config.save_access(SERVICE_URL, "kr-token", "pc").token_storage == "keyring"
    assert config.get_token() == "kr-token"
    assert not (bridge_home / "config" / "token").exists()

    def no_backend(*_args):
        raise config.KeyringError("no backend")

    monkeypatch.setattr(config.keyring, "set_password", no_backend)
    monkeypatch.setattr(config.keyring, "get_password", no_backend)
    assert config.save_access(SERVICE_URL, "file-token", "pc").token_storage == "file"
    assert config.get_token() == "file-token"


def test_settings_can_only_be_changed_from_the_pc(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "DB_PATH", tmp_path / "test.sqlite3")
    monkeypatch.setattr(main, "check_access", lambda url, token: "lena-laptop")
    code = config.encode_access_code(SERVICE_URL, "new-token")
    config.set_lan_access(True)
    with TestClient(main.app, base_url="http://192.168.1.20:8000", client=("192.168.1.30", 5000)) as phone:
        assert phone.get("/api/settings").json()["configured"] is False
        assert phone.put("/api/settings", json={"access_code": code}).status_code == 403
        assert phone.put("/api/settings", json={"lan_access": False}).status_code == 403
    with TestClient(main.app, base_url="http://127.0.0.1:8000", client=("127.0.0.1", 5000)) as pc:
        assert pc.put("/api/settings", json={"access_code": "wk1-garbage"}).status_code == 422
        saved = pc.put("/api/settings", json={"access_code": code})
        assert saved.status_code == 200
        assert saved.json() == {"configured": True, "service_host": "extract.example", "install_name": "lena-laptop", "lan_access": True, "token_storage": "file"}
        assert "new-token" not in pc.get("/api/status").text
    assert config.get_token() == "new-token"


def test_phone_access_toggle_takes_effect_without_restart(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "DB_PATH", tmp_path / "test.sqlite3")
    monkeypatch.setattr(main, "anki_request", lambda *_args, **_kwargs: {})
    config.set_lan_access(False)
    with TestClient(main.app, base_url="http://192.168.1.20:8000", client=("192.168.1.30", 5000)) as phone, \
         TestClient(main.app, base_url="http://127.0.0.1:8000", client=("127.0.0.1", 5000)) as pc:
        assert phone.get("/api/decks").status_code == 403
        assert pc.get("/api/decks").status_code == 200
        assert pc.put("/api/settings", json={"lan_access": True}).status_code == 200
        assert phone.get("/api/decks").status_code == 200


def test_uncertain_add_reconciles_stable_note_without_readding(client, monkeypatch):
    saved_note = None
    add_count = 0

    def fake_extract(*_args):
        return "German\tEnglish\nder Hund\tthe dog\n"

    def fake_anki(action, params=None, **_kwargs):
        nonlocal saved_note, add_count
        params = params or {}
        if action == "deckNamesAndIds":
            return {"Default": 1}
        if action == "modelNames":
            return [main.MODEL_NAME]
        if action == "modelFieldNames":
            return main.MODEL_FIELDS
        if action == "findNotes":
            query = params["query"]
            if 'WortkartenID:"' in query and saved_note:
                stable_id = query.rsplit('WortkartenID:"', 1)[1].split('"', 1)[0]
                return [55] if saved_note["fields"]["WortkartenID"]["value"] == stable_id else []
            return []
        if action == "notesInfo":
            return [saved_note] if saved_note else []
        if action == "addNotes":
            add_count += 1
            note = params["notes"][0]
            saved_note = {"noteId": 55, "fields": {name: {"value": value} for name, value in note["fields"].items()}}
            raise main.HTTPException(status_code=503, detail="simulated lost response")
        if action == "sync":
            return None
        raise AssertionError(action)

    monkeypatch.setattr(main, "extract_tsv", fake_extract)
    monkeypatch.setattr(main, "anki_request", fake_anki)
    preview = client.post(
        "/api/scans",
        data={"deck_name": "Default", "language_pair": "en-de", "consent": "true"},
        files={"image": ("page.jpg", b"image", "image/jpeg")},
    ).json()
    entry_id = preview["entries"][0]["id"]

    first = client.post(f"/api/batches/{preview['id']}/confirm", json={"entry_ids": [entry_id]})
    assert first.status_code == 503
    retry = client.post(f"/api/batches/{preview['id']}/confirm", json={"entry_ids": [entry_id]})
    assert retry.status_code == 200, retry.text
    assert retry.json()["results"] == [{"id": entry_id, "status": "added", "note_id": 55}]
    assert add_count == 1


def test_state_changing_api_rejects_cross_site_browser_requests(client):
    cross_site = client.post(
        "/api/scans",
        data={"deck_name": "Default", "language_pair": "en-de", "consent": "true"},
        files={"image": ("page.png", b"image", "image/png")},
        headers={"Origin": "https://evil.example"},
    )
    assert cross_site.status_code == 403
    fetch_metadata = client.post(
        "/api/scans",
        data={"deck_name": "Default", "language_pair": "en-de", "consent": "true"},
        files={"image": ("page.png", b"image", "image/png")},
        headers={"Sec-Fetch-Site": "cross-site"},
    )
    assert fetch_metadata.status_code == 403
    same_host = client.post(
        "/api/scans",
        data={"deck_name": "Default", "language_pair": "en-de", "consent": "true"},
        files={"image": ("page.png", b"image", "image/png")},
        headers={"Origin": "http://127.0.0.1"},
    )
    assert same_host.status_code != 403


def test_parse_tsv_accepts_case_variant_and_bom_header():
    assert main.parse_tsv("german\tenglish\nder Baum\tthe tree\n", "en-de") == [("der Baum", "the tree")]
    assert main.parse_tsv("\ufeffGerman\tEnglish\nder Baum\tthe tree\n", "en-de") == [("der Baum", "the tree")]


def test_extraction_sends_configured_bearer_token(monkeypatch):
    captured = {}

    class FakeResponse:
        status_code = 200

        def raise_for_status(self):
            return None

        def json(self):
            return {"tsv": "German\tEnglish\nder Baum\tthe tree\n"}

    def fake_post(url, **kwargs):
        captured.clear()
        captured["url"] = url
        captured.update(kwargs)
        return FakeResponse()

    monkeypatch.setattr(main.httpx, "post", fake_post)
    with pytest.raises(main.HTTPException) as not_set_up:
        main.extract_tsv(b"image bytes", "page.png", "image/png", "en-de")
    assert not_set_up.value.status_code == 503
    config.save_access(SERVICE_URL, "secret-token", "pc")
    tsv = main.extract_tsv(b"image bytes", "page.png", "image/png", "en-de")
    assert tsv == "German\tEnglish\nder Baum\tthe tree\n"
    assert captured["url"] == f"{SERVICE_URL}/extract"
    assert captured["headers"] == {"Authorization": "Bearer secret-token"}
    assert captured["data"] == {"card_type": "vocabulary", "format": "tsv", "language_pair": "en-de"}
    main.extract_tsv(b"image bytes", "page.png", "image/png", "", "qa")
    assert captured["data"] == {"card_type": "qa", "format": "tsv"}


def test_extract_maps_cloud_rate_limit_and_auth_errors(monkeypatch):
    class FakeResponse:
        def __init__(self, status_code):
            self.status_code = status_code

        def raise_for_status(self):
            return None

        def json(self):
            return {}

    responses = []
    def fake_post(url, **kwargs):
        return responses.pop()

    config.save_access(SERVICE_URL, "secret-token", "pc")
    monkeypatch.setattr(main.httpx, "post", fake_post)

    responses.append(FakeResponse(429))
    try:
        main.extract_tsv(b"image", "page.png", "image/png", "en-de")
        raise AssertionError("expected HTTPException")
    except main.HTTPException as exc:
        assert exc.status_code == 429
        assert "rate-limiting" in exc.detail

    responses.append(FakeResponse(401))
    try:
        main.extract_tsv(b"image", "page.png", "image/png", "en-de")
        raise AssertionError("expected HTTPException")
    except main.HTTPException as exc:
        assert exc.status_code == 502
        assert "access code" in exc.detail


def make_fake_anki(notes, add_calls, created_models=None):
    """Minimal AnkiConnect stand-in with a single 'Default' deck. Only the
    vocabulary note type exists until createModel adds another."""
    models = {main.MODEL_NAME: main.MODEL_FIELDS}
    def fake_anki(action, params=None, **_kwargs):
        params = params or {}
        if action == "deckNamesAndIds":
            return {"Default": 1}
        if action == "modelNames":
            return list(models)
        if action == "modelFieldNames":
            return models[params["modelName"]]
        if action == "createModel":
            models[params["modelName"]] = params["inOrderFields"]
            if created_models is not None:
                created_models.append(params)
            return None
        if action == "findNotes":
            wanted = re.findall(r'WortkartenID:"([^"]+)"', params["query"])
            if wanted:
                return [nid for nid, note in notes.items() if note["fields"].get("WortkartenID", {}).get("value") in wanted]
            return list(notes)
        if action == "notesInfo":
            return [notes[nid] for nid in params["notes"] if nid in notes]
        if action == "addNotes":
            add_calls.append(params["notes"])
            added = []
            for note in params["notes"]:
                nid = 100 + len(notes)
                notes[nid] = {"noteId": nid, "fields": {name: {"value": value} for name, value in note["fields"].items()}}
                added.append(nid)
            return added
        if action == "sync":
            return None
        raise AssertionError(action)
    return fake_anki


def existing_note(note_id, german, english):
    return {"noteId": note_id, "fields": {"German": {"value": german}, "English": {"value": english}, "French": {"value": ""}, "WortkartenID": {"value": ""}}}


def scan(client, tsv, monkeypatch, card_type="vocabulary"):
    monkeypatch.setattr(main, "extract_tsv", lambda *_args: tsv)
    data = {"deck_name": "Default", "consent": "true", "card_type": card_type}
    if card_type == "vocabulary":
        data["language_pair"] = "en-de"
    response = client.post(
        "/api/scans",
        data=data,
        files={"image": ("page.jpg", b"image", "image/jpeg")},
    )
    assert response.status_code == 200, response.text
    return response.json()


def test_host_allowlist_blocks_dns_rebinding(client, monkeypatch):
    def anki_down(*_args, **_kwargs):
        raise main.HTTPException(status_code=503, detail="down")

    monkeypatch.setattr(main, "anki_request", anki_down)
    assert client.get("/api/status", headers={"Host": "evil.example"}).status_code == 400
    assert client.get("/api/status", headers={"Host": "192.168.1.5:8000"}).status_code == 200
    assert client.get("/api/status", headers={"Host": "localhost:8000"}).status_code == 200
    for host in ("127.0.0.1", "10.0.0.2", "172.20.1.1", "::1", "my-pc.local", "100.65.156.31"):
        assert main.allowed_host(host), host
    for host in ("", "8.8.8.8", "100.128.0.1", "evil.example", "127.0.0.1.nip.io"):
        assert not main.allowed_host(host), host


def test_confirm_allows_anki_first_field_duplicates_and_skips_new_pair_duplicates(client, monkeypatch):
    notes, add_calls = {}, []
    monkeypatch.setattr(main, "anki_request", make_fake_anki(notes, add_calls))
    preview = scan(client, "German\tEnglish\ndie Bank\tthe bench\nder Baum\tthe tree\n", monkeypatch)
    assert [entry["duplicate"] for entry in preview["entries"]] == [False, False]
    bench_id, tree_id = (entry["id"] for entry in preview["entries"])

    # "die Bank / the bench" appears in Anki between preview and confirm.
    notes[1] = existing_note(1, "die Bank", "the bench")
    result = client.post(f"/api/batches/{preview['id']}/confirm", json={"entry_ids": [bench_id, tree_id]})
    assert result.status_code == 200, result.text
    assert [row["status"] for row in result.json()["results"]] == ["duplicate", "added"]
    assert len(add_calls) == 1 and len(add_calls[0]) == 1
    assert add_calls[0][0]["options"] == {"allowDuplicate": True}
    batch = client.get(f"/api/batches/{preview['id']}").json()
    assert batch["entries"][0]["duplicate"] is True and batch["entries"][0]["duplicate_note_id"] == 1


def test_edit_recomputes_duplicate_flag(client, monkeypatch):
    notes, add_calls = {1: existing_note(1, "das Haus", "the house")}, []
    monkeypatch.setattr(main, "anki_request", make_fake_anki(notes, add_calls))
    preview = scan(client, "German\tEnglish\ndas Haus\tthe house\n", monkeypatch)
    entry = preview["entries"][0]
    assert entry["duplicate"] is True
    url = f"/api/batches/{preview['id']}/entries/{entry['id']}"

    edited = client.put(url, json={"german": "das Haus", "other": "the home"})
    assert edited.status_code == 200
    assert edited.json()["duplicate"] is False
    assert client.put(url, json={"german": "das Haus", "other": "the house"}).json()["duplicate"] is True
    assert client.put(url, json={"german": "  ", "other": "x"}).status_code == 422


def test_confirm_syncs_to_ankiweb_best_effort(client, monkeypatch):
    notes, add_calls, sync_calls = {}, [], []
    fake = make_fake_anki(notes, add_calls)
    sync_error = None

    def anki(action, params=None, **kw):
        if action == "sync":
            sync_calls.append(kw.get("timeout"))
            if sync_error:
                raise main.HTTPException(status_code=502, detail=sync_error)
            return None
        return fake(action, params, **kw)

    monkeypatch.setattr(main, "anki_request", anki)
    preview = scan(client, "German\tEnglish\ndas Haus\tthe house\nder Baum\tthe tree\n", monkeypatch)
    house, tree = (entry["id"] for entry in preview["entries"])
    url = f"/api/batches/{preview['id']}/confirm"
    result = client.post(url, json={"entry_ids": [house]}).json()
    assert result["sync"] == {"ok": True, "error": None} and len(sync_calls) == 1

    sync_error = "AnkiConnect error: auth not configured"
    result = client.post(url, json={"entry_ids": [tree]})
    assert result.status_code == 200
    assert result.json()["sync"] == {"ok": False, "error": sync_error}
    assert [row["status"] for row in result.json()["results"]] == ["added"]


def test_recheck_follows_changes_made_in_anki(client, monkeypatch):
    notes, add_calls = {1: existing_note(1, "das Haus", "the house")}, []
    fake = make_fake_anki(notes, add_calls)
    decks = {"Default": 1}
    monkeypatch.setattr(main, "anki_request", lambda action, params=None, **kw: dict(decks) if action == "deckNamesAndIds" else fake(action, params, **kw))
    preview = scan(client, "German\tEnglish\ndas Haus\tthe house\nder Baum\tthe tree\n", monkeypatch)
    assert [entry["duplicate"] for entry in preview["entries"]] == [True, False]
    url = f"/api/batches/{preview['id']}/recheck"

    # The existing note is deleted and another one added while reviewing.
    del notes[1]
    notes[2] = existing_note(2, "der Baum", "the tree")
    result = client.post(url).json()
    assert result["deck_available"] is True
    assert [entry["duplicate"] for entry in result["entries"]] == [False, True]

    # The deck itself is deleted: flags are kept, the deck is reported missing.
    del decks["Default"]
    result = client.post(url).json()
    assert result["deck_available"] is False
    assert [entry["duplicate"] for entry in result["entries"]] == [False, True]
    assert client.post("/api/batches/nope/recheck").status_code == 404


def test_create_deck_returns_the_name_anki_uses(client, monkeypatch):
    def fake_anki(action, params=None, **_kwargs):
        if action == "createDeck":
            return 7  # Anki matched the existing deck case-insensitively
        if action == "deckNamesAndIds":
            return {"Default": 1, "Spanish": 7}
        raise AssertionError(action)

    monkeypatch.setattr(main, "anki_request", fake_anki)
    assert client.post("/api/decks", json={"name": "spanish"}).json() == {"id": 7, "name": "Spanish"}


def test_anki_quote_escapes_search_syntax():
    assert main.anki_quote(r'a\b"c*d_e') == r'a\\b\"c\*d\_e'


QA_TSV = "Front\tBack\nWas ist Photosynthese?\tDie Umwandlung von Lichtenergie in chemische Energie.\nWann begann der Erste Weltkrieg?\t1914\n"


def test_textbook_page_makes_question_answer_notes(client, monkeypatch):
    notes, add_calls, created_models = {}, [], []
    monkeypatch.setattr(main, "anki_request", make_fake_anki(notes, add_calls, created_models))
    preview = scan(client, QA_TSV, monkeypatch, card_type="qa")
    assert preview["card_type"] == "qa" and preview["language_pair"] == ""
    assert [(entry["german"], entry["other"]) for entry in preview["entries"]] == [
        ("Was ist Photosynthese?", "Die Umwandlung von Lichtenergie in chemische Energie."),
        ("Wann begann der Erste Weltkrieg?", "1914"),
    ]
    ids = [entry["id"] for entry in preview["entries"]]

    result = client.post(f"/api/batches/{preview['id']}/confirm", json={"entry_ids": ids})
    assert result.status_code == 200, result.text
    assert [row["status"] for row in result.json()["results"]] == ["added", "added"]
    # The Q&A note type is created on first use, with a single question -> answer card.
    assert [model["modelName"] for model in created_models] == [main.QA_MODEL_NAME]
    assert created_models[0]["inOrderFields"] == ["Front", "Back", "WortkartenID"]
    assert len(created_models[0]["cardTemplates"]) == 1
    note = add_calls[0][0]
    assert note["modelName"] == main.QA_MODEL_NAME
    assert note["fields"] == {"Front": "Was ist Photosynthese?", "Back": "Die Umwandlung von Lichtenergie in chemische Energie.", "WortkartenID": ids[0]}
    assert note["tags"] == ["wortkarten", "qa"]
    assert client.get(f"/api/batches/{preview['id']}").json()["card_type"] == "qa"

    # Scanning the same page again flags the cards that are now in the deck.
    again = scan(client, QA_TSV, monkeypatch, card_type="qa")
    assert [entry["duplicate"] for entry in again["entries"]] == [True, True]


def test_qa_cells_may_be_longer_than_vocabulary_cells(client, monkeypatch):
    notes, add_calls = {}, []
    monkeypatch.setattr(main, "anki_request", make_fake_anki(notes, add_calls))
    long_answer = "a" * 450
    assert main.parse_tsv(f"Front\tBack\nQ?\t{long_answer}\n", "", "qa") == [("Q?", long_answer)]
    with pytest.raises(main.HTTPException):
        main.parse_tsv(f"Front\tBack\nQ?\t{'a' * 501}\n", "", "qa")
    with pytest.raises(main.HTTPException):
        main.parse_tsv(f"German\tEnglish\nder Baum\t{long_answer}\n", "en-de")
    # An old service answers a qa request with vocabulary columns.
    with pytest.raises(main.HTTPException) as wrong:
        main.parse_tsv("German\tEnglish\nder Baum\tthe tree\n", "", "qa")
    assert "textbook pages" in wrong.value.detail

    qa = scan(client, "Front\tBack\nQ?\tshort\n", monkeypatch, card_type="qa")
    vocab = scan(client, "German\tEnglish\nder Baum\tthe tree\n", monkeypatch)
    qa_url = f"/api/batches/{qa['id']}/entries/{qa['entries'][0]['id']}"
    vocab_url = f"/api/batches/{vocab['id']}/entries/{vocab['entries'][0]['id']}"
    assert client.put(qa_url, json={"german": "Q?", "other": long_answer}).status_code == 200
    assert client.put(vocab_url, json={"german": "der Baum", "other": long_answer}).status_code == 422


def test_vocabulary_scan_needs_a_language_pair(client, monkeypatch):
    monkeypatch.setattr(main, "extract_tsv", lambda *_args: "German\tEnglish\nder Baum\tthe tree\n")
    monkeypatch.setattr(main, "anki_request", make_fake_anki({}, []))
    response = client.post(
        "/api/scans",
        data={"deck_name": "Default", "consent": "true"},
        files={"image": ("page.jpg", b"image", "image/jpeg")},
    )
    assert response.status_code == 422


def test_old_service_rejecting_qa_gets_a_clear_error(monkeypatch):
    class FakeResponse:
        status_code = 422

    config.save_access(SERVICE_URL, "secret-token", "pc")
    monkeypatch.setattr(main.httpx, "post", lambda url, **kwargs: FakeResponse())
    with pytest.raises(main.HTTPException) as exc:
        main.extract_tsv(b"image", "page.png", "image/png", "", "qa")
    assert exc.value.status_code == 502
    assert "textbook pages" in exc.value.detail


def test_database_from_before_card_types_is_migrated(tmp_path, monkeypatch):
    import sqlite3

    db_path = tmp_path / "old.sqlite3"
    old = sqlite3.connect(db_path)
    old.execute(
        "CREATE TABLE bridge_batches (id TEXT PRIMARY KEY, deck_name TEXT NOT NULL, language_pair TEXT NOT NULL, "
        "status TEXT NOT NULL DEFAULT 'preview', consent_at TEXT NOT NULL, created_at TEXT NOT NULL)"
    )
    old.execute("INSERT INTO bridge_batches VALUES ('b1', 'Default', 'en-de', 'completed', 'now', 'now')")
    old.commit()
    old.close()
    monkeypatch.setattr(main, "DATA_DIR", tmp_path)
    monkeypatch.setattr(main, "DB_PATH", db_path)
    main.initialize_database()
    main.initialize_database()  # idempotent
    with main.connection() as db:
        assert db.execute("SELECT card_type FROM bridge_batches WHERE id = 'b1'").fetchone()["card_type"] == "vocabulary"
