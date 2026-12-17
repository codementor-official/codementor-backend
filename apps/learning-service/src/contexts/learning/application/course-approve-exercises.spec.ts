import { CourseUseCases } from './course.usecases';
import type { AuthenticatedUser } from '@codementor/platform';

// Không nạp JWT adapter (jwks-rsa kéo theo jose chỉ có ESM): chỉ cần luật sở hữu thật.
jest.mock('@codementor/platform', () => {
  const ownership = jest.requireActual('../../../../../../libs/platform/src/auth/ownership');
  return { ...ownership, ObjectStorageService: class {}, ContentAuthorLookup: class {}, PrismaService: class {} };
});

describe('CourseUseCases.moderate — bài code đi kèm', () => {
  const admin: AuthenticatedUser = {
    id: '00000000-0000-4000-8000-000000000009', externalId: 'kc', displayName: 'Admin', role: 'admin', actorType: 'human',
  };
  const lesson = (exerciseId: string | null, exerciseStatus: string | null, exerciseAuthorId: string | null) => ({
    id: `l-${exerciseId}`, title: `Bài ${exerciseId}`, type: 'exercise', exerciseId, exerciseStatus, exerciseAuthorId,
  });

  const build = (approve = jest.fn(), over: { submit?: jest.Mock; check?: jest.Mock; takedown?: jest.Mock; learners?: number; price?: object } = {}) => {
    const save = jest.fn();
    const course = { id: 'c1', createdBy: 'gv', updatedAt: new Date(), moderate: () => ({ isFail: false }), submit: over.submit, tagIds: [] };
    const useCases = new CourseUseCases(
      {
        findById: jest.fn().mockResolvedValue(course),
        findCurriculum: jest.fn().mockResolvedValue([
          { lessons: [lesson('nhap', 'draft', 'gv'), lesson('nhap', 'draft', 'gv'), lesson('roi', 'published', 'gv')] },
          { lessons: [lesson('cho', 'pending_review', 'gv'), lesson('nguoi-khac', 'draft', 'x'), lesson(null, null, null)] },
        ]),
        save,
        authorNameOf: jest.fn(),
        findBlockers: jest.fn().mockResolvedValue([{ kind: 'learner', label: 'học viên', count: over.learners ?? 0 }]),
        exclusiveExercises: jest.fn().mockResolvedValue([{ id: 'roi', title: 'Bài roi' }]),
      } as never,
      {} as never,
      { publish: jest.fn() } as never,
      { find: jest.fn().mockResolvedValue(null) } as never,
      {} as never,
      { offer: jest.fn().mockResolvedValue({ listPriceVnd: 0, pendingPriceVnd: null, ...over.price }) } as never,
      { approve, check: over.check, takedown: over.takedown } as never,
    );
    return { useCases, approve, save };
  };

  it('duyệt khoá thì duyệt bài chưa công khai của tác giả, mỗi bài một lần', async () => {
    const { useCases, approve, save } = build();
    await useCases.moderate(admin, 'c1', 'approve', null, 'Bearer t').catch(() => undefined);
    expect(approve.mock.calls).toEqual([['nhap', 'Bearer t', false], ['cho', 'Bearer t', false]]);
    expect(save).toHaveBeenCalled();
  });

  it.each([
    [{ listPriceVnd: 100000 }, true],
    // Giá đề xuất được duyệt cùng khoá, nên nó mới là giá sau lượt này.
    [{ listPriceVnd: 0, pendingPriceVnd: 100000 }, true],
    [{ listPriceVnd: 100000, pendingPriceVnd: 0 }, false],
  ])('khoá có giá thì bài code chỉ mở trong khoá: %j', async (price, courseOnly) => {
    const { useCases, approve } = build(jest.fn(), { price });
    await useCases.moderate(admin, 'c1', 'approve', null, 'Bearer t').catch(() => undefined);
    expect(approve.mock.calls.map((call) => call[2])).toEqual([courseOnly, courseOnly]);
  });

  it('một bài không duyệt được thì khoá không được duyệt, lỗi nêu tên bài', async () => {
    const { useCases, save } = build(jest.fn().mockRejectedValue(new Error('thiếu test case')));
    await expect(useCases.moderate(admin, 'c1', 'approve', null, 'Bearer t')).rejects.toThrow(/Bài nhap.*thiếu test case/);
    expect(save).not.toHaveBeenCalled();
  });

  it('gửi duyệt khoá: hỏi từng bài chưa công khai của tác giả, đưa lý do và ô chưa gắn bài vào luật khoá', async () => {
    const submit = jest.fn().mockReturnValue({ isFail: true, error: new Error('tới luật khoá học') });
    const check = jest.fn(async (id: string) => (id === 'nhap' ? 'còn thiếu đề bài' : null));
    const { useCases } = build(jest.fn(), { submit, check });
    const author = { ...admin, id: 'gv', role: 'lecturer' as const };
    await expect(useCases.submit(author, 'c1', null, 'Bearer t')).rejects.toThrow('tới luật khoá học');
    expect(check.mock.calls).toEqual([['nhap', 'Bearer t'], ['cho', 'Bearer t']]);
    expect(submit.mock.calls[0][0]).toMatchObject({
      emptyExerciseSlots: 1, lessonsMissingContent: 0, exercisesNotUsable: 1,
      exerciseProblems: ['bài code ở bài học “Bài nhap” chưa duyệt được: còn thiếu đề bài'],
    });
  });

  it.each(['archive', 'revert'] as const)('%s khoá: chỉ gỡ bài code đi kèm khi admin chọn và khoá chưa có học viên', async (decision) => {
    const takedown = jest.fn();
    const run = (over: { learners?: number }, withExercises: boolean) => {
      const { useCases, save } = build(jest.fn(), { takedown, ...over });
      return useCases.moderate(admin, 'c1', decision, 'duyệt nhầm', 'Bearer t', undefined, withExercises).then(() => save, (error: Error) => {
        // Fake thiếu dữ liệu cho `toView`: chỉ lỗi nghiệp vụ mới đáng quan tâm.
        if (error.message.includes('học viên')) throw error;
        return save;
      });
    };
    expect(await run({}, false)).toHaveBeenCalled();
    expect(takedown).not.toHaveBeenCalled();
    expect(await run({}, true)).toHaveBeenCalled();
    expect(takedown.mock.calls).toEqual([['roi', decision, 'duyệt nhầm', 'Bearer t']]);
    await expect(run({ learners: 2 }, true)).rejects.toThrow('2 học viên');
    expect(takedown).toHaveBeenCalledTimes(1);
  });

  it('từ chối khoá thì không đụng bài code', async () => {
    const { useCases, approve } = build();
    await useCases.moderate(admin, 'c1', 'reject', 'chưa đạt', 'Bearer t').catch(() => undefined);
    expect(approve).not.toHaveBeenCalled();
  });
});
