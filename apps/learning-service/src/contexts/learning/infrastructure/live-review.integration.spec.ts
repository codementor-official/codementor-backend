jest.mock('jwks-rsa', () => ({ passportJwtSecret: jest.fn() }));
import { PrismaClient } from '@prisma/client';
import { PrismaCourseRepository } from './prisma-course.repository';
import { PrismaRoadmapRepository } from './prisma-roadmap.repository';
import { PrismaArticleRepository } from './prisma-article.repository';
import { CommerceAccessService } from '../../commerce/application/commerce-access.service';

// Opt-in, throwaway local database with migrations + seed applied (it edits seeded rows).
// Never falls back to DATABASE_URL/.env.
const url = process.env.LEARNING_TEST_DATABASE_URL;
if (url && !['localhost', '127.0.0.1'].includes(new URL(url).hostname))
  throw new Error('LEARNING_TEST_DATABASE_URL must point at a local throwaway database');
const integration = url ? describe : describe.skip;
const prisma = (url ? new PrismaClient({ datasources: { db: { url } } }) : null) as any;

integration('Bản đang công khai chờ duyệt lại (real PostgreSQL)', () => {
  afterAll(() => prisma.$disconnect());

  const base = { createdBy: null, publishedOnly: false, pendingOnly: false, limit: 50 } as any;

  it('course: live revision stays public, reads as pending_review, withdraw returns to published', async () => {
    const access = new CommerceAccessService({ db: prisma } as any);
    const repo = new PrismaCourseRepository(prisma, access);
    const [{ id }] =
      await prisma.$queryRaw`SELECT id FROM courses WHERE status='published' ORDER BY id LIMIT 1`;
    const course = (await repo.findById(id))!;
    expect(course.status).toBe('published');
    expect(course.liveDuringReview).toBe(false);
    expect(
      course.submit(
        { chapters: [{ lessonCount: 1 }], lessonsMissingContent: 0, emptyExerciseSlots: 0, exercisesNotUsable: 0, exerciseProblems: [] },
        'Đổi giá',
      ).isOk,
    ).toBe(true);
    await repo.save(course);

    const [raw] =
      await prisma.$queryRaw`SELECT status::text, review_requested_at, rejection_reason FROM courses WHERE id=${id}::uuid`;
    expect(raw.status).toBe('published');
    expect(raw.review_requested_at).not.toBeNull();

    const loaded = (await repo.findById(id))!;
    expect(loaded.status).toBe('pending_review');
    expect(loaded.liveDuringReview).toBe(true);
    expect(loaded.submitNote).toBe('Đổi giá');
    expect(loaded.removalRequested).toBe(false);

    const pending = await repo.list({ ...base, pendingOnly: true });
    const row = pending.find((r) => r.id === id)!;
    expect(row.status).toBe('pending_review');
    expect(row.liveDuringReview).toBe(true);
    expect(row.removalRequested).toBe(false);
    const byStatus = await repo.list({ ...base, excludeDraft: true, status: 'pending_review' });
    expect(byStatus.some((r) => r.id === id)).toBe(true);
    const publishedFilter = await repo.list({ ...base, excludeDraft: true, status: 'published' });
    expect(publishedFilter.some((r) => r.id === id)).toBe(false);
    const catalogue = await repo.list({ ...base, publishedOnly: true });
    expect(catalogue.find((r) => r.id === id)?.status).toBe('published');
    const summary = await repo.adminSummary();
    expect(summary.byStatus.pending_review).toBe(1);
    expect(summary.removalRequested).toBe(0);

    // Learner-facing commerce query reads the raw column.
    const offer = await access.offer('00000000-0000-0000-0000-000000000000', id);
    expect(offer).toBeTruthy();

    // Saving again keeps the original request time.
    await repo.save(loaded);
    const [again] =
      await prisma.$queryRaw`SELECT review_requested_at FROM courses WHERE id=${id}::uuid`;
    expect(again.review_requested_at.getTime()).toBe(raw.review_requested_at.getTime());

    expect(loaded.withdraw().isOk).toBe(true);
    await repo.save(loaded);
    const [after] =
      await prisma.$queryRaw`SELECT status::text, review_requested_at, rejection_reason FROM courses WHERE id=${id}::uuid`;
    expect(after).toEqual({
      status: 'published',
      review_requested_at: null,
      rejection_reason: null,
    });
  });

  it('roadmap: same encoding', async () => {
    const repo = new PrismaRoadmapRepository(prisma);
    const [{ id }] =
      await prisma.$queryRaw`SELECT id FROM roadmaps WHERE status='published' ORDER BY id LIMIT 1`;
    const roadmap = (await repo.findById(id))!;
    expect(
      roadmap.submit([{ status: 'published' }, { status: 'published' }, { status: 'published' }])
        .isOk,
    ).toBe(true);
    await repo.save(roadmap);
    const loaded = (await repo.findById(id))!;
    expect(loaded.status).toBe('pending_review');
    expect(loaded.liveDuringReview).toBe(true);
    const pending = await repo.list({ ...base, pendingOnly: true });
    expect(pending.find((r) => r.id === id)?.liveDuringReview).toBe(true);
    expect(
      (await repo.list({ ...base, publishedOnly: true })).find((r) => r.id === id)?.status,
    ).toBe('published');
    expect((await repo.adminSummary()).byStatus.pending_review).toBe(1);
    loaded.moderate('approve', null);
    await repo.save(loaded);
    const [after] =
      await prisma.$queryRaw`SELECT status::text, review_requested_at FROM roadmaps WHERE id=${id}::uuid`;
    expect(after).toEqual({ status: 'published', review_requested_at: null });
  });

  it('roadmap: edits to a published roadmap stay off the live row until approved', async () => {
    const repo = new PrismaRoadmapRepository(prisma);
    const [{ id }] =
      await prisma.$queryRaw`SELECT id FROM roadmaps WHERE status='published' ORDER BY id DESC LIMIT 1`;
    const liveTitle = (await repo.findById(id))!.title;
    const liveCourses = (await repo.listCourses(id)).map((c) => c.courseId);
    const newCourses = [...liveCourses].reverse().map((courseId) => ({ courseId, isOptional: false }));

    const roadmap = (await repo.findById(id))!;
    expect(roadmap.edit({ title: 'Tên chưa duyệt' }).isOk).toBe(true);
    roadmap.setCourses(newCourses);
    await repo.save(roadmap);

    const [raw] = await prisma.$queryRaw`SELECT title FROM roadmaps WHERE id=${id}::uuid`;
    expect(raw.title).toBe(liveTitle);
    expect((await repo.listCourses(id)).map((c) => c.courseId)).toEqual(liveCourses);
    expect((await repo.findById(id, { live: true }))!.title).toBe(liveTitle);
    expect((await repo.list({ ...base, publishedOnly: true })).find((r) => r.id === id)?.title).toBe(liveTitle);

    const working = (await repo.findById(id))!;
    expect(working.title).toBe('Tên chưa duyệt');
    expect(working.pendingCourses).toEqual(newCourses);
    expect(working.submit([{ status: 'published' }, { status: 'published' }]).isOk).toBe(true);
    await repo.save(working);
    const submitted = (await repo.findById(id))!;
    expect(submitted.status).toBe('pending_review');
    expect(submitted.title).toBe('Tên chưa duyệt');
    expect((await repo.findById(id, { live: true }))!.title).toBe(liveTitle);

    expect(submitted.moderate('approve', null).isOk).toBe(true);
    await repo.save(submitted);
    const [approved] =
      await prisma.$queryRaw`SELECT title, status::text, pending_revision FROM roadmaps WHERE id=${id}::uuid`;
    expect(approved).toEqual({ title: 'Tên chưa duyệt', status: 'published', pending_revision: null });
    expect((await repo.listCourses(id)).map((c) => c.courseId)).toEqual(newCourses.map((c) => c.courseId));
  });

  it('article: edits to a published article stay off the live row until approved', async () => {
    const repo = new PrismaArticleRepository(prisma);
    const [{ id }] =
      await prisma.$queryRaw`SELECT id FROM articles WHERE status='published' ORDER BY id DESC LIMIT 1`;
    const live = (await repo.findById(id))!;
    const liveTitle = live.title;

    expect(live.edit({ title: 'Bài chưa duyệt' }).isOk).toBe(true);
    live.setContent('<p>thân bài mới</p>');
    expect(live.stagesRevision).toBe(true);
    await repo.save(live);

    const [raw] = await prisma.$queryRaw`SELECT title FROM articles WHERE id=${id}::uuid`;
    expect(raw.title).toBe(liveTitle);
    expect((await repo.findBySlug(live.slug, { live: true }))!.title).toBe(liveTitle);
    expect((await repo.findBySlug(live.slug, { live: true }))!.pendingContentHtml).toBeNull();

    const working = (await repo.findById(id))!;
    expect(working.title).toBe('Bài chưa duyệt');
    expect(working.pendingContentHtml).toBe('<p>thân bài mới</p>');
    expect(working.submit().isOk).toBe(true);
    await repo.save(working);
    const submitted = (await repo.findById(id))!;
    expect(submitted.status).toBe('pending_review');
    expect(submitted.moderate('approve', null).isOk).toBe(true);
    expect(submitted.stagesRevision).toBe(false);
    // Use case ghi thân bài xuống Mongo trước (`persist`) — ở đây chỉ kiểm phần Postgres.
    submitted.contentStored(submitted.contentRef!);
    await repo.save(submitted);
    const [approved] =
      await prisma.$queryRaw`SELECT title, status::text, pending_revision FROM articles WHERE id=${id}::uuid`;
    expect(approved).toEqual({ title: 'Bài chưa duyệt', status: 'published', pending_revision: null });
  });

  it('article: same encoding', async () => {
    const repo = new PrismaArticleRepository(prisma);
    const [{ id }] =
      await prisma.$queryRaw`SELECT id FROM articles WHERE status='published' ORDER BY id LIMIT 1`;
    const article = (await repo.findById(id))!;
    expect(article.submit().isOk).toBe(true);
    await repo.save(article);
    const loaded = (await repo.findById(id))!;
    expect(loaded.status).toBe('pending_review');
    expect(loaded.liveDuringReview).toBe(true);
    expect((await repo.findBySlug(loaded.slug))?.liveDuringReview).toBe(true);
    expect(await repo.pendingCount()).toBe(1);
    expect((await repo.countByStatus()).pending_review).toBe(1);
    expect(
      (await repo.list({ ...base, pendingOnly: true })).find((r) => r.id === id)?.liveDuringReview,
    ).toBe(true);
    expect(
      (await repo.list({ ...base, publishedOnly: true })).find((r) => r.id === id)?.status,
    ).toBe('published');
    loaded.moderate('reject', 'Sai');
    await repo.save(loaded);
    const [after] =
      await prisma.$queryRaw`SELECT status::text, review_requested_at FROM articles WHERE id=${id}::uuid`;
    // Từ chối bản cập nhật không gỡ bài đang công khai: bản đã duyệt vẫn là thứ người đọc thấy.
    expect(after).toEqual({ status: 'published', review_requested_at: null });
  });
});
