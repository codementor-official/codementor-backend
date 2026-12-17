import type { UsageBlocker } from '@codementor/kernel';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, containsPattern, mapDatabaseError } from '@codementor/platform';
import { Exercise } from '../domain/model/exercise';
import type {
  ExerciseDifficulty,
  ExerciseKind,
  ExerciseStatus,
  ExerciseVisibility,
} from '../domain/model/exercise';
import { Slug } from '../domain/model/slug';
import type { ExerciseContent } from '../domain/model/exercise-content';
import type {
  ExerciseAdminSummary,
  ExerciseListFilter,
  ExerciseListItem,
  ExerciseRepository,
  ExerciseProgressSummary,
  ExerciseViewerProgress,
  ExerciseTopicSummary,
} from '../domain/port/exercise.repository';

/**
 * Bài đang công khai mà gửi duyệt lại được lưu là `published` + `review_requested_at`: mọi
 * truy vấn phía học viên (lọc `status = 'published'`, rải ở nhiều service) vẫn thấy nó. Studio
 * và hàng chờ duyệt đọc nó là `pending_review` qua biểu thức này.
 */
const WORKFLOW_STATUS = Prisma.sql`(CASE WHEN e.review_requested_at IS NULL THEN e.status::text ELSE 'pending_review' END)`;

interface ExerciseListRow extends Omit<ExerciseListItem, 'topics'> {
  topics: Array<{ id: string; slug: string; name: string; category: string }> | null;
}

interface ExerciseRow {
  id: string;
  slug: string;
  title: string;
  summary: string | null;
  kind: string;
  difficulty: string;
  status: string;
  visibility: string;
  xp_reward: number;
  estimated_minutes: number | null;
  time_limit_ms: number;
  memory_limit_kb: number;
  author_id: string | null;
  content_ref: string | null;
  tag_ids: string[] | null;
  forked_from_id: string | null;
  rejection_reason: string | null;
  live_during_review: boolean;
  published_at: Date | null;
  updated_at: Date;
  pending_revision?: PendingRevision | null;
  revision_feedback?: string | null;
}

/** Bản làm việc của tác giả trên một bài đang công khai — cột `pending_revision`. */
interface PendingRevision {
  title: string;
  summary: string | null;
  difficulty: string;
  xpReward: number;
  estimatedMinutes: number | null;
  timeLimitMs: number;
  memoryLimitKb: number;
  tagIds: string[];
  /** Thân bài đầy đủ chưa ghi vào Mongo; `null` = không đổi. */
  content: ExerciseContent | null;
}

