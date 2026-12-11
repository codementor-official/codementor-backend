import type { UsageBlocker } from '@codementor/kernel';
import type { ContentStatus, Roadmap, RoadmapCourseRef } from '../model/roadmap';
import type { CatalogueTopic, CatalogueTopicSummary } from './catalogue-topic';

export interface RoadmapListFilter {
  createdBy: string | null;
  publishedOnly: boolean;
  /** Hàng chờ duyệt: mọi tác giả, chỉ `pending_review`, sắp cũ trước. */
  pendingOnly?: boolean;
  /** Trang quản trị: mọi tác giả, mọi trạng thái TRỪ `draft`, trừ khi có `status` ép cụ thể. */
  excludeDraft?: boolean;
  field?: string;
  level?: string;
  topicIds?: string[];
  status?: string;
  authorId?: string;
  updatedFrom?: Date;
  updatedTo?: Date;
  q?: string;
  limit: number;
  cursor?: { updatedAt: Date; id: string };
}

/**
 * Chi phí học hết một lộ trình, tính từ giá từng khóa. `totalVnd` là giá học viên trả hôm nay
 * (đã áp khuyến mãi đang chạy); `listTotalVnd` là tổng giá niêm yết. Không cá nhân hóa — khóa
 * đã mua vẫn được tính, vì đây là giá của lộ trình chứ không phải số tiền người xem còn thiếu.
 */
export interface RoadmapPricing {
  totalVnd: number;
  listTotalVnd: number;
  paidCourses: number;
  freeCourses: number;
}

export interface RoadmapListItem {
  id: string;
  slug: string;
  title: string;
  shortDescription: string | null;
  coverImageUrl: string | null;
  field: string;
  level: string;
  status: string;
  estimatedHours: number | null;
  courseCount: number;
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

/** Một khóa học trong lộ trình, kèm đủ thứ để dựng lại danh sách và tính tổng giờ. */
export interface RoadmapCourseItem {
  courseId: string;
  position: number;
  isOptional: boolean;
  title: string;
  slug: string;
  status: ContentStatus;
  durationHours: number | null;
}

export type RoadmapCourseInput = RoadmapCourseRef;

/** Dải KPI trang quản lý lộ trình — cùng hình dạng với `CourseAdminSummary`, trừ đánh giá. */
export interface RoadmapAdminSummary {
  /** Mọi trạng thái, kể cả `draft`. */
  byStatus: Record<string, number>;
  removalRequested: number;
  /** Ghi danh chưa bỏ học (`status <> 'dropped'`). */
  enrollments: number;
}

export interface RoadmapRepository {
  adminSummary(): Promise<RoadmapAdminSummary>;
  /**
   * Mặc định trả BẢN LÀM VIỆC (đã phủ `pending_revision`) — bản an toàn để sửa rồi `save`.
   * `live: true` trả bản học viên đang thấy; chỉ để đọc, không được `save`.
   */
  findById(id: string, options?: { live?: boolean }): Promise<Roadmap | null>;
  existsBySlug(slug: string): Promise<boolean>;
  list(filter: RoadmapListFilter): Promise<RoadmapListItem[]>;
  listTopics(): Promise<CatalogueTopicSummary[]>;
  listCourses(roadmapId: string): Promise<RoadmapCourseItem[]>;
  /**
   * Danh sách khóa mà MỘT người học thấy trong lộ trình: khóa đang công khai, cộng những khóa đã
   * rời `published` mà người đó vẫn còn quyền học (ghi danh chưa bỏ hoặc quyền truy cập chưa
   * thu hồi). `position` đánh lại 1..n theo thứ tự còn lại; khóa không công khai mang `archived`.
   * `userId: null` (khách) chỉ thấy khóa đang công khai.
   */
  listVisibleCourses(roadmapId: string, userId: string | null): Promise<RoadmapCourseItem[]>;
  /**
   * Id khóa học của nhiều lộ trình trong một truy vấn — để tính giá cho cả trang danh mục.
   * `publishedOnly`: bỏ khóa không còn công khai, vì người mua không mua được khóa đó.
   */
  courseIdsByRoadmap(roadmapIds: string[], options?: { publishedOnly?: boolean }): Promise<Map<string, string[]>>;
  /** Keycloak `sub` của người đang học lộ trình (ghi danh chưa bỏ) — để báo bản cập nhật. */
  activeLearnerExternalIds(roadmapId: string): Promise<string[]>;
  /** Thông tin hiển thị cho một danh sách khóa học chưa ghi (bản chờ duyệt), giữ thứ tự. */
  describeCourses(courses: RoadmapCourseInput[]): Promise<RoadmapCourseItem[]>;
  /**
   * Ghi lộ trình. Lộ trình công khai có chỉnh sửa chưa duyệt (`stagesRevision`) chỉ ghi trạng
   * thái và `pending_revision`; còn lại ghi cột chính, chủ đề và `pendingCourses` (nếu có)
   * vào `roadmap_courses` trong MỘT transaction — `UNIQUE(roadmap_id, position)` là
   * DEFERRABLE nên hoán vị vị trí chạy được.
   */
  save(roadmap: Roadmap): Promise<void>;
  delete(id: string): Promise<void>;
  /** Học viên đã ghi danh: xoá lộ trình sẽ xoá theo (CASCADE) ghi danh và tiến độ của họ. */
  findBlockers(roadmapId: string): Promise<UsageBlocker[]>;
  /** Tiêu đề các khoá trong danh sách mà chưa `published`. */
  findUnpublishedCourses(courseIds: string[]): Promise<string[]>;
  /** Đang ghi danh (chưa bỏ học). */
  isEnrolled(userId: string, roadmapId: string): Promise<boolean>;
  /** Số khoá trong danh sách vừa chưa công khai vừa không thuộc tác giả này. */
  countForeignUnpublishedCourses(courseIds: string[], authorId: string | null): Promise<number>;
}

export const ROADMAP_REPOSITORY = Symbol('ROADMAP_REPOSITORY');
