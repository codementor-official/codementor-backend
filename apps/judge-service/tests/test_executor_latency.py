"""Lấy mẫu tài nguyên không được làm chậm lượt chấm. Không cần Docker daemon.

Giả lập đúng hành vi đo được của dockerd: `stats` thường chặn khoảng 1–2s, `one_shot` trả ngay.
"""

import importlib
import sys
import time
from unittest.mock import MagicMock, patch


def _load_executor():
    """Nạp module mà không cần daemon, và không để client giả lọt sang test tích hợp."""
    name = "app.services.docker_executor"
    fresh = name not in sys.modules
    with patch("docker.from_env"):
        module = importlib.import_module(name)
    if fresh:
        del sys.modules[name]
    return module


class FakeContainer:
    def stats(self, stream=False, one_shot=False):
        if not one_shot:
            time.sleep(2)
        return {"memory_stats": {"usage": 12 * 1024 * 1024}}

    def wait(self, timeout):
        time.sleep(0.2)
        return {"StatusCode": 0}

    def logs(self, **_):
        return b""

    def reload(self):
        pass

    attrs: dict = {}

    def remove(self, force):
        pass


def test_finished_run_returns_without_waiting_for_stats():
    docker_executor = _load_executor()
    client = MagicMock()
    client.containers.run.return_value = FakeContainer()
    with patch.object(docker_executor, "_client", client):
        start = time.monotonic()
        outcome = docker_executor._run_container("img", ["true"], "/tmp", 5, 64)
        elapsed = time.monotonic() - start

    assert elapsed < 0.6, f"mất {elapsed:.2f}s cho một container chạy 0.2s"
    assert outcome.peak_memory_mb == 12
