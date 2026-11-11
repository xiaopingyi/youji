"""本轮运行内受信的脚本：文件写入已审批，执行同一文件不再逐条审批。

信任只覆盖 `(run_id, host, 绝对路径)`，运行结束即清理；路径可以来自
`remote_file_write` 的审批写入，也可以来自 run_shell 的重定向写入。
"""

from __future__ import annotations

import posixpath
import shlex
import threading
import time

_TTL_SECONDS = 8 * 3600
_MAX_ENTRIES = 2000
_INTERPRETERS = frozenset(
    {"python", "python3", "bash", "sh", "zsh", "perl", "ruby", "node", "php"}
)
_SAFE_FLAGS = frozenset({"-u", "-B", "-O", "-OO", "-E", "-s", "-S"})

_lock = threading.Lock()
_entries: dict[tuple[str, str, str], float] = {}
_scope_cache: dict[str, tuple[float, str]] = {}


def _scope(run_id: str | None) -> str | None:
    """运行所属的信任范围：优先按会话复用，取不到才退回按运行。"""
    if not run_id:
        return None
    now = time.monotonic()
    cached = _scope_cache.get(run_id)
    if cached and now - cached[0] < 3600:
        return cached[1]
    scope = f"run:{run_id}"
    try:
        from core.run_context import CURRENT_REPO

        repo = CURRENT_REPO.get()
        if repo is not None:
            run = repo.get_run(run_id)
            session_id = getattr(run, "session_id", None)
            if session_id:
                scope = f"session:{session_id}"
    except Exception:
        pass
    _scope_cache[run_id] = (now, scope)
    return scope


def normalize_path(path: str) -> str | None:
    value = str(path or "").strip()
    if not value.startswith("/"):
        return None
    normalized = posixpath.normpath(value)
    if normalized in {"", "/"} or normalized.startswith("../"):
        return normalized or None
    return normalized


def remember(run_id: str | None, host: str | None, path: str) -> None:
    scope = _scope(run_id)
    if not scope or not host:
        return
    normalized = normalize_path(path)
    if not normalized:
        return
    now = time.monotonic()
    with _lock:
        if len(_entries) >= _MAX_ENTRIES:
            cutoff = now - _TTL_SECONDS
            for key, at in list(_entries.items()):
                if at < cutoff:
                    _entries.pop(key, None)
            if len(_entries) >= _MAX_ENTRIES:
                _entries.clear()
        _entries[(scope, str(host), normalized)] = now


def forget(run_id: str | None, host: str | None, path: str) -> None:
    scope = _scope(run_id)
    normalized = normalize_path(path)
    if not scope or not host or not normalized:
        return
    with _lock:
        _entries.pop((scope, str(host), normalized), None)


def is_trusted(run_id: str | None, host: str | None, path: str) -> bool:
    scope = _scope(run_id)
    normalized = normalize_path(path)
    if not scope or not host or not normalized:
        return False
    key = (scope, str(host), normalized)
    with _lock:
        at = _entries.get(key)
        if at is None:
            return False
        if time.monotonic() - at > _TTL_SECONDS:
            _entries.pop(key, None)
            return False
        return True


def forget_run(run_id: str) -> None:
    scope = _scope(run_id)
    _scope_cache.pop(run_id, None)
    with _lock:
        for key in [item for item in _entries if item[0] == scope]:
            _entries.pop(key, None)


