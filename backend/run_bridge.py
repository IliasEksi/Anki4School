import os
import sys
from pathlib import Path

import uvicorn

from app.main import BRIDGE_BIND, EXTRACTION_API_KEY, EXTRACTION_URL, anki_request, app, private_addresses


def print_startup(host: str, port: int) -> None:
    print("\nWortkarten bridge is starting", flush=True)
    if getattr(sys, "frozen", False):
        print(f"Configuration file: {Path(sys.executable).resolve().parent / '.env'}", flush=True)
    print("Frontend and API are served by this process.", flush=True)
    print(f"Open on this PC: http://127.0.0.1:{port}", flush=True)
    if host in {"0.0.0.0", "::"}:
        addresses = private_addresses()
        if addresses:
            print("Open on a phone connected to this PC's network:", flush=True)
            for address in addresses:
                print(f"  http://{address}:{port}", flush=True)
        else:
            print("No private network address was detected. Check the PC's Wi-Fi/hotspot connection.", flush=True)
        print("SECURITY WARNING: LAN access has no token. Only use a trusted private Wi-Fi/hotspot and firewall.", flush=True)
    else:
        print("LAN access is disabled. Set WORTKARTEN_BIND=0.0.0.0 in the adjacent .env for phone access.", flush=True)

    try:
        version = anki_request("version")
        print(f"AnkiConnect: connected (API version {version}).", flush=True)
    except Exception:
        print("AnkiConnect: unavailable. Open Anki Desktop and verify AnkiConnect is installed.", flush=True)
    if EXTRACTION_URL:
        if EXTRACTION_API_KEY:
            print("Hosted extraction service: configured. Image upload still requires user consent.", flush=True)
        else:
            print("Hosted extraction service: URL is set but EXTRACTION_API_KEY is missing; scans will be rejected with 401.", flush=True)
    else:
        print("Hosted extraction service: not configured. Set EXTRACTION_API_URL in the adjacent .env.", flush=True)
    print("Press Ctrl+C to stop the bridge.\n", flush=True)


if __name__ == "__main__":
    port = int(os.getenv("PORT", "8000"))
    host = BRIDGE_BIND
    print_startup(host, port)
    uvicorn.run(
        app,
        host=host,
        port=port,
        log_level="warning",
        access_log=False,
    )
