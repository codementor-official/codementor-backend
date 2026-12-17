import { canViewExercise, type AuthenticatedUser } from '@codementor/platform';
import type { Exercise } from '../domain/model/exercise';
import type { ExerciseRepository } from '../domain/port/exercise.repository';

/** Một luật cho cả xem đề lẫn nộp bài: thiếu ở một chỗ là có đường vòng qua chỗ kia. */
export async function canOpenExercise(
  exercises: Pick<ExerciseRepository, 'hasCourseAccess'>,
  user: AuthenticatedUser,
  exercise: Exercise,
): Promise<boolean> {
  const access = {
    author_id: exercise.authorId,
    visibility: exercise.visibility,
    status: exercise.isPublic ? 'published' : exercise.status,
  };
  if (canViewExercise(user, access)) return true;
  if (exercise.visibility !== 'course' || !exercise.isPublic || !user.id) return false;
  return canViewExercise(user, access, await exercises.hasCourseAccess(exercise.id, user.id));
}
