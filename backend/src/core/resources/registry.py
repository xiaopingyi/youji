"""资源提供者组合。"""

from __future__ import annotations

from typing import Any, Mapping

from core.resources.contracts import BindingError


def _providers() -> tuple[Any, ...]:
    from core.extensions.registry import resource_providers

    return resource_providers()


def validate_binding(
    settings: Any, arguments: Mapping[str, Any]
) -> BindingError | None:
    if settings is None:
        return None
    for provider in _providers():
        error = provider.validate_binding(settings, arguments)
        if error is not None:
            return error
    return None


def memory_environments(settings: Any, session: Any) -> list[str]:
    values: list[str] = []
    for provider in _providers():
        for value in provider.memory_environments(settings, session):
            if value and value not in values:
                values.append(str(value))
    return values
