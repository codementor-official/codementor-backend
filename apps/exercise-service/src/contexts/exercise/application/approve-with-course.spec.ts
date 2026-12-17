import { ModerateExerciseUseCase } from './moderate-exercise.usecase';
import { Exercise } from '../domain/model/exercise';
import { Slug } from '../domain/model/slug';
import type { AuthenticatedUser } from '@codementor/platform';

// Không nạp JWT adapter (jwks-rsa kéo theo jose chỉ có ESM).
jest.mock('@codementor/platform', () => ({
  ...jest.requireActual('../../../../../../libs/platform/src/auth/ownership'),
  ContentAuthorLookup: class {},
}));

describe('ModerateExerciseUseCase.approveWithCourse', () => {
  const admin: AuthenticatedUser = {
    id: '00000000-0000-4000-8000-000000000009', externalId: 'kc', displayName: 'Admin', role: 'admin', actorType: 'human',
  };
  const full = {
    statement: 'đề bài',
    ioMode: 'function',
    signature: { functionName: 'echo', parameters: [{ name: 's', type: { kind: 'str' } }], returnType: { kind: 'str' } },
    languages: [{ id: 'python', label: 'Python', referenceSolution: 'x' }],
    testCases: [
      { order: 1, args: ['a'], expected: 'b', visibility: 'public' },
      { order: 2, args: ['c'], expected: 'd', visibility: 'hidden' },
      { order: 3, args: ['e'], expected: 'f', visibility: 'hidden' },
    ],
  };

  const draft = () => {
    const slug = Slug.create('bai-trong-khoa').value;
    const exercise = Exercise.create({ id: 'e1', slug, title: 'Bài trong khoá', kind: 'code', difficulty: 'easy', authorId: 'u1' }).value;
    exercise.attachContent('ref');
    return exercise;
  };

  const build = (exercise: Exercise, content: unknown = full) => {
    const save = jest.fn();
    const publish = jest.fn();
    const useCase = new ModerateExerciseUseCase(
      { findById: jest.fn().mockResolvedValue(exercise), save } as never,
      { publish } as never,
      { find: jest.fn().mockResolvedValue(null) } as never,
      { findByExerciseId: jest.fn().mockResolvedValue(content) } as never,
    );
    return { useCase, save, publish };
  };

  it('bài nháp đủ nội dung thì được công khai', async () => {
    const exercise = draft();
    const { useCase, save } = build(exercise);
    await useCase.approveWithCourse(admin, 'e1');
    expect(exercise.status).toBe('published');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('khoá trả phí: bài mới chỉ mở trong khoá và không báo "có bài mới"; bài từng ở kho chung thì giữ nguyên', async () => {
    const exercise = draft();
    const first = build(exercise);
    await first.useCase.approveWithCourse(admin, 'e1', true);
    expect([exercise.status, exercise.visibility]).toEqual(['published', 'course']);
    expect(first.publish).not.toHaveBeenCalled();

    const known = draft();
    known.submit();
    known.moderate('approve', null);
    known.moderate('archive', 'sửa lại');
    known.moderate('restore', null);
    await build(known).useCase.approveWithCourse(admin, 'e1', true);
    expect([known.status, known.visibility]).toEqual(['published', 'public']);
  });

  it('bài admin đã TỪ CHỐI thì không tự công khai theo khoá (B-07)', async () => {
    const exercise = draft();
    exercise.submit();
    exercise.moderate('reject', 'sai đề');
    const { useCase, save } = build(exercise);
    await expect(useCase.approveWithCourse(admin, 'e1')).rejects.toThrow('đã bị từ chối');
    expect(exercise.status).toBe('rejected');
    expect(save).not.toHaveBeenCalled();
  });

  it('bài thiếu test case thì từ chối, không lưu', async () => {
    const exercise = draft();
    const { useCase, save } = build(exercise, { ...full, testCases: [] });
    await expect(useCase.approveWithCourse(admin, 'e1')).rejects.toThrow('test case');
    expect(save).not.toHaveBeenCalled();
  });

  it('bài đã công khai thì bỏ qua', async () => {
    const exercise = draft();
    exercise.submit();
    exercise.moderate('approve', null);
    const { useCase, save } = build(exercise);
    await useCase.approveWithCourse(admin, 'e1');
    expect(save).not.toHaveBeenCalled();
  });

  it('bài đã bị gỡ thì không tự bật lại', async () => {
    const exercise = draft();
    exercise.submit();
    exercise.moderate('approve', null);
    exercise.moderate('archive', 'vi phạm');
    const { useCase, save } = build(exercise);
    await expect(useCase.approveWithCourse(admin, 'e1')).rejects.toThrow('đã bị gỡ');
    expect(save).not.toHaveBeenCalled();
  });

  it('giảng viên hỏi trước khi gửi khoá: nêu lý do bài chưa duyệt kèm được, không đổi gì', async () => {
    const author: AuthenticatedUser = { ...admin, id: 'u1', role: 'lecturer' };
    const ready = build(draft());
    await expect(ready.useCase.checkWithCourse(author, 'e1')).resolves.toEqual({ reason: null });
    expect(ready.save).not.toHaveBeenCalled();
    await expect(build(draft(), {}).useCase.checkWithCourse(author, 'e1')).resolves.toEqual({ reason: expect.stringContaining('đề bài') });
    const rejected = draft();
    rejected.submit();
    rejected.moderate('reject', 'sai đề');
    await expect(build(rejected).useCase.checkWithCourse(author, 'e1')).resolves.toEqual({ reason: expect.stringContaining('đã bị từ chối') });
    await expect(ready.useCase.checkWithCourse({ ...author, id: 'u2' }, 'e1')).rejects.toThrow();
  });

  it('chỉ admin', async () => {
    const { useCase } = build(draft());
    await expect(useCase.approveWithCourse({ ...admin, role: 'lecturer' }, 'e1')).rejects.toThrow();
  });
});

describe('ModerateExerciseUseCase — thông báo "có bài mới"', () => {
  const admin: AuthenticatedUser = {
    id: '00000000-0000-4000-8000-000000000009', externalId: 'kc', displayName: 'Admin', role: 'admin', actorType: 'human',
  };
  const run = async (prepare: (exercise: Exercise) => void) => {
    const exercise = Exercise.create({ id: 'e1', slug: Slug.create('bai-moi').value, title: 'Bài mới', kind: 'code', difficulty: 'easy', authorId: 'u1' }).value;
    exercise.attachContent('ref');
    prepare(exercise);
    const publish = jest.fn();
    await new ModerateExerciseUseCase(
      { findById: jest.fn().mockResolvedValue(exercise), save: jest.fn() } as never,
      { publish } as never,
      { find: jest.fn().mockResolvedValue(null) } as never,
      { findByExerciseId: jest.fn() } as never,
    ).execute(admin, 'e1', 'approve', null);
    return publish.mock.calls.map(([topic]) => topic as string).filter((topic) => topic.includes('published'));
  };

  it('chỉ phát ở lần công khai đầu', async () => {
    expect(await run((e) => e.submit())).toHaveLength(1);
  });

  it('không phát khi duyệt bản cập nhật hay duyệt lại sau khi bị trả về', async () => {
    const approvedOnce = (e: Exercise) => { e.submit(); e.moderate('approve', null); };
    expect(await run((e) => { approvedOnce(e); e.submit('sửa'); })).toHaveLength(0);
    expect(await run((e) => { approvedOnce(e); e.submit('sửa'); e.moderate('reject', 'thiếu'); e.submit('đã sửa'); })).toHaveLength(0);
  });
});
