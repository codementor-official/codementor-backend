import { AggregateRoot, BusinessRuleViolation, contentStatusLabel, InvalidInput, Result } from '@codementor/kernel';

/** Khớp enum `content_status` sau migration 0018. */
export type ContentStatus =
  | 'draft'
  | 'pending_review'
  | 'changes_requested'
  | 'rejected'
  | 'published'
  | 'archived';

export type RoadmapField =
  | 'frontend'
  | 'backend'
  | 'fullstack'
  | 'mobile'
  | 'data_ai'
  | 'foundation';

export type CurrentLevel = 'none' | 'basic' | 'intermediate' | 'experienced';
export type ProgressionMode = 'linear' | 'graph' | 'free';

interface RoadmapProps {
  slug: string;
  title: string;
  shortDescription: string | null;
  description: string | null;
  field: RoadmapField;
  level: CurrentLevel;
  coverImageUrl: string | null;
  estimatedHours: number | null;
  progressionMode: ProgressionMode;
  prerequisiteNote: string | null;
  status: ContentStatus;
  createdBy: string | null;
  rejectionReason: string | null;
  /** Đang chờ duyệt lại một lộ trình đã công khai: học viên vẫn thấy nó. Chỉ `true` khi `pending_review`. */
  liveDuringReview: boolean;
  /** Bản đang công khai có thay đổi đã lưu mà chưa gửi duyệt lại. Quyết định nút "Gửi duyệt lại". */
  editedSinceReview: boolean;
  /**
   * Bản công khai có chỉnh sửa chưa được duyệt. Khi `true` và lộ trình đang công khai, các
   * props nội dung ở đây là BẢN LÀM VIỆC của tác giả: repository ghi chúng vào
   * `pending_revision`, cột công khai giữ nguyên bản đã duyệt cho tới khi admin duyệt.
   */
  revisionPending?: boolean;
  /** Lý do admin trả bản sửa của nội dung đang công khai; bản đã duyệt vẫn công khai. */
  revisionFeedback?: string | null;
  /** Mẫu chứng chỉ (`certificate_template_id`); `null` = mẫu mặc định của nền tảng. */
  certificateTemplateId?: string | null;
  /** Danh sách khóa học mới chưa ghi vào `roadmap_courses`; `null` = không đổi. */
  pendingCourses?: RoadmapCourseRef[] | null;
  publishedAt: Date | null;
  /** Chủ đề tác giả tự gắn (`roadmap_tags`). Chủ đề của khóa học bên trong KHÔNG ở đây. */
  tagIds: string[];
  updatedAt: Date;
}

export interface RoadmapCourseRef {
  courseId: string;
  isOptional: boolean;
}

export interface RoadmapEdit {
  slug?: string;
  title?: string;
  shortDescription?: string | null;
  description?: string | null;
  field?: RoadmapField;
  level?: CurrentLevel;
  coverImageUrl?: string | null;
  progressionMode?: ProgressionMode;
  prerequisiteNote?: string | null;
  /** Thay TOÀN BỘ danh sách chủ đề. Mảng rỗng = gỡ hết, vắng mặt = giữ nguyên. */
  tagIds?: string[];
}

const MAX_TITLE = 200;
/** Cùng trần với khóa học và bài tập. */
const MAX_TAGS = 8;
export const MIN_COURSES_TO_SUBMIT = 2;

/** Chỉ http/https — `javascript:` ở ô ảnh bìa là stored XSS chỗ render. */
function checkImageUrl(raw: string): InvalidInput | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return new InvalidInput('Địa chỉ ảnh không hợp lệ', { coverImageUrl: raw });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return new InvalidInput('Địa chỉ ảnh phải bắt đầu bằng http:// hoặc https://');
  }
  return null;
}

/**
 * Lộ trình học — tập khóa học có thứ tự.
 *
 * `estimated_hours` KHÔNG do người dùng nhập: nó là tổng `duration_hours` của các khóa
 * học thành phần, tính lại sau mỗi lần ghi danh sách. Cho sửa tay thì con số hiển thị
 * sẽ lệch khỏi nội dung thật ngay lần đầu ai đó thêm một khóa.
 */
export class Roadmap extends AggregateRoot<string> {
  private constructor(
    id: string,
    private props: RoadmapProps,
  ) {
    super(id);
  }

  static rehydrate(id: string, props: RoadmapProps): Roadmap {
    return new Roadmap(id, props);
  }

