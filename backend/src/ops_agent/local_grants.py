"""会话级本地目录授权：只在当前运行内有效，进程重启即失效。"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

DEFAULT_TTL_SECONDS = 8 * 60 * 60


@dataclass
class Grant:
    path: Path
    capabilities: set[str] = field(default_factory=set)
    expires_at: float = 0.0


_LOCK = threading.Lock()
_GRANTS: dict[str, list[Grant]] = {}


def grant_directory(
    run_id: str,
    path: str | Path,
    capability: str,
    *,
    ttl_seconds: int = DEFAULT_TTL_SECONDS,
) -> Path | None:
    if not run_id:
        return None
    candidate = Path(str(path)).expanduser()
    if not candidate.is_absolute():
        return None
    try:
        resolved = candidate.resolve(strict=False)
    except OSError:
        return None
    if resolved == Path(resolved.anchor):
        return None
    capabilities = {"read"}
    if capability == "write":
        capabilities.add("write")
    elif capability == "upload":
        capabilities.update({"read", "upload"})
    with _LOCK:
        grants = _GRANTS.setdefault(run_id, [])
        for item in grants:
            if item.path == resolved:
                item.capabilities.update(capabilities)
                item.expires_at = time.time() + ttl_seconds
                return resolved
        grants.append(
            Grant(
                path=resolved,
                capabilities=capabilities,
                expires_at=time.time() + ttl_seconds,
            )
        )
    return resolved


def extra_roots(run_id: str | None) -> tuple[dict[str, Any], ...]:
    if not run_id:
        return ()
    now = time.time()
    with _LOCK:
        grants = _GRANTS.get(run_id, [])
        alive = [item for item in grants if item.expires_at > now]
        if len(alive) != len(grants):
            _GRANTS[run_id] = alive
        snapshot = [
            {
                "path": str(item.path),
                "read": "read" in item.capabilities,
                "write": "write" in item.capabilities,
                "upload": "upload" in item.capabilities,
            }
            for item in alive
        ]
    return tuple(snapshot)


def clear_run(run_id: str) -> None:
    with _LOCK:
        _GRANTS.pop(run_id, None)
