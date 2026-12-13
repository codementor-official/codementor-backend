// Chạy TRƯỚC khi deploy code dùng outbox cho bài nộp: Prisma client mới đọc cột
// `submissions.idempotency_key`, thiếu cột là mọi lệnh nộp bài lỗi.
//
//   npm run migrate:messaging-reliability
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
try {
  await prisma.$executeRawUnsafe(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS idempotency_key uuid`);
  // NULL không trùng nhau trong unique index của Postgres: bài nộp cũ (không khoá) không vướng.
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS submissions_user_id_idempotency_key_key
    ON submissions(user_id, idempotency_key)`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS dead_letters (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    consumer text NOT NULL,
    topic text NOT NULL,
    partition_key text,
    event_id uuid NOT NULL,
    payload jsonb NOT NULL,
    error text NOT NULL,
    attempts int NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    replayed_at timestamptz
  )`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS idx_dead_letters_pending
    ON dead_letters(created_at) WHERE replayed_at IS NULL`);
  console.log('submissions.idempotency_key and dead_letters ready');
} finally {
  await prisma.$disconnect();
}
