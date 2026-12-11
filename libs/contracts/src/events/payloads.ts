import type { AudienceType } from './audience';
import type { TOPICS } from './topics';

/* ---------------------------------------------------------------- Identity */

export interface UserProvisionedV1 {
  userId: string;
  externalId: string;
  email: string;
  displayName: string;
}

/** Email `token` as a link to the client's `/reset-password` page until `expiresAt`. */
export interface PasswordResetEmailV1 {
  email: string;
  displayName: string;
  token: string;
  expiresAt: string;
}

/* ---------------------------------------------------------------- Document */

export interface DocumentUploadedV1 {
  documentId: string;
  groupId: string;
  uploaderId: string;
  docType: string;
  storageKey: string | null;
  url: string | null;
}

export interface DocumentAnalyzeV1 {
  documentId: string;
  storageKey: string | null;
  url: string | null;
  docType: string;
}

export interface DocumentAnalyzedV1 {
  documentId: string;
  verdict: 'valid' | 'warning' | 'invalid';
  findings: string[];
  model: string;
}

export interface DocumentModeratedV1 {
  documentId: string;
  groupId: string;
  status: 'published' | 'changes' | 'rejected' | 'hidden';
  moderatedBy: string;
}

/* ---------------------------------------------------------------- Exercise */

export interface ExerciseGenerateV1 {
  requestId: string;
  requestedBy: string;
  /** null = sinh cho catalog chung; có giá trị = sinh cho một nhóm. */
  groupId: string | null;
  topic: string;
  difficulty: 'easy' | 'medium' | 'hard';
  language: string;
}

export interface ExerciseGeneratedV1 {
  requestId: string;
  /** Chỉ là BẢN NHÁP — người soạn phải xem và xuất bản thủ công. */
  draft: {
    title: string;
    statement: string;
    constraints: string[];
    testCases: { input: string; expected: string; visibility: 'public' | 'hidden' }[];
  };
  model: string;
}

/**
 * `title` và `slug` đi kèm payload thay vì để consumer gọi ngược lại exercise-service.
 *
 * Consumer chính là notification-service, và nó cần đúng hai trường này để dựng câu
 * thông báo. Gọi HTTP ngược lại sẽ khiến việc tạo thông báo hỏng mỗi khi service nguồn
 * sập — đúng lúc hệ thống đang yếu nhất. Đây cũng là lý do payload là ẢNH CHỤP: đổi tên
 * bài sau đó không làm đổi thông báo đã gửi, và như vậy mới đúng.
 */
export interface ExercisePublishedV1 {
  exerciseId: string;
  visibility: 'public' | 'group';
  title: string;
  slug: string | null;
}

/* ------------------------------------------------------- Submission / Judge */

export interface SubmissionCreatedV1 {
  submissionId: string;
  userId: string;
  exerciseId: string;
  assignmentId: string | null;
  language: string;
  attemptNumber: number;
}

/**
 * Cách chấm một bài ở chế độ chữ ký hàm: học viên chỉ viết thân hàm, judge sinh driver bao
 * quanh và so sánh **giá trị trả về**.
 *
 * Đây là ảnh chụp, không phải tham chiếu: judge không đọc DB, nên đổi đề sau khi phát lệnh
 * không làm đổi cách bài nộp này được chấm.
 */
/** Nút Type IR — độc lập ngôn ngữ. `{ kind: "list", of: { kind: "float" } }`. */
export interface TypeIRV1 {
  kind: string;
  of?: TypeIRV1;
  key?: TypeIRV1;
  value?: TypeIRV1;
}

export interface JudgeSpecV1 {
  /** snake_case; judge tự đổi sang camelCase cho JS/Java/Go/PHP. */
  functionName: string;
  /**
   * Bắt buộc với ngôn ngữ kiểu tĩnh (Java, Go, C, C++): driver khai báo biến và gọi hàm theo
   * đúng kiểu này. Python và JavaScript bỏ qua.
   */
  parameters?: { name: string; type: TypeIRV1 }[];
  returnType?: TypeIRV1;
  /** `exact` mặc định. `float` so sánh có sai số, `unordered` so như đa tập. */
  judgeMode?: 'exact' | 'float' | 'unordered';
  judgeConfig?: { absEps?: number; relEps?: number };
  /** Tăng mỗi khi đổi chữ ký / test case; ghi lại để biết bài nộp cũ chấm theo bộ nào. */
  judgeVersion?: number;
}

/**
 * Judge nhận ĐỦ dữ liệu trong payload và không gọi HTTP sang service nào —
 * nhờ vậy nó chạy được kể cả khi các service khác đang sập.
 */