  static create(params: {
    id: string;
    slug: string;
    title: string;
    field: RoadmapField;
    level: CurrentLevel;
    createdBy: string;
  }): Result<Roadmap, InvalidInput> {
    const title = params.title.trim();
    if (title.length === 0) return Result.fail(new InvalidInput('Tiêu đề không được để trống'));
    if (title.length > MAX_TITLE) {
      return Result.fail(new InvalidInput(`Tiêu đề tối đa ${MAX_TITLE} ký tự`));
    }

    return Result.ok(
      new Roadmap(params.id, {
        slug: params.slug,
        title,
        shortDescription: null,
        description: null,
        field: params.field,
        level: params.level,
        coverImageUrl: null,
        estimatedHours: null,
        progressionMode: 'graph',
        prerequisiteNote: null,
        status: 'draft',
        createdBy: params.createdBy,
        rejectionReason: null,
        liveDuringReview: false,
        editedSinceReview: false,
        publishedAt: null,
        tagIds: [],
        updatedAt: new Date(),
      }),
    );
  }

  get slug(): string {
    return this.props.slug;
  }
  get tagIds(): string[] {
    return this.props.tagIds;
  }
  get title(): string {
    return this.props.title;
  }
  get shortDescription(): string | null {
    return this.props.shortDescription;
  }
  get description(): string | null {
    return this.props.description;
  }
  get field(): RoadmapField {
    return this.props.field;
  }
  get level(): CurrentLevel {
    return this.props.level;
  }
  get coverImageUrl(): string | null {
    return this.props.coverImageUrl;
  }
  get estimatedHours(): number | null {
    return this.props.estimatedHours;
  }
  get progressionMode(): ProgressionMode {
    return this.props.progressionMode;
  }
  get prerequisiteNote(): string | null {
    return this.props.prerequisiteNote;
  }
  get status(): ContentStatus {
    return this.props.status;
  }
  get createdBy(): string | null {
    return this.props.createdBy;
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
  /**
   * Chỉnh sửa đang được giữ riêng, học viên chưa thấy. CHỈ `approve` gộp bản làm việc vào cột
   * chính: gỡ/từ chối cũng không được gộp, vì học viên đã ghi danh vẫn mở được lộ trình đã gỡ.
   */
  /** Mẫu chứng chỉ gắn vào — `null` = mẫu mặc định. Đổi trên bản công khai cũng phải qua duyệt. */
  get certificateTemplateId(): string | null {
    return this.props.certificateTemplateId ?? null;
  }
  setCertificateTemplate(templateId: string | null): void {
    this.props.certificateTemplateId = templateId;
    this.props.updatedAt = new Date();
    this.markEdited();
  }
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
    this.props.updatedAt = new Date();
  }
  get pendingCourses(): RoadmapCourseRef[] | null {
    return this.props.pendingCourses ?? null;
  }
  /** Thay danh sách khóa học; repository ghi vào `roadmap_courses` hoặc vào bản chờ duyệt. */
  setCourses(courses: RoadmapCourseRef[]): void {
    this.props.pendingCourses = courses.map(({ courseId, isOptional }) => ({ courseId, isOptional }));
    this.props.updatedAt = new Date();
    this.markEdited();
  }
  get liveDuringReview(): boolean {
    return this.props.liveDuringReview;
  }
  /** Người học mới thấy được — kể cả khi bản cập nhật đang chờ duyệt lại. Xem `Course.isPublic`. */
  get isPublic(): boolean {
    return this.props.status === 'published' || this.props.liveDuringReview;
  }
  get updatedAt(): Date {
    return this.props.updatedAt;
  }

  get isLockedForReview(): boolean {
    return this.props.status === 'pending_review';
  }

  get isDeletable(): boolean {
    return !this.isPublic;
  }

  /** Đang chờ admin duyệt yêu cầu xin gỡ — xem chú thích cùng tên ở `Course`. */
  get removalRequested(): boolean {
    return this.props.status === 'published' && this.props.rejectionReason !== null;
  }

