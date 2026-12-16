jest.mock('jwks-rsa', () => ({ passportJwtSecret: jest.fn() }));
import { PrismaClient } from '@prisma/client';
import { PrismaExerciseRepository } from './prisma-exercise.repository';

// Opt-in, throwaway local database with migrations + seed applied (it edits seeded rows).
// Never falls back to DATABASE_URL/.env. Same variable as learning-service's live-review spec.
const url = process.env.LEARNING_TEST_DATABASE_URL;
if (url && !['localhost', '127.0.0.1'].includes(new URL(url).hostname))
  throw new Error('LEARNING_TEST_DATABASE_URL must point at a local throwaway database');
const integration = url ? describe : describe.skip;
const prisma = (url ? new PrismaClient({ datasources: { db: { url } } }) : null) as any;

integration('Bài code công khai: chỉnh sửa chờ duyệt (real PostgreSQL)', () => {
  afterAll(() => prisma.$disconnect());

  it('metadata and content stay off the live row until approved', async () => {
    const repo = new PrismaExerciseRepository(prisma);
    const [{ id }] =
      await prisma.$queryRaw`SELECT id FROM exercises WHERE status='published' AND content_ref IS NOT NULL ORDER BY id DESC LIMIT 1`;
    const exercise = (await repo.findById(id))!;
    const live = { title: exercise.title, timeLimitMs: exercise.timeLimitMs };

    expect(exercise.editMetadata({ title: 'Bài chưa duyệt', timeLimitMs: 1234 }).isOk).toBe(true);
    exercise.setContent({ statement: 'mới' } as any);
    expect(exercise.stagesRevision).toBe(true);
    await repo.save(exercise);

    const [raw] = await prisma.$queryRaw`SELECT title, time_limit_ms FROM exercises WHERE id=${id}::uuid`;
    expect(raw).toEqual({ title: live.title, time_limit_ms: live.timeLimitMs });
    const liveRead = (await repo.findById(id, { live: true }))!;
    expect(liveRead.timeLimitMs).toBe(live.timeLimitMs);
    expect(liveRead.pendingContent).toBeNull();

    const working = (await repo.findById(id))!;
    expect(working.title).toBe('Bài chưa duyệt');
    expect(working.timeLimitMs).toBe(1234);
    expect(working.pendingContent).toEqual({ statement: 'mới' });
    expect(working.submit('sửa đề').isOk).toBe(true);
    await repo.save(working);
    expect((await repo.findById(id, { live: true }))!.title).toBe(live.title);

    const submitted = (await repo.findById(id))!;
    expect(submitted.moderate('approve', null).isOk).toBe(true);
    // Use case ghi thân bài xuống Mongo trước (`persistExercise`) — ở đây chỉ kiểm Postgres.
    submitted.contentStored(submitted.contentRef!);
    await repo.save(submitted);
    const [approved] =
      await prisma.$queryRaw`SELECT title, time_limit_ms, status::text, pending_revision FROM exercises WHERE id=${id}::uuid`;
    expect(approved).toEqual({ title: 'Bài chưa duyệt', time_limit_ms: 1234, status: 'published', pending_revision: null });
  });

  it('a course under review whose revision only changes meta (curriculum: null) does not break the lock check', async () => {
    const rollback = new Error('rollback');
    await expect(
      prisma.$transaction(async (tx: any) => {
        await tx.$executeRaw`
          UPDATE courses SET review_requested_at = now(),
                 pending_revision = '{"meta": {}, "curriculum": null}'::jsonb
          WHERE id = (SELECT id FROM courses ORDER BY id LIMIT 1)`;
        const repo = new PrismaExerciseRepository(tx);
        await expect(repo.findCourseUnderReview('00000000-0000-0000-0000-000000000000')).resolves.toBeNull();
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