export interface JudgeRunV1 {
  submissionId: string;
  language: string;
  sourceCode: string;
  timeLimitMs: number;
  memoryLimitKb: number;
  /**
   * Vắng mặt = chế độ stdin/stdout cũ. Judge rẽ nhánh theo trường này chứ không theo một cột
   * `ioMode` riêng, để bài cũ chạy nguyên vẹn mà không phải migrate gì.
   */
  spec?: JudgeSpecV1;
  testCases: {
    order: number;
    /** stdin/stdout mode. */
    input?: string;
    /** function mode: tham số theo VỊ TRÍ, khớp thứ tự `signature.parameters`. */
    args?: unknown[];
    /** Chuỗi ở mode cũ; giá trị JSON bất kỳ ở function mode. */
    expected?: unknown;
    weight: number;
  }[];
}

export interface JudgeStartedV1 {
  submissionId: string;
  worker: string;
}

export interface JudgeCompletedV1 {
  submissionId: string;
  verdict:
    'accepted' | 'wrong_answer' | 'compile_error' | 'runtime_error' | 'timeout' | 'memory_exceeded';
  score: number;
  passedTests: number;
  totalTests: number;
  runtimeMs: number;
  memoryKb: number;
  /** _id của tài liệu chi tiết trong MongoDB submission_run_details. */
  runDetailRef: string | null;
}

/**
 * Phát bởi **submission-service** SAU KHI đã ghi verdict — không phải bởi judge.
 *
 * Judge chỉ biết chạy code; nó không biết gì về tiến độ luyện tập hay XP. Nếu để judge
 * phát sự kiện này thì hai service cùng công bố trạng thái nghiệp vụ của bài nộp.
 */
export interface SubmissionEvaluatedV1 {
  submissionId: string;
  userId: string;
  exerciseId: string;
  assignmentId: string | null;
  accepted: boolean;
  score: number;
  /** True only when this evaluation is the learner's first accepted result for the exercise. */
  firstAccepted: boolean;
  /** XP thưởng khi lần ĐẦU giải được; 0 nếu người này đã giải bài đó trước đó. */
  xpAwarded: number;
}

/* ---------------------------------------------------------------- Learning */

/**
 * Judge vừa chấm ĐẠT một bài code mà người học mở từ trong một khóa học.
 *
 * Phát từ đường HTTP `POST /judge/run`, và CHỈ khi request mang theo `context` — luyện tập
 * tự do ở /practice không có khóa học nào để ghi tiến độ, nên không phát gì cả.
 *
 * Đây là `evt.*` chứ không phải `cmd.*` một cách có chủ đích: judge kể lại việc đã xảy ra,
 * còn "việc này có tính là hoàn thành bài học không" là quyết định của learning-service —
 * nó mới là nơi biết bài học có thuộc khóa đó không và người học đã ghi danh chưa. Judge
 * không được phép ra lệnh ghi tiến độ.
 */
export interface ExerciseSolvedV1 {
  /**
   * `sub` của Keycloak, KHÔNG phải `users.id`.
   *
   * Judge chỉ có claim trong token; ánh xạ sang khoá chính của ta nằm ở `users.external_id`
   * và là việc của consumer. Đặt tên đúng thứ nó chứa để không ai vô tình dùng nó làm khoá
   * ngoại — một `userId` sai loại sẽ lặng lẽ không khớp hàng nào thay vì báo lỗi.
   */
  externalUserId: string;
  exerciseId: string;
  courseId: string;
  lessonId: string;
  score: number;
  solvedAt: string;
}

export interface LessonCompletedV1 {
  userId: string;
  lessonId: string;
  courseId: string;
  completedAt: string;
}

export interface CourseCompletedV1 {
  userId: string;
  courseId: string;
  roadmapId: string | null;
}

/** Phát khi admin duyệt (`moderate('approve')`), tức lúc khoá học thực sự mở cho người học. */
export interface CoursePublishedV1 {
  courseId: string;
  slug: string;
  title: string;
  /** Tên hiển thị của giảng viên, đã phân giải sẵn — xem ghi chú ở `ExercisePublishedV1`. */
  lecturerName: string | null;
}

export interface RoadmapPublishedV1 {
  roadmapId: string;
  slug: string;
  title: string;
}

/** Bản sửa của khoá đang công khai vừa được duyệt. Một lô người nhận — xem `TOPICS.COURSE_UPDATED`. */
export interface CourseUpdatedV1 {
  courseId: string;
  slug: string;
  title: string;
  /** Ghi chú tác giả viết lúc gửi duyệt lại ("đã sửa gì"); `null` nếu không có. */
  changeNote: string | null;
  recipientExternalIds: string[];
}

