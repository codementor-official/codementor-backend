import {
  BadRequestException,
  Injectable,
  ForbiddenException,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthenticatedUser, requireHumanId } from '@codementor/platform';
import { CommerceStore, lock, audit, type Tx } from '../infrastructure/commerce.store';
import { notifyCommerce } from '../infrastructure/commerce-notification';
import { discountedPrice, listPriceViolation, promotionWindowViolation, salePriceViolation, scaledSalePrice, type PromotionPriceMode } from '../domain/money';

const REVIEW_QUEUE_URL = '/moderation?kind=pricing';
/**
 * Trạng thái duyệt của khoá: khoá đang công khai mà gửi duyệt lại vẫn lưu `published` +
 * `review_requested_at` (xem `prisma-course.repository.ts`), nhưng với giá thì nó đang chờ duyệt.
 */
const COURSE_STATUS = Prisma.sql`(CASE WHEN c.review_requested_at IS NULL THEN c.status::text ELSE 'pending_review' END)`;

type PriceRow = { price_vnd: number; pending_price_vnd: number | null; version: number };
type PromotionRow = { sale_price_vnd: number; label: string; starts_at: Date; ends_at: Date; is_active: boolean };
type PendingRequestRow = {
  action: 'upsert' | 'remove'; sale_price_vnd: number | null; label: string; starts_at: Date; ends_at: Date;
  requested_active: boolean | null; base_price_vnd: number | null;
};
type Carried = { sale_price_vnd: number; label: string; starts_at: Date; ends_at: Date; active: boolean; base: number; fromRequest: boolean };
type ReviewRow = {
  course_id: string; slug: string; title: string; cover_image_url: string | null; course_status: string; created_by: string;
  author_name: string | null; list_price: number; pending_price: number | null; sale_price: number | null;
  promotion_label: string | null; promotion_starts_at: Date | null; promotion_ends_at: Date | null; promotion_active: boolean | null;
  request_id: string | null; request_action: 'upsert' | 'remove' | null; request_sale_price: number | null; request_label: string | null;
  request_starts_at: Date | null; request_ends_at: Date | null; request_active: boolean | null; review_updated_at: Date;
};

type PricingRow = {
  course_id: string;
  list_price: number;
  pending_price: number | null;
  sale_price: number | null;
  promotion_label: string | null;
  promotion_starts_at: Date | null;
  promotion_ends_at: Date | null;
  promotion_active: boolean | null;
  effective_price: number;
};

type PromotionRequestRow = {
  request_id: string | null;
  request_action: 'upsert' | 'remove' | null;
  request_sale_price: number | null;
  request_label: string | null;
  request_starts_at: Date | null;
  request_ends_at: Date | null;
  request_active: boolean | null;
  request_status: 'pending' | 'approved' | 'rejected' | 'cancelled' | null;
  request_reason: string | null;
  request_created_at: Date | null;
  request_updated_at: Date | null;
  price_config_id?: string | null;
  base_price_vnd?: number | null;
};

function promotionRequest(row: PromotionRequestRow) {
  if (!row.request_id || !row.request_action || !row.request_status) return null;
  return {
    id: row.request_id,
    action: row.request_action,
    salePriceVnd: row.request_sale_price,
    label: row.request_label,
    startsAt: row.request_starts_at?.toISOString() ?? null,
    endsAt: row.request_ends_at?.toISOString() ?? null,
    isActive: row.request_active,
    status: row.request_status,
    reviewReason: row.request_reason,
    createdAt: row.request_created_at?.toISOString() ?? null,
    updatedAt: row.request_updated_at?.toISOString() ?? null,
    requiresPriceApproval: Boolean(row.price_config_id),
    basePriceVnd: row.base_price_vnd ?? null,
  };
}

function pricing(row: PricingRow) {
  const discount = row.list_price > 0 && row.effective_price < row.list_price
    ? Math.round(((row.list_price - row.effective_price) / row.list_price) * 100)
    : 0;
  return {
    priceVnd: row.effective_price,
    listPriceVnd: row.list_price,
    salePriceVnd: row.sale_price,
    savingsVnd: discount ? row.list_price - row.effective_price : 0,
    discountPercent: discount,
    promotion: row.promotion_label
      ? {
          label: row.promotion_label,
          startsAt: row.promotion_starts_at?.toISOString() ?? null,
          endsAt: row.promotion_ends_at?.toISOString() ?? null,
          isActive: Boolean(row.promotion_active),
        }
      : null,
  };
}

