import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, containsPattern, mapDatabaseError } from '@codementor/platform';
import { Article } from '../domain/model/article';
import type { ContentStatus } from '../domain/model/roadmap';
import type {
  ArticleListFilter,
  ArticleListItem,
  ArticleRepository,
} from '../domain/port/article.repository';

interface ArticleRow {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
  takeaway: string | null;
  cover_image_url: string | null;
  author_id: string | null;
  tag_id: string | null;
  read_minutes: number | null;
  status: string;
  content_ref: string | null;
  rejection_reason: string | null;
  live_during_review: boolean;
  edited_since_review: boolean;
  published_at: Date | null;
  created_at: Date;
  updated_at: Date;
  pending_revision?: PendingRevision | null;
  revision_feedback?: string | null;
}

/** Bản làm việc của tác giả trên một bài đang công khai — cột `pending_revision`. */
interface PendingRevision {
  title: string;
  excerpt: string | null;
  takeaway: string | null;
  coverImageUrl: string | null;
  tagId: string | null;
  readMinutes: number | null;
  /** Thân bài mới chưa ghi vào Mongo; `null` = không đổi. */
  contentHtml: string | null;
}

/**
 * Bài viết đang công khai mà gửi duyệt lại được lưu là `published` + `review_requested_at`: mọi
 * truy vấn phía người đọc (lọc `status = 'published'`, rải ở nhiều service) vẫn thấy nó. Studio
 * và hàng chờ duyệt đọc nó là `pending_review` qua biểu thức này.
 */
const WORKFLOW_STATUS = Prisma.sql`(CASE WHEN a.review_requested_at IS NULL THEN a.status::text ELSE 'pending_review' END)`;

