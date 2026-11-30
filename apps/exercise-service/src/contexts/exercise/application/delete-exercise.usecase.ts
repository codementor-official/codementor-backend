import { Inject, Injectable } from '@nestjs/common';
import {
  activeBlockers,
  BusinessRuleViolation,
  InUse,
  NotAuthorized,
  NotFound,
} from '@codementor/kernel';
import { canEditExercise, type AuthenticatedUser } from '@codementor/platform';
import {
  EXERCISE_CONTENT_REPOSITORY,
  EXERCISE_REPOSITORY,
  type ExerciseContentRepository,
  type ExerciseRepository,
} from '../domain/port/exercise.repository';

@Injectable()
export class DeleteExerciseUseCase {
  constructor(
    @Inject(EXERCISE_REPOSITORY) private readonly exercises: ExerciseRepository,
    @Inject(EXERCISE_CONTENT_REPOSITORY) private readonly contents: ExerciseContentRepository,
  ) {}

  async execute(user: AuthenticatedUser, id: string): Promise<void> {
    const exercise = await this.exercises.findById(id);
    if (exercise === null) throw new NotFound('Bài tập', id);
    if (!canEditExercise(user, { author_id: exercise.authorId })) {
      throw new NotAuthorized('xoá bài tập này');
    }
    if (!exercise.isDeletable) {
      throw new BusinessRuleViolation(
        'Bài đã công khai không xoá được. Dùng gỡ nội dung (archived) thay vì xoá.',
      );
    }

    // Kiểm trước, không trông vào FK: bài học/bài nộp là RESTRICT (chặn nhưng câu lỗi mù),
    // còn bài tập nhóm/lời giải/bộ đề là CASCADE — để FK lo thì chúng bị xoá âm thầm.
    const blockers = activeBlockers(await this.exercises.findBlockers(id));
    if (blockers.length > 0) throw InUse.by('Bài tập', blockers);

    // Postgres trước: nếu có gì lọt qua bước trên (ghi đồng thời), FK vẫn chặn và lúc đó
    // document Mongo vẫn phải còn nguyên. Xoá Mongo trước là tự tay tạo bài rỗng.
    await this.exercises.delete(id);
    await this.contents.deleteByExerciseId(id);
  }
}
