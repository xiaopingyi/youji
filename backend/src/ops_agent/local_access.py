"""本机文件访问权限：根目录、能力位、敏感路径与规则。"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any


class LocalAccessError(ValueError):
    pass


@dataclass(frozen=True)
class AccessDecision:
    path: Path
    root: Path
    capability: str
    ask: bool = False


def _normalize_root(path: str) -> Path:
    value = str(path or "").strip()
    if not value:
        raise LocalAccessError("本地根目录不能为空")
    resolved = Path(value).expanduser().resolve(strict=False)
    if resolved == Path(resolved.anchor):
        raise LocalAccessError("不能把文件系统根目录作为本地根目录")
    return resolved


def _inside(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


class LocalAccess:
    def __init__(
        self,
        settings: Any,
        *,
        extra_roots: tuple[dict[str, Any], ...] = (),
    ) -> None:
        self.enabled = bool(getattr(settings, "local_enabled", True))
        self.mode = str(getattr(settings, "local_mode", "ask") or "ask")
        explicit_raw = tuple(getattr(settings, "local_roots", ()) or ())
        explicit_paths: list[Path] = []
        for raw in explicit_raw:
            if not isinstance(raw, dict):
                continue
            try:
                explicit_paths.append(_normalize_root(str(raw.get("path") or "")))
            except LocalAccessError:
                continue
        raw_roots = list(explicit_raw) + list(extra_roots or ())
        for raw in tuple(getattr(settings, "local_workspace_roots", ()) or ()):
            if not isinstance(raw, dict):
                continue
            try:
                path = _normalize_root(str(raw.get("path") or ""))
            except LocalAccessError:
                continue
            if any(_inside(path, root) for root in explicit_paths):
                continue
            raw_roots.append(raw)
        merged_roots: dict[Path, dict[str, Any]] = {}
        for raw in raw_roots:
            if not isinstance(raw, dict):
                continue
            try:
                root = _normalize_root(str(raw.get("path") or ""))
            except LocalAccessError:
                continue
            existing = merged_roots.get(root)
            if existing is None:
                merged_roots[root] = {
                    "path": str(root),
                    "read": bool(raw.get("read", False)),
                    "write": bool(raw.get("write", False)),
                    "upload": bool(raw.get("upload", False)),
                }
                continue
            # 同一路径的会话授权与长期配置合并能力，避免原只读配置覆盖本次批准。
            for capability in ("read", "write", "upload"):
                existing[capability] = bool(existing.get(capability)) or bool(
                    raw.get(capability, False)
                )
        self.roots = list(merged_roots.items())
        self.roots.sort(key=lambda item: len(item[0].parts), reverse=True)
        self.sensitive = [
            Path(str(item)).expanduser().resolve(strict=False)
            for item in (getattr(settings, "local_sensitive_paths", ()) or ())
            if str(item).strip()
        ]
        self.rules = [
            (str(item.get("path_prefix") or ""), str(item.get("effect") or "deny"))
            for item in (getattr(settings, "local_rules", ()) or ())
            if isinstance(item, dict) and item.get("path_prefix")
        ]
        self.rules.sort(key=lambda item: len(item[0]), reverse=True)

    def resolve(
        self,
        raw_path: str,
        capability: str,
        *,
        must_exist: bool = False,
    ) -> AccessDecision:
        if capability not in {"read", "write", "upload"}:
            raise LocalAccessError(f"未知的本地权限：{capability}")
        if not self.enabled or self.mode == "deny":
            raise LocalAccessError("本地文件访问已被关闭")
        value = str(raw_path or "").strip()
        if not value:
            raise LocalAccessError("路径不能为空")
        candidate = Path(value).expanduser()
        if not candidate.is_absolute():
            raise LocalAccessError("本地路径必须是绝对路径")
        try:
            resolved = candidate.resolve(strict=must_exist)
        except OSError as exc:
            raise LocalAccessError(f"路径不存在：{value}") from exc
        for blocked in self.sensitive:
            if _inside(resolved, blocked):
                raise LocalAccessError(f"路径位于敏感目录，禁止访问：{blocked}")
        matched: tuple[Path, dict[str, Any]] | None = None
        for root, config in self.roots:
            if _inside(resolved, root):
                matched = (root, config)
                break
        if matched is None:
            raise LocalAccessError("路径不在已授权的本地目录内")
        root, config = matched
        if not bool(config.get(capability, False)):
            raise LocalAccessError(f"目录 {root} 未授权 {capability} 操作")
        if self.mode == "readonly" and capability != "read":
            raise LocalAccessError("本地访问处于只读模式")
        decision = AccessDecision(path=resolved, root=root, capability=capability)
        for prefix, effect in self.rules:
            prefix_path = Path(prefix).expanduser()
            if str(resolved).startswith(str(prefix_path)):
                if effect == "deny":
                    raise LocalAccessError(f"路径命中本地规则，禁止访问：{prefix}")
                if effect == "ask":
                    return AccessDecision(
                        path=resolved,
                        root=root,
                        capability=capability,
                        ask=True,
                    )
                return decision
        return decision

    def describe(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "mode": self.mode,
            "roots": [
                {
                    "path": str(root),
                    "read": bool(config.get("read", True)),
                    "write": bool(config.get("write", False)),
                    "upload": bool(config.get("upload", False)),
                }
                for root, config in self.roots
            ],
            "sensitive_paths": [str(item) for item in self.sensitive],
        }
