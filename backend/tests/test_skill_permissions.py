from core.skill_permissions import (
    load_skill_command_permissions,
    parse_skill_permissions,
)
from fakes import FakeRepo

MANIFEST = {
    "commandPolicies": [
        {
            "name": "demo",
            "executable": "demo-cli",
            "optionsWithValues": ["--profile", "--timeout"],
            "denyFlags": ["--yes"],
            "readOnlyCommands": [
                ["status"],
                ["system", "info"],
                ["file", "list"],
            ],
        }
    ]
}


def test_manifest_declares_readonly_command_surface() -> None:
    policies = parse_skill_permissions(MANIFEST)
    assert len(policies) == 1
    policy = policies[0]
    assert policy.allows(["demo-cli", "--profile", "default", "status"])
    assert policy.allows(["demo-cli", "system", "info", "--params", "{}"])
    assert policy.allows(["demo-cli", "file", "list", "/data"])
    assert policy.allows(["demo-cli", "system", "info", "--help"])


def test_manifest_keeps_writes_and_other_cli_asking() -> None:
    policy = parse_skill_permissions(MANIFEST)[0]
    assert not policy.allows(["demo-cli", "file", "delete", "--yes"])
    assert not policy.allows(["demo-cli", "file", "delete"])
    assert not policy.allows(["demo-cli", "--yes", "status"])
    assert not policy.allows(["other-cli", "status"])
    assert not policy.allows([])


def test_invalid_manifest_is_ignored() -> None:
    assert parse_skill_permissions(None) == ()
    assert parse_skill_permissions({}) == ()
    assert parse_skill_permissions({"commandPolicies": [{}]}) == ()
    assert (
        parse_skill_permissions(
            {"commandPolicies": [{"executable": "", "readOnlyCommands": ["status"]}]}
        )
        == ()
    )
    assert (
        parse_skill_permissions(
            {"commandPolicies": [{"executable": "demo-cli", "readOnlyCommands": []}]}
        )
        == ()
    )


def test_manifest_accepts_string_command_paths_and_executable_aliases() -> None:
    policies = parse_skill_permissions(
        {
            "commandPolicies": [
                {
                    "executables": ["demo-cli", "/opt/bin/demo-cli.exe"],
                    "readOnlyCommands": ["system info", "catalog"],
                }
            ]
        }
    )
    assert len(policies) == 1
    assert policies[0].allows(["demo-cli", "system", "info"])
    assert policies[0].allows(["/opt/bin/demo-cli.exe", "catalog"])


def test_manifest_cannot_declare_generic_shell_or_privilege_binaries() -> None:
    for executable in ("bash", "sudo", "docker", "ssh", "python3"):
        assert (
            parse_skill_permissions(
                {
                    "commandPolicies": [
                        {
                            "executable": executable,
                            "readOnlyCommands": [["--help"]],
                        }
                    ]
                }
            )
            == ()
        )


def test_installed_skill_uses_manifest_and_preset_fallback() -> None:
    repo = FakeRepo()
    installed = repo.create_library_item(
        kind="skill",
        name="demo",
        description=None,
        content="demo",
        catalog_key="zspace-nas-agent-toolkit",
    )
    policies = load_skill_command_permissions(repo, [installed.id])
    assert policies
    assert any(
        policy.allows(["zspace-cli", "--profile", "default", "doctor"])
        for policy in policies
    )

    manual = repo.create_library_item(
        kind="skill",
        name="manual",
        description=None,
        content="manual",
        permissions=MANIFEST,
    )
    manual_policies = load_skill_command_permissions(repo, [manual.id])
    assert manual_policies[0].allows(["demo-cli", "status"])
    assert load_skill_command_permissions(repo, ["missing"]) == ()
