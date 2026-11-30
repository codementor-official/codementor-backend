import { BusinessRuleViolation } from '@codementor/kernel';
import type { ExerciseRepository } from '../domain/port/exercise.repository';

/**
 * Bài gắn trong khoá đang chờ duyệt bị khoá sửa cùng khoá: admin duyệt khoá là duyệt luôn
 * bài (approveWithCourse), nên bài đổi trong lúc chờ thì thứ admin xem khác thứ học viên
 * nhận (rà soát 2026-11-30, B-08).
 */
export async function assertNotInCourseUnderReview(
  exercises: Pick<ExerciseRepository, 'findCourseUnderReview'>,
  exerciseId: string,
): Promise<void> {
  const course = await exercises.findCourseUnderReview(exerciseId);
  if (course) {
    throw new BusinessRuleViolation(
      `Bài đang nằm trong khóa học “${course}” đang chờ duyệt. Hủy gửi duyệt khóa học trước khi sửa bài.`,
    );
  }
}
