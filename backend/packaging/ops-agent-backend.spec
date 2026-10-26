# -*- mode: python ; coding: utf-8 -*-
"""构建桌面端使用的后端 sidecar（onedir，启动快、便于排查）。"""

from pathlib import Path

from PyInstaller.utils.hooks import collect_all

PACKAGING_DIR = Path(SPECPATH)
BACKEND_DIR = PACKAGING_DIR.parent
SRC_DIR = BACKEND_DIR / "src"

datas = [
    (str(SRC_DIR / "core" / "knowledge_data"), "core/knowledge_data"),
    (str(SRC_DIR / "core" / "evaluation_data"), "core/evaluation_data"),
]
binaries = []
hiddenimports = [
    "psycopg_binary",
    "uvicorn.logging",
    "uvicorn.loops.auto",
    "uvicorn.loops.asyncio",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.protocols.websockets.websockets_impl",
    "uvicorn.protocols.websockets.wsproto_impl",
    "uvicorn.lifespan.on",
    "uvicorn.lifespan.off",
]

for package in (
    "cryptography",
    "langgraph",
    "langgraph_checkpoint",
    "langchain_core",
    "sqlite_vec",
    "uvicorn",
    "psycopg",
    "pgvector",
    "jsonschema",
    "jsonschema_specifications",
    "referencing",
    "rpds",
    "tree_sitter",
    "tree_sitter_bash",
):
    package_datas, package_binaries, package_hidden = collect_all(package)
    datas += package_datas
    binaries += package_binaries
    hiddenimports += package_hidden

a = Analysis(
    [str(PACKAGING_DIR / "launcher.py")],
    pathex=[str(SRC_DIR)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "pytest"],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="ops-agent-backend",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="ops-agent-backend",
)
