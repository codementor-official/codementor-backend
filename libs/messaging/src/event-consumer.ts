import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '@codementor/platform';
import type { EventEnvelope, TopicName, TopicPayloadMap } from '@codementor/contracts';
import { KafkaClient } from './kafka.client';

export type EventHandler<T extends TopicName> = (
  payload: TopicPayloadMap[T],
  envelope: EventEnvelope<TopicPayloadMap[T]>,
) => Promise<void>;

/**
 * Đăng ký handler cho topic, kèm khử trùng lặp.
 *
 * Kafka đảm bảo **at-least-once**: cùng một message có thể được giao lại khi consumer
 * restart, rebalance, hoặc commit offset thất bại. Không khử trùng thì "cộng 50 XP"
 * chạy hai lần là chuyện sớm muộn.
 *
 * Chống trùng bằng bảng `processed_events` với khoá chính (consumer, event_id):
 * ghi trùng sẽ vi phạm PK → bỏ qua message.
 *
 * Handler lỗi thì ném lại để kafkajs giao lại (lỗi tạm thời tự khỏi). Lỗi tới lần thứ
 * `MAX_ATTEMPTS` thì message vào bảng `dead_letters` và consumer đi tiếp — không thì một
 * message hỏng chặn cả partition mãi mãi. Phát lại bằng `scripts/replay-dead-letters.mjs`.
 */
@Injectable()
export class EventConsumer implements OnModuleDestroy {
  private readonly logger = new Logger(EventConsumer.name);
  private readonly registrations: {
    topic: TopicName;
    handler: EventHandler<TopicName>;
    replaySafe: boolean;
    fromBeginning: boolean;
  }[] = [];
  private started = false;
  /** Số lần lỗi theo vị trí message. Trong RAM: restart process thì đếm lại, chỉ thêm vài lượt thử. */
  private readonly failures = new Map<string, number>();

  /** Đủ dài để vượt qua một lần DB/SES chập chờn (kafkajs lùi dần giữa các lần), đủ ngắn để không kẹt partition. */
  static readonly MAX_ATTEMPTS = 10;

  constructor(
    private readonly kafka: KafkaClient,
    private readonly prisma: PrismaService,
  ) {}

  /** Gọi trong onModuleInit của từng service. */
  on<T extends TopicName>(
    topic: T,
    handler: EventHandler<T>,
    options: { replaySafe?: boolean; fromBeginning?: boolean } = {},
  ): this {
    this.registrations.push({
      topic,
      handler: handler as EventHandler<TopicName>,
      replaySafe: options.replaySafe ?? false,
      fromBeginning: options.fromBeginning ?? false,
    });
    return this;
  }