/** Bản sửa của lộ trình đang công khai vừa được duyệt. Một lô người nhận. */
export interface RoadmapUpdatedV1 {
  roadmapId: string;
  slug: string;
  title: string;
  recipientExternalIds: string[];
}

/** Phát khi admin bấm đăng, và chỉ ở lần đầu tiên. */
export interface ArticlePublishedV1 {
  articleId: string;
  slug: string;
  title: string;
  /** Tóm tắt do người viết soạn; bắt buộc phải có mới đăng được bài. */
  excerpt: string | null;
}

/* -------------------------------------------------------------- Kiểm duyệt */

/**
 * Bốn loại nội dung đi qua cùng một máy trạng thái duyệt. Chuỗi giống `ReferenceType`
 * bên notification-service ("POST" chứ không phải "ARTICLE" — từ vựng hướng ra ngoài).
 */
export type ReviewableKind = 'COURSE' | 'ROADMAP' | 'EXERCISE' | 'POST';

/**
 * Giảng viên bấm "Gửi duyệt".
 *
 * `authorName` đi kèm payload thay vì để consumer gọi ngược lại — cùng lý do đã ghi ở
 * `ExercisePublishedV1`: thông báo là ảnh chụp, và dựng nó không được phụ thuộc vào việc
 * service nguồn còn sống hay không.
 */
export interface ContentReviewRequestedV1 {
  kind: ReviewableKind;
  contentId: string;
  slug: string | null;
  title: string;
  authorName: string | null;
  /**
   * Ghi chú tác giả viết khi bấm gửi duyệt. `null` ở lần gửi ĐẦU (chưa có quyết định nào
   * để giải thích); bắt buộc ở những lần gửi LẠI, vì đó là câu trả lời cho "tôi vừa từ
   * chối bài này tuần trước, giờ có gì khác?" — không có nó thì người duyệt phải tự đọc
   * lại toàn bộ nội dung để đoán.
   */
  note?: string | null;
}

/**
 * Giảng viên bấm "Xin gỡ" một nội dung đang công khai. Người nhận là ADMIN.
 *
 * `reason` KHÔNG nullable, khác `ContentModeratedV1`: domain bắt buộc nêu lý do mới xin
 * gỡ được (`requestRemoval` trả `InvalidInput` khi rỗng), và lý do chính là thứ admin
 * đọc để quyết. Một yêu cầu xin gỡ không có lý do thì không có gì để duyệt.
 */
export interface ContentRemovalRequestedV1 {
  kind: ReviewableKind;
  contentId: string;
  slug: string | null;
  title: string;
  reason: string;
  authorName: string | null;
}

/**
 * Admin đã quyết. Gửi riêng cho tác giả, nên payload mang `authorExternalId`.
 *
 * `sub` của Keycloak chứ không phải `users.id`: realtime-service chỉ biết danh tính từ
 * token bắt tay và cố tình không đọc bảng `users` của service khác. Dùng `users.id` ở đây
 * đồng nghĩa thông báo vẫn lưu đúng nhưng không bao giờ đẩy được xuống máy tác giả.
 */
export interface ContentModeratedV1 {
  kind: ReviewableKind;
  contentId: string;
  slug: string | null;
  title: string;
  /**
   * `deny_removal` không phải một nhánh của `moderate()` — nó là admin từ chối yêu cầu
   * XIN GỠ mà tác giả tự gửi (xem `requestRemoval`/`denyRemoval` ở domain model). Dùng
   * chung sự kiện này thay vì mở một topic riêng vì hình dạng thông báo giống hệt: gửi
   * riêng cho tác giả, kèm lý do, kèm tên người quyết.
   */
  decision:
    | 'approve'
    | 'request_changes'
    | 'reject'
    | 'archive'
    | 'deny_removal'
    /**
     * Hai nhánh KHÔNG sinh thông báo — `fromContentModerated` trả `null` cho chúng — mà
     * vẫn phải phát sự kiện, vì đây là nguồn dữ liệu duy nhất của nhật ký kiểm toán.
     * `restore` đưa nội dung đã gỡ về nháp, `revert` rút lại một quyết định lỡ tay; cả
     * hai đều chưa phải phán quyết để báo cho tác giả, nhưng cả hai đều là việc một quản
     * trị viên đã làm và phải trả lời được "ai, lúc nào".
     */
    | 'restore'
    | 'revert';
  /** Bắt buộc có khi từ chối hoặc yêu cầu sửa — đó là câu tác giả sẽ đọc. */
  reason: string | null;
  authorExternalId: string;
  /** Tên người vừa ra quyết định — lấy thẳng từ token của họ, không cần tra bảng. */
  moderatorName: string;
  /**
   * `sub` Keycloak của người vừa quyết. Nhật ký kiểm toán cần một danh tính tra ngược
   * được, không chỉ một cái tên hiển thị — hai quản trị viên trùng tên là chuyện có thật,
   * và một dòng nhật ký không chỉ đúng được một người thì không phải nhật ký kiểm toán.
   */
  moderatorExternalId: string;
}

