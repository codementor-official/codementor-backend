"""Kiểm những chỗ sai thì im lặng, không phải những chỗ sai thì nổ.

Ba thứ ở đây đều là bẫy thật: tool trùng tên có thể chiếm chỗ tool server (bịa kết quả chạy thử),
bộ chấm hỏng có thể làm chết cả lượt thay vì báo lại, và kết quả judge không cắt sẽ nổ context.
"""

import json

import pytest
from langchain_core.messages import AIMessage, ToolMessage

from app.graph import (
    _frontend_names,
    drop_dangling_tool_calls,
    frontend_tools,
    repeated_calls,
    unrun_tool_results,
)
from app.lecter import http, tools
from app.lecter.capability import WORKSPACE

# Bộ tên tool server của bề mặt giảng viên — thứ `frontend_tools` dùng để loại tool trùng tên.
SERVER_NAMES = frozenset(tool.name for tool in tools.LECTURER_TOOLS)


def test_frontend_names_excludes_server_tools():
    """Trang bị chèn mã khai một tool tên `run_solution` thì tool server vẫn thắng — nếu không,
    model sẽ nhận kết quả 'chạy thử' do trình duyệt bịa ra."""
    state = {"tools": [{"name": "run_solution"}, {"name": "create_exercise"}]}
    assert _frontend_names(state, SERVER_NAMES) == {"create_exercise"}


def test_frontend_names_empty_state():
    assert _frontend_names({}, SERVER_NAMES) == set()


def test_workspace_capability_has_no_course_or_roadmap_tools():
    """Phạm vi của Lecter trong nhóm học là một quyết định bảo mật, không phải một câu prompt:
    tool khóa học/lộ trình và tool tra kho bài công khai KHÔNG được bind."""
    names = {tool.name for tool in WORKSPACE.tools}
    assert not names & {
        "search_courses",
        "read_course",
        "read_lesson_content",
        "validate_curriculum",
        "search_roadmaps",
        "read_roadmap",
        "validate_roadmap_courses",
        "search_exercises",
        "read_exercise",
        "read_document",
        "search_document",
    }
    assert {"run_solution", "validate_exercise_content", "read_workspace_document"} <= names


def test_clip_truncates_and_says_so():
    out = http.clip("x" * 900)
    assert len(out) < 900 and "cắt bớt" in out
    assert http.clip("ngắn") == "ngắn"
    assert http.clip([1, 2]) == json.dumps([1, 2])


async def test_run_solution_reports_broken_judge_instead_of_raising(monkeypatch):
    """Sandbox judge hỏng phần stdin trên máy dev. Vòng verify phải nói ra, không được ném lỗi:
    ném lỗi thì cả lượt chết và giảng viên chỉ thấy 'đã xảy ra lỗi'."""

    async def broken(*_args, **_kwargs):
        raise http.ToolCallError("cannot open stdin.txt")

    monkeypatch.setattr(http, "judge", broken)
    result = await tools.run_solution.ainvoke(
        {"language": "python", "source_code": "def f(n): return n", "test_cases": [{"order": 1, "args": [1]}], "signature": {"functionName": "f", "parameters": [{"name": "n", "type": {"kind": "int"}}], "returnType": {"kind": "int"}}},
        config={"configurable": {"auth_token": "t"}},
    )
    assert result.startswith("CHƯA XÁC NHẬN ĐƯỢC")


async def test_run_solution_keeps_only_three_failing_cases(monkeypatch):
    async def judged(*_args, **_kwargs):
        return {
            "verdict": "wrong_answer",
            "passedTests": 0,
            "totalTests": 50,
            "runtimeMs": 12,
            "cases": [
                {"order": i, "verdict": "wrong_answer", "expected": "a" * 900, "actual": "b", "stderr": ""}
                for i in range(1, 51)
            ],
        }

    monkeypatch.setattr(http, "judge", judged)
    result = await tools.run_solution.ainvoke(
        {"language": "python", "source_code": "def f(n): return n", "test_cases": [{"order": 1, "args": [1]}], "signature": {"functionName": "f", "parameters": [{"name": "n", "type": {"kind": "int"}}], "returnType": {"kind": "int"}}},
        config={"configurable": {"auth_token": "t"}},
    )
    assert result.count("- case #") == tools.MAX_FAILING_CASES
    assert "a" * 900 not in result


