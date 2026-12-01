import { SaveContentUseCase } from './save-content.usecase';

jest.mock('@codementor/platform', () => ({ canEditExercise: () => true }));

const full = {
  statement: 'đề',
  languages: [{ id: 'python', label: 'Python', referenceSolution: 'print(input())' }],
  testCases: [1, 2, 3].map((n) => ({ order: n, input: String(n), expected: String(n), visibility: n === 1 ? 'public' : 'hidden' })),
};

function build() {
  const exercise = { status: 'published', kind: 'code', authorId: 'u1', isLockedForReview: false, attachContent: jest.fn(), slug: { value: 's' }, updatedAt: new Date() };
  const exercises = { findById: jest.fn().mockResolvedValue(exercise), findCourseUnderReview: jest.fn().mockResolvedValue(null), save: jest.fn() };
  const contents = { findByExerciseId: jest.fn().mockResolvedValue(full), upsert: jest.fn().mockResolvedValue('ref') };
  return { contents, useCase: new SaveContentUseCase(exercises as never, contents as never, { publish: jest.fn() } as never) };
}

describe('SaveContentUseCase — bài đang công khai (B-04)', () => {
  const user = { id: 'u1', role: 'lecturer' } as never;

  it('sửa một phần (chỉ đề bài) vẫn qua, kể cả khi DTO mang key undefined', async () => {
    const { useCase, contents } = build();
    await useCase.execute(user, 'e1', { statement: 'đề mới', languages: undefined, testCases: undefined } as never);
    expect(contents.upsert).toHaveBeenCalled();
  });

  it('xoá hết test case thì chặn, không ghi', async () => {
    const { useCase, contents } = build();
    await expect(useCase.execute(user, 'e1', { testCases: [] } as never)).rejects.toThrow('test case');
    expect(contents.upsert).not.toHaveBeenCalled();
  });
});
