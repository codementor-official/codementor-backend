import type { Exercise } from '../domain/model/exercise';
import type { ExerciseContent } from '../domain/model/exercise-content';
import type { ExerciseContentRepository, ExerciseRepository } from '../domain/port/exercise.repository';

/**
 * Ghi bài. Thân bài chờ ghi chỉ xuống Mongo khi bài không còn giữ bản chờ duyệt (bản nháp, hoặc
 * vừa được duyệt / rời công khai); còn không nó nằm trong `pending_revision`. Document trước,
 * `content_ref` sau — xem `SaveContentUseCase`.
 */
export async function persistExercise(
  exercises: ExerciseRepository,
  contents: ExerciseContentRepository,
  exercise: Exercise,
): Promise<void> {
  const content = exercise.pendingContent;
  if (!exercise.stagesRevision && content !== null) {
    exercise.contentStored(await contents.upsert(exercise.id, exercise.kind, content));
  }
  await exercises.save(exercise);
}

/** Thân bài của bản làm việc: bản chờ duyệt nếu có, không thì bản trong Mongo. */
export async function workingContent(
  contents: ExerciseContentRepository,
  exercise: Exercise,
): Promise<ExerciseContent | null> {
  return exercise.pendingContent ?? contents.findByExerciseId(exercise.id);
}