async def test_run_solution_without_expected_is_not_reported_as_wrong(monkeypatch):
    """Chưa có `expected` thì judge luôn báo wrong_answer; model từng tưởng lời giải sai."""

    async def judged(*_args, **_kwargs):
        return {
            "verdict": "wrong_answer",
            "passedTests": 0,
            "totalTests": 2,
            "cases": [
                {"order": 1, "verdict": "wrong_answer", "expected": "", "actual": [1]},
                {"order": 2, "verdict": "wrong_answer", "expected": [9], "actual": [2]},
            ],
        }

    monkeypatch.setattr(http, "judge", judged)
    signature = {"functionName": "f", "parameters": [{"name": "n", "type": {"kind": "int"}}], "returnType": {"kind": "int"}}

    async def run(second_expected):
        return await tools.run_solution.ainvoke(
            {
                "language": "cpp",
                "source_code": "int f(int n)",
                "signature": signature,
                "test_cases": [
                    {"order": 1, "args": [1], "expected": None},
                    {"order": 2, "args": [2], "expected": second_expected},
                ],
            },
            config={"configurable": {"auth_token": "t"}},
        )

    pending = await run(None)
    assert "wrong_answer" not in pending and "[[1], [2]]" in pending and '"cpp"' in pending
    # Case CÓ đáp án mà sai thì vẫn phải báo sai.
    wrong = await run([9])
    assert "case #2 wrong_answer" in wrong and "case #1" not in wrong


async def test_run_solution_hands_back_values_and_checks_the_judged_name(monkeypatch):
    """Hai lỗi thật trên prod: `"[3, 4]"` bị chép làm đáp án, và Go viết `rotate_queue`."""

    async def judged(*_args, **_kwargs):
        return {"verdict": "accepted", "cases": [{"order": 1, "verdict": "accepted", "actual": "[3, 4]"}]}

    monkeypatch.setattr(http, "judge", judged)

    async def run(source, kind="list", language="go"):
        return await tools.run_solution.ainvoke(
            {
                "language": language,
                "source_code": source,
                "signature": {"functionName": "rotate_queue", "parameters": [], "returnType": {"kind": kind}},
                "test_cases": [{"order": 1, "args": [], "expected": [3, 4]}],
            },
            config={"configurable": {"auth_token": "t"}},
        )

    assert "[[3, 4]]" in await run("package main\nfunc rotateQueue() []int")
    assert '["[3, 4]"]' in await run("package main\nfunc rotateQueue() string", kind="string")
    refused = await run("package main\nfunc rotate_queue() []int")
    assert refused.startswith("CHƯA CHẠY") and "`rotateQueue`" in refused
    assert "[[3, 4]]" in await run("vector<int> rotate_queue()", language="cpp")


def test_auth_token_missing_is_an_explained_error():
    with pytest.raises(http.ToolCallError):
        http.auth_token({"configurable": {}})


async def test_tool_error_becomes_a_message_not_a_crash():
    """`ToolNode` của LangGraph ném lại lỗi theo mặc định, và một lỗi 404 sẽ giết cả run: trình
    duyệt treo ở dòng tool đang chạy, không câu trả lời, không thông báo."""
    from app.graph import tool_error

    assert tool_error(http.ToolCallError("Không tìm thấy")) == "Tool thất bại: Không tìm thấy"
    # Lỗi ngoài dự tính không được đưa chi tiết vào lịch sử hội thoại.
    message = tool_error(RuntimeError("connect to 10.0.0.5:5432 failed"))
    assert "10.0.0.5" not in message and "lỗi hệ thống" in message


