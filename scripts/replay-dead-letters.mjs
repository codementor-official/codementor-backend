// Phát lại message đã vào `dead_letters` sau khi sửa nguyên nhân lỗi.
//
//   node --env-file=.env scripts/replay-dead-letters.mjs            # liệt kê, không đổi gì
//   node --env-file=.env scripts/replay-dead-letters.mjs <id> [...]  # phát lại các dòng này
//   node --env-file=.env scripts/replay-dead-letters.mjs --all       # phát lại mọi dòng chưa phát
//
// Đưa lại vào `outbox` với nguyên envelope (giữ `eventId`), poller của service bật outbox đẩy
// lên Kafka. Mọi consumer group của topic đều nhận lại, nhưng group đã xử lý sẽ bỏ qua nhờ
// `processed_events`; chỉ consumer từng lỗi mới chạy lại.
import { PrismaClient } from '@prisma/client';

const args = process.argv.slice(2);
const all = args.includes('--all');
const ids = args.filter((arg) => !arg.startsWith('--'));
const prisma = new PrismaClient();

try {
  if (!all && ids.length === 0) {
    const rows = await prisma.$queryRaw`
      SELECT id, consumer, topic, event_id, attempts, created_at, left(error, 200) AS error
      FROM dead_letters WHERE replayed_at IS NULL ORDER BY created_at`;
    console.table(rows);
    console.log('Phát lại: thêm <id>... hoặc --all');
  } else {
    const replayed = await prisma.$executeRaw`
      WITH picked AS (
        UPDATE dead_letters SET replayed_at = now()
        WHERE replayed_at IS NULL AND (${all} OR id = ANY(${ids}::uuid[]))
        RETURNING topic, partition_key, payload, created_at
      )
      INSERT INTO outbox (id, topic, partition_key, payload)
      SELECT gen_random_uuid(), topic, partition_key, payload FROM picked ORDER BY created_at`;
    console.log(`Đã đưa ${replayed} message vào outbox`);
  }
} finally {
  await prisma.$disconnect();
}
