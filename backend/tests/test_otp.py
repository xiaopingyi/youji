import base64
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from ops_agent.otp import (
    OtpError,
    parse_otpauth_migration_uri,
    parse_otpauth_uri,
    totp_code,
)
from core.secret_store import SecretBox

RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"


def _varint(value: int) -> bytes:
    out = bytearray()
    while True:
        bits = value & 0x7F
        value >>= 7
        out.append(bits | (0x80 if value else 0))
        if not value:
            return bytes(out)


def _field(number: int, wire_type: int, payload: bytes | int) -> bytes:
    key = _varint((number << 3) | wire_type)
    if wire_type == 0:
        return key + _varint(int(payload))
    raw = bytes(payload)  # type: ignore[arg-type]
    return key + _varint(len(raw)) + raw


def _migration_entry(
    secret: str,
    name: str,
    issuer: str,
    *,
    algorithm: int = 1,
    digits: int = 1,
    otp_type: int = 2,
    counter: int = 0,
) -> bytes:
    raw_secret = base64.b32decode(secret + "=" * ((8 - len(secret) % 8) % 8))
    return b"".join(
        [
            _field(1, 2, raw_secret),
            _field(2, 2, name.encode()),
            _field(3, 2, issuer.encode()),
            _field(4, 0, algorithm),
            _field(5, 0, digits),
            _field(6, 0, otp_type),
            _field(7, 0, counter),
        ]
    )


def _migration_uri(entries: list[bytes]) -> str:
    payload = b"".join(_field(1, 2, entry) for entry in entries)
    payload += _field(2, 0, 1) + _field(3, 0, 1) + _field(4, 0, 0)
    data = base64.b64encode(payload).decode()
    return f"otpauth-migration://offline?data={quote(data, safe='')}"



def make_client(tmp_path: Path, name: str = "otp.key"):
    repo = FakeRepo()
    client = TestClient(
        create_app(repo=repo, secret_box=SecretBox(tmp_path / name))
    )
    return client, repo


def test_totp_rfc_vectors() -> None:
    assert totp_code(RFC_SECRET, at=datetime.fromtimestamp(59, timezone.utc), digits=8) == (
        "94287082",
        1,
    )
    assert totp_code(
        RFC_SECRET,
        at=datetime.fromtimestamp(1111111109, timezone.utc),
        digits=8,
    )[0] == "07081804"


def test_parse_otpauth_uri() -> None:
    parsed = parse_otpauth_uri(
        "otpauth://totp/Corp%3Aalice?secret=JBSWY3DPEHPK3PXP"
        "&issuer=Corp&algorithm=SHA256&digits=8&period=60"
    )
    assert parsed["issuer"] == "Corp"
    assert parsed["account"] == "alice"
    assert parsed["algorithm"] == "SHA256"
    assert parsed["digits"] == 8
    assert parsed["period"] == 60
    try:
        parse_otpauth_uri("otpauth://hotp/Corp%3Aalice?secret=JBSWY3DPEHPK3PXP")
    except OtpError as exc:
        assert "TOTP" in str(exc)
    else:
        raise AssertionError("HOTP should be rejected")


def test_parse_authenticator_migration_uri() -> None:
    uri = _migration_uri(
        [
            _migration_entry("JBSWY3DPEHPK3PXP", "alice", "Corp"),
            _migration_entry(
                RFC_SECRET, "bob", "Corp", algorithm=2, digits=2
            ),
            _migration_entry(
                "JBSWY3DPEHPK3PXP", "counter", "Corp", otp_type=1
            ),
        ]
    )
    parsed = parse_otpauth_migration_uri(uri)
    assert len(parsed) == 3
    assert parsed[0] == {
        "name": "Corp:alice",
        "issuer": "Corp",
        "account": "alice",
        "secret": "JBSWY3DPEHPK3PXP",
        "algorithm": "SHA1",
        "digits": 6,
        "period": 30,
    }
    assert parsed[1]["algorithm"] == "SHA256"
    assert parsed[1]["digits"] == 8
    assert parsed[1]["secret"] == RFC_SECRET
    assert "HOTP" in parsed[2]["error"]
    try:
        parse_otpauth_migration_uri("otpauth-migration://offline?data=%%%")
    except OtpError as exc:
        assert "Base64" in str(exc) or "data" in str(exc)
    else:
        raise AssertionError("broken migration payload should be rejected")


