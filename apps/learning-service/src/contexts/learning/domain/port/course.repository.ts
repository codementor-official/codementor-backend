import type { UsageBlocker } from '@codementor/kernel';
import type { Course } from '../model/course';
import type { ChapterDraft, LessonType } from '../model/curriculum';
import type { CatalogueTopic, CatalogueTopicSummary } from './catalogue-topic';

export interface CourseListFilter {
  ids?: string[];
  createdBy: string | null;
  publishedOnly: boolean;
  /** Hàng chờ duyệt: mọi tác giả, chỉ `pending_review`, sắp cũ trước. */
  pendingOnly?: boolean;
  /** Trang quản trị: mọi tác giả, mọi trạng thái TRỪ `draft`, trừ khi có `status` ép cụ thể. */
  excludeDraft?: boolean;
  level?: string;
  topicIds?: string[];
  status?: string;
  /** Lọc theo giảng viên đứng tên — trang quản trị xem theo từng tác giả. */
  authorId?: string;
  updatedFrom?: Date;
  updatedTo?: Date;
  q?: string;
  limit: number;
  cursor?: { updatedAt: Date; id: string };
}

export interface CourseListItem {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  coverImageUrl: string | null;
  level: string;
  status: string;
  durationHours: number | null;
  totalChapters: number;
  totalLessons: number;
  createdBy: string | null;
  authorName: string | null;
  topics: CatalogueTopic[];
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
  /** Bản công khai có thay đổi đã lưu mà chưa gửi duyệt lại. `false` ở danh mục công khai. */
  editedSinceReview: boolean;
  updatedAt: Date;
}

/**
 * Tên hiển thị của tác giả, để gắn vào sự kiện `evt.course.published.v1`.
 *
 * Cùng lối đọc mà `findMany` đã dùng (LEFT JOIN `users` chỉ để lấy `display_name`) —
 * không phải đường ghi, và cũng không phải quyền đọc mới: danh mục khóa học vốn đã
 * hiện tên tác giả theo đúng cách này.
 */
export interface AuthorNameLookup {
  authorNameOf(userId: string): Promise<string | null>;
  /** Keycloak `sub` của người đang học khóa này (ghi danh chưa bỏ) — để báo bản cập nhật. */
  activeLearnerExternalIds(courseId: string): Promise<string[]>;
}

export interface StoredLesson {
  id: string;
  title: string;
  type: LessonType;
  durationMinutes: number | null;
  isPreview: boolean;
  isOptional: boolean;
  position: number;
  exerciseId: string | null;
  contentRef: string | null;
  /** Lấy kèm từ `exercises` để studio hiện tên mà không phải gọi service khác. */
  exerciseTitle: string | null;
  exerciseStatus: string | null;
  exerciseAuthorId: string | null;
}

export interface StoredChapter {
  id: string;
  title: string;
  description: string | null;
  isOptional: boolean;
  position: number;
  lessons: StoredLesson[];
}

/** Dải KPI trang quản lý khóa học. Mọi số đếm đọc thẳng từ bảng gốc, không từ cột đệm. */
export interface CourseAdminSummary {
  /** Mọi trạng thái, kể cả `draft` — số khóa đang soạn cũng là thông tin. */
  byStatus: Record<string, number>;
  removalRequested: number;
  /** Ghi danh chưa bỏ học (`status <> 'dropped'`). */
  enrollments: number;
  /** `null` khi chưa có đánh giá nào — khác với trung bình bằng 0. */
  avgRating: number | null;
}

