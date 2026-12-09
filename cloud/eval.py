"""Runs page photos through the extraction service and checks the cards.

Cases live outside the repo (textbook pages are copyrighted), in EVAL_DIR
(default ~/wortkarten-eval): one folder per case with its page photos (read in
file-name order) and a case.json:

    {"pair": "ru-de", "instructions": "", "card_type": "vocabulary",
     "kind": "word_list", "min_cards": 75, "max_cards": 90, "status": 200,
     "must_include": ["аэропорт"], "must_exclude": ["задание"]}

Every key but "pair" is optional. "card_type" is what an older client would
send; the run sends "auto" unless --case-card-type is given (to compare with
an older service). Words match on the learned-language side, ignoring case and
Russian stress marks. Uses the real provider: set the same env vars as for
uvicorn (MODEL_PROVIDER, GOOGLE_CLOUD_PROJECT, EXTRACTION_MODEL, ...).

    python eval.py [case ...] [--case-card-type]
"""

from __future__ import annotations

import json
import logging
import os
import sys
import unicodedata
from pathlib import Path

os.environ.setdefault("EXTRACTION_API_KEY", "eval-key")
os.environ.setdefault("TOKENS_FILE", "/nonexistent")
os.environ.setdefault("RATE_LIMIT_PER_MINUTE", "1000")
sys.path.insert(0, str(Path(__file__).resolve().parent))

from fastapi.testclient import TestClient  # noqa: E402

import service  # noqa: E402

EVAL_DIR = Path(os.getenv("EVAL_DIR", Path.home() / "wortkarten-eval"))
IMAGE_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}


def normalize(text: str) -> str:
    """Like the frontend's normalize: case-insensitive, Russian stress marks ignored."""
    decomposed = unicodedata.normalize("NFD", text.casefold())
    return unicodedata.normalize("NFC", decomposed.replace("́", "")).strip()


class RecordCatcher(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[dict] = []

    def emit(self, record: logging.LogRecord) -> None:
        fields = getattr(record, "fields", {})
        if fields.get("event") == "extraction":
            self.records.append(fields)


def run_case(client: TestClient, folder: Path, catcher: RecordCatcher, case_card_type: bool) -> bool:
    case = json.loads((folder / "case.json").read_text(encoding="utf-8"))
    photos = sorted(path for path in folder.iterdir() if path.suffix.lower() in IMAGE_TYPES)
    data = {"format": "tsv", "language_pair": case["pair"], "card_type": case.get("card_type", "vocabulary") if case_card_type else "auto"}
    if case.get("instructions"):
        data["instructions"] = case["instructions"]
    files = [("image", (path.name, path.read_bytes(), IMAGE_TYPES[path.suffix.lower()])) for path in photos]
    catcher.records.clear()
    response = client.post("/extract", data=data, files=files, headers={"Authorization": f"Bearer {os.environ['EXTRACTION_API_KEY']}"})
    record = catcher.records[-1] if catcher.records else {}
    body = response.json()
    problems = []
    if response.status_code != case.get("status", 200):
        problems.append(f"status {response.status_code} (expected {case.get('status', 200)}): {body.get('detail', '')}")
    rows = [line.split("\t") for line in body.get("tsv", "").splitlines()[1:]]
    learned = {normalize(row[1]) for row in rows if len(row) == 2}
    if response.status_code == 200:
        if len(rows) < case.get("min_cards", 1):
            problems.append(f"{len(rows)} cards, expected at least {case['min_cards']}")
        if "max_cards" in case and len(rows) > case["max_cards"]:
            problems.append(f"{len(rows)} cards, expected at most {case['max_cards']}")
        missing = [word for word in case.get("must_include", []) if not any(normalize(word) in entry for entry in learned)]
        unwanted = [word for word in case.get("must_exclude", []) if any(normalize(word) in entry for entry in learned)]
        if missing:
            problems.append("missing: " + ", ".join(missing))
        if unwanted:
            problems.append("unwanted: " + ", ".join(unwanted))
    kind = body.get("page_kind") or record.get("page_kind")
    if case.get("kind") and kind and kind != case["kind"]:
        problems.append(f"kind {kind} (expected {case['kind']})")
    tokens = f"in={record.get('tokens_in')} out={record.get('tokens_out')} think={record.get('tokens_thinking')}"
    print(f"{'PASS' if not problems else 'FAIL'}  {folder.name}: {len(rows)} cards, kind={kind}, {tokens}, {record.get('seconds')}s")
    for problem in problems:
        print(f"      {problem}")
    return not problems


def main(argv: list[str]) -> int:
    case_card_type = "--case-card-type" in argv
    names = [arg for arg in argv if not arg.startswith("--")]
    folders = [EVAL_DIR / name for name in names] if names else sorted(path for path in EVAL_DIR.iterdir() if (path / "case.json").is_file())
    if not folders:
        print(f"No cases in {EVAL_DIR}.")
        return 2
    catcher = RecordCatcher()
    logging.getLogger("wortkarten.extraction").addHandler(catcher)
    logging.getLogger().setLevel(logging.ERROR)  # keep the JSON log lines out of the report
    logging.getLogger("wortkarten.extraction").setLevel(logging.INFO)
    logging.getLogger("wortkarten.extraction").propagate = False
    client = TestClient(service.app)
    passed = sum(run_case(client, folder, catcher, case_card_type) for folder in folders)
    print(f"\n{passed}/{len(folders)} cases passed")
    return 0 if passed == len(folders) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
