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
        { chapters: [{ lessonCount: 1 }], lessonsMissingContent: 0, exercisesNotUsable: 0 },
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
    expect(after).toEqual({ status: 'rejected', review_requested_at: null });
  });
});
