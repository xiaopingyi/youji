"""权限模式排序：只允许越来越严格。"""

from __future__ import annotations

_MODE_RANK = {"full": 0, "auto": 1, "always_ask": 2, "unattended": 3}


def stricter_mode(first: str, second: str) -> str:
    return (
        first
        if _MODE_RANK.get(first, 1) >= _MODE_RANK.get(second, 1)
        else second
    )
