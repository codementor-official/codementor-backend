import type { UsageBlocker } from '@codementor/kernel';
import { Injectable, ConflictException } from '@nestjs/common';
import { CommerceAccessService } from '../../commerce/application/commerce-access.service';
import { lock } from '../../commerce/infrastructure/commerce.store';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService, containsPattern, mapDatabaseError } from '@codementor/platform';
import { Course } from '../domain/model/course';
import type { ContentStatus, CurrentLevel, ProgressionMode } from '../domain/model/roadmap';
import { deriveLessonSources, type OrderedLesson } from '../domain/model/curriculum';
import type { ChapterDraft } from '../domain/model/curriculum';
import type {
  CourseAdminSummary,
  CourseListFilter,
  CourseListItem,
  CourseRepository,
  LessonContent,
  StoredChapter,
  StoredLesson,
} from '../domain/port/course.repository';
import type { CatalogueTopicSummary } from '../domain/port/catalogue-topic';

/**
 * Khóa học đang công khai mà gửi duyệt lại được lưu là `published` + `review_requested_at`: mọi
 * truy vấn phía học viên (lọc `status = 'published'`, rải ở nhiều service) vẫn thấy nó. Studio
 * và hàng chờ duyệt đọc nó là `pending_review` qua biểu thức này.
 */
const WORKFLOW_STATUS = Prisma.sql`(CASE WHEN c.review_requested_at IS NULL THEN c.status::text ELSE 'pending_review' END)`;

interface CourseListRow extends Omit<CourseListItem, 'topics'> {
  topics: CourseListItem['topics'] | null;
}

interface CourseRow {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  cover_image_url: string | null;
  level: string;
  duration_hours: number | null;
  instructor_id: string | null;
  prerequisite_note: string | null;
  progression_mode: string;
  status: string;
  created_by: string | null;
  rejection_reason: string | null;
  live_during_review: boolean;
  edited_since_review: boolean;
  published_at: Date | null;
  total_chapters: number;
  total_lessons: number;
  tag_ids?: string[] | null;
  updated_at: Date;
  certificate_template_id: string | null;
  pending_revision?: PendingRevision | null;
  revision_feedback?: string | null;
}

/** Bản làm việc của tác giả trên một khoá đang công khai — cột `pending_revision`. */
interface PendingRevision {
  meta: {
    title: string;
    description: string | null;
    coverImageUrl: string | null;
    level: string;
    durationHours: number | null;
    instructorId: string | null;
    prerequisiteNote: string | null;
    progressionMode: string;
    tagIds: string[];
    /** Thiếu ở bản sửa tạo trước khi trường này được giữ riêng — khi đó giữ cột. */
    certificateTemplateId?: string | null;
  };
  curriculum: ChapterDraft[] | null;
  lessonContents: Record<string, LessonContent> | null;
}

type Db = Pick<PrismaService, '$executeRaw'>;

interface ChapterRow {
  id: string;
  title: string;
  description: string | null;
  is_optional: boolean;
  position: number;
}

interface LessonRow extends StoredLesson {
  chapterId: string;
}

@Injectable()
export class PrismaCourseRepository implements CourseRepository {
  constructor(private readonly prisma: PrismaService, private readonly access: CommerceAccessService) {}

  async findById(id: string, options: { live?: boolean } = {}): Promise<Course | null> {
    const rows = await this.prisma.$queryRaw<CourseRow[]>`
      SELECT c.id, c.slug::text AS slug, c.title, c.description, c.cover_image_url,
             c.level::text AS level, c.duration_hours, c.instructor_id, c.prerequisite_note,
             c.progression_mode::text AS progression_mode, ${WORKFLOW_STATUS} AS status,
             (c.review_requested_at IS NOT NULL) AS live_during_review, c.edited_since_review,
             c.created_by, c.rejection_reason, c.published_at, c.total_chapters, c.total_lessons,
             c.updated_at, c.pending_revision, c.revision_feedback, c.certificate_template_id,
             COALESCE(
               (SELECT array_agg(ct.tag_id::text ORDER BY ct.tag_id)
                FROM course_tags ct WHERE ct.course_id = c.id),
               '{}') AS tag_ids
      FROM courses c WHERE c.id = ${id}::uuid LIMIT 1`;
    if (!rows[0]) return null;
    if (options.live) rows[0].pending_revision = null;
    return this.toDomain(rows[0]);
  }

