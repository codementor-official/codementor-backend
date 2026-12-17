import { Inject, Injectable, Logger } from '@nestjs/common';
import { EVENT_BUS, type EventBus } from '@codementor/messaging';
import { TOPICS } from '@codementor/contracts';
import { BusinessRuleViolation, NotAuthorized, NotFound , assertSameVersion } from '@codementor/kernel';
import { ContentAuthorLookup, canEditExercise, type AuthenticatedUser } from '@codementor/platform';
import type { Exercise } from '../domain/model/exercise';
import {
  EXERCISE_CONTENT_REPOSITORY,
  EXERCISE_REPOSITORY,
  type ExerciseContentRepository,
  type ExerciseRepository,
} from '../domain/port/exercise.repository';
import { validateForSubmission } from '../domain/model/exercise-content';
import { toExerciseView, type ExerciseView } from './exercise-view';
import { persistExercise, workingContent } from './persist-exercise';

export type ModerationDecision =
  | 'approve'
  | 'reject'
  | 'archive'
  | 'restore'
  /** Đường lùi cho một quyết định vừa lỡ tay — xem `Course.moderate` bên learning-service. */
  | 'revert';

type NotifiableDecision = ModerationDecision | 'deny_removal';

/**
 * Quyết định của admin trên một bài.
 *
 * Kiểm vai trò lại ở đây dù controller đã có `@Roles('admin')`: guard bảo vệ đường HTTP,
 * còn use case là thứ mọi lối gọi khác (job, consumer Kafka) sẽ đi qua.
 */
@Injectable()
export class ModerateExerciseUseCase {
  private readonly logger = new Logger(ModerateExerciseUseCase.name);

  constructor(
    @Inject(EXERCISE_REPOSITORY) private readonly exercises: ExerciseRepository,
    @Inject(EVENT_BUS) private readonly eventBus: EventBus,
    private readonly authors: ContentAuthorLookup,
    @Inject(EXERCISE_CONTENT_REPOSITORY) private readonly contents: ExerciseContentRepository,
  ) {}

  async execute(
    user: AuthenticatedUser,
    id: string,
    decision: ModerationDecision,
    reason: string | null,
    expectedUpdatedAt?: string,
  ): Promise<ExerciseView> {
    if (user.role !== 'admin') throw new NotAuthorized('kiểm duyệt nội dung');

    const exercise = await this.exercises.findById(id);
    if (exercise === null) throw new NotFound('Bài tập', id);
    assertSameVersion(exercise.updatedAt, expectedUpdatedAt);

    return this.apply(user, exercise, decision, reason);
  }

  /**
   * Admin duyệt một khóa học thì bài code đi kèm được duyệt luôn (learning-service gọi sang).
   * Khác `approve` thường ở chỗ bài chưa từng gửi duyệt cũng công khai được, nên phải kiểm
   * lại điều kiện gửi duyệt ở đây. Gọi lại trên bài đã công khai là không làm gì.
   * `courseOnly`: khoá có giá, bài chỉ mở cho người học được khoá — xem `Exercise.restrictToCourse`.
   */
  async approveWithCourse(user: AuthenticatedUser, id: string, courseOnly = false): Promise<ExerciseView> {
    if (user.role !== 'admin') throw new NotAuthorized('kiểm duyệt nội dung');

    const exercise = await this.exercises.findById(id);
    if (exercise === null) throw new NotFound('Bài tập', id);
    if (exercise.status === 'published') return toExerciseView(exercise);
    const blocker = await this.courseBlocker(exercise);
    if (blocker) throw blocker;
    if (courseOnly) exercise.restrictToCourse();
    if (exercise.status !== 'pending_review') {
      const submitted = exercise.submit();
      if (submitted.isFail) throw submitted.error;
    }
    return this.apply(user, exercise, 'approve', null);
  }

  /**
   * Giảng viên gửi duyệt khóa học: bài này có duyệt kèm được không? Cùng luật với
   * `approveWithCourse`, hỏi trước để lỗi hiện lúc gửi chứ không phải lúc admin bấm duyệt.
   */
  async checkWithCourse(user: AuthenticatedUser, id: string): Promise<{ reason: string | null }> {
    const exercise = await this.exercises.findById(id);
    if (exercise === null) throw new NotFound('Bài tập', id);
    if (!canEditExercise(user, { author_id: exercise.authorId })) {
      throw new NotAuthorized('thao tác trên bài tập này');
    }
    return { reason: (await this.courseBlocker(exercise))?.message ?? null };
  }

