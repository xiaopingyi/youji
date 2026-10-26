"""资源契约：可绑定资源、边界校验与记忆范围。

内核不理解“服务器”或“文件夹”，只要求领域包声明哪些资源可用。
"""

from __future__ import annotations

from typing import Any, Mapping, Protocol, Sequence

BindingError = tuple[str, str]


class ResourceProvider(Protocol):
    def validate_binding(
        self, settings: Any, arguments: Mapping[str, Any]
    ) -> BindingError | None: ...

    def memory_environments(self, settings: Any, session: Any) -> Sequence[str]: ...


class BaseResourceProvider:
    def validate_binding(
        self, settings: Any, arguments: Mapping[str, Any]
    ) -> BindingError | None:
        del settings, arguments
        return None

    def memory_environments(self, settings: Any, session: Any) -> Sequence[str]:
        del settings, session
        return ()
