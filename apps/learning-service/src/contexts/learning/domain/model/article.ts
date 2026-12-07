import { AggregateRoot, BusinessRuleViolation, contentStatusLabel, InvalidInput, Result } from '@codementor/kernel';
import type { ContentStatus } from './roadmap';

interface ArticleProps {
  slug: string;
  title: string;
  excerpt: string | null;
  takeaway: string | null;
  coverImageUrl: string | null;
  authorId: string | null;
  tagId: string | null;
  readMinutes: number | null;
  status: ContentStatus;
  /** `_id` của tài liệu trong MongoDB `article_contents`. */
  contentRef: string | null;
  /** Lý do admin từ chối hoặc yêu cầu sửa. Xoá về null mỗi lần bài được duyệt. */
  rejectionReason: string | null;
  /** Đang chờ duyệt lại một bài viết đã công khai: học viên vẫn thấy nó. Chỉ `true` khi `pending_review`. */
  liveDuringReview: boolean;
  /** Bản đang công khai có thay đổi đã lưu mà chưa gửi duyệt lại. Quyết định nút "Gửi duyệt lại". */
  editedSinceReview: boolean;
  /**
   * Bài công khai có chỉnh sửa chưa được duyệt: các props nội dung ở đây là BẢN LÀM VIỆC,
   * repository ghi chúng vào `pending_revision`, cột công khai giữ bản đã duyệt.
   */
  revisionPending?: boolean;
  /** Lý do admin trả bản sửa của nội dung đang công khai; bản đã duyệt vẫn công khai. */
  revisionFeedback?: string | null;
  /** Thân bài mới chưa ghi vào Mongo (đang chờ duyệt); `null` = không đổi. */
  pendingContentHtml?: string | null;
  /**
   * Đặt ở lần công khai ĐẦU TIÊN và không bao giờ bị xoá, kể cả khi gỡ xuống rồi đăng
   * lại. Đây chính là thứ quyết định có phát `evt.article.published.v1` hay không —
   * xem `publish()`.
   */
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ArticleEdit {
  slug?: string;
  title?: string;
  excerpt?: string | null;
  takeaway?: string | null;
  coverImageUrl?: string | null;
  tagId?: string | null;
  readMinutes?: number | null;
}

const MAX_TITLE = 200;
const MAX_EXCERPT = 500;
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,78}[a-z0-9])$/;

/**
 * Bài viết biên tập — phần "post" của hệ thống.
 *
 * Chỉ dùng ba trạng thái của enum `content_status`: `draft`, `published`, `archived`.
 * Bài viết do admin tự soạn và tự đăng nên không đi qua hàng chờ duyệt như khóa học hay
 * bài tập — thêm `pending_review` vào đây sẽ tạo ra một quy trình không ai vận hành.
 *
 * Thân bài nằm ở MongoDB `article_contents` (mảng `sections`), aggregate này chỉ giữ
 * `contentRef`: nội dung dài, hình dạng thay đổi, và không có ràng buộc quan hệ nào.
 */
export class Article extends AggregateRoot<string> {
  private constructor(
    id: string,
    private props: ArticleProps,
  ) {
    super(id);
  }

  static rehydrate(id: string, props: ArticleProps): Article {
    return new Article(id, props);
  }

  static create(params: {
    id: string;
    slug: string;
    title: string;
    authorId: string;
  }): Result<Article, InvalidInput> {
    const title = params.title.trim();
    if (title.length === 0 || title.length > MAX_TITLE) {
      return Result.fail(new InvalidInput(`Tiêu đề phải dài 1–${MAX_TITLE} ký tự`));
    }
    if (!SLUG_PATTERN.test(params.slug)) {
      return Result.fail(
        new InvalidInput('Slug phải dài 3–80 ký tự, chỉ gồm chữ thường, số và gạch ngang', {
          slug: params.slug,
        }),
      );
    }

    const now = new Date();
    return Result.ok(
      new Article(params.id, {
        slug: params.slug,
        title,
        excerpt: null,
        takeaway: null,
        coverImageUrl: null,
        authorId: params.authorId,
        tagId: null,
        readMinutes: null,
        status: 'draft',
        contentRef: null,
        rejectionReason: null,
        liveDuringReview: false,
        editedSinceReview: false,
        publishedAt: null,
        createdAt: now,
        updatedAt: now,
      }),
    );
  }