def test_import_authenticator_migration_uri(tmp_path: Path) -> None:
    client, repo = make_client(tmp_path)
    uri = _migration_uri(
        [
            _migration_entry("JBSWY3DPEHPK3PXP", "alice", "Corp"),
            _migration_entry(
                RFC_SECRET, "bob", "Corp", algorithm=2, digits=2
            ),
            _migration_entry(
                "JBSWY3DPEHPK3PXP", "counter", "Corp", otp_type=1
            ),
        ]
    )
    response = client.post(
        "/api/settings/otp-credentials/import", json={"uris": [uri]}
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["imported"] == 2
    assert [item["name"] for item in payload["items"]] == [
        "Corp:alice",
        "Corp:bob",
    ]
    assert len(payload["skipped"]) == 1
    assert payload["skipped"][0]["name"] == "迁移条目"
    assert "HOTP" in payload["skipped"][0]["reason"]
    assert "JBSWY3DPEHPK3PXP" not in response.text
    assert RFC_SECRET not in response.text

    listed = client.get(
        "/api/settings/otp-credentials?include_code=true"
    ).json()
    assert len(listed) == 2
    bob = next(item for item in listed if item["account"] == "bob")
    expected, _ = totp_code(RFC_SECRET, digits=8, algorithm="SHA256")
    assert bob["code"] == expected

    repeated = client.post(
        "/api/settings/otp-credentials/import", json={"uris": [uri]}
    ).json()
    assert repeated["imported"] == 0
    assert len(repeated["skipped"]) == 3
    assert sum(
        item["reason"] == "重复跳过" for item in repeated["skipped"]
    ) == 2


def test_otp_crud_code_import_export_and_server_link(tmp_path: Path) -> None:
    client, repo = make_client(tmp_path)
    created = client.post(
        "/api/settings/otp-credentials",
        json={
            "name": "生产堡垒机",
            "issuer": "Corp",
            "account": "alice",
            "group_name": "HW 253",
            "secret": "JBSWY3DPEHPK3PXP",
        },
    )
    assert created.status_code == 201
    credential = created.json()
    assert credential["has_secret"] is True
    assert credential["group_name"] == "HW 253"
    assert "JBSWY3DPEHPK3PXP" not in created.text

    listed = client.get(
        "/api/settings/otp-credentials?include_code=true"
    ).json()
    assert len(listed) == 1
    assert len(listed[0]["code"]) == 6
    assert 1 <= listed[0]["remaining_seconds"] <= 30

    server = client.post(
        "/api/settings/servers",
        json={
            "alias": "otp-host",
            "name": "OTP 主机",
            "auth_method": "agent",
            "otp_credential_id": credential["id"],
        },
    )
    assert server.status_code == 201
    assert server.json()["otp_credential_id"] == credential["id"]

    imported = client.post(
        "/api/settings/otp-credentials/import",
        json={
            "uris": [
                "otpauth://totp/Corp%3Abob?secret=JBSWY3DPEHPK3PXP"
                "&issuer=Corp&digits=8&period=60"
            ]
        },
    ).json()
    assert imported["imported"] == 1

    backup = client.post(
        "/api/settings/otp-credentials/export-backup",
        json={"password": "backup-pass"},
    )
    assert backup.status_code == 200
    assert "JBSWY3DPEHPK3PXP" not in backup.text

    client2, _ = make_client(tmp_path, "otp2.key")
    restored = client2.post(
        "/api/settings/otp-credentials/import-backup",
        json={"data": backup.json(), "password": "backup-pass"},
    )
    assert restored.status_code == 200
    assert restored.json()["imported"] == 2
    assert "JBSWY3DPEHPK3PXP" not in restored.text

    wrong = client2.post(
        "/api/settings/otp-credentials/import-backup",
        json={"data": backup.json(), "password": "wrong-password"},
    )
    assert wrong.status_code == 400

    uri = client.get(
        f"/api/settings/otp-credentials/{credential['id']}/uri"
    )
    assert uri.status_code == 200
    assert uri.json()["uri"].startswith("otpauth://totp/")

    assert client.delete(
        f"/api/settings/otp-credentials/{credential['id']}"
    ).status_code == 200
    assert repo.server_targets
    assert all(
        target.otp_credential_id is None for target in repo.server_targets.values()
    )
