from pathlib import Path
from PyInstaller.utils.hooks import collect_submodules

root = Path(SPECPATH).parent
frontend = root / "frontend" / "dist"
if not (frontend / "index.html").is_file():
    raise SystemExit("Build frontend/ first: npm run build")

hidden = []
for module in ("uvicorn", "fastapi", "starlette", "multipart"):
    hidden.extend(collect_submodules(module))

a = Analysis(
    [str(Path(SPECPATH) / "run_bridge.py")],
    pathex=[str(Path(SPECPATH))],
    binaries=[],
    datas=[(str(frontend), "frontend/dist")],
    hiddenimports=hidden,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["pytest", "tests"],
    noarchive=False,
    optimize=1,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="wortkarten-bridge",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
