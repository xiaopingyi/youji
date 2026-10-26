"""本地密钥存储：数据库只保存密文，主密钥留在用户目录。"""

from __future__ import annotations

import os
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken


class SecretStoreError(RuntimeError):
    pass


def default_key_path() -> Path:
    configured = os.environ.get("OPS_AGENT_SECRET_KEY_FILE", "").strip()
    if configured:
        return Path(configured).expanduser()
    return Path.home() / ".ops-agent" / "settings.key"


class SecretBox:
    def __init__(self, key_path: str | Path | None = None) -> None:
        self.key_path = Path(key_path).expanduser() if key_path else default_key_path()
        self._fernet: Fernet | None = None

    def _load_fernet(self) -> Fernet:
        if self._fernet is not None:
            return self._fernet
        key = self._read_or_create_key()
        self._fernet = Fernet(key)
        return self._fernet

    def _read_or_create_key(self) -> bytes:
        if self.key_path.exists():
            return self.key_path.read_bytes().strip()
        self.key_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        key = Fernet.generate_key()
        try:
            fd = os.open(self.key_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            return self.key_path.read_bytes().strip()
        with os.fdopen(fd, "wb") as handle:
            handle.write(key)
        return key

    def encrypt(self, value: str | None) -> str | None:
        if not value:
            return None
        return self._load_fernet().encrypt(value.encode("utf-8")).decode("ascii")

    def decrypt(self, token: str | None) -> str | None:
        if not token:
            return None
        try:
            return self._load_fernet().decrypt(token.encode("ascii")).decode("utf-8")
        except InvalidToken as exc:
            raise SecretStoreError(
                f"无法解密已保存的密钥（主密钥文件：{self.key_path}）"
            ) from exc
