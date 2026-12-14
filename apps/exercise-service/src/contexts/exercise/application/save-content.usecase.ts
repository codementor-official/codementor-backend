import { Inject, Injectable, Logger } from '@nestjs/common';
import { EVENT_BUS, recordAdminEdit, type EventBus } from '@codementor/messaging';
import { BusinessRuleViolation, NotAuthorized, NotFound , assertSameVersion } from '@codementor/kernel';
import { canEditExercise, sanitizeRichHtml, type AuthenticatedUser } from '@codementor/platform';
import { languageListProblem, normalizeLanguageLabels } from '@codementor/contracts';
import { validateForSubmission, type ExerciseContent } from '../domain/model/exercise-content';
import { assertNotInCourseUnderReview } from './course-review-lock';
import {
  EXERCISE_CONTENT_REPOSITORY,
  EXERCISE_REPOSITORY,
  type ExerciseContentRepository,
  type ExerciseRepository,
} from '../domain/port/exercise.repository';
import { toExerciseView, type ExerciseView } from './exercise-view';
import { persistExercise, workingContent } from './persist-exercise';

@Injectable()
export class SaveContentUseCase {
  constructor(
    @Inject(EXERCISE_REPOSITORY) private readonly exercises: ExerciseRepository,
    @Inject(EXERCISE_CONTENT_REPOSITORY) private readonly contents: ExerciseContentRepository,
    @Inject(EVENT_BUS) private readonly eventBus: EventBus,
  ) {}

  private readonly logger = new Logger(SaveContentUseCase.name);

  async execute(
    user: AuthenticatedUser,
    id: string,
    content: ExerciseContent,
    expectedUpdatedAt?: string,
  ): Promise<ExerciseView> {
    const exercise = await this.exercises.findById(id);
    if (exercise === null) throw new NotFound('Bài tập', id);
    if (!canEditExercise(user, { author_id: exercise.authorId })) {
      throw new NotAuthorized('sửa bài tập này');
    }
    // Studio gửi `If-Match` = `updatedAt` nó đang giữ: bản trên máy chủ đã đổi (tab khác, máy
    // khác) thì từ chối thay vì lặng lẽ đè lên.
    assertSameVersion(exercise.updatedAt, expectedUpdatedAt);
    if (exercise.isLockedForReview) {
      throw new BusinessRuleViolation('Bài đang chờ duyệt. Hủy gửi duyệt trước khi sửa.');
    }
    await assertNotInCourseUnderReview(this.exercises, id);
    // B-02: thân bài lý thuyết là HTML render thẳng ở trang học viên.
    if (content.theory?.contentHtml !== undefined) {
      content = { ...content, theory: { ...content.theory, contentHtml: sanitizeRichHtml(content.theory.contentHtml) } };
    }

    // Lưu là gộp: trường vắng mặt giữ giá trị cũ. Bỏ key `undefined` — DTO của Nest mang sẵn
    // mọi trường tuỳ chọn với giá trị undefined, spread thẳng sẽ đè mất dữ liệu cũ.
    const changed = Object.fromEntries(Object.entries(content).filter(([, v]) => v !== undefined));
    const merged = normalizeLanguageLabels({
      ...((await workingContent(this.contents, exercise)) ?? {}),
      ...changed,
    } as ExerciseContent);
    // Chặn ở mọi lần lưu, kể cả bản nháp: id lạ hay trùng không bao giờ thành bài làm được.
    const languageProblem = languageListProblem(merged.languages);
    if (languageProblem) throw new BusinessRuleViolation(languageProblem);

    // Bài đang công khai phải vẫn đạt điều kiện gửi duyệt sau khi sửa — không được xoá hết
    // test, bỏ lời giải mẫu… (B-04). Bản sửa không tới học viên trước khi admin duyệt, nhưng
    // duyệt xong thì có, nên chặn ngay ở đây thay vì để admin phát hiện.
    if (exercise.isPublic) {
      const valid = validateForSubmission(exercise.kind, merged);
      if (valid.isFail) {
        throw new BusinessRuleViolation(
          `Bài đang công khai nên phải giữ đủ điều kiện để học viên làm được. ${valid.error.message}`,
          valid.error.details,
        );
      }
    }

    // Bài đang công khai: bản mới vào `pending_revision`, Mongo giữ bản học viên đang làm cho
    // tới khi admin duyệt. Bài nháp thì ghi thẳng (`persistExercise`).
    exercise.setContent(merged);
    await persistExercise(this.exercises, this.contents, exercise);
    await recordAdminEdit(this.eventBus, user, { kind: 'exercise', id, title: exercise.title, ownerId: exercise.authorId }, 'nội dung', this.logger);

    return toExerciseView(exercise, merged);
  }
}
