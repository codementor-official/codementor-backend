import { TOPICS, type AuditRecordedV1 } from '@codementor/contracts';
import type { EventBus } from './event-bus.port';

/**
 * Phát một dòng nhật ký kiểm toán cho core-service ghi. KHÔNG ném lỗi: nhật ký là việc phụ,
 * Kafka trục trặc không được làm hỏng thao tác quản trị vừa thành công (cùng lập luận với
 * `AuditLogService.record`).
 */
export async function recordAudit(
  bus: EventBus,
  actor: { externalId: string; displayName?: string; email?: string },
  entry: Omit<AuditRecordedV1, 'actorExternalId' | 'actorName'>,
  log?: { error(message: string, error?: Error): void },
): Promise<void> {
  try {
    await bus.publish(TOPICS.AUDIT_RECORDED, {
      actorExternalId: actor.externalId,
      actorName: actor.displayName || actor.email || 'Quản trị viên',
      ...entry,
    });
  } catch (error) {
    log?.error(`không phát được nhật ký ${entry.action} cho ${entry.targetId}`, error as Error);
  }
}

/**
 * Admin sửa nội dung của giảng viên qua đường của giảng viên (roles guard cho admin đi mọi
 * cửa). Chỉ ghi khi người sửa là admin VÀ không phải tác giả — tác giả sửa bài mình không
 * phải thao tác quản trị (rà soát 2026-11-30, C-08).
 */
export async function recordAdminEdit(
  bus: EventBus,
  user: { externalId: string; displayName?: string; email?: string; role: string; id: string | null },
  target: { kind: 'course' | 'roadmap' | 'article' | 'exercise'; id: string; title: string; ownerId: string | null },
  what: string,
  log?: { error(message: string, error?: Error): void },
): Promise<void> {
  if (user.role !== 'admin' || (user.id !== null && user.id === target.ownerId)) return;
  const noun = { course: 'khoá học', roadmap: 'lộ trình', article: 'bài viết', exercise: 'bài code' }[target.kind];
  await recordAudit(
    bus,
    user,
    {
      action: `${target.kind}.edited_by_admin`,
      targetType: target.kind,
      targetId: target.id,
      summary: `${user.displayName || 'Quản trị viên'} đã sửa ${what} của ${noun} “${target.title}”`,
      metadata: { what, ownerId: target.ownerId },
    },
    log,
  );
}
