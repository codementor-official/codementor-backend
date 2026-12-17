import { Inject, Injectable } from '@nestjs/common';
import { NotFound } from '@codementor/kernel';
import type { AuthenticatedUser } from '@codementor/platform';
import {
  EXERCISE_CONTENT_REPOSITORY,
  EXERCISE_REPOSITORY,
  type ExerciseContentRepository,
  type ExerciseRepository,
} from '../domain/port/exercise.repository';

import { canOpenExercise } from './exercise-access';

/** Internal grading snapshot. It is intentionally not part of the learner detail DTO. */
@Injectable()
export class GetExerciseGradingUseCase {
  constructor(
    @Inject(EXERCISE_REPOSITORY) private readonly exercises: ExerciseRepository,
    @Inject(EXERCISE_CONTENT_REPOSITORY) private readonly contents: ExerciseContentRepository,
  ) {}

  async execute(user: AuthenticatedUser, id: string) {
    // Chấm theo bản đã duyệt: chỉnh sửa chưa duyệt (giới hạn thời gian/bộ nhớ) không được lọt vào.
    const exercise = await this.exercises.findById(id, { live: true });
    // Bài đang chờ duyệt lại vẫn công khai: học viên vẫn nộp và được chấm.
    if (exercise === null || !exercise.isPublic) {
      throw new NotFound('Bài tập', id);
    }
    // Bài của khoá trả phí: biết id thôi thì chưa nộp được. Bài trong nhóm do workspace-service gác.
    if (exercise.visibility === 'course' && !(await canOpenExercise(this.exercises, user, exercise))) {
      throw new NotFound('Bài tập', id);
    }

    const content = await this.contents.findByExerciseId(id);
    if (content === null) throw new NotFound('Nội dung bài tập', id);

    return {
      id: exercise.id,
      xpReward: exercise.xpReward,
      timeLimitMs: exercise.timeLimitMs,
      memoryLimitKb: exercise.memoryLimitKb,
      content,
    };
  }
}
