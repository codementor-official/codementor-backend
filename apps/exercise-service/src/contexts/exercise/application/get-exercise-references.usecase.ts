import { Inject, Injectable } from '@nestjs/common';
import { activeBlockers, NotFound, type UsageBlocker } from '@codementor/kernel';
import { canViewExercise, type AuthenticatedUser } from '@codementor/platform';
import {
  EXERCISE_REPOSITORY,
  type ExerciseRepository,
} from '../domain/port/exercise.repository';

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

    if (!canViewExercise(user, { author_id: exercise.authorId, visibility: exercise.visibility, status: exercise.isPublic ? 'published' : exercise.status })) {
      throw new NotFound('Bài tập', id);
    }

    const [courses, blockers] = await Promise.all([
      this.exercises.findReferencingCourses(id, user.role === 'admin' ? null : (user.id ?? '00000000-0000-0000-0000-000000000000')),
      this.exercises.findBlockers(id),
    ]);
    return { courses, blockers: activeBlockers(blockers) };
  }
}