@Injectable()
export class PrismaArticleRepository implements ArticleRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findById(id: string, options: { live?: boolean } = {}): Promise<Article | null> {
    const rows = await this.prisma.$queryRaw<ArticleRow[]>`
      SELECT id, slug::text AS slug, title, excerpt, takeaway, cover_image_url, author_id, tag_id,
             read_minutes, ${WORKFLOW_STATUS} AS status, (review_requested_at IS NOT NULL) AS live_during_review, edited_since_review,
             content_ref, rejection_reason,
             published_at, created_at, updated_at, pending_revision, revision_feedback
      FROM articles a WHERE id = ${id}::uuid LIMIT 1`;
    return rows[0] ? toEntity(rows[0], options.live) : null;
  }

  async findBySlug(slug: string, options: { live?: boolean } = {}): Promise<Article | null> {
    const rows = await this.prisma.$queryRaw<ArticleRow[]>`
      SELECT id, slug::text AS slug, title, excerpt, takeaway, cover_image_url, author_id, tag_id,
             read_minutes, ${WORKFLOW_STATUS} AS status, (review_requested_at IS NOT NULL) AS live_during_review, edited_since_review,
             content_ref, rejection_reason,
             published_at, created_at, updated_at, pending_revision, revision_feedback
      FROM articles a WHERE slug = ${slug}::citext LIMIT 1`;
    return rows[0] ? toEntity(rows[0], options.live) : null;
  }

  async existsBySlug(slug: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ one: number }[]>`
      SELECT 1 AS one FROM articles WHERE slug = ${slug}::citext LIMIT 1`;
    return rows.length > 0;
  }

  async list(filter: ArticleListFilter): Promise<ArticleListItem[]> {
    const where: Prisma.Sql[] = [];
    if (filter.publishedOnly) where.push(Prisma.sql`a.status = 'published'`);
    if (filter.pendingOnly) where.push(Prisma.sql`${WORKFLOW_STATUS} = 'pending_review'`);
    // Bản sửa của nội dung đang công khai bị trả về vẫn để `status` = published (bản đã duyệt còn
    // công khai); khay "Đã từ chối" của admin phải thấy nó, nếu không quyết định đó biến mất.
    if (filter.status === 'changes_requested') {
      where.push(Prisma.sql`(${WORKFLOW_STATUS} = 'changes_requested' OR (a.review_requested_at IS NULL AND a.revision_feedback IS NOT NULL))`);
    } else if (filter.status) where.push(Prisma.sql`${WORKFLOW_STATUS} = ${filter.status}`);
    if (filter.authorId) where.push(Prisma.sql`a.author_id = ${filter.authorId}::uuid`);
    if (filter.tag) where.push(Prisma.sql`t.name = ${filter.tag}`);
    if (filter.q?.trim()) {
      const term = containsPattern(filter.q.toLowerCase());
      // Có cả `excerpt`: người đọc tìm theo khái niệm, mà khái niệm thường nằm ở câu tóm
      // tắt chứ không ở tiêu đề — "realtime" mô tả đúng bài WebSocket nhưng không phải là
      // một từ trong tên bài đó.
      where.push(
        Prisma.sql`(lower(a.title) LIKE ${term} OR lower(a.excerpt) LIKE ${term} OR a.slug::text ILIKE ${term})`,
      );
    }
    if (filter.cursor) {
      where.push(
        Prisma.sql`(a.updated_at, a.id) < (${filter.cursor.updatedAt}::timestamptz, ${filter.cursor.id}::uuid)`,
      );
    }
    const clause =
      where.length > 0 ? Prisma.sql`WHERE ${Prisma.join(where, ' AND ')}` : Prisma.empty;

    return this.prisma.$queryRaw<ArticleListItem[]>`
      SELECT a.id, a.slug::text AS slug,
             -- Studio/hàng chờ thấy tên và ảnh của bản đang sửa; danh mục công khai thì không.
             ${filter.publishedOnly ? Prisma.sql`a.title` : Prisma.sql`COALESCE(a.pending_revision->>'title', a.title)`} AS title,
             a.excerpt,
             ${filter.publishedOnly ? Prisma.sql`a.status::text` : WORKFLOW_STATUS} AS status,
             -- Danh mục công khai không lộ quy trình duyệt.
             ${filter.publishedOnly ? Prisma.sql`false` : Prisma.sql`(a.review_requested_at IS NOT NULL)`} AS "liveDuringReview",
             ${filter.publishedOnly ? Prisma.sql`false` : Prisma.sql`a.edited_since_review`} AS "editedSinceReview",
             ${filter.publishedOnly ? Prisma.sql`a.cover_image_url` : Prisma.sql`CASE WHEN a.pending_revision IS NULL THEN a.cover_image_url ELSE a.pending_revision->>'coverImageUrl' END`} AS "coverImageUrl",
             a.read_minutes AS "readMinutes", a.author_id AS "authorId",
             u.display_name AS "authorName", (a.status = 'published' AND a.review_requested_at IS NULL AND a.rejection_reason IS NOT NULL) AS "removalRequested",
             (a.review_requested_at IS NULL AND a.revision_feedback IS NOT NULL) AS "revisionReturned",
             t.name AS "tagName",
             a.published_at AS "publishedAt", a.created_at AS "createdAt",
             a.updated_at AS "updatedAt", a.rejection_reason AS "rejectionReason"
      FROM articles a
      LEFT JOIN users u ON u.id = a.author_id
      LEFT JOIN tags t ON t.id = a.tag_id
      ${clause}
      ORDER BY a.updated_at DESC, a.id DESC
      LIMIT ${filter.limit + 1}`;
  }

  async pendingCount(): Promise<number> {
    const rows = await this.prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) AS count FROM articles a WHERE ${WORKFLOW_STATUS} = 'pending_review'`;
    return Number(rows[0]?.count ?? 0);
  }

  async publishedTags(): Promise<{ name: string; count: number }[]> {
    const rows = await this.prisma.$queryRaw<{ name: string; count: bigint }[]>`
      SELECT t.name, count(*) AS count
      FROM articles a JOIN tags t ON t.id = a.tag_id
      WHERE a.status = 'published'
      GROUP BY t.name ORDER BY count(*) DESC, t.name`;
    return rows.map((row) => ({ name: row.name, count: Number(row.count) }));
  }

  async describe(
    articleId: string,
  ): Promise<{ authorName: string | null; tagName: string | null }> {
    const rows = await this.prisma.$queryRaw<
      { authorName: string | null; tagName: string | null }[]
    >`
      SELECT u.display_name AS "authorName", t.name AS "tagName"
      FROM articles a
      LEFT JOIN users u ON u.id = a.author_id
      LEFT JOIN tags t ON t.id = a.tag_id
      WHERE a.id = ${articleId}::uuid`;
    return rows[0] ?? { authorName: null, tagName: null };
  }

  async save(article: Article): Promise<void> {
    try {
      if (article.stagesRevision) {
        // Bài công khai có chỉnh sửa chưa duyệt: cột nội dung là thứ người đọc đang thấy nên
        // đứng yên; bản làm việc nằm trong `pending_revision`. Xem `PrismaRoadmapRepository.save`.
        const revision: PendingRevision = {
          title: article.title,
          excerpt: article.excerpt,
          takeaway: article.takeaway,
          coverImageUrl: article.coverImageUrl,
          tagId: article.tagId,
          readMinutes: article.readMinutes,
          contentHtml: article.pendingContentHtml,
        };
        await this.prisma.$executeRaw`
          UPDATE articles SET
            status              = ${article.liveDuringReview ? 'published' : article.status}::content_status,
            rejection_reason    = ${article.rejectionReason},
            published_at        = ${article.publishedAt},
            review_requested_at = CASE WHEN ${article.liveDuringReview}::boolean THEN COALESCE(articles.review_requested_at, now()) END,
            edited_since_review = ${article.editedSinceReview},
            pending_revision    = ${JSON.stringify(revision)}::jsonb,
            revision_feedback   = ${article.revisionFeedback},
            updated_at          = ${article.updatedAt}
          WHERE id = ${article.id}::uuid`;
        return;
      }
      // `created_at` chỉ đặt lúc chèn: UPDATE ghi đè nó sẽ làm mất ngày tạo thật.
      await this.prisma.$executeRaw`
        INSERT INTO articles (id, slug, title, excerpt, takeaway, cover_image_url, author_id, tag_id,
                              read_minutes, status, content_ref, rejection_reason,
                              published_at, created_at, updated_at, review_requested_at, edited_since_review)
        VALUES (${article.id}::uuid, ${article.slug}::citext, ${article.title},
                ${article.excerpt}, ${article.takeaway}, ${article.coverImageUrl},
                ${article.authorId}::uuid, ${article.tagId}::uuid,
                ${article.readMinutes}, ${article.liveDuringReview ? 'published' : article.status}::content_status,
                ${article.contentRef}, ${article.rejectionReason}, ${article.publishedAt},
                ${article.createdAt}, ${article.updatedAt},
                ${article.liveDuringReview ? new Date() : null}::timestamptz, ${article.editedSinceReview})
        ON CONFLICT (id) DO UPDATE SET
          slug = EXCLUDED.slug, title = EXCLUDED.title, excerpt = EXCLUDED.excerpt,
          takeaway = EXCLUDED.takeaway, cover_image_url = EXCLUDED.cover_image_url,
          tag_id = EXCLUDED.tag_id,
          read_minutes = EXCLUDED.read_minutes, status = EXCLUDED.status,
          content_ref = EXCLUDED.content_ref, rejection_reason = EXCLUDED.rejection_reason,
          published_at = EXCLUDED.published_at,
          review_requested_at = CASE WHEN EXCLUDED.review_requested_at IS NULL THEN NULL
                                     ELSE COALESCE(articles.review_requested_at, EXCLUDED.review_requested_at) END,
          edited_since_review = EXCLUDED.edited_since_review,
          pending_revision = NULL,
          revision_feedback = NULL,
          updated_at = EXCLUDED.updated_at`;
    } catch (error) {
      throw mapDatabaseError(error);
    }
  }

  async delete(id: string): Promise<void> {
    await this.prisma.$executeRaw`DELETE FROM articles WHERE id = ${id}::uuid`;
  }

  async countByStatus(authorId?: string): Promise<Record<string, number>> {
    const rows = await this.prisma.$queryRaw<{ status: string; count: bigint }[]>`
      SELECT ${WORKFLOW_STATUS} AS status, count(*) AS count
      FROM articles a
      WHERE (${authorId ?? null}::uuid IS NULL OR a.author_id = ${authorId ?? null}::uuid)
      GROUP BY 1`;
    // `count(*)` về đây là bigint và JSON.stringify sẽ nổ nếu để nguyên.
    return Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
  }
}

/** `live`: bỏ qua bản chờ duyệt — bản người đọc đang thấy, chỉ để đọc. */
function toEntity(row: ArticleRow, live = false): Article {
  const revision = live ? null : (row.pending_revision ?? null);
  if (revision) {
    row = {
      ...row,
      title: revision.title,
      excerpt: revision.excerpt,
      takeaway: revision.takeaway,
      cover_image_url: revision.coverImageUrl,
      tag_id: revision.tagId,
      read_minutes: revision.readMinutes,
    };
  }
  return Article.rehydrate(row.id, {
    slug: row.slug,
    title: row.title,
    excerpt: row.excerpt,
    takeaway: row.takeaway,
    coverImageUrl: row.cover_image_url,
    authorId: row.author_id,
    tagId: row.tag_id,
    readMinutes: row.read_minutes,
    status: row.status as ContentStatus,
    contentRef: row.content_ref,
    rejectionReason: row.rejection_reason,
    liveDuringReview: row.live_during_review,
    editedSinceReview: row.edited_since_review,
    revisionPending: revision !== null,
      revisionFeedback: revision !== null ? (row.revision_feedback ?? null) : null,
    pendingContentHtml: revision?.contentHtml ?? null,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}
