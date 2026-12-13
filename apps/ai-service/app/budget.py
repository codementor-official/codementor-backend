"""Hạn mức AI theo ngày, một chỗ cho mọi bề mặt.

Tách khỏi `rag.py` khi có bề mặt thứ hai: gợi ý testcase gọi model nhiều lần hơn hỏi đáp tài
liệu, và trộn chung một bộ đếm nghĩa là một người soạn bài dùng hết lượt của chính họ ở AI
Tutor. Khoá mang `kind` nên mỗi bề mặt có ngân sách riêng.
"""

from datetime import UTC, datetime, time, timedelta

from fastapi import HTTPException
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError

from app import telemetry


def _now() -> datetime:
    return datetime.now(UTC)


DEFAULT_MESSAGE = "Bạn đã dùng hết lượt AI hôm nay. Vui lòng thử lại vào ngày mai (UTC)."


def _key(user_id: str, kind: str) -> str:
    return f"{user_id}:{kind}:{_now().date().isoformat()}"


def resets_at() -> datetime:
    """Bộ đếm theo ngày UTC: lượt mới bắt đầu lúc 00:00 UTC, tức 07:00 giờ Việt Nam."""
    return datetime.combine(_now().date() + timedelta(days=1), time.min, tzinfo=UTC)


async def used(db, user_id: str, kind: str) -> int:
    """Số lượt đã dùng hôm nay, đọc đúng khoá mà `consume` tăng."""
    usage = await db["ai_usage"].find_one({"_id": _key(user_id, kind)})
    return usage["count"] if usage else 0


async def consume(
    db, user_id: str, kind: str, limit: int, cost: int = 1, message: str | None = None
) -> None:
    """Tăng bộ đếm của (user, kind, ngày UTC) và 429 khi vượt hạn mức.

    `message` để mỗi bề mặt nói đúng thứ người dùng vừa bấm. Hạn mức chia theo `kind`, nhưng
    người dùng không biết điều đó — họ hỏi Codey và nhận câu "hết lượt AI" trong khi AI Tutor
    vẫn còn nguyên lượt là một câu gây hiểu nhầm.
    """
    key = _key(user_id, kind)
    update = {"$inc": {"count": cost}, "$setOnInsert": {"expiresAt": _now() + timedelta(days=3)}}
    try:
        usage = await db["ai_usage"].find_one_and_update(
            {"_id": key}, update, upsert=True, return_document=ReturnDocument.AFTER
        )
    except DuplicateKeyError:
        usage = await db["ai_usage"].find_one_and_update(
            {"_id": key}, {"$inc": {"count": cost}}, return_document=ReturnDocument.AFTER
        )
    if usage["count"] > limit:
        telemetry.record(ok=False, errorType="daily_limit")
        raise HTTPException(429, message or DEFAULT_MESSAGE)