  async start(consumerName: string): Promise<void> {
    if (this.started || this.registrations.length === 0) return;
    // A local process against shared Kafka must not join the real consumer groups.
    if (process.env.KAFKA_CONSUME === 'false') return;
    this.started = true;

    // Trước khi subscribe: topic chưa từng được phát lần nào vẫn phải tồn tại, nếu không
    // kafkajs ném UNKNOWN_TOPIC_OR_PARTITION ngay trong onModuleInit và service chết.
    await this.kafka.ensureTopics(this.registrations.map((r) => r.topic));

    const consumer = this.kafka.createConsumer();
    await consumer.connect();

    for (const { topic, fromBeginning } of this.registrations) {
      await consumer.subscribe({ topic, fromBeginning });
    }

    await consumer.run({
      eachMessage: async ({ topic, partition, message }) => {
        if (!message.value) return;

        let envelope: EventEnvelope;
        try {
          envelope = JSON.parse(message.value.toString()) as EventEnvelope;
        } catch {
          // Không parse được thì giao lại bao nhiêu lần cũng vậy; ném sẽ chặn partition.
          this.logger.error(`bỏ qua message không phải JSON trên ${topic} offset ${message.offset}`);
          return;
        }
        if (!envelope.eventId) {
          this.logger.error(`bỏ qua message thiếu eventId trên ${topic} offset ${message.offset}`);
          return;
        }
        const handled = this.registrations.filter((r) => r.topic === topic);

        for (const [index, { handler, replaySafe }] of handled.entries()) {
          const position = `${topic}:${partition}:${message.offset}:${index}`;
          // Opt-in for handlers whose own writes are idempotent. Mark AFTER success,
          // so a process crash cannot acknowledge an event before scheduling it.
          const isNew = replaySafe
            ? !(await this.alreadyProcessed(consumerName, envelope.eventId))
            : await this.markProcessed(consumerName, envelope.eventId, topic);
          if (!isNew) {
            this.logger.debug(`bỏ qua ${topic} (${envelope.eventId}) — đã xử lý`);
            continue;
          }
          try {
            await handler(envelope.payload as never, envelope as never);
            if (replaySafe) await this.markProcessed(consumerName, envelope.eventId, topic);
            this.failures.delete(position);
          } catch (error) {
            // Nhả dấu đã-xử-lý để lần giao lại (hoặc lần phát lại từ dead_letters) còn chạy được.
            if (!replaySafe) await this.unmarkProcessed(consumerName, envelope.eventId);
            const attempts = (this.failures.get(position) ?? 0) + 1;
            this.logger.error(
              `xử lý ${topic} thất bại lần ${attempts}/${EventConsumer.MAX_ATTEMPTS} (correlationId=${envelope.correlationId})`,
              error as Error,
            );
            if (attempts < EventConsumer.MAX_ATTEMPTS) {
              this.failures.set(position, attempts);
              throw error; // kafkajs sẽ retry theo cấu hình
            }
            // Ghi DLQ lỗi (DB sập) thì ném: bộ đếm giữ nguyên, lần giao sau lại tới ngưỡng và ghi lại.
            await this.deadLetter(consumerName, topic, message.key?.toString() ?? null, envelope, error, attempts);
            this.failures.delete(position);
            this.logger.error(`đã chuyển ${topic} (${envelope.eventId}) vào dead_letters, đi tiếp`);
          }
        }
      },
    });

    this.logger.log(
      `đang nghe: ${[...new Set(this.registrations.map((r) => r.topic))].join(', ')}`,
    );
  }

  onModuleDestroy(): void {
    this.started = false;
  }

  private async deadLetter(
    consumer: string,
    topic: string,
    partitionKey: string | null,
    envelope: EventEnvelope,
    error: unknown,
    attempts: number,
  ): Promise<void> {
    const reason = error instanceof Error ? (error.stack ?? error.message) : String(error);
    await this.prisma.$executeRaw`
      INSERT INTO dead_letters (consumer, topic, partition_key, event_id, payload, error, attempts)
      VALUES (${consumer}, ${topic}, ${partitionKey}, ${envelope.eventId}::uuid,
              ${JSON.stringify(envelope)}::jsonb, ${reason.slice(0, 4000)}, ${attempts})`;
  }

  /** true nếu đây là lần đầu thấy event này. */
  private async alreadyProcessed(consumer: string, eventId: string): Promise<boolean> {
    const [row] = await this.prisma.$queryRaw<{ present: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM processed_events WHERE consumer=${consumer} AND event_id=${eventId}::uuid) AS present`;
    return row.present;
  }

  private async markProcessed(consumer: string, eventId: string, topic: string): Promise<boolean> {
    const inserted = await this.prisma.$executeRaw`
      INSERT INTO processed_events (consumer, event_id, topic)
      VALUES (${consumer}, ${eventId}::uuid, ${topic})
      ON CONFLICT (consumer, event_id) DO NOTHING`;
    return inserted > 0;
  }

  private async unmarkProcessed(consumer: string, eventId: string): Promise<void> {
    await this.prisma.$executeRaw`
      DELETE FROM processed_events WHERE consumer = ${consumer} AND event_id = ${eventId}::uuid`;
  }
}