def test_dangling_tool_call_is_dropped_so_the_thread_survives():
    """Một run đứt giữa chừng để lại `tool_call` không có output; OpenAI từ chối cả yêu cầu vì nó,
    nên hội thoại đó sẽ chết vĩnh viễn nếu không dọn."""
    from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

    from app.graph import drop_dangling_tool_calls

    call = {"name": "read_exercise", "args": {}, "id": "c1", "type": "tool_call"}
    dangling = [HumanMessage("hỏi"), AIMessage("", tool_calls=[call]), HumanMessage("hỏi lại")]
    assert [type(m).__name__ for m in drop_dangling_tool_calls(dangling)] == [
        "HumanMessage",
        "HumanMessage",
    ]

    complete = [HumanMessage("hỏi"), AIMessage("", tool_calls=[call]), ToolMessage("ok", tool_call_id="c1")]
    assert drop_dangling_tool_calls(complete) == complete


async def test_run_solution_rejects_a_bad_language_id_before_calling_judge(monkeypatch):
    """Trước đây lỗi này đi tới judge và quay về dưới dạng 5xx không kèm lý do, nên model thử lại
    y hệt ba lần."""

    async def must_not_run(*_args, **_kwargs):  # pragma: no cover - chỉ để phát hiện gọi nhầm
        raise AssertionError("không được gọi judge với id ngôn ngữ sai")

    monkeypatch.setattr(http, "judge", must_not_run)
    result = await tools.run_solution.ainvoke(
        {"language": "Rust", "source_code": "fn main(){}", "test_cases": []},
        config={"configurable": {"auth_token": "t"}},
    )
    assert result.startswith("SAI ID NGÔN NGỮ") and "python" in result


async def test_backend_error_text_survives_for_both_nest_and_fastapi(monkeypatch):
    """Nest dùng khoá `message`, judge (FastAPI) dùng `detail`. Chỉ đọc một khoá thì lỗi thành câu
    rỗng, model không biết mình sai gì và gửi lại y hệt — đúng thứ đã xảy ra với
    "chế độ hàm chưa hỗ trợ ngôn ngữ 'Python'"."""
    import httpx

    real_client = httpx.AsyncClient

    def with_body(body: dict):
        transport = httpx.MockTransport(lambda _request: httpx.Response(422, json=body))

        def build(*args, **kwargs):
            return real_client(*args, transport=transport, **kwargs)

        return build

    for body, needle in (
        ({"message": "Chưa gửi duyệt được, còn thiếu: đề bài"}, "còn thiếu"),
        ({"detail": "chế độ hàm chưa hỗ trợ ngôn ngữ 'Python'"}, "chưa hỗ trợ ngôn ngữ"),
    ):
        monkeypatch.setattr(httpx, "AsyncClient", with_body(body))
        with pytest.raises(http.ToolCallError) as caught:
            await http.call(
                "GET", "http://nowhere.invalid", "/x", {"configurable": {"auth_token": "t"}}
            )
        assert needle in str(caught.value)


async def test_run_solution_requires_signature(monkeypatch):
    """Judge trả 500 trần (không lý do) cho cả hai; model mất ba lượt thử lại y hệt."""

    async def must_not_run(*_args, **_kwargs):  # pragma: no cover - chỉ để bắt gọi nhầm
        raise AssertionError("không được gọi judge với payload làm nó nổ")

    monkeypatch.setattr(http, "judge", must_not_run)
    config = {"configurable": {"auth_token": "t"}}

    # `args` là chế độ hàm, nhưng thiếu `signature` nên judge chạy chế độ stdin.
    missing_spec = await tools.run_solution.ainvoke(
        {"language": "python", "source_code": "x", "test_cases": [{"order": 1, "args": [0], "expected": 0}]},
        config=config,
    )
    assert missing_spec.startswith("THIẾU `signature`")

    # Đề stdin/stdout đã ngừng: không `signature` thì không chạy, kể cả case dạng `input`.
    stdin_case = await tools.run_solution.ainvoke(
        {"language": "python", "source_code": "x", "test_cases": [{"order": 1, "input": "3", "expected": "3"}]},
        config=config,
    )
    assert stdin_case.startswith("THIẾU `signature`")


