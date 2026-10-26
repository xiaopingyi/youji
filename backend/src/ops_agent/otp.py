"""TOTP 凭据、otpauth 解析与密码保护的备份导入导出。"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import struct
from datetime import datetime, timezone
from typing import Any, Iterable
from urllib.parse import parse_qs, quote, unquote, urlsplit

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

from core.secret_store import SecretBox, SecretStoreError

_ALGORITHMS = {
    "SHA1": hashlib.sha1,
    "SHA256": hashlib.sha256,
    "SHA512": hashlib.sha512,
}
_BACKUP_VERSION = 1
_BACKUP_KDF = "pbkdf2-sha256"
_BACKUP_ITERATIONS = 390_000


class OtpError(ValueError):
    pass


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def normalize_secret(value: str) -> str:
    raw = "".join(str(value or "").split()).replace("-", "").upper().rstrip("=")
    if not raw:
        raise OtpError("动态口令密钥不能为空")
    padded = raw + "=" * ((8 - len(raw) % 8) % 8)
    try:
        decoded = base64.b32decode(padded, casefold=True)
    except (binascii.Error, ValueError) as exc:
        raise OtpError("动态口令密钥不是有效的 Base32") from exc
    if len(decoded) < 10:
        raise OtpError("动态口令密钥过短")
    return raw


def _secret_bytes(secret: str) -> bytes:
    normalized = normalize_secret(secret)
    padded = normalized + "=" * ((8 - len(normalized) % 8) % 8)
    return base64.b32decode(padded, casefold=True)


def _totp_values(
    secret: str,
    *,
    at: datetime | None = None,
    period: int = 30,
    digits: int = 6,
    algorithm: str = "SHA1",
) -> tuple[str, int]:
    if algorithm not in _ALGORITHMS:
        raise OtpError("不支持的动态口令算法")
    if digits not in (6, 8):
        raise OtpError("动态口令位数只能是 6 或 8")
    if not 15 <= int(period) <= 300:
        raise OtpError("动态口令周期必须在 15-300 秒之间")
    moment = at or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    timestamp = int(moment.timestamp())
    counter = timestamp // int(period)
    digest = hmac.new(
        _secret_bytes(secret),
        struct.pack(">Q", counter),
        _ALGORITHMS[algorithm],
    ).digest()
    offset = digest[-1] & 0x0F
    value = (
        int.from_bytes(digest[offset : offset + 4], "big") & 0x7FFFFFFF
    ) % (10**digits)
    remaining = int(period) - (timestamp % int(period))
    return str(value).zfill(digits), remaining


def totp_code(
    secret: str,
    *,
    at: datetime | None = None,
    period: int = 30,
    digits: int = 6,
    algorithm: str = "SHA1",
) -> tuple[str, int]:
    return _totp_values(
        secret, at=at, period=period, digits=digits, algorithm=algorithm
    )


def _proto_varint(data: bytes, pos: int) -> tuple[int, int]:
    value = 0
    shift = 0
    while pos < len(data):
        byte = data[pos]
        pos += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, pos
        shift += 7
        if shift >= 64:
            break
    raise OtpError("Authenticator 导出数据已被截断")


def _proto_fields(data: bytes) -> list[tuple[int, int, Any]]:
    fields: list[tuple[int, int, Any]] = []
    pos = 0
    while pos < len(data):
        key, pos = _proto_varint(data, pos)
        number, wire_type = key >> 3, key & 0x07
        if number <= 0:
            raise OtpError("Authenticator 导出数据格式无效")
        if wire_type == 0:
            value, pos = _proto_varint(data, pos)
        elif wire_type == 1:
            if pos + 8 > len(data):
                raise OtpError("Authenticator 导出数据已被截断")
            value = data[pos : pos + 8]
            pos += 8
        elif wire_type == 2:
            length, pos = _proto_varint(data, pos)
            if pos + length > len(data):
                raise OtpError("Authenticator 导出数据已被截断")
            value = data[pos : pos + length]
            pos += length
        elif wire_type == 5:
            if pos + 4 > len(data):
                raise OtpError("Authenticator 导出数据已被截断")
            value = data[pos : pos + 4]
            pos += 4
        else:
            raise OtpError("Authenticator 导出数据格式无效")
        fields.append((number, wire_type, value))
    return fields


def _proto_value(
    fields: list[tuple[int, int, Any]],
    number: int,
    wire_type: int,
    default: Any,
) -> Any:
    for field_number, field_wire_type, value in fields:
        if field_number == number and field_wire_type == wire_type:
            return value
    return default


_MIGRATION_ALGORITHMS = {0: "SHA1", 1: "SHA1", 2: "SHA256", 3: "SHA512"}
_MIGRATION_DIGITS = {0: 6, 1: 6, 2: 8}


def _migration_entry(fields: list[tuple[int, int, Any]]) -> dict[str, Any]:
    secret = _proto_value(fields, 1, 2, b"")
    label = _proto_value(fields, 2, 2, b"").decode("utf-8", errors="replace").strip()
    issuer_field = (
        _proto_value(fields, 3, 2, b"").decode("utf-8", errors="replace").strip()
    )
    algorithm_id = int(_proto_value(fields, 4, 0, 0))
    digits_id = int(_proto_value(fields, 5, 0, 0))
    type_id = int(_proto_value(fields, 6, 0, 2))
    display = f"{issuer_field}:{label}" if issuer_field and label else (label or issuer_field)
    if type_id == 1:
        raise OtpError("Google Authenticator 导出的是计数器型 HOTP，暂不支持")
    if type_id not in (0, 2):
        raise OtpError("不支持的动态口令类型")
    if algorithm_id not in _MIGRATION_ALGORITHMS:
        raise OtpError("动态口令使用了不支持的算法（MD5）")
    if digits_id not in _MIGRATION_DIGITS:
        raise OtpError("动态口令位数无效")
    if not secret:
        raise OtpError("导出条目缺少密钥")
    label_issuer, account = "", label
    if ":" in label:
        label_issuer, account = [part.strip() for part in label.split(":", 1)]
    issuer = issuer_field or label_issuer
    name = f"{issuer}:{account}" if issuer and account else (issuer or account)
    secret_b32 = base64.b32encode(secret).decode("ascii").rstrip("=")
    try:
        normalized = normalize_secret(secret_b32)
    except OtpError as exc:
        raise OtpError(f"{display or '动态口令'}：{exc}") from exc
    return {
        "name": name or display or "动态口令",
        "issuer": issuer or None,
        "account": account or None,
        "secret": normalized,
        "algorithm": _MIGRATION_ALGORITHMS[algorithm_id],
        "digits": _MIGRATION_DIGITS[digits_id],
        "period": 30,
    }


def parse_otpauth_migration_uri(uri: str) -> list[dict[str, Any]]:
    try:
        parsed = urlsplit(str(uri or "").strip())
    except ValueError as exc:
        raise OtpError("Authenticator 导出链接格式无效") from exc
    if parsed.scheme.lower() != "otpauth-migration":
        raise OtpError("不是 Authenticator 导出链接")
    query = parse_qs(parsed.query, keep_blank_values=True)
    data = (query.get("data") or [""])[0].strip().replace(" ", "+")
    if not data:
        raise OtpError("Authenticator 导出链接缺少 data")
    payload = data.replace("-", "+").replace("_", "/")
    payload += "=" * ((4 - len(payload) % 4) % 4)
    try:
        blob = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise OtpError("Authenticator 导出数据不是有效的 Base64") from exc
    try:
        fields = _proto_fields(blob)
        entries = [
            value
            for number, wire_type, value in fields
            if number == 1 and wire_type == 2
        ]
        if not entries:
            raise OtpError("Authenticator 导出数据中没有动态口令")
        results: list[dict[str, Any]] = []
        for entry in entries:
            try:
                results.append(_migration_entry(_proto_fields(entry)))
            except OtpError as exc:
                results.append({"name": "迁移条目", "error": str(exc)})
        return results
    except OtpError:
        raise
    except (ValueError, IndexError) as exc:
        raise OtpError("Authenticator 导出数据格式无效") from exc


def parse_otpauth_uri(uri: str) -> dict[str, Any]:
    value = str(uri or "").strip()
    try:
        parsed = urlsplit(value)
    except ValueError as exc:
        raise OtpError("otpauth 链接格式无效") from exc
    if parsed.scheme.lower() != "otpauth":
        raise OtpError("只支持 otpauth://totp/ 链接")
    if parsed.netloc.lower() != "totp":
        raise OtpError("当前只支持 TOTP，不支持 HOTP")
    query = parse_qs(parsed.query, keep_blank_values=True)
    secret = (query.get("secret") or [""])[0]
    if not secret:
        raise OtpError("otpauth 链接缺少 secret")
    label = unquote(parsed.path.lstrip("/")).strip()
    label_issuer, label_account = "", label
    if ":" in label:
        label_issuer, label_account = [
            part.strip() for part in label.split(":", 1)
        ]
    issuer = (query.get("issuer") or [label_issuer or ""])[0].strip()
    account = label_account.strip()
    algorithm = (query.get("algorithm") or ["SHA1"])[0].strip().upper()
    if algorithm not in _ALGORITHMS:
        raise OtpError("不支持的动态口令算法")
    try:
        digits = int((query.get("digits") or ["6"])[0])
        period = int((query.get("period") or ["30"])[0])
    except ValueError as exc:
        raise OtpError("otpauth 链接中的 digits 或 period 无效") from exc
    if digits not in (6, 8):
        raise OtpError("动态口令位数只能是 6 或 8")
    if not 15 <= period <= 300:
        raise OtpError("动态口令周期必须在 15-300 秒之间")
    name = f"{issuer}:{account}" if issuer and account else (issuer or account)
    return {
        "name": name or "动态口令",
        "issuer": issuer or None,
        "account": account or None,
        "secret": normalize_secret(secret),
        "algorithm": algorithm,
        "digits": digits,
        "period": period,
    }


def build_otpauth_uri(
    *,
    name: str,
    issuer: str | None,
    account: str | None,
    secret: str,
    algorithm: str,
    digits: int,
    period: int,
) -> str:
    label = name
    if issuer and account:
        label = f"{issuer}:{account}"
    elif issuer:
        label = issuer
    params = {
        "secret": secret,
        "algorithm": algorithm,
        "digits": str(digits),
        "period": str(period),
    }
    if issuer:
        params["issuer"] = issuer
    query = "&".join(
        f"{quote(key, safe='')}={quote(value, safe='')}"
        for key, value in params.items()
    )
    return f"otpauth://totp/{quote(label, safe='')}?{query}"


def _backup_key(password: str, salt: bytes) -> bytes:
    if len(password) < 8:
        raise OtpError("备份密码至少需要 8 个字符")
    derived = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=_BACKUP_ITERATIONS,
    ).derive(password.encode("utf-8"))
    return base64.urlsafe_b64encode(derived)


def encrypt_backup(payload: dict[str, Any], password: str) -> dict[str, Any]:
    salt = os.urandom(16)
    token = Fernet(_backup_key(password, salt)).encrypt(
        json.dumps(payload, ensure_ascii=False).encode("utf-8")
    )
    return {
        "version": _BACKUP_VERSION,
        "kdf": _BACKUP_KDF,
        "iterations": _BACKUP_ITERATIONS,
        "salt": base64.b64encode(salt).decode("ascii"),
        "token": token.decode("ascii"),
    }


def decrypt_backup(payload: dict[str, Any], password: str) -> dict[str, Any]:
    try:
        version = int(payload.get("version") or 0)
        kdf = str(payload.get("kdf") or "")
        iterations = int(payload.get("iterations") or 0)
        salt = base64.b64decode(str(payload.get("salt") or ""))
        token = str(payload.get("token") or "")
    except (TypeError, ValueError, binascii.Error) as exc:
        raise OtpError("备份文件格式无效") from exc
    if version != _BACKUP_VERSION or kdf != _BACKUP_KDF:
        raise OtpError("不支持的备份版本或加密方式")
    if iterations != _BACKUP_ITERATIONS or len(salt) != 16 or not token:
        raise OtpError("备份文件格式无效")
    try:
        raw = Fernet(_backup_key(password, salt)).decrypt(token.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
    except InvalidToken as exc:
        raise OtpError("备份密码错误或文件损坏") from exc
    except (ValueError, json.JSONDecodeError) as exc:
        raise OtpError("备份内容无效") from exc
    if not isinstance(data, dict):
        raise OtpError("备份内容无效")
    return data


class OtpService:
    def __init__(self, repo: Any, secret_box: SecretBox | None = None) -> None:
        self.repo = repo
        self.secret_box = secret_box or SecretBox()

    def _linked_servers(self) -> dict[str, list[str]]:
        result: dict[str, list[str]] = {}
        for server in self.repo.list_server_targets():
            credential_id = getattr(server, "otp_credential_id", None)
            if credential_id:
                result.setdefault(credential_id, []).append(server.alias)
        return result

    def _decrypt(self, record: Any) -> str:
        try:
            secret = self.secret_box.decrypt(record.secret_ciphertext)
        except SecretStoreError as exc:
            raise OtpError(str(exc)) from exc
        if not secret:
            raise OtpError("动态口令密钥不可用，请重新录入")
        return normalize_secret(secret)

    def credential_dict(
        self,
        record: Any,
        *,
        include_code: bool = False,
        linked_servers: list[str] | None = None,
    ) -> dict[str, Any]:
        data = {
            "id": record.id,
            "name": record.name,
            "issuer": record.issuer,
            "account": record.account,
            "group_name": getattr(record, "group_name", None),
            "algorithm": record.algorithm,
            "digits": record.digits,
            "period": record.period,
            "enabled": bool(record.enabled),
            "has_secret": True,
            "linked_servers": linked_servers or [],
            "created_at": _iso(record.created_at),
            "updated_at": _iso(record.updated_at),
        }
        if include_code and record.enabled:
            try:
                secret = self._decrypt(record)
                code, remaining = totp_code(
                    secret,
                    period=record.period,
                    digits=record.digits,
                    algorithm=record.algorithm,
                )
                data.update(code=code, remaining_seconds=remaining)
            except OtpError:
                data.update(code=None, remaining_seconds=0)
        return data

    def list_credentials(self, *, include_code: bool = False) -> list[dict[str, Any]]:
        linked = self._linked_servers()
        return [
            self.credential_dict(
                record,
                include_code=include_code,
                linked_servers=linked.get(record.id, []),
            )
            for record in self.repo.list_otp_credentials()
        ]

    def get_code(self, credential_id: str) -> dict[str, Any]:
        record = self.repo.get_otp_credential(credential_id)
        if record is None:
            raise OtpError("动态口令不存在")
        if not record.enabled:
            raise OtpError("动态口令已停用")
        code, remaining = totp_code(
            self._decrypt(record),
            period=record.period,
            digits=record.digits,
            algorithm=record.algorithm,
        )
        return {
            "id": record.id,
            "code": code,
            "remaining_seconds": remaining,
            "period": record.period,
        }

    def _values(
        self, payload: dict[str, Any], existing: Any = None
    ) -> tuple[dict[str, Any], str | None]:
        issuer = str(
            payload.get("issuer", existing.issuer if existing else "") or ""
        ).strip()[:200] or None
        account = str(
            payload.get("account", existing.account if existing else "") or ""
        ).strip()[:200] or None
        group_name = str(
            payload.get(
                "group_name",
                getattr(existing, "group_name", None) if existing else "",
            )
            or ""
        ).strip()[:100] or None
        name = str(
            payload.get(
                "name",
                existing.name if existing else (f"{issuer}:{account}" if issuer and account else issuer or account),
            )
            or ""
        ).strip()[:200]
        if not name:
            raise OtpError("请填写动态口令名称")
        raw_secret = payload.get("secret")
        if isinstance(raw_secret, str) and raw_secret.strip():
            secret = normalize_secret(raw_secret)
        elif existing is not None:
            secret = None
        else:
            raise OtpError("请填写动态口令密钥")
        algorithm = str(
            payload.get("algorithm", existing.algorithm if existing else "SHA1")
            or "SHA1"
        ).upper()
        if algorithm not in _ALGORITHMS:
            raise OtpError("不支持的动态口令算法")
        try:
            digits = int(payload.get("digits", existing.digits if existing else 6))
            period = int(payload.get("period", existing.period if existing else 30))
        except (TypeError, ValueError) as exc:
            raise OtpError("动态口令位数或周期无效") from exc
        if digits not in (6, 8):
            raise OtpError("动态口令位数只能是 6 或 8")
        if not 15 <= period <= 300:
            raise OtpError("动态口令周期必须在 15-300 秒之间")
        enabled = bool(payload.get("enabled", existing.enabled if existing else True))
        return {
            "name": name,
            "issuer": issuer,
            "account": account,
            "group_name": group_name,
            "algorithm": algorithm,
            "digits": digits,
            "period": period,
            "enabled": enabled,
        }, secret

    def create(self, payload: dict[str, Any]) -> dict[str, Any]:
        values, secret = self._values(payload)
        values["secret_ciphertext"] = self.secret_box.encrypt(secret or "")
        record = self.repo.create_otp_credential(**values)
        return self.credential_dict(record)

    def update(self, credential_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        existing = self.repo.get_otp_credential(credential_id)
        if existing is None:
            raise OtpError("动态口令不存在")
        values, secret = self._values(payload, existing)
        if secret:
            values["secret_ciphertext"] = self.secret_box.encrypt(secret)
        record = self.repo.update_otp_credential(credential_id, **values)
        if record is None:
            raise OtpError("动态口令不存在")
        return self.credential_dict(record)

    def delete(self, credential_id: str) -> bool:
        if self.repo.get_otp_credential(credential_id) is None:
            raise OtpError("动态口令不存在")
        deleted = self.repo.delete_otp_credential(credential_id)
        if deleted:
            self.repo.clear_otp_credential_links(credential_id)
        return deleted

    def _existing_keys(self) -> set[tuple[str, str, str]]:
        keys = set()
        for record in self.repo.list_otp_credentials():
            keys.add(
                (
                    (record.issuer or "").strip().lower(),
                    (record.account or "").strip().lower(),
                    record.name.strip().lower(),
                )
            )
        return keys

    def _expand_import_uri(self, raw: str) -> list[dict[str, Any]]:
        value = str(raw or "").strip()
        try:
            scheme = urlsplit(value).scheme.lower()
        except ValueError as exc:
            raise OtpError("导入链接格式无效") from exc
        if scheme == "otpauth-migration":
            return parse_otpauth_migration_uri(value)
        if scheme != "otpauth":
            raise OtpError("只支持 otpauth://totp/ 或 Authenticator 导出链接")
        return [parse_otpauth_uri(value)]

    def import_uris(self, uris: Iterable[str]) -> dict[str, Any]:
        imported: list[dict[str, Any]] = []
        skipped: list[dict[str, str]] = []
        seen = self._existing_keys()
        for raw in list(uris)[:100]:
            try:
                values_list = self._expand_import_uri(raw)
            except OtpError as exc:
                skipped.append({"name": str(raw)[:40], "reason": str(exc)})
                continue
            for values in values_list:
                if values.get("error"):
                    skipped.append(
                        {
                            "name": values.get("name") or "迁移条目",
                            "reason": str(values["error"]),
                        }
                    )
                    continue
                key = (
                    (values.get("issuer") or "").strip().lower(),
                    (values.get("account") or "").strip().lower(),
                    values["name"].strip().lower(),
                )
                if key in seen:
                    skipped.append({"name": values["name"], "reason": "重复跳过"})
                    continue
                try:
                    record = self.create(values)
                except OtpError as exc:
                    skipped.append({"name": values["name"], "reason": str(exc)})
                    continue
                seen.add(key)
                imported.append(record)
        return {"imported": len(imported), "items": imported, "skipped": skipped}

    def export_backup(self, password: str) -> dict[str, Any]:
        credentials = []
        for record in self.repo.list_otp_credentials():
            credentials.append(
                {
                    "name": record.name,
                    "issuer": record.issuer,
                    "account": record.account,
                    "secret": self._decrypt(record),
                    "algorithm": record.algorithm,
                    "digits": record.digits,
                    "period": record.period,
                    "enabled": bool(record.enabled),
                }
            )
        payload = {
            "app": "ops-agent",
            "version": 1,
            "exported_at": datetime.now(timezone.utc).isoformat(),
            "credentials": credentials,
        }
        return encrypt_backup(payload, password)

    def import_backup(self, data: dict[str, Any], password: str) -> dict[str, Any]:
        payload = decrypt_backup(data, password)
        credentials = payload.get("credentials")
        if not isinstance(credentials, list):
            raise OtpError("备份中没有可导入的动态口令")
        uris = []
        for item in credentials[:100]:
            if not isinstance(item, dict):
                continue
            try:
                uris.append(
                    build_otpauth_uri(
                        name=str(item.get("name") or "动态口令"),
                        issuer=item.get("issuer"),
                        account=item.get("account"),
                        secret=str(item.get("secret") or ""),
                        algorithm=str(item.get("algorithm") or "SHA1"),
                        digits=int(item.get("digits") or 6),
                        period=int(item.get("period") or 30),
                    )
                )
            except (TypeError, ValueError):
                continue
        result = self.import_uris(uris)
        result["total_in_backup"] = len(credentials)
        return result

    def export_uri(self, credential_id: str) -> str:
        record = self.repo.get_otp_credential(credential_id)
        if record is None:
            raise OtpError("动态口令不存在")
        return build_otpauth_uri(
            name=record.name,
            issuer=record.issuer,
            account=record.account,
            secret=self._decrypt(record),
            algorithm=record.algorithm,
            digits=record.digits,
            period=record.period,
        )
