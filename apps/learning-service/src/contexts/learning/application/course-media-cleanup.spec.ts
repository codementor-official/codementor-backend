import { CourseUseCases } from './course.usecases';
import type { AuthenticatedUser } from '@codementor/platform';

jest.mock('@codementor/platform', () => {
  const ownership = jest.requireActual('../../../../../../libs/platform/src/auth/ownership');
  return { ...ownership, ObjectStorageService: class {}, ContentAuthorLookup: class {}, PrismaService: class {} };
});

describe('CourseUseCases — dọn thân bài và video cũ sau khi bản live đổi', () => {
  const lecturer: AuthenticatedUser = {
    id: '00000000-0000-4000-8000-000000000001', externalId: 'kc', displayName: 'GV', role: 'lecturer', actorType: 'human',
  };
  const url = (lessonId: string, file: string) => `https://cdn.example.com/public/videos/courses/c1/lessons/${lessonId}/${file}`;
  const lesson = (id: string) => ({ id, title: id, type: 'video', durationMinutes: 10, isPreview: false, isOptional: false, exerciseId: null });

  const build = (oldMedia: Record<string, string | undefined>, referenced = false) => {
    const order: string[] = [];
    const course = {
      id: 'c1', createdBy: lecturer.id, isLockedForReview: false, stagesRevision: false, updatedAt: new Date(),
      pendingCurriculum: null as unknown, pendingLessonContents: null as Record<string, unknown> | null,
      setLessonContent(lessonId: string, content: unknown) { this.pendingLessonContents = { [lessonId]: content }; },
      revisionApplied() { this.pendingLessonContents = null; this.pendingCurriculum = null; },
    };
    const contents = {
      findByLessonId: jest.fn(async (id: string) => (oldMedia[id] ? { media: { url: oldMedia[id] } } : null)),
      upsert: jest.fn().mockResolvedValue('ref'),
      deleteByLessonIds: jest.fn(async () => { order.push('mongo'); }),
      referencesMedia: jest.fn().mockResolvedValue(referenced),
    };
    const storage = {
      uploadedVideoKey: (value: string, prefix: string) => {
        const at = value.indexOf(`/public/videos/${prefix}/`);
        return at < 0 ? null : value.slice(at + 1);
      },
      deleteObject: jest.fn(async () => { order.push('s3'); }),
      publicUrl: (key: string) => key,
    };
    const courses = {
      findById: jest.fn().mockResolvedValue(course),
      findCurriculum: jest.fn().mockResolvedValue([{ id: 'ch1', lessons: [lesson('l1'), lesson('l2')] }]),
      save: jest.fn(async () => { order.push('postgres'); }),
    };
    const useCases = new CourseUseCases(courses as never, contents as never, {} as never, {} as never, storage as never, {} as never, {} as never);
    return { useCases, contents, storage, courses, order, course };
  };

  it('thay video của bài nháp: xoá video cũ trên S3 SAU khi Postgres ghi xong', async () => {
    const { useCases, storage, order } = build({ l1: url('l1', 'aa.mp4') });
    await useCases.saveLessonContent(lecturer, 'c1', 'l1', { media: { url: url('l1', 'bb.mp4') } } as never);
    expect(storage.deleteObject).toHaveBeenCalledWith('public/videos/courses/c1/lessons/l1/aa.mp4');
    expect(order).toEqual(['postgres', 's3']);
  });

  it('giữ video cũ khi thân bài khác vẫn trỏ tới nó, và không đụng video ngoài', async () => {
    const shared = build({ l1: url('l1', 'aa.mp4') }, true);
    await shared.useCases.saveLessonContent(lecturer, 'c1', 'l1', { media: { url: url('l1', 'bb.mp4') } } as never);
    expect(shared.storage.deleteObject).not.toHaveBeenCalled();

    const external = build({ l1: 'https://www.youtube.com/watch?v=1' });
    await external.useCases.saveLessonContent(lecturer, 'c1', 'l1', { media: { url: url('l1', 'bb.mp4') } } as never);
    expect(external.storage.deleteObject).not.toHaveBeenCalled();
  });

  it('bài bị xoá khỏi cây: xoá thân bài Mongo và video của nó', async () => {
    const { useCases, contents, storage, course, order } = build({ l2: url('l2', 'cc.mp4') });
    course.pendingCurriculum = [{ id: 'ch1', title: 'C', lessons: [lesson('l1')] }];
    // Gọi thẳng `persist` như lưu cây/duyệt bản sửa: phần quanh nó đã có test riêng.
    await (useCases as unknown as { persist: (c: unknown) => Promise<void> }).persist(course);
    expect(contents.deleteByLessonIds).toHaveBeenCalledWith(['l2']);
    expect(storage.deleteObject).toHaveBeenCalledWith('public/videos/courses/c1/lessons/l2/cc.mp4');
    expect(order).toEqual(['postgres', 'mongo', 's3']);
  });

  it('dọn hỏng không làm hỏng lệnh lưu', async () => {
    const { useCases, contents, courses } = build({ l1: url('l1', 'aa.mp4') });
    contents.referencesMedia.mockRejectedValue(new Error('mongo down'));
    await expect(useCases.saveLessonContent(lecturer, 'c1', 'l1', { media: { url: url('l1', 'bb.mp4') } } as never)).resolves.toBeDefined();
    expect(courses.save).toHaveBeenCalled();
  });
});