  edit(edit: RoadmapEdit): Result<true, InvalidInput | BusinessRuleViolation> {
    if (this.isLockedForReview) {
      return Result.fail(
        new BusinessRuleViolation('Lộ trình đang chờ duyệt. Hủy gửi duyệt trước khi sửa.'),
      );
    }

    // Đổi slug sau khi công khai là làm hỏng mọi đường dẫn đã phát ra ngoài. Trước đó
    // thì phải cho sửa: lộ trình được tạo bằng tiêu đề tạm, và nếu không sửa được thì
    // slug vô nghĩa đó nằm lại trong URL vĩnh viễn.
    // Có bản sửa chờ duyệt thì slug cũng khoá: bản sửa không mang slug, đổi lúc này là mất.
    if (edit.slug !== undefined && edit.slug !== this.props.slug) {
      if (this.props.status === 'published' || this.stagesRevision) {
        return Result.fail(
          new BusinessRuleViolation('Lộ trình đã công khai thì không đổi được slug'),
        );
      }
      const slug = edit.slug.trim().toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{1,78}[a-z0-9])$/.test(slug)) {
        return Result.fail(
          new InvalidInput(
            'Slug phải dài 3–80 ký tự, chỉ gồm chữ thường, số và gạch ngang, không bắt đầu/kết thúc bằng gạch',
            { slug: edit.slug },
          ),
        );
      }
      this.props.slug = slug;
    }

    if (edit.title !== undefined) {
      const title = edit.title.trim();
      if (title.length === 0) return Result.fail(new InvalidInput('Tiêu đề không được để trống'));
      if (title.length > MAX_TITLE) {
        return Result.fail(new InvalidInput(`Tiêu đề tối đa ${MAX_TITLE} ký tự`));
      }
      this.props.title = title;
    }

    if (edit.coverImageUrl !== undefined) {
      const trimmed = edit.coverImageUrl?.trim() || null;
      if (trimmed) {
        const invalid = checkImageUrl(trimmed);
        if (invalid) return Result.fail(invalid);
      }
      this.props.coverImageUrl = trimmed;
    }

    if (edit.shortDescription !== undefined) {
      this.props.shortDescription = edit.shortDescription?.trim() || null;
    }
    if (edit.description !== undefined) this.props.description = edit.description?.trim() || null;
    if (edit.prerequisiteNote !== undefined) {
      this.props.prerequisiteNote = edit.prerequisiteNote?.trim() || null;
    }
    if (edit.field !== undefined) this.props.field = edit.field;
    if (edit.level !== undefined) this.props.level = edit.level;
    if (edit.progressionMode !== undefined) this.props.progressionMode = edit.progressionMode;

    if (edit.tagIds !== undefined) {
      const unique = [...new Set(edit.tagIds)];
      if (unique.length > MAX_TAGS) {
        return Result.fail(new InvalidInput(`Mỗi lộ trình tối đa ${MAX_TAGS} chủ đề`));
      }
      this.props.tagIds = unique;
    }

    this.props.updatedAt = new Date();
    this.markEdited();
    return Result.ok(true);
  }

  /** Tổng hợp từ khóa học con — gọi sau mỗi lần ghi danh sách, không nhận từ người dùng. */
  recalculateEstimatedHours(courseHours: (number | null)[]): void {
    const total = courseHours.reduce<number>((sum, hours) => sum + (hours ?? 0), 0);
    // Cột có CHECK `> 0`, nên tổng bằng 0 phải là NULL chứ không phải 0.
    this.props.estimatedHours = total > 0 ? total : null;
    this.props.updatedAt = new Date();
  }

  /**
   * Gửi duyệt. Lộ trình chứa khóa học chưa công khai thì học viên sẽ gặp lỗ hổng giữa
   * đường, nên điều kiện này kiểm cả nội dung con chứ không chỉ chính nó.
   */
  submit(courses: { status: ContentStatus }[]): Result<true, BusinessRuleViolation> {
    // `published` nằm trong danh sách này để một lộ trình đã đăng vẫn sửa được: tác giả
    // lưu bản chỉnh rồi gửi duyệt lại. Lộ trình vẫn công khai trong lúc chờ — xem `Course.submit`.
    const allowed: ContentStatus[] = ['draft', 'changes_requested', 'rejected', 'published'];
    if (!allowed.includes(this.props.status)) {
      return Result.fail(
        new BusinessRuleViolation(`Không gửi duyệt được từ trạng thái “${contentStatusLabel(this.props.status)}”`),
      );
    }

    const missing: string[] = [];
    if (courses.length < MIN_COURSES_TO_SUBMIT) {
      missing.push(`tối thiểu ${MIN_COURSES_TO_SUBMIT} khóa học (đang có ${courses.length})`);
    }
    const unpublished = courses.filter((course) => course.status !== 'published').length;
    if (unpublished > 0) {
      missing.push(`${unpublished} khóa học chưa được công khai`);
    }
    if (!this.props.description?.trim()) missing.push('mô tả');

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
   * Quyết định của admin. Xem `Exercise.moderate` — cùng máy trạng thái, khác enum:
   * `content_status` không có `hidden`, nên tác giả tự gỡ cũng đi qua `archived`.
   */
  moderate(
    decision: 'approve' | 'request_changes' | 'reject' | 'archive' | 'restore' | 'revert',
    reason: string | null,
  ): Result<true, BusinessRuleViolation | InvalidInput> {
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
      return Result.ok(true);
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
      return Result.ok(true);
    }

    /**
     * Đường ra khỏi `archived` — trước đây không có, và đó là bẫy chứ không phải luật:
     * với `content_status` thì tác giả tự gỡ cũng rơi vào `archived`, nên "gỡ" mà không
     * bật lại được nghĩa là mọi lần gỡ đều vĩnh viễn. Khôi phục xong phải cứu bằng UPDATE
     * thẳng vào CSDL, tức là đi vòng qua đúng tầng sinh ra để chặn điều đó.
     *
     * Về `draft`, KHÔNG về thẳng `published`: nội dung bị gỡ có thể đã sai hoặc vi phạm,
     * nên nó đi lại quy trình duyệt như mọi bản nháp khác. `publishedAt` giữ nguyên ngày
     * phát hành đầu tiên — xem `moderate` ở nhánh `approve`.
     */
    if (decision === 'restore') {
      if (this.props.status !== 'archived') {
        return Result.fail(
          new BusinessRuleViolation(`Chỉ khôi phục được nội dung đã gỡ (đang “${contentStatusLabel(this.props.status)}”)`),
        );
      }
      this.props.status = 'draft';
      this.props.rejectionReason = null;
      this.props.updatedAt = new Date();
      return Result.ok(true);
    }

    /**
     * `approve` đi được từ `rejected` và `changes_requested`, không riêng `pending_review`.
     *
     * Admin từ chối rồi nghĩ lại là chuyện có thật, và lộ trình lúc đó vẫn đúng nguyên bản
     * họ vừa đọc — không có gì phải xem lại. Thiếu đường này thì cách duy nhất để sửa một
     * quyết định của admin là nhờ tác giả gửi lại, tức là bắt người ngoài chịu hậu quả của
     * cái nhấn nhầm.
     *
     * `reject` và `request_changes` thì vẫn chỉ từ `pending_review`: từ chối thứ chưa ai
     * gửi là trả lời một câu hỏi chưa được hỏi.
     */
    const allowed: ContentStatus[] =
      decision === 'approve'
        ? ['pending_review', 'rejected', 'changes_requested']
        : ['pending_review'];
    if (!allowed.includes(this.props.status)) {
      return Result.fail(
        new BusinessRuleViolation(
          decision === 'approve'
            ? `Lộ trình không ở trạng thái duyệt được (đang “${contentStatusLabel(this.props.status)}”)`
            : `Lộ trình không ở trạng thái chờ duyệt (đang “${contentStatusLabel(this.props.status)}”)`,
        ),
      );
    }

    if (decision === 'approve') {
      this.props.status = 'published';
      this.props.revisionPending = false;
      this.props.revisionFeedback = null;
      this.props.liveDuringReview = false;
      this.props.editedSinceReview = false;
      this.props.publishedAt ??= new Date();
      this.props.rejectionReason = null;
      this.props.updatedAt = new Date();
      return Result.ok(true);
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
      return Result.ok(true);
    }
    this.props.status = decision === 'reject' ? 'rejected' : 'changes_requested';
    this.props.liveDuringReview = false;
    this.props.editedSinceReview = false;
    this.props.rejectionReason = reason.trim();
    this.props.updatedAt = new Date();
    return Result.ok(true);
  }

  /** Tác giả xin gỡ lộ trình đang công khai của mình — xem chú thích cùng tên ở `Course`. */
  requestRemoval(reason: string): Result<true, BusinessRuleViolation | InvalidInput> {
    // Đang chờ duyệt lại thì nội dung VẪN công khai; nói đúng lý do thay vì "không công khai".
    if (this.props.status === 'pending_review') {
      return Result.fail(new BusinessRuleViolation('Lộ trình đang chờ duyệt. Hủy gửi duyệt trước khi xin gỡ.'));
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

  /** Admin từ chối yêu cầu xin gỡ — lộ trình không đổi gì, chỉ xoá nguyện vọng đang chờ. */
  denyRemoval(): Result<true, BusinessRuleViolation> {
    if (!this.removalRequested) {
      return Result.fail(new BusinessRuleViolation('Không có yêu cầu xin gỡ nào đang chờ'));
    }
    this.props.rejectionReason = null;
    this.props.updatedAt = new Date();
    return Result.ok(true);
  }

  /** Huỷ gửi duyệt: lộ trình đang sống trở lại `published`, còn lại về `draft`. Xem `Course.withdraw`. */
  withdraw(): Result<true, BusinessRuleViolation> {
    if (this.props.status !== 'pending_review') {
      return Result.fail(new BusinessRuleViolation('Lộ trình không ở trạng thái chờ duyệt'));
    }
    // Bản chỉnh vẫn nằm trên bản đang sống mà chưa ai duyệt: gửi lại phải còn đường.
    this.props.editedSinceReview = this.props.liveDuringReview;
    this.props.status = this.props.liveDuringReview ? 'published' : 'draft';
    this.props.liveDuringReview = false;
    this.props.rejectionReason = null;
    this.props.updatedAt = new Date();
    return Result.ok(true);
  }
}
