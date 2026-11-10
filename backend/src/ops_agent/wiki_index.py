"""Wiki 分块、FTS 词项与余弦相似度工具。"""

from __future__ import annotations

import math
import re
from typing import Any

from core.rag import TextChunk, chunk_text

HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
CJK_RE = re.compile(r"[\u4e00-\u9fff]+")
ASCII_WORD_RE = re.compile(r"[a-z0-9][a-z0-9_.:/-]*")
SPLIT_RE = re.compile(r"[\s,，;；:：!?！？()（）\[\]【】{}<>\"'`|]+")

MAX_WIKI_CHUNKS = 256


def chunk_wiki_markdown(
    title: str,
    content_md: str,
    *,
    max_chars: int = 800,
    overlap_chars: int = 100,
    max_chunks: int = MAX_WIKI_CHUNKS,
) -> list[dict[str, str]]:
    """按 Markdown 标题分段，段内再按长度切块；标题会带进块内容。"""
    text = str(content_md or "").replace("\r\n", "\n").strip()
    fallback_heading = str(title or "").strip() or "正文"

    sections: list[tuple[str, str]] = []
    heading = fallback_heading
    buffer: list[str] = []
    for line in text.split("\n"):
        match = HEADING_RE.match(line)
        if match:
            body = "\n".join(buffer).strip()
            if body:
                sections.append((heading, body))
            heading = match.group(2).strip() or heading
            buffer = []
        else:
            buffer.append(line)
    body = "\n".join(buffer).strip()
    if body:
        sections.append((heading, body))
    if not sections:
        sections = [(fallback_heading, text)]

    chunks: list[dict[str, str]] = []
    for heading_text, body in sections:
        pieces: list[TextChunk] = (
            chunk_text(body, max_chars=max_chars, overlap_chars=overlap_chars)
            if body
            else []
        )
        if not pieces:
            pieces = [TextChunk(seq=0, content=heading_text)]
        for piece in pieces:
            content = piece.content
            if heading_text and heading_text not in content:
                content = f"{heading_text}\n{content}"
            chunks.append(
                {
                    "heading": heading_text[:200],
                    "content": content[: max_chars * 2],
                }
            )
            if len(chunks) >= max_chunks:
                return chunks
    return chunks


def fts_tokens(text: str) -> str:
    """生成 FTS5 词项：中文整词（2-8 字）+ 二元组 + ASCII 词。"""
    lowered = str(text or "").lower()
    tokens: list[str] = []

    for segment in CJK_RE.findall(lowered):
        if 2 <= len(segment) <= 8:
            tokens.append(segment)
        tokens.extend(segment[index : index + 2] for index in range(len(segment) - 1))

    for word in ASCII_WORD_RE.findall(lowered):
        tokens.append(word)
        tokens.extend(re.findall(r"[a-z0-9]+", word))

    for part in SPLIT_RE.split(lowered):
        part = part.strip()
        if 2 <= len(part) <= 8 and not CJK_RE.search(part):
            tokens.append(part)

    unique: list[str] = []
    for token in tokens:
        if len(token) >= 2 and token not in unique:
            unique.append(token)
    return " ".join(unique)


def cosine(left: Any, right: Any) -> float:
    if not left or not right:
        return 0.0
    if len(left) != len(right):
        return 0.0
    dot = sum(float(a) * float(b) for a, b in zip(left, right))
    left_norm = math.sqrt(sum(float(a) * float(a) for a in left))
    right_norm = math.sqrt(sum(float(b) * float(b) for b in right))
    if not left_norm or not right_norm:
        return 0.0
    return dot / (left_norm * right_norm)