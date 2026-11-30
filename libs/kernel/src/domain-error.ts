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
