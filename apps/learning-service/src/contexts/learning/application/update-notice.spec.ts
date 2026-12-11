import { TOPICS } from '@codementor/contracts';
import type { AuthenticatedUser } from '@codementor/platform';
import { CourseUseCases } from './course.usecases';
import { RoadmapUseCases } from './roadmap.usecases';
import { UPDATE_NOTICE_BATCH } from './update-notice';

// Không nạp JWT adapter (jwks-rsa kéo theo jose chỉ có ESM): chỉ cần luật sở hữu thật.
jest.mock('@codementor/platform', () => {
  const ownership = jest.requireActual('../../../../../../libs/platform/src/auth/ownership');
  return { ...ownership, ObjectStorageService: class {}, ContentAuthorLookup: class {}, PrismaService: class {} };
});

const admin: AuthenticatedUser = {
  id: '00000000-0000-4000-8000-000000000001', externalId: 'kc-admin', displayName: 'Admin', role: 'admin', actorType: 'human',
};
const learner: AuthenticatedUser = {
  id: '00000000-0000-4000-8000-000000000002', externalId: 'kc-learner', displayName: 'HV', role: 'learner', actorType: 'human',
};

/** Thực thể giả: chỉ những gì `moderate` đọc trước và sau quyết định. */
const entity = (state: { publishedAt: Date | null; liveDuringReview: boolean; submitNote?: string | null }) => ({
  id: 'c1', slug: 'css', title: 'CSS hiện đại', createdBy: 'author', updatedAt: new Date('2026-12-01'),
  publishedAt: state.publishedAt, liveDuringReview: state.liveDuringReview, submitNote: state.submitNote ?? null,
  moderate: jest.fn().mockReturnValue({ isFail: false }),
});

describe('CourseUseCases.moderate — báo người đang học khi duyệt bản sửa', () => {
  const build = (course: ReturnType<typeof entity>, learners: string[]) => {
    const publish = jest.fn().mockResolvedValue(undefined);
    const useCases = new CourseUseCases(
      { findById: jest.fn().mockResolvedValue(course), activeLearnerExternalIds: jest.fn().mockResolvedValue(learners) } as never,
      {} as never,
      { publish } as never,
      { find: jest.fn().mockResolvedValue(null) } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    // Ghi CSDL, duyệt bài code và dựng cây không phải thứ đang kiểm.
    for (const name of ['approveExercises', 'persist', 'curriculumOf', 'announcePublished']) {
      jest.spyOn(useCases as never, name as never).mockResolvedValue([] as never);
    }
    return { useCases, publish };
  };
  const updates = (publish: jest.Mock) => publish.mock.calls.filter(([topic]) => topic === TOPICS.COURSE_UPDATED);

  it('duyệt bản sửa của khoá đang công khai: báo kèm ghi chú, chia lô người nhận', async () => {
    const learners = Array.from({ length: UPDATE_NOTICE_BATCH * 2 + 1 }, (_, i) => `kc-${i}`);
    const { useCases, publish } = build(entity({ publishedAt: new Date('2026-09-01'), liveDuringReview: true, submitNote: 'Thêm bài Grid' }), learners);
    await useCases.moderate(admin, 'c1', 'approve', null, 'Bearer x');
    const sent = updates(publish);
    expect(sent).toHaveLength(3);
    expect(sent[0][1]).toMatchObject({ courseId: 'c1', title: 'CSS hiện đại', changeNote: 'Thêm bài Grid' });
    expect(sent.flatMap(([, payload]) => payload.recipientExternalIds)).toEqual(learners);
  });

  it('lần công khai đầu không phải bản cập nhật', async () => {
    const { useCases, publish } = build(entity({ publishedAt: null, liveDuringReview: false }), ['kc-1']);
    await useCases.moderate(admin, 'c1', 'approve', null, 'Bearer x');
    expect(updates(publish)).toHaveLength(0);
  });

  it('duyệt lại sau khi hoàn tác (khoá không còn công khai) không báo cập nhật', async () => {
    const { useCases, publish } = build(entity({ publishedAt: new Date('2026-09-01'), liveDuringReview: false }), ['kc-1']);
    await useCases.moderate(admin, 'c1', 'approve', null, 'Bearer x');
    expect(updates(publish)).toHaveLength(0);
  });

  it('yêu cầu sửa bản sửa không báo người học', async () => {
    const { useCases, publish } = build(entity({ publishedAt: new Date('2026-09-01'), liveDuringReview: true }), ['kc-1']);
    await useCases.moderate(admin, 'c1', 'request_changes', 'Sửa tiêu đề', 'Bearer x');
    expect(updates(publish)).toHaveLength(0);
  });
});

describe('RoadmapUseCases.get — khoá đã gỡ không hiện với người chưa có quyền', () => {
  const roadmap = { id: 'r1', createdBy: 'author', isPublic: true, stagesRevision: false };
  const build = () => {
    const repo = {
      findById: jest.fn().mockResolvedValue(roadmap),
      listCourses: jest.fn().mockResolvedValue([{ courseId: 'all' }]),
      listVisibleCourses: jest.fn().mockResolvedValue([{ courseId: 'visible' }]),
      courseIdsByRoadmap: jest.fn().mockResolvedValue(new Map([['r1', []]])),
    };
    const useCases = new RoadmapUseCases(repo as never, {} as never, {} as never, {} as never, { offers: jest.fn().mockResolvedValue(new Map()) } as never);
    return { useCases, repo };
  };

  beforeEach(() => {
    jest.spyOn(jest.requireActual('./roadmap-view'), 'toRoadmapView').mockImplementation((...args: unknown[]) => ({ courses: args[1] }));
  });
  afterEach(() => jest.restoreAllMocks());

  it('người học nhận danh sách đã lọc theo quyền của chính họ, giá chỉ tính khoá công khai', async () => {
    const { useCases, repo } = build();
    const view = await useCases.get(learner, 'r1');
    expect(repo.listVisibleCourses).toHaveBeenCalledWith('r1', learner.id);
    expect(repo.listCourses).not.toHaveBeenCalled();
    expect(repo.courseIdsByRoadmap).toHaveBeenCalledWith(['r1'], { publishedOnly: true });
    expect(view.courses).toEqual([{ courseId: 'visible' }]);
  });

  it('admin vẫn thấy đủ khoá trong lộ trình', async () => {
    const { useCases, repo } = build();
    await useCases.get(admin, 'r1');
    expect(repo.listCourses).toHaveBeenCalledWith('r1');
    expect(repo.listVisibleCourses).not.toHaveBeenCalled();
    expect(repo.courseIdsByRoadmap).toHaveBeenCalledWith(['r1'], { publishedOnly: false });
  });
});
