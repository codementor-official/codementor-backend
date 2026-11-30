import { InUse } from '@codementor/kernel';
import type { AuthenticatedUser } from '@codementor/platform';
import { DeleteExerciseUseCase } from './delete-exercise.usecase';

// Không nạp JWT adapter (jwks-rsa kéo theo jose chỉ có ESM); chỉ cần luật sở hữu.
jest.mock('@codementor/platform', () => ({
  canEditExercise: (user: { id: string }, e: { author_id: string }) => user.id === e.author_id,
}));

const author = { id: 'u1', role: 'lecturer' } as unknown as AuthenticatedUser;

function setup(blockers: { kind: string; label: string; count: number }[]) {
  const exercises = {
    findById: jest.fn().mockResolvedValue({ authorId: 'u1', isDeletable: true }),
    findBlockers: jest.fn().mockResolvedValue(blockers),
    delete: jest.fn(),
  };
  const contents = { deleteByExerciseId: jest.fn() };
  return { exercises, contents, useCase: new DeleteExerciseUseCase(exercises as never, contents as never) };
}

describe('DeleteExerciseUseCase', () => {
  it('chặn bằng 409 khi bài đang được nhóm giao (CASCADE sẽ xoá âm thầm), không đụng Postgres lẫn Mongo', async () => {
    const { exercises, contents, useCase } = setup([
      { kind: 'group', label: 'nhóm học tập đã giao bài', count: 2 },
      { kind: 'submission', label: 'bài nộp của học viên', count: 0 },
    ]);
    const error = await useCase.execute(author, 'e1').catch((e) => e);
    expect(error).toBeInstanceOf(InUse);
    expect(error.message).toContain('2 nhóm học tập đã giao bài');
    expect(exercises.delete).not.toHaveBeenCalled();
    expect(contents.deleteByExerciseId).not.toHaveBeenCalled();
  });

  it('xoá cả hai kho khi không còn gì trỏ tới', async () => {
    const { exercises, contents, useCase } = setup([{ kind: 'course', label: 'khoá học', count: 0 }]);
    await useCase.execute(author, 'e1');
    expect(exercises.delete).toHaveBeenCalledWith('e1');
    expect(contents.deleteByExerciseId).toHaveBeenCalledWith('e1');
  });
});