export interface CourseRepository extends AuthorNameLookup {
  adminSummary(): Promise<CourseAdminSummary>;
  /**
   * Mặc định trả BẢN LÀM VIỆC (đã phủ `pending_revision`) — bản an toàn để sửa rồi `save`.
   * `live: true` trả bản học viên đang thấy; chỉ để đọc, không được `save`.
   */
  findById(id: string, options?: { live?: boolean }): Promise<Course | null>;
  existsBySlug(slug: string): Promise<boolean>;
  list(filter: CourseListFilter): Promise<CourseListItem[]>;
  listTopics(): Promise<CatalogueTopicSummary[]>;
  /** Cây chương/bài ĐÃ DUYỆT (bảng `chapters`/`lessons`). */
  findCurriculum(courseId: string): Promise<StoredChapter[]>;
  /**
   * Dựng cây hiển thị cho một bản chờ duyệt: tên/trạng thái bài code tra từ `exercises`,
   * `contentRef` lấy từ bài đã có; bài có nội dung chờ duyệt (`pendingContentIds`) được coi là
   * đã có nội dung.
   */
  describeCurriculum(chapters: ChapterDraft[], pendingContentIds: string[]): Promise<StoredChapter[]>;
  /**
   * Ghi khoá học trong MỘT transaction.
   *
   * Khoá có chỉnh sửa chưa duyệt (`stagesRevision`): chỉ ghi trạng thái và `pending_revision`.
   * Còn lại: ghi cột chính, chủ đề, và nếu có `pendingCurriculum` thì cả cây chương/bài theo
   * kiểu **so khớp** (`lesson_progress` là ON DELETE CASCADE: chỉ bài thực sự bị bỏ mới bị
   * xoá), rồi gắn `contentRefs` (document Mongo đã ghi TRƯỚC — mồ côi thì vô hại).
   */
  save(
    course: Course,
    pricingReview?: { approve: boolean; actorId: string; reason: string; expectedUpdatedAt: Date },
    contentRefs?: Record<string, string>,
  ): Promise<void>;
  delete(id: string): Promise<void>;
  /** `viewerId` null = thấy hết (admin). */
  findReferencingRoadmaps(courseId: string, viewerId: string | null): Promise<{ id: string; title: string; slug: string }[]>;
  /** Mọi thứ đang trỏ tới khoá học mà xoá sẽ phá hoặc bị FK chặn. Gồm cả số 0. */
  findBlockers(courseId: string): Promise<UsageBlocker[]>;
  /** Bài code đang công khai của chính tác giả mà chỉ khoá này dùng (không khoá, nhóm, bộ đề nào khác). */
  exclusiveExercises(courseId: string): Promise<{ id: string; title: string }[]>;
  /** Số id chương/bài trong danh sách đang thuộc khoá KHÁC. */
  countForeignCurriculumIds(courseId: string, chapterIds: string[], lessonIds: string[]): Promise<number>;
}

export interface LessonContent {
  summary?: string;
  objectives?: string[];
  contentHtml?: string;
  exerciseBrief?: string[];
  /**
   * Video của bài học. Khớp `media` trong validator của collection `lesson_contents`.
   *
   * KHÔNG lưu `provider`: bản thân URL đã nói ra nó là YouTube, Vimeo hay một tệp trực
   * tiếp, và giữ thêm một trường nữa là dựng ra hai chỗ có thể mâu thuẫn — đổi URL mà
   * quên đổi provider thì trình phát chọn sai kiểu nhúng. Frontend nhận diện bằng
   * `resolveVideo` ở `@codementor/utils`, dùng chung cho cả studio lẫn màn học viên.
   */
  media?: {
    url: string;
    durationSeconds?: number;
    captionsUrl?: string;
  };
  /**
   * Ghi công khi bài dựa trên tác phẩm của người khác (bài giảng CS50, video MIT OCW…).
   * Giấy phép Creative Commons bắt buộc đủ: tên tác phẩm, tác giả, nguồn, giấy phép và đã
   * thay đổi gì. Khớp `attribution` trong validator `lesson_contents`. Không có = nội dung
   * tự viết.
   */
  attribution?: {
    title: string;
    author: string;
    sourceUrl: string;
    /** Nhãn hiển thị, ví dụ `CC BY-NC-SA 4.0`. */
    license: string;
    licenseUrl: string;
    changes?: string;
  };
}

export interface LessonContentRepository {
  findByLessonId(lessonId: string): Promise<LessonContent | null>;
  upsert(lessonId: string, content: LessonContent): Promise<string>;
  deleteByLessonIds(lessonIds: string[]): Promise<void>;
  /** Còn thân bài nào trỏ `media.url` tới đối tượng này không (giảng viên dán lại URL của bài khác). */
  referencesMedia(objectKey: string): Promise<boolean>;
}

export const COURSE_REPOSITORY = Symbol('COURSE_REPOSITORY');
export const LESSON_CONTENT_REPOSITORY = Symbol('LESSON_CONTENT_REPOSITORY');