  /**
   * Đang chờ duyệt thì khoá sửa: cho sửa nghĩa là admin có thể duyệt một bản khác bản họ đã
   * đọc. Lối thoát là `withdraw()` — cùng luật với khoá học, lộ trình, bài code.
   */
  get isLockedForReview(): boolean {
    return this.props.status === 'pending_review';
  }

  edit(changes: ArticleEdit): Result<true, InvalidInput | BusinessRuleViolation> {
    if (this.isLockedForReview) {
      return Result.fail(new BusinessRuleViolation('Bài viết đang chờ duyệt. Hủy gửi duyệt trước khi sửa.'));
    }
    if (changes.title !== undefined) {
      const title = changes.title.trim();
      if (title.length === 0 || title.length > MAX_TITLE) {
        return Result.fail(new InvalidInput(`Tiêu đề phải dài 1–${MAX_TITLE} ký tự`));
      }
      this.props.title = title;
    }
    if (changes.slug !== undefined) {
      if (!SLUG_PATTERN.test(changes.slug)) {
        return Result.fail(new InvalidInput('Slug không hợp lệ', { slug: changes.slug }));
      }
      // Slug là địa chỉ công khai của bài. Đổi nó sau khi đã đăng là làm hỏng mọi liên
      // kết đã gửi đi — kể cả nút "Đọc bài viết" trong những thông báo đã phát.
      if (this.props.publishedAt !== null && changes.slug !== this.props.slug) {
        return Result.fail(new InvalidInput('Không đổi được slug của bài đã từng công khai'));
      }
      this.props.slug = changes.slug;
    }
    if (changes.excerpt !== undefined) {
      const excerpt = changes.excerpt?.trim() || null;
      if (excerpt !== null && excerpt.length > MAX_EXCERPT) {
        return Result.fail(new InvalidInput(`Tóm tắt tối đa ${MAX_EXCERPT} ký tự`));
      }
      this.props.excerpt = excerpt;
    }
    if (changes.takeaway !== undefined) this.props.takeaway = changes.takeaway?.trim() || null;
    if (changes.coverImageUrl !== undefined) {
      this.props.coverImageUrl = changes.coverImageUrl?.trim() || null;
    }
    if (changes.tagId !== undefined) this.props.tagId = changes.tagId;
    if (changes.readMinutes !== undefined) {
      if (changes.readMinutes !== null && changes.readMinutes < 1) {
        return Result.fail(new InvalidInput('Thời gian đọc phải từ 1 phút trở lên'));
      }
      this.props.readMinutes = changes.readMinutes;
    }

    this.props.updatedAt = new Date();
    this.markEdited();
    return Result.ok(true);
  }

  attachContent(contentRef: string): void {
    this.props.contentRef = contentRef;
    this.props.updatedAt = new Date();
  }

  /**
   * Gửi bài đi duyệt. Đây là thao tác của người viết.
   *
   * Cùng máy trạng thái mà khoá học và lộ trình dùng: `draft`/`changes_requested`/
   * `rejected` → `pending_review`. Người viết không tự đưa bài ra công khai được, kể cả
   * bài của chính họ — quyết định đó thuộc về admin.
   */
  submit(): Result<true, BusinessRuleViolation> {
    // `published` nằm trong danh sách này để một bài đã đăng vẫn sửa được: tác giả lưu bản
    // chỉnh rồi gửi duyệt lại. Bài vẫn công khai trong lúc chờ — xem `Course.submit`.
    const allowed: ContentStatus[] = ['draft', 'changes_requested', 'rejected', 'published'];
    if (!allowed.includes(this.props.status)) {
      return Result.fail(
        new BusinessRuleViolation(`Không gửi duyệt được từ trạng thái “${contentStatusLabel(this.props.status)}”`),
      );
    }

    const missing: string[] = [];
    if (!this.props.excerpt?.trim()) missing.push('tóm tắt');
    if (this.props.contentRef === null && this.pendingContentHtml === null) missing.push('nội dung');
    if (missing.length > 0) {
      return Result.fail(
        new BusinessRuleViolation(`Chưa gửi duyệt được, còn thiếu: ${missing.join('; ')}`, {
          missing,
        }),
      );
    }

    if (this.removalRequested) {
      return Result.fail(new BusinessRuleViolation('Đang chờ duyệt yêu cầu xin gỡ'));
    }
    this.props.liveDuringReview = this.props.status === 'published';
    this.props.revisionFeedback = null;
    this.props.editedSinceReview = false;
    this.props.status = 'pending_review';
    this.props.rejectionReason = null;
    this.props.updatedAt = new Date();
    return Result.ok(true);
  }

