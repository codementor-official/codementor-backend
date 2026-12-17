"""Lecter từng đứng khoảng 100 giây: một yêu cầu stream treo trước khi OpenAI trả lời chữ nào."""

import asyncio
import json
import time

import httpx
import pytest
from pydantic import SecretStr

from app import graph
from app.lecter.capability import WORKSPACE

RESPONSE = {
    "id": "r", "object": "response", "created_at": 0, "model": "m", "output": [],
    "parallel_tool_calls": True, "tool_choice": "auto", "tools": [], "status": "in_progress",
}
HEADERS = b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n"


def event(kind: str, number: int, **fields) -> bytes:
    data = json.dumps({"type": kind, "sequence_number": number, **fields})
    return f"event: {kind}\ndata: {data}\n\n".encode()


@pytest.fixture
async def openai_server(monkeypatch):
    """Server giả: `delays[i]` = (chờ trước phản hồi đầu, chờ giữa stream) của yêu cầu thứ i."""
    delays: list[tuple[float, float]] = []
    seen: list[float] = []

    async def serve(reader, writer):
        size = 0
        while (line := await reader.readline()) not in (b"\r\n", b""):
            if line.lower().startswith(b"content-length"):
                size = int(line.split(b":")[1])
        await reader.readexactly(size)
        before, between = delays[len(seen)]
        seen.append(time.perf_counter())
        await asyncio.sleep(before)
        writer.write(HEADERS + event("response.created", 0, response=RESPONSE))
        await writer.drain()
        await asyncio.sleep(between)
        writer.write(event("response.completed", 1, response={**RESPONSE, "status": "completed"}))
        await writer.drain()
        writer.close()

    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    monkeypatch.setattr(graph, "FIRST_BYTE_TIMEOUT", 0.3)
    monkeypatch.setattr(graph.settings, "openai_api_key", SecretStr("test"))
    graph._model_http_client.cache_clear()
    model = graph.chat_model(WORKSPACE, base_url=f"http://127.0.0.1:{port}/v1")
    yield model, delays, seen
    await graph._model_http_client().aclose()
    graph._model_http_client.cache_clear()
    server.close()


async def test_a_stalled_request_is_sent_again_quickly(openai_server):
    model, delays, seen = openai_server
    delays += [(5, 0), (0, 0)]
    started = time.perf_counter()
    assert [chunk async for chunk in model.astream("hi")]
    assert len(seen) == 2
    assert time.perf_counter() - started < 4


async def test_a_long_pause_while_reasoning_is_not_cut(openai_server):
    """Khoảng lặng giữa stream dài hơn hạn phản hồi đầu vẫn phải được chờ."""
    model, delays, seen = openai_server
    delays += [(0, 1)]
    assert [chunk async for chunk in model.astream("hi")]
    assert len(seen) == 1


async def test_a_request_without_streaming_keeps_the_long_timeout(openai_server):
    model, delays, seen = openai_server
    delays += [(1, 0)]
    client = graph._model_http_client()
    response = await client.post(f"{model.openai_api_base}/responses", json={"stream": False})
    assert response.status_code == httpx.codes.OK
    assert len(seen) == 1
