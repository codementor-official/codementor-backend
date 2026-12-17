import { Inject, Injectable } from '@nestjs/common';
import { NotFound } from '@codementor/kernel';
import type { AuthenticatedUser } from '@codementor/platform';
import {
  EXERCISE_CONTENT_REPOSITORY,
  EXERCISE_REPOSITORY,
  type ExerciseContentRepository,
  type ExerciseRepository,
} from '../domain/port/exercise.repository';
import { toExerciseView, toLearnerExerciseContent, type ExerciseView } from './exercise-view';
import { canOpenExercise } from './exercise-access';
import { workingContent } from './persist-exercise';

@Injectable()
export class GetExerciseUseCase {
  constructor(
    @Inject(EXERCISE_REPOSITORY) private readonly exercises: ExerciseRepository,
    @Inject(EXERCISE_CONTENT_REPOSITORY) private readonly contents: ExerciseContentRepository,
  ) {}

  async execute(
    user: AuthenticatedUser,
    id: string,
    options: { revision?: boolean } = {},
  ): Promise<ExerciseView> {
    let exercise = await this.exercises.findById(id);
    if (exercise === null) throw new NotFound('Bài tập', id);
    const canSeeGradingContent = user.role === 'admin' || exercise.authorId === user.id;
    // Mặc định là bản học viên đang làm — kể cả với tác giả/admin. Bản chưa duyệt chỉ hiện khi
    // studio/hàng chờ xin (`revision`).
    if (exercise.stagesRevision && !(canSeeGradingContent && options.revision === true)) {
      exercise = (await this.exercises.findById(id, { live: true }))!;
    }

    // 404 chứ không 403 khi không được xem: trả 403 là xác nhận bài đó tồn tại.
    if (!(await canOpenExercise(this.exercises, user, exercise))) throw new NotFound('Bài tập', id);

    const content = await workingContent(this.contents, exercise);

    const view = toExerciseView(
      exercise,
      content && !canSeeGradingContent ? toLearnerExerciseContent(content) : content,
    );
    if (user.id) view.viewerProgress = await this.exercises.progressOf(id, user.id);
    // Người học không thấy quy trình duyệt: bài đang sống là `published`, ghi chú của tác giả
    // và lý do duyệt không rời khỏi studio.
    if (!canSeeGradingContent && exercise.isPublic) {
      Object.assign(view, { status: 'published', liveDuringReview: false, hasPendingRevision: false, revisionFeedback: null, rejectionReason: null, submitNote: null });
    }
    return view;
  }
}