@Injectable()
export class CommerceAccessService {
  constructor(private readonly store: CommerceStore) {}
  async offers(ids: string[], includePending = false) {
    if (!ids.length) return new Map<string, ReturnType<typeof pricing>>();
    const rows = await this.store.db.$queryRaw<
      PricingRow[]
    >(Prisma.sql`
      SELECT p.course_id,p.price_vnd AS list_price,p.pending_price_vnd AS pending_price,
        pr.sale_price_vnd AS sale_price,
        pr.label AS promotion_label,pr.starts_at AS promotion_starts_at,
        pr.ends_at AS promotion_ends_at,pr.is_active AS promotion_active,
        CASE WHEN pr.is_active AND now() >= pr.starts_at AND now() < pr.ends_at
          AND pr.sale_price_vnd < p.price_vnd THEN pr.sale_price_vnd ELSE p.price_vnd END AS effective_price
      FROM course_prices p LEFT JOIN course_promotions pr ON pr.course_id=p.course_id
      WHERE p.course_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`);
    return new Map(rows.map((r) => [
      r.course_id,
      {
        ...pricing(r),
        ...(includePending ? { pendingPriceVnd: r.pending_price } : {}),
      },
    ]));
  }
  async offer(userId: string, courseId: string, admin = false) {
    const [row] = await this.store.db.$queryRaw<
      (PricingRow & { owned: boolean; can_manage: boolean })[]
    >`
      SELECT c.id AS course_id,COALESCE(p.price_vnd,0) AS list_price,
        p.pending_price_vnd AS pending_price,
        pr.sale_price_vnd AS sale_price,pr.label AS promotion_label,
        pr.starts_at AS promotion_starts_at,pr.ends_at AS promotion_ends_at,
        pr.is_active AS promotion_active,
        CASE WHEN pr.is_active AND now() >= pr.starts_at AND now() < pr.ends_at
          AND pr.sale_price_vnd < COALESCE(p.price_vnd,0) THEN pr.sale_price_vnd
          ELSE COALESCE(p.price_vnd,0) END AS effective_price,
        EXISTS(SELECT 1 FROM course_access_grants g
        WHERE g.course_id=c.id AND g.user_id=${userId}::uuid AND g.revoked_at IS NULL) AS owned
        ,(c.created_by=${userId}::uuid OR ${admin}) AS can_manage
      FROM courses c LEFT JOIN course_prices p ON p.course_id=c.id
      LEFT JOIN course_promotions pr ON pr.course_id=c.id
      WHERE c.id=${courseId}::uuid AND (c.status='published' OR c.created_by=${userId}::uuid OR ${admin}
        OR EXISTS(SELECT 1 FROM course_access_grants g
          WHERE g.course_id=c.id AND g.user_id=${userId}::uuid AND g.revoked_at IS NULL))`;
    if (!row) throw new NotFoundException('Không tìm thấy khóa học');
    const [proposal] = row.can_manage ? await this.store.db.$queryRaw<PromotionRequestRow[]>`
      SELECT r.id AS request_id,r.action AS request_action,r.sale_price_vnd AS request_sale_price,
        r.label AS request_label,r.starts_at AS request_starts_at,r.ends_at AS request_ends_at,
        r.requested_active AS request_active,r.status AS request_status,r.review_reason AS request_reason,
        r.created_at AS request_created_at,r.updated_at AS request_updated_at,r.price_config_id,r.base_price_vnd
      FROM course_promotion_requests r WHERE r.course_id=${courseId}::uuid AND r.status='pending'` : [];
    return {
      ...pricing(row),
      promotionRequest: proposal ? promotionRequest(proposal) : null,
      pendingPriceVnd: row.can_manage ? row.pending_price : null,
      pricingType: row.effective_price ? 'paid' : 'free',
      owned: row.owned,
      currency: 'VND',
    };
  }
  async setPrice(
    user: AuthenticatedUser,
    courseId: string,
    price: number,
    choice?: { mode: PromotionPriceMode; salePriceVnd?: number },
  ) {
    const invalid = listPriceViolation(price);
    if (invalid) throw new BadRequestException(invalid);
    return this.store.transaction(async (tx) => {
      await lock(tx, `course:${courseId}`);
      const course = await this.editableCourse(tx, user, courseId);
      const actorId = requireHumanId(user);
      const [row] = await tx.$queryRaw<PriceRow[]>`
        SELECT price_vnd,pending_price_vnd,version FROM course_prices WHERE course_id=${courseId}::uuid FOR UPDATE`;
      const published = Boolean(course.published_at) || course.status === 'published';
      const current = row?.price_vnd ?? 0;
      const unchanged = { priceVnd: current, pendingPriceVnd: row?.pending_price_vnd ?? null, requiresReview: row?.pending_price_vnd != null };
      if (published && price === current) {
        // Nhập lại đúng giá đang bán = rút đề xuất.
        if (row?.pending_price_vnd == null) return unchanged;
        await this.discardPendingPrice(tx, courseId, actorId);
        return { priceVnd: current, pendingPriceVnd: null, requiresReview: false };
      }
      if (!choice && row && price === (published ? row.pending_price_vnd : current)) return unchanged;

      const [request] = await tx.$queryRaw<PendingRequestRow[]>`
        SELECT * FROM course_promotion_requests WHERE course_id=${courseId}::uuid AND status='pending' FOR UPDATE`;
      const [approved] = await tx.$queryRaw<PromotionRow[]>`
        SELECT * FROM course_promotions WHERE course_id=${courseId}::uuid`;
      // Ưu đãi mà giá mới sẽ đụng tới: đề xuất đang chờ, nếu không thì bản đã duyệt còn hạn.
      const carried: Carried | null = request
        ? request.action === 'upsert'
          ? { ...request, sale_price_vnd: request.sale_price_vnd!, base: request.base_price_vnd ?? current, active: Boolean(request.requested_active), fromRequest: true }
          : null
        : approved && approved.ends_at > new Date()
          ? { ...approved, base: current, active: approved.is_active, fromRequest: false }
          : null;
      const sale = carried && price > 0 ? this.carriedSale(carried, price, choice) : null;
      const removal = Boolean(approved) && sale === null && (price === 0 || Boolean(carried) || request?.action === 'remove');

      await tx.$executeRaw`UPDATE courses SET updated_at=now() WHERE id=${courseId}::uuid`;
      await tx.$executeRaw`UPDATE course_promotion_requests SET status='cancelled',
        review_reason='Giá niêm yết đã thay đổi.',updated_at=now()
        WHERE course_id=${courseId}::uuid AND status='pending'`;

      if (published) {
        const [saved] = await tx.$queryRaw<{ pending_config_id: string; version: number }[]>`
          INSERT INTO course_prices(course_id,price_vnd,pending_price_vnd,pending_price_requested_at,pending_config_id)
          VALUES (${courseId}::uuid,0,${price},NULL,gen_random_uuid())
          ON CONFLICT(course_id) DO UPDATE SET pending_price_vnd=EXCLUDED.pending_price_vnd,
            pending_price_requested_at=NULL,pending_config_id=gen_random_uuid(),updated_at=now()
          RETURNING pending_config_id,version`;
        if (sale !== null) await this.insertRequest(tx, courseId, actorId, carried!, sale, price, saved.version, saved.pending_config_id);
        else if (removal) await tx.$executeRaw`
          INSERT INTO course_promotion_requests(course_id,action,status,requested_by,base_price_version,base_price_vnd,price_config_id)
          VALUES (${courseId}::uuid,'remove','pending',${actorId}::uuid,${saved.version},${price},${saved.pending_config_id}::uuid)`;
        // Giá mới là NHÁP (`pending_price_requested_at` rỗng): chưa tới Admin. Nó đi cùng lượt
        // "Gửi duyệt" khoá học, hoặc khi giảng viên tự gửi khuyến mãi kèm giá (`markPriceSubmitted`).
        await audit(tx, 'course.price.requested', courseId, actorId, { currentPriceVnd: current, requestedPriceVnd: price, promotion: choice ?? null, salePriceVnd: sale });
        return { priceVnd: current, pendingPriceVnd: price, requiresReview: true };
      }

      const [saved] = await tx.$queryRaw<{ version: number }[]>`
        INSERT INTO course_prices(course_id,price_vnd) VALUES (${courseId}::uuid,${price})
        ON CONFLICT(course_id) DO UPDATE SET price_vnd=EXCLUDED.price_vnd,
          pending_price_vnd=NULL,pending_price_requested_at=NULL,pending_config_id=NULL,version=course_prices.version+1,updated_at=now()
        RETURNING version`;
      if (sale !== null && (carried!.fromRequest || choice!.mode === 'custom')) {
        // Mức giảm gõ tay là một đề xuất mới: vẫn phải qua Admin.
        if (choice!.mode === 'custom') await tx.$executeRaw`DELETE FROM course_promotions WHERE course_id=${courseId}::uuid`;
        await this.insertRequest(tx, courseId, actorId, carried!, sale, price, saved.version, null);
      } else if (sale !== null) {
        await tx.$executeRaw`UPDATE course_promotions SET sale_price_vnd=${sale},updated_at=now() WHERE course_id=${courseId}::uuid`;
      } else if (removal) {
        await tx.$executeRaw`DELETE FROM course_promotions WHERE course_id=${courseId}::uuid`;
      }
      await tx.$executeRaw`DELETE FROM course_promotions WHERE course_id=${courseId}::uuid
        AND (${price}=0 OR sale_price_vnd>=${price})`;
      await audit(tx, 'course.price', courseId, actorId, { priceVnd: price, promotion: choice ?? null, salePriceVnd: sale });
      return { priceVnd: price, pendingPriceVnd: null, requiresReview: false };
    });
  }

