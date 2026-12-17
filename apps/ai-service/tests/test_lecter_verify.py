"""Chạy lời giải NẰM TRONG content sắp lưu.

Ca gốc: `lecter:085f0cde-…`. Model gửi `print('placeholder')` cho bộ chấm, nhận 0/3, rồi lưu một
chương trình khác hẳn. Bộ chấm chưa bao giờ thấy đoạn code được ghi xuống.
"""

from app.lecter import http, verify
from app.lecter.validate import JUDGE_LANGUAGES


def test_failing_run_blocks():
    errors, warnings = verify.summarize([
        {
            "language": "python",
            "verdict": "wrong_answer",
            "passed": 0,
            "total": 3,
            "failing": [{"order": 1, "verdict": "wrong_answer", "expected": "", "actual": "x"}],
        }
    ])
    assert warnings == []
    assert len(errors) == 1
    assert "KHÔNG chạy qua" in errors[0] and "0/3" in errors[0]


def test_broken_judge_only_warns():
    """Sandbox stdin từng hỏng cục bộ nhiều ngày. Chặn lưu khi không chấm được sẽ làm Lecter tê
    liệt lúc dev, nên đây phải là cảnh báo."""
    errors, warnings = verify.summarize([
        {"language": "python", "unavailable": "Không kết nối được dịch vụ"}
    ])
    assert errors == []
    assert "chưa ai xác nhận" in warnings[0]


def test_passing_run_says_nothing():
    assert verify.summarize([
        {"language": "go", "verdict": "accepted", "passed": 3, "total": 3, "failing": []}
    ]) == ([], [])


def test_judge_body_drops_null_expected_and_carries_signature():
    content = {
        "signature": {"functionName": "f", "parameters": [], "returnType": {"kind": "int"}},
        "testCases": [{"order": 1, "args": [1], "expected": None}],
    }
    body = verify._judge_body(content, {"id": "go", "referenceSolution": "func f() {}"})
    assert "expected" not in body["testCases"][0]
    assert body["spec"] == content["signature"]
    assert body["language"] == "go"


async def test_every_language_is_run_in_order(monkeypatch):
    """Trần cũ là 3: Python thêm vào bài đã có C++, Go, JavaScript thì không được chạy."""

    async def judged(_method, _path, _config, *, json_body):
        if json_body["language"] == "php":
            raise http.ToolCallError("bận")
        return {"verdict": "accepted", "passedTests": 1, "totalTests": 1, "cases": []}

    monkeypatch.setattr(http, "judge", judged)
    results = await verify.run_reference_solutions(
        {
            "testCases": [{"order": 1, "args": [1], "expected": 1}],
            "languages": [{"id": name, "referenceSolution": "x"} for name in JUDGE_LANGUAGES],
        },
        {"configurable": {}},
    )
    assert [entry["language"] for entry in results] == list(JUDGE_LANGUAGES)
    assert [entry["language"] for entry in results if "unavailable" in entry] == ["php"]