/* ------------------------------------------------------------- Notification */

/**
 * Thông báo do admin soạn tay. Khác mọi event còn lại ở chỗ nội dung là do người viết,
 * không phải do notification-service dựng từ dữ liệu nghiệp vụ.
 */
export interface AdminAnnouncementCreatedV1 {
  announcementId: string;
  title: string;
  message: string;
}

/**
 * Một thông báo đã nằm trong MongoDB. realtime-service chỉ việc đẩy xuống client.
 *
 * Payload mang ĐỦ nội dung để hiển thị: realtime-service không sở hữu bảng nào và không
 * được phép đọc Mongo của notification-service, nên nếu thiếu trường nào ở đây thì
 * client sẽ nhận một thông báo rỗng.
 */
export interface NotificationCreatedV1 {
  notificationId: string;
  type: string;
  title: string;
  message: string;
  /**
   * Ai được nhận. `ALL` là mọi người đã đăng nhập; `ROLE`/`USER` thì `audienceKey` mang
   * tên vai trò hoặc `sub` Keycloak của đúng một người.
   *
   * realtime-service lấy tên phòng từ đúng hai trường này (`audienceRoom`) — nó không có
   * cách nào khác để biết đẩy cho ai, vì nó không đọc Mongo của notification-service.
   */
  audienceType: AudienceType;
  audienceKey: string | null;
  referenceType: string | null;
  referenceId: string | null;
  actionLabel: string | null;
  actionUrl: string | null;
  createdAt: string;
}

/* --------------------------------------------------------------- Workspace */

export interface ReminderSourceChangedV1 {
  entityType: 'ASSIGNMENT' | 'GROUP_EXERCISE' | 'SUBMISSION' | 'COURSE' | 'ROADMAP' | 'MEMBERSHIP' | 'SETTINGS';
  entityId: string;
  change: 'INSERT' | 'UPDATE' | 'DELETE' | 'SYNC';
  changedAt: string;
  submissionId?: string;
  deadlineChanged?: boolean;
  verdict?: string;
}

export interface AssignmentCreatedV1 {
  groupId: string;
  workspaceSlug: string;
  workspaceName: string;
  groupExerciseId: string;
  exerciseId: string;
  memberIds: string[];
  memberExternalIds: string[];
  exerciseTitle: string;
  dueAt: string | null;
}

export interface AssignmentReminderV1 {
  groupId: string;
  workspaceSlug: string;
  workspaceName: string;
  assignmentId: string;
  exerciseTitle: string;
  memberExternalId: string;
  dueAt: string;
  kind: 'due_soon' | 'overdue';
}

export interface AssignmentReviewedV1 {
  groupId: string;
  assignmentId: string;
  memberId: string;
  reviewStatus: 'approved' | 'needsfix';
  reviewedBy: string;
}

export interface WorkspaceJoinReviewedV1 {
  groupId: string;
  workspaceSlug: string;
  workspaceName: string;
  memberExternalId: string;
  decision: 'approved' | 'rejected';
}

export interface WorkspaceMessageCreatedV1 {
  groupId: string;
  workspaceSlug: string;
  workspaceName: string;
  messageId: string;
  senderName: string;
  contentPreview: string;
  recipientExternalIds: string[];
}