  async cancelPrice(user: AuthenticatedUser, courseId: string) {
    return this.store.transaction(async (tx) => {
      await lock(tx, `course:${courseId}`);
      await this.editableCourse(tx, user, courseId);
      await this.discardPendingPrice(tx, courseId, requireHumanId(user));
      return { cancelled: true };
    });
  }

  private async editableCourse(tx: Tx, user: AuthenticatedUser, courseId: string) {
    const [course] = await tx.$queryRaw<
      { created_by: string; status: string; published_at: Date | null }[]
    >`SELECT c.created_by,${COURSE_STATUS} AS status,c.published_at FROM courses c WHERE c.id=${courseId}::uuid FOR UPDATE`;
    if (!course) throw new NotFoundException('Không tìm thấy khóa học');
    if (course.created_by !== requireHumanId(user) && user.role !== 'admin')
      throw new ForbiddenException();
    if (course.status === 'archived')
      throw new ConflictException('Khóa học đã bị gỡ. Khôi phục khóa học trước khi sửa giá.');
    if (!['draft', 'rejected', 'published'].includes(course.status))
      throw new ConflictException(
        'Khóa học đang chờ duyệt nên chưa thể sửa giá. Hủy gửi duyệt trước khi chỉnh sửa.',
      );
    return course;
  }

  private async discardPendingPrice(tx: Tx, courseId: string, actorId: string) {
    const changed = await tx.$executeRaw`UPDATE course_prices SET pending_price_vnd=NULL,pending_price_requested_at=NULL,
      pending_config_id=NULL,updated_at=now() WHERE course_id=${courseId}::uuid AND pending_price_vnd IS NOT NULL`;
    if (!changed) return;
    await tx.$executeRaw`UPDATE courses SET updated_at=now() WHERE id=${courseId}::uuid`;
    await tx.$executeRaw`UPDATE course_promotion_requests SET status='cancelled',review_reason='Đã rút đề xuất giá.',updated_at=now()
      WHERE course_id=${courseId}::uuid AND status='pending' AND price_config_id IS NOT NULL`;
    await audit(tx, 'course.price.cancelled', courseId, actorId);
  }

  /** Giảng viên tự gửi khuyến mãi tính trên giá nháp: giá nháp đi cùng tới hàng chờ Admin. */
  private async markPriceSubmitted(tx: Tx, courseId: string) {
    await tx.$executeRaw`UPDATE course_prices SET pending_price_requested_at=now()
      WHERE course_id=${courseId}::uuid AND pending_price_vnd IS NOT NULL AND pending_price_requested_at IS NULL`;
  }

  /** Giá ưu đãi đi cùng giá niêm yết mới, hoặc `null` nếu gỡ. Không bao giờ tự quyết thay giảng viên. */
  private carriedSale(carried: Carried, price: number, choice?: { mode: PromotionPriceMode; salePriceVnd?: number }) {
    if (!choice) {
      if (price === carried.base) return carried.sale_price_vnd;
      throw new BadRequestException('Khóa học đang có khuyến mãi. Hãy chọn cách xử lý khuyến mãi theo giá mới.');
    }
    if (choice.mode === 'remove') return null;
    const sale = choice.mode === 'keep_price' ? carried.sale_price_vnd
      : choice.mode === 'keep_percent' ? scaledSalePrice(carried.sale_price_vnd, carried.base, price)
      : (choice.salePriceVnd ?? 0);
    const invalid = salePriceViolation(sale, price);
    if (invalid) throw new BadRequestException(invalid);
    return sale;
  }

  private async insertRequest(tx: Tx, courseId: string, actorId: string, carried: Carried, sale: number, price: number, version: number, configId: string | null) {
    await tx.$executeRaw`INSERT INTO course_promotion_requests(
        course_id,action,sale_price_vnd,label,starts_at,ends_at,requested_active,status,requested_by,base_price_version,base_price_vnd,price_config_id)
      VALUES (${courseId}::uuid,'upsert',${sale},${carried.label},${carried.starts_at},${carried.ends_at},${carried.active},'pending',
        ${actorId}::uuid,${version},${price},${configId}::uuid)`;
  }

  /** Mọi thứ đang chờ Admin về tiền: giá đề xuất và/hoặc đề xuất khuyến mãi, một dòng mỗi khóa. */
  private async reviewRows(db: Pick<Tx, '$queryRaw'>, courseId: string | null) {
    const rows = await db.$queryRaw<ReviewRow[]>`
      SELECT c.id AS course_id,c.slug::text,c.title,c.cover_image_url,${COURSE_STATUS} AS course_status,c.created_by,
        u.display_name AS author_name,COALESCE(p.price_vnd,0) AS list_price,p.pending_price_vnd AS pending_price,
        pr.sale_price_vnd AS sale_price,pr.label AS promotion_label,pr.starts_at AS promotion_starts_at,
        pr.ends_at AS promotion_ends_at,pr.is_active AS promotion_active,
        req.id AS request_id,req.action AS request_action,req.sale_price_vnd AS request_sale_price,req.label AS request_label,
        req.starts_at AS request_starts_at,req.ends_at AS request_ends_at,req.requested_active AS request_active,
        GREATEST(CASE WHEN p.pending_price_vnd IS NOT NULL THEN p.updated_at END,req.updated_at) AS review_updated_at
      FROM courses c JOIN course_prices p ON p.course_id=c.id
      LEFT JOIN course_promotions pr ON pr.course_id=c.id
      LEFT JOIN course_promotion_requests req ON req.course_id=c.id AND req.status='pending'
      LEFT JOIN users u ON u.id=c.created_by
      WHERE (${courseId}::uuid IS NULL OR c.id=${courseId}::uuid)
        AND (p.pending_price_vnd IS NOT NULL OR req.id IS NOT NULL)
        AND CASE ${COURSE_STATUS}
          -- "Gửi duyệt" khoá là gửi luôn giá và khuyến mãi: admin xem và duyệt chúng ở màn duyệt
          -- khoá, hàng chờ giá không liệt kê thêm lần nữa.
          WHEN 'pending_review' THEN ${courseId}::uuid IS NOT NULL
          -- Giá nháp (chưa gửi) và khuyến mãi gắn với nó chưa phải việc của Admin.
          WHEN 'published' THEN p.pending_price_requested_at IS NOT NULL OR (req.id IS NOT NULL AND req.price_config_id IS NULL)
          -- Khoá chưa công khai: chờ giảng viên gửi duyệt khoá.
          ELSE false END
      ORDER BY review_updated_at,c.id
      LIMIT 500`;
    return rows;
  }

