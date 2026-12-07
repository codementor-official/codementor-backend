import { Inject, Injectable, Logger } from '@nestjs/common';
import { EVENT_BUS, recordAdminEdit, type EventBus } from '@codementor/messaging';
import { AlreadyExists, NotAuthorized, NotFound , assertSameVersion } from '@codementor/kernel';
import { canEditExercise, type AuthenticatedUser } from '@codementor/platform';
import type { ExerciseMetadataEdit } from '../domain/model/exercise';
import { Slug } from '../domain/model/slug';
import { EXERCISE_REPOSITORY, type ExerciseRepository } from '../domain/port/exercise.repository';
import { assertNotInCourseUnderReview } from './course-review-lock';
import { toExerciseView, type ExerciseView } from './exercise-view';

@Injectable()
export class UpdateExerciseUseCase {
  private readonly logger = new Logger(UpdateExerciseUseCase.name);

  constructor(
    @Inject(EXERCISE_REPOSITORY) private readonly exercises: ExerciseRepository,
    @Inject(EVENT_BUS) private readonly eventBus: EventBus,
  ) {}

  async execute(
    user: AuthenticatedUser,
    id: string,
    edit: Omit<ExerciseMetadataEdit, 'slug'> & { slug?: string },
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

    // Slug là value object có luật riêng; dịch chuỗi sang nó trước khi vào aggregate,
    // và kiểm trùng trước để ra 409 thay vì 23505 từ driver.
    let slug: Slug | undefined;
    if (edit.slug !== undefined) {
      const parsed = Slug.create(edit.slug);
      if (parsed.isFail) throw parsed.error;
      if (parsed.value.value !== exercise.slug.value && (await this.exercises.existsBySlug(parsed.value))) {
        throw new AlreadyExists('Slug', { slug: parsed.value.value });
      }
      slug = parsed.value;
    }

    await assertNotInCourseUnderReview(this.exercises, id);

    // Aggregate tự chặn khi đang chờ duyệt — quy tắc đó thuộc vòng đời, không thuộc use case.
    const updated = exercise.editMetadata({ ...edit, slug });
    if (updated.isFail) throw updated.error;

    await this.exercises.save(exercise);
    await recordAdminEdit(this.eventBus, user, { kind: 'exercise', id, title: exercise.title, ownerId: exercise.authorId }, 'thông tin', this.logger);
    return toExerciseView(exercise);
  }
}