def trusted_script_path(command: str) -> str | None:
    """从一条 Shell 命令里提取"解释器执行某个脚本"的脚本绝对路径。

    只接受单条解释器调用（可带 `cd dir &&` 前缀和 `| tail` 收尾）；
    `-c`/`-m`、多语句、其他管道一律返回 None。
    """
    text = str(command or "").strip()
    if not text:
        return None
    try:
        tokens = shlex.split(text, posix=True)
    except ValueError:
        return None
    if not tokens:
        return None

    pipeline: list[list[str]] = [[]]
    for token in tokens:
        if token == "|":
            pipeline.append([])
        else:
            pipeline[-1].append(token)
    if len(pipeline) > 2:
        return None
    if len(pipeline) == 2:
        tail = pipeline[1]
        if not tail or posixpath.basename(tail[0]) != "tail":
            return None
        if any(token.startswith("|") for token in tail[1:]):
            return None
        pipeline_tokens = pipeline[0]
    else:
        pipeline_tokens = pipeline[0]

    segments: list[list[str]] = [[]]
    for token in pipeline_tokens:
        if token in {"&&", "||", ";", "&"}:
            if token != "&&":
                return None
            segments.append([])
        else:
            segments[-1].append(token)
    if len(segments) > 2 or not segments[-1]:
        return None

    cwd = "/"
    if len(segments) == 2:
        first = segments[0]
        if len(first) == 2 and first[0] == "cd" and first[1].startswith("/"):
            cwd = first[1]
        else:
            return None

    invocation = [
        token for token in segments[-1] if token not in {"2>&1", "1>&2"}
    ]
    if not invocation:
        return None
    executable = posixpath.basename(invocation[0])
    if executable not in _INTERPRETERS:
        return None

    script: str | None = None
    for token in invocation[1:]:
        if token.startswith("-"):
            if token in _SAFE_FLAGS:
                continue
            return None
        script = token
        break
    if not script:
        return None
    if not script.startswith("/"):
        script = posixpath.join(cwd, script)
    return normalize_path(script)


try:  # 运行结束时清理，避免跨运行误用
    from core.shell_session import add_run_closer

    add_run_closer(forget_run)
except Exception:  # pragma: no cover - 极端环境下注册失败不影响功能
    pass

_READONLY_SEGMENT_EXECUTABLES = frozenset(
    {"echo", "printf", "true", "false", ":", "cd", "export", "set", "unset"}
)


def trusted_compound_paths(command: str) -> list[str] | None:
    """允许"只读片段 + 受信脚本"的组合命令，返回其中的脚本路径。

    只接受 cd/echo/printf/export 这类不改变外部世界的片段；含命令替换、
    管道（除 `| tail`）、重定向或其他可执行文件时返回 None。
    """
    text = str(command or "").strip()
    if not text or "$(" in text or "`" in text:
        return None
    try:
        tokens = shlex.split(text, posix=True)
    except ValueError:
        return None
    pipeline: list[list[str]] = [[]]
    for token in tokens:
        if token == "|":
            pipeline.append([])
        else:
            pipeline[-1].append(token)
    if len(pipeline) > 2:
        return None
    if len(pipeline) == 2:
        tail = pipeline[1]
        if not tail or posixpath.basename(tail[0]) != "tail":
            return None
        tokens = pipeline[0]

    segments: list[list[str]] = [[]]
    for token in tokens:
        if token == "&&":
            segments.append([])
            continue
        if token in {"||", ";", "&"}:
            segments.append([])
            continue
        segments[-1].append(token)

    cwd = "/"
    scripts: list[str] = []
    for segment in segments:
        if not segment:
            continue
        # 跳过前置环境变量
        while segment and "=" in segment[0] and not segment[0].startswith("-"):
            segment = segment[1:]
        if not segment:
            continue
        executable = posixpath.basename(segment[0])
        if executable == "cd":
            if len(segment) == 2 and segment[1].startswith("/"):
                cwd = segment[1]
                continue
            return None
        if executable in {"export", "set", "unset"}:
            continue
        if executable in {"echo", "printf", "true", "false", ":"}:
            continue
        if executable not in _INTERPRETERS:
            return None
        script: str | None = None
        for token in segment[1:]:
            if token.startswith("-"):
                if token in _SAFE_FLAGS:
                    continue
                return None
            script = token
            break
        if not script:
            return None
        if not script.startswith("/"):
            script = posixpath.join(cwd, script)
        normalized = normalize_path(script)
        if not normalized:
            return None
        scripts.append(normalized)
    if not scripts:
        return None
    return scripts
