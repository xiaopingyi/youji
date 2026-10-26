FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:0.5 /uv /usr/local/bin/uv

WORKDIR /app/backend
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy

COPY backend/pyproject.toml backend/uv.lock* ./
COPY backend/src ./src
RUN uv sync --frozen --no-dev || uv sync --no-dev

ENV PATH="/app/backend/.venv/bin:$PATH"
EXPOSE 8787
CMD ["ops-agent", "serve", "--port", "8787"]