  /**
   * Quyết định của admin. Cùng hình dạng `Course.moderate` — bốn nhánh, cùng enum.
   *
   * Trả `firstPublish` để tầng application biết có nên phát `evt.article.published.v1`
   * hay không: duyệt lại một bài đã từng công khai KHÔNG được bắn thông báo lần nữa,
   * người đọc sẽ nhận "bài viết mới" về đúng thứ họ đọc tuần trước.
   */
  moderate(
    decision: 'approve' | 'request_changes' | 'reject' | 'archive' | 'restore' | 'revert',
    reason: string | null,
  ): Result<{ firstPublish: boolean }, BusinessRuleViolation | InvalidInput> {
    /** Hoàn tác một quyết định vừa lỡ tay — xem chú thích đầy đủ ở `Course.moderate`. */
    if (decision === 'revert') {
      const revertible: ContentStatus[] = ['rejected', 'changes_requested', 'published'];
      if (!revertible.includes(this.props.status)) {
        return Result.fail(
          new BusinessRuleViolation(
            `Không hoàn tác được từ trạng thái “${contentStatusLabel(this.props.status)}” — chỉ hoàn tác được quyết định duyệt, từ chối hoặc yêu cầu sửa`,
          ),
        );
      }
      // Bản sửa của nội dung đang công khai bị trả về (`revisionFeedback`): hoàn tác là đưa bản
      // sửa đó lại hàng chờ, bản đã duyệt vẫn công khai — không gỡ nội dung xuống.
      const revisionReturned = this.props.status === 'published' && !!this.props.revisionFeedback;
      this.props.status = 'pending_review';
      this.props.rejectionReason = null;
      this.props.liveDuringReview = revisionReturned;
      this.props.revisionFeedback = null;
      this.props.editedSinceReview = false;
      this.props.updatedAt = new Date();
      return Result.ok({ firstPublish: false });
    }

    if (decision === 'archive') {
      if (!this.isPublic) {
        return Result.fail(new BusinessRuleViolation('Chỉ gỡ được nội dung đang công khai'));
      }
      // Bắt buộc nêu lý do, cùng luật với reject/request_changes bên dưới: đây luôn là
      // admin chủ động thu hồi — kể cả khi duyệt một yêu cầu xin gỡ của tác giả, ô này chỉ
      // trống nếu gọi sai chỗ (`requestRemoval` mới là đường tác giả tự xin gỡ).
      if (!reason?.trim()) {
        return Result.fail(new InvalidInput('Phải nêu lý do khi gỡ nội dung đang công khai'));
      }
      this.props.status = 'archived';
      this.props.revisionFeedback = null;
      this.props.rejectionReason = reason.trim();
      this.props.liveDuringReview = false;
      this.props.editedSinceReview = false;
      this.props.updatedAt = new Date();
      return Result.ok({ firstPublish: false });
    }

    /**
     * Đường ra khỏi `archived` — xem chú thích cùng tên ở `Course.moderate`. Về `draft`,
     * KHÔNG về thẳng `published`: bài bị gỡ có thể đã sai hoặc vi phạm, nên đi lại quy
     * trình duyệt như mọi bản nháp khác. `publishedAt` giữ nguyên ngày phát hành đầu tiên.
     */
    if (decision === 'restore') {
      if (this.props.status !== 'archived') {
        return Result.fail(
          new BusinessRuleViolation(
            `Chỉ khôi phục được nội dung đã gỡ (đang “${contentStatusLabel(this.props.status)}”)`,
          ),
        );
      }
      this.props.status = 'draft';
      this.props.rejectionReason = null;
      this.props.updatedAt = new Date();
      return Result.ok({ firstPublish: false });
    }

    if (this.props.status !== 'pending_review') {
      return Result.fail(
        new BusinessRuleViolation(
          `Bài viết không ở trạng thái chờ duyệt (đang “${contentStatusLabel(this.props.status)}”)`,
        ),
      );
    }

    if (decision === 'approve') {
      const firstPublish = this.props.publishedAt === null;
      this.props.status = 'published';
      this.props.revisionPending = false;
      this.props.revisionFeedback = null;
      this.props.liveDuringReview = false;
      this.props.editedSinceReview = false;
      this.props.publishedAt ??= new Date();
      this.props.rejectionReason = null;
      this.props.updatedAt = new Date();
      return Result.ok({ firstPublish });
    }

    if (!reason?.trim()) {
      return Result.fail(new InvalidInput('Phải nêu lý do khi từ chối hoặc yêu cầu sửa'));
    }
    // Bản sửa của nội dung ĐANG CÔNG KHAI bị trả về: bản đã duyệt vẫn là thứ học viên dùng,
    // bản sửa nằm lại trong `pending_revision` cho tác giả sửa tiếp và gửi lại. Lý do tới tác
    // giả qua thông báo — cột `rejection_reason` trên bản `published` là dấu hiệu xin gỡ.
    if (this.props.liveDuringReview) {
      this.props.status = 'published';
      // Học viên vẫn dùng bản đã duyệt; tác giả cần thấy vì sao bản sửa bị trả về.
      this.props.revisionFeedback = reason.trim();
      this.props.liveDuringReview = false;
      this.props.editedSinceReview = true;
      this.props.rejectionReason = null;
      this.props.updatedAt = new Date();
      return Result.ok({ firstPublish: false });
    }
    this.props.status = decision === 'reject' ? 'rejected' : 'changes_requested';
    this.props.liveDuringReview = false;
    this.props.editedSinceReview = false;
    this.props.rejectionReason = reason.trim();
    this.props.updatedAt = new Date();
    return Result.ok({ firstPublish: false });
  }

