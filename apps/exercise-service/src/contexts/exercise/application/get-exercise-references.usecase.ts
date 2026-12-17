import { Inject, Injectable } from '@nestjs/common';
import { activeBlockers, NotFound, type UsageBlocker } from '@codementor/kernel';
import type { AuthenticatedUser } from '@codementor/platform';
import {
  EXERCISE_REPOSITORY,
  type ExerciseRepository,
} from '../domain/port/exercise.repository';
import { canOpenExercise } from './exercise-access';

@Injectable()
export class GetExerciseReferencesUseCase {
  constructor(
    @Inject(EXERCISE_REPOSITORY) private readonly exercises: ExerciseRepository,
  ) {}

  async execute(
    user: AuthenticatedUser,
    id: string,
  ): Promise<{ courses: { id: string; title: string; slug: string }[]; blockers: UsageBlocker[] }> {
    const exercise = await this.exercises.findById(id);
    if (exercise === null) throw new NotFound('Bài tập', id);

    if (!(await canOpenExercise(this.exercises, user, exercise))) {
      throw new NotFound('Bài tập', id);
    }

    const [courses, blockers] = await Promise.all([
      this.exercises.findReferencingCourses(id, user.role === 'admin' ? null : (user.id ?? '00000000-0000-0000-0000-000000000000')),
      this.exercises.findBlockers(id),
    ]);
    return { courses, blockers: activeBlockers(blockers) };
  }
}
