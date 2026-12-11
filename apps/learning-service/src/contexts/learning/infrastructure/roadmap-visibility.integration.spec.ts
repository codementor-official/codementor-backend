jest.mock('jwks-rsa', () => ({ passportJwtSecret: jest.fn() }));
import { PrismaClient } from '@prisma/client';
import { PrismaRoadmapRepository } from './prisma-roadmap.repository';
import { PrismaEnrollmentRepository } from './prisma-enrollment.repository';

// Opt-in, throwaway local database with codementor-infra migrations (incl. 0062) + seed applied.
// Same guard as live-review.integration.spec.ts: never touches DATABASE_URL/.env.
const url = process.env.LEARNING_TEST_DATABASE_URL;
if (url && !['localhost', '127.0.0.1'].includes(new URL(url).hostname))
  throw new Error('LEARNING_TEST_DATABASE_URL must point at a local throwaway database');
const integration = url ? describe : describe.skip;
const prisma = (url ? new PrismaClient({ datasources: { db: { url } } }) : null) as any;

integration('Khoá đã gỡ trong lộ trình đang công khai (real PostgreSQL)', () => {
  const roadmapId = 'b0000000-0000-4000-8000-000000000002';
  let learner: string;
  let stranger: string;
  let courses: string[];

  beforeAll(async () => {
    const users = await prisma.$queryRaw`SELECT id FROM users ORDER BY id LIMIT 2`;
    [learner, stranger] = users.map((u: { id: string }) => u.id);
    const rows = await prisma.$queryRaw`
      SELECT course_id FROM roadmap_courses WHERE roadmap_id = ${roadmapId}::uuid ORDER BY position`;
    courses = rows.map((r: { course_id: string }) => r.course_id);
  });
  afterAll(() => prisma.$disconnect());

  // Mỗi test chạy trong transaction rồi rollback: seed dùng chung không bị sửa.
  const inRollback = async (body: (tx: any) => Promise<void>) => {
    await prisma
      .$transaction(async (tx: any) => {
        await body(tx);
        throw new Error('rollback');
      })
      .catch((error: Error) => {
        if (error.message !== 'rollback') throw error;
      });
  };

  it('người chưa có quyền không thấy khoá đã gỡ; người đang học vẫn thấy, thứ tự đánh lại', async () => {
    await inRollback(async (tx) => {
      const taken = courses[courses.length - 1];
      await tx.$executeRaw`DELETE FROM course_enrollments WHERE user_id IN (${learner}::uuid, ${stranger}::uuid)`;
      await tx.$executeRaw`DELETE FROM course_access_grants WHERE user_id IN (${learner}::uuid, ${stranger}::uuid)`;
      await tx.$executeRaw`
        INSERT INTO course_enrollments (user_id, course_id, status) VALUES (${learner}::uuid, ${taken}::uuid, 'active')`;
      await tx.$executeRaw`UPDATE courses SET status = 'archived' WHERE id = ${taken}::uuid`;

      const repo = new PrismaRoadmapRepository(tx);
      const forStranger = await repo.listVisibleCourses(roadmapId, stranger);
      expect(forStranger.map((c) => c.courseId)).toEqual(courses.slice(0, -1));
      expect(forStranger.map((c) => c.position)).toEqual(courses.slice(0, -1).map((_, i) => i + 1));
      expect((await repo.listVisibleCourses(roadmapId, null)).length).toBe(courses.length - 1);

      const forLearner = await repo.listVisibleCourses(roadmapId, learner);
      expect(forLearner.map((c) => c.courseId)).toEqual(courses);
      expect(forLearner[forLearner.length - 1].status).toBe('archived');

      const progress = new PrismaEnrollmentRepository(tx);
      expect((await progress.findRoadmapProgress(stranger, roadmapId)).map((c) => c.courseId)).toEqual(courses.slice(0, -1));
      expect((await progress.findRoadmapProgress(learner, roadmapId)).map((c) => c.courseId)).toEqual(courses);

      const priced = await repo.courseIdsByRoadmap([roadmapId], { publishedOnly: true });
      expect(priced.get(roadmapId)).toEqual(courses.slice(0, -1));
    });
  });
});
