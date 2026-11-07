from pathlib import Path

import pytest

from agent_ext_workspace.checkpoints import (
    FileCheckpointConflict,
    capture_workspace_write,
    file_checkpoint_diff,
    finalize_workspace_write,
    restore_workspace_checkpoint,
)
from core.db import init_db, make_engine, make_session_factory
from ops_agent.config import Settings
from ops_agent.repo import SqlRepository


def make_repo(tmp_path: Path) -> SqlRepository:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'ops-agent.db'}",
        storage="local",
        model="test-model",
        target_hosts=("xinjiapo",),
    )
    engine = make_engine(settings)
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def test_checkpoint_restores_previous_file_content(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    root = tmp_path / "workspace"
    root.mkdir()
    workspace = repo.create_workspace(
        name="测试工作区",
        description=None,
        folders=[str(root)],
        instructions=None,
    )
    session = repo.create_session("检查点", workspace_id=workspace.id)
    run = repo.create_run(session.id, "写入文件")
    target = root / "app.conf"
    target.write_text("old\n", encoding="utf-8")

    checkpoint = capture_workspace_write(
        repo, run.id, workspace, target, operation="overwrite"
    )
    assert checkpoint is not None
    target.write_text("new\n", encoding="utf-8")
    finalize_workspace_write(repo, checkpoint, target)

    restored = restore_workspace_checkpoint(repo, checkpoint.id)

    assert target.read_text(encoding="utf-8") == "old\n"
    assert restored["status"] == "restored"
    assert repo.get_file_checkpoint(checkpoint.id).status == "restored"


def test_checkpoint_for_new_file_deletes_it_on_restore(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    root = tmp_path / "workspace"
    root.mkdir()
    workspace = repo.create_workspace(
        name="测试工作区",
        description=None,
        folders=[str(root)],
        instructions=None,
    )
    session = repo.create_session("新文件", workspace_id=workspace.id)
    run = repo.create_run(session.id, "新建文件")
    target = root / "new.txt"

    checkpoint = capture_workspace_write(
        repo, run.id, workspace, target, operation="create"
    )
    assert checkpoint is not None
    target.write_text("created\n", encoding="utf-8")
    finalize_workspace_write(repo, checkpoint, target)

    restore_workspace_checkpoint(repo, checkpoint.id)

    assert not target.exists()


def test_checkpoint_conflict_requires_force(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    root = tmp_path / "workspace"
    root.mkdir()
    workspace = repo.create_workspace(
        name="测试工作区",
        description=None,
        folders=[str(root)],
        instructions=None,
    )
    session = repo.create_session("冲突", workspace_id=workspace.id)
    run = repo.create_run(session.id, "写入文件")
    target = root / "app.conf"
    target.write_text("old\n", encoding="utf-8")

    checkpoint = capture_workspace_write(
        repo, run.id, workspace, target, operation="overwrite"
    )
    target.write_text("new\n", encoding="utf-8")
    finalize_workspace_write(repo, checkpoint, target)
    target.write_text("later\n", encoding="utf-8")

    with pytest.raises(FileCheckpointConflict):
        restore_workspace_checkpoint(repo, checkpoint.id)

    restore_workspace_checkpoint(repo, checkpoint.id, force=True)
    assert target.read_text(encoding="utf-8") == "old\n"


def test_file_checkpoint_diff_shows_before_and_current(tmp_path: Path) -> None:
    repo = make_repo(tmp_path)
    root = tmp_path / "workspace"
    root.mkdir()
    workspace = repo.create_workspace(
        name="测试工作区",
        description=None,
        folders=[str(root)],
        instructions=None,
    )
    session = repo.create_session("diff", workspace_id=workspace.id)
    run = repo.create_run(session.id, "写入文件")
    target = root / "app.conf"
    target.write_text("old\n", encoding="utf-8")
    checkpoint = capture_workspace_write(
        repo, run.id, workspace, target, operation="overwrite"
    )
    target.write_text("new\n", encoding="utf-8")
    finalize_workspace_write(repo, checkpoint, target)

    result = file_checkpoint_diff(repo, checkpoint.id)

    assert "-old" in result["diff"]
    assert "+new" in result["diff"]
    assert result["path"] == str(target)
