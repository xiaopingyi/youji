"""通知渠道：钉钉机器人、SMTP 邮件与通用 Webhook。配置整体加密，接口只返回脱敏视图。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import smtplib
from fnmatch import fnmatch
import ssl
import time
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from typing import Any
from urllib.parse import parse_qsl, quote_plus, urlencode, urlparse, urlunparse

import httpx

from core.redaction import redact_text
from core.secret_store import SecretBox

SUPPORTED_EVENTS = ("schedule", "run_failed", "alert")
SUPPORTED_KINDS = ("dingtalk", "wecom", "feishu", "slack", "email", "webhook")
SUPPORTED_SEVERITIES = ("info", "warning", "critical")
SEVERITY_ORDER = {"info": 0, "warning": 1, "critical": 2}
MASK = "***"

# 投递失败后的重试策略：1 分钟起，指数退避，最多 5 次尝试（首次 + 4 次重试）
MAX_DELIVERY_ATTEMPTS = 5
DELIVERY_BACKOFF_BASE_SECONDS = 60
DELIVERY_BACKOFF_CAP_SECONDS = 3600
WEBHOOK_TIMEOUT_SECONDS = 10.0
_WEBHOOK_RESERVED_HEADERS = {
    "content-type",
    "content-length",
    "host",
    "transfer-encoding",
}


class NotificationError(RuntimeError):
    def __init__(self, message: str, *, response_code: int | None = None) -> None:
        super().__init__(message)
        self.response_code = response_code



def _normalize_events(events: list[str] | None) -> list[str]:
    result: list[str] = []
    for event in events or []:
        value = str(event).strip()
        if value in SUPPORTED_EVENTS and value not in result:
            result.append(value)
    if not result:
        raise NotificationError("至少选择一个通知事件")
    return result


def _normalize_recipients(value: Any) -> list[str]:
    if isinstance(value, str):
        raw_items = value.replace("；", ",").replace(";", ",").split(",")
    elif isinstance(value, list):
        raw_items = [str(item) for item in value]
    else:
        raw_items = []
    recipients: list[str] = []
    for item in raw_items:
        address = item.strip()
        if address and "@" in address and address not in recipients:
            recipients.append(address)
    if not recipients:
        raise NotificationError("至少填写一个有效的收件邮箱")
    return recipients


def _dingtalk_webhook(value: Any) -> str:
    webhook = str(value or "").strip()
    parsed = urlparse(webhook)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or not (
            parsed.hostname == "oapi.dingtalk.com"
            or parsed.hostname.endswith(".dingtalk.com")
        )
    ):
        raise NotificationError("钉钉 Webhook 必须是 https://oapi.dingtalk.com 地址")
    if not parsed.path.startswith("/robot/send"):
        raise NotificationError("钉钉 Webhook 路径必须是 /robot/send")
    return webhook


def _wecom_webhook(value: Any) -> str:
    webhook = str(value or "").strip()
    parsed = urlparse(webhook)
    if parsed.scheme != "https" or parsed.hostname != "qyapi.weixin.qq.com":
        raise NotificationError(
            "企业微信 Webhook 必须是 https://qyapi.weixin.qq.com 地址"
        )
    if not parsed.path.startswith("/cgi-bin/webhook/send"):
        raise NotificationError(
            "企业微信 Webhook 路径必须是 /cgi-bin/webhook/send"
        )
    if not dict(parse_qsl(parsed.query)).get("key"):
        raise NotificationError("企业微信 Webhook 缺少 key 参数")
    return webhook


def _feishu_webhook(value: Any) -> str:
    webhook = str(value or "").strip()
    parsed = urlparse(webhook)
    hosts = {"open.feishu.cn", "open.larksuite.com"}
    if parsed.scheme != "https" or parsed.hostname not in hosts:
        raise NotificationError(
            "飞书 Webhook 必须是 https://open.feishu.cn 或 "
            "https://open.larksuite.com 地址"
        )
    if not parsed.path.startswith("/open-apis/bot/v2/hook/"):
        raise NotificationError(
            "飞书 Webhook 路径必须是 /open-apis/bot/v2/hook/{token}"
        )
    return webhook


def _slack_webhook(value: Any) -> str:
    webhook = str(value or "").strip()
    parsed = urlparse(webhook)
    if parsed.scheme != "https" or parsed.hostname != "hooks.slack.com":
        raise NotificationError(
            "Slack Webhook 必须是 https://hooks.slack.com/services/... 地址"
        )
    if not parsed.path.startswith("/services/"):
        raise NotificationError("Slack Webhook 路径必须是 /services/{T}/{B}/{token}")
    return webhook


def _webhook_url(value: Any) -> str:
    """通用 Webhook 允许任意 http/https 目标，但不允许带用户信息的 URL。"""
    url = str(value or "").strip()
    if not url:
        raise NotificationError("Webhook 地址不能为空")
    if len(url) > 2000:
        raise NotificationError("Webhook 地址过长")
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise NotificationError("Webhook 必须是 http:// 或 https:// 地址")
    if parsed.username or parsed.password:
        raise NotificationError("Webhook 地址不要内嵌用户名密码，请改用请求头")
    try:
        parsed.port
    except ValueError as exc:
        raise NotificationError("Webhook 端口不合法") from exc
    return url


def _webhook_headers(value: Any) -> dict[str, str]:
    """额外请求头：接受 dict 或 "Key: Value" 多行文本。"""
    items: list[tuple[str, str]] = []
    if isinstance(value, dict):
        items = [(str(key), str(item)) for key, item in value.items()]
    elif isinstance(value, str):
        for line in value.splitlines():
            if not line.strip():
                continue
            if ":" not in line:
                raise NotificationError("请求头格式应为 Key: Value")
            key, _, item = line.partition(":")
            items.append((key.strip(), item.strip()))
    elif value:
        raise NotificationError("请求头必须是对象或 Key: Value 文本")
    if len(items) > 20:
        raise NotificationError("自定义请求头最多 20 个")
    headers: dict[str, str] = {}
    for key, item in items:
        if not key or len(key) > 64:
            raise NotificationError("请求头名称不合法")
        if any(ch.isspace() for ch in key) or any(ch in key for ch in ":：,;"):
            raise NotificationError(f"请求头名称不合法：{key}")
        if "\n" in item or "\r" in item or len(item) > 500:
            raise NotificationError(f"请求头 {key} 的值不合法")
        lowered = key.lower()
        if lowered in _WEBHOOK_RESERVED_HEADERS or lowered.startswith("x-ops-"):
            raise NotificationError(f"请求头 {key} 由系统保留，不能自定义")
        headers[key] = item
    return headers


def _mask_url(url: str) -> str:
    parsed = urlparse(url)
    query = [
        (key, MASK if key.lower() in {"access_token", "token", "key", "secret"} else value)
        for key, value in parse_qsl(parsed.query, keep_blank_values=True)
    ]
    return urlunparse(parsed._replace(query=urlencode(query))).replace(
        "%2A%2A%2A", MASK
    )


def validate_config(kind: str, config: dict[str, Any] | None) -> dict[str, Any]:
    values = dict(config or {})
    if kind == "dingtalk":
        webhook = _dingtalk_webhook(values.get("webhook"))
        secret = str(values.get("secret") or "").strip()
        return {"webhook": webhook, "secret": secret}
    if kind == "wecom":
        return {"webhook": _wecom_webhook(values.get("webhook"))}
    if kind == "slack":
        return {"webhook": _slack_webhook(values.get("webhook"))}
    if kind == "feishu":
        return {
            "webhook": _feishu_webhook(values.get("webhook")),
            "secret": str(values.get("secret") or "").strip(),
        }
    if kind == "webhook":
        payload_format = str(values.get("format") or "json").strip().lower()
        if payload_format not in ("json", "text"):
            raise NotificationError("Webhook 载荷格式只能是 json 或 text")
        return {
            "url": _webhook_url(values.get("url")),
            "secret": str(values.get("secret") or "").strip(),
            "format": payload_format,
            "headers": _webhook_headers(values.get("headers")),
        }
    if kind == "email":
        host = str(values.get("smtp_host") or "").strip()
        if not host:
            raise NotificationError("SMTP 主机不能为空")
        try:
            port = int(values.get("smtp_port") or 465)
        except (TypeError, ValueError) as exc:
            raise NotificationError("SMTP 端口必须是整数") from exc
        if not 1 <= port <= 65535:
            raise NotificationError("SMTP 端口必须在 1-65535 之间")
        security = str(values.get("security") or "ssl").strip().lower()
        if security not in ("ssl", "starttls", "none"):
            raise NotificationError("SMTP 加密方式只能是 ssl、starttls 或 none")
        mail_from = str(values.get("mail_from") or values.get("smtp_user") or "").strip()
        if "@" not in mail_from:
            raise NotificationError("发件人邮箱格式不正确")
        return {
            "smtp_host": host,
            "smtp_port": port,
            "smtp_user": str(values.get("smtp_user") or "").strip(),
            "smtp_password": str(values.get("smtp_password") or ""),
            "mail_from": mail_from,
            "mail_to": _normalize_recipients(values.get("mail_to")),
            "security": security,
        }
    raise NotificationError("只支持钉钉、企业微信、飞书、Slack、邮件与 Webhook 通知")


def _mask_webhook(webhook: str) -> str:
    return _mask_url(webhook)


def mask_config(kind: str, config: dict[str, Any]) -> dict[str, Any]:
    if kind == "dingtalk":
        masked = {
            "webhook": _mask_webhook(str(config.get("webhook") or "")),
            "secret_set": bool(config.get("secret")),
        }
        if config.get("secret"):
            masked["secret"] = MASK
        return masked
    if kind in ("wecom", "feishu", "slack"):
        masked = {
            "webhook": _mask_webhook(str(config.get("webhook") or "")),
            "secret_set": bool(config.get("secret")),
        }
        if config.get("secret"):
            masked["secret"] = MASK
        return masked
    if kind == "webhook":
        headers = config.get("headers") or {}
        masked = {
            "url": _mask_url(str(config.get("url") or "")),
            "format": config.get("format") or "json",
            "secret_set": bool(config.get("secret")),
            "headers": {str(key): MASK for key in headers},
        }
        if config.get("secret"):
            masked["secret"] = MASK
        return masked
    return {
        "smtp_host": config.get("smtp_host"),
        "smtp_port": config.get("smtp_port"),
        "smtp_user": config.get("smtp_user"),
        "mail_from": config.get("mail_from"),
        "mail_to": config.get("mail_to") or [],
        "security": config.get("security"),
        "password_set": bool(config.get("smtp_password")),
    }


def merge_config(
    kind: str, existing: dict[str, Any], incoming: dict[str, Any]
) -> dict[str, Any]:
    """更新时保留未重新输入的密钥：掩码值或空值视为沿用原配置。"""
    values = dict(incoming)
    if kind == "dingtalk":
        webhook = str(values.get("webhook") or "")
        if not webhook or MASK in webhook:
            values["webhook"] = existing.get("webhook")
        secret = str(values.get("secret") or "")
        if not secret or secret == MASK:
            values["secret"] = existing.get("secret")
    elif kind in ("wecom", "feishu", "slack"):
        webhook = str(values.get("webhook") or "")
        if not webhook or MASK in webhook:
            values["webhook"] = existing.get("webhook")
        secret = str(values.get("secret") or "")
        if not secret or secret == MASK:
            values["secret"] = existing.get("secret")
    elif kind == "webhook":
        url = str(values.get("url") or "")
        if not url or MASK in url:
            values["url"] = existing.get("url")
        secret = str(values.get("secret") or "")
        if not secret or secret == MASK:
            values["secret"] = existing.get("secret")
        incoming_headers = _webhook_headers(values.get("headers"))
        previous = existing.get("headers") or {}
        merged_headers: dict[str, str] = {}
        for key, item in incoming_headers.items():
            if item == MASK:
                if key in previous:
                    merged_headers[key] = str(previous[key])
            else:
                merged_headers[key] = item
        values["headers"] = merged_headers
    elif kind == "email":
        password = str(values.get("smtp_password") or "")
        if not password or password == MASK:
            values["smtp_password"] = existing.get("smtp_password")
    return validate_config(kind, values)


def _signed_dingtalk_url(webhook: str, secret: str) -> str:
    if not secret:
        return webhook
    timestamp = str(round(time.time() * 1000))
    string_to_sign = f"{timestamp}\n{secret}"
    digest = hmac.new(
        secret.encode("utf-8"), string_to_sign.encode("utf-8"), hashlib.sha256
    ).digest()
    sign = quote_plus(base64.b64encode(digest))
    separator = "&" if "?" in webhook else "?"
    return f"{webhook}{separator}timestamp={timestamp}&sign={sign}"


def send_dingtalk(config: dict[str, Any], title: str, content: str) -> None:
    payload = {
        "msgtype": "markdown",
        "markdown": {
            "title": title,
            "text": f"### {title}\n\n{content}",
        },
    }
    url = _signed_dingtalk_url(str(config["webhook"]), str(config.get("secret") or ""))
    try:
        response = httpx.post(url, json=payload, timeout=10.0)
        response.raise_for_status()
        data = response.json()
    except httpx.HTTPError as exc:
        raise NotificationError(f"钉钉请求失败：{exc}") from exc
    except ValueError as exc:
        raise NotificationError("钉钉返回了无法解析的响应") from exc
    if int(data.get("errcode") or 0) != 0:
        raise NotificationError(f"钉钉返回错误：{data.get('errmsg') or data}")


def send_email(config: dict[str, Any], title: str, content: str) -> None:
    message = EmailMessage()
    message["Subject"] = title
    message["From"] = str(config["mail_from"])
    message["To"] = ", ".join(config["mail_to"])
    message.set_content(content)
    host = str(config["smtp_host"])
    port = int(config["smtp_port"])
    security = str(config.get("security") or "ssl")
    try:
        if security == "ssl":
            client: smtplib.SMTP = smtplib.SMTP_SSL(
                host, port, timeout=15, context=ssl.create_default_context()
            )
        else:
            client = smtplib.SMTP(host, port, timeout=15)
        with client:
            client.ehlo()
            if security == "starttls":
                client.starttls(context=ssl.create_default_context())
                client.ehlo()
            user = str(config.get("smtp_user") or "")
            if user:
                client.login(user, str(config.get("smtp_password") or ""))
            client.send_message(message)
    except (smtplib.SMTPException, OSError) as exc:
        raise NotificationError(f"邮件发送失败：{exc}") from exc


def send_webhook(
    config: dict[str, Any],
    title: str,
    content: str,
    *,
    event: str | None = None,
) -> int:
    """通用 Webhook：POST 到用户配置的地址，返回 HTTP 状态码。

    载荷默认是结构化 JSON；`format=text` 时发送 Markdown 文本。
    配置了 secret 时用 HMAC-SHA256 对 `时间戳.请求体` 签名，放在
    `X-Ops-Signature: sha256=<hex>`，配合 `X-Ops-Timestamp` 校验。
    """
    payload_format = str(config.get("format") or "json")
    timestamp = str(int(time.time()))
    if payload_format == "text":
        body = f"### {title}\n\n{content}"
        content_type = "text/plain; charset=utf-8"
    else:
        body = json.dumps(
            {
                "source": "ops-agent",
                "event": event or "",
                "title": title,
                "content": content,
                "timestamp": timestamp,
            },
            ensure_ascii=False,
        )
        content_type = "application/json; charset=utf-8"
    headers = dict(config.get("headers") or {})
    headers["Content-Type"] = content_type
    if event:
        headers["X-Ops-Event"] = event
    headers["X-Ops-Timestamp"] = timestamp
    secret = str(config.get("secret") or "")
    if secret:
        signature = hmac.new(
            secret.encode("utf-8"),
            f"{timestamp}.{body}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        headers["X-Ops-Signature"] = f"sha256={signature}"
    try:
        response = httpx.post(
            str(config["url"]),
            content=body.encode("utf-8"),
            headers=headers,
            timeout=WEBHOOK_TIMEOUT_SECONDS,
        )
    except httpx.HTTPError as exc:
        raise NotificationError(f"Webhook 请求失败：{exc}") from exc
    if response.status_code >= 400:
        raise NotificationError(
            f"Webhook 返回 HTTP {response.status_code}",
            response_code=response.status_code,
        )
    return response.status_code


def _truncate_utf8(text: str, max_bytes: int) -> str:
    """按 UTF-8 字节截断，避免把多字节字符切坏。"""
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    return raw[:max_bytes].decode("utf-8", errors="ignore")


def send_wecom(config: dict[str, Any], title: str, content: str) -> int:
    """企业微信群机器人：markdown 消息，正文上限 4096 字节。"""
    body = _truncate_utf8(f"**{title}**\n{content}", 4000)
    payload = {"msgtype": "markdown", "markdown": {"content": body}}
    try:
        response = httpx.post(str(config["webhook"]), json=payload, timeout=10.0)
        data = response.json()
    except httpx.HTTPError as exc:
        raise NotificationError(f"企业微信请求失败：{exc}") from exc
    except ValueError as exc:
        raise NotificationError("企业微信返回了无法解析的响应") from exc
    if int(data.get("errcode") or 0) != 0:
        raise NotificationError(
            f"企业微信返回错误：{data.get('errmsg') or data}",
            response_code=response.status_code,
        )
    return response.status_code


def _feishu_signature(timestamp: str, secret: str) -> str:
    string_to_sign = f"{timestamp}\n{secret}"
    digest = hmac.new(
        string_to_sign.encode("utf-8"), b"", hashlib.sha256
    ).digest()
    return base64.b64encode(digest).decode("utf-8")


def send_feishu(config: dict[str, Any], title: str, content: str) -> int:
    """飞书自定义机器人：文本消息，开启签名时带 timestamp/sign。"""
    body = _truncate_utf8(f"{title}\n{content}", 20_000)
    payload: dict[str, Any] = {
        "msg_type": "text",
        "content": {"text": body},
    }
    secret = str(config.get("secret") or "")
    if secret:
        timestamp = str(int(time.time()))
        payload["timestamp"] = timestamp
        payload["sign"] = _feishu_signature(timestamp, secret)
    try:
        response = httpx.post(str(config["webhook"]), json=payload, timeout=10.0)
        data = response.json()
    except httpx.HTTPError as exc:
        raise NotificationError(f"飞书请求失败：{exc}") from exc
    except ValueError as exc:
        raise NotificationError("飞书返回了无法解析的响应") from exc
    code = data.get("code", data.get("StatusCode"))
    if code not in (None, 0):
        message = data.get("msg") or data.get("StatusMessage") or data
        raise NotificationError(
            f"飞书返回错误：{message}", response_code=response.status_code
        )
    return response.status_code


def send_slack(config: dict[str, Any], title: str, content: str) -> int:
    """Slack Incoming Webhook：mrkdwn 文本，单条上限约 4000 字符。"""
    body = f"*{title}*\n{content}"
    if len(body) > 3500:
        body = body[:3500] + "\n…（已截断）"
    try:
        response = httpx.post(
            str(config["webhook"]), json={"text": body}, timeout=10.0
        )
    except httpx.HTTPError as exc:
        raise NotificationError(f"Slack 请求失败：{exc}") from exc
    if response.status_code >= 400:
        detail = (response.text or "").strip()[:200]
        raise NotificationError(
            f"Slack 返回 HTTP {response.status_code}：{detail or '无响应体'}",
            response_code=response.status_code,
        )
    return response.status_code


def _send(
    kind: str,
    config: dict[str, Any],
    title: str,
    content: str,
    *,
    event: str | None = None,
) -> dict[str, Any]:
    safe_title = redact_text(title)[:200]
    safe_content = redact_text(content)[:8000]
    if kind == "dingtalk":
        send_dingtalk(config, safe_title, safe_content)
        return {"response_code": None}
    if kind == "wecom":
        return {"response_code": send_wecom(config, safe_title, safe_content)}
    if kind == "feishu":
        return {"response_code": send_feishu(config, safe_title, safe_content)}
    if kind == "slack":
        return {"response_code": send_slack(config, safe_title, safe_content)}
    if kind == "email":
        send_email(config, safe_title, safe_content)
        return {"response_code": None}
    if kind == "webhook":
        return {
            "response_code": send_webhook(
                config, safe_title, safe_content, event=event
            )
        }
    raise NotificationError(f"不支持的通知类型：{kind}")


class NotificationService:
    def __init__(self, repo: Any, secret_box: SecretBox) -> None:
        self.repo = repo
        self.secret_box = secret_box

    def _decrypt(self, record: Any) -> dict[str, Any]:
        raw = self.secret_box.decrypt(record.config_ciphertext)
        if not raw:
            raise NotificationError("通知配置为空")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise NotificationError("通知配置损坏") from exc
        return dict(data)

    def serialize(self, record: Any) -> dict[str, Any]:
        config = self._decrypt(record)
        return {
            "id": record.id,
            "name": record.name,
            "kind": record.kind,
            "enabled": record.enabled,
            "events": list(record.events or []),
            "config": mask_config(record.kind, config),
            "created_at": record.created_at,
            "updated_at": record.updated_at,
        }

    def list_channels(self) -> list[Any]:
        return self.repo.list_notification_channels()

    def create_channel(
        self,
        *,
        name: str,
        kind: str,
        config: dict[str, Any],
        events: list[str],
        enabled: bool,
    ) -> Any:
        normalized = validate_config(kind, config)
        return self.repo.create_notification_channel(
            name=name,
            kind=kind,
            config_ciphertext=self.secret_box.encrypt(
                json.dumps(normalized, ensure_ascii=False)
            )
            or "",
            events=_normalize_events(events),
            enabled=enabled,
        )

    def update_channel(
        self, channel_id: str, **fields: Any
    ) -> Any | None:
        record = self.repo.get_notification_channel(channel_id)
        if record is None:
            return None
        updates: dict[str, Any] = {}
        if fields.get("name") is not None:
            updates["name"] = fields["name"]
        if fields.get("enabled") is not None:
            updates["enabled"] = fields["enabled"]
        if fields.get("events") is not None:
            updates["events"] = _normalize_events(fields["events"])
        if fields.get("config") is not None:
            kind = str(fields.get("kind") or record.kind)
            existing = self._decrypt(record)
            merged = merge_config(kind, existing, fields["config"])
            updates["config_ciphertext"] = self.secret_box.encrypt(
                json.dumps(merged, ensure_ascii=False)
            ) or ""
            updates["kind"] = kind
        return self.repo.update_notification_channel(channel_id, **updates)

    def test_channel(self, channel_id: str) -> None:
        record = self.repo.get_notification_channel(channel_id)
        if record is None:
            raise NotificationError("通知渠道不存在")
        config = self._decrypt(record)
        _send(
            record.kind,
            config,
            "[Ops Agent] 通知渠道测试",
            f"渠道：{record.name}\n类型：{record.kind}\n时间：{time.strftime('%Y-%m-%d %H:%M:%S')}\n"
            "如果你收到这条消息，说明通知链路已打通。",
        )

    # ---------- 路由规则 ----------

    def list_routes(self) -> list[Any]:
        lister = getattr(self.repo, "list_notification_routes", None)
        return lister() if lister is not None else []

    def get_route(self, route_id: str) -> Any | None:
        getter = getattr(self.repo, "get_notification_route", None)
        return getter(route_id) if getter is not None else None

    @staticmethod
    def serialize_route(record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "name": record.name,
            "scope": "server" if record.server_id else (
                "project" if record.workspace_id else "global"
            ),
            "workspace_id": record.workspace_id,
            "server_id": record.server_id,
            "events": list(record.events or []),
            "metric_glob": record.metric_glob,
            "min_severity": record.min_severity,
            "channel_ids": list(record.channel_ids or []),
            "enabled": record.enabled,
            "created_at": record.created_at,
            "updated_at": record.updated_at,
        }

    def _resolve_channel_ids(
        self,
        event: str,
        *,
        workspace_id: str | None,
        server_id: str | None,
        severity: str | None,
        metric: str | None = None,
    ) -> set[str] | None:
        """返回命中的渠道集合；没有路由覆盖该事件/作用域时返回 None（走默认全发）。

        只要存在覆盖该事件与作用域的路由，就以路由为准；级别不够时返回空集合
        （即"静默"），不会回退成全部渠道，避免用户按级别收敛后仍被低级别噪音刷屏。
        """
        routes = self.list_routes()
        if not routes:
            return None
        actual_rank = SEVERITY_ORDER.get(str(severity or "info"), 0)
        best_rank = (0, 0)
        selected: set[str] = set()
        scope_hit = False
        for route in routes:
            if not getattr(route, "enabled", True):
                continue
            if event not in (route.events or []):
                continue
            if route.server_id:
                if not server_id or route.server_id != server_id:
                    continue
                tier = 3
            elif route.workspace_id:
                if not workspace_id or route.workspace_id != workspace_id:
                    continue
                tier = 2
            else:
                tier = 1
            scope_hit = True
            metric_glob = str(getattr(route, "metric_glob", None) or "").strip()
            if metric_glob:
                # 指标过滤只对告警有意义；非 alert 事件已由 events 限定
                if event != "alert" or not metric or not fnmatch(metric, metric_glob):
                    continue
            if event == "alert":
                min_rank = SEVERITY_ORDER.get(
                    str(route.min_severity or "info"), 0
                )
                if actual_rank < min_rank:
                    continue
            # 同作用域内，带指标过滤的路由更具体
            rank = (tier, 1 if metric_glob else 0)
            channels = set(route.channel_ids or [])
            if rank > best_rank:
                best_rank = rank
                selected = channels
            elif rank == best_rank:
                selected |= channels
        if not scope_hit:
            return None
        return selected

    # ---------- 投递记录与重试 ----------

    @staticmethod
    def _backoff_seconds(attempts: int) -> int:
        delay = DELIVERY_BACKOFF_BASE_SECONDS * (2 ** max(0, attempts - 1))
        return min(delay, DELIVERY_BACKOFF_CAP_SECONDS)

    def _record_delivery(self, **fields: Any) -> Any | None:
        creator = getattr(self.repo, "create_notification_delivery", None)
        if creator is None:
            return None
        try:
            return creator(**fields)
        except Exception as exc:  # noqa: BLE001 - 记账失败不影响通知本身
            print(f"[notify] 投递记录写入失败：{exc}", flush=True)
            return None

    def _deliver(
        self,
        record: Any,
        *,
        event: str,
        title: str,
        content: str,
        attempts: int,
    ) -> dict[str, Any]:
        try:
            meta = _send(
                record.kind,
                self._decrypt(record),
                title,
                content,
                event=event,
            )
            return {
                "ok": True,
                "response_code": meta.get("response_code"),
                "error": None,
                "attempts": attempts,
            }
        except Exception as exc:  # noqa: BLE001 - 渠道异常统一转成结果
            return {
                "ok": False,
                "response_code": getattr(exc, "response_code", None),
                "error": redact_text(str(exc))[:300],
                "attempts": attempts,
            }

    def list_deliveries(
        self, *, limit: int = 50, event: str | None = None
    ) -> list[Any]:
        lister = getattr(self.repo, "list_notification_deliveries", None)
        if lister is None:
            return []
        return lister(limit=limit, event=event)

    @staticmethod
    def serialize_delivery(record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "channel_id": record.channel_id,
            "channel_name": record.channel_name,
            "kind": record.kind,
            "event": record.event,
            "title": record.title,
            "status": record.status,
            "attempts": record.attempts,
            "response_code": record.response_code,
            "error": record.error,
            "next_retry_at": record.next_retry_at,
            "created_at": record.created_at,
            "updated_at": record.updated_at,
        }

    def notify(
        self,
        event: str,
        *,
        title: str,
        content: str,
        channel_ids: list[str] | None = None,
        workspace_id: str | None = None,
        server_id: str | None = None,
        severity: str | None = None,
        metric: str | None = None,
    ) -> list[dict[str, Any]]:
        if event not in SUPPORTED_EVENTS:
            return []
        records = self.list_channels()
        if channel_ids is not None:
            # 显式指定渠道（如定时任务绑定）优先，不受路由影响
            allowed = set(channel_ids)
            records = [record for record in records if record.id in allowed]
        else:
            routed = self._resolve_channel_ids(
                event,
                workspace_id=workspace_id,
                server_id=server_id,
                severity=severity,
                metric=metric,
            )
            if routed is not None:
                records = [record for record in records if record.id in routed]
        results: list[dict[str, Any]] = []
        now = datetime.now(timezone.utc)
        for record in records:
            if not record.enabled or event not in (record.events or []):
                continue
            outcome = self._deliver(
                record,
                event=event,
                title=title,
                content=content,
                attempts=1,
            )
            status = "sent" if outcome["ok"] else "failed"
            next_retry_at = None
            if not outcome["ok"] and outcome["attempts"] < MAX_DELIVERY_ATTEMPTS:
                next_retry_at = now + timedelta(
                    seconds=self._backoff_seconds(outcome["attempts"])
                )
            self._record_delivery(
                channel_id=record.id,
                channel_name=record.name,
                kind=record.kind,
                event=event,
                title=redact_text(title)[:200],
                content=redact_text(content)[:8000],
                status=status,
                attempts=outcome["attempts"],
                response_code=outcome["response_code"],
                error=outcome["error"],
                next_retry_at=next_retry_at,
            )
            item: dict[str, Any] = {
                "channel_id": record.id,
                "name": record.name,
                "ok": outcome["ok"],
            }
            if not outcome["ok"]:
                item["error"] = outcome["error"]
            if next_retry_at is not None:
                item["next_retry_at"] = next_retry_at
            results.append(item)
        return results

    def _apply_retry(self, delivery: Any, *, now: datetime) -> bool:
        updater = getattr(self.repo, "update_notification_delivery", None)
        if updater is None:
            return False
        channel = self.repo.get_notification_channel(delivery.channel_id)
        if channel is None or not channel.enabled:
            updater(
                delivery.id,
                status="dropped",
                next_retry_at=None,
                error="通知渠道已删除或停用",
            )
            return False
        attempts = int(delivery.attempts or 0) + 1
        outcome = self._deliver(
            channel,
            event=delivery.event,
            title=delivery.title,
            content=delivery.content,
            attempts=attempts,
        )
        fields: dict[str, Any] = {
            "attempts": attempts,
            "status": "sent" if outcome["ok"] else "failed",
            "response_code": outcome["response_code"],
            "error": outcome["error"],
            "next_retry_at": None,
        }
        if not outcome["ok"] and attempts < MAX_DELIVERY_ATTEMPTS:
            fields["next_retry_at"] = now + timedelta(
                seconds=self._backoff_seconds(attempts)
            )
        updater(delivery.id, **fields)
        return True

    def retry_pending_deliveries(self, *, limit: int = 20) -> int:
        """Worker 周期调用：把到期的失败投递再试一次。"""
        lister = getattr(self.repo, "list_retryable_notification_deliveries", None)
        if lister is None:
            return 0
        now = datetime.now(timezone.utc)
        count = 0
        for delivery in lister(now=now, limit=limit):
            if self._apply_retry(delivery, now=now):
                count += 1
        return count

    def retry_delivery(self, delivery_id: str) -> Any | None:
        """手动重发：忽略退避时间；已成功的投递也可以再发一次。"""
        getter = getattr(self.repo, "get_notification_delivery", None)
        if getter is None:
            return None
        delivery = getter(delivery_id)
        if delivery is None:
            return None
        self._apply_retry(delivery, now=datetime.now(timezone.utc))
        return getter(delivery_id)


def format_schedule_report(
    *,
    task_name: str,
    status: str,
    workspace_name: str | None = None,
    project_alias: str | None = None,
    answer: str | None = None,
    error: str | None,
    run_id: str,
    finished_at: Any,
) -> tuple[str, str]:
    status_text = {
        "succeeded": "成功",
        "failed": "失败",
        "cancelled": "已取消",
    }.get(status, status)
    title = f"定时任务{'完成' if status == 'succeeded' else '异常'}：{task_name}"
    lines = [
        f"- 任务：{task_name}",
        f"- 状态：{status_text}",
        f"- 工作区：{workspace_name or '未绑定'}",
        f"- 环境：{project_alias or '全部'}",
        f"- 完成时间：{finished_at.strftime('%Y-%m-%d %H:%M:%S') if finished_at else '-'}",
        f"- 运行 ID：{run_id}",
    ]
    if error:
        lines.extend(["", "错误信息：", error[:1500]])
    elif answer:
        lines.extend(["", "巡检结论：", answer[:3000]])
    lines.extend(["", "—— 由 Ops Agent 自动发送"])
    return title, "\n".join(lines)


def format_failure_report(
    *,
    session_title: str | None,
    question: str,
    error: str | None,
    run_id: str,
    finished_at: Any,
) -> tuple[str, str]:
    title = "Ops Agent 运行失败"
    lines = [
        f"- 会话：{session_title or '未命名会话'}",
        f"- 问题：{question[:300]}",
        f"- 完成时间：{finished_at.strftime('%Y-%m-%d %H:%M:%S') if finished_at else '-'}",
        f"- 运行 ID：{run_id}",
        "",
        "错误信息：",
        (error or "未知错误")[:1500],
        "",
        "—— 由 Ops Agent 自动发送",
    ]
    return title, "\n".join(lines)
