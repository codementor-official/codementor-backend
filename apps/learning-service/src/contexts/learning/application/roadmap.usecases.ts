import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { EVENT_BUS, recordAdminEdit, type EventBus } from '@codementor/messaging';
import { TOPICS } from '@codementor/contracts';
import {
  activeBlockers,
  assertSameVersion,
  AlreadyExists,
  BusinessRuleViolation,
  InUse,
  NotAuthorized,
  NotFound,
  type UsageBlocker,
} from '@codementor/kernel';
import {
  DEFAULT_PAGE_LIMIT,
  canEditRoadmap,
  decodeCursor,
  requireHumanId,
  toPage,
  ContentAuthorLookup,
  IMAGE_CONTENT_TYPES,
  ObjectStorageService,
  type AuthenticatedUser,
  type Page,
  type PresignedUpload,
} from '@codementor/platform';
import { MIN_COURSES_TO_SUBMIT, Roadmap } from '../domain/model/roadmap';
import type { CurrentLevel, RoadmapEdit, RoadmapField } from '../domain/model/roadmap';
import {
  ROADMAP_REPOSITORY,
  type RoadmapAdminSummary,
  type RoadmapCourseInput,
  type RoadmapListItem,
  type RoadmapPricing,
  type RoadmapRepository,
} from '../domain/port/roadmap.repository';
import { toRoadmapView, type RoadmapView } from './roadmap-view';
import { summarizePricing } from './roadmap-pricing';
import { UPDATE_NOTICE_BATCH } from './update-notice';
import { CommerceAccessService } from '../../commerce/application/commerce-access.service';
import type { CatalogueTopicSummary } from '../domain/port/catalogue-topic';

export interface ListRoadmapsQuery {
  field?: string;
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

/** Slug hoá tiêu đề. Bỏ dấu trước khi lọc, nếu không "Lộ trình" ra "tr". */
function slugify(title: string, suffix?: string): string {
  const base = title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70);
  const stem = base.length >= 3 ? base : `lo-trinh-${Date.now().toString(36)}`;
  return suffix ? `${stem}-${suffix}` : stem;
}

/**
 * Gộp các thao tác của một aggregate vào một use case.
 *
 * Tám file mỗi file một phương thức ba dòng không làm rõ thêm điều gì; cái cần tách là
 * ranh giới aggregate, và ở đây chỉ có một.
 */
@Injectable()
export class RoadmapUseCases {
  private readonly logger = new Logger(RoadmapUseCases.name);

  constructor(
    @Inject(ROADMAP_REPOSITORY) private readonly roadmaps: RoadmapRepository,
    @Inject(EVENT_BUS) private readonly eventBus: EventBus,
    private readonly authors: ContentAuthorLookup,
    private readonly storage: ObjectStorageService,
    private readonly access: CommerceAccessService,
  ) {}

  /**
   * Giá của từng lộ trình, cùng nguồn `offers()` mà danh mục khóa học dùng. `publishedOnly` cho mọi
   * màn hình phía người học: khóa đã gỡ không mua được nữa nên không được cộng vào tổng.
   */
  private async pricing(roadmapIds: string[], publishedOnly: boolean): Promise<Map<string, RoadmapPricing>> {
    const courseIds = await this.roadmaps.courseIdsByRoadmap(roadmapIds, { publishedOnly });
    const offers = await this.access.offers([...new Set([...courseIds.values()].flat())]);
    return new Map(
      [...courseIds].map(([roadmapId, ids]) => [roadmapId, summarizePricing(ids, offers)]),
    );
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
    const roadmap = await this.mustOwn(user, id);
    const signed = await this.storage.presignImageUpload({
      prefix: `roadmaps/${roadmap.id}/cover`,
      ...input,
    });
    if (signed.isFail) throw signed.error;
    return signed.value;
  }

