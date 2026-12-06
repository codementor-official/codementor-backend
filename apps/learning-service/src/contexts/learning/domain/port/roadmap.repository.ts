import type { UsageBlocker } from '@codementor/kernel';
import type { ContentStatus, Roadmap } from '../model/roadmap';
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

export interface RoadmapCourseInput {
  courseId: string;
  isOptional: boolean;
}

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
  findById(id: string): Promise<Roadmap | null>;
  existsBySlug(slug: string): Promise<boolean>;
  list(filter: RoadmapListFilter): Promise<RoadmapListItem[]>;
  listTopics(): Promise<CatalogueTopicSummary[]>;
  listCourses(roadmapId: string): Promise<RoadmapCourseItem[]>;
  /** Id khóa học của nhiều lộ trình trong một truy vấn — để tính giá cho cả trang danh mục. */
  courseIdsByRoadmap(roadmapIds: string[]): Promise<Map<string, string[]>>;
  /**
   * Ghi lại toàn bộ danh sách trong MỘT transaction.
   *
   * `UNIQUE(roadmap_id, position)` là DEFERRABLE nên hoán vị hai vị trí trong cùng
   * transaction chạy được; ghi từng dòng một thì đụng ràng buộc ngay ở lệnh đầu.
   */
  replaceCourses(roadmapId: string, courses: RoadmapCourseInput[]): Promise<void>;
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
