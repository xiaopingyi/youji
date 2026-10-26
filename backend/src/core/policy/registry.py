"""策略提供者注册与最严组合。"""

from __future__ import annotations

from typing import Any, Mapping

from core.policy.contracts import PolicyContext, PolicyVerdict

_RANK = {"allow": 1, "ask": 2, "deny": 3}


def _providers(ctx: PolicyContext | None = None) -> tuple[Any, ...]:
    from core.extensions.registry import policy_providers

    return policy_providers(ctx)


def strictest(
    current: PolicyVerdict | None, candidate: PolicyVerdict | None
) -> PolicyVerdict | None:
    if candidate is None:
        return current
    if current is None:
        return candidate
    if _RANK.get(candidate.effect, 2) > _RANK.get(current.effect, 2):
        return candidate
    return current


def decide(
    tool: Any, arguments: Mapping[str, Any], ctx: PolicyContext
) -> PolicyVerdict | None:
    verdict: PolicyVerdict | None = None
    for provider in _providers(ctx):
        if not provider.handles(tool):
            continue
        verdict = strictest(verdict, provider.decide(tool, arguments, ctx))
    return verdict


def revalidation_available(tool: Any, ctx: PolicyContext) -> bool:
    for provider in _providers(ctx):
        if not provider.handles(tool):
            continue
        checker = getattr(provider, "can_revalidate", None)
        if checker is None or checker(ctx):
            return True
    return False


def revalidate(
    tool: Any, arguments: Mapping[str, Any], ctx: PolicyContext
) -> PolicyVerdict | None:
    verdict: PolicyVerdict | None = None
    for provider in _providers(ctx):
        if not provider.handles(tool):
            continue
        checker = getattr(provider, "can_revalidate", None)
        if checker is not None and not checker(ctx):
            continue
        verdict = strictest(verdict, provider.revalidate(tool, arguments, ctx))
    return verdict
