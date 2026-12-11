import type { UsageBlocker } from '@codementor/kernel';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, containsPattern, mapDatabaseError } from '@codementor/platform';
import { Roadmap } from '../domain/model/roadmap';
import type {
  ContentStatus,
  CurrentLevel,
  ProgressionMode,
  RoadmapField,
} from '../domain/model/roadmap';
import type {
  RoadmapAdminSummary,
  RoadmapCourseInput,
  RoadmapCourseItem,
  RoadmapListFilter,
  RoadmapListItem,
  RoadmapRepository,
} from '../domain/port/roadmap.repository';
import type { CatalogueTopicSummary } from '../domain/port/catalogue-topic';

interface RoadmapListRow extends Omit<RoadmapListItem, 'topics'> {
  topics: RoadmapListItem['topics'] | null;
}

interface RoadmapRow {
  id: string;
  slug: string;
  title: string;
  short_description: string | null;
  description: string | null;
  field: string;
  level: string;
  cover_image_url: string | null;
  estimated_hours: number | null;
  progression_mode: string;
  prerequisite_note: string | null;
  status: string;
  created_by: string | null;
  rejection_reason: string | null;
  live_during_review: boolean;
  edited_since_review: boolean;
  published_at: Date | null;
  tag_ids?: string[] | null;
  pending_revision?: PendingRevision | null;
  revision_feedback?: string | null;
  certificate_template_id: string | null;
  updated_at: Date;
}

/** Bản làm việc của tác giả trên một lộ trình đang công khai — cột `pending_revision`. */
interface PendingRevision {
  title: string;
  shortDescription: string | null;
  description: string | null;
  field: string;
  level: string;
  coverImageUrl: string | null;
  estimatedHours: number | null;
  progressionMode: string;
  prerequisiteNote: string | null;
  tagIds: string[];
  courses: RoadmapCourseInput[] | null;
  /** Thiếu ở bản sửa tạo trước khi trường này được giữ riêng — khi đó giữ cột. */
  certificateTemplateId?: string | null;
}

/**
 * Lộ trình đang công khai mà gửi duyệt lại được lưu là `published` + `review_requested_at`: mọi
 * truy vấn phía học viên (lọc `status = 'published'`, rải ở nhiều service) vẫn thấy nó. Studio
 * và hàng chờ duyệt đọc nó là `pending_review` qua biểu thức này.
 */
const WORKFLOW_STATUS = Prisma.sql`(CASE WHEN r.review_requested_at IS NULL THEN r.status::text ELSE 'pending_review' END)`;

