"""Driver chết giữa chừng không được báo là timeout (không cần Docker)."""

from unittest import mock

import docker

# docker_executor tạo client lúc import; test này không chạm daemon.
with mock.patch.object(docker, "from_env", return_value=mock.MagicMock()):
    import app.grading as grading
from app.grading import JudgeSpec, grade
from app.services.docker_executor import FunctionRunOutcome
from app.services.judgement import JudgeCase


def _grade_with(monkeypatch, outcome):
    monkeypatch.setattr(grading, "run_function_mode", lambda *a, **k: outcome)
    return grade(
        language="cpp",
        source_code="",
        time_limit_ms=1000,
        memory_limit_kb=262_144,
        cases=[
            JudgeCase(order=1, args=["a"], expected="a"),
            JudgeCase(order=2, args=["b"], expected="b"),
        ],
        spec=JudgeSpec(function_name="f"),
    )


async def test_driver_died_without_timeout_is_runtime_error(monkeypatch):
    result = await _grade_with(
        monkeypatch, FunctionRunOutcome(records={1: {"status": "ok", "actual": "a"}})
    )
    assert [c.verdict for c in result.cases] == ["accepted", "runtime_error"]
    assert "UTF-8" in result.cases[1].stderr


async def test_real_timeout_stays_timeout(monkeypatch):
    result = await _grade_with(monkeypatch, FunctionRunOutcome(timed_out=True))
    assert result.cases[0].verdict == "timeout"
