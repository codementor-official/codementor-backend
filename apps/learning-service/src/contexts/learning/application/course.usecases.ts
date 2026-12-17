import { Inject, Injectable, Logger } from '@nestjs/common';
import { CommerceAccessService } from '../../commerce/application/commerce-access.service';
import { CatalogueCache } from './catalogue-cache';
import { randomUUID } from 'node:crypto';
import { EVENT_BUS, recordAdminEdit, type EventBus } from '@codementor/messaging';
import { TOPICS } from '@codementor/contracts';
import {
  activeBlockers,
  assertSameVersion,
  AlreadyExists,
  BusinessRuleViolation,
  InUse,
  InvalidInput,
  NotAuthorized,
  NotFound,
  type UsageBlocker,
} from '@codementor/kernel';
import {
  DEFAULT_PAGE_LIMIT,
  canEditCourse,
  decodeCursor,
  requireHumanId,
  toPage,
  ContentAuthorLookup,
  IMAGE_CONTENT_TYPES,
  ObjectStorageService,
  VIDEO_CONTENT_TYPES,
  type AuthenticatedUser,
  type Page,
  type PresignedUpload,
  sanitizeRichHtml,
} from '@codementor/platform';
import { Course } from '../domain/model/course';
import { EXERCISE_APPROVAL_PORT, type ExerciseApprovalPort } from '../domain/port/exercise-approval.port';
import type { CourseEdit } from '../domain/model/course';
import {
  lessonDurationConflict,
  validateCurriculum,
  type ChapterDraft,
} from '../domain/model/curriculum';
import type { CurrentLevel } from '../domain/model/roadmap';
import type { CatalogueTopicSummary } from '../domain/port/catalogue-topic';
import { UPDATE_NOTICE_BATCH } from './update-notice';
import {
  COURSE_REPOSITORY,
  LESSON_CONTENT_REPOSITORY,
  type CourseAdminSummary,
  type CourseListItem,
  type CourseRepository,
  type LessonContent,
  type LessonContentRepository,
  type StoredChapter,
} from '../domain/port/course.repository';

export interface ListCoursesQuery {
  ids?: string[];
  level?: string;
  topicIds?: string[];
  status?: string;
  authorId?: string;
  updatedFrom?: string;
  updatedTo?: string;
  q?: string;
  cursor?: string;
  limit?: number;
}

export interface CourseView {
  priceVnd?: number;
  listPriceVnd?: number;
  salePriceVnd?: number | null;
  savingsVnd?: number;
  discountPercent?: number;
  promotion?: {
    label: string;
    startsAt: string | null;
    endsAt: string | null;
    isActive: boolean;
  } | null;
  id: string;
  slug: string;
  title: string;
  description: string | null;
  coverImageUrl: string | null;
  level: string;
  durationHours: number | null;
  instructorId: string | null;
  prerequisiteNote: string | null;
  progressionMode: string;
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
  /** Ghi chú tác giả gửi kèm lần duyệt đang chờ. Xem `Course.submitNote`. */
  submitNote: string | null;
  /** `true` khi lần gửi duyệt tới sẽ là gửi LẠI, tức là bắt buộc có ghi chú. */
  requiresSubmitNote: boolean;
  publishedAt: string | null;
  totalChapters: number;
  totalLessons: number;
  /** Id chủ đề; tên tra từ `GET /tags`. */
  tagIds: string[];
  updatedAt: string;
  chapters?: StoredChapter[];
}

function toView(course: Course, chapters?: StoredChapter[]): CourseView {
  return {
    id: course.id,
    slug: course.slug,
    title: course.title,
    description: course.description,
    coverImageUrl: course.coverImageUrl,
    level: course.level,
    durationHours: course.durationHours,
    instructorId: course.instructorId,
    prerequisiteNote: course.prerequisiteNote,
    progressionMode: course.progressionMode,
    status: course.status,
    createdBy: course.createdBy,
    rejectionReason: course.rejectionReason,
    removalRequested: course.removalRequested,
    liveDuringReview: course.liveDuringReview,
    editedSinceReview: course.editedSinceReview,
    hasPendingRevision: course.stagesRevision,
    revisionFeedback: course.revisionFeedback,
    submitNote: course.submitNote,
    requiresSubmitNote: course.requiresSubmitNote,
    publishedAt: course.publishedAt?.toISOString() ?? null,
    // Cây kèm theo có thể là bản chờ duyệt: đếm từ chính nó thay vì cột do trigger giữ.
    totalChapters: chapters?.length ?? course.totalChapters,
    totalLessons: chapters ? chapters.reduce((sum, c) => sum + c.lessons.length, 0) : course.totalLessons,
    tagIds: course.tagIds,
    updatedAt: course.updatedAt.toISOString(),
    ...(chapters !== undefined ? { chapters } : {}),
  };
}

function slugify(title: string, suffix?: string): string {
  const base = title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70);
  const stem = base.length >= 3 ? base : `khoa-hoc-${Date.now().toString(36)}`;
  return suffix ? `${stem}-${suffix}` : stem;
}

@Injectable()
export class CourseUseCases {
  private readonly logger = new Logger(CourseUseCases.name);

  constructor(
    @Inject(COURSE_REPOSITORY) private readonly courses: CourseRepository,
    @Inject(LESSON_CONTENT_REPOSITORY) private readonly contents: LessonContentRepository,
    @Inject(EVENT_BUS) private readonly eventBus: EventBus,
    private readonly authors: ContentAuthorLookup,
    private readonly storage: ObjectStorageService,
    private readonly access: CommerceAccessService,
    @Inject(EXERCISE_APPROVAL_PORT) private readonly exerciseApproval: ExerciseApprovalPort,
    // Không bắt buộc: test dựng use case không có Redis vẫn chạy, chỉ là không cache.
    private readonly catalogueCache?: CatalogueCache,
  ) {}

  /** Danh mục công khai: giống nhau với mọi người xem nên đi qua cache. */
  catalogue(query: ListCoursesQuery): Promise<Page<CourseListItem>> {
    const load = () => this.list({ publishedOnly: true }, query);
    return this.catalogueCache ? this.catalogueCache.through('list', query, load) : load();
  }

  coverUploadConfig(): { enabled: boolean; maxBytes: number; acceptedTypes: string[] } {
    return {
      enabled: this.storage.isConfigured,
      maxBytes: this.storage.maxImageUploadBytes,
      acceptedTypes: [...IMAGE_CONTENT_TYPES],
    };
  }

