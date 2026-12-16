import { SaveContentUseCase } from './save-content.usecase';

jest.mock('@codementor/platform', () => ({ canEditExercise: () => true }));

const full = {
  statement: 'đề',
  ioMode: 'function',
  signature: { functionName: 'echo', parameters: [{ name: 's', type: { kind: 'str' } }], returnType: { kind: 'str' } },
  languages: [{ id: 'python', label: 'Python', referenceSolution: 'def echo(s):\n    return s' }],
  testCases: [1, 2, 3].map((n) => ({ order: n, args: [String(n)], expected: String(n), visibility: n === 1 ? 'public' : 'hidden' })),
};

function build() {
  const exercise = {
    status: 'published', isPublic: true, stagesRevision: false, pendingContent: null as unknown,
    kind: 'code', authorId: 'u1', isLockedForReview: false, contentStored: jest.fn(), slug: { value: 's' }, updatedAt: new Date(),
    // Bài công khai: chỉnh sửa vào bản chờ duyệt — xem `Exercise.setContent`.
    setContent(content: unknown) { this.pendingContent = content; this.stagesRevision = true; },
  };
  const exercises = { findById: jest.fn().mockResolvedValue(exercise), findCourseUnderReview: jest.fn().mockResolvedValue(null), save: jest.fn() };
  const contents = { findByExerciseId: jest.fn().mockResolvedValue(full), upsert: jest.fn().mockResolvedValue('ref') };
  return { exercise, exercises, contents, useCase: new SaveContentUseCase(exercises as never, contents as never, { publish: jest.fn() } as never) };
}

describe('SaveContentUseCase — bài đang công khai (B-04)', () => {
  const user = { id: 'u1', role: 'lecturer' } as never;

  it('sửa một phần (chỉ đề bài) vẫn qua, kể cả khi DTO mang key undefined', async () => {
    const { useCase, contents, exercise, exercises } = build();
    await useCase.execute(user, 'e1', { statement: 'đề mới', languages: undefined, testCases: undefined } as never);
    // Học viên chưa thấy: Mongo đứng yên, bản đã gộp nằm trong bản chờ duyệt.
    expect(contents.upsert).not.toHaveBeenCalled();
    expect(exercise.pendingContent).toEqual({ ...full, statement: 'đề mới' });
    expect(exercises.save).toHaveBeenCalledWith(exercise);
  });

  it('tên ngôn ngữ về tên chuẩn theo id ("Python 3.11" → "Python")', async () => {
    const { useCase, exercise } = build();
    await useCase.execute(user, 'e1', {
      languages: [
        { id: 'python', label: 'Python 3.11', referenceSolution: 'print(input())' },
        { id: 'go', label: 'Go 1.22', referenceSolution: 'package main' },
      ],
    } as never);
    expect((exercise.pendingContent as { languages: { label: string }[] }).languages.map((l) => l.label)).toEqual(['Python', 'Go']);
  });

  it('ngôn ngữ lạ hoặc khai trùng thì chặn, không ghi', async () => {
    const { useCase, exercises } = build();
    await expect(
      useCase.execute(user, 'e1', { languages: [{ id: 'cobol', label: 'COBOL', referenceSolution: 'x' }] } as never),
    ).rejects.toThrow('không hỗ trợ: cobol');
    await expect(
      useCase.execute(user, 'e1', {
        languages: [
          { id: 'python', label: 'Python', referenceSolution: 'a' },
          { id: 'python', label: 'Python', referenceSolution: 'b' },
        ],
      } as never),
    ).rejects.toThrow('khai trùng: python');
    expect(exercises.save).not.toHaveBeenCalled();
  });

  it('xoá hết test case thì chặn, không ghi', async () => {
    const { useCase, contents, exercises } = build();
    await expect(useCase.execute(user, 'e1', { testCases: [] } as never)).rejects.toThrow('test case');
    expect(contents.upsert).not.toHaveBeenCalled();
    expect(exercises.save).not.toHaveBeenCalled();
  });
});