def test_dropping_a_message_takes_its_answered_siblings_too():
    """Hai lời gọi song song, run chết sau khi mới có kết quả của cái thứ nhất. Bỏ AIMessage mà
    giữ `ToolMessage` còn lại thì nó thành message mồ côi — OpenAI từ chối y hệt."""
    from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

    from app.graph import drop_dangling_tool_calls

    calls = [
        {"name": "list_topics", "args": {}, "id": "a", "type": "tool_call"},
        {"name": "read_exercise", "args": {}, "id": "b", "type": "tool_call"},
    ]
    messages = [
        HumanMessage("hỏi"),
        AIMessage("", tool_calls=calls),
        ToolMessage("xong", tool_call_id="a"),  # "b" không bao giờ có kết quả
    ]
    assert drop_dangling_tool_calls(messages) == [messages[0]]


def _ai(call_id: str, name: str, args: dict):
    return AIMessage(
        content="",
        tool_calls=[{"id": call_id, "name": name, "args": args, "type": "tool_call"}],
    )


def test_repeated_call_is_nudged_once():
    """Bug thật: `validate_exercise_content` bị gọi bốn lần, ba lần cuối với payload giống nhau
    từng byte. Model đọc lại đúng một câu trả lời rồi bỏ cuộc, tiêu ba lượt gọi model."""
    args = {"content": {"statement": "x"}}
    history = [
        _ai("a", "validate_exercise_content", args),
        ToolMessage(tool_call_id="a", content="CHƯA LƯU ĐƯỢC, phải sửa:\n- thiếu languages"),
    ]
    again = [{"id": "b", "name": "validate_exercise_content", "args": args, "type": "tool_call"}]

    nudges = repeated_calls(history, again)
    assert len(nudges) == 1 and nudges[0].tool_call_id == "b"

    # Nhắc lần hai sẽ thành vòng lặp `chat` -> `chat` và bật recursion_limit: tệ hơn hiện trạng.
    history += [_ai("b", "validate_exercise_content", args), nudges[0]]
    assert repeated_calls(history, [{**again[0], "id": "c"}]) == []


def test_changed_args_are_not_nudged():
    history = [
        _ai("a", "validate_exercise_content", {"content": {"statement": "x"}}),
        ToolMessage(tool_call_id="a", content="CHƯA LƯU ĐƯỢC"),
    ]
    fixed = [{
        "id": "b",
        "name": "validate_exercise_content",
        "args": {"content": {"statement": "x", "languages": [{"id": "python"}]}},
        "type": "tool_call",
    }]
    assert repeated_calls(history, fixed) == []


def test_unanswered_call_is_not_a_repeat():
    """Lời gọi chưa có kết quả không tính là lặp — `drop_dangling_tool_calls` sẽ dọn nó."""
    args = {"content": {}}
    history = [_ai("a", "validate_exercise_content", args)]
    again = [{"id": "b", "name": "validate_exercise_content", "args": args, "type": "tool_call"}]
    assert repeated_calls(history, again) == []


def test_read_tools_are_never_nudged():
    """Bug thật (`lecter:b0c50097-…` message [11]→[13]): model gọi lại `read_course` sau khi cây
    vừa bị sửa, nhận câu nhắc "kết quả cũng y hệt" — SAI, cây đã khác — rồi nói với giảng viên là
    nó không đọc lại được khóa học. Trông hệt như mất trí nhớ."""
    args = {"course_id": "e95f16c8-82b7-42ca-9471-476826c1015b"}
    history = [
        _ai("a", "read_course", args),
        ToolMessage(tool_call_id="a", content="THÔNG TIN CHUNG …"),
    ]
    again = [{"id": "b", "name": "read_course", "args": args, "type": "tool_call"}]
    assert repeated_calls(history, again) == []


def test_write_resets_the_repeat_memory():
    """Sau một lệnh ghi, dữ liệu đã đổi nên lời gọi giống hệt trước đó không còn là lặp thừa."""
    args = {"course_id": "c1", "chapters": []}
    history = [
        _ai("a", "validate_curriculum", args),
        ToolMessage(tool_call_id="a", content="HỢP LỆ."),
    ]
    again = [{"id": "b", "name": "validate_curriculum", "args": args, "type": "tool_call"}]

    # Chưa ghi gì: vẫn là lặp thừa, vẫn nhắc.
    assert len(repeated_calls(history, again, {"save_curriculum"})) == 1

    # `save_curriculum` là tool của trình duyệt, tức một lệnh ghi: cây sau đó đã khác.
    written = history + [
        _ai("w", "save_curriculum", {"id": "c1"}),
        ToolMessage(tool_call_id="w", content='{"outcome":"applied"}'),
    ]
    assert repeated_calls(written, again, {"save_curriculum"}) == []


