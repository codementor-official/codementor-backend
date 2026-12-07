import type { Roadmap } from '../domain/model/roadmap';
import type { RoadmapCourseItem } from '../domain/port/roadmap.repository';

export interface RoadmapView {
  id: string;
  slug: string;
  title: string;
  shortDescription: string | null;
  description: string | null;
  field: string;
  level: string;
  coverImageUrl: string | null;
  estimatedHours: number | null;
  progressionMode: string;
  prerequisiteNote: string | null;
  status: string;
  createdBy: string | null;
  rejectionReason: string | null;
  removalRequested: boolean;
  /** `pending_review` nhưng vẫn công khai: bản đang sống chờ duyệt lại. */
  liveDuringReview: boolean;
  /** Bản công khai có thay đổi đã lưu mà chưa gửi duyệt lại. */
  editedSinceReview: boolean;
  /** Có bản sửa chưa duyệt (học viên vẫn thấy bản đã duyệt). */
  hasPendingRevision: boolean;
  /** Lý do admin trả bản sửa gần nhất; `null` nếu chưa bị trả. */
  revisionFeedback: string | null;
  publishedAt: string | null;
  /** Id chủ đề; tên tra từ `GET /tags`. */
  tagIds: string[];
  updatedAt: string;
  courses?: RoadmapCourseItem[];
}

export function toRoadmapView(roadmap: Roadmap, courses?: RoadmapCourseItem[]): RoadmapView {
  return {
    id: roadmap.id,
    slug: roadmap.slug,
    title: roadmap.title,
    shortDescription: roadmap.shortDescription,
    description: roadmap.description,
    field: roadmap.field,
    level: roadmap.level,
    coverImageUrl: roadmap.coverImageUrl,
    estimatedHours: roadmap.estimatedHours,
    progressionMode: roadmap.progressionMode,
    prerequisiteNote: roadmap.prerequisiteNote,
    status: roadmap.status,
    createdBy: roadmap.createdBy,
    rejectionReason: roadmap.rejectionReason,
    removalRequested: roadmap.removalRequested,
    liveDuringReview: roadmap.liveDuringReview,
    editedSinceReview: roadmap.editedSinceReview,
    hasPendingRevision: roadmap.stagesRevision,
    revisionFeedback: roadmap.revisionFeedback,
    publishedAt: roadmap.publishedAt?.toISOString() ?? null,
    tagIds: roadmap.tagIds,
    updatedAt: roadmap.updatedAt.toISOString(),
    ...(courses !== undefined ? { courses } : {}),
  };
}