  /** Huỷ gửi duyệt: bài viết đang sống trở lại `published`, còn lại về `draft`. Xem `Course.withdraw`. */
  withdraw(): Result<true, BusinessRuleViolation> {
    if (this.props.status !== 'pending_review') {
      return Result.fail(new BusinessRuleViolation('Bài viết không ở trạng thái chờ duyệt'));
    }
    // Bản chỉnh vẫn nằm trên bản đang sống mà chưa ai duyệt: gửi lại phải còn đường.
    this.props.editedSinceReview = this.props.liveDuringReview;
    this.props.status = this.props.liveDuringReview ? 'published' : 'draft';
    this.props.liveDuringReview = false;
    this.props.rejectionReason = null;
    this.props.updatedAt = new Date();
    return Result.ok(true);
  }

  archive(): Result<true, BusinessRuleViolation> {
    if (this.props.status === 'archived') {
      return Result.fail(new BusinessRuleViolation('Bài viết đã được lưu trữ'));
    }
    this.props.status = 'archived';
    this.props.revisionFeedback = null;
    this.props.liveDuringReview = false;
    this.props.editedSinceReview = false;
    this.props.updatedAt = new Date();
    return Result.ok(true);
  }

  /** Đang chờ admin duyệt yêu cầu xin gỡ — xem chú thích cùng tên ở `Course`. */
  get removalRequested(): boolean {
    return this.props.status === 'published' && this.props.rejectionReason !== null;
  }

  /** Tác giả xin gỡ bài đang công khai của mình — xem chú thích cùng tên ở `Course`. */
  requestRemoval(reason: string): Result<true, BusinessRuleViolation | InvalidInput> {
    // Đang chờ duyệt lại thì nội dung VẪN công khai; nói đúng lý do thay vì "không công khai".
    if (this.props.status === 'pending_review') {
      return Result.fail(new BusinessRuleViolation('Bài viết đang chờ duyệt. Hủy gửi duyệt trước khi xin gỡ.'));
    }
    if (this.props.status !== 'published') {
      return Result.fail(new BusinessRuleViolation('Chỉ xin gỡ được nội dung đang công khai'));
    }
    if (!reason.trim()) {
      return Result.fail(new InvalidInput('Phải nêu lý do khi xin gỡ nội dung đang công khai'));
    }
    this.props.rejectionReason = reason.trim();
    this.props.updatedAt = new Date();
    return Result.ok(true);
  }

