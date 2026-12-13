import type { TopicName, TopicPayloadMap } from '@codementor/contracts';
import type { JudgeResult, SubmissionRecord } from './submission';
import type { SubmissionStats } from './submission-stats';

export interface CreateSubmissionInput {
  userId: string;
  exerciseId: string;
  assignmentId: string | null;
  language: string;
  sourceCode: string;
  isLate: boolean;
  /** Khoá client gửi kèm để lần gửi lại cùng một lượt nộp không tạo bài mới. */
  idempotencyKey: string | null;
}

/** Event ghi vào outbox trong CÙNG transaction với thay đổi của bài nộp. */
export type StagedEvent = {
  [T in TopicName]: { topic: T; payload: TopicPayloadMap[T]; correlationId?: string };
}[TopicName];

/** Dựng event từ bản ghi vừa ghi — id, attemptNumber, verdict chỉ có sau khi ghi. */
export type EventsFor = (record: SubmissionRecord) => StagedEvent[];

/** `idempotencyKey` đã gắn với một bài nộp có sẵn của người này. */
export class DuplicateSubmissionError extends Error {
  constructor(readonly existing: SubmissionRecord) {
    super('Idempotency key đã được dùng');
  }
}

export interface SubmissionPage {
  items: SubmissionRecord[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface SubmissionRepository {
  /** Ném `DuplicateSubmissionError` nếu `idempotencyKey` đã có bài nộp. */
  createPending(input: CreateSubmissionInput, events: EventsFor): Promise<SubmissionRecord>;
  complete(id: string, result: JudgeResult, events: EventsFor): Promise<SubmissionRecord>;
  findByIdempotencyKey(userId: string, key: string): Promise<SubmissionRecord | null>;
  /** Đánh dấu `system_error` nếu bài còn `pending`. */
  failPending(id: string): Promise<void>;
  /** Chuyển các bài `pending` lâu hơn `minutes` phút sang `system_error`; trả số dòng đã đổi. */
  sweepStuckPending(minutes: number): Promise<number>;
  findOwned(id: string, userId: string): Promise<SubmissionRecord | null>;
  listOwned(userId: string, exerciseId: string | undefined, page: number, limit: number): Promise<SubmissionPage>;
  hasAccepted(userId: string, exerciseId: string): Promise<boolean>;
  /** Số liệu `days` ngày gần nhất (theo giờ Việt Nam) cho trang Chấm bài của admin. */
  adminStats(days: number): Promise<SubmissionStats>;
}

export const SUBMISSION_REPOSITORY = Symbol('SUBMISSION_REPOSITORY');
