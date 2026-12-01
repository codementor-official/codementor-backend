import { Inject, Injectable, Logger } from '@nestjs/common';
import { EVENT_BUS, recordAdminEdit, type EventBus } from '@codementor/messaging';
import { BusinessRuleViolation, NotAuthorized, NotFound } from '@codementor/kernel';
import { canEditExercise, sanitizeRichHtml, type AuthenticatedUser } from '@codementor/platform';
import { validateForSubmission, type ExerciseContent } from '../domain/model/exercise-content';
import { assertNotInCourseUnderReview } from './course-review-lock';
import {
  EXERCISE_CONTENT_REPOSITORY,
  EXERCISE_REPOSITORY,
  type ExerciseContentRepository,
  type ExerciseRepository,
} from '../domain/port/exercise.repository';
import { toExerciseView, type ExerciseView } from './exercise-view';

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
  ): Promise<ExerciseView> {
    const exercise = await this.exercises.findById(id);
    if (exercise === null) throw new NotFound('Bài tập', id);
    if (!canEditExercise(user, { author_id: exercise.authorId })) {
      throw new NotAuthorized('sửa bài tập này');
    }
    if (exercise.isLockedForReview) {
      throw new BusinessRuleViolation('Bài đang chờ duyệt. Hủy gửi duyệt trước khi sửa.');
    }
    await assertNotInCourseUnderReview(this.exercises, id);
    // B-02: thân bài lý thuyết là HTML render thẳng ở trang học viên.
    if (content.theory?.contentHtml !== undefined) {
      content = { ...content, theory: { ...content.theory, contentHtml: sanitizeRichHtml(content.theory.contentHtml) } };
    }

    // Bài đang công khai: học viên nhận nội dung mới ngay, nên nó phải vẫn đạt điều kiện
    // gửi duyệt sau khi sửa — không được xoá hết test, bỏ lời giải mẫu… (B-04). Lưu là gộp
    // ($set) nên kiểm trên bản đã gộp.
    if (exercise.status === 'published') {
      // Bỏ key `undefined`: DTO của Nest mang sẵn mọi trường tuỳ chọn với giá trị undefined,
      // spread thẳng sẽ đè mất dữ liệu cũ (Mongo bỏ qua undefined khi ghi nên chỉ bản gộp ở
      // đây bị sai, và mọi lần sửa một phần đều bị chặn oan).
      const changed = Object.fromEntries(Object.entries(content).filter(([, v]) => v !== undefined));
      const merged = { ...((await this.contents.findByExerciseId(id)) ?? {}), ...changed };
      const valid = validateForSubmission(exercise.kind, merged);
      if (valid.isFail) {
        throw new BusinessRuleViolation(
          `Bài đang công khai nên phải giữ đủ điều kiện để học viên làm được. ${valid.error.message}`,
          valid.error.details,
        );
      }
    }

    // Document trước, `content_ref` sau. Ngược lại sẽ có khoảnh khắc hàng Postgres trỏ
    // vào một document chưa tồn tại; theo thứ tự này thì trường hợp xấu nhất chỉ là một
    // document mồ côi, mà mọi lượt đọc đều bắt đầu từ Postgres nên nó vô hại.
    const contentRef = await this.contents.upsert(id, exercise.kind, content);
    exercise.attachContent(contentRef);
    await this.exercises.save(exercise);
    await recordAdminEdit(this.eventBus, user, { kind: 'exercise', id, title: exercise.title, ownerId: exercise.authorId }, 'nội dung', this.logger);

    return toExerciseView(exercise, content);
  }
}