/** Chỉ context Exercise được đọc/ghi bảng `exercises`. */
@Injectable()
export class PrismaExerciseRepository implements ExerciseRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findById(id: string, options: { live?: boolean } = {}): Promise<Exercise | null> {
    const rows = await this.prisma.$queryRaw<ExerciseRow[]>`
      SELECT e.id, e.slug, e.title, e.summary, e.kind::text, e.difficulty::text,
             ${WORKFLOW_STATUS} AS status, (e.review_requested_at IS NOT NULL) AS live_during_review,
             e.visibility::text, e.xp_reward, e.estimated_minutes, e.time_limit_ms,
             e.memory_limit_kb, e.author_id, e.content_ref, e.forked_from_id, e.rejection_reason,
             e.published_at, e.updated_at, e.pending_revision, e.revision_feedback,
             COALESCE(
               (SELECT array_agg(et.tag_id::text ORDER BY et.tag_id)
                FROM exercise_tags et WHERE et.exercise_id = e.id),
               '{}') AS tag_ids
      FROM exercises e WHERE e.id = ${id}::uuid LIMIT 1`;
    if (!rows[0]) return null;
    if (options.live) rows[0].pending_revision = null;
    return this.toDomain(rows[0]);
  }

  async existsBySlug(slug: Slug): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ one: number }[]>`
      SELECT 1 AS one FROM exercises WHERE slug = ${slug.value}::citext LIMIT 1`;
    return rows.length > 0;
  }

  /**
   * Sắp theo `(updated_at, id)` giảm dần và phân trang bằng cursor trên đúng cặp đó.
   * Lấy dư một hàng để biết còn trang sau mà không phải chạy thêm COUNT.
   */
  async list(filter: ExerciseListFilter): Promise<ExerciseListItem[]> {
    const where: Prisma.Sql[] = [];

    if (filter.authorId !== null) {
      where.push(Prisma.sql`e.author_id = ${filter.authorId}::uuid`);
    }
    if (filter.publishedOnly) {
      where.push(Prisma.sql`e.visibility = 'public' AND e.status = 'published'`);
    }
    if (filter.pendingOnly) where.push(Prisma.sql`${WORKFLOW_STATUS} = 'pending_review'`);
    if (filter.excludeDraft && !filter.status) where.push(Prisma.sql`e.status <> 'draft'`);
    if (filter.kind) where.push(Prisma.sql`e.kind = ${filter.kind}::exercise_kind`);
    // Studio/hàng chờ hiện độ khó của bản đang sửa (xem cột bên dưới), nên lọc cũng theo bản đó;
    // kho bài công khai thì theo bản học viên đang làm.
    const difficulty = filter.publishedOnly
      ? Prisma.sql`e.difficulty::text`
      : Prisma.sql`COALESCE(e.pending_revision->>'difficulty', e.difficulty::text)`;
    if (filter.difficulty) {
      where.push(Prisma.sql`${difficulty} = ${filter.difficulty}`);
    }
    if (filter.topicIds?.length) {
      where.push(Prisma.sql`EXISTS (
        SELECT 1 FROM exercise_tags selected_topic
        WHERE selected_topic.exercise_id = e.id
          AND selected_topic.tag_id = ANY (${filter.topicIds}::uuid[])
      )`);
    }
    if (filter.progress === 'solved') {
      where.push(Prisma.sql`ep.status = 'solved'`);
    } else if (filter.progress === 'attempted') {
      where.push(Prisma.sql`ep.status = 'attempted'`);
    } else if (filter.progress === 'unsolved') {
      where.push(Prisma.sql`COALESCE(ep.status::text, 'todo') <> 'solved'`);
    }
    // Bản sửa của nội dung đang công khai bị trả về vẫn để `status` = published (bản đã duyệt còn
    // công khai); khay "Đã từ chối" của admin phải thấy nó, nếu không quyết định đó biến mất.
    if (filter.status === 'rejected') {
      where.push(Prisma.sql`(${WORKFLOW_STATUS} = 'rejected' OR (e.review_requested_at IS NULL AND e.revision_feedback IS NOT NULL))`);
    } else if (filter.status) where.push(Prisma.sql`${WORKFLOW_STATUS} = ${filter.status}`);
    if (filter.updatedFrom)
      where.push(Prisma.sql`e.updated_at >= ${filter.updatedFrom}::timestamptz`);
    if (filter.updatedTo) where.push(Prisma.sql`e.updated_at <= ${filter.updatedTo}::timestamptz`);
    if (filter.q) {
      // citext ở slug nhưng title là text, nên vẫn cần ILIKE.
      const search = containsPattern(filter.q);
      where.push(Prisma.sql`(
        e.title ILIKE ${search}
        OR e.slug::text ILIKE ${search}
        OR e.summary ILIKE ${search}
        OR u.display_name ILIKE ${search}
        OR EXISTS (
          SELECT 1 FROM exercise_tags search_topic
          JOIN tags search_tag ON search_tag.id = search_topic.tag_id
          WHERE search_topic.exercise_id = e.id AND search_tag.name ILIKE ${search}
        )
      )`);
    }
    // Hàng chờ duyệt xếp CŨ TRƯỚC: ai gửi sớm được xem trước, và bài chờ lâu nhất
    // không bị đẩy xuống cuối mỗi khi có người gửi bài mới.
    const oldestFirst = filter.pendingOnly === true;
    if (filter.cursor) {
      where.push(
        oldestFirst
          ? Prisma.sql`(e.updated_at, e.id) > (${filter.cursor.updatedAt}::timestamptz, ${filter.cursor.id}::uuid)`
          : Prisma.sql`(e.updated_at, e.id) < (${filter.cursor.updatedAt}::timestamptz, ${filter.cursor.id}::uuid)`,
      );
    }

    const clause =
      where.length > 0 ? Prisma.sql`WHERE ${Prisma.join(where, ' AND ')}` : Prisma.empty;
    const order = oldestFirst
      ? Prisma.sql`ORDER BY e.updated_at ASC, e.id ASC`
      : Prisma.sql`ORDER BY e.updated_at DESC, e.id DESC`;

    const rows = await this.prisma.$queryRaw<ExerciseListRow[]>`
      SELECT e.id, e.slug::text AS slug,
             -- Studio/hàng chờ thấy tên của bản đang sửa; kho bài công khai thì không.
             ${filter.publishedOnly ? Prisma.sql`e.title` : Prisma.sql`COALESCE(e.pending_revision->>'title', e.title)`} AS title,
             e.summary, e.kind::text AS kind,
             ${difficulty} AS difficulty,
             ${filter.publishedOnly ? Prisma.sql`e.status::text` : WORKFLOW_STATUS} AS status,
             -- Danh mục công khai không lộ quy trình duyệt.
             ${filter.publishedOnly ? Prisma.sql`false` : Prisma.sql`(e.review_requested_at IS NOT NULL)`} AS "liveDuringReview",
             e.visibility::text AS visibility,
             ${filter.publishedOnly ? Prisma.sql`e.xp_reward` : Prisma.sql`COALESCE((e.pending_revision->>'xpReward')::int, e.xp_reward)`} AS "xpReward",
             e.author_id AS "authorId", u.display_name AS "authorName",
             COALESCE((
               SELECT jsonb_agg(
                 jsonb_build_object(
                   'id', topic.id,
                   'slug', topic.slug::text,
                   'name', topic.name,
                   'category', topic.category
                 )
                 ORDER BY topic.name
               )
               FROM exercise_tags listed_topic
               JOIN tags topic ON topic.id = listed_topic.tag_id
               WHERE listed_topic.exercise_id = e.id
             ), '[]'::jsonb) AS topics,
             COALESCE(ep.status::text, 'todo') AS "progressStatus",
             COALESCE(ep.attempt_count, 0)::int AS "attemptCount",
             ep.best_score AS "bestScore",
             (e.status = 'published' AND e.review_requested_at IS NULL AND e.rejection_reason IS NOT NULL) AS "removalRequested",
             (e.review_requested_at IS NULL AND e.revision_feedback IS NOT NULL) AS "revisionReturned",
             e.forked_from_id AS "forkedFromId", e.updated_at AS "updatedAt"
      FROM exercises e
      LEFT JOIN users u ON u.id = e.author_id
      LEFT JOIN exercise_progress ep
        ON ep.exercise_id = e.id AND ep.user_id = ${filter.viewerId ?? null}::uuid
      ${clause}
      ${order}
      LIMIT ${filter.limit + 1}`;
    return rows.map((row) => ({ ...row, topics: row.topics ?? [] }));
  }

  async adminSummary(): Promise<ExerciseAdminSummary> {
    const rows = await this.prisma.$queryRaw<
      { status: string; public: boolean; difficulty: string; count: number; removal: number }[]
    >`
      SELECT ${WORKFLOW_STATUS} AS status, (e.status = 'published') AS public,
             e.difficulty::text AS difficulty, count(*)::int AS count,
             count(*) FILTER (WHERE e.rejection_reason IS NOT NULL AND e.review_requested_at IS NULL)::int AS removal
      FROM exercises e GROUP BY 1, 2, 3`;
    const summary: ExerciseAdminSummary = { byStatus: {}, byDifficulty: {}, removalRequested: 0 };
    for (const row of rows) {
      summary.byStatus[row.status] = (summary.byStatus[row.status] ?? 0) + row.count;
      // Bài đang chờ duyệt lại vẫn công khai: độ khó đếm theo cái học viên đang thấy.
      if (!row.public) continue;
      summary.byDifficulty[row.difficulty] = (summary.byDifficulty[row.difficulty] ?? 0) + row.count;
      // Cùng định nghĩa với cột `removalRequested` của danh sách admin bên trên.
      summary.removalRequested += row.removal;
    }
    return summary;
  }

  async listTopics(userId: string): Promise<ExerciseTopicSummary[]> {
    return this.prisma.$queryRaw<ExerciseTopicSummary[]>`
      SELECT t.id, t.slug::text AS slug, t.name, t.category,
             COUNT(DISTINCT e.id)::int AS count,
             COUNT(DISTINCT e.id) FILTER (WHERE ep.status = 'solved')::int AS solved,
             COUNT(DISTINCT e.id) FILTER (WHERE ep.status = 'attempted')::int AS attempted
      FROM tags t
      JOIN exercise_tags et ON et.tag_id = t.id
      JOIN exercises e ON e.id = et.exercise_id
      LEFT JOIN exercise_progress ep
        ON ep.exercise_id = e.id AND ep.user_id = ${userId}::uuid
      WHERE e.visibility = 'public' AND e.status = 'published'
      GROUP BY t.id, t.slug, t.name, t.category
      ORDER BY COUNT(DISTINCT e.id) DESC, t.name ASC`;
  }

  async progressSummary(userId: string): Promise<ExerciseProgressSummary> {
    const rows = await this.prisma.$queryRaw<ExerciseProgressSummary[]>`
      SELECT COUNT(DISTINCT e.id)::int AS total,
             COUNT(DISTINCT e.id) FILTER (WHERE ep.status = 'solved')::int AS solved,
             COUNT(DISTINCT e.id) FILTER (WHERE ep.status = 'attempted')::int AS attempted,
             COUNT(DISTINCT e.id) FILTER (WHERE COALESCE(ep.status::text, 'todo') <> 'solved')::int AS unsolved
      FROM exercises e
      LEFT JOIN exercise_progress ep
        ON ep.exercise_id = e.id AND ep.user_id = ${userId}::uuid
      WHERE e.visibility = 'public' AND e.status = 'published'`;
    return rows[0] ?? { total: 0, solved: 0, attempted: 0, unsolved: 0 };
  }

  async progressOf(exerciseId: string, userId: string): Promise<ExerciseViewerProgress> {
    const rows = await this.prisma.$queryRaw<{ status: ExerciseViewerProgress }[]>`
      SELECT status::text AS status FROM exercise_progress
      WHERE exercise_id = ${exerciseId}::uuid AND user_id = ${userId}::uuid`;
    return rows[0]?.status ?? 'todo';
  }

  async save(exercise: Exercise): Promise<void> {
    try {
      if (exercise.stagesRevision) {
        // Bài công khai có chỉnh sửa chưa duyệt: cột nội dung, chủ đề và Mongo là thứ học viên
        // đang làm và judge đang chấm nên đứng yên; bản làm việc nằm trong `pending_revision`.
        const revision: PendingRevision = {
          title: exercise.title,
          summary: exercise.summary,
          difficulty: exercise.difficulty,
          xpReward: exercise.xpReward,
          estimatedMinutes: exercise.estimatedMinutes,
          timeLimitMs: exercise.timeLimitMs,
          memoryLimitKb: exercise.memoryLimitKb,
          tagIds: exercise.tagIds,
          content: exercise.pendingContent,
        };
        await this.prisma.$executeRaw`
          UPDATE exercises SET
            status              = ${exercise.liveDuringReview ? 'published' : exercise.status}::exercise_status,
            rejection_reason    = ${exercise.rejectionReason},
            published_at        = ${exercise.publishedAt},
            review_requested_at = CASE WHEN ${exercise.liveDuringReview}::boolean THEN COALESCE(exercises.review_requested_at, now()) END,
            pending_revision    = ${JSON.stringify(revision)}::jsonb,
            revision_feedback   = ${exercise.revisionFeedback},
            updated_at          = now()
          WHERE id = ${exercise.id}::uuid`;
        return;
      }

      // Một giao dịch: bài và chủ đề của nó phải cùng sống hoặc cùng chết. Lưu bài xong
      // mà chèn chủ đề hỏng thì bản ghi còn lại mang danh sách chủ đề của lần lưu TRƯỚC,
      // và không ai nhìn màn hình biết được điều đó.
      await this.prisma.$transaction([
        this.prisma.$executeRaw`
        INSERT INTO exercises (id, slug, title, summary, kind, difficulty, status, visibility,
                               xp_reward, estimated_minutes, time_limit_ms, memory_limit_kb,
                               author_id, content_ref, forked_from_id, rejection_reason, published_at,
                               review_requested_at)
        VALUES (${exercise.id}::uuid, ${exercise.slug.value}::citext, ${exercise.title},
                ${exercise.summary}, ${exercise.kind}::exercise_kind,
                ${exercise.difficulty}::exercise_difficulty,
                ${exercise.liveDuringReview ? 'published' : exercise.status}::exercise_status,
                ${exercise.visibility}::exercise_visibility, ${exercise.xpReward},
                ${exercise.estimatedMinutes}, ${exercise.timeLimitMs}, ${exercise.memoryLimitKb},
                ${exercise.authorId}::uuid, ${exercise.contentRef}, ${exercise.forkedFromId}::uuid,
                ${exercise.rejectionReason}, ${exercise.publishedAt},
                ${exercise.liveDuringReview ? new Date() : null}::timestamptz)
        ON CONFLICT (id) DO UPDATE SET
          slug              = EXCLUDED.slug,
          title             = EXCLUDED.title,
          summary           = EXCLUDED.summary,
          difficulty        = EXCLUDED.difficulty,
          status            = EXCLUDED.status,
          visibility        = EXCLUDED.visibility,
          xp_reward         = EXCLUDED.xp_reward,
          estimated_minutes = EXCLUDED.estimated_minutes,
          time_limit_ms     = EXCLUDED.time_limit_ms,
          memory_limit_kb   = EXCLUDED.memory_limit_kb,
          content_ref       = EXCLUDED.content_ref,
          rejection_reason  = EXCLUDED.rejection_reason,
          published_at      = EXCLUDED.published_at,
          review_requested_at = CASE WHEN EXCLUDED.review_requested_at IS NULL THEN NULL
                                     ELSE COALESCE(exercises.review_requested_at, EXCLUDED.review_requested_at) END,
          pending_revision  = NULL,
          revision_feedback = NULL,
          updated_at        = now()`,
        this.prisma.$executeRaw`
          DELETE FROM exercise_tags
          WHERE exercise_id = ${exercise.id}::uuid
            AND tag_id <> ALL (${exercise.tagIds}::uuid[])`,
        this.prisma.$executeRaw`
          INSERT INTO exercise_tags (exercise_id, tag_id)
          SELECT ${exercise.id}::uuid, tag_id
          FROM unnest(${exercise.tagIds}::uuid[]) AS tag_id
          ON CONFLICT DO NOTHING`,
      ]);
    } catch (error) {
      throw mapDatabaseError(error) ?? error;
    }
  }

  async delete(id: string): Promise<void> {
    try {
      await this.prisma.$executeRaw`DELETE FROM exercises WHERE id = ${id}::uuid`;
    } catch (error) {
      // `onDelete` là bắt buộc: 23503 ở chiều xoá nghĩa là "còn thứ khác đang dùng"
      // (409), không phải "trỏ tới thứ không tồn tại" (400).
      throw mapDatabaseError(error, { onDelete: true, resource: 'Bài tập' }) ?? error;
    }
  }

  async findReferencingCourses(
    exerciseId: string,
    viewerId: string | null,
  ): Promise<{ id: string; title: string; slug: string }[]> {
    // Nháp của người khác không lộ tiêu đề, chỉ còn trong số đếm `findBlockers` (A-15).
    return this.prisma.$queryRaw<{ id: string; title: string; slug: string }[]>`
      SELECT DISTINCT c.id, c.title, c.slug::text AS slug
      FROM courses c
      JOIN lessons l ON l.course_id = c.id
      WHERE l.exercise_id = ${exerciseId}::uuid
        AND (c.status = 'published' OR ${viewerId}::uuid IS NULL OR c.created_by = ${viewerId}::uuid)
    `;
  }

  async hasCourseAccess(exerciseId: string, userId: string): Promise<boolean> {
    // Đọc bảng của learning-service như `findReferencingCourses`. Cùng luật với `requireLesson` bên
    // đó: quyền học còn hiệu lực, kể cả khi khoá đã bị gỡ; ô "cho học trước" mở cho mọi người.
    const [row] = await this.prisma.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM lessons l JOIN courses c ON c.id = l.course_id
        WHERE l.exercise_id = ${exerciseId}::uuid
          AND ((l.is_preview AND c.status = 'published')
            OR EXISTS (SELECT 1 FROM course_access_grants g
                       WHERE g.course_id = c.id AND g.user_id = ${userId}::uuid AND g.revoked_at IS NULL))
      ) AS ok`;
    return row.ok;
  }

  async findCourseUnderReview(exerciseId: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<{ title: string }[]>`
      SELECT c.title FROM courses c
      WHERE (c.status = 'pending_review' OR c.review_requested_at IS NOT NULL)
        -- Khoá đang công khai mà gửi duyệt lại vẫn là 'published' + review_requested_at, và
        -- cây admin đang duyệt là bản chờ duyệt (pending_revision) nếu có, không phải lessons.
        AND (
          EXISTS (SELECT 1 FROM lessons l WHERE l.course_id = c.id AND l.exercise_id = ${exerciseId}::uuid)
          OR EXISTS (
            SELECT 1
            -- curriculum: null (bản sửa chỉ đổi meta) là jsonb 'null', không phải SQL NULL:
            -- COALESCE không bắt được, jsonb_array_elements nổ "cannot extract elements from a scalar".
            FROM jsonb_array_elements(CASE jsonb_typeof(c.pending_revision->'curriculum')
                                        WHEN 'array' THEN c.pending_revision->'curriculum'
                                        ELSE '[]'::jsonb END) ch,
                 jsonb_array_elements(ch->'lessons') l
            WHERE l->>'exerciseId' = ${exerciseId}::text)
        ) LIMIT 1`;
    return rows[0]?.title ?? null;
  }

  async findBlockers(exerciseId: string): Promise<UsageBlocker[]> {
    const [row] = await this.prisma.$queryRaw<
      { courses: number; submissions: number; groups: number; solutions: number; sets: number }[]
    >`
      SELECT
        (SELECT count(DISTINCT course_id) FROM lessons WHERE exercise_id = ${exerciseId}::uuid)::int AS courses,
        (SELECT count(*) FROM submissions WHERE exercise_id = ${exerciseId}::uuid)::int AS submissions,
        (SELECT count(DISTINCT group_id) FROM group_exercises WHERE exercise_id = ${exerciseId}::uuid)::int AS groups,
        (SELECT count(*) FROM exercise_solutions WHERE exercise_id = ${exerciseId}::uuid AND deleted_at IS NULL)::int AS solutions,
        (SELECT count(DISTINCT set_id) FROM exercise_set_items WHERE exercise_id = ${exerciseId}::uuid)::int AS sets
    `;
    return [
      { kind: 'course', label: 'khoá học đang dùng bài', count: row.courses },
      { kind: 'submission', label: 'bài nộp của học viên', count: row.submissions },
      // Đếm cả bài tập nhóm đã xoá mềm: FK CASCADE xoá luôn cả chúng và các bài nộp theo nhóm.
      { kind: 'group', label: 'nhóm học tập đã giao bài', count: row.groups },
      { kind: 'solution', label: 'lời giải của học viên', count: row.solutions },
      { kind: 'set', label: 'bộ đề', count: row.sets },
    ];
  }

  private toDomain(row: ExerciseRow): Exercise {
    const revision = row.pending_revision ?? null;
    if (revision) {
      row = {
        ...row,
        title: revision.title,
        summary: revision.summary,
        difficulty: revision.difficulty,
        xp_reward: revision.xpReward,
        estimated_minutes: revision.estimatedMinutes,
        time_limit_ms: revision.timeLimitMs,
        memory_limit_kb: revision.memoryLimitKb,
        tag_ids: revision.tagIds,
      };
    }
    const slug = Slug.create(row.slug);
    if (slug.isFail) throw new Error(`Slug không hợp lệ trong CSDL cho exercise ${row.id}`);

    return Exercise.rehydrate(row.id, {
      slug: slug.value,
      title: row.title,
      summary: row.summary,
      kind: row.kind as ExerciseKind,
      difficulty: row.difficulty as ExerciseDifficulty,
      status: row.status as ExerciseStatus,
      visibility: row.visibility as ExerciseVisibility,
      xpReward: row.xp_reward,
      estimatedMinutes: row.estimated_minutes,
      timeLimitMs: row.time_limit_ms,
      memoryLimitKb: row.memory_limit_kb,
      authorId: row.author_id,
      contentRef: row.content_ref,
      tagIds: row.tag_ids ?? [],
      forkedFromId: row.forked_from_id,
      rejectionReason: row.rejection_reason,
      liveDuringReview: row.live_during_review,
      revisionPending: revision !== null,
      revisionFeedback: revision !== null ? (row.revision_feedback ?? null) : null,
      pendingContent: revision?.content ?? null,
      publishedAt: row.published_at,
      updatedAt: row.updated_at,
    });
  }
}