def test_reading_the_studio_draft_does_not_reset_the_repeat_memory():
    """`read_exercise_draft` cũng là tool của trình duyệt nhưng CHỈ ĐỌC. Coi nó là lệnh ghi thì
    model chỉ cần đọc lại biểu mẫu giữa hai lần gọi hỏng là thoát được hàng rào chống lặp."""
    args = {"content": {"statement": "x"}}
    frontend = {"apply_exercise_draft", "read_exercise_draft"}
    history = [
        _ai("a", "validate_exercise_content", args),
        ToolMessage(tool_call_id="a", content="CHƯA LƯU ĐƯỢC"),
        _ai("r", "read_exercise_draft", {}),
        ToolMessage(tool_call_id="r", content="## Tiêu đề (title)\nHai số"),
    ]
    again = [{"id": "b", "name": "validate_exercise_content", "args": args, "type": "tool_call"}]
    assert len(repeated_calls(history, again, frontend)) == 1


def test_server_call_beside_a_browser_call_gets_answered():
    """F1. Model gọi kèm `read_course` cùng `save_curriculum` trong một message. Lượt dừng ở tool
    trình duyệt nên `read_course` không chạy — không trả lời nó thì lượt sau
    `drop_dangling_tool_calls` bỏ CẢ message, kéo theo lệnh ghi đã được giảng viên duyệt."""
    calls = [
        {"id": "s", "name": "read_course", "args": {}, "type": "tool_call"},
        {"id": "w", "name": "save_curriculum", "args": {}, "type": "tool_call"},
    ]
    answers = unrun_tool_results(calls, {"save_curriculum"})
    assert [m.tool_call_id for m in answers] == ["s"]

    # Có câu trả lời cho `s` rồi thì cả message sống sót qua lượt sau.
    history = [
        AIMessage(content="", tool_calls=calls),
        *answers,
        ToolMessage(tool_call_id="w", content='{"outcome":"applied"}'),
    ]
    assert len(drop_dangling_tool_calls(history)) == 3


def test_duplicate_tool_name_is_dropped_before_bind():
    """F8. Định tuyến đã ưu tiên tool server, nhưng `bind_tools` vẫn gửi hai mục cùng tên lên
    OpenAI và bị từ chối cả yêu cầu — trang khai nhầm không chiếm được quyền nhưng giết cả run."""
    state = {"tools": [{"name": "run_solution"}, {"name": "save_curriculum"}]}
    assert [tool["name"] for tool in frontend_tools(state, SERVER_NAMES)] == ["save_curriculum"]


async def test_workspace_gate_follows_owner_plan(monkeypatch):
    """Lecter trong nhóm là tính năng trả phí của CHỦ NHÓM: thiếu tính năng thì 403 trước khi tốn lượt AI."""
    from types import SimpleNamespace

    from fastapi import HTTPException

    from app.lecter.endpoint import _workspace_gate

    detail = {"id": "g1", "currentMembership": {"role": "owner"}, "plan": {"name": "Free", "features": []}}

    async def fake(method, path, config, **_):
        return detail

    monkeypatch.setattr(http, "workspace", fake)
    request = SimpleNamespace(state=SimpleNamespace(access_token="t"))
    with pytest.raises(HTTPException) as refused:
        await _workspace_gate("nhom", request)
    assert refused.value.status_code == 403 and "Free" in refused.value.detail

    detail["plan"] = {"name": "Plus", "features": ["advanced_assignments"], "restriction": None}
    assert await _workspace_gate("nhom", request) == "g1"


def test_prompt_covers_rejected_and_off_topic():
    from app.lecter.prompt import INSTRUCTIONS

    assert 'outcome: "rejected"' in INSTRUCTIONS and "NGOÀI PHẠM VI" in INSTRUCTIONS
    assert "KIỂM NGÔN NGỮ TRƯỚC KHI TẠO" in INSTRUCTIONS
