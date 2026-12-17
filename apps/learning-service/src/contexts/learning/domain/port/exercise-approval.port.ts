export const EXERCISE_APPROVAL_PORT = Symbol('EXERCISE_APPROVAL_PORT');

/** Bài code thuộc exercise-service — learning-service không ghi thẳng vào bảng của nó. */
export interface ExerciseApprovalPort {
  /** `authorization` là token của admin đang duyệt; exercise-service tự kiểm vai trò. */
  /** `courseOnly`: khoá có giá nên bài chỉ mở cho người học được khoá, không vào kho luyện tập chung. */
  approve(exerciseId: string, authorization: string, courseOnly: boolean): Promise<void>;
  /** Khoá học bị gỡ hoặc hoàn tác duyệt: bài đi kèm rời khỏi kho luyện tập cùng quyết định đó. */
  takedown(exerciseId: string, decision: 'archive' | 'revert', reason: string | null, authorization: string): Promise<void>;
  /** Vì sao bài chưa duyệt kèm khóa học được; `null` = được. Hỏi lúc giảng viên gửi duyệt khoá. */
  check(exerciseId: string, authorization: string): Promise<string | null>;
}