  async existsBySlug(slug: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ one: number }[]>`
      SELECT 1 AS one FROM courses WHERE slug = ${slug}::citext LIMIT 1`;
    return rows.length > 0;
  }

  async list(filter: CourseListFilter): Promise<CourseListItem[]> {
    const where: Prisma.Sql[] = [];
    if (filter.ids) where.push(Prisma.sql`c.id = ANY(${filter.ids}::uuid[])`);
    if (filter.createdBy !== null) where.push(Prisma.sql`c.created_by = ${filter.createdBy}::uuid`);
    if (filter.publishedOnly) where.push(Prisma.sql`c.status = 'published'`);
    if (filter.pendingOnly) where.push(Prisma.sql`${WORKFLOW_STATUS} = 'pending_review'`);
    if (filter.excludeDraft && !filter.status) where.push(Prisma.sql`c.status <> 'draft'`);
    if (filter.level) where.push(Prisma.sql`c.level = ${filter.level}::current_level`);
    if (filter.topicIds?.length) {
      where.push(Prisma.sql`EXISTS (
        SELECT 1 FROM course_tags selected_topic
        WHERE selected_topic.course_id = c.id
          AND selected_topic.tag_id = ANY (${filter.topicIds}::uuid[])
      )`);
    }
    // Bản sửa của nội dung đang công khai bị trả về vẫn để `status` = published (bản đã duyệt còn
    // công khai); khay "Đã từ chối" của admin phải thấy nó, nếu không quyết định đó biến mất.
    if (filter.status === 'rejected') {
      where.push(Prisma.sql`(${WORKFLOW_STATUS} = 'rejected' OR (c.review_requested_at IS NULL AND c.revision_feedback IS NOT NULL))`);
    } else if (filter.status) where.push(Prisma.sql`${WORKFLOW_STATUS} = ${filter.status}`);
    if (filter.authorId) where.push(Prisma.sql`c.created_by = ${filter.authorId}::uuid`);
    if (filter.updatedFrom)
      where.push(Prisma.sql`c.updated_at >= ${filter.updatedFrom}::timestamptz`);
    if (filter.updatedTo) where.push(Prisma.sql`c.updated_at <= ${filter.updatedTo}::timestamptz`);
    if (filter.q) {
      where.push(
        Prisma.sql`(
          c.title ILIKE ${containsPattern(filter.q)}
          OR c.slug::text ILIKE ${containsPattern(filter.q)}
          OR c.description ILIKE ${containsPattern(filter.q)}
          OR EXISTS (
            SELECT 1 FROM course_tags search_topic
            JOIN tags search_tag ON search_tag.id = search_topic.tag_id
            WHERE search_topic.course_id = c.id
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
          ? Prisma.sql`(c.updated_at, c.id) > (${filter.cursor.updatedAt}::timestamptz, ${filter.cursor.id}::uuid)`
          : Prisma.sql`(c.updated_at, c.id) < (${filter.cursor.updatedAt}::timestamptz, ${filter.cursor.id}::uuid)`,
      );
    }
    const clause =
      where.length > 0 ? Prisma.sql`WHERE ${Prisma.join(where, ' AND ')}` : Prisma.empty;
    const order = oldestFirst
      ? Prisma.sql`ORDER BY c.updated_at ASC, c.id ASC`
      : Prisma.sql`ORDER BY c.updated_at DESC, c.id DESC`;

    const rows = await this.prisma.$queryRaw<CourseListRow[]>`
      SELECT c.id, c.slug::text AS slug,
             -- Studio/hàng chờ thấy tên và ảnh của bản đang sửa; danh mục công khai thì không.
             ${filter.publishedOnly ? Prisma.sql`c.title` : Prisma.sql`COALESCE(c.pending_revision->'meta'->>'title', c.title)`} AS title,
             c.description,
             ${filter.publishedOnly ? Prisma.sql`c.cover_image_url` : Prisma.sql`CASE WHEN c.pending_revision IS NULL THEN c.cover_image_url ELSE c.pending_revision->'meta'->>'coverImageUrl' END`} AS "coverImageUrl",
             c.level::text AS level,
             ${filter.publishedOnly ? Prisma.sql`c.status::text` : WORKFLOW_STATUS} AS status,
             -- Danh mục công khai không lộ quy trình duyệt.
             ${filter.publishedOnly ? Prisma.sql`false` : Prisma.sql`(c.review_requested_at IS NOT NULL)`} AS "liveDuringReview",
             ${filter.publishedOnly ? Prisma.sql`false` : Prisma.sql`c.edited_since_review`} AS "editedSinceReview",
             c.duration_hours AS "durationHours", c.total_chapters AS "totalChapters",
             c.total_lessons AS "totalLessons", c.created_by AS "createdBy",
             COALESCE((
               SELECT jsonb_agg(
                 jsonb_build_object('id', t.id, 'slug', t.slug::text, 'name', t.name, 'category', t.category)
                 ORDER BY t.name
               )
               FROM course_tags ct JOIN tags t ON t.id = ct.tag_id
               WHERE ct.course_id = c.id
             ), '[]'::jsonb) AS topics,
             u.display_name AS "authorName", (c.status = 'published' AND c.review_requested_at IS NULL AND c.rejection_reason IS NOT NULL) AS "removalRequested",
             (c.review_requested_at IS NULL AND c.revision_feedback IS NOT NULL) AS "revisionReturned",
             c.updated_at AS "updatedAt"
      FROM courses c
      LEFT JOIN users u ON u.id = c.created_by
      ${clause}
      ${order}
      LIMIT ${filter.limit + 1}`;
    return rows.map((row) => ({ ...row, topics: row.topics ?? [] }));
  }

  async adminSummary(): Promise<CourseAdminSummary> {
    const [statuses, [totals]] = await Promise.all([
      this.prisma.$queryRaw<{ status: string; count: number; removal: number }[]>`
        SELECT ${WORKFLOW_STATUS} AS status, count(*)::int AS count,
               count(*) FILTER (WHERE c.rejection_reason IS NOT NULL AND c.review_requested_at IS NULL)::int AS removal
        FROM courses c GROUP BY 1`,
      this.prisma.$queryRaw<{ enrollments: number; avgRating: string | null }[]>`
        SELECT (SELECT count(*)::int FROM course_enrollments WHERE status <> 'dropped') AS enrollments,
               (SELECT round(avg(rating), 2)::text FROM course_reviews) AS "avgRating"`,
    ]);
    return {
      byStatus: Object.fromEntries(statuses.map((row) => [row.status, row.count])),
      // Cùng định nghĩa với cột `removalRequested` của danh sách admin bên trên.
      removalRequested: statuses.find((row) => row.status === 'published')?.removal ?? 0,
      enrollments: totals.enrollments,
      avgRating: totals.avgRating === null ? null : Number(totals.avgRating),
    };
  }

  async listTopics(): Promise<CatalogueTopicSummary[]> {
    return this.prisma.$queryRaw<CatalogueTopicSummary[]>`
      SELECT t.id, t.slug::text AS slug, t.name, t.category,
             COUNT(DISTINCT c.id)::int AS count
      FROM tags t
      JOIN course_tags ct ON ct.tag_id = t.id
      JOIN courses c ON c.id = ct.course_id
      WHERE c.status = 'published'
      GROUP BY t.id, t.slug, t.name, t.category
      ORDER BY COUNT(DISTINCT c.id) DESC, t.name ASC`;
  }

  async activeLearnerExternalIds(courseId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ externalId: string }[]>`
      SELECT DISTINCT u.external_id AS "externalId"
      FROM course_enrollments ce
      JOIN users u ON u.id = ce.user_id
      WHERE ce.course_id = ${courseId}::uuid AND ce.status <> 'dropped' AND u.external_id IS NOT NULL`;
    return rows.map((row) => row.externalId);
  }

  async authorNameOf(userId: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<{ displayName: string | null }[]>`
      SELECT display_name AS "displayName" FROM users WHERE id = ${userId}::uuid`;
    return rows[0]?.displayName ?? null;
  }

  async findCurriculum(courseId: string): Promise<StoredChapter[]> {
    const chapters = await this.prisma.$queryRaw<ChapterRow[]>`
      SELECT id, title, description, is_optional, position
      FROM chapters WHERE course_id = ${courseId}::uuid ORDER BY position`;

    // Bài code nằm ở exercise-service, nhưng cùng một PostgreSQL và studio cần tên bài
    // để hiển thị. Đây là ĐỌC, không ghi — ranh giới §5 cấm ghi chéo, không cấm join đọc.
    const lessons = await this.prisma.$queryRaw<LessonRow[]>`
      SELECT l.chapter_id AS "chapterId", l.id, l.title, l.type::text AS type,
             l.duration_minutes AS "durationMinutes", l.is_preview AS "isPreview",
             l.is_optional AS "isOptional", l.position, l.exercise_id AS "exerciseId",
             l.content_ref AS "contentRef",
             e.title AS "exerciseTitle", e.status::text AS "exerciseStatus",
             e.author_id AS "exerciseAuthorId"
      FROM lessons l
      LEFT JOIN exercises e ON e.id = l.exercise_id
      WHERE l.course_id = ${courseId}::uuid
      ORDER BY l.position`;

    return chapters.map((chapter) => ({
      id: chapter.id,
      title: chapter.title,
      description: chapter.description,
      isOptional: chapter.is_optional,
      position: chapter.position,
      lessons: lessons
        .filter((lesson) => lesson.chapterId === chapter.id)
        .map(({ chapterId: _chapterId, ...lesson }) => lesson),
    }));
  }

  async describeCurriculum(chapters: ChapterDraft[], pendingContentIds: string[]): Promise<StoredChapter[]> {
    const lessonIds = chapters.flatMap((c) => c.lessons.map((l) => l.id)).filter((x): x is string => !!x);
    const exerciseIds = chapters.flatMap((c) => c.lessons.map((l) => l.exerciseId)).filter((x): x is string => !!x);
    const [refs, exercises] = await Promise.all([
      lessonIds.length
        ? this.prisma.$queryRaw<{ id: string; contentRef: string | null }[]>`
            SELECT id, content_ref AS "contentRef" FROM lessons WHERE id = ANY(${lessonIds}::uuid[])`
        : [],
      exerciseIds.length
        ? this.prisma.$queryRaw<{ id: string; title: string; status: string; authorId: string | null }[]>`
            SELECT id, title, status::text AS status, author_id AS "authorId"
            FROM exercises WHERE id = ANY(${exerciseIds}::uuid[])`
        : [],
    ]);
    const refById = new Map(refs.map((r) => [r.id, r.contentRef]));
    const exerciseById = new Map(exercises.map((e) => [e.id, e]));
    const pending = new Set(pendingContentIds);
    return chapters.map((chapter, chapterIndex) => ({
      id: chapter.id!,
      title: chapter.title,
      description: chapter.description,
      isOptional: chapter.isOptional,
      position: chapterIndex + 1,
      lessons: chapter.lessons.map((lesson, lessonIndex) => {
        const exercise = lesson.exerciseId ? exerciseById.get(lesson.exerciseId) : undefined;
        return {
          id: lesson.id!,
          title: lesson.title,
          type: lesson.type,
          durationMinutes: lesson.durationMinutes,
          isPreview: lesson.isPreview,
          isOptional: lesson.isOptional,
          position: lessonIndex + 1,
          exerciseId: lesson.exerciseId ?? null,
          contentRef: refById.get(lesson.id!) ?? (pending.has(lesson.id!) ? 'pending' : null),
          exerciseTitle: exercise?.title ?? null,
          exerciseStatus: exercise?.status ?? null,
          exerciseAuthorId: exercise?.authorId ?? null,
        };
      }),
    }));
  }

  /**
   * So khớp cây mới với cây cũ rồi ghi trong một transaction.
   *
   * Hai điểm không được bỏ:
   *
   * 1. `SET CONSTRAINTS ... DEFERRED`. Hai ràng buộc `UNIQUE(..., position)` khai
   *    DEFERRABLE nhưng INITIALLY IMMEDIATE, nghĩa là mặc định vẫn kiểm ngay từng lệnh.
   *    Hoán vị hai bài sẽ vỡ ở lệnh UPDATE đầu tiên nếu không hoãn tới cuối transaction.
   *
   * 2. Xoá trước, ghi sau. Một bài chuyển từ chương A sang chương B mà chương A bị xoá
   *    thì phải xoá A sau khi bài đã dời đi, nếu không CASCADE kéo bài đi theo.
   *
   * Điều kiện mở khoá ghi Ở CUỐI, sau khi mọi bài đã có hàng trong CSDL: cạnh có khoá
   * ngoại ghép vào `(course_id, id)` của cả hai đầu, nên chèn sớm một cạnh trỏ tới bài
   * chưa kịp tạo sẽ hỏng. Server tự suy toàn bộ cạnh từ thứ tự chương/bài — xem
   * `deriveLessonSources` — nên ghi lại cho MỌI bài, không còn "chỉ bài client gửi" như
   * trước: id của bài mới (`randomUUID()` ở vòng lặp dưới) đã có sẵn ngay trong lượt này,
   * không cần một lượt lưu thứ hai chỉ để có id thật trước khi đặt điều kiện.
   */
  private curriculumStatements(db: Db, courseId: string, chapters: ChapterDraft[]): Prisma.PrismaPromise<unknown>[] {
    const keptChapterIds = chapters.map((chapter) => chapter.id).filter((id): id is string => !!id);
    const keptLessonIds = chapters
      .flatMap((chapter) => chapter.lessons.map((lesson) => lesson.id))
      .filter((id): id is string => !!id);

    const statements: Prisma.PrismaPromise<unknown>[] = [
      db.$executeRaw`SET CONSTRAINTS chapters_position_unique, lessons_position_unique DEFERRED`,

      // Bài bị bỏ khỏi cây. `lesson_progress` CASCADE theo — đó là ý muốn của tác giả
      // khi họ xoá bài, nhưng chỉ đúng với bài họ thực sự xoá.
      keptLessonIds.length > 0
        ? db.$executeRaw`
            DELETE FROM lessons
            WHERE course_id = ${courseId}::uuid AND id <> ALL(${keptLessonIds}::uuid[])`
        : db.$executeRaw`DELETE FROM lessons WHERE course_id = ${courseId}::uuid`,

      keptChapterIds.length > 0
        ? db.$executeRaw`
            DELETE FROM chapters
            WHERE course_id = ${courseId}::uuid AND id <> ALL(${keptChapterIds}::uuid[])`
        : db.$executeRaw`DELETE FROM chapters WHERE course_id = ${courseId}::uuid`,
    ];

    // Id thật của mọi bài, theo đúng thứ tự chương/bài cuối cùng — dùng để suy cạnh phụ
    // thuộc ngay dưới đây, không cần đọc lại từ CSDL.
    const orderedChapters: { lessons: OrderedLesson[] }[] = [];

    for (const [chapterIndex, chapter] of chapters.entries()) {
      const chapterId = chapter.id ?? randomUUID();
      statements.push(db.$executeRaw`
        INSERT INTO chapters (id, course_id, title, description, position, is_optional)
        VALUES (${chapterId}::uuid, ${courseId}::uuid, ${chapter.title}, ${chapter.description},
                ${chapterIndex + 1}, ${chapter.isOptional})
        ON CONFLICT (id) DO UPDATE SET
          title       = EXCLUDED.title,
          description = EXCLUDED.description,
          position    = EXCLUDED.position,
          is_optional = EXCLUDED.is_optional,
          updated_at  = now()
        WHERE chapters.course_id = EXCLUDED.course_id`);

      const orderedLessons: OrderedLesson[] = [];

      for (const [lessonIndex, lesson] of chapter.lessons.entries()) {
        const lessonId = lesson.id ?? randomUUID();
        // `isPreview` giờ mang cả hai nghĩa: mở cho người chưa ghi danh VÀ bỏ qua thứ tự
        // (hai cái đi cùng nhau, xem `LessonDraft.isPreview`).
        orderedLessons.push({ id: lessonId, skipOrder: lesson.isPreview, optional: lesson.isOptional });
        statements.push(db.$executeRaw`
          INSERT INTO lessons (id, chapter_id, course_id, title, type, duration_minutes,
                               is_preview, is_optional, position, exercise_id)
          VALUES (${lessonId}::uuid, ${chapterId}::uuid, ${courseId}::uuid, ${lesson.title},
                  ${lesson.type}::lesson_type, ${lesson.durationMinutes}, ${lesson.isPreview},
                  ${lesson.isOptional}, ${lessonIndex + 1}, ${lesson.exerciseId}::uuid)
          ON CONFLICT (id) DO UPDATE SET
            chapter_id       = EXCLUDED.chapter_id,
            title            = EXCLUDED.title,
            type             = EXCLUDED.type,
            duration_minutes = EXCLUDED.duration_minutes,
            is_preview       = EXCLUDED.is_preview,
            is_optional      = EXCLUDED.is_optional,
            position         = EXCLUDED.position,
            exercise_id      = EXCLUDED.exercise_id,
            updated_at       = now()
          -- Lưới cuối cho B-01: id của khoá khác không bao giờ bị ghi đè; use case đã chặn trước.
          WHERE lessons.course_id = EXCLUDED.course_id`);
      }

      orderedChapters.push({ lessons: orderedLessons });
    }

    // Ghi lại toàn bộ cạnh phụ thuộc từ đầu — mô hình mới không còn "giữ nguyên cạnh cũ
    // của bài không gửi", vì không còn khái niệm bài không gửi: mọi bài luôn mang cờ
    // `isPreview`, và cạnh luôn được suy lại từ thứ tự hiện tại.
    statements.push(
      db.$executeRaw`DELETE FROM lesson_prerequisites WHERE course_id = ${courseId}::uuid`,
    );

    const sourcesByTarget = deriveLessonSources(orderedChapters);
    for (const [targetId, sourceIds] of sourcesByTarget) {
      for (const sourceId of sourceIds) {
        // Luôn một nhóm (AND) — xem `deriveLessonSources`. `fn_lesson_available` (migration
        // 0011) đọc mọi nguồn cùng `group_index` như một điều kiện AND.
        statements.push(db.$executeRaw`
          INSERT INTO lesson_prerequisites (course_id, target_lesson_id, source_lesson_id, group_index)
          VALUES (${courseId}::uuid, ${targetId}::uuid, ${sourceId}::uuid, 0)
          ON CONFLICT DO NOTHING`);
      }
    }

    return statements;
  }

  async save(
    course: Course,
    pricingReview?: { approve: boolean; actorId: string; reason: string; expectedUpdatedAt: Date },
    contentRefs: Record<string, string> = {},
  ): Promise<void> {
    try {
      // Một giao dịch: khóa học và chủ đề của nó cùng sống hoặc cùng chết. Ghi hàng xong
      // mà chèn chủ đề hỏng thì bản ghi còn lại mang chủ đề của lần lưu TRƯỚC, và không
      // màn hình nào nói cho ai biết.
      // total_chapters và total_lessons CỐ Ý vắng mặt: trigger giữ chúng.
      await this.prisma.$transaction(async (tx) => {
        await lock(tx, `course:${course.id}`);
        if (pricingReview) {
          const [current] = await tx.$queryRaw<{ updated_at: Date }[]>`SELECT updated_at FROM courses WHERE id=${course.id}::uuid FOR UPDATE`;
          if (!current || current.updated_at.getTime() !== pricingReview.expectedUpdatedAt.getTime())
            throw new ConflictException('Khóa học đã thay đổi trong lúc duyệt. Vui lòng tải lại.');
          // Giá nháp và khuyến mãi tới Admin qua chính lượt duyệt khoá này. Từ chối khóa là chuyện
          // nội dung: chúng không bị huỷ, ở lại chờ lần gửi duyệt sau.
          if (pricingReview.approve)
            await this.access.approveWithCourse(tx, course.id, pricingReview.actorId, pricingReview.reason);
        }
        if (course.stagesRevision) {
          // Khoá có chỉnh sửa chưa duyệt: cột nội dung, chủ đề, cây chương/bài và Mongo là thứ
          // học viên đang học nên đứng yên; bản làm việc nằm trong `pending_revision`.
          const revision: PendingRevision = {
            meta: {
              title: course.title,
              description: course.description,
              coverImageUrl: course.coverImageUrl,
              level: course.level,
              durationHours: course.durationHours,
              instructorId: course.instructorId,
              prerequisiteNote: course.prerequisiteNote,
              progressionMode: course.progressionMode,
              tagIds: course.tagIds,
              certificateTemplateId: course.certificateTemplateId,
            },
            curriculum: course.pendingCurriculum,
            lessonContents: course.pendingLessonContents,
          };
          await tx.$executeRaw`
            UPDATE courses SET
              status              = ${course.liveDuringReview ? 'published' : course.status}::content_status,
              rejection_reason    = ${course.rejectionReason},
              published_at        = ${course.publishedAt},
              review_requested_at = CASE WHEN ${course.liveDuringReview}::boolean THEN COALESCE(courses.review_requested_at, now()) END,
              edited_since_review = ${course.editedSinceReview},
              pending_revision    = ${JSON.stringify(revision)}::jsonb,
            revision_feedback   = ${course.revisionFeedback},
              updated_at          = now()
            WHERE id = ${course.id}::uuid`;
          return;
        }
        await tx.$executeRaw`
        INSERT INTO courses (id, slug, title, description, cover_image_url, level, duration_hours,
                             instructor_id, prerequisite_note, progression_mode, status,
                             created_by, rejection_reason, published_at, review_requested_at, edited_since_review,
                             certificate_template_id)
        VALUES (${course.id}::uuid, ${course.slug}::citext, ${course.title}, ${course.description},
                ${course.coverImageUrl}, ${course.level}::current_level, ${course.durationHours},
                ${course.instructorId}::uuid, ${course.prerequisiteNote},
                ${course.progressionMode}::progression_mode,
                ${course.liveDuringReview ? 'published' : course.status}::content_status,
                ${course.createdBy}::uuid, ${course.rejectionReason}, ${course.publishedAt},
                ${course.liveDuringReview ? new Date() : null}::timestamptz, ${course.editedSinceReview},
                ${course.certificateTemplateId}::uuid)
        ON CONFLICT (id) DO UPDATE SET
          slug              = EXCLUDED.slug,
          title             = EXCLUDED.title,
          description       = EXCLUDED.description,
          cover_image_url   = EXCLUDED.cover_image_url,
          level             = EXCLUDED.level,
          duration_hours    = EXCLUDED.duration_hours,
          instructor_id     = EXCLUDED.instructor_id,
          prerequisite_note = EXCLUDED.prerequisite_note,
          progression_mode  = EXCLUDED.progression_mode,
          status            = EXCLUDED.status,
          rejection_reason  = EXCLUDED.rejection_reason,
          published_at      = EXCLUDED.published_at,
          review_requested_at = CASE WHEN EXCLUDED.review_requested_at IS NULL THEN NULL
                                     ELSE COALESCE(courses.review_requested_at, EXCLUDED.review_requested_at) END,
          edited_since_review = EXCLUDED.edited_since_review,
          certificate_template_id = EXCLUDED.certificate_template_id,
          pending_revision  = NULL,
          revision_feedback = NULL,
          updated_at        = now()`;
        await tx.$executeRaw`
          DELETE FROM course_tags
          WHERE course_id = ${course.id}::uuid
            AND tag_id <> ALL (${course.tagIds}::uuid[])`;
        await tx.$executeRaw`
          INSERT INTO course_tags (course_id, tag_id)
          SELECT ${course.id}::uuid, tag_id
          FROM unnest(${course.tagIds}::uuid[]) AS tag_id
          ON CONFLICT DO NOTHING`;
        const curriculum = course.pendingCurriculum;
        if (curriculum) {
          // Tuần tự trong cùng transaction: `SET CONSTRAINTS ... DEFERRED` chỉ có tác dụng ở đây.
          for (const statement of this.curriculumStatements(tx, course.id, curriculum)) await statement;
        }
        for (const [lessonId, contentRef] of Object.entries(contentRefs)) {
          await tx.$executeRaw`
            UPDATE lessons SET content_ref = ${contentRef}, updated_at = now()
            WHERE id = ${lessonId}::uuid AND course_id = ${course.id}::uuid`;
        }
      }, { timeout: 15000 });
    } catch (error) {
      throw mapDatabaseError(error) ?? error;
    }
  }

  async delete(id: string): Promise<void> {
    try {
      await this.prisma.$executeRaw`DELETE FROM courses WHERE id = ${id}::uuid`;
    } catch (error) {
      throw mapDatabaseError(error, { onDelete: true, resource: 'Khóa học' }) ?? error;
    }
  }

  async findReferencingRoadmaps(
    courseId: string,
    viewerId: string | null,
  ): Promise<{ id: string; title: string; slug: string }[]> {
    // Chỉ liệt kê thứ người xem được phép thấy; nháp của người khác chỉ còn trong số đếm
    // `findBlockers` (rà soát 2026-11-30, A-15).
    return this.prisma.$queryRaw<{ id: string; title: string; slug: string }[]>`
      SELECT DISTINCT r.id, r.title, r.slug::text AS slug
      FROM roadmaps r
      JOIN roadmap_courses rc ON rc.roadmap_id = r.id
      WHERE rc.course_id = ${courseId}::uuid
        AND (r.status = 'published' OR ${viewerId}::uuid IS NULL OR r.created_by = ${viewerId}::uuid)
    `;
  }

  async countForeignCurriculumIds(courseId: string, chapterIds: string[], lessonIds: string[]): Promise<number> {
    if (chapterIds.length === 0 && lessonIds.length === 0) return 0;
    const [row] = await this.prisma.$queryRaw<{ n: number }[]>`
      SELECT ((SELECT count(*) FROM chapters WHERE id = ANY(${chapterIds}::uuid[]) AND course_id <> ${courseId}::uuid)
            + (SELECT count(*) FROM lessons  WHERE id = ANY(${lessonIds}::uuid[])  AND course_id <> ${courseId}::uuid))::int AS n`;
    return row.n;
  }

  async exclusiveExercises(courseId: string): Promise<{ id: string; title: string }[]> {
    return this.prisma.$queryRaw<{ id: string; title: string }[]>`
      SELECT e.id, e.title
      FROM exercises e JOIN courses c ON c.id = ${courseId}::uuid AND e.author_id = c.created_by
      -- Bài chỉ mở trong khoá (visibility = course) không nằm ở kho chung: gỡ khoá là không ai mới mở được nó.
      WHERE e.status = 'published' AND e.visibility = 'public'
        AND EXISTS (SELECT 1 FROM lessons l WHERE l.exercise_id = e.id AND l.course_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM lessons l WHERE l.exercise_id = e.id AND l.course_id <> c.id)
        -- Nhóm học hay bộ đề đang giao bài này thì gỡ là mất bài của họ.
        AND NOT EXISTS (SELECT 1 FROM group_exercises g WHERE g.exercise_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM exercise_set_items i WHERE i.exercise_id = e.id)
      ORDER BY e.title`;
  }

  async findBlockers(courseId: string): Promise<UsageBlocker[]> {
    // Học viên = ghi danh ∪ quyền truy cập: từ commerce (2026-10-01) mỗi lượt ghi danh, kể
    // cả khoá miễn phí, đều sinh một grant, và grant là FK NO ACTION nên chặn xoá mãi mãi.
    const [row] = await this.prisma.$queryRaw<{ roadmaps: number; learners: number; orders: number }[]>`
      SELECT
        (SELECT count(DISTINCT roadmap_id) FROM roadmap_courses WHERE course_id = ${courseId}::uuid)::int AS roadmaps,
        (SELECT count(*) FROM (
           SELECT user_id FROM course_enrollments WHERE course_id = ${courseId}::uuid
           UNION
           SELECT user_id FROM course_access_grants WHERE course_id = ${courseId}::uuid
         ) u)::int AS learners,
        (SELECT count(*) FROM commerce_orders WHERE course_id = ${courseId}::uuid)::int AS orders
    `;
    return [
      { kind: 'roadmap', label: 'lộ trình đang chứa khoá học', count: row.roadmaps },
      { kind: 'learner', label: 'học viên đã ghi danh hoặc có quyền học', count: row.learners },
      { kind: 'order', label: 'đơn hàng', count: row.orders },
    ];
  }

  private toDomain(row: CourseRow): Course {
    const revision = row.pending_revision ?? null;
    if (revision) {
      const meta = revision.meta;
      row = {
        ...row,
        title: meta.title,
        description: meta.description,
        cover_image_url: meta.coverImageUrl,
        level: meta.level,
        duration_hours: meta.durationHours,
        instructor_id: meta.instructorId,
        prerequisite_note: meta.prerequisiteNote,
        progression_mode: meta.progressionMode,
        tag_ids: meta.tagIds,
        certificate_template_id:
          meta.certificateTemplateId === undefined ? row.certificate_template_id : meta.certificateTemplateId,
      };
    }
    return Course.rehydrate(row.id, {
      slug: row.slug,
      title: row.title,
      description: row.description,
      coverImageUrl: row.cover_image_url,
      level: row.level as CurrentLevel,
      durationHours: row.duration_hours,
      instructorId: row.instructor_id,
      prerequisiteNote: row.prerequisite_note,
      progressionMode: row.progression_mode as ProgressionMode,
      status: row.status as ContentStatus,
      createdBy: row.created_by,
      rejectionReason: row.rejection_reason,
      liveDuringReview: row.live_during_review,
      editedSinceReview: row.edited_since_review,
      revisionPending: revision !== null,
      revisionFeedback: revision !== null ? (row.revision_feedback ?? null) : null,
      certificateTemplateId: row.certificate_template_id,
      pendingCurriculum: revision?.curriculum ?? null,
      pendingLessonContents: revision?.lessonContents ?? null,
      publishedAt: row.published_at,
      totalChapters: row.total_chapters,
      totalLessons: row.total_lessons,
      tagIds: row.tag_ids ?? [],
      updatedAt: row.updated_at,
    });
  }
}
