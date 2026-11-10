"""Wiki 分块与 FTS 词项工具。"""

from __future__ import annotations

from ops_agent.wiki_index import chunk_wiki_markdown, cosine, fts_tokens


def test_chunks_follow_markdown_headings() -> None:
    chunks = chunk_wiki_markdown(
        "web-01 运维手册",
        "# web-01 运维手册\n\n主机总览。\n\n## 磁盘\n\n/var 使用率 78%。\n\n## 清理\n\n先压缩再删除。",
    )

    headings = [item["heading"] for item in chunks]
    assert "web-01 运维手册" in headings
    assert "磁盘" in headings
    assert "清理" in headings
    assert any("/var 使用率 78%" in item["content"] for item in chunks)
    assert any(item["content"].startswith("清理") for item in chunks)


def test_empty_page_still_has_title_chunk() -> None:
    chunks = chunk_wiki_markdown("空页面", "")

    assert len(chunks) == 1
    assert chunks[0]["content"] == "空页面"


def test_tokens_include_chinese_bigrams_and_ascii_words() -> None:
    tokens = set(fts_tokens("Nginx 502 上游 php-fpm 超时").split())

    assert "nginx" in tokens
    assert "502" in tokens
    assert "php-fpm" in tokens
    assert "上游" in tokens
    assert "超时" in tokens


def test_two_character_chinese_query_matches_token() -> None:
    tokens = set(fts_tokens("磁盘清理").split())

    assert "磁盘" in tokens
    assert "清理" in tokens


def test_cosine_handles_zero_vectors() -> None:
    assert cosine([], [1.0]) == 0.0
    assert cosine([0.0, 0.0], [1.0, 0.0]) == 0.0
    assert cosine([1.0, 0.0], [1.0, 0.0]) == 1.0