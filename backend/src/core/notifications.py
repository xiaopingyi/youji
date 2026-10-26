"""通知渠道：钉钉机器人与 SMTP 邮件。配置整体加密，接口只返回脱敏视图。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import smtplib
import ssl
import time
from email.message import EmailMessage
from typing import Any
from urllib.parse import parse_qsl, quote_plus, urlencode, urlparse, urlunparse

import httpx

from core.redaction import redact_text
from core.secret_store import SecretBox

SUPPORTED_EVENTS = ("schedule", "run_failed", "alert")
SUPPORTED_KINDS = ("dingtalk", "email")
MASK = "***"


class NotificationError(RuntimeError):
    pass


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


def validate_config(kind: str, config: dict[str, Any] | None) -> dict[str, Any]:
    values = dict(config or {})
    if kind == "dingtalk":
        webhook = _dingtalk_webhook(values.get("webhook"))
        secret = str(values.get("secret") or "").strip()
        return {"webhook": webhook, "secret": secret}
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
    raise NotificationError("只支持钉钉与邮件通知")


def _mask_webhook(webhook: str) -> str:
    parsed = urlparse(webhook)
    query = [
        (key, MASK if key.lower() in {"access_token", "token"} else value)
        for key, value in parse_qsl(parsed.query, keep_blank_values=True)
    ]
    return urlunparse(parsed._replace(query=urlencode(query))).replace(
        "%2A%2A%2A", MASK
    )


def mask_config(kind: str, config: dict[str, Any]) -> dict[str, Any]:
    if kind == "dingtalk":
        masked = {
            "webhook": _mask_webhook(str(config.get("webhook") or "")),
            "secret_set": bool(config.get("secret")),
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


def _send(kind: str, config: dict[str, Any], title: str, content: str) -> None:
    safe_title = redact_text(title)[:200]
    safe_content = redact_text(content)[:8000]
    if kind == "dingtalk":
        send_dingtalk(config, safe_title, safe_content)
    elif kind == "email":
        send_email(config, safe_title, safe_content)
    else:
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

    def notify(
        self,
        event: str,
        *,
        title: str,
        content: str,
        channel_ids: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        if event not in SUPPORTED_EVENTS:
            return []
        records = self.list_channels()
        if channel_ids is not None:
            allowed = set(channel_ids)
            records = [record for record in records if record.id in allowed]
        results: list[dict[str, Any]] = []
        for record in records:
            if not record.enabled or event not in (record.events or []):
                continue
            try:
                _send(record.kind, self._decrypt(record), title, content)
                results.append(
                    {"channel_id": record.id, "name": record.name, "ok": True}
                )
            except Exception as exc:
                results.append(
                    {
                        "channel_id": record.id,
                        "name": record.name,
                        "ok": False,
                        "error": redact_text(str(exc))[:300],
                    }
                )
        return results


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
