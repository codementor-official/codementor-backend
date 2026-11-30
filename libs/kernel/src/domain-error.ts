/**
 * Lỗi nghiệp vụ. `code` là định danh ổn định để tầng HTTP ánh xạ sang status,
 * còn `message` dành cho người đọc — không bao giờ dịch ngược từ message.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  protected constructor(
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** Vi phạm bất biến/quy tắc nghiệp vụ. → HTTP 422 */
export class BusinessRuleViolation extends DomainError {
  readonly code = 'BUSINESS_RULE_VIOLATION';
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

/** Dữ liệu đầu vào sai ở tầng domain (khác validation HTTP). → HTTP 400 */
export class InvalidInput extends DomainError {
  readonly code = 'INVALID_INPUT';
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

/** Không tìm thấy aggregate. → HTTP 404 */
export class NotFound extends DomainError {
  readonly code = 'NOT_FOUND';
  constructor(resource: string, id?: string) {
    // Nhiều chỗ gọi truyền cả câu ("Không tìm thấy nhóm học tập"); bỏ tiền tố để không lặp chữ.
    const noun = resource.replace(/^Không tìm thấy\s+/u, '');
    super(`Không tìm thấy ${noun}${id ? ` với id ${id}` : ''}`, { resource: noun, id });
  }
}

/** Đã tồn tại (vi phạm ràng buộc duy nhất). → HTTP 409 */
export class AlreadyExists extends DomainError {
  readonly code = 'ALREADY_EXISTS';
  constructor(resource: string, details?: Record<string, unknown>) {
    super(`${resource} đã tồn tại`, details);
  }
}

/**
 * Không xoá/đổi được vì thứ khác đang tham chiếu tới. → HTTP 409
 *
 * Khác `AlreadyExists`: đó là "trùng khoá khi ghi", còn đây là "còn người dùng khi xoá".
 * Postgres trả cùng một SQLSTATE 23503 cho cả hai chiều của khoá ngoại, nên chỉ nơi gọi
 * mới biết đang ở chiều nào.
 */
export class InUse extends DomainError {
  readonly code = 'IN_USE';
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }

  /**
   * Câu lỗi chuẩn khi còn dữ liệu trỏ tới: nêu đủ từng loại và số lượng, để người dùng biết
   * phải gỡ cái gì. `details.blockers` cho client tự hiển thị lại.
   */
  static by(resource: string, blockers: UsageBlocker[]): InUse {
    const list = blockers.map((b) => `${b.count} ${b.label}`).join(', ');
    return new InUse(
      `${resource} không xoá được vì còn ${list}. Nếu không muốn hiển thị nữa, hãy gỡ nội dung (lưu trữ) thay vì xoá.`,
      { blockers },
    );
  }
}

/** Một loại dữ liệu đang trỏ tới bản ghi sắp xoá. `label` là danh từ tiếng Việt đứng sau số đếm. */
export interface UsageBlocker {
  kind: string;
  label: string;
  count: number;
}

/** Bỏ các loại có số đếm 0 — chỉ giữ thứ thật sự đang chặn. */
export function activeBlockers(blockers: UsageBlocker[]): UsageBlocker[] {
  return blockers.filter((b) => b.count > 0);
}

/** Đủ xác thực nhưng không đủ quyền cho hành động này. → HTTP 403 */
export class NotAuthorized extends DomainError {
  readonly code = 'NOT_AUTHORIZED';
  constructor(action: string, details?: Record<string, unknown>) {
    super(`Không có quyền thực hiện: ${action}`, details);
  }
}

/**
 * A plan limit would be exceeded. `code` is specific (e.g. `WORKSPACE_STORAGE_LIMIT_REACHED`)
 * so clients can offer the right fix; `details` carries the limit and current usage. → HTTP 422
 */
export class QuotaExceeded extends DomainError {
  constructor(
    readonly code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message, details);
  }
}

/**
 * Tên trạng thái nội dung để đặt vào câu lỗi cho người đọc. Trước đây câu lỗi in thẳng
 * `pending_review`, `changes_requested`… ra màn hình (rà soát 2026-11-30, C-12).
 */
const CONTENT_STATUS_LABELS: Record<string, string> = {
  draft: 'bản nháp',
  pending_review: 'chờ duyệt',
  changes_requested: 'cần chỉnh sửa',
  rejected: 'bị từ chối',
  published: 'đã công khai',
  archived: 'đã gỡ',
};

export function contentStatusLabel(status: string): string {
  return CONTENT_STATUS_LABELS[status] ?? status;
}

/** Bản ghi đã đổi sau khi người dùng mở nó ra (khoá lạc quan). → HTTP 409 */
export class StaleVersion extends DomainError {
  readonly code = 'STALE_VERSION';
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

/**
 * Người quyết định gửi kèm `updatedAt` của bản họ đã xem; khác bản hiện tại thì dừng.
 * Không gửi thì bỏ qua (client cũ). Rà soát 2026-11-30, C-02: admin duyệt được một bản
 * giảng viên vừa sửa và gửi lại mà admin chưa từng mở.
 */
export function assertSameVersion(current: Date, expected: string | null | undefined): void {
  if (!expected) return;
  if (new Date(expected).getTime() !== current.getTime()) {
    throw new StaleVersion(
      'Nội dung vừa được thay đổi sau khi bạn mở nó. Hãy tải lại và xem bản mới trước khi quyết định.',
      { currentUpdatedAt: current.toISOString(), expectedUpdatedAt: expected },
    );
  }
}
