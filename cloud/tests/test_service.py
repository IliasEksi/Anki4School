import logging
import json

import pytest
from fastapi.testclient import TestClient

import service

PNG = ("page.png", b"fake image bytes", "image/png")


@pytest.fixture
def client(monkeypatch, tmp_path):
    # No mounted token file: the single EXTRACTION_API_KEY fallback applies.
    monkeypatch.setattr(service, "TOKENS_FILE", str(tmp_path / "missing-tokens"))
    monkeypatch.setattr(service, "_token_cache", None)
    monkeypatch.setattr(service, "API_KEY", "test-key")
    monkeypatch.setattr(service, "ALLOW_UNAUTHENTICATED", False)
    service._request_times.clear()
    with TestClient(service.app) as test_client:
        yield test_client


def post_scan(client, data=None, files=None, headers="default"):
    if headers == "default":
        headers = {"Authorization": "Bearer test-key"}
    return client.post(
        "/extract",
        data=data if data is not None else {"language_pair": "en-de", "format": "tsv"},
        files=files if files is not None else {"image": PNG},
        headers=headers,
    )


def test_health_needs_no_auth(client):
    assert client.get("/health").status_code == 200


def test_extract_returns_sanitized_tsv(client, monkeypatch):
    seen = {}

    def fake_provider(images, prompt, schema):
        [(image, content_type)] = images
        seen.update(image=image, content_type=content_type, prompt=prompt, schema=schema)
        return '{"cards": [{"german": "der Baum", "english": "the tree"}, {"german": "der Hund", "english": "the dog"}]}'

    monkeypatch.setattr(service, "call_provider", fake_provider)
    # No card_type field, as sent by bridges that predate it: the model decides.
    response = post_scan(client)
    assert response.status_code == 200
    assert response.json() == {"tsv": "German\tEnglish\nder Baum\tthe tree\nder Hund\tthe dog\n", "rows_dropped": 0, "page_kind": None}
    assert seen == {
        "image": b"fake image bytes",
        "content_type": "image/png",
        "prompt": service.build_prompt("auto", "en-de"),
        "schema": service.card_schema("auto", "en-de"),
    }


def test_extract_textbook_page_for_russian_into_english(client, monkeypatch):
    seen = {}

    def fake_provider(images, prompt, schema):
        seen.update(prompt=prompt, schema=schema)
        cards = [
            # A line break inside a JSON value becomes a space, not a broken row.
            {"english": "to do,\nto make", "russian": "делать / сделать"},
            {"english": "milk", "russian": "x" * 301},
        ]
        return json.dumps({"page": {"language": "ru", "kind": "textbook"}, "cards": cards})

    monkeypatch.setattr(service, "call_provider", fake_provider)
    response = post_scan(client, data={"card_type": "textbook", "language_pair": "ru-en", "format": "tsv"})
    assert response.status_code == 200
    assert response.json() == {"tsv": "English\tRussian\nto do, to make\tделать / сделать\n", "rows_dropped": 1, "page_kind": "textbook"}
    assert seen["prompt"] == service.build_prompt("textbook", "ru-en")
    assert "learning Russian" in seen["prompt"] and "dictionary form" in seen["prompt"]
    assert service.CARD_TYPE_HINTS["textbook"] in seen["prompt"]
    assert "aspect pair" in seen["prompt"]
    assert list(seen["schema"]["properties"]["cards"]["items"]["properties"]) == ["english", "russian"]


@pytest.mark.parametrize(
    "pair, columns",
    [("en-de", ("German", "English")), ("fr-de", ("German", "French")), ("ru-de", ("German", "Russian")),
     ("fr-en", ("English", "French")), ("ru-en", ("English", "Russian")), ("de-en", ("English", "German")),
     ("es-de", ("German", "Spanish")), ("pl-en", ("English", "Polish"))],
)
def test_every_pair_has_translation_then_learned_columns(pair, columns):
    for card_type in service.CARD_TYPES:
        assert service.card_columns(card_type, pair) == columns
        assert service.card_keys(card_type, pair) == tuple(column.lower() for column in columns)
        assert columns[0] in service.build_prompt(card_type, pair) and columns[1] in service.build_prompt(card_type, pair)