  async priceReviews() {
    const rows = await this.reviewRows(this.store.db, null);
    return {
      items: rows.map((r) => ({
        id: r.course_id,
        slug: r.slug,
        title: r.title,
        coverImageUrl: r.cover_image_url,
        status: 'pending_review',
        updatedAt: r.review_updated_at.toISOString(),
        authorName: r.author_name,
        listPriceVnd: r.list_price,
        pendingPriceVnd: r.pending_price,
        removalRequested: false,
      })),
      nextCursor: null,
    };
  }

  async priceReview(courseId: string) {
    const [r] = await this.reviewRows(this.store.db, courseId);
    if (!r) return null;
    const approved = r.sale_price === null ? null : {
      salePriceVnd: r.sale_price, label: r.promotion_label!, startsAt: r.promotion_starts_at!.toISOString(),
      endsAt: r.promotion_ends_at!.toISOString(), isActive: Boolean(r.promotion_active),
    };
    const nextList = r.pending_price ?? r.list_price;
    const proposed = !r.request_id
      ? approved && approved.salePriceVnd < nextList ? approved : null
      : r.request_action === 'remove' ? null : {
        salePriceVnd: r.request_sale_price!, label: r.request_label!, startsAt: r.request_starts_at!.toISOString(),
        endsAt: r.request_ends_at!.toISOString(), isActive: Boolean(r.request_active),
      };
    return {
      courseId: r.course_id,
      title: r.title,
      courseStatus: r.course_status,
      updatedAt: r.review_updated_at.toISOString(),
      current: { listPriceVnd: r.list_price, promotion: approved },
      proposed: { listPriceVnd: nextList, promotion: proposed },
    };
  }

  async decidePriceReview(
    user: AuthenticatedUser,
    courseId: string,
    input: { decision: 'approve' | 'reject'; reason?: string; expectedUpdatedAt?: string },
  ) {
    if (user.role !== 'admin') throw new ForbiddenException();
    const adminId = requireHumanId(user);
    const approve = input.decision === 'approve';
    const reason = input.reason?.trim() || (approve ? 'Đã duyệt' : '');
    if (!reason) throw new BadRequestException('Phải nêu lý do khi từ chối.');
    return this.store.transaction(async (tx) => {
      await lock(tx, `course:${courseId}`);
      const [row] = await this.reviewRows(tx, courseId);
      if (!row) throw new ConflictException('Đề xuất này đã được xử lý.');
      if (input.expectedUpdatedAt && new Date(input.expectedUpdatedAt).getTime() !== row.review_updated_at.getTime())
        throw new ConflictException('Đề xuất đã thay đổi sau khi bạn mở. Vui lòng tải lại.');
      if (row.course_status === 'pending_review')
        throw new ConflictException('Giá và khuyến mãi này được duyệt cùng nội dung khóa học đang chờ duyệt.');
      if (row.pending_price !== null) {
        await this.reviewPrice(tx, courseId, adminId, approve, reason);
        await notifyCommerce(tx, row.created_by, courseId,
          approve ? 'Giá khóa học đã được duyệt' : 'Đề xuất giá chưa được duyệt',
          approve ? `Giá mới của khóa “${row.title}” đã được áp dụng.` : `Khóa “${row.title}”: ${reason}`,
          `/courses/${courseId}/studio?tab=metadata`);
      } else await this.decideRequest(tx, adminId, row.request_id!, approve, reason);
      return { id: courseId, status: approve ? 'approved' : 'rejected' };
    });
  }

  async applyApprovedPrice(courseId: string, adminId: string) {
    return this.store.transaction(async (tx) => {
      await lock(tx, `course:${courseId}`);
      return this.reviewPrice(tx, courseId, adminId, true, 'Đã duyệt cấu hình giá');
    });
  }

