"""本地工作区上下文：把工作区说明注入系统提示词。"""

from __future__ import annotations

from typing import Any, Sequence

from core.context.contracts import BaseContextProvider, PromptSection


class WorkspaceContextProvider(BaseContextProvider):
    def sections(
        self,
        settings: Any,
        *,
        workspace: Any = None,
        session: Any = None,
    ) -> Sequence[PromptSection]:
        del settings, session
        if workspace is None:
            return ()
        from agent_ext_workspace.tools import workspace_prompt

        return (PromptSection(workspace_prompt(workspace), priority=10),)
