import { CourseUseCases } from './course.usecases';
import type { AuthenticatedUser } from '@codementor/platform';

// Không nạp JWT adapter (jwks-rsa kéo theo jose chỉ có ESM): chỉ cần luật sở hữu thật.
jest.mock('@codementor/platform', () => {
  const ownership = jest.requireActual('../../../../../../libs/platform/src/auth/ownership');
  return { ...ownership, ObjectStorageService: class {}, ContentAuthorLookup: class {}, PrismaService: class {} };
});

describe('CourseUseCases.get — khoá rời published không đuổi người đang học (D-03, B-03, C-06)', () => {
  const learner: AuthenticatedUser = {
    id: '00000000-0000-4000-8000-000000000002', externalId: 'kc', displayName: 'HV', role: 'learner', actorType: 'human',
  };

  const build = (status: string, hasAccess: boolean) =>
    new CourseUseCases(
      {
        findById: jest.fn().mockResolvedValue({ id: 'c1', status, createdBy: 'someone-else', props: {} }),
        findCurriculum: jest.fn().mockResolvedValue([]),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        hasAccess: jest.fn().mockResolvedValue(hasAccess),
        offer: jest.fn().mockRejectedValue(new Error('qua được kiểm quyền')),
      } as never,
      {} as never,
    );

  it.each(['archived', 'pending_review', 'draft'])('người đã ghi danh/đã mua vẫn mở được khoá %s', async (status) => {
    await expect(build(status, true).get(learner, 'c1')).rejects.toThrow('qua được kiểm quyền');
  });

  it('người chưa từng ghi danh vẫn nhận 404 với khoá không công khai', async () => {
    await expect(build('archived', false).get(learner, 'c1')).rejects.toThrow('Không tìm thấy Khóa học');
  });
});