  async presignCoverImage(
    user: AuthenticatedUser,
    id: string,
    input: { filename: string; contentType: (typeof IMAGE_CONTENT_TYPES)[number]; sizeBytes: number },
  ): Promise<PresignedUpload> {
    const course = await this.mustOwn(user, id);
    // Cùng luật với video bài học: đang chờ duyệt thì không đổi được bìa, nên đừng phát URL
    // tải lên để lại tệp mồ côi trên S3 (B-15).
    if (course.isLockedForReview) {
      throw new BusinessRuleViolation('Khóa học đang chờ duyệt. Hủy gửi duyệt trước khi đổi ảnh bìa.');
    }
    const signed = await this.storage.presignImageUpload({
      prefix: `courses/${course.id}/cover`,
      ...input,
    });
    if (signed.isFail) throw signed.error;
    return signed.value;
  }

  async list(
    scope:
      { createdBy: string } | { publishedOnly: true } | { pendingOnly: true } | { adminAll: true },
    query: ListCoursesQuery,
  ): Promise<Page<CourseListItem>> {
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE_LIMIT, 1), 100);
    // Xem chú thích ở `ListExercisesUseCase`: admin phải tìm lại được khoá đã duyệt
    // hoặc đã từ chối, nếu không thì không có đường lùi cho một quyết định lỡ tay.
    const status = 'publishedOnly' in scope ? undefined : query.status;
    const rows = await this.courses.list({
      ids: query.ids,
      createdBy: 'createdBy' in scope ? scope.createdBy : null,
      publishedOnly: 'publishedOnly' in scope,
      pendingOnly: 'pendingOnly' in scope && status === undefined,
      // Trang quản trị: mọi tác giả, mọi trạng thái trừ nháp — giảng viên chưa gửi duyệt
      // thì đó vẫn là bản riêng của họ, admin không cần thấy cho tới khi có gì để quyết.
      excludeDraft: 'adminAll' in scope,
      level: query.level,
      topicIds: query.topicIds,
      status,
      authorId: query.authorId,
      updatedFrom: query.updatedFrom ? new Date(query.updatedFrom) : undefined,
      updatedTo: query.updatedTo ? new Date(query.updatedTo) : undefined,
      q: query.q,
      limit,
      cursor: query.cursor ? (decodeCursor(query.cursor) ?? undefined) : undefined,
    });
    const prices = await this.access.offers(
      rows.map(row => row.id),
      // Hàng chờ duyệt cũng cần: giá mới đi cùng lượt duyệt khoá, admin phải thấy nó trên dòng.
      'adminAll' in scope || 'createdBy' in scope || 'pendingOnly' in scope,
    );
    return toPage(rows.map(row => ({
      ...row,
      ...(prices.get(row.id) ?? {
        priceVnd: 0,
        listPriceVnd: 0,
        salePriceVnd: null,
        savingsVnd: 0,
        discountPercent: 0,
        promotion: null,
      }),
    })), limit);
  }

  adminSummary(): Promise<CourseAdminSummary> {
    return this.courses.adminSummary();
  }

  topics(): Promise<CatalogueTopicSummary[]> {
    const load = () => this.courses.listTopics();
    return this.catalogueCache ? this.catalogueCache.through('topics', {}, load) : load();
  }

  /**
   * Mặc định trả bản học viên đang thấy — kể cả cho tác giả và admin. `revision: true` (studio,
   * hàng chờ duyệt) trả bản làm việc có chỉnh sửa chưa duyệt, chỉ cho người quản lý.
   */
  async get(user: AuthenticatedUser, id: string, options: { revision?: boolean } = {}): Promise<CourseView> {
    let course = await this.mustFind(id);
    const manager = canEditCourse(user, { created_by: course.createdBy });
    if (course.stagesRevision && !(manager && options.revision === true)) {
      course = (await this.courses.findById(id, { live: true }))!;
    }
    if (
      !course.isPublic &&
      !manager &&
      !(user.actorType === 'human' && !!user.id && (await this.access.hasAccess(user.id, id)))
    ) {
      throw new NotFound('Khóa học', id);
    }
    const offer = await this.access.offer(requireHumanId(user), id, user.role==='admin');
    const view = toView(course, await this.curriculumOf(course));
    // Người học không thấy quy trình duyệt: khoá đang sống là `published`, ghi chú của tác giả
    // và lý do duyệt không rời khỏi studio.
    if (!manager) {
      Object.assign(view, {
        status: course.isPublic ? 'published' : course.status,
        liveDuringReview: false,
        editedSinceReview: false,
        hasPendingRevision: false,
        revisionFeedback: null,
        rejectionReason: null,
        submitNote: null,
      });
    }
    return { ...view, ...offer };
  }

  async getReferences(
    user: AuthenticatedUser,
    id: string,
  ): Promise<{
    roadmaps: { id: string; title: string; slug: string }[];
    blockers: UsageBlocker[];
    /** Chỉ admin: bài code đang công khai mà chỉ khoá này dùng, để hỏi có gỡ theo khoá không. */
    exercises: { id: string; title: string }[];
  }> {
    const course = await this.mustFind(id);
    if (!course.isPublic && !canEditCourse(user, { created_by: course.createdBy })) {
      throw new NotFound('Khóa học', id);
    }

    const [roadmaps, blockers, exercises] = await Promise.all([
      this.courses.findReferencingRoadmaps(id, user.role === 'admin' ? null : (user.id ?? '00000000-0000-0000-0000-000000000000')),
      this.courses.findBlockers(id),
      user.role === 'admin' ? this.courses.exclusiveExercises(id) : [],
    ]);
    return { roadmaps, blockers: activeBlockers(blockers), exercises };
  }

  async create(
    user: AuthenticatedUser,
    input: { title: string; level: CurrentLevel; slug?: string },
  ): Promise<CourseView> {
    const slug = await this.freeSlug(input.slug, input.title);
    const course = Course.create({
      id: randomUUID(),
      slug,
      title: input.title,
      level: input.level,
      createdBy: requireHumanId(user),
    });
    if (course.isFail) throw course.error;

    await this.courses.save(course.value);
    return toView(course.value, []);
  }

  async update(user: AuthenticatedUser, id: string, edit: CourseEdit, expectedUpdatedAt?: string): Promise<CourseView> {
    const course = await this.mustOwn(user, id);
    // Studio gửi `If-Match` = `updatedAt` nó đang giữ: bản trên máy chủ đã đổi (tab khác, máy
    // khác) thì từ chối thay vì lặng lẽ đè lên.
    assertSameVersion(course.updatedAt, expectedUpdatedAt);

    if (edit.slug !== undefined && edit.slug !== course.slug) {
      if (await this.courses.existsBySlug(edit.slug)) {
        throw new AlreadyExists('Slug', { slug: edit.slug });
      }
    }

    const updated = course.edit(edit);
    if (updated.isFail) throw updated.error;

    await this.persist(course);
    await recordAdminEdit(this.eventBus, user, { kind: 'course', id, title: course.title, ownerId: course.createdBy }, 'thông tin', this.logger);
    return toView(course, await this.curriculumOf(course));
  }

  /**
   * Ghi cả cây chương + bài, rồi tính lại thời lượng khóa học.
   *
   * Kiểm cây TRƯỚC khi chạm CSDL: transaction này dài, để ràng buộc bắt lỗi thì thông
   * điệp trả về là tên constraint chứ không nói được chương nào bài nào.
   */
  async saveCurriculum(
    user: AuthenticatedUser,
    id: string,
    chapters: ChapterDraft[],
    expectedUpdatedAt?: string,
  ): Promise<CourseView> {
    const course = await this.mustOwn(user, id);
    // Studio gửi `If-Match` = `updatedAt` nó đang giữ: bản trên máy chủ đã đổi (tab khác, máy
    // khác) thì từ chối thay vì lặng lẽ đè lên.
    assertSameVersion(course.updatedAt, expectedUpdatedAt);
    if (course.isLockedForReview) {
      throw new BusinessRuleViolation('Khóa học đang chờ duyệt. Hủy gửi duyệt trước khi sửa.');
    }

    const valid = validateCurriculum(chapters);
    if (valid.isFail) throw valid.error;

    // Id do client gửi: id của khoá khác thì upsert theo id sẽ ghi đè chương/bài của khoá đó,
    // kể cả khoá của giảng viên khác (rà soát 2026-11-30, B-01).
    const foreign = await this.courses.countForeignCurriculumIds(
      id,
      chapters.map((c) => c.id).filter((x): x is string => !!x),
      chapters.flatMap((c) => c.lessons.map((l) => l.id)).filter((x): x is string => !!x),
    );
    if (foreign > 0) throw new InvalidInput('Chương hoặc bài học không thuộc khóa học này');

    // Khoá đang công khai: học viên thấy curriculum ngay khi lưu, nên bài code chưa công
    // khai gắn vào là một ô 404 với họ. Lúc gửi duyệt thì được (duyệt kèm), lúc này thì không.
    if (course.status === 'published') {
      // Khoá đang công khai không được rút về rỗng: học viên đang học sẽ mất hết bài (B-04).
      if (!chapters.some((c) => c.lessons.length > 0)) {
        throw new BusinessRuleViolation('Khóa học đang công khai phải còn ít nhất một bài học.');
      }
      // Bài kiểu bài code mà chưa chọn bài là một ô trống với học viên (B-16). Khoá nháp thì
      // studio được lưu tạm như vậy; gửi duyệt đã chặn.
      const empty = chapters.flatMap((c) => c.lessons).filter((l) => l.type === 'exercise' && !l.exerciseId);
      if (empty.length > 0) {
        throw new BusinessRuleViolation(
          `Khóa học đang công khai nên bài kiểu bài code phải gắn bài: ${empty.map((l) => `“${l.title}”`).join(', ')}.`,
        );
      }
      // Bài code chưa công khai gắn vào thì được: cây mới nằm trong bản chờ duyệt, học viên
      // chưa thấy; duyệt khoá duyệt kèm bài của chính tác giả (`approveExercises`), còn bài
      // chưa công khai của người khác bị chặn ở `submit` (`exercisesNotUsable`).
    }

    // Cấp id ngay cho chương/bài mới: bản chờ duyệt cần id thật để gắn nội dung bài, và
    // lần lưu sau studio gửi lại đúng id đó. Id lạ (không thuộc khoá này, cũng không thuộc bản
    // chờ duyệt của nó) coi như bài mới — không cho mượn id đang chờ của khoá khác.
    const known = new Set<string>([
      ...(await this.courses.findCurriculum(id)).flatMap((c) => [c.id, ...c.lessons.map((l) => l.id)]),
      ...(course.pendingCurriculum ?? []).flatMap((c) => [c.id!, ...c.lessons.map((l) => l.id!)]),
    ]);
    const own = (candidate?: string) => (candidate && known.has(candidate) ? candidate : randomUUID());
    const normalized: ChapterDraft[] = chapters.map((chapter) => ({
      ...chapter,
      id: own(chapter.id),
      lessons: chapter.lessons.map((lesson) => ({ ...lesson, id: own(lesson.id) })),
    }));

    // Khoá đang công khai: cây mới vào bản chờ duyệt, `chapters`/`lessons` đứng yên tới khi
    // admin duyệt — kể cả việc xoá bài (và tiến độ học của bài đó, CASCADE).
    course.setCurriculum(normalized);
    course.recalculateDurationHours(
      normalized.flatMap((chapter) => chapter.lessons.map((lesson) => lesson.durationMinutes)),
    );

    /**
     * Cạnh phụ thuộc được suy lại từ thứ tự chương/bài lúc ghi cây — xem
     * `deriveLessonSources`. Cạnh đó chỉ có tác dụng ở chế độ `graph`
     * (`fn_lesson_available` bỏ qua chúng hoàn toàn ở `linear`/gác bằng thứ tự thay), nên
     * khoá luôn phải ở `graph` để "cho học trước" thật sự chạy. Trừ `free`: mở hết là một
     * lựa chọn có chủ ý, ghi đè nó sẽ khoá bài của học viên đang học.
     */
    if (course.progressionMode !== 'free' && course.progressionMode !== 'graph') {
      const switched = course.edit({ progressionMode: 'graph' });
      if (switched.isFail) throw switched.error;
    }

    await this.persist(course);

    // Đọc lại thay vì trả bản trong bộ nhớ: `total_chapters` và `total_lessons` do
    // trigger giữ, nên aggregate nạp TRƯỚC lệnh ghi vẫn mang số cũ.
    const refreshed = await this.mustFind(id);
    const saved = await this.curriculumOf(refreshed);
    await recordAdminEdit(this.eventBus, user, { kind: 'course', id, title: refreshed.title, ownerId: refreshed.createdBy }, 'chương trình học', this.logger);
    return toView(refreshed, saved);
  }

  async saveLessonContent(
    user: AuthenticatedUser,
    courseId: string,
    lessonId: string,
    content: LessonContent,
    expectedUpdatedAt?: string,
  ): Promise<LessonContent> {
    const course = await this.mustOwn(user, courseId);
    // Studio gửi `If-Match` = `updatedAt` nó đang giữ: bản trên máy chủ đã đổi (tab khác, máy
    // khác) thì từ chối thay vì lặng lẽ đè lên.
    assertSameVersion(course.updatedAt, expectedUpdatedAt);
    if (course.isLockedForReview) {
      throw new BusinessRuleViolation('Khóa học đang chờ duyệt. Hủy gửi duyệt trước khi sửa.');
    }

    // Bài phải thuộc đúng khóa học này — nếu không, ai sở hữu một khóa học là ghi được
    // nội dung vào bài của khóa học bất kỳ, chỉ cần đoán đúng id.
    const curriculum = await this.curriculumOf(course);
    const lesson = curriculum
      .flatMap((chapter) => chapter.lessons)
      .find((candidate) => candidate.id === lessonId);
    if (!lesson) throw new NotFound('Bài học', lessonId);
    // B-02: HTML lọc trước khi lưu — trang học viên và trang duyệt của admin render thẳng nó.
    if (content.contentHtml !== undefined) content = { ...content, contentHtml: sanitizeRichHtml(content.contentHtml) };

    /*
     * Thời lượng bài phải chứa nổi video của nó. Cùng một luật cho video tải lên và video
     * dán link — tới đây cả hai chỉ còn là một URL kèm số giây, không còn phân biệt được.
     *
     * Chỗ này là chốt chặn, KHÔNG phải phép đo: máy chủ không mở video ra xem nó dài bao
     * nhiêu, nó tin `durationSeconds` mà studio gửi lên. Client bỏ trống trường đó là qua
     * được. Đo thật đòi tải cả tệp về rồi chạy ffprobe, còn YouTube/Vimeo thì phải có khoá
     * API của họ — cái giá đó không tương xứng với một con số hiển thị ở mục lục.
     */
    const conflict = lessonDurationConflict(lesson.durationMinutes, content.media?.durationSeconds);
    if (conflict) throw new BusinessRuleViolation(conflict);
    const key = content.media?.url ? this.privateLessonKey(content.media.url, courseId, lessonId) : null;
    if (key && content.media) content = { ...content, media: { ...content.media, url: this.storage.publicUrl(key) } };
    // Khoá đang công khai: nội dung mới vào bản chờ duyệt, Mongo giữ bản học viên đang học.
    // Khoá nháp: `persist` ghi thẳng (document trước, tham chiếu sau).
    const replaced = this.videoKey(course.pendingLessonContents?.[lessonId]?.media?.url, courseId, lessonId);
    course.setLessonContent(lessonId, content);
    await this.persist(course);
    // Thay video lần nữa trong cùng bản sửa: video lần trước chưa ai duyệt nên không ai dùng.
    // Khoá nháp thì `persist` đã tự dọn (so với Mongo).
    if (course.stagesRevision && replaced && replaced !== this.videoKey(content.media?.url, courseId, lessonId)) {
      const staged = Object.values(course.pendingLessonContents ?? {}).map((item) => item.media?.url ?? '');
      await this.sweep(courseId, [], [replaced], (key) => staged.some((url) => url.includes(key)));
    }
    await recordAdminEdit(this.eventBus, user, { kind: 'course', id: courseId, title: course.title, ownerId: course.createdBy }, `nội dung bài “${lesson.title}”`, this.logger);
    return content;
  }

  async getLessonContent(
    user: AuthenticatedUser,
    courseId: string,
    lessonId: string,
    options: { revision?: boolean } = {},
  ): Promise<LessonContent | null> {
    await this.get(user, courseId);
    let content: LessonContent | null;
    const course = await this.mustFind(courseId);
    if (options.revision === true && course.stagesRevision && canEditCourse(user, { created_by: course.createdBy })) {
      // Studio / hàng chờ duyệt: bài có thể chỉ tồn tại trong bản chờ duyệt.
      const inRevision = (await this.curriculumOf(course)).some((c) => c.lessons.some((l) => l.id === lessonId));
      if (!inRevision) throw new NotFound('Bài học', lessonId);
      content = course.pendingLessonContents?.[lessonId] ?? (await this.contents.findByLessonId(lessonId));
    } else {
      await this.access.requireLesson(user, courseId, lessonId);
      content = await this.contents.findByLessonId(lessonId);
    }
    if (content?.media?.url) {
      const key = this.privateLessonKey(content.media.url, courseId, lessonId);
      if (key) {
        const signed = await this.storage.presignDownload(key, undefined, 'inline');
        if (signed.isFail) throw signed.error;
        return { ...content, media: { ...content.media, url: signed.value.url } };
      }
    }
    return content;
  }

  /**
   * Studio hỏi trước khi vẽ: kho lưu trữ đã sẵn sàng chưa, và trần dung lượng là bao nhiêu.
   *
   * Có endpoint riêng cho việc này thay vì để frontend đọc biến môi trường: khoá S3 là bí
   * mật phía máy chủ, và "đã cấu hình hay chưa" là thứ chỉ máy chủ biết chắc. Chưa cấu
   * hình thì studio tắt riêng ô tải lên và vẫn cho dán URL — không phải một màn hình lỗi.
   */
  videoUploadConfig(): { enabled: boolean; maxBytes: number; acceptedTypes: string[] } {
    return {
      enabled: this.storage.isConfigured,
      maxBytes: this.storage.maxUploadBytes,
      acceptedTypes: [...VIDEO_CONTENT_TYPES],
    };
  }

  /**
   * Ký một lệnh ghi cho đúng một video của đúng một bài.
   *
   * Kiểm quyền sở hữu Ở ĐÂY chứ không chỉ ở guard: URL ký sẵn là quyền ghi thật vào
   * bucket, nên đường sinh ra nó phải chặt bằng đường sửa nội dung. Bài cũng phải thuộc
   * đúng khóa học trong URL — thiếu bước đó thì ai sở hữu một khóa học bất kỳ là ký được
   * URL mang tiền tố của khóa học khác, chỉ cần đoán đúng id.
   */
  async presignLessonVideo(
    user: AuthenticatedUser,
    courseId: string,
    lessonId: string,
    input: { filename: string; contentType: string; sizeBytes: number },
  ): Promise<PresignedUpload> {
    const course = await this.mustOwn(user, courseId);
    if (course.isLockedForReview) {
      throw new BusinessRuleViolation('Khóa học đang chờ duyệt. Hủy gửi duyệt trước khi sửa.');
    }

    const curriculum = await this.curriculumOf(course);
    const lesson = curriculum
      .flatMap((chapter) => chapter.lessons)
      .find((candidate) => candidate.id === lessonId);
    if (!lesson) throw new NotFound('Bài học', lessonId);

    const signed = await this.storage.presignUpload({
      privateVideo: process.env.COMMERCE_PRIVATE_MEDIA_READY === 'true',
      prefix: `courses/${courseId}/lessons/${lessonId}`,
      filename: input.filename,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
    });
    if (signed.isFail) throw signed.error;
    if (process.env.COMMERCE_PRIVATE_MEDIA_READY === 'true') {
      const preview = await this.storage.presignDownload(signed.value.objectKey, undefined, 'inline');
      if (preview.isFail) throw preview.error;
      return { ...signed.value, publicUrl: preview.value.url };
    }
    return signed.value;
  }

  async submit(user: AuthenticatedUser, id: string, note: string | null, authorization: string): Promise<CourseView> {
    const course = await this.mustOwn(user, id);
    const curriculum = await this.curriculumOf(course);

    const lessons = curriculum.flatMap((chapter) => chapter.lessons);
    // Bài lý thuyết chưa có `content_ref` là ô rỗng với học viên.
    const lessonsMissingContent = lessons.filter(
      (lesson) => lesson.type !== 'exercise' && !lesson.exerciseId && lesson.contentRef === null,
    ).length;
    const emptyExerciseSlots = lessons.filter((lesson) => lesson.type === 'exercise' && !lesson.exerciseId).length;
    // Bài code chưa công khai mà không phải của mình thì học viên mở ra không thấy gì.
    const exercisesNotUsable = lessons.filter(
      (lesson) =>
        lesson.exerciseId !== null &&
        lesson.exerciseStatus !== 'published' &&
        lesson.exerciseAuthorId !== course.createdBy,
    ).length;

    // Bài của chính mình được duyệt kèm khoá: bài rỗng hay đã bị từ chối phải báo ngay lúc gửi.
    const own = this.unpublishedOwnExercises(course, lessons);
    const exerciseProblems = (
      await Promise.all(
        [...own].map(async ([exerciseId, title]) => {
          const reason = await this.exerciseApproval.check(exerciseId, authorization);
          return reason && `bài code ở bài học “${title}” chưa duyệt được: ${reason}`;
        }),
      )
    ).filter((problem): problem is string => !!problem);

    const submitted = course.submit(
      {
        chapters: curriculum.map((chapter) => ({ lessonCount: chapter.lessons.length })),
        lessonsMissingContent,
        emptyExerciseSlots,
        exercisesNotUsable,
        exerciseProblems,
      },
      note,
    );
    if (submitted.isFail) throw submitted.error;

    await this.persist(course);
    // Người nhận là ADMIN, không phải người học: khoá học vẫn là bản nháp cho tới khi
    // được duyệt. Thất bại ở đây chỉ ghi log — xem `announcePublished` cho lý do đầy đủ.
    try {
      await this.eventBus.publish(TOPICS.CONTENT_REVIEW_REQUESTED, {
        kind: 'COURSE',
        contentId: course.id,
        slug: course.slug,
        title: course.title,
        authorName: user.displayName,
        note: course.submitNote,
      });
    } catch (error) {
      this.logger.error(
        `không phát được ${TOPICS.CONTENT_REVIEW_REQUESTED} cho ${course.id}`,
        error as Error,
      );
    }
    return toView(course, curriculum);
  }

  private privateLessonKey(url: string, courseId: string, lessonId: string): string | null {
    const prefix = `private/course-videos/courses/${courseId}/lessons/${lessonId}/`;
    // A signed S3 URL can have a different host from the public/CDN base. Extract ONLY
    // this lesson's fixed key namespace, then always use our configured storage client.
    // The supplied host is never fetched or trusted as a storage destination.
    let path: string;
    try { path = new URL(url).pathname; } catch { return null; }
    const marker = '/' + prefix;
    const at = path.indexOf(marker);
    if (at < 0) return null;
    const filename = path.slice(at + marker.length);
    return /^[a-f0-9-]+\.[a-z0-9]+$/i.test(filename) ? prefix + filename : null;
  }

  /**
   * Bỏ bản sửa chưa duyệt: ghi lại đúng bản học viên đang thấy. Không đụng giá nháp — giá có
   * nút "Hủy giá mới" riêng.
   */
  async discardRevision(user: AuthenticatedUser, id: string): Promise<CourseView> {
    const course = await this.mustOwn(user, id);
    if (course.isLockedForReview) {
      throw new BusinessRuleViolation('Khóa học đang chờ duyệt. Hủy gửi duyệt trước khi bỏ bản sửa.');
    }
    if (!course.stagesRevision) throw new BusinessRuleViolation('Khóa học không có bản sửa nào chưa duyệt.');
    const live = (await this.courses.findById(id, { live: true }))!;
    live.discardRevision();
    await this.persist(live);
    // Video tải lên cho bản sửa (bài mới, hoặc thay video) không còn ai dùng.
    const staged = Object.entries(course.pendingLessonContents ?? {}).map(([lessonId, content]) => this.videoKey(content.media?.url, id, lessonId));
    await this.sweep(id, [], staged.filter((key): key is string => key !== null));
    return this.get(user, id, { revision: true });
  }

  async withdraw(user: AuthenticatedUser, id: string): Promise<CourseView> {
    const course = await this.mustOwn(user, id);
    const withdrawn = course.withdraw();
    if (withdrawn.isFail) throw withdrawn.error;

    await this.persist(course);
    return toView(course, await this.curriculumOf(course));
  }

  /**
   * Tác giả XIN gỡ khóa học đang công khai của mình — không tự gỡ được nữa, chỉ ghi lại
   * nguyện vọng kèm lý do bắt buộc. Khóa học vẫn `published` cho tới khi admin quyết
   * (`moderate('archive', ...)` để duyệt, `denyRemoval` để từ chối).
   */
  async requestRemoval(user: AuthenticatedUser, id: string, reason: string): Promise<CourseView> {
    const course = await this.mustOwn(user, id);
    const requested = course.requestRemoval(reason);
    if (requested.isFail) throw requested.error;

    await this.persist(course);
    // Người nhận là ADMIN. Không có bước này thì yêu cầu xin gỡ nằm im trong CSDL: khoá
    // học vẫn `published` nên nó không rơi vào hàng chờ duyệt, và không ai được báo — tác
    // giả tưởng đã xin, admin không biết có gì để xử lý. Lỗi Kafka chỉ ghi log, cùng lý do
    // đã ghi ở `submit`: nguyện vọng đã lưu rồi, báo lỗi lên đây là nói dối người gửi.
    try {
      await this.eventBus.publish(TOPICS.CONTENT_REMOVAL_REQUESTED, {
        kind: 'COURSE',
        contentId: course.id,
        slug: course.slug,
        title: course.title,
        reason: reason.trim(),
        authorName: user.displayName,
      });
    } catch (error) {
      this.logger.error(
        `không phát được ${TOPICS.CONTENT_REMOVAL_REQUESTED} cho ${course.id}`,
        error as Error,
      );
    }
    return toView(course, await this.curriculumOf(course));
  }

  /**
   * Admin từ chối yêu cầu xin gỡ — khóa học không đổi gì, chỉ báo lại cho tác giả rằng
   * nội dung của họ vẫn đang công khai.
   */
  async denyRemoval(user: AuthenticatedUser, id: string): Promise<CourseView> {
    if (user.role !== 'admin') throw new NotAuthorized('xử lý yêu cầu xin gỡ');
    const course = await this.mustFind(id);
    const denied = course.denyRemoval();
    if (denied.isFail) throw denied.error;

    await this.persist(course);
    await this.announceModerated(course, 'deny_removal', null, {
      displayName: user.displayName,
      externalId: user.externalId,
    });
    return toView(course, await this.curriculumOf(course));
  }

  /** Tác giả tự khôi phục khóa học đã gỡ của mình — về draft, đi lại vòng duyệt. */
  async restoreMine(user: AuthenticatedUser, id: string): Promise<CourseView> {
    const course = await this.mustOwn(user, id);
    const restored = course.moderate('restore', null);
    if (restored.isFail) throw restored.error;

    await this.persist(course);
    return toView(course, await this.curriculumOf(course));
  }

  async remove(user: AuthenticatedUser, id: string): Promise<void> {
    const course = await this.mustOwn(user, id);
    if (!course.isDeletable) {
      throw new BusinessRuleViolation(
        'Khóa học đã công khai không xoá được. Dùng gỡ nội dung thay vì xoá.',
      );
    }
    const blockers = activeBlockers(await this.courses.findBlockers(id));
    if (blockers.length > 0) throw InUse.by('Khóa học', blockers);
    // Lấy id bài trước khi xoá (CASCADE mất luôn), xoá Mongo SAU Postgres: Postgres lỗi thì
    // thân bài vẫn phải còn. Mongo lỗi sau đó chỉ để lại document mồ côi, vô hại.
    const lessonIds = (await this.courses.findCurriculum(id)).flatMap((c) => c.lessons.map((l) => l.id));
    const videoKeys: string[] = [];
    for (const lessonId of lessonIds) {
      const key = this.videoKey((await this.contents.findByLessonId(lessonId))?.media?.url, id, lessonId);
      if (key) videoKeys.push(key);
    }
    for (const [lessonId, content] of Object.entries(course.pendingLessonContents ?? {})) {
      const key = this.videoKey(content.media?.url, id, lessonId);
      if (key) videoKeys.push(key);
    }
    await this.courses.delete(id);
    await this.catalogueCache?.invalidate();
    await this.sweep(id, lessonIds, videoKeys);
  }

  /**
   * Quyết định của admin. Kiểm vai trò lại ở đây dù controller đã có `@Roles('admin')`:
   * guard bảo vệ đường HTTP, use case là thứ mọi lối gọi khác cũng đi qua.
   */
  async moderate(
    user: AuthenticatedUser,
    id: string,
    decision: 'approve' | 'reject' | 'archive' | 'restore' | 'revert',
    reason: string | null,
    authorization: string,
    seenUpdatedAt?: string,
    withExercises = false,
  ) {
    if (user.role !== 'admin') throw new NotAuthorized('kiểm duyệt nội dung');

    const entity = await this.mustFind(id);
    assertSameVersion(entity.updatedAt, seenUpdatedAt);
    const expectedUpdatedAt = entity.updatedAt;
    // Chỉ lần công khai ĐẦU là "có khoá mới" với người học — cùng luật `firstPublish` của bài
    // viết. Duyệt bản cập nhật, hay duyệt lại sau khi từ chối/gỡ, thì học viên đã thấy khoá này.
    const firstPublish = entity.publishedAt === null;
    // Duyệt bản sửa của khoá đang công khai: người đang học nhận bản mới ngay, nên báo họ kèm ghi
    // chú tác giả đã viết lúc gửi duyệt. Đọc trước `moderate` vì sau đó ghi chú bị xoá.
    const revisionApproved = decision === 'approve' && !firstPublish && entity.liveDuringReview;
    const changeNote = entity.submitNote;
    const moderated = entity.moderate(decision, reason);
    if (moderated.isFail) throw moderated.error;

    // Trước khi ghi khóa học: một bài code không duyệt được thì khóa học vẫn chờ duyệt, chứ
    // không lên sóng kèm một bài học viên mở ra không thấy.
    if (decision === 'approve') await this.approveExercises(entity, user, authorization);
    // Hoàn tác bản sửa của khoá đang công khai thì khoá vẫn sống: không đụng bài code.
    if (withExercises && (decision === 'archive' || decision === 'revert') && !entity.isPublic) {
      await this.takedownExercises(id, decision, reason, authorization);
    }

    await this.persist(entity, ['approve', 'reject'].includes(decision)
      ? { approve: decision === 'approve', actorId: requireHumanId(user), reason: reason ?? 'Đã duyệt cấu hình', expectedUpdatedAt }
      : undefined);

    // Phát SAU khi ghi thành công, và chỉ khi khoá học thực sự vừa mở cho người học.
    // `announcePublished` là báo cho NGƯỜI HỌC "có khoá mới"; `announceModerated` ngay
    // dưới đây báo riêng cho TÁC GIẢ, ở mọi quyết định trừ `restore`.
    if (decision === 'approve' && firstPublish) {
      await this.announcePublished(entity);
    }
    if (revisionApproved) await this.announceUpdated(entity, changeNote);
    await this.announceModerated(entity, decision, reason, {
      displayName: user.displayName,
      externalId: user.externalId,
    });
    return toView(entity, await this.curriculumOf(entity));
  }

  /** Bài code chưa công khai của chính tác giả khoá (id → tên bài học): được duyệt kèm khoá. */
  private unpublishedOwnExercises(course: Course, lessons: StoredChapter['lessons']): Map<string, string> {
    const own = new Map<string, string>();
    for (const lesson of lessons) {
      if (lesson.exerciseId && lesson.exerciseStatus !== 'published' && lesson.exerciseAuthorId === course.createdBy) {
        own.set(lesson.exerciseId, lesson.title);
      }
    }
    return own;
  }

  /** Chỉ bài của chính tác giả khóa học — bài của người khác không đi qua lượt duyệt này. */
  private async approveExercises(course: Course, admin: AuthenticatedUser, authorization: string): Promise<void> {
    // Bản sắp lên sóng — kể cả bài code chỉ có trong bản chờ duyệt.
    const lessons = (await this.curriculumOf(course)).flatMap((chapter) => chapter.lessons);
    const pending = this.unpublishedOwnExercises(course, lessons);
    if (pending.size === 0) return;
    // Giá sau lượt duyệt này, không phải giá đang bán: đề xuất giá được duyệt cùng khoá.
    const offer = await this.access.offer(requireHumanId(admin), course.id, true);
    const courseOnly = (offer.pendingPriceVnd ?? offer.listPriceVnd) > 0;
    // ponytail: tuần tự, không hoàn tác — bài đã duyệt trước bài lỗi vẫn công khai, bấm duyệt
    // lại thì bỏ qua chúng.
    for (const [exerciseId, title] of pending) {
      try {
        await this.exerciseApproval.approve(exerciseId, authorization, courseOnly);
      } catch (error) {
        throw new BusinessRuleViolation(
          `Không duyệt được bài code ở bài học "${title}": ${(error as Error).message}`,
        );
      }
    }
  }

  /**
   * Gỡ bài code đi kèm khoá vừa bị gỡ/hoàn tác. Khoá đã có học viên thì không: họ còn quyền học
   * khoá, mà bài đã gỡ thì không mở được nữa. Tuần tự, không hoàn tác — như `approveExercises`.
   */
  private async takedownExercises(
    courseId: string,
    decision: 'archive' | 'revert',
    reason: string | null,
    authorization: string,
  ): Promise<void> {
    const learners = (await this.courses.findBlockers(courseId)).find((blocker) => blocker.kind === 'learner')?.count ?? 0;
    if (learners > 0) {
      throw new BusinessRuleViolation(
        `Khóa học đã có ${learners} học viên nên phải giữ bài code để họ học tiếp. Hãy gỡ riêng khóa học.`,
      );
    }
    for (const exercise of await this.courses.exclusiveExercises(courseId)) {
      try {
        await this.exerciseApproval.takedown(exercise.id, decision, reason, authorization);
      } catch (error) {
        throw new BusinessRuleViolation(`Không gỡ được bài code "${exercise.title}": ${(error as Error).message}`);
      }
    }
  }

  /**
   * Thông báo "có khoá học mới" là việc phụ: nó KHÔNG được làm hỏng thao tác duyệt.
   *
   * Kafka chết mà ném lỗi lên đây thì admin thấy duyệt thất bại trong khi khoá học đã
   * published trong DB — trạng thái sai lệch giữa hai lần bấm. Nuốt lỗi và ghi log là
   * đánh đổi đúng ở đây; muốn đảm bảo không mất message thì đổi sang `OUTBOX_EVENT_BUS`,
   * vốn ghi cùng transaction với dữ liệu nghiệp vụ.
   */
  /**
   * Báo người đang học rằng khoá vừa có bản mới, kèm ghi chú thay đổi của tác giả. Chia lô để một
   * message không phình theo số học viên; lỗi Kafka chỉ ghi log, như `announcePublished`.
   */
  private async announceUpdated(course: Course, changeNote: string | null): Promise<void> {
    try {
      const recipients = await this.courses.activeLearnerExternalIds(course.id);
      for (let i = 0; i < recipients.length; i += UPDATE_NOTICE_BATCH) {
        await this.eventBus.publish(TOPICS.COURSE_UPDATED, {
          courseId: course.id,
          slug: course.slug,
          title: course.title,
          changeNote,
          recipientExternalIds: recipients.slice(i, i + UPDATE_NOTICE_BATCH),
        });
      }
    } catch (error) {
      this.logger.error(`không phát được ${TOPICS.COURSE_UPDATED} cho ${course.id}`, error as Error);
    }
  }

  private async announcePublished(course: Course): Promise<void> {
    try {
      await this.eventBus.publish(TOPICS.COURSE_PUBLISHED, {
        courseId: course.id,
        slug: course.slug,
        title: course.title,
        lecturerName: course.createdBy ? await this.courses.authorNameOf(course.createdBy) : null,
      });
    } catch (error) {
      this.logger.error(
        `không phát được ${TOPICS.COURSE_PUBLISHED} cho ${course.id}`,
        error as Error,
      );
    }
  }

  /**
   * Báo riêng cho TÁC GIẢ về quyết định vừa rồi.
   *
   * Tách khỏi `announcePublished`: cái kia nói với người học "có khoá mới", cái này nói
   * với giảng viên "bài của bạn đã được quyết". Cùng một cú bấm duyệt sinh cả hai, và
   * gộp chúng lại nghĩa là một trong hai nhóm nhận nhầm.
   *
   * `restore` và `revert` VẪN phát sự kiện dù không sinh thông báo nào — chúng chưa phải
   * phán quyết để báo cho tác giả, nhưng đây là nguồn dữ liệu duy nhất của nhật ký kiểm
   * toán, và "ai đã rút lại quyết định này, lúc nào" là đúng thứ nhật ký đó tồn tại để
   * trả lời. Việc lọc ra nằm ở `fromContentModerated` bên notification-service.
   */
  private async announceModerated(
    course: Course,
    decision:
      'approve' | 'reject' | 'archive' | 'restore' | 'revert' | 'deny_removal',
    reason: string | null,
    moderator: { displayName: string; externalId: string },
  ): Promise<void> {
    const author = await this.authors.find(course.createdBy);
    if (!author?.externalId) return;

    try {
      await this.eventBus.publish(TOPICS.CONTENT_MODERATED, {
        kind: 'COURSE',
        contentId: course.id,
        slug: course.slug,
        title: course.title,
        decision,
        reason,
        authorExternalId: author.externalId,
        moderatorName: moderator.displayName,
        moderatorExternalId: moderator.externalId,
      });
    } catch (error) {
      this.logger.error(
        `không phát được ${TOPICS.CONTENT_MODERATED} cho ${course.id}`,
        error as Error,
      );
    }
  }

  /** Cây của bản đang nạp — bản chờ duyệt nếu có, không thì `chapters`/`lessons`. */
  private curriculumOf(course: Course): Promise<StoredChapter[]> {
    const pending = course.pendingCurriculum;
    return pending
      ? this.courses.describeCurriculum(pending, Object.keys(course.pendingLessonContents ?? {}))
      : this.courses.findCurriculum(course.id);
  }

  /**
   * Ghi khoá. Khi không còn giữ bản chờ duyệt (bản nháp, hoặc vừa được duyệt) thì nội dung bài
   * chờ ghi xuống Mongo TRƯỚC, rồi cây + cột + `content_ref` trong một transaction.
   * ponytail: Mongo nằm ngoài transaction — transaction hỏng sau đó (vd. xung đột giá) thì
   * nội dung bài cũ đã bị ghi đè bằng bản admin đang duyệt; duyệt lại là khớp.
   */
  private async persist(
    course: Course,
    pricingReview?: { approve: boolean; actorId: string; reason: string; expectedUpdatedAt: Date },
  ): Promise<void> {
    const refs: Record<string, string> = {};
    const applying = !course.stagesRevision;
    const leftovers = applying ? await this.liveLeftovers(course) : null;
    if (applying) {
      for (const [lessonId, content] of Object.entries(course.pendingLessonContents ?? {})) {
        refs[lessonId] = await this.contents.upsert(lessonId, content);
      }
    }
    await this.courses.save(course, pricingReview, refs);
    // Mọi thay đổi khóa học đi qua đây (sửa, duyệt, gỡ, khôi phục): làm mới danh mục ngay.
    await this.catalogueCache?.invalidate();
    if (applying) course.revisionApplied();
    if (leftovers) await this.sweep(course.id, leftovers.lessonIds, leftovers.videoKeys);
  }

  /**
   * Bản live sắp bị thay (lưu khoá nháp, duyệt bản sửa): bài biến mất khỏi cây để lại thân bài
   * Mongo mồ côi, và video đã tải lên của bài bị xoá hay bị thay video cũng thành rác trên S3. Tính
   * TRƯỚC lệnh ghi (sau đó Mongo đã bị ghi đè), dọn SAU khi Postgres ghi xong — xem `sweep`.
   */
  private async liveLeftovers(course: Course): Promise<{ lessonIds: string[]; videoKeys: string[] }> {
    const curriculum = course.pendingCurriculum;
    const contents = course.pendingLessonContents ?? {};
    if (!curriculum && Object.keys(contents).length === 0) return { lessonIds: [], videoKeys: [] };
    // Chỉ là dọn rác: tính hỏng thì bỏ qua lượt dọn, không được chặn lệnh lưu thật.
    try {
      const kept = curriculum ? new Set(curriculum.flatMap((c) => c.lessons.map((l) => l.id))) : null;
      const lessonIds = kept
        ? (await this.courses.findCurriculum(course.id)).flatMap((c) => c.lessons.map((l) => l.id)).filter((id) => !kept.has(id))
        : [];
      const videoKeys: string[] = [];
      for (const lessonId of new Set([...lessonIds, ...Object.keys(contents)])) {
        const old = this.videoKey((await this.contents.findByLessonId(lessonId))?.media?.url, course.id, lessonId);
        const next = lessonIds.includes(lessonId) ? null : this.videoKey(contents[lessonId]?.media?.url, course.id, lessonId);
        if (old && old !== next) videoKeys.push(old);
      }
      return { lessonIds, videoKeys };
    } catch (cause) {
      this.logger.warn(`Không tính được thân bài/video cũ của khóa ${course.id}: ${String(cause)}`);
      return { lessonIds: [], videoKeys: [] };
    }
  }

  /** Khoá S3 của video do chính hệ thống tải lên cho đúng bài này; URL ngoài (YouTube…) → null. */
  private videoKey(url: string | undefined, courseId: string, lessonId: string): string | null {
    return url ? this.storage.uploadedVideoKey(url, `courses/${courseId}/lessons/${lessonId}`) : null;
  }

  /**
   * Dọn rác SAU khi dữ liệu thật đã ghi xong: lỗi ở đây chỉ để lại rác, không bao giờ làm mất nội
   * dung đang dùng, nên chỉ ghi log. Video còn được thân bài nào trỏ tới (giảng viên dán lại URL
   * của bài khác) thì giữ.
   * shortcut: không soi `pending_revision` của các khoá khác — một bản sửa chưa duyệt dán URL
   * video của bài này sẽ mất video khi bài này bị xoá; soi cả jsonb đó nếu có người gặp.
   */
  private async sweep(courseId: string, lessonIds: string[], videoKeys: string[], stillUsed: (key: string) => boolean = () => false): Promise<void> {
    if (lessonIds.length === 0 && videoKeys.length === 0) return;
    try {
      if (lessonIds.length > 0) await this.contents.deleteByLessonIds(lessonIds);
      for (const key of new Set(videoKeys)) {
        if (stillUsed(key) || (await this.contents.referencesMedia(key))) continue;
        await this.storage.deleteObject(key);
      }
    } catch (cause) {
      this.logger.warn(`Không dọn được thân bài/video cũ của khóa ${courseId}: ${String(cause)}`);
    }
  }

  private async mustFind(id: string): Promise<Course> {
    const course = await this.courses.findById(id);
    if (course === null) throw new NotFound('Khóa học', id);
    return course;
  }

  private async mustOwn(user: AuthenticatedUser, id: string): Promise<Course> {
    const course = await this.mustFind(id);
    if (!canEditCourse(user, { created_by: course.createdBy })) {
      throw new NotAuthorized('thao tác trên khóa học này');
    }
    return course;
  }

  private async freeSlug(explicit: string | undefined, title: string): Promise<string> {
    if (explicit) {
      if (await this.courses.existsBySlug(explicit)) {
        throw new AlreadyExists('Slug', { slug: explicit });
      }
      return explicit;
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = slugify(
        title,
        attempt === 0 ? undefined : Math.random().toString(36).slice(2, 7),
      );
      if (!(await this.courses.existsBySlug(candidate))) return candidate;
    }
    return slugify(title, randomUUID().slice(0, 8));
  }
}