  /** Duyệt khoá là duyệt luôn giá và khuyến mãi đang chờ. Gọi trong CÙNG transaction duyệt khoá. */
  async approveWithCourse(tx: Tx, courseId: string, adminId: string, reason: string) {
    if ((await this.reviewPrice(tx, courseId, adminId, true, reason)).applied) return;
    const [request] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM course_promotion_requests WHERE course_id=${courseId}::uuid AND status='pending'`;
    if (request) await this.decideRequest(tx, adminId, request.id, true, reason);
  }

  /** Called inside the SAME transaction as course moderation. */
  async reviewPrice(tx: Tx, courseId: string, adminId: string, approve: boolean, reason: string) {
    const [row] = await tx.$queryRaw<{ price_vnd: number; version: number; pending_price_vnd: number | null; pending_config_id: string | null }[]>`
      SELECT * FROM course_prices WHERE course_id=${courseId}::uuid FOR UPDATE`;
    if (!row || row.pending_price_vnd === null) return { applied: false };
    const next = row.pending_price_vnd;
    const [request] = await tx.$queryRaw<{ id: string; base_price_version: number; base_price_vnd: number; action: string; sale_price_vnd: number | null }[]>`SELECT id,base_price_version,base_price_vnd,action,sale_price_vnd FROM course_promotion_requests
      WHERE course_id=${courseId}::uuid AND status='pending' AND price_config_id=${row.pending_config_id}::uuid FOR UPDATE`;
    if (approve) {
      if (request && (request.base_price_version !== row.version || request.base_price_vnd !== next ||
        (request.action === 'upsert' && (request.sale_price_vnd === null || request.sale_price_vnd >= next))))
        throw new ConflictException('Cấu hình giá và khuyến mãi đã thay đổi; vui lòng kiểm tra lại trước khi duyệt.');
      await tx.$executeRaw`UPDATE course_prices SET price_vnd=${next},version=version+1 WHERE course_id=${courseId}::uuid`;
      if (request) {
        await tx.$executeRaw`INSERT INTO course_promotions(course_id,sale_price_vnd,label,starts_at,ends_at,is_active,created_by)
          SELECT course_id,sale_price_vnd,label,starts_at,ends_at,requested_active,requested_by
          FROM course_promotion_requests WHERE id=${request.id}::uuid AND action='upsert'
          ON CONFLICT(course_id) DO UPDATE SET sale_price_vnd=EXCLUDED.sale_price_vnd,label=EXCLUDED.label,
            starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,is_active=EXCLUDED.is_active,updated_at=now()`;
        await tx.$executeRaw`DELETE FROM course_promotions WHERE course_id=${courseId}::uuid
          AND EXISTS(SELECT 1 FROM course_promotion_requests WHERE id=${request.id}::uuid AND action='remove')`;
      }
      await tx.$executeRaw`DELETE FROM course_promotions WHERE course_id=${courseId}::uuid AND (${next}=0 OR sale_price_vnd>=${next})`;
    }
    await tx.$executeRaw`UPDATE course_prices SET pending_price_vnd=NULL,pending_price_requested_at=NULL,
      pending_config_id=NULL,updated_at=now() WHERE course_id=${courseId}::uuid`;
    await tx.$executeRaw`UPDATE course_promotion_requests SET status=${approve ? 'approved' : 'rejected'},
      reviewed_by=${adminId}::uuid,review_reason=${reason},reviewed_at=now(),updated_at=now()
      WHERE course_id=${courseId}::uuid AND status='pending' AND price_config_id=${row.pending_config_id}::uuid`;
    if (approve) await tx.$executeRaw`UPDATE course_promotion_requests SET status='cancelled',
      review_reason='Giá niêm yết đã đổi; vui lòng gửi lại đề xuất.',updated_at=now()
      WHERE course_id=${courseId}::uuid AND status='pending'`;
    await audit(tx, approve ? 'course.price.approved' : 'course.price.rejected', courseId, adminId,
      { previousPriceVnd: row.price_vnd, requestedPriceVnd: next, configId: row.pending_config_id, promotionRequestId: request?.id ?? null, reason });
    return { applied: approve, priceVnd: approve ? next : row.price_vnd };
  }
  async promotions(userId: string, admin: boolean) {
    const rows = await this.store.db.$queryRaw<
      (PricingRow & PromotionRequestRow & {
        title: string;
        cover_image_url: string | null;
        status: string;
        author_name: string | null;
      })[]
    >`
      SELECT c.id AS course_id,c.title,c.cover_image_url,${COURSE_STATUS} AS status,
        u.display_name AS author_name,p.price_vnd AS list_price,p.pending_price_vnd AS pending_price,
        pr.sale_price_vnd AS sale_price,pr.label AS promotion_label,
        pr.starts_at AS promotion_starts_at,pr.ends_at AS promotion_ends_at,
        pr.is_active AS promotion_active,
        req.id AS request_id,req.action AS request_action,
        req.sale_price_vnd AS request_sale_price,req.label AS request_label,
        req.starts_at AS request_starts_at,req.ends_at AS request_ends_at,
        req.requested_active AS request_active,req.status AS request_status,
        req.review_reason AS request_reason,req.created_at AS request_created_at,
        req.updated_at AS request_updated_at,req.price_config_id,req.base_price_vnd,
        CASE WHEN pr.is_active AND now() >= pr.starts_at AND now() < pr.ends_at
          AND pr.sale_price_vnd < p.price_vnd THEN pr.sale_price_vnd ELSE p.price_vnd END AS effective_price
      FROM courses c JOIN course_prices p ON p.course_id=c.id
      LEFT JOIN course_promotions pr ON pr.course_id=c.id
      LEFT JOIN LATERAL (
        SELECT * FROM course_promotion_requests r
        WHERE r.course_id=c.id
        ORDER BY (r.status='pending') DESC,r.updated_at DESC,r.id DESC
        LIMIT 1
      ) req ON true
      LEFT JOIN users u ON u.id=c.created_by
      WHERE (p.price_vnd>0 OR p.pending_price_vnd>0) AND (${admin} OR c.created_by=${userId}::uuid)
      ORDER BY (pr.course_id IS NOT NULL) DESC,c.updated_at DESC,c.id DESC
      LIMIT 200`;
    return rows.map((row) => ({
      courseId: row.course_id,
      title: row.title,
      coverImageUrl: row.cover_image_url,
      status: row.status,
      authorName: row.author_name,
      ...pricing(row),
      pendingPriceVnd: row.pending_price,
      promotionRequest: promotionRequest(row),
    }));
  }
  async setPromotion(
    user: AuthenticatedUser,
    courseId: string,
    input: {
      salePriceVnd: number;
      label: string;
      startsAt: string;
      endsAt: string;
      isActive: boolean;
    },
  ) {
    const startsAt = new Date(input.startsAt);
    const endsAt = new Date(input.endsAt);
    const invalidWindow = promotionWindowViolation(startsAt, endsAt);
    if (invalidWindow) throw new BadRequestException(invalidWindow);
    return this.store.transaction(async (tx) => {
      await lock(tx, `course:${courseId}`);
      const [course] = await tx.$queryRaw<
        { created_by: string; price_vnd: number; pending_price_vnd: number | null; pending_config_id: string | null; version: number; status: string }[]
      >`SELECT c.created_by,${COURSE_STATUS} AS status,p.price_vnd,p.pending_price_vnd,p.pending_config_id,p.version FROM courses c JOIN course_prices p ON p.course_id=c.id
        WHERE c.id=${courseId}::uuid FOR UPDATE`;
      if (!course) throw new NotFoundException('Khóa học chưa có giá bán');
      if (course.created_by !== requireHumanId(user) && user.role !== 'admin')
        throw new ForbiddenException();
      // Duyệt khoá áp dụng luôn khuyến mãi đang chờ: đổi giữa chừng là admin duyệt thứ chưa xem.
      if (course.status === 'pending_review' && (course.pending_config_id || user.role !== 'admin'))
        throw new ConflictException('Khóa học đang chờ duyệt; hủy gửi duyệt trước khi sửa khuyến mãi.');
      const basePrice = course.pending_price_vnd ?? course.price_vnd;
      if (course.pending_config_id)
        await tx.$executeRaw`UPDATE courses SET updated_at=now() WHERE id=${courseId}::uuid`;
      const invalidSale = salePriceViolation(input.salePriceVnd, basePrice);
      if (invalidSale) throw new BadRequestException(invalidSale);
      const actorId = requireHumanId(user);
      if (user.role === 'admin' && !course.pending_config_id) {
        await tx.$executeRaw`
          INSERT INTO course_promotions(course_id,sale_price_vnd,label,starts_at,ends_at,is_active,created_by)
          VALUES (${courseId}::uuid,${input.salePriceVnd},${input.label.trim()},${startsAt},${endsAt},${input.isActive},${actorId}::uuid)
          ON CONFLICT(course_id) DO UPDATE SET sale_price_vnd=EXCLUDED.sale_price_vnd,
            label=EXCLUDED.label,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,
            is_active=EXCLUDED.is_active,updated_at=now()`;
        await tx.$executeRaw`UPDATE course_promotion_requests
          SET status='cancelled',review_reason='Admin đã cập nhật trực tiếp cấu hình khuyến mãi.',
            reviewed_by=${actorId}::uuid,reviewed_at=now(),updated_at=now()
          WHERE course_id=${courseId}::uuid AND status='pending'`;
        await audit(tx, 'course.promotion.updated', courseId, actorId, input);
        return { updated: true, status: 'approved' };
      }
      const [request] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO course_promotion_requests(
          course_id,action,sale_price_vnd,label,starts_at,ends_at,requested_active,status,requested_by,base_price_version,base_price_vnd,price_config_id
        ) VALUES (
          ${courseId}::uuid,'upsert',${input.salePriceVnd},${input.label.trim()},${startsAt},${endsAt},${input.isActive},'pending',${actorId}::uuid,${course.version},${basePrice},${course.pending_config_id}::uuid
        )
        ON CONFLICT(course_id) WHERE status='pending' DO UPDATE SET
          action='upsert',sale_price_vnd=EXCLUDED.sale_price_vnd,label=EXCLUDED.label,
          starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,
          requested_active=EXCLUDED.requested_active,requested_by=EXCLUDED.requested_by,
          base_price_version=EXCLUDED.base_price_version,base_price_vnd=EXCLUDED.base_price_vnd,price_config_id=EXCLUDED.price_config_id,
          review_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=now()
        RETURNING id`;
      await this.markPriceSubmitted(tx, courseId);
      await audit(tx, 'course.promotion.requested', request.id, actorId, { courseId, ...input });
      // Khoá chưa công khai thì khuyến mãi đi cùng lượt "Gửi duyệt" khoá; admin được báo lúc đó.
      const admins = course.status !== 'published' ? [] : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE role='admin'::platform_role`;
      for (const admin of admins) {
        await notifyCommerce(
          tx,
          admin.id,
          request.id,
          'Có đề xuất khuyến mãi mới',
          `Giảng viên đã gửi khuyến mãi cho khóa học cần duyệt.`,
          REVIEW_QUEUE_URL,
        );
      }
      return { submittedForReview: true, requestId: request.id, status: 'pending' };
    });
  }
  async removePromotion(user: AuthenticatedUser, courseId: string) {
    return this.store.transaction(async (tx) => {
      await lock(tx, `course:${courseId}`);
      const [course] = await tx.$queryRaw<{ created_by: string; pending_config_id: string | null; pending_price_vnd: number | null; price_vnd: number; version: number; status: string }[]>`
        SELECT c.created_by,${COURSE_STATUS} AS status,p.pending_config_id,p.pending_price_vnd,p.price_vnd,p.version
        FROM courses c LEFT JOIN course_prices p ON p.course_id=c.id WHERE c.id=${courseId}::uuid FOR UPDATE OF c`;
      if (!course) throw new NotFoundException('Không tìm thấy khóa học');
      if (course.created_by !== requireHumanId(user) && user.role !== 'admin')
        throw new ForbiddenException();
      const actorId = requireHumanId(user);
      if (course.status === 'pending_review' && (course.pending_config_id || user.role !== 'admin'))
        throw new ConflictException('Khóa học đang chờ duyệt; hủy gửi duyệt trước khi gỡ khuyến mãi.');
      if (user.role === 'admin' && !course.pending_config_id) {
        await tx.$executeRaw`DELETE FROM course_promotions WHERE course_id=${courseId}::uuid`;
        await tx.$executeRaw`UPDATE course_promotion_requests
          SET status='cancelled',review_reason='Admin đã gỡ trực tiếp khuyến mãi.',
            reviewed_by=${actorId}::uuid,reviewed_at=now(),updated_at=now()
          WHERE course_id=${courseId}::uuid AND status='pending'`;
        await audit(tx, 'course.promotion.removed', courseId, actorId);
        return { removed: true };
      }
      const approved = await tx.$queryRaw<{ course_id: string }[]>`
        SELECT course_id FROM course_promotions WHERE course_id=${courseId}::uuid`;
      if (!approved.length) {
        await tx.$executeRaw`UPDATE course_promotion_requests SET status='cancelled',updated_at=now()
          WHERE course_id=${courseId}::uuid AND status='pending' AND requested_by=${actorId}::uuid`;
        await audit(tx, 'course.promotion.request.cancelled', courseId, actorId);
        return { cancelled: true };
      }
      const [request] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO course_promotion_requests(course_id,action,status,requested_by,base_price_version,base_price_vnd,price_config_id)
        VALUES (${courseId}::uuid,'remove','pending',${actorId}::uuid,${course.version},${course.pending_price_vnd ?? course.price_vnd},${course.pending_config_id}::uuid)
        ON CONFLICT(course_id) WHERE status='pending' DO UPDATE SET
          action='remove',sale_price_vnd=NULL,label=NULL,starts_at=NULL,ends_at=NULL,
          requested_active=NULL,requested_by=EXCLUDED.requested_by,
          base_price_version=EXCLUDED.base_price_version,base_price_vnd=EXCLUDED.base_price_vnd,price_config_id=EXCLUDED.price_config_id,
          review_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=now()
        RETURNING id`;
      await this.markPriceSubmitted(tx, courseId);
      await audit(tx, 'course.promotion.removal.requested', request.id, actorId, { courseId });
      const admins = course.status !== 'published' ? [] : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE role='admin'::platform_role`;
      for (const admin of admins) {
        await notifyCommerce(
          tx,
          admin.id,
          request.id,
          'Có đề xuất gỡ khuyến mãi',
          'Giảng viên đã gửi yêu cầu gỡ khuyến mãi khóa học.',
          REVIEW_QUEUE_URL,
        );
      }
      return { submittedForReview: true, requestId: request.id, status: 'pending' };
    });
  }

  async setPromotionsBatch(
    user: AuthenticatedUser,
    input: {
      courseIds: string[];
      discountPercent: number;
      label: string;
      startsAt: string;
      endsAt: string;
      isActive: boolean;
    },
  ) {
    if (user.role !== 'admin') throw new ForbiddenException();
    const courseIds = [...new Set(input.courseIds)];
    const startsAt = new Date(input.startsAt);
    const endsAt = new Date(input.endsAt);
    const invalidWindow = promotionWindowViolation(startsAt, endsAt);
    if (invalidWindow) throw new BadRequestException(invalidWindow);
    const actorId = requireHumanId(user);
    return this.store.transaction(async (tx) => {
      for (const id of [...courseIds].sort()) await lock(tx, `course:${id}`);
      const courses = await tx.$queryRaw<{ id: string; price_vnd: number; pending_price_vnd: number | null }[]>(Prisma.sql`
        SELECT c.id,p.price_vnd,p.pending_price_vnd FROM courses c
        JOIN course_prices p ON p.course_id=c.id
        WHERE c.id IN (${Prisma.join(courseIds.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY c.id FOR UPDATE`);
      if (courses.length !== courseIds.length)
        throw new NotFoundException('Một hoặc nhiều khóa học không tồn tại hoặc chưa có giá bán.');
      if (courses.some((course) => course.pending_price_vnd !== null))
        throw new ConflictException('Có khóa học đang đề xuất đổi giá. Duyệt cấu hình riêng trước khi áp dụng khuyến mãi theo lô.');
      for (const course of courses) {
        const salePrice = discountedPrice(course.price_vnd, input.discountPercent);
        if (salePriceViolation(salePrice, course.price_vnd))
          throw new ConflictException(
            `Mức giảm ${input.discountPercent}% cho giá ${course.price_vnd.toLocaleString('vi-VN')} ₫ không tạo được giá ưu đãi hợp lệ (tối thiểu 5.000 ₫ và thấp hơn giá niêm yết).`,
          );
        await tx.$executeRaw`
          INSERT INTO course_promotions(course_id,sale_price_vnd,label,starts_at,ends_at,is_active,created_by)
          VALUES (${course.id}::uuid,${salePrice},${input.label.trim()},${startsAt},${endsAt},${input.isActive},${actorId}::uuid)
          ON CONFLICT(course_id) DO UPDATE SET sale_price_vnd=EXCLUDED.sale_price_vnd,
            label=EXCLUDED.label,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,
            is_active=EXCLUDED.is_active,updated_at=now()`;
        await tx.$executeRaw`UPDATE course_promotion_requests
          SET status='cancelled',review_reason='Admin đã áp dụng chương trình khuyến mãi theo lô.',
            reviewed_by=${actorId}::uuid,reviewed_at=now(),updated_at=now()
          WHERE course_id=${course.id}::uuid AND status='pending'`;
      }
      await audit(tx, 'course.promotion.batch.updated', null, actorId, {
        courseIds,
        discountPercent: input.discountPercent,
        label: input.label.trim(),
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        isActive: input.isActive,
      });
      return { updated: courses.length };
    });
  }

  async requestPromotionsBatch(
    user: AuthenticatedUser,
    input: {
      courseIds: string[];
      discountPercent: number;
      label: string;
      startsAt: string;
      endsAt: string;
      isActive: boolean;
    },
  ) {
    if (user.role !== 'lecturer') throw new ForbiddenException();
    const courseIds = [...new Set(input.courseIds)];
    const startsAt = new Date(input.startsAt);
    const endsAt = new Date(input.endsAt);
    const invalidWindow = promotionWindowViolation(startsAt, endsAt);
    if (invalidWindow) throw new BadRequestException(invalidWindow);
    const actorId = requireHumanId(user);
    return this.store.transaction(async (tx) => {
      for (const id of [...courseIds].sort()) await lock(tx, `course:${id}`);
      const courses = await tx.$queryRaw<{ id: string; status: string; price_vnd: number; pending_price_vnd: number | null; version: number }[]>(Prisma.sql`
        SELECT c.id,${COURSE_STATUS} AS status,p.price_vnd,p.pending_price_vnd,p.version FROM courses c
        JOIN course_prices p ON p.course_id=c.id
        WHERE c.created_by=${actorId}::uuid
          AND c.id IN (${Prisma.join(courseIds.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY c.id FOR UPDATE`);
      if (courses.length !== courseIds.length)
        throw new ForbiddenException('Chỉ có thể tạo khuyến mãi cho khóa học do bạn sở hữu.');
      if (courses.some((course) => course.status === 'pending_review'))
        throw new ConflictException('Có khóa học đang chờ duyệt. Hủy gửi duyệt trước khi sửa khuyến mãi.');
      if (courses.some((course) => course.pending_price_vnd !== null))
        throw new ConflictException('Có khóa học đang đề xuất đổi giá. Thiết lập khuyến mãi riêng để duyệt cùng giá mới.');
      const requests: string[] = [];
      for (const course of courses) {
        const salePrice = discountedPrice(course.price_vnd, input.discountPercent);
        if (salePriceViolation(salePrice, course.price_vnd))
          throw new ConflictException(
            `Mức giảm ${input.discountPercent}% cho giá ${course.price_vnd.toLocaleString('vi-VN')} ₫ không tạo được giá ưu đãi hợp lệ (tối thiểu 5.000 ₫ và thấp hơn giá niêm yết).`,
          );
        const [request] = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO course_promotion_requests(
            course_id,action,sale_price_vnd,label,starts_at,ends_at,requested_active,status,requested_by,base_price_version,base_price_vnd
          ) VALUES (
            ${course.id}::uuid,'upsert',${salePrice},${input.label.trim()},${startsAt},${endsAt},${input.isActive},'pending',${actorId}::uuid,${course.version},${course.price_vnd}
          )
          ON CONFLICT(course_id) WHERE status='pending' DO UPDATE SET
            action='upsert',sale_price_vnd=EXCLUDED.sale_price_vnd,label=EXCLUDED.label,
            starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,
            requested_active=EXCLUDED.requested_active,requested_by=EXCLUDED.requested_by,
            base_price_version=EXCLUDED.base_price_version,base_price_vnd=EXCLUDED.base_price_vnd,price_config_id=NULL,
            review_reason=NULL,reviewed_by=NULL,reviewed_at=NULL,updated_at=now()
          RETURNING id`;
        requests.push(request.id);
      }
      await audit(tx, 'course.promotion.batch.requested', null, actorId, {
        courseIds,
        requestIds: requests,
        discountPercent: input.discountPercent,
        label: input.label.trim(),
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        isActive: input.isActive,
      });
      // Khoá chưa công khai: khuyến mãi đi cùng lượt "Gửi duyệt" khoá.
      const waiting = courses.filter((course) => course.status === 'published').length;
      const admins = waiting === 0 ? [] : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE role='admin'::platform_role`;
      for (const admin of admins) {
        await notifyCommerce(
          tx,
          admin.id,
          requests[0],
          'Có chương trình khuyến mãi mới',
          `Giảng viên đã gửi ${waiting} khóa học trong một chương trình cần duyệt.`,
          REVIEW_QUEUE_URL,
        );
      }
      return { submitted: courses.length, requestIds: requests };
    });
  }

  async decidePromotionRequest(
    user: AuthenticatedUser,
    requestId: string,
    approve: boolean,
    reason: string,
  ) {
    if (user.role !== 'admin') throw new ForbiddenException();
    const adminId = requireHumanId(user);
    return this.store.transaction(async (tx) => {
      const [identity] = await tx.$queryRaw<{ course_id: string }[]>`SELECT course_id FROM course_promotion_requests WHERE id=${requestId}::uuid`;
      if (!identity) throw new NotFoundException('Không tìm thấy đề xuất khuyến mãi');
      await lock(tx, `course:${identity.course_id}`);
      return this.decideRequest(tx, adminId, requestId, approve, reason);
    });
  }

  /** Gọi khi đã giữ khóa `course:<id>`. */
  private async decideRequest(tx: Tx, adminId: string, requestId: string, approve: boolean, reason: string) {
    const [request] = await tx.$queryRaw<{
      id: string;
      course_id: string;
      action: 'upsert' | 'remove';
      sale_price_vnd: number | null;
      label: string | null;
      starts_at: Date | null;
      ends_at: Date | null;
      requested_active: boolean | null;
      requested_by: string;
      status: string;
      price_config_id: string | null;
      base_price_version: number;
    }[]>`SELECT * FROM course_promotion_requests WHERE id=${requestId}::uuid FOR UPDATE`;
    if (!request) throw new NotFoundException('Không tìm thấy đề xuất khuyến mãi');
    if (request.status !== 'pending')
      throw new ConflictException('Đề xuất này đã được xử lý.');
    if (request.price_config_id) {
      if (approve) throw new ConflictException('Khuyến mãi thuộc đề xuất đổi giá. Duyệt khóa học để áp dụng cả giá và khuyến mãi cùng lúc.');
      await this.reviewPrice(tx, request.course_id, adminId, false, reason);
      return { id: request.id, status: 'rejected' };
    }
    const [current] = await tx.$queryRaw<{ version: number; pending_price_vnd: number | null }[]>`
      SELECT version,pending_price_vnd FROM course_prices WHERE course_id=${request.course_id}::uuid FOR UPDATE`;
    if (approve && (!current || current.version !== request.base_price_version || current.pending_price_vnd !== null))
      throw new ConflictException('Giá đã đổi hoặc đang chờ duyệt; vui lòng gửi lại đề xuất khuyến mãi.');
    if (approve && request.action === 'upsert') {
      const [price] = await tx.$queryRaw<{ price_vnd: number }[]>`
        SELECT price_vnd FROM course_prices WHERE course_id=${request.course_id}::uuid`;
      if (!price || !request.sale_price_vnd || request.sale_price_vnd >= price.price_vnd)
        throw new ConflictException('Giá đề xuất không còn hợp lệ so với giá niêm yết.');
      await tx.$executeRaw`
        INSERT INTO course_promotions(course_id,sale_price_vnd,label,starts_at,ends_at,is_active,created_by)
        VALUES (${request.course_id}::uuid,${request.sale_price_vnd},${request.label},${request.starts_at},${request.ends_at},${Boolean(request.requested_active)},${request.requested_by}::uuid)
        ON CONFLICT(course_id) DO UPDATE SET sale_price_vnd=EXCLUDED.sale_price_vnd,
          label=EXCLUDED.label,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,
          is_active=EXCLUDED.is_active,updated_at=now()`;
    }
    if (approve && request.action === 'remove') {
      await tx.$executeRaw`DELETE FROM course_promotions WHERE course_id=${request.course_id}::uuid`;
    }
    await tx.$executeRaw`UPDATE course_promotion_requests SET
      status=${approve ? 'approved' : 'rejected'},reviewed_by=${adminId}::uuid,
      review_reason=${reason.trim()},reviewed_at=now(),updated_at=now()
      WHERE id=${requestId}::uuid`;
    await audit(tx, approve ? 'course.promotion.request.approved' : 'course.promotion.request.rejected', requestId, adminId, { reason });
    await notifyCommerce(
      tx,
      request.requested_by,
      request.id,
      approve ? 'Khuyến mãi đã được duyệt' : 'Khuyến mãi cần chỉnh sửa',
      approve ? 'Đề xuất khuyến mãi của bạn đã được duyệt và sẽ áp dụng theo lịch.' : `Đề xuất chưa được duyệt: ${reason.trim()}`,
      `/courses/${request.course_id}/studio?tab=metadata`,
    );
    return { id: request.id, status: approve ? 'approved' : 'rejected' };
  }
  async grantFreeOrRequirePurchase(userId: string, courseId: string) {
    await this.store.transaction(async (tx) => {
      await lock(tx, `course:${courseId}`);
      const [course] = await tx.$queryRaw<
        { price: number }[]
      >`SELECT COALESCE(p.price_vnd,0) AS price
        FROM courses c LEFT JOIN course_prices p ON p.course_id=c.id WHERE c.id=${courseId}::uuid AND c.status='published'`;
      if (!course) throw new NotFoundException('Khóa học chưa công khai');
      if (course.price > 0) {
        const grants = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM course_access_grants WHERE user_id=${userId}::uuid AND course_id=${courseId}::uuid AND revoked_at IS NULL`;
        if (!grants.length) throw new ForbiddenException('Cần mua khóa học trước khi đăng ký học.');
      } else
        await tx.$executeRaw`INSERT INTO course_access_grants(user_id,course_id,source) VALUES (${userId}::uuid,${courseId}::uuid,'free') ON CONFLICT DO NOTHING`;
    });
  }
  /**
   * Học viên còn quyền học (ghi danh hoặc đã mua — từ 2026-10-01 cả hai đều sinh grant).
   * Người đó vẫn vào được khoá khi khoá rời trạng thái `published` (chờ duyệt lại, hoàn tác,
   * gỡ xuống): khoá ẩn với người MỚI, không thu hồi chỗ học của người cũ.
   */
  async hasAccess(userId: string, courseId: string): Promise<boolean> {
    const rows = await this.store.db.$queryRaw<{ ok: number }[]>`
      SELECT 1 AS ok FROM course_access_grants
      WHERE user_id=${userId}::uuid AND course_id=${courseId}::uuid AND revoked_at IS NULL LIMIT 1`;
    return rows.length > 0;
  }
  async requireCourse(userId: string, courseId: string) {
    const offer = await this.offer(userId, courseId);
    if (offer.priceVnd > 0 && !offer.owned)
      throw new ForbiddenException(
        'Bạn chưa có quyền học khóa này hoặc giao dịch đã được hoàn tiền.',
      );
  }
  async requireLesson(user: AuthenticatedUser, courseId: string, lessonId: string) {
    const [lesson] = await this.store.db.$queryRaw<{ is_preview: boolean; created_by: string }[]>`
      SELECT l.is_preview,c.created_by FROM lessons l JOIN chapters ch ON ch.id=l.chapter_id
      JOIN courses c ON c.id=ch.course_id WHERE l.id=${lessonId}::uuid AND c.id=${courseId}::uuid`;
    if (!lesson) throw new NotFoundException('Bài học không thuộc khóa học này');
    if (user.role === 'admin' || lesson.created_by === requireHumanId(user) || lesson.is_preview)
      return;
    // Mọi bài khác cần quyền học (grant), kể cả khoá miễn phí: đăng ký học là thứ sinh grant
    // `free`, nên chưa đăng ký thì chỉ đọc được bài "cho học trước".
    if (!(await this.hasAccess(requireHumanId(user), courseId)))
      throw new ForbiddenException('Đăng ký hoặc mua khóa học để xem bài này.');
  }
}
