"""敏感信息脱敏：日志、审计事件和 UI 展示共用的一组规则。

模型上下文和审批参数绑定仍使用原文；这里只处理日志、run_events、
审批展示和 context-ref API，避免凭据进入日志/界面。
"""

from __future__ import annotations

import logging
import re
from collections.abc import Mapping
from typing import Any

REDACTED = "***"

_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
    re.DOTALL,
)
_AUTH_HEADER_RE = re.compile(
    r"(?i)\b(authorization\s*:\s*(?:bearer|basic|token)\s+)([^\s\"']+)"
)
_BEARER_RE = re.compile(r"(?i)\b(bearer\s+)([A-Za-z0-9._~+/=-]{8,})")
_COOKIE_RE = re.compile(r"(?i)\b((?:set-)?cookie\s*:\s*)([^\n]+)")
_URL_CREDENTIALS_RE = re.compile(
    r"(?i)\b([a-z][a-z0-9+.-]*://[^\s:/@]+:)([^\s@/]+)(@)"
)
_JWT_RE = re.compile(
    r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"
)
_AWS_KEY_RE = re.compile(r"\bAKIA[0-9A-Z]{16}\b")
_KEY_VALUE_RE = re.compile(
    r"(?i)\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|"
    r"client[_-]?secret|secret|password|passwd|pwd|token)\b"
    r"(\s*[=:]\s*)([\"']?)([^\s\"',;]{4,})\3"
)
_CLI_SECRET_RE = re.compile(
    r"(?i)(--?(?:password|passwd|token|api[-_]?key|apikey|secret)(?:\s+|=))"
    r"([\"']?)([^\s\"']+)\2"
)
_DB_ATTACHED_PASSWORD_RE = re.compile(
    r"(?i)\b(mysql|mysqldump|mariadb|mariadb-dump)\b([^\n]*?)\s-p([^\s\"']+)"
)
_IDENTIFIED_BY_RE = re.compile(
    r"(?i)\b(identified\s+by)\s+(['\"]?)([^'\"\s;]+)\2"
)
_SQL_PASSWORD_ASSIGN_RE = re.compile(
    r"(?i)\b(set\s+password\s*=\s*|password\s*=\s*)"
    r"(['\"]?)([^'\"\s;]+)\2"
)
_SUDO_STDIN_RE = re.compile(
    r"(?is)\b(echo|printf)\b[^\n|]*?(\|\s*sudo\b[^\n]*?\s(?:-S|--stdin)\b)"
)
_SUDO_HERE_STRING_RE = re.compile(
    r"(?is)(<<<\s*)(?:\"[^\"]*\"|'[^']*'|[^\s;&|]+)"
)
_SUDO_HEREDOC_RE = re.compile(
    r"(?is)(\bsudo\b[^\n]*?<<-?\s*['\"]?"
    r"([A-Za-z_][A-Za-z0-9_]*)['\"]?[^\n]*\n)(.*?)(\n\2\b)"
)
_SENSITIVE_KEYS = {
    "authorization",
    "api_key",
    "apikey",
    "access_token",
    "refresh_token",
    "auth_token",
    "token",
    "secret",
    "client_secret",
    "password",
    "passwd",
    "pwd",
    "cookie",
    "set-cookie",
}


def _key_value(match: re.Match[str]) -> str:
    key, separator, quote, value = match.groups()
    if key.lower() == "token" and (value.isdigit() or len(value) < 8):
        return match.group(0)
    return f"{key}{separator}{quote}{REDACTED}{quote}"


def redact_command(command: str | None) -> str:
    """遮罩通过 stdin 提供给 sudo 的密码，再套用通用脱敏规则。"""
    if not command:
        return ""
    value = str(command)
    value = _SUDO_STDIN_RE.sub(r"\1 [REDACTED] \2", value)
    value = _SUDO_HERE_STRING_RE.sub(r"\1[REDACTED]", value)
    value = _SUDO_HEREDOC_RE.sub(r"\1[REDACTED]\4", value)
    return redact_text(value)


def redact_text(text: str | None) -> str:
    if not text:
        return text or ""
    value = str(text)
    value = _PRIVATE_KEY_RE.sub("[PRIVATE KEY REDACTED]", value)
    value = _AUTH_HEADER_RE.sub(r"\1" + REDACTED, value)
    value = _BEARER_RE.sub(r"\1" + REDACTED, value)
    value = _COOKIE_RE.sub(r"\1" + REDACTED, value)
    value = _URL_CREDENTIALS_RE.sub(r"\1" + REDACTED + r"\3", value)
    value = _JWT_RE.sub(REDACTED, value)
    value = _AWS_KEY_RE.sub("AKIA" + REDACTED, value)
    value = _KEY_VALUE_RE.sub(_key_value, value)
    value = _CLI_SECRET_RE.sub(r"\1\2" + REDACTED + r"\2", value)
    value = _DB_ATTACHED_PASSWORD_RE.sub(r"\1\2 -p" + REDACTED, value)
    value = _IDENTIFIED_BY_RE.sub(r"\1 \2" + REDACTED + r"\2", value)
    value = _SQL_PASSWORD_ASSIGN_RE.sub(r"\1\2" + REDACTED + r"\2", value)
    return value


def _redact_mapping(value: Mapping[Any, Any]) -> dict[Any, Any]:
    result: dict[Any, Any] = {}
    for key, item in value.items():
        if isinstance(key, str) and key.lower() in _SENSITIVE_KEYS:
            result[key] = REDACTED
        else:
            result[key] = redact_value(item)
    return result


def redact_value(value: Any) -> Any:
    if isinstance(value, str):
        return redact_text(value)
    if isinstance(value, Mapping):
        return _redact_mapping(value)
    if isinstance(value, list):
        return [redact_value(item) for item in value]
    if isinstance(value, tuple):
        return tuple(redact_value(item) for item in value)
    return value


def redact_payload(payload: Mapping[str, Any] | None) -> dict[str, Any]:
    if not isinstance(payload, Mapping):
        return {}
    return _redact_mapping(payload)


class RedactionFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        # uvicorn 的 AccessFormatter 依赖 5 元组 args，不能像普通日志那样清空。
        if record.name == "uvicorn.access" and isinstance(record.args, tuple):
            if isinstance(record.msg, str):
                record.msg = redact_text(record.msg)
            record.args = tuple(redact_value(item) for item in record.args)
            return True
        try:
            message = record.getMessage()
        except Exception:
            message = f"{record.msg} {record.args!r}"
        record.msg = redact_text(message)
        record.args = ()
        return True


def install_log_redaction() -> None:
    targets = [logging.getLogger()]
    targets.extend(
        logging.getLogger(name)
        for name in (
            "uvicorn",
            "uvicorn.error",
            "uvicorn.access",
            "ops_agent",
            "core",
        )
    )
    for logger in targets:
        if not any(isinstance(item, RedactionFilter) for item in logger.filters):
            logger.addFilter(RedactionFilter())
        for handler in logger.handlers:
            if not any(isinstance(item, RedactionFilter) for item in handler.filters):
                handler.addFilter(RedactionFilter())
