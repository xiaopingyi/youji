"""运行级预算：累计 token、估算费用、执行时长和工具调用次数。"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any, Mapping


def _int_value(value: Any, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _float_value(value: Any, default: float) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


@dataclass(frozen=True)
class RunBudgetLimits:
    max_total_tokens: int = 200000
    max_active_seconds: int = 900
    max_tool_calls: int = 30
    max_cost_usd: float = 0.0
    input_price_per_million: float = 0.0
    output_price_per_million: float = 0.0

    @classmethod
    def from_settings(cls, settings: Any) -> "RunBudgetLimits":
        return cls(
            max_total_tokens=max(
                0,
                _int_value(getattr(settings, "run_max_total_tokens", 200000), 200000),
            ),
            max_active_seconds=max(
                10,
                _int_value(getattr(settings, "run_max_active_seconds", 900), 900),
            ),
            max_tool_calls=max(
                1, _int_value(getattr(settings, "run_max_tool_calls", 30), 30)
            ),
            max_cost_usd=max(
                0.0, _float_value(getattr(settings, "run_max_cost_usd", 0.0), 0.0)
            ),
            input_price_per_million=max(
                0.0,
                _float_value(
                    getattr(settings, "model_input_price_per_million", 0.0), 0.0
                ),
            ),
            output_price_per_million=max(
                0.0,
                _float_value(
                    getattr(settings, "model_output_price_per_million", 0.0), 0.0
                ),
            ),
        )

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


def usage_cost(usage: Mapping[str, Any], limits: RunBudgetLimits) -> float:
    prompt_tokens = max(0, _int_value(usage.get("prompt_tokens"), 0))
    completion_tokens = max(0, _int_value(usage.get("completion_tokens"), 0))
    return (
        prompt_tokens * limits.input_price_per_million
        + completion_tokens * limits.output_price_per_million
    ) / 1_000_000


@dataclass
class RunBudgetState:
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    active_seconds: float = 0.0
    tool_calls: int = 0
    cost_usd: float = 0.0

    @classmethod
    def from_mapping(cls, mapping: Mapping[str, Any] | None) -> "RunBudgetState":
        data = dict(mapping or {})
        return cls(
            prompt_tokens=max(0, _int_value(data.get("prompt_tokens"), 0)),
            completion_tokens=max(
                0, _int_value(data.get("completion_tokens"), 0)
            ),
            total_tokens=max(0, _int_value(data.get("total_tokens"), 0)),
            active_seconds=max(
                0.0, _float_value(data.get("active_seconds"), 0.0)
            ),
            tool_calls=max(0, _int_value(data.get("tool_calls"), 0)),
            cost_usd=max(0.0, _float_value(data.get("cost_usd"), 0.0)),
        )

    def as_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["active_seconds"] = round(self.active_seconds, 3)
        data["cost_usd"] = round(self.cost_usd, 6)
        return data

    def add_usage(
        self, usage: Mapping[str, Any], limits: RunBudgetLimits
    ) -> None:
        prompt_tokens = max(0, _int_value(usage.get("prompt_tokens"), 0))
        completion_tokens = max(
            0, _int_value(usage.get("completion_tokens"), 0)
        )
        self.prompt_tokens += prompt_tokens
        self.completion_tokens += completion_tokens
        self.total_tokens += max(
            0,
            _int_value(usage.get("total_tokens"), prompt_tokens + completion_tokens),
        )
        self.cost_usd += usage_cost(usage, limits)

    def add_elapsed(self, seconds: float) -> None:
        self.active_seconds += max(0.0, float(seconds))

    def add_tool_calls(self, count: int = 1) -> None:
        self.tool_calls += max(0, int(count))

    def reasons(self, limits: RunBudgetLimits) -> list[str]:
        reasons: list[str] = []
        if (
            limits.max_total_tokens > 0
            and self.total_tokens > limits.max_total_tokens
        ):
            reasons.append(
                f"Token 预算已用尽（{self.total_tokens}/{limits.max_total_tokens}）"
            )
        if self.active_seconds > limits.max_active_seconds:
            reasons.append(
                "执行时长预算已用尽"
                f"（{self.active_seconds:.1f}s/{limits.max_active_seconds}s）"
            )
        if self.tool_calls > limits.max_tool_calls:
            reasons.append(
                f"工具调用预算已用尽（{self.tool_calls}/{limits.max_tool_calls}）"
            )
        if (
            limits.max_cost_usd > 0
            and self.cost_usd > limits.max_cost_usd
        ):
            reasons.append(
                f"费用预算已用尽（${self.cost_usd:.4f}/${limits.max_cost_usd:.4f}）"
            )
        return reasons

    def summary_text(self, limits: RunBudgetLimits) -> str:
        parts = [
            f"Token {self.total_tokens}/{limits.max_total_tokens or '不限'}",
            f"时长 {self.active_seconds:.1f}s/{limits.max_active_seconds}s",
            f"工具 {self.tool_calls}/{limits.max_tool_calls}",
        ]
        if limits.max_cost_usd > 0:
            parts.append(f"费用 ${self.cost_usd:.4f}/${limits.max_cost_usd:.4f}")
        return "；".join(parts)
