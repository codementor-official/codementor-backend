import type { UsageBlocker } from '@codementor/kernel';
import type { Exercise } from '../model/exercise';
import type { ExerciseContent } from '../model/exercise-content';
import type { Slug } from '../model/slug';

export interface ExerciseListFilter {
  /** `null` = kho chung (mọi tác giả). Có giá trị = chỉ bài của người đó. */
  authorId: string | null;
  /** Hàng chờ duyệt: mọi tác giả, chỉ `pending_review`. Sắp CŨ TRƯỚC. */
  pendingOnly?: boolean;
  /** Trang quản trị: mọi tác giả, mọi trạng thái TRỪ `draft`, trừ khi có `status` ép cụ thể. */
  excludeDraft?: boolean;
  kind?: string;
  difficulty?: string;
  /** OR semantics: bài mang ít nhất một chủ đề đã chọn. */
  topicIds?: string[];
  viewerId?: string;
  progress?: 'solved' | 'attempted' | 'unsolved';
  status?: string;
  /** Chỉ dùng cho kho chung: buộc public + published. */
  publishedOnly: boolean;
  updatedFrom?: Date;
  updatedTo?: Date;
  q?: string;
  limit: number;
  cursor?: { updatedAt: Date; id: string };
}

export interface ExerciseListItem {
  id: string;
  slug: string;
  title: string;
  summary: string | null;
  kind: string;
  difficulty: string;
  status: string;
  visibility: string;
  /** XP của bản đang sửa ở studio/hàng chờ; của bản công khai ở kho bài. */
  xpReward: number;
  authorId: string | null;
  authorName: string | null;
  topics: ExerciseTopic[];
  progressStatus: 'todo' | 'attempted' | 'solved';
  attemptCount: number;
  bestScore: number | null;
  /**
   * Tác giả đang XIN GỠ nội dung này và chờ admin quyết.
   *
   * Không phải một trạng thái riêng: nội dung vẫn `published` và học viên vẫn dùng bình
   * thường. Dấu hiệu là `published` + có `rejection_reason` — xem `removalRequested` ở
   * aggregate. Có mặt trong danh sách (không chỉ ở chi tiết) vì hàng chờ duyệt phải LỌC
   * ra được chúng: thiếu nó thì một yêu cầu xin gỡ chỉ tồn tại trong thông báo, và bấm
   * vào thông báo sẽ dẫn tới một màn hình không có gì.
   */
  removalRequested: boolean;
  /** Bản đang công khai có bản sửa bị admin trả về (`revision_feedback`) — khay "Đã từ chối". */
  revisionReturned: boolean;
  /** `pending_review` nhưng vẫn công khai: bản đang sống chờ duyệt lại. */
  liveDuringReview: boolean;
  forkedFromId: string | null;
  updatedAt: Date;
}

export interface ExerciseTopic {
  id: string;
  slug: string;
  name: string;
  category: string;
}

export interface ExerciseTopicSummary extends ExerciseTopic {
  count: number;
  solved: number;
  attempted: number;
}

export interface ExerciseProgressSummary {
  total: number;
  solved: number;
  attempted: number;
  unsolved: number;
}

/** Dải KPI trang quản lý bài code. Lượt nộp/tỉ lệ AC thuộc trang Chấm bài, không ở đây. */
export interface ExerciseAdminSummary {
  /** Mọi trạng thái, kể cả `draft`. */
  byStatus: Record<string, number>;
  /** Chỉ bài đang công khai — độ khó của kho mà người học thực sự thấy. */
  byDifficulty: Record<string, number>;
  removalRequested: number;
}

export type ExerciseViewerProgress = 'todo' | 'attempted' | 'solved';

export interface ExerciseRepository {
  adminSummary(): Promise<ExerciseAdminSummary>;
  /**
   * Mặc định trả BẢN LÀM VIỆC (đã phủ `pending_revision`) — bản an toàn để sửa rồi `save`.
   * `live: true` trả bản học viên đang làm và judge đang chấm; chỉ để đọc, không được `save`.
   */
  findById(id: string, options?: { live?: boolean }): Promise<Exercise | null>;
  existsBySlug(slug: Slug): Promise<boolean>;
  /** Đọc dạng phẳng cho màn danh sách: aggregate không phục vụ truy vấn. */
  list(filter: ExerciseListFilter): Promise<ExerciseListItem[]>;
  /** Chỉ chủ đề đang được dùng bởi bài public + published, kèm số bài. */
  listTopics(userId: string): Promise<ExerciseTopicSummary[]>;
  progressSummary(userId: string): Promise<ExerciseProgressSummary>;
  /** Tiến độ của MỘT người trên MỘT bài; chưa đụng tới thì `todo`. */
  progressOf(exerciseId: string, userId: string): Promise<ExerciseViewerProgress>;
  save(exercise: Exercise): Promise<void>;
  delete(id: string): Promise<void>;
  /** `viewerId` null = thấy hết (admin). */
  findReferencingCourses(
    exerciseId: string,
    viewerId: string | null,
  ): Promise<{ id: string; title: string; slug: string }[]>;
  /**
   * Mọi thứ đang trỏ tới bài. Có loại FK chặn (bài học, bài nộp), có loại CASCADE sẽ âm thầm
   * xoá theo (bài tập nhóm, lời giải, bộ đề) — cả hai đều phải chặn trước khi xoá.
   */
  findBlockers(exerciseId: string): Promise<UsageBlocker[]>;
  /** Tiêu đề một khoá học đang chờ duyệt có dùng bài này, hoặc null. */
  /** Người này mở được một khoá có bài này (đã mua, đã ghi danh), hoặc bài nằm ở ô "cho học trước". */
  hasCourseAccess(exerciseId: string, userId: string): Promise<boolean>;
  findCourseUnderReview(exerciseId: string): Promise<string | null>;
}

/**
 * KHÔNG có `countReferencingLessons` ở đây. Đếm số chương đang dùng một bài nghĩa là đọc
 * bảng `lessons`, thuộc learning-service — `docs/02-service-architecture.md §5` cấm đọc
 * chéo bảng. Con số đó sẽ lấy qua HTTP khi learning-service expose ở 4d. Còn việc chặn
 * xoá thì CSDL đã lo bằng ON DELETE RESTRICT, không cần đếm trước.
 */
export interface ExerciseContentRepository {
  findByExerciseId(exerciseId: string): Promise<ExerciseContent | null>;
  /** Trả về `_id` của document để gán vào `exercises.content_ref`. */
  upsert(exerciseId: string, kind: string, content: ExerciseContent): Promise<string>;
  deleteByExerciseId(exerciseId: string): Promise<void>;
}

export const EXERCISE_REPOSITORY = Symbol('EXERCISE_REPOSITORY');
export const EXERCISE_CONTENT_REPOSITORY = Symbol('EXERCISE_CONTENT_REPOSITORY');
