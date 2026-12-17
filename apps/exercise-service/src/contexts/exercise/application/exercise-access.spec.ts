import type { AuthenticatedUser } from '@codementor/platform';
import { Exercise } from '../domain/model/exercise';
import { Slug } from '../domain/model/slug';
import { GetExerciseGradingUseCase } from './get-exercise-grading.usecase';
import { GetExerciseUseCase } from './get-exercise.usecase';

// Không nạp JWT adapter (jwks-rsa kéo theo jose chỉ có ESM): chỉ cần luật sở hữu thật.
jest.mock('@codementor/platform', () => jest.requireActual('../../../../../../libs/platform/src/auth/ownership'));

describe('Bài code chỉ mở trong khoá trả phí', () => {
  const person = (id: string, role: AuthenticatedUser['role'] = 'learner'): AuthenticatedUser => ({
    id, externalId: id, displayName: id, role, actorType: 'human',
  });
  const build = (courseAccess: boolean, over: { courseOnly?: boolean; archived?: boolean } = {}) => {
    const exercise = Exercise.create({ id: 'e1', slug: Slug.create('bai-khoa').value, title: 'Bài', kind: 'code', difficulty: 'easy', authorId: 'gv' }).value;
    exercise.attachContent('ref');
    if (over.courseOnly !== false) exercise.restrictToCourse();
    exercise.submit();
    exercise.moderate('approve', null);
    if (over.archived) exercise.moderate('archive', 'gỡ');
    const hasCourseAccess = jest.fn().mockResolvedValue(courseAccess);
    const exercises = { findById: jest.fn().mockResolvedValue(exercise), hasCourseAccess, progressOf: jest.fn().mockResolvedValue('todo') } as never;
    const contents = { findByExerciseId: jest.fn().mockResolvedValue({ statement: 'đề' }) } as never;
    return {
      hasCourseAccess,
      view: (user: AuthenticatedUser) => new GetExerciseUseCase(exercises, contents).execute(user, 'e1'),
      grade: (user: AuthenticatedUser) => new GetExerciseGradingUseCase(exercises, contents).execute(user, 'e1'),
    };
  };

  it('chưa có quyền học khoá thì không xem được đề và không nộp được', async () => {
    const { view, grade } = build(false);
    await expect(view(person('hv'))).rejects.toThrow();
    await expect(grade(person('hv'))).rejects.toThrow();
  });

  it('có quyền học khoá, tác giả và admin thì mở được', async () => {
    const buyer = build(true);
    await expect(buyer.view(person('hv'))).resolves.toMatchObject({ visibility: 'course', status: 'published' });
    await expect(buyer.grade(person('hv'))).resolves.toMatchObject({ id: 'e1' });
    const outsider = build(false);
    await expect(outsider.view(person('gv', 'lecturer'))).resolves.toBeDefined();
    await expect(outsider.grade(person('ad', 'admin'))).resolves.toBeDefined();
    expect(outsider.hasCourseAccess).not.toHaveBeenCalled();
  });

  it('bài ở kho chung không hỏi quyền học; bài đã gỡ thì quyền học không mở lại được', async () => {
    const open = build(false, { courseOnly: false });
    await expect(open.view(person('hv'))).resolves.toBeDefined();
    await expect(open.grade(person('hv'))).resolves.toBeDefined();
    expect(open.hasCourseAccess).not.toHaveBeenCalled();
    await expect(build(true, { archived: true }).view(person('hv'))).rejects.toThrow();
  });
});