  async list(
    scope:
      { createdBy: string } | { publishedOnly: true } | { pendingOnly: true } | { adminAll: true },
    query: ListRoadmapsQuery,
  ): Promise<Page<RoadmapListItem & { pricing: RoadmapPricing }>> {
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE_LIMIT, 1), 100);
    // Xem chú thích ở `ListExercisesUseCase`.
    const status = 'publishedOnly' in scope ? undefined : query.status;
    const rows = await this.roadmaps.list({
      createdBy: 'createdBy' in scope ? scope.createdBy : null,
      publishedOnly: 'publishedOnly' in scope,
      pendingOnly: 'pendingOnly' in scope && status === undefined,
      excludeDraft: 'adminAll' in scope,
      field: query.field,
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
    const pricing = await this.pricing(rows.map((row) => row.id), 'publishedOnly' in scope);
    return toPage(
      rows.map((row) => ({ ...row, pricing: pricing.get(row.id) ?? summarizePricing([], new Map()) })),
      limit,
    );
  }

  adminSummary(): Promise<RoadmapAdminSummary> {
    return this.roadmaps.adminSummary();
  }

  topics(): Promise<CatalogueTopicSummary[]> {
    return this.roadmaps.listTopics();
  }

  /**
   * Mặc định trả bản học viên đang thấy — kể cả cho tác giả và admin. `revision: true` (studio,
   * hàng chờ duyệt) trả bản làm việc chứa chỉnh sửa chưa duyệt, chỉ cho người quản lý.
   */
  async get(
    user: AuthenticatedUser,
    id: string,
    options: { revision?: boolean } = {},
  ): Promise<RoadmapView & { pricing: RoadmapPricing }> {
    let roadmap = await this.mustFind(id);
    const manager = canEditRoadmap(user, { created_by: roadmap.createdBy });
    const showRevision = manager && options.revision === true;
    if (!showRevision && roadmap.stagesRevision) roadmap = (await this.roadmaps.findById(id, { live: true }))!;
    // Lộ trình chưa công khai chỉ chủ nhân, admin và học viên ĐÃ ghi danh thấy (gỡ xuống thì
    // ẩn với người mới, không đuổi người đang học). 404 chứ không 403: trả 403 là xác nhận
    // nó tồn tại.
    if (
      !roadmap.isPublic &&
      !manager &&
      !(user.actorType === 'human' && !!user.id && (await this.roadmaps.isEnrolled(user.id, id)))
    ) {
      throw new NotFound('Lộ trình', id);
    }
    // Người học chỉ thấy khóa còn học được: khóa bị gỡ/trả về sửa sau khi lộ trình công khai vẫn
    // nằm trong `roadmap_courses`, nhưng người chưa có quyền bấm vào chỉ gặp 404.
    const [courses, pricing] = await Promise.all([
      manager
        ? this.courses(roadmap)
        : this.roadmaps.listVisibleCourses(id, user.actorType === 'human' ? (user.id ?? null) : null),
      this.pricing([id], !manager),
    ]);
    const view = toRoadmapView(roadmap, courses);
    // Người học không thấy quy trình duyệt — cùng luật với `CourseUseCases.get`.
    if (!manager) {
      Object.assign(view, {
        status: roadmap.isPublic ? 'published' : roadmap.status,
        liveDuringReview: false,
        editedSinceReview: false,
        hasPendingRevision: false,
        revisionFeedback: null,
        rejectionReason: null,
      });
    }
    return { ...view, pricing: pricing.get(id)! };
  }

  async create(
    user: AuthenticatedUser,
    input: { title: string; field: RoadmapField; level: CurrentLevel; slug?: string },
  ): Promise<RoadmapView> {
    const slug = await this.freeSlug(input.slug, input.title);
    const roadmap = Roadmap.create({
      id: randomUUID(),
      slug,
      title: input.title,
      field: input.field,
      level: input.level,
      createdBy: requireHumanId(user),
    });
    if (roadmap.isFail) throw roadmap.error;

    await this.roadmaps.save(roadmap.value);
    return toRoadmapView(roadmap.value, []);
  }

  async update(user: AuthenticatedUser, id: string, edit: RoadmapEdit, expectedUpdatedAt?: string): Promise<RoadmapView> {
    const roadmap = await this.mustOwn(user, id);
    // Studio gửi `If-Match` = `updatedAt` nó đang giữ: bản trên máy chủ đã đổi (tab khác, máy
    // khác) thì từ chối thay vì lặng lẽ đè lên.
    assertSameVersion(roadmap.updatedAt, expectedUpdatedAt);

    // Kiểm trùng trước để ra 409 thay vì 23505 thô từ driver.
    if (edit.slug !== undefined && edit.slug !== roadmap.slug) {
      if (await this.roadmaps.existsBySlug(edit.slug)) {
        throw new AlreadyExists('Slug', { slug: edit.slug });
      }
    }

    const updated = roadmap.edit(edit);
    if (updated.isFail) throw updated.error;

    await this.roadmaps.save(roadmap);
    await recordAdminEdit(this.eventBus, user, { kind: 'roadmap', id, title: roadmap.title, ownerId: roadmap.createdBy }, 'thông tin', this.logger);
    return toRoadmapView(roadmap, await this.courses(roadmap));
  }

  /**
   * Ghi cả danh sách khóa học rồi tính lại tổng giờ.
   *
   * `estimated_hours` không có trigger nào giữ, nên nếu không tính ở đây thì con số
   * hiển thị đứng yên trong khi nội dung đã đổi.
   */
  async replaceCourses(
    user: AuthenticatedUser,
    id: string,
    courses: RoadmapCourseInput[],
    expectedUpdatedAt?: string,
  ): Promise<RoadmapView> {
    const roadmap = await this.mustOwn(user, id);
    // Studio gửi `If-Match` = `updatedAt` nó đang giữ: bản trên máy chủ đã đổi (tab khác, máy
    // khác) thì từ chối thay vì lặng lẽ đè lên.
    assertSameVersion(roadmap.updatedAt, expectedUpdatedAt);
    if (roadmap.isLockedForReview) {
      throw new BusinessRuleViolation('Lộ trình đang chờ duyệt. Hủy gửi duyệt trước khi sửa.');
    }

    const seen = new Set<string>();
    for (const course of courses) {
      if (seen.has(course.courseId)) {
        throw new AlreadyExists('Khóa học trong lộ trình', { courseId: course.courseId });
      }
      seen.add(course.courseId);
    }

    // Khoá nháp của giảng viên khác: thêm vào là đọc được tiêu đề nội dung chưa phát hành, và
    // chủ khoá không xoá được khoá đó nữa (roadmap_courses RESTRICT) — rà soát 2026-11-30, B-06.
    // Không nêu tên để khỏi lộ chính thứ đang chặn.
    if (await this.roadmaps.countForeignUnpublishedCourses(courses.map((c) => c.courseId), roadmap.createdBy)) {
      throw new BusinessRuleViolation('Chỉ thêm được khóa học đã công khai, hoặc khóa học chưa công khai của chính bạn.');
    }

    // Lộ trình đang công khai: khoá nháp thêm vào là một bước bắt buộc mà học viên mở ra 404,
    // nên lộ trình (và chứng chỉ của nó) không bao giờ hoàn thành được.
    if (roadmap.status === 'published') {
      // Lộ trình đang công khai phải giữ đủ điều kiện như lúc được duyệt (B-04).
      if (courses.length < MIN_COURSES_TO_SUBMIT) {
        throw new BusinessRuleViolation(
          `Lộ trình đang công khai phải có tối thiểu ${MIN_COURSES_TO_SUBMIT} khóa học (đang gửi ${courses.length}).`,
        );
      }
      const unpublished = await this.roadmaps.findUnpublishedCourses(courses.map((c) => c.courseId));
      if (unpublished.length > 0) {
        throw new BusinessRuleViolation(
          `Lộ trình đang công khai nên chỉ thêm được khóa học đã công khai. Chưa công khai: ${unpublished.map((t) => `“${t}”`).join(', ')}.`,
          { courses: unpublished },
        );
      }
    }

    // Lộ trình đang công khai: danh sách mới vào bản chờ duyệt, `roadmap_courses` đứng yên.
    roadmap.setCourses(courses);
    const saved = await this.roadmaps.describeCourses(courses);
    roadmap.recalculateEstimatedHours(saved.map((course) => course.durationHours));
    await this.roadmaps.save(roadmap);

    await recordAdminEdit(this.eventBus, user, { kind: 'roadmap', id, title: roadmap.title, ownerId: roadmap.createdBy }, 'danh sách khoá học', this.logger);
    return toRoadmapView(roadmap, saved);
  }

  async submit(user: AuthenticatedUser, id: string): Promise<RoadmapView> {
    const roadmap = await this.mustOwn(user, id);
    const courses = await this.courses(roadmap);

    const submitted = roadmap.submit(courses);
    if (submitted.isFail) throw submitted.error;

    await this.roadmaps.save(roadmap);
    // Gửi cho ADMIN: lộ trình vẫn là bản nháp, người học chưa có gì để xem.
    try {
      await this.eventBus.publish(TOPICS.CONTENT_REVIEW_REQUESTED, {
        kind: 'ROADMAP',
        contentId: roadmap.id,
        slug: roadmap.slug,
        title: roadmap.title,
        authorName: user.displayName,
      });
    } catch (error) {
      this.logger.error(
        `không phát được ${TOPICS.CONTENT_REVIEW_REQUESTED} cho ${roadmap.id}`,
        error as Error,
      );
    }
    return toRoadmapView(roadmap, courses);
  }

  /** Bỏ bản sửa chưa duyệt — xem `CourseUseCases.discardRevision`. */
  async discardRevision(user: AuthenticatedUser, id: string): Promise<RoadmapView> {
    const roadmap = await this.mustOwn(user, id);
    if (roadmap.isLockedForReview) {
      throw new BusinessRuleViolation('Lộ trình đang chờ duyệt. Hủy gửi duyệt trước khi bỏ bản sửa.');
    }
    if (!roadmap.stagesRevision) throw new BusinessRuleViolation('Lộ trình không có bản sửa nào chưa duyệt.');
    const live = (await this.roadmaps.findById(id, { live: true }))!;
    live.discardRevision();
    await this.roadmaps.save(live);
    return toRoadmapView(live, await this.courses(live));
  }

  async withdraw(user: AuthenticatedUser, id: string): Promise<RoadmapView> {
    const roadmap = await this.mustOwn(user, id);
    const withdrawn = roadmap.withdraw();
    if (withdrawn.isFail) throw withdrawn.error;

    await this.roadmaps.save(roadmap);
    return toRoadmapView(roadmap, await this.courses(roadmap));
  }

  /** Tác giả XIN gỡ lộ trình đang công khai của mình — xem chú thích cùng tên ở `CourseUseCases`. */
  async requestRemoval(user: AuthenticatedUser, id: string, reason: string): Promise<RoadmapView> {
    const roadmap = await this.mustOwn(user, id);
    const requested = roadmap.requestRemoval(reason);
    if (requested.isFail) throw requested.error;

    await this.roadmaps.save(roadmap);
    // Người nhận là ADMIN — xem chú thích đầy đủ ở `CourseUseCases.requestRemoval`.
    try {
      await this.eventBus.publish(TOPICS.CONTENT_REMOVAL_REQUESTED, {
        kind: 'ROADMAP',
        contentId: roadmap.id,
        slug: roadmap.slug,
        title: roadmap.title,
        reason: reason.trim(),
        authorName: user.displayName,
      });
    } catch (error) {
      this.logger.error(
        `không phát được ${TOPICS.CONTENT_REMOVAL_REQUESTED} cho ${roadmap.id}`,
        error as Error,
      );
    }
    return toRoadmapView(roadmap, await this.courses(roadmap));
  }

  /** Admin từ chối yêu cầu xin gỡ — lộ trình không đổi gì. */
  async denyRemoval(user: AuthenticatedUser, id: string): Promise<RoadmapView> {
    if (user.role !== 'admin') throw new NotAuthorized('xử lý yêu cầu xin gỡ');
    const roadmap = await this.mustFind(id);
    const denied = roadmap.denyRemoval();
    if (denied.isFail) throw denied.error;

    await this.roadmaps.save(roadmap);
    await this.announceModerated(roadmap, 'deny_removal', null, {
      displayName: user.displayName,
      externalId: user.externalId,
    });
    return toRoadmapView(roadmap, await this.courses(roadmap));
  }

  /** Tác giả tự khôi phục lộ trình đã gỡ của mình — về draft, đi lại vòng duyệt. */
  async restoreMine(user: AuthenticatedUser, id: string): Promise<RoadmapView> {
    const roadmap = await this.mustOwn(user, id);
    const restored = roadmap.moderate('restore', null);
    if (restored.isFail) throw restored.error;

    await this.roadmaps.save(roadmap);
    return toRoadmapView(roadmap, await this.courses(roadmap));
  }

  async remove(user: AuthenticatedUser, id: string): Promise<void> {
    const roadmap = await this.mustOwn(user, id);
    if (!roadmap.isDeletable) {
      throw new BusinessRuleViolation(
        'Lộ trình đã công khai không xoá được. Dùng gỡ nội dung thay vì xoá.',
      );
    }
    // Ghi danh lộ trình là CASCADE: không chặn ở đây thì xoá âm thầm tiến độ của học viên.
    const blockers = activeBlockers(await this.roadmaps.findBlockers(id));
    if (blockers.length > 0) throw InUse.by('Lộ trình', blockers);
    await this.roadmaps.delete(id);
  }

  /** Cho hộp xác nhận xoá: liệt kê trước thứ sẽ chặn, thay vì để người dùng bấm rồi mới lỗi. */
  async getReferences(user: AuthenticatedUser, id: string): Promise<{ blockers: UsageBlocker[] }> {
    await this.mustOwn(user, id);
    return { blockers: activeBlockers(await this.roadmaps.findBlockers(id)) };
  }

  /**
   * Quyết định của admin. Kiểm vai trò lại ở đây dù controller đã có `@Roles('admin')`:
   * guard bảo vệ đường HTTP, use case là thứ mọi lối gọi khác cũng đi qua.
   */
  async moderate(
    user: AuthenticatedUser,
    id: string,
    decision: 'approve' | 'request_changes' | 'reject' | 'archive' | 'restore' | 'revert',
    reason: string | null,
    expectedUpdatedAt?: string,
  ) {
    if (user.role !== 'admin') throw new NotAuthorized('kiểm duyệt nội dung');

    const entity = await this.mustFind(id);
    assertSameVersion(entity.updatedAt, expectedUpdatedAt);
    // Chỉ lần công khai đầu mới là "có lộ trình mới" — xem `CourseUseCases.moderate`.
    const firstPublish = entity.publishedAt === null;
    // Duyệt bản sửa của lộ trình đang công khai: người đang học nhận bản mới ngay, nên báo họ.
    const revisionApproved = decision === 'approve' && !firstPublish && entity.liveDuringReview;
    const moderated = entity.moderate(decision, reason);
    if (moderated.isFail) throw moderated.error;

    await this.roadmaps.save(entity);
    if (revisionApproved) await this.announceUpdated(entity);

    // Chỉ `approve` mới là "lộ trình mới ra mắt" — xem ghi chú ở CourseUseCases.moderate.
    if (decision === 'approve' && firstPublish) {
      try {
        await this.eventBus.publish(TOPICS.ROADMAP_PUBLISHED, {
          roadmapId: entity.id,
          slug: entity.slug,
          title: entity.title,
        });
      } catch (error) {
        this.logger.error(
          `không phát được ${TOPICS.ROADMAP_PUBLISHED} cho ${entity.id}`,
          error as Error,
        );
      }
    }
    await this.announceModerated(entity, decision, reason, {
      displayName: user.displayName,
      externalId: user.externalId,
    });
    return toRoadmapView(entity, await this.courses(entity));
  }

  /**
   * Báo người đang học rằng lộ trình vừa có bản mới. Chia lô để một message không phình theo số
   * người học; lỗi Kafka chỉ ghi log — cùng đánh đổi với `announceModerated`.
   */
  private async announceUpdated(roadmap: Roadmap): Promise<void> {
    try {
      const recipients = await this.roadmaps.activeLearnerExternalIds(roadmap.id);
      for (let i = 0; i < recipients.length; i += UPDATE_NOTICE_BATCH) {
        await this.eventBus.publish(TOPICS.ROADMAP_UPDATED, {
          roadmapId: roadmap.id,
          slug: roadmap.slug,
          title: roadmap.title,
          recipientExternalIds: recipients.slice(i, i + UPDATE_NOTICE_BATCH),
        });
      }
    } catch (error) {
      this.logger.error(`không phát được ${TOPICS.ROADMAP_UPDATED} cho ${roadmap.id}`, error as Error);
    }
  }

  /** Báo riêng cho tác giả — xem ghi chú cùng tên ở `CourseUseCases`. */
  private async announceModerated(
    roadmap: Roadmap,
    decision:
      'approve' | 'request_changes' | 'reject' | 'archive' | 'restore' | 'revert' | 'deny_removal',
    reason: string | null,
    moderator: { displayName: string; externalId: string },
  ): Promise<void> {
    const author = await this.authors.find(roadmap.createdBy);
    if (!author?.externalId) return;

    try {
      await this.eventBus.publish(TOPICS.CONTENT_MODERATED, {
        kind: 'ROADMAP',
        contentId: roadmap.id,
        slug: roadmap.slug,
        title: roadmap.title,
        decision,
        reason,
        authorExternalId: author.externalId,
        moderatorName: moderator.displayName,
        moderatorExternalId: moderator.externalId,
      });
    } catch (error) {
      this.logger.error(
        `không phát được ${TOPICS.CONTENT_MODERATED} cho ${roadmap.id}`,
        error as Error,
      );
    }
  }

  /** Danh sách khóa của bản đang nạp — bản chờ duyệt nếu có, không thì `roadmap_courses`. */
  private courses(roadmap: Roadmap) {
    const pending = roadmap.pendingCourses;
    return pending ? this.roadmaps.describeCourses(pending) : this.roadmaps.listCourses(roadmap.id);
  }

  private async mustFind(id: string): Promise<Roadmap> {
    const roadmap = await this.roadmaps.findById(id);
    if (roadmap === null) throw new NotFound('Lộ trình', id);
    return roadmap;
  }

  private async mustOwn(user: AuthenticatedUser, id: string): Promise<Roadmap> {
    const roadmap = await this.mustFind(id);
    if (!canEditRoadmap(user, { created_by: roadmap.createdBy })) {
      throw new NotAuthorized('thao tác trên lộ trình này');
    }
    return roadmap;
  }

  private async freeSlug(explicit: string | undefined, title: string): Promise<string> {
    if (explicit) {
      if (await this.roadmaps.existsBySlug(explicit)) {
        throw new AlreadyExists('Slug', { slug: explicit });
      }
      return explicit;
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = slugify(
        title,
        attempt === 0 ? undefined : Math.random().toString(36).slice(2, 7),
      );
      if (!(await this.roadmaps.existsBySlug(candidate))) return candidate;
    }
    return slugify(title, randomUUID().slice(0, 8));
  }
}