  /** Admin từ chối yêu cầu xin gỡ — bài viết không đổi gì, chỉ xoá nguyện vọng đang chờ. */
  denyRemoval(): Result<true, BusinessRuleViolation> {
    if (!this.removalRequested) {
      return Result.fail(new BusinessRuleViolation('Không có yêu cầu xin gỡ nào đang chờ'));
    }
    this.props.rejectionReason = null;
    this.props.updatedAt = new Date();
    return Result.ok(true);
  }

  get slug(): string {
    return this.props.slug;
  }
  get title(): string {
    return this.props.title;
  }
  get excerpt(): string | null {
    return this.props.excerpt;
  }
  get takeaway(): string | null {
    return this.props.takeaway;
  }
  get coverImageUrl(): string | null {
    return this.props.coverImageUrl;
  }
  get authorId(): string | null {
    return this.props.authorId;
  }
  get tagId(): string | null {
    return this.props.tagId;
  }
  get readMinutes(): number | null {
    return this.props.readMinutes;
  }
  get status(): ContentStatus {
    return this.props.status;
  }
  get contentRef(): string | null {
    return this.props.contentRef;
  }
  get rejectionReason(): string | null {
    return this.props.rejectionReason;
  }
  get publishedAt(): Date | null {
    return this.props.publishedAt;
  }
  get editedSinceReview(): boolean {
    return this.props.editedSinceReview;
  }
  /**
   * Ghi nhận một thay đổi đã lưu trên bản đang công khai — kể cả thay đổi không đi qua `edit()`
   * (chương trình học, danh sách khoá, thân bài viết). Bản chưa công khai thì nút gửi luôn hiện.
   */
  markEdited(): void {
    if (this.props.status === 'published') {
      this.props.editedSinceReview = true;
      this.props.revisionPending = true;
    }
  }
  /** Chỉnh sửa đang giữ riêng, người đọc chưa thấy. Xem `Roadmap.stagesRevision`. */
  get stagesRevision(): boolean {
    return !!this.props.revisionPending;
  }
  get revisionFeedback(): string | null {
    return this.props.revisionFeedback ?? null;
  }
  /**
   * Bỏ bản sửa chưa duyệt. Gọi trên bản ĐÃ DUYỆT (`findById(id, { live: true })`) rồi lưu: repository
   * ghi lại đúng bản học viên đang thấy và xoá `pending_revision`.
   */
  discardRevision(): void {
    this.props.revisionPending = false;
    this.props.revisionFeedback = null;
    this.props.revisionFeedback = null;
    this.props.editedSinceReview = false;
    this.props.pendingContentHtml = null;
    this.props.updatedAt = new Date();
  }
  get pendingContentHtml(): string | null {
    return this.props.pendingContentHtml ?? null;
  }
  /** Thân bài mới (đã lọc). Tầng application ghi vào Mongo khi không còn giữ riêng. */
  setContent(contentHtml: string): void {
    this.props.pendingContentHtml = contentHtml;
    this.props.updatedAt = new Date();
    this.markEdited();
  }
  /** Thân bài đã ghi vào Mongo — gắn con trỏ và bỏ bản chờ. */
  contentStored(contentRef: string): void {
    this.props.contentRef = contentRef;
    this.props.pendingContentHtml = null;
  }
  get liveDuringReview(): boolean {
    return this.props.liveDuringReview;
  }
  /** Người học mới thấy được — kể cả khi bản cập nhật đang chờ duyệt lại. Xem `Course.isPublic`. */
  get isPublic(): boolean {
    return this.props.status === 'published' || this.props.liveDuringReview;
  }
  get createdAt(): Date {
    return this.props.createdAt;
  }
  get updatedAt(): Date {
    return this.props.updatedAt;
  }
}