/** Một dòng nhật ký kiểm toán, ghi bởi core-service. Ảnh chụp người thao tác lúc đó. */
export interface AuditRecordedV1 {
  actorExternalId: string;
  actorName: string;
  /** Động từ quá khứ, chấm phân cấp: `certificate.revoked`, `workspace.archived`… */
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface WorkspaceActivityV1 {
  groupId: string;
  entityId: string;
  action: 'document_pending' | 'document_published' | 'document_rejected' | 'document_hidden' | 'document_deleted' | 'exercise_hidden' | 'exercise_deleted' | 'member_joined' | 'member_left' | 'member_removed' | 'member_role_changed' | 'join_requested' | 'ownership_offered';
  actorUserId: string | null;
  memberUserId: string | null;
  role?: string | null;
  reason?: string | null;
  /** Cho realtime-service (không đọc DB) đẩy socket của người bị xoá ra khỏi phòng chat. */
  memberExternalId?: string | null;
  workspaceSlug?: string;
}

/* ------------------------------------------------------------------ Mapping */

/**
 * Ánh xạ topic → kiểu payload. Producer và consumer đều đi qua map này nên không thể
 * ghép sai cặp topic/payload — lỗi sẽ hiện lúc biên dịch thay vì lúc chạy.
 */
export interface CommerceUpdatedV1 {
  recipientExternalId: string;
  title: string;
  message: string;
  actionUrl: string;
  entityId: string;
  /** `false` keeps the notice in the app only; absent means it may also be emailed. */
  email?: boolean;
}

export interface CertificateIssuedV1 {
  recipientExternalId: string;
  certificateId: string;
  /** Mã xác thực công khai — đường dẫn `/certificates/:code` bên client. */
  code: string;
  subject: 'course' | 'roadmap';
  subjectId: string;
  subjectTitle: string;
  recipientName: string;
}

export interface TopicPayloadMap {
  [TOPICS.USER_PROVISIONED]: UserProvisionedV1;
  [TOPICS.PASSWORD_RESET_EMAIL]: PasswordResetEmailV1;

  [TOPICS.DOCUMENT_UPLOADED]: DocumentUploadedV1;
  [TOPICS.DOCUMENT_ANALYZE]: DocumentAnalyzeV1;
  [TOPICS.DOCUMENT_ANALYZED]: DocumentAnalyzedV1;
  [TOPICS.DOCUMENT_MODERATED]: DocumentModeratedV1;

  [TOPICS.EXERCISE_GENERATE]: ExerciseGenerateV1;
  [TOPICS.EXERCISE_GENERATED]: ExerciseGeneratedV1;
  [TOPICS.EXERCISE_PUBLISHED]: ExercisePublishedV1;

  [TOPICS.SUBMISSION_CREATED]: SubmissionCreatedV1;
  [TOPICS.JUDGE_RUN]: JudgeRunV1;
  [TOPICS.JUDGE_STARTED]: JudgeStartedV1;
  [TOPICS.JUDGE_COMPLETED]: JudgeCompletedV1;
  [TOPICS.SUBMISSION_EVALUATED]: SubmissionEvaluatedV1;
  [TOPICS.EXERCISE_SOLVED]: ExerciseSolvedV1;

  [TOPICS.LESSON_COMPLETED]: LessonCompletedV1;
  [TOPICS.COURSE_COMPLETED]: CourseCompletedV1;
  [TOPICS.COURSE_PUBLISHED]: CoursePublishedV1;
  [TOPICS.ROADMAP_PUBLISHED]: RoadmapPublishedV1;
  [TOPICS.COURSE_UPDATED]: CourseUpdatedV1;
  [TOPICS.ROADMAP_UPDATED]: RoadmapUpdatedV1;
  [TOPICS.ARTICLE_PUBLISHED]: ArticlePublishedV1;

  [TOPICS.CONTENT_REVIEW_REQUESTED]: ContentReviewRequestedV1;
  [TOPICS.CONTENT_REMOVAL_REQUESTED]: ContentRemovalRequestedV1;
  [TOPICS.CONTENT_MODERATED]: ContentModeratedV1;
  [TOPICS.AUDIT_RECORDED]: AuditRecordedV1;

  [TOPICS.ADMIN_ANNOUNCEMENT_CREATED]: AdminAnnouncementCreatedV1;
  [TOPICS.NOTIFICATION_CREATED]: NotificationCreatedV1;
  [TOPICS.COMMERCE_UPDATED]: CommerceUpdatedV1;
  [TOPICS.CERTIFICATE_ISSUED]: CertificateIssuedV1;
  [TOPICS.REMINDER_SOURCE_CHANGED]: ReminderSourceChangedV1;

  [TOPICS.ASSIGNMENT_CREATED]: AssignmentCreatedV1;
  [TOPICS.ASSIGNMENT_REMINDER]: AssignmentReminderV1;
  [TOPICS.ASSIGNMENT_REVIEWED]: AssignmentReviewedV1;
  [TOPICS.WORKSPACE_MESSAGE_CREATED]: WorkspaceMessageCreatedV1;
  [TOPICS.WORKSPACE_JOIN_REVIEWED]: WorkspaceJoinReviewedV1;
  [TOPICS.WORKSPACE_ACTIVITY]: WorkspaceActivityV1;
}
