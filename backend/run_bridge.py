import sys
import threading
import webbrowser
from pathlib import Path

import uvicorn

from app import config
from app.main import anki_request, app, private_addresses


def print_startup(port: int) -> bool:
    """Prints the readiness checklist. Returns True when setup is still needed."""
    settings = config.load_settings()
    local_url = f"http://127.0.0.1:{port}"
    print("\nWortkarten bridge is starting", flush=True)
    print(f"Open on this PC: {local_url}", flush=True)
    if settings.lan_access:
        addresses = private_addresses()
        if addresses:
            print("Open on a phone connected to this PC's network:", flush=True)
            for address in addresses:
                print(f"  http://{address}:{port}", flush=True)
        else:
            print("No private network address was detected. Check the PC's Wi-Fi/hotspot connection.", flush=True)
        print("SECURITY WARNING: phone access has no sign-in. Only use a trusted private Wi-Fi/hotspot and firewall.", flush=True)
    else:
        print("Phone access is off. Turn it on in the settings on this PC.", flush=True)

    try:
        version = anki_request("version")
        print(f"AnkiConnect: connected (API version {version}).", flush=True)
    except Exception:
        print("AnkiConnect: unavailable. Open Anki Desktop and verify AnkiConnect is installed.", flush=True)

    if getattr(sys, "frozen", False) and (Path(sys.executable).resolve().parent / ".env").exists():
        print("Note: the .env file beside the bridge is no longer used. Settings are made on the setup page.", flush=True)

    needs_setup = not config.is_configured()
    if needs_setup:
        print(f"Setup needed: open {local_url} on this PC and enter the access code you were given.", flush=True)
    else:
        name = f" as '{settings.install_name}'" if settings.install_name else ""
        print(f"Extraction service: {settings.extraction_url}{name}. Image upload still requires user consent.", flush=True)
    print("Press Ctrl+C to stop the bridge.\n", flush=True)
    return needs_setup


if __name__ == "__main__":
    port = config.PORT
    if print_startup(port):
        # Give the server a moment to start listening before the browser loads.
        threading.Timer(1.5, webbrowser.open, args=(f"http://127.0.0.1:{port}",)).start()
    # Always listen on the network; whether phones may connect is decided per
    # request from the phone-access setting, so it can change without a restart.
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="warning", access_log=False)