def test_extract_adds_missing_header_and_normalizes_crlf(client, monkeypatch):
    monkeypatch.setattr(service, "call_provider", lambda *args: "der Baum\tthe tree\r\nder Hund\tthe dog\r\n")
    response = post_scan(client, data={"language_pair": "fr-de", "format": "tsv"})
    assert response.status_code == 200
    assert response.json() == {"tsv": "German\tFrench\nder Baum\tthe tree\nder Hund\tthe dog\n", "rows_dropped": 0, "page_kind": None}


def test_extract_requires_bearer_token(client, monkeypatch):
    monkeypatch.setattr(service, "call_provider", lambda *args: "German\tEnglish\nder Baum\tthe tree\n")
    assert post_scan(client, headers={}).status_code == 401
    assert post_scan(client, headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert post_scan(client, headers={"Authorization": "Basic dGVzdA=="}).status_code == 401


def test_extract_without_configured_key_is_unavailable(client, monkeypatch):
    monkeypatch.setattr(service, "API_KEY", "")
    monkeypatch.setattr(service, "call_provider", lambda *args: "German\tEnglish\nder Baum\tthe tree\n")
    assert post_scan(client).status_code == 503
    monkeypatch.setattr(service, "ALLOW_UNAUTHENTICATED", True)
    assert post_scan(client, headers={}).status_code == 200


def test_extract_rejects_bad_inputs(client, monkeypatch):
    called = []

    def fake_provider(*args):
        called.append(args)
        return "German\tEnglish\nder Baum\tthe tree\n"

    monkeypatch.setattr(service, "call_provider", fake_provider)
    assert post_scan(client, data={"language_pair": "en-de", "format": "csv"}).status_code == 422
    assert post_scan(client, data={"language_pair": "de-es", "format": "tsv"}).status_code == 422
    assert post_scan(client, data={"card_type": "vocabulary", "format": "tsv"}).status_code == 422
    assert post_scan(client, data={"card_type": "cloze", "format": "tsv"}).status_code == 422
    # The old Q&A card type is gone; an English-English pair makes no cards.
    assert post_scan(client, data={"card_type": "qa", "language_pair": "en-de", "format": "tsv"}).status_code == 422
    assert post_scan(client, data={"card_type": "textbook", "language_pair": "en-en", "format": "tsv"}).status_code == 422
    assert post_scan(client, data={"card_type": "textbook", "format": "tsv"}).status_code == 422
    assert post_scan(client, files={"image": ("page.txt", b"text", "text/plain")}).status_code == 415
    assert post_scan(client, files={"image": ("big.png", b"x" * (service.MAX_IMAGE_BYTES + 1), "image/png")}).status_code == 413
    assert called == []


def test_extract_maps_provider_failures_to_502(client, monkeypatch):
    monkeypatch.setattr(service, "call_provider", lambda *args: (_ for _ in ()).throw(RuntimeError("provider down")))
    assert post_scan(client).status_code == 502
    monkeypatch.setattr(service, "call_provider", lambda *args: "   \n  ")
    assert post_scan(client).status_code == 502
    monkeypatch.setattr(service, "call_provider", lambda *args: "only one column\n")
    assert post_scan(client).status_code == 502


def test_sanitize_tsv_keeps_valid_rows_and_drops_junk():
    raw = "German\tEnglish\nder Baum\tthe tree\nbad row with three\tcells\there\n\t\nzu lang\t" + "x" * 301 + "\n"
    assert service.sanitize_tsv(raw, ("German", "English")) == ("German\tEnglish\nder Baum\tthe tree\n", 2)


def test_json_cards_use_named_sides_and_drop_incomplete_cards():
    raw = '```json\n{"cards": [{"french": "le chien", "german": "der Hund"}, {"german": "die Katze", "french": ""}, "junk"]}\n```'
    assert service.model_output_to_tsv(raw, "vocabulary", "fr-de") == ("German\tFrench\nder Hund\tle chien\n", 1, None)


def test_truncated_json_keeps_complete_cards():
    raw = '{"cards": [{"german": "der Baum", "english": "the tree"}, {"german": "der Hund", "english": "the d'
    assert service.model_output_to_tsv(raw, "vocabulary", "en-de") == ("German\tEnglish\nder Baum\tthe tree\n", 0, None)


def test_json_without_cards_is_a_502():
    for raw in ('{"cards": []}', '{"other": 1}', "[1, 2]", '{"cards": [{"german": "a"'):
        with pytest.raises(service.HTTPException) as exc:
            service.model_output_to_tsv(raw, "vocabulary", "en-de")
        assert exc.value.status_code == 502


def test_prompt_pins_the_german_side_and_asks_for_the_page_first():
    prompt = service.build_prompt("auto", "en-de")
    assert '"english" always holds the English side and "german" the German side' in prompt
    assert '{"page": {"language": "en", "kind": "..."}, "cards": [{"german": "...", "english": "..."}' in prompt
    for kind in service.PAGE_KINDS:
        assert f'"{kind}"' in prompt


def test_prompt_translates_into_the_chosen_language():
    prompt = service.build_prompt("auto", "fr-en")
    assert "learning French" in prompt and "translate them into English" in prompt


def test_card_type_is_only_a_hint():
    auto = service.build_prompt("auto", "ru-de")
    for card_type, hint in service.CARD_TYPE_HINTS.items():
        assert hint not in auto
        assert service.build_prompt(card_type, "ru-de") == auto.replace("\n\nStep 2.", f"\n{hint}\n\nStep 2.")


def test_instructions_are_fenced_and_only_added_when_given():
    assert "learner_instruction" not in service.build_prompt("auto", "ru-de")
    prompt = service.build_prompt("auto", "ru-de", 1, "only the nouns")
    assert "<learner_instruction>\nonly the nouns\n</learner_instruction>" in prompt
    assert prompt.index("Respond with ONLY") < prompt.index("<learner_instruction>")


def test_instructions_reach_the_prompt_and_the_log(client, monkeypatch, caplog):
    seen = {}

    def fake_provider(images, prompt, schema):
        seen["prompt"] = prompt
        return '{"page": {"language": "en", "kind": "word_list"}, "cards": [{"german": "Baum", "english": "tree"}]}'

    monkeypatch.setattr(service, "call_provider", fake_provider)
    data = {"language_pair": "en-de", "format": "tsv", "instructions": "  only   the nouns \n"}
    with caplog.at_level("INFO", logger="wortkarten.extraction"):
        response = post_scan(client, data=data)
    assert response.status_code == 200 and response.json()["page_kind"] == "word_list"
    assert seen["prompt"] == service.build_prompt("auto", "en-de", 1, "only the nouns")
    [record] = extraction_records(caplog)
    assert record["instructions"] == "only the nouns"
    assert record["page_kind"] == "word_list" and record["page_language"] == "en"


def test_long_instructions_are_a_422(client, monkeypatch):
    monkeypatch.setattr(service, "call_provider", lambda *args: pytest.fail("no model call"))
    data = {"language_pair": "en-de", "format": "tsv", "instructions": "x" * (service.MAX_INSTRUCTIONS_CHARS + 1)}
    assert post_scan(client, data=data).status_code == 422


def test_page_in_another_language_is_a_422_naming_it():
    raw = '{"page": {"language": "fr", "kind": "word_list_translated"}, "cards": [{"german": "Hund", "english": "le chien"}]}'
    with pytest.raises(service.HTTPException) as caught:
        service.model_output_to_tsv(raw, "auto", "en-de")
    assert caught.value.status_code == 422
    assert caught.value.detail.startswith("This page looks like French, but English is picked.")


def test_same_word_twice_in_one_scan_becomes_one_card():
    cards = [{"german": "Milch", "russian": "молоко\u0301"}, {"german": "Brot", "russian": "хлеб"}, {"german": "die Milch", "russian": "Молоко"}]
    raw = json.dumps({"page": {"language": "ru", "kind": "textbook"}, "cards": cards})
    assert service.model_output_to_tsv(raw, "auto", "ru-de") == ("German\tRussian\nMilch\tмолоко\u0301\nBrot\tхлеб\n", 0, "textbook")


def test_gemini_config_sets_json_thinking_and_resolution(monkeypatch):
    monkeypatch.setattr(service, "THINKING_LEVEL", "MEDIUM")
    monkeypatch.setattr(service, "MEDIA_RESOLUTION", "HIGH")
    config = service.gemini_config(service.card_schema("textbook", "fr-de"))
    assert config.response_mime_type == "application/json"
    assert config.response_json_schema["required"] == ["page", "cards"]
    assert config.response_json_schema["propertyOrdering"] == ["page", "cards"]
    assert config.thinking_config.thinking_level.value == "MEDIUM"
    assert config.media_resolution.value == "MEDIA_RESOLUTION_HIGH"
    assert config.temperature is None
    monkeypatch.setattr(service, "THINKING_LEVEL", "")
    monkeypatch.setattr(service, "MEDIA_RESOLUTION", "")
    config = service.gemini_config(None)
    assert config.thinking_config is None and config.media_resolution is None and config.response_mime_type is None


def test_extract_reports_dropped_rows(client, monkeypatch):
    monkeypatch.setattr(service, "call_provider", lambda *args: "German\tEnglish\nder Baum\tthe tree\njunk row\n")
    assert post_scan(client).json() == {"tsv": "German\tEnglish\nder Baum\tthe tree\n", "rows_dropped": 1, "page_kind": None}


class _StubRequest:
    def __init__(self, authorization):
        self.headers = {"authorization": authorization}


def test_non_ascii_bearer_token_is_rejected_not_crashed(client):
    # Header values can carry non-ASCII bytes on the wire; the comparison must
    # reject them with 401 instead of raising TypeError (500).
    try:
        service.require_api_key(_StubRequest("Bearer ünvalïd-tök€n"))
        raise AssertionError("expected HTTPException")
    except service.HTTPException as exc:
        assert exc.status_code == 401


TOKENS = "# installs\nlena-laptop aaa111\nmax-pc bbb222\n"


def use_token_file(monkeypatch, tmp_path, text):
    path = tmp_path / "tokens"
    path.write_text(text, encoding="utf-8")
    monkeypatch.setattr(service, "TOKENS_FILE", str(path))
    monkeypatch.setattr(service, "_token_cache", None)
    return path


def test_parse_tokens_maps_tokens_to_installs():
    assert service.parse_tokens(TOKENS) == {"aaa111": "lena-laptop", "bbb222": "max-pc"}
    # Today's secret value (one bare shared token) keeps working as install "default".
    assert service.parse_tokens("legacy-token\n") == {"legacy-token": "default"}
    assert service.parse_tokens("ok tok\nbroken line with spaces\n") == {"tok": "ok"}


def test_whoami_names_the_install(client, monkeypatch, tmp_path):
    use_token_file(monkeypatch, tmp_path, TOKENS)
    assert client.get("/whoami", headers={"Authorization": "Bearer bbb222"}).json() == {"install": "max-pc"}
    assert client.get("/whoami").status_code == 401
    assert client.get("/whoami", headers={"Authorization": "Bearer test-key"}).status_code == 401


def test_revoked_token_stops_working_after_cache_expiry(client, monkeypatch, tmp_path):
    monkeypatch.setattr(service, "call_provider", lambda *args: "German\tEnglish\nder Baum\tthe tree\n")
    path = use_token_file(monkeypatch, tmp_path, TOKENS)
    assert post_scan(client, headers={"Authorization": "Bearer aaa111"}).status_code == 200
    path.write_text("max-pc bbb222\n", encoding="utf-8")
    assert post_scan(client, headers={"Authorization": "Bearer aaa111"}).status_code == 200  # still cached
    monkeypatch.setattr(service, "_token_cache", None)  # cache expired
    assert post_scan(client, headers={"Authorization": "Bearer aaa111"}).status_code == 401
    assert post_scan(client, headers={"Authorization": "Bearer bbb222"}).status_code == 200


def test_rate_limit_is_per_install(client, monkeypatch, tmp_path):
    monkeypatch.setattr(service, "RATE_LIMIT_PER_MINUTE", 1)
    monkeypatch.setattr(service, "call_provider", lambda *args: "German\tEnglish\nder Baum\tthe tree\n")
    use_token_file(monkeypatch, tmp_path, TOKENS)
    lena = {"Authorization": "Bearer aaa111"}
    assert post_scan(client, headers=lena).status_code == 200
    # A different address does not grant the same install a fresh quota...
    assert post_scan(client, headers={**lena, "X-Forwarded-For": "203.0.113.7"}).status_code == 429
    # ...and one busy install does not block another.
    assert post_scan(client, headers={"Authorization": "Bearer bbb222"}).status_code == 200


def test_unauthenticated_mode_limits_by_last_forwarded_for_entry(client, monkeypatch):
    # Local testing only. Cloud Run appends the real client as the last entry;
    # rotating fake leading entries must not grant a fresh quota.
    monkeypatch.setattr(service, "API_KEY", "")
    monkeypatch.setattr(service, "ALLOW_UNAUTHENTICATED", True)
    monkeypatch.setattr(service, "RATE_LIMIT_PER_MINUTE", 1)
    monkeypatch.setattr(service, "call_provider", lambda *args: "German\tEnglish\nder Baum\tthe tree\n")

    def headers(spoofed):
        return {"X-Forwarded-For": f"{spoofed}, 198.51.100.9"}

    assert post_scan(client, headers=headers("1.1.1.1")).status_code == 200
    assert post_scan(client, headers=headers("2.2.2.2")).status_code == 429
    assert post_scan(client, headers={"X-Forwarded-For": "198.51.100.10"}).status_code == 200


def test_auth_and_size_are_checked_before_the_body_is_read(client, monkeypatch):
    called = []
    monkeypatch.setattr(service, "call_provider", lambda *args: called.append(args) or "German\tEnglish\na\tb\n")
    oversized = {"Content-Length": str(service.MAX_BODY_BYTES + 1)}
    # The declared length is a lie (the body is tiny): a 401/413 proves the
    # middleware answered from headers alone, without parsing the upload.
    assert client.post("/extract", content=b"x", headers=oversized).status_code == 401
    authed = {"Authorization": "Bearer test-key", **oversized}
    assert client.post("/extract", content=b"x", headers=authed).status_code == 413
    assert called == []


def _openai_setup(monkeypatch, **overrides):
    values = {
        "MODEL_PROVIDER": "openai",
        "MODEL": "qwen3-vl-plus",
        "MODEL_BASE_URL": "https://dashscope.example/compatible-mode/v1",
        "MODEL_API_KEY": "provider-key",
        "VERTEX_PROJECT": "",
        "GEMINI_API_KEY": "",
    }
    values.update(overrides)
    for name, value in values.items():
        monkeypatch.setattr(service, name, value)


def test_openai_provider_calls_compatible_endpoint(monkeypatch):
    captured = {}

    class FakeResponse:
        status_code = 200

        def json(self):
            return {"choices": [{"message": {"content": "German\tEnglish\nder Baum\tthe tree\n"}}]}

    def fake_post(url, **kwargs):
        captured["url"] = url
        captured.update(kwargs)
        return FakeResponse()

    _openai_setup(monkeypatch)
    monkeypatch.setattr(service.httpx, "post", fake_post)
    tsv, dropped = service.sanitize_tsv(service.call_provider([(b"image bytes", "image/png")], "the prompt"), ("German", "English"))
    assert tsv == "German\tEnglish\nder Baum\tthe tree\n"
    assert dropped == 0
    assert captured["url"] == "https://dashscope.example/compatible-mode/v1/chat/completions"
    assert captured["headers"] == {"Authorization": "Bearer provider-key"}
    assert captured["json"]["model"] == "qwen3-vl-plus"
    assert captured["json"]["temperature"] == 0.0
    assert captured["json"]["messages"][0]["content"][0] == {"type": "text", "text": "the prompt"}
    assert captured["json"]["messages"][0]["content"][1]["image_url"]["url"].startswith("data:image/png;base64,")


def test_openai_provider_maps_provider_errors(monkeypatch):
    _openai_setup(monkeypatch)

    class FakeResponse:
        status_code = 500
        text = "boom"

        def json(self):
            return {}

    monkeypatch.setattr(service.httpx, "post", lambda url, **kwargs: FakeResponse())
    try:
        service.call_provider([(b"image bytes", "image/png")], "en-de")
        raise AssertionError("expected HTTPException")
    except service.HTTPException as exc:
        assert exc.status_code == 502


def test_openai_provider_requires_base_url_and_key(monkeypatch):
    _openai_setup(monkeypatch, MODEL_BASE_URL="", MODEL_API_KEY="")
    try:
        service.call_provider([(b"image bytes", "image/png")], "en-de")
        raise AssertionError("expected HTTPException")
    except service.HTTPException as exc:
        assert exc.status_code == 503
        assert "MODEL_BASE_URL" in exc.detail


def test_unknown_provider_is_rejected_with_hint(monkeypatch):
    _openai_setup(monkeypatch, MODEL_PROVIDER="qwen")
    try:
        service.call_provider([(b"image bytes", "image/png")], "en-de")
        raise AssertionError("expected HTTPException")
    except service.HTTPException as exc:
        assert exc.status_code == 503
        assert "'vertex', 'gemini', or 'openai'" in exc.detail


def test_extract_reads_several_pages_in_one_call(client, monkeypatch):
    seen = {}

    def fake_provider(images, prompt, schema):
        seen.update(images=images, prompt=prompt)
        return '{"cards": [{"german": "der Baum", "english": "the tree"}]}'

    monkeypatch.setattr(service, "call_provider", fake_provider)
    files = [("image", (f"page{n}.png", f"page {n}".encode(), "image/png")) for n in range(1, 4)]
    response = post_scan(client, files=files)
    assert response.status_code == 200
    assert response.json() == {"tsv": "German\tEnglish\nder Baum\tthe tree\n", "rows_dropped": 0, "page_kind": None, "pages": 3}
    assert [data for data, _ in seen["images"]] == [b"page 1", b"page 2", b"page 3"]
    assert seen["prompt"] == service.build_prompt("auto", "en-de", 3)
    assert "3 consecutive pages" in seen["prompt"]
    assert "consecutive pages" not in service.build_prompt("auto", "en-de")


def test_extract_limits_pages_and_sizes(client, monkeypatch):
    monkeypatch.setattr(service, "call_provider", lambda *args: "German\tEnglish\nder Baum\tthe tree\n")
    too_many = [("image", PNG)] * (service.MAX_PAGES + 1)
    assert post_scan(client, files=too_many).status_code == 422
    one_too_big = [("image", PNG), ("image", ("big.png", b"x" * (service.MAX_IMAGE_BYTES + 1), "image/png"))]
    assert post_scan(client, files=one_too_big).status_code == 413
    response = client.post(
        "/extract",
        content=b"x",
        headers={"Authorization": "Bearer test-key", "Content-Length": str(service.MAX_BODY_BYTES + 1), "Content-Type": "multipart/form-data; boundary=x"},
    )
    assert response.status_code == 413


def test_each_page_counts_against_the_rate_limit(client, monkeypatch):
    monkeypatch.setattr(service, "RATE_LIMIT_PER_MINUTE", 2)
    monkeypatch.setattr(service, "call_provider", lambda *args: "German\tEnglish\nder Baum\tthe tree\n")
    assert post_scan(client, files=[("image", PNG)] * 3).status_code == 429


def test_provider_timeout_grows_with_pages():
    assert service.provider_timeout_ms(1) == service.PROVIDER_TIMEOUT_MS
    assert service.provider_timeout_ms(3) == service.PROVIDER_TIMEOUT_MS + 2 * service.EXTRA_PAGE_TIMEOUT_MS
    assert service.provider_timeout_ms(100) == service.MAX_PROVIDER_TIMEOUT_MS


def test_no_cards_names_the_picked_language():
    with pytest.raises(service.HTTPException) as caught:
        service.model_output_to_tsv('{"page": {"language": "en", "kind": "textbook"}, "cards": []}', "auto", "en-de")
    assert caught.value.status_code == 502
    assert "No English words to learn" in caught.value.detail


def extraction_records(caplog):
    return [record.fields for record in caplog.records if getattr(record, "fields", {}).get("event") == "extraction"]


@pytest.mark.parametrize(
    ("answer", "status", "outcome"),
    [
        ('{"cards": [{"german": "der Baum", "english": "the tree"}]}', 200, "ok"),
        ('{"cards": []}', 502, "no_cards"),
        ('{"cards": [{"german": "der Baum", "english": ""}]}', 502, "no_rows"),
    ],
)
def test_each_extraction_logs_one_record_with_the_request_id(client, monkeypatch, caplog, answer, status, outcome):
    def fake_provider(images, prompt, schema):
        service.note(tokens_in=1200, tokens_out=40, finish_reason="STOP")
        return answer

    monkeypatch.setattr(service, "call_provider", fake_provider)
    with caplog.at_level("INFO", logger="wortkarten.extraction"):
        response = post_scan(client)
    assert response.status_code == status
    [record] = extraction_records(caplog)
    assert record["request_id"] == response.headers["X-Request-ID"]
    assert record["outcome"] == outcome
    assert record["answer"] == answer
    assert record["language_pair"] == "en-de" and record["card_type"] == "auto"
    assert record["tokens_in"] == 1200 and record["finish_reason"] == "STOP"
    assert record["image_bytes"] == len(b"fake image bytes")
    # The photo itself is never logged.
    assert "fake image bytes" not in json.dumps(record)


def test_truncated_answer_is_logged_as_truncated(client, monkeypatch, caplog):
    def fake_provider(images, prompt, schema):
        service.note(finish_reason="MAX_TOKENS")
        return '{"cards": [{"german": "der Baum", "english": "the tree"}, {"german": "der Hu'

    monkeypatch.setattr(service, "call_provider", fake_provider)
    with caplog.at_level("INFO", logger="wortkarten.extraction"):
        response = post_scan(client)
    assert response.status_code == 200
    [record] = extraction_records(caplog)
    assert record["outcome"] == "truncated" and record["json_invalid"] and record["salvaged_cards"] == 1


def test_provider_failure_is_logged_without_an_answer(client, monkeypatch, caplog):
    def fake_provider(images, prompt, schema):
        raise RuntimeError("boom")

    monkeypatch.setattr(service, "call_provider", fake_provider)
    with caplog.at_level("INFO", logger="wortkarten.extraction"):
        response = post_scan(client)
    assert response.status_code == 502
    [record] = extraction_records(caplog)
    assert record["outcome"] == "error" and "boom" in record["error"] and "answer" not in record


def test_every_response_has_a_request_id(client):
    assert len(client.get("/health").headers["X-Request-ID"]) == 12
    # Also the errors guard_extract returns before the endpoint runs.
    assert post_scan(client, headers={}).headers["X-Request-ID"]
    traced = client.get("/health", headers={"X-Cloud-Trace-Context": "0123456789abcdef0123456789abcdef/1;o=1"})
    assert traced.headers["X-Request-ID"] == "0123456789ab"


def test_log_lines_are_json():
    record = logging.LogRecord("wortkarten.extraction", logging.WARNING, __file__, 1, "extraction %s", ("no_cards",), None)
    record.fields = {"outcome": "no_cards", "answer": "дом"}
    line = json.loads(service.JsonLogFormatter().format(record))
    assert line == {"severity": "WARNING", "logger": "wortkarten.extraction", "message": "extraction no_cards", "outcome": "no_cards", "answer": "дом"}


def test_prompt_covers_word_lists_without_translations_and_rubric_words():
    # A textbook word list with blank lines to fill in used to give no cards.
    prompt = service.build_prompt("auto", "ru-de")
    assert "without translations (for example with blank lines" in prompt
    assert "countries, numbers, phrases and questions included" in prompt
    assert "recurring instruction words" in prompt
    assert "printed in front of an entry" in prompt
    # Grammar on the learned side only.
    assert "without articles or gender" in prompt and "Russian gender is not marked" in prompt


def test_every_learned_language_has_pairs_and_rules():
    assert "de-de" not in service.LANGUAGE_PAIRS and "de-en" in service.LANGUAGE_PAIRS
    # English and German cannot be translated into themselves.
    assert len(service.LANGUAGE_PAIRS) == 2 * len(service.LEARNED_LANGUAGES) - 2
    for code in service.LEARNED_LANGUAGES:
        assert service.LANGUAGE_RULES[code]
        pair = f"{code}-{'en' if code == 'de' else 'de'}"
        assert f"learning {service.LANGUAGE_NAMES[code]}" in service.build_prompt("auto", pair)
    # German learners get every noun with its article; Dutch ones de/het.
    assert "also when the page leaves it out" in service.build_prompt("auto", "de-en")
    assert "de or het" in service.build_prompt("auto", "nl-de")


def test_page_in_spanish_while_italian_is_picked_names_spanish():
    raw = '{"page": {"language": "es", "kind": "word_list"}, "cards": [{"german": "Hund", "italian": "il cane"}]}'
    with pytest.raises(service.HTTPException) as caught:
        service.model_output_to_tsv(raw, "auto", "it-de")
    assert caught.value.status_code == 422
    assert caught.value.detail.startswith("This page looks like Spanish, but Italian is picked.")