@Injectable()
export class PrismaRoadmapRepository implements RoadmapRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findById(id: string, options: { live?: boolean } = {}): Promise<Roadmap | null> {
    const rows = await this.prisma.$queryRaw<RoadmapRow[]>`
      SELECT r.id, r.slug::text AS slug, r.title, r.short_description, r.description,
             r.field::text AS field, r.level::text AS level, r.cover_image_url, r.estimated_hours,
             r.progression_mode::text AS progression_mode, r.prerequisite_note,
             ${WORKFLOW_STATUS} AS status, (r.review_requested_at IS NOT NULL) AS live_during_review, r.edited_since_review,
             r.created_by, r.rejection_reason, r.published_at,
             r.updated_at, r.pending_revision, r.revision_feedback, r.certificate_template_id,
             COALESCE(
               (SELECT array_agg(rt.tag_id::text ORDER BY rt.tag_id)
                FROM roadmap_tags rt WHERE rt.roadmap_id = r.id),
               '{}') AS tag_ids
      FROM roadmaps r WHERE r.id = ${id}::uuid LIMIT 1`;
    if (!rows[0]) return null;
    if (options.live) rows[0].pending_revision = null;
    return this.toDomain(rows[0]);
  }

  async existsBySlug(slug: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ one: number }[]>`
      SELECT 1 AS one FROM roadmaps WHERE slug = ${slug}::citext LIMIT 1`;
    return rows.length > 0;
  }

  async list(filter: RoadmapListFilter): Promise<RoadmapListItem[]> {
    const where: Prisma.Sql[] = [];
    if (filter.createdBy !== null) where.push(Prisma.sql`r.created_by = ${filter.createdBy}::uuid`);
    if (filter.publishedOnly) where.push(Prisma.sql`r.status = 'published'`);
    if (filter.pendingOnly) where.push(Prisma.sql`${WORKFLOW_STATUS} = 'pending_review'`);
    if (filter.excludeDraft && !filter.status) where.push(Prisma.sql`r.status <> 'draft'`);
    if (filter.field) where.push(Prisma.sql`r.field = ${filter.field}::roadmap_field`);
    if (filter.level) where.push(Prisma.sql`r.level = ${filter.level}::current_level`);
    if (filter.topicIds?.length) {
      where.push(Prisma.sql`EXISTS (
        SELECT 1 FROM roadmap_tags selected_topic
        WHERE selected_topic.roadmap_id = r.id
          AND selected_topic.tag_id = ANY (${filter.topicIds}::uuid[])
      )`);
    }
    // Bản sửa của nội dung đang công khai bị trả về vẫn để `status` = published (bản đã duyệt còn
    // công khai); khay "Đã từ chối" của admin phải thấy nó, nếu không quyết định đó biến mất.
    if (filter.status === 'changes_requested') {
      where.push(Prisma.sql`(${WORKFLOW_STATUS} = 'changes_requested' OR (r.review_requested_at IS NULL AND r.revision_feedback IS NOT NULL))`);
    } else if (filter.status) where.push(Prisma.sql`${WORKFLOW_STATUS} = ${filter.status}`);
    if (filter.authorId) where.push(Prisma.sql`r.created_by = ${filter.authorId}::uuid`);
    if (filter.updatedFrom)
      where.push(Prisma.sql`r.updated_at >= ${filter.updatedFrom}::timestamptz`);
    if (filter.updatedTo) where.push(Prisma.sql`r.updated_at <= ${filter.updatedTo}::timestamptz`);
    if (filter.q) {
      where.push(
        Prisma.sql`(
          r.title ILIKE ${containsPattern(filter.q)}
          OR r.slug::text ILIKE ${containsPattern(filter.q)}
          OR r.short_description ILIKE ${containsPattern(filter.q)}
          OR EXISTS (
            SELECT 1 FROM roadmap_tags search_topic
            JOIN tags search_tag ON search_tag.id = search_topic.tag_id
            WHERE search_topic.roadmap_id = r.id
              AND search_tag.name ILIKE ${containsPattern(filter.q)}
          )
        )`,
      );
    }
    // Hàng chờ xếp cũ trước: ai gửi sớm được xem trước.
    const oldestFirst = filter.pendingOnly === true;
    if (filter.cursor) {
      where.push(
        oldestFirst
          ? Prisma.sql`(r.updated_at, r.id) > (${filter.cursor.updatedAt}::timestamptz, ${filter.cursor.id}::uuid)`
          : Prisma.sql`(r.updated_at, r.id) < (${filter.cursor.updatedAt}::timestamptz, ${filter.cursor.id}::uuid)`,
      );
    }
    const clause =
      where.length > 0 ? Prisma.sql`WHERE ${Prisma.join(where, ' AND ')}` : Prisma.empty;
    const order = oldestFirst
      ? Prisma.sql`ORDER BY r.updated_at ASC, r.id ASC`
      : Prisma.sql`ORDER BY r.updated_at DESC, r.id DESC`;

    const rows = await this.prisma.$queryRaw<RoadmapListRow[]>`
      SELECT r.id, r.slug::text AS slug,
             -- Studio/hàng chờ thấy tên và ảnh của bản đang sửa; danh mục công khai thì không.
             ${filter.publishedOnly ? Prisma.sql`r.title` : Prisma.sql`COALESCE(r.pending_revision->>'title', r.title)`} AS title,
             r.short_description AS "shortDescription",
             ${filter.publishedOnly ? Prisma.sql`r.cover_image_url` : Prisma.sql`CASE WHEN r.pending_revision IS NULL THEN r.cover_image_url ELSE r.pending_revision->>'coverImageUrl' END`} AS "coverImageUrl",
             r.field::text AS field, r.level::text AS level,
             ${filter.publishedOnly ? Prisma.sql`r.status::text` : WORKFLOW_STATUS} AS status,
             -- Danh mục công khai không lộ quy trình duyệt.
             ${filter.publishedOnly ? Prisma.sql`false` : Prisma.sql`(r.review_requested_at IS NOT NULL)`} AS "liveDuringReview",
             ${filter.publishedOnly ? Prisma.sql`false` : Prisma.sql`r.edited_since_review`} AS "editedSinceReview",
             r.estimated_hours AS "estimatedHours",
             -- Danh mục công khai chỉ đếm khóa người mới còn học được.
             (SELECT count(*)::int FROM roadmap_courses rc
                ${filter.publishedOnly ? Prisma.sql`JOIN courses c ON c.id = rc.course_id AND c.status = 'published'` : Prisma.empty}
               WHERE rc.roadmap_id = r.id) AS "courseCount",
             COALESCE((
               SELECT jsonb_agg(
                 jsonb_build_object('id', t.id, 'slug', t.slug::text, 'name', t.name, 'category', t.category)
                 ORDER BY t.name
               )
               FROM roadmap_tags rt JOIN tags t ON t.id = rt.tag_id
               WHERE rt.roadmap_id = r.id
             ), '[]'::jsonb) AS topics,
             r.created_by AS "createdBy", u.display_name AS "authorName",
             (r.status = 'published' AND r.review_requested_at IS NULL AND r.rejection_reason IS NOT NULL) AS "removalRequested",
             (r.review_requested_at IS NULL AND r.revision_feedback IS NOT NULL) AS "revisionReturned", r.updated_at AS "updatedAt"
      FROM roadmaps r
      LEFT JOIN users u ON u.id = r.created_by
      ${clause}
      ${order}
      LIMIT ${filter.limit + 1}`;
    return rows.map((row) => ({ ...row, topics: row.topics ?? [] }));
  }

  async adminSummary(): Promise<RoadmapAdminSummary> {
    const [statuses, [totals]] = await Promise.all([
      this.prisma.$queryRaw<{ status: string; count: number; removal: number }[]>`
        SELECT ${WORKFLOW_STATUS} AS status, count(*)::int AS count,
               count(*) FILTER (WHERE r.rejection_reason IS NOT NULL AND r.review_requested_at IS NULL)::int AS removal
        FROM roadmaps r GROUP BY 1`,
      this.prisma.$queryRaw<{ enrollments: number }[]>`
        SELECT count(*)::int AS enrollments FROM roadmap_enrollments WHERE status <> 'dropped'`,
    ]);
    return {
      byStatus: Object.fromEntries(statuses.map((row) => [row.status, row.count])),
      // Cùng định nghĩa với cột `removalRequested` của danh sách admin bên trên.
      removalRequested: statuses.find((row) => row.status === 'published')?.removal ?? 0,
      enrollments: totals.enrollments,
    };
  }

  async listTopics(): Promise<CatalogueTopicSummary[]> {
    return this.prisma.$queryRaw<CatalogueTopicSummary[]>`
      SELECT t.id, t.slug::text AS slug, t.name, t.category,
             COUNT(DISTINCT r.id)::int AS count
      FROM tags t
      JOIN roadmap_tags rt ON rt.tag_id = t.id
      JOIN roadmaps r ON r.id = rt.roadmap_id
      WHERE r.status = 'published'
      GROUP BY t.id, t.slug, t.name, t.category
      ORDER BY COUNT(DISTINCT r.id) DESC, t.name ASC`;
  }

  async courseIdsByRoadmap(
    roadmapIds: string[],
    options: { publishedOnly?: boolean } = {},
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>(roadmapIds.map((id) => [id, []]));
    if (!roadmapIds.length) return result;
    const rows = await this.prisma.$queryRaw<{ roadmapId: string; courseId: string }[]>`
      SELECT rc.roadmap_id AS "roadmapId", rc.course_id AS "courseId"
      FROM roadmap_courses rc
      ${options.publishedOnly ? Prisma.sql`JOIN courses c ON c.id = rc.course_id AND c.status = 'published'` : Prisma.empty}
      WHERE rc.roadmap_id IN (${Prisma.join(roadmapIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY rc.roadmap_id, rc.position`;
    for (const row of rows) result.get(row.roadmapId)?.push(row.courseId);
    return result;
  }

  async listCourses(roadmapId: string): Promise<RoadmapCourseItem[]> {
    return this.prisma.$queryRaw<RoadmapCourseItem[]>`
      SELECT rc.course_id AS "courseId", rc.position, rc.is_optional AS "isOptional",
             c.title, c.slug::text AS slug, c.status::text AS status,
             c.duration_hours AS "durationHours"
      FROM roadmap_courses rc
      JOIN courses c ON c.id = rc.course_id
      WHERE rc.roadmap_id = ${roadmapId}::uuid
      ORDER BY rc.position`;
  }

  async listVisibleCourses(roadmapId: string, userId: string | null): Promise<RoadmapCourseItem[]> {
    // `c.status = 'published'` cũng gồm khóa đang công khai chờ duyệt bản sửa (lưu là published +
    // review_requested_at). Cùng điều kiện "còn quyền học" với fn_refresh_roadmap_progress (0062).
    return this.prisma.$queryRaw<RoadmapCourseItem[]>`
      SELECT rc.course_id AS "courseId",
             (row_number() OVER (ORDER BY rc.position))::int AS position,
             rc.is_optional AS "isOptional", c.title, c.slug::text AS slug,
             (CASE WHEN c.status = 'published' THEN 'published' ELSE 'archived' END) AS status,
             c.duration_hours AS "durationHours"
      FROM roadmap_courses rc
      JOIN courses c ON c.id = rc.course_id
      WHERE rc.roadmap_id = ${roadmapId}::uuid
        AND (c.status = 'published' OR EXISTS (
              SELECT 1 FROM course_enrollments ce
               WHERE ce.course_id = c.id AND ce.user_id = ${userId}::uuid AND ce.status <> 'dropped')
            OR EXISTS (
              SELECT 1 FROM course_access_grants g
               WHERE g.course_id = c.id AND g.user_id = ${userId}::uuid AND g.revoked_at IS NULL))
      ORDER BY rc.position`;
  }

  async activeLearnerExternalIds(roadmapId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ externalId: string }[]>`
      SELECT DISTINCT u.external_id AS "externalId"
      FROM roadmap_enrollments re
      JOIN users u ON u.id = re.user_id
      WHERE re.roadmap_id = ${roadmapId}::uuid AND re.status <> 'dropped' AND u.external_id IS NOT NULL`;
    return rows.map((row) => row.externalId);
  }

  async describeCourses(courses: RoadmapCourseInput[]): Promise<RoadmapCourseItem[]> {
    if (courses.length === 0) return [];
    const rows = await this.prisma.$queryRaw<Omit<RoadmapCourseItem, 'position' | 'isOptional'>[]>`
      SELECT c.id AS "courseId", c.title, c.slug::text AS slug, c.status::text AS status,
             c.duration_hours AS "durationHours"
      FROM courses c WHERE c.id = ANY(${courses.map((c) => c.courseId)}::uuid[])`;
    const byId = new Map(rows.map((row) => [row.courseId, row]));
    // Khóa đã bị xoá thì bỏ qua — cùng kết quả với JOIN của `listCourses`.
    return courses.flatMap((course, index) => {
      const row = byId.get(course.courseId);
      return row ? [{ ...row, position: index + 1, isOptional: course.isOptional }] : [];
    });
  }

  async save(roadmap: Roadmap): Promise<void> {
    const statusSql = Prisma.sql`${roadmap.liveDuringReview ? 'published' : roadmap.status}::content_status`;
    const reviewRequestedSql = Prisma.sql`CASE WHEN ${roadmap.liveDuringReview}::boolean THEN COALESCE(roadmaps.review_requested_at, now()) END`;
    try {
      if (roadmap.stagesRevision) {
        // Bản công khai có chỉnh sửa chưa duyệt: cột nội dung, chủ đề và `roadmap_courses` là
        // thứ học viên đang thấy nên đứng yên; bản làm việc nằm trong `pending_revision`.
        const revision: PendingRevision = {
          title: roadmap.title,
          shortDescription: roadmap.shortDescription,
          description: roadmap.description,
          field: roadmap.field,
          level: roadmap.level,
          coverImageUrl: roadmap.coverImageUrl,
          estimatedHours: roadmap.estimatedHours,
          progressionMode: roadmap.progressionMode,
          prerequisiteNote: roadmap.prerequisiteNote,
          tagIds: roadmap.tagIds,
          courses: roadmap.pendingCourses,
          certificateTemplateId: roadmap.certificateTemplateId,
        };
        await this.prisma.$executeRaw`
          UPDATE roadmaps SET
            status              = ${statusSql},
            rejection_reason    = ${roadmap.rejectionReason},
            published_at        = ${roadmap.publishedAt},
            review_requested_at = ${reviewRequestedSql},
            edited_since_review = ${roadmap.editedSinceReview},
            pending_revision    = ${JSON.stringify(revision)}::jsonb,
            revision_feedback   = ${roadmap.revisionFeedback},
            updated_at          = now()
          WHERE id = ${roadmap.id}::uuid`;
        return;
      }

      const courses = roadmap.pendingCourses;
      // Một giao dịch: lộ trình, chủ đề và danh sách khóa cùng sống hoặc cùng chết.
      await this.prisma.$transaction([
        this.prisma.$executeRaw`
        INSERT INTO roadmaps (id, slug, title, short_description, description, field, level,
                              cover_image_url, estimated_hours, progression_mode, prerequisite_note,
                              status, created_by, rejection_reason, published_at, review_requested_at, edited_since_review,
                              certificate_template_id)
        VALUES (${roadmap.id}::uuid, ${roadmap.slug}::citext, ${roadmap.title},
                ${roadmap.shortDescription}, ${roadmap.description}, ${roadmap.field}::roadmap_field,
                ${roadmap.level}::current_level, ${roadmap.coverImageUrl}, ${roadmap.estimatedHours},
                ${roadmap.progressionMode}::progression_mode, ${roadmap.prerequisiteNote},
                ${roadmap.liveDuringReview ? 'published' : roadmap.status}::content_status, ${roadmap.createdBy}::uuid,
                ${roadmap.rejectionReason}, ${roadmap.publishedAt},
                ${roadmap.liveDuringReview ? new Date() : null}::timestamptz, ${roadmap.editedSinceReview},
                ${roadmap.certificateTemplateId}::uuid)
        ON CONFLICT (id) DO UPDATE SET
          slug              = EXCLUDED.slug,
          title             = EXCLUDED.title,
          short_description = EXCLUDED.short_description,
          description       = EXCLUDED.description,
          field             = EXCLUDED.field,
          level             = EXCLUDED.level,
          cover_image_url   = EXCLUDED.cover_image_url,
          estimated_hours   = EXCLUDED.estimated_hours,
          progression_mode  = EXCLUDED.progression_mode,
          prerequisite_note = EXCLUDED.prerequisite_note,
          status            = EXCLUDED.status,
          rejection_reason  = EXCLUDED.rejection_reason,
          published_at      = EXCLUDED.published_at,
          review_requested_at = CASE WHEN EXCLUDED.review_requested_at IS NULL THEN NULL
                                     ELSE COALESCE(roadmaps.review_requested_at, EXCLUDED.review_requested_at) END,
          edited_since_review = EXCLUDED.edited_since_review,
          certificate_template_id = EXCLUDED.certificate_template_id,
          pending_revision  = NULL,
          revision_feedback = NULL,
          updated_at        = now()`,
        this.prisma.$executeRaw`
          DELETE FROM roadmap_tags
          WHERE roadmap_id = ${roadmap.id}::uuid
            AND tag_id <> ALL (${roadmap.tagIds}::uuid[])`,
        this.prisma.$executeRaw`
          INSERT INTO roadmap_tags (roadmap_id, tag_id)
          SELECT ${roadmap.id}::uuid, tag_id
          FROM unnest(${roadmap.tagIds}::uuid[]) AS tag_id
          ON CONFLICT DO NOTHING`,
        // Xoá hết rồi chèn lại: `roadmap_courses` không có dữ liệu riêng nào ngoài `position`
        // và `is_optional`; tiến độ học nằm ở `roadmap_enrollments`.
        ...(courses === null
          ? []
          : [
              this.prisma.$executeRaw`DELETE FROM roadmap_courses WHERE roadmap_id = ${roadmap.id}::uuid`,
              ...courses.map(
                (course, index) => this.prisma.$executeRaw`
                  INSERT INTO roadmap_courses (roadmap_id, course_id, position, is_optional)
                  VALUES (${roadmap.id}::uuid, ${course.courseId}::uuid, ${index + 1}, ${course.isOptional})`,
              ),
            ]),
      ]);
    } catch (error) {
      throw mapDatabaseError(error) ?? error;
    }
  }

  async delete(id: string): Promise<void> {
    try {
      await this.prisma.$executeRaw`DELETE FROM roadmaps WHERE id = ${id}::uuid`;
    } catch (error) {
      // `onDelete` là bắt buộc: 23503 ở chiều xoá nghĩa là "còn thứ khác đang dùng"
      // (409), không phải "trỏ tới thứ không tồn tại" (400).
      throw mapDatabaseError(error, { onDelete: true, resource: 'Lộ trình' }) ?? error;
    }
  }

  async countForeignUnpublishedCourses(courseIds: string[], authorId: string | null): Promise<number> {
    if (courseIds.length === 0) return 0;
    const [row] = await this.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM courses
      WHERE id = ANY(${courseIds}::uuid[]) AND status <> 'published'
        AND created_by IS DISTINCT FROM ${authorId}::uuid`;
    return row.n;
  }

  async isEnrolled(userId: string, roadmapId: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ ok: number }[]>`
      SELECT 1 AS ok FROM roadmap_enrollments
      WHERE user_id = ${userId}::uuid AND roadmap_id = ${roadmapId}::uuid AND status <> 'dropped' LIMIT 1`;
    return rows.length > 0;
  }

  async findUnpublishedCourses(courseIds: string[]): Promise<string[]> {
    if (courseIds.length === 0) return [];
    const rows = await this.prisma.$queryRaw<{ title: string }[]>`
      SELECT title FROM courses WHERE id = ANY(${courseIds}::uuid[]) AND status <> 'published'`;
    return rows.map((r) => r.title);
  }

  async findBlockers(roadmapId: string): Promise<UsageBlocker[]> {
    const [row] = await this.prisma.$queryRaw<{ learners: number }[]>`
      SELECT count(*)::int AS learners FROM roadmap_enrollments WHERE roadmap_id = ${roadmapId}::uuid
    `;
    return [{ kind: 'learner', label: 'học viên đã ghi danh lộ trình', count: row.learners }];
  }

  private toDomain(row: RoadmapRow): Roadmap {
    const revision = row.pending_revision ?? null;
    const working = revision
      ? {
          title: revision.title,
          short_description: revision.shortDescription,
          description: revision.description,
          field: revision.field,
          level: revision.level,
          cover_image_url: revision.coverImageUrl,
          estimated_hours: revision.estimatedHours,
          progression_mode: revision.progressionMode,
          prerequisite_note: revision.prerequisiteNote,
          tag_ids: revision.tagIds,
          certificate_template_id:
            revision.certificateTemplateId === undefined ? row.certificate_template_id : revision.certificateTemplateId,
        }
      : {};
    row = { ...row, ...working };
    return Roadmap.rehydrate(row.id, {
      slug: row.slug,
      title: row.title,
      shortDescription: row.short_description,
      description: row.description,
      field: row.field as RoadmapField,
      level: row.level as CurrentLevel,
      coverImageUrl: row.cover_image_url,
      estimatedHours: row.estimated_hours,
      progressionMode: row.progression_mode as ProgressionMode,
      tagIds: row.tag_ids ?? [],
      prerequisiteNote: row.prerequisite_note,
      status: row.status as ContentStatus,
      createdBy: row.created_by,
      rejectionReason: row.rejection_reason,
      liveDuringReview: row.live_during_review,
      editedSinceReview: row.edited_since_review,
      revisionPending: revision !== null,
      revisionFeedback: revision !== null ? (row.revision_feedback ?? null) : null,
      certificateTemplateId: row.certificate_template_id,
      pendingCourses: revision?.courses ?? null,
      publishedAt: row.published_at,
      updatedAt: row.updated_at,
    });
  }
}
