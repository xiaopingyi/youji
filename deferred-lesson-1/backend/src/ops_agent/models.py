from typing import Literal

from pydantic import BaseModel, Field


Severity = Literal["low", "medium", "high", "critical"]


class Diagnosis(BaseModel):
    severity: Severity
    summary: str = Field(min_length=1)
    next_action: str = Field(min_length=1)