  /** Vì sao bài chưa duyệt kèm khóa học được; `null` = được. */
  private async courseBlocker(exercise: Exercise): Promise<BusinessRuleViolation | null> {
    if (exercise.status === 'published' || exercise.status === 'pending_review') return null;
    if (exercise.status === 'archived') {
      return new BusinessRuleViolation('Bài đã bị gỡ, phải khôi phục trước khi duyệt');
    }
    // Admin đã từ chối bài này: duyệt khoá không được lặng lẽ đảo quyết định đó (B-07).
    // Giảng viên phải sửa và gửi duyệt lại bài, hoặc thay bài khác trong khoá.
    if (exercise.status === 'rejected') {
      return new BusinessRuleViolation(
        `Bài code “${exercise.title}” đã bị từ chối trước đó. Giảng viên cần sửa và gửi duyệt lại bài, hoặc thay bài khác trong khóa học.`,
      );
    }
    const valid = validateForSubmission(exercise.kind, (await workingContent(this.contents, exercise)) ?? {}, {
      // Bài cũ trên hệ thống có thể sai kiểu; kiểm kiểu chỉ áp lúc gửi duyệt/lưu, không chặn duyệt khoá.
      checkTypes: false,
    });
    return valid.isFail ? valid.error : null;
  }

  private async apply(
    user: AuthenticatedUser,
    exercise: Exercise,
    decision: ModerationDecision,
    reason: string | null,
  ): Promise<ExerciseView> {
    const id = exercise.id;
    // Chỉ lần công khai đầu mới là "có bài mới" — duyệt bản cập nhật, hay duyệt lại sau khi từ
    // chối/gỡ, thì học viên đã thấy bài này.
    const firstPublish = exercise.publishedAt === null;
    const moderated = exercise.moderate(decision, reason);
    if (moderated.isFail) throw moderated.error;

    await persistExercise(this.exercises, this.contents, exercise);

    // Chỉ báo khi bài thực sự mở ra cho người học, và chỉ với bài công khai: bài thuộc
    // một nhóm học tập không phải "bài luyện tập mới của hệ thống", nên broadcast toàn
    // hệ thống về nó vừa gây nhiễu vừa lộ nội dung riêng của nhóm.
    if (decision === 'approve' && firstPublish && exercise.visibility === 'public') {
      try {
        await this.eventBus.publish(TOPICS.EXERCISE_PUBLISHED, {
          exerciseId: id,
          visibility: exercise.visibility,
          title: exercise.title,
          slug: exercise.slug.value,
        });
      } catch (error) {
        this.logger.error(
          `không phát được ${TOPICS.EXERCISE_PUBLISHED} cho ${id}`,
          error as Error,
        );
      }
    }

    // Người nhận khác hẳn `EXERCISE_PUBLISHED` ở trên: cái kia nói với người học "có bài
    // mới", cái này nói riêng với tác giả rằng bài của họ vừa được quyết — kể cả khi bài
    // bị trả lại, và kể cả bài của một nhóm học tập vốn không broadcast cho ai.
    // `restore` và `revert` không sinh thông báo nào, nhưng VẪN phát sự kiện: đó là nguồn
    // dữ liệu duy nhất của nhật ký kiểm toán. Việc lọc nằm ở `fromContentModerated`.
    await this.notifyAuthor(exercise, decision, reason, user);
    return toExerciseView(exercise);
  }

  /** Admin từ chối yêu cầu xin gỡ của tác giả — bài vẫn giữ nguyên `published`. */
  async denyRemoval(user: AuthenticatedUser, id: string): Promise<ExerciseView> {
    if (user.role !== 'admin') throw new NotAuthorized('kiểm duyệt nội dung');

    const exercise = await this.exercises.findById(id);
    if (exercise === null) throw new NotFound('Bài tập', id);

    const denied = exercise.denyRemoval();
    if (denied.isFail) throw denied.error;

    await persistExercise(this.exercises, this.contents, exercise);
    await this.notifyAuthor(exercise, 'deny_removal', null, user);
    return toExerciseView(exercise);
  }

  private async notifyAuthor(
    exercise: Exercise,
    decision: NotifiableDecision,
    reason: string | null,
    moderator: { displayName: string; externalId: string },
  ): Promise<void> {
    const author = await this.authors.find(exercise.authorId);
    if (!author?.externalId) return;
    try {
      await this.eventBus.publish(TOPICS.CONTENT_MODERATED, {
        kind: 'EXERCISE',
        contentId: exercise.id,
        slug: exercise.slug.value,
        title: exercise.title,
        decision,
        reason,
        authorExternalId: author.externalId,
        moderatorName: moderator.displayName,
        moderatorExternalId: moderator.externalId,
      });
    } catch (error) {
      this.logger.error(
        `không phát được ${TOPICS.CONTENT_MODERATED} cho ${exercise.id}`,
        error as Error,
      );
    }
  }
}
