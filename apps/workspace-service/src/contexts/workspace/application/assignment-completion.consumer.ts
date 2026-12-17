import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { TOPICS } from '@codementor/contracts';
import type { SubmissionEvaluatedV1 } from '@codementor/contracts';
import { EventConsumer } from '@codementor/messaging';
import { PrismaService } from '@codementor/platform';

/**
 * Bài nộp thuộc một bài giao được chấm ĐẠT thì bài giao chuyển `done` (hoặc `late` nếu nộp trễ hạn).
 * Trước đây không ai ghi trạng thái này nên UI hiển thị "Chưa bắt đầu" dù đã nộp đạt.
 * Chỉ nâng cấp từ notstarted/inprogress: không đè bài đã done/late.
 */
@Injectable()
export class AssignmentCompletionConsumer implements OnModuleInit {
  private readonly logger = new Logger(AssignmentCompletionConsumer.name);

  constructor(
    private readonly events: EventConsumer,
    private readonly prisma: PrismaService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.events.on(TOPICS.SUBMISSION_EVALUATED, (payload) => this.handle(payload));
    try {
      await this.events.start('workspace-service');
    } catch (cause) {
      this.logger.error(`Không đăng ký được consumer Kafka: ${String(cause)}`);
    }
  }

  async handle(payload: SubmissionEvaluatedV1): Promise<void> {
    if (!payload.accepted || !payload.assignmentId) return;
    const submission = await this.prisma.submissions.findUnique({
      where: { id: payload.submissionId },
      select: { is_late: true },
    });
    await this.prisma.assignments.updateMany({
      where: { id: payload.assignmentId, status: { in: ['notstarted', 'inprogress'] } },
      data: { status: submission?.is_late ? 'late' : 'done', updated_at: new Date() },
    });
  }
}
