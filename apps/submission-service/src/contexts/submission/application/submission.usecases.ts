import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { TOPICS, redactHiddenCases } from '@codementor/contracts';
import { requireHumanId, type AuthenticatedUser } from '@codementor/platform';
import {
  EXERCISE_GRADING_PORT,
  JUDGE_PORT,
  WORKSPACE_ASSIGNMENT_PORT,
  type ExerciseGradingPort,
  type JudgePort,
  type WorkspaceAssignmentPort,
} from '../domain/grading.port';
import type { JudgeResult, SubmissionRecord } from '../domain/submission';
import {
  DuplicateSubmissionError,
  SUBMISSION_REPOSITORY,
  type StagedEvent,
  type SubmissionRepository,
} from '../domain/submission.repository';
import type { CreateSubmissionDto, ListMySubmissionsDto } from '../presentation/dto/submission.dto';

const SYSTEM_ERROR_MESSAGE =
  'Hệ thống chấm tạm thời gián đoạn. Bài nộp này không bị tính lượt, bạn hãy nộp lại sau ít phút.';

function view(record: SubmissionRecord, includeSource = false) {
  return {
    id: record.id,
    exerciseId: record.exerciseId,
    assignmentId: record.assignmentId,
    language: record.language,
    ...(includeSource ? { sourceCode: record.sourceCode } : {}),
    verdict: record.verdict,
    score: record.score,
    passedTests: record.passedTests,
    totalTests: record.totalTests,
    runtimeMs: record.runtimeMs,
    memoryKb: record.memoryKb,
    attemptNumber: record.attemptNumber,
    isLate: record.isLate,
    submittedAt: record.submittedAt.toISOString(),
  };
}

@Injectable()
export class CreateSubmissionUseCase {
  private readonly logger = new Logger(CreateSubmissionUseCase.name);

  constructor(
    @Inject(SUBMISSION_REPOSITORY) private readonly submissions: SubmissionRepository,
    @Inject(EXERCISE_GRADING_PORT) private readonly exercises: ExerciseGradingPort,
    @Inject(JUDGE_PORT) private readonly judge: JudgePort,
    @Inject(WORKSPACE_ASSIGNMENT_PORT) private readonly assignments: WorkspaceAssignmentPort,
  ) {}

  async execute(user: AuthenticatedUser, dto: CreateSubmissionDto, authorization: string) {
    const userId = requireHumanId(user);
    if (!authorization) throw new BadRequestException('Thiếu access token');
    if (Boolean(dto.courseId) !== Boolean(dto.lessonId)) {
      throw new BadRequestException('courseId và lessonId phải cùng có hoặc cùng vắng mặt');
    }

    // Gửi lại cùng khoá (mạng chập chờn, proxy thử lại): trả bài đã có thay vì chấm và tính lượt lần nữa.
    if (dto.idempotencyKey) {
      const existing = await this.submissions.findByIdempotencyKey(userId, dto.idempotencyKey);
      if (existing) return replay(existing, dto.exerciseId);
    }
    const correlationId = randomUUID();

    let isLate = false;
    if (dto.assignmentId) {
      const assignment = await this.assignments.getContext(dto.assignmentId, authorization);
      if (!assignment) throw new NotFoundException('Bài giao không tồn tại hoặc không thuộc về bạn');
      if (assignment.exerciseId !== dto.exerciseId) {
        throw new BadRequestException('Bài giao không thuộc bài tập đang nộp');
      }
      if (!assignment.allowRetry && assignment.submissionCount > 0) {
        throw new BadRequestException('Bài giao này không cho phép nộp lại');
      }
      if (assignment.attemptLimit !== null && assignment.submissionCount >= assignment.attemptLimit) {
        throw new BadRequestException('Bạn đã dùng hết số lần nộp cho phép');
      }
      if (assignment.dueAt) {
        isLate = new Date(assignment.dueAt).getTime() < Date.now();
        if (isLate && !assignment.allowLateSubmission) {
          throw new BadRequestException('Bài giao đã hết hạn nộp');
        }
      }
    }

    const snapshot = await this.exercises.getSnapshot(dto.exerciseId, authorization);
    if (!(snapshot.content.languages ?? []).some((language) => language.id === dto.language)) {
      throw new BadRequestException('Ngôn ngữ không được bài tập này hỗ trợ');
    }
    const testCases = snapshot.content.testCases ?? [];
    if (testCases.length === 0) throw new BadRequestException('Bài tập chưa có bộ test để chấm');

    const hadAccepted = await this.submissions.hasAccepted(userId, dto.exerciseId);
    let pending: SubmissionRecord;
    try {
      pending = await this.submissions.createPending(
        {
          userId,
          exerciseId: dto.exerciseId,
          assignmentId: dto.assignmentId ?? null,
          language: dto.language,
          sourceCode: dto.sourceCode,
          isLate,
          idempotencyKey: dto.idempotencyKey ?? null,
        },
        (created) => [
          {
            topic: TOPICS.SUBMISSION_CREATED,
            payload: {
              submissionId: created.id,
              userId,
              exerciseId: dto.exerciseId,
              assignmentId: dto.assignmentId ?? null,
              language: dto.language,
              attemptNumber: created.attemptNumber,
            },
            correlationId,
          },
        ],
      );
    } catch (error) {
      if (error instanceof DuplicateSubmissionError) return replay(error.existing, dto.exerciseId);
      throw error;
    }

    const signature = snapshot.content.signature;
    const checker = snapshot.content.evaluation?.checker;
    const judgeRequest: Parameters<JudgePort['run']>[0] = {
      authorization,
      submissionId: pending.id,
      language: dto.language,
      sourceCode: dto.sourceCode,
      timeLimitMs: snapshot.timeLimitMs,
      memoryLimitKb: snapshot.memoryLimitKb,
      ...(snapshot.content.ioMode === 'function' && signature
        ? {
            spec: {
              functionName: signature.functionName,
              parameters: signature.parameters,
              returnType: signature.returnType,
              judgeMode: checker === 'float' || checker === 'unordered' ? checker : 'exact',
              ...(checker === 'float' && snapshot.content.evaluation?.floatTolerance
                ? {
                    judgeConfig: {
                      absEps: snapshot.content.evaluation.floatTolerance,
                      relEps: snapshot.content.evaluation.floatTolerance,
                    },
                  }
                : {}),
            },
          }
        : {}),
      testCases: testCases.map((testCase) => ({
        order: testCase.order,
        ...(testCase.args !== undefined
          ? { args: testCase.args }
          : { input: testCase.input ?? '' }),
        expected: testCase.expected,
        weight: testCase.weight ?? 1,
      })),
    };

    let judgeResult: JudgeResult;
    try {
      judgeResult = await this.judge.run(judgeRequest);
    } catch (error) {
      // Không để bài kẹt `pending`: ghi `system_error` (không tính lượt, không cộng XP) rồi báo lỗi.
      await this.submissions.failPending(pending.id).catch((cause: unknown) =>
        this.logger.error(`Không ghi được system_error cho ${pending.id}`, cause as Error),
      );
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Judge lỗi khi chấm ${pending.id}`, error as Error);
      throw new ServiceUnavailableException(SYSTEM_ERROR_MESSAGE);
    }

    const completed = await this.submissions.complete(pending.id, judgeResult, (done) => {
      const accepted = done.verdict === 'accepted';
      const events: StagedEvent[] = [
        {
          topic: TOPICS.SUBMISSION_EVALUATED,
          payload: {
            submissionId: done.id,
            userId,
            exerciseId: done.exerciseId,
            assignmentId: done.assignmentId,
            accepted,
            score: done.score ?? 0,
            firstAccepted: accepted && !hadAccepted,
            xpAwarded: accepted && !hadAccepted ? snapshot.xpReward : 0,
          },
          correlationId,
        },
      ];
      // Trước đây judge phát event này sau khi chấm, bằng producer nuốt lỗi. Phát từ đây để nó
      // đi cùng transaction với kết quả chấm; điều kiện giữ nguyên: đạt và nộp trong một bài học.
      if (accepted && dto.courseId && dto.lessonId) {
        events.push({
          topic: TOPICS.EXERCISE_SOLVED,
          payload: {
            externalUserId: user.externalId,
            exerciseId: dto.exerciseId,
            courseId: dto.courseId,
            lessonId: dto.lessonId,
            score: judgeResult.score,
            solvedAt: new Date().toISOString(),
          },
          correlationId,
        });
      }
      return events;
    });

    // Bản đầy đủ đã nằm ở DB/run detail cho người ra đề; học viên chỉ thấy chi tiết test công khai.
    return {
      ...view(completed, true),
      compileOutput: judgeResult.compileOutput ?? null,
      consoleOutput: judgeResult.consoleOutput ?? '',
      cases: redactHiddenCases(judgeResult.cases, testCases),
      // XP chỉ cộng ở lần giải đúng ĐẦU TIÊN. Trả đúng con số sự kiện mang đi, để trang giải bài
      // nói học viên được bao nhiêu thay vì luôn hứa `xpReward`.
      xpAwarded: completed.verdict === 'accepted' && !hadAccepted ? snapshot.xpReward : 0,
    };
  }

}

/** Phản hồi cho lần gửi lại cùng `idempotencyKey`, khớp với những gì lần gửi đầu đã nhận. */
function replay(existing: SubmissionRecord, exerciseId: string) {
  if (existing.exerciseId !== exerciseId) {
    throw new ConflictException('idempotencyKey này đã được dùng cho một bài nộp khác');
  }
  if (existing.verdict === 'pending') {
    throw new ConflictException('Bài nộp này đang được chấm, hãy đợi kết quả.');
  }
  if (existing.verdict === 'system_error') {
    throw new ServiceUnavailableException(SYSTEM_ERROR_MESSAGE);
  }
  // Chi tiết từng test không lưu ở bản ghi; lịch sử bài nộp cũng chỉ hiện tổng kết.
  return { ...view(existing, true), compileOutput: null, consoleOutput: '', cases: [] };
}

/** Lưới an toàn khi process chết giữa lúc chấm: bài `pending` quá 10 phút thành `system_error`. */
@Injectable()
export class StuckSubmissionSweeper implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly logger = new Logger(StuckSubmissionSweeper.name);

  constructor(@Inject(SUBMISSION_REPOSITORY) private readonly submissions: SubmissionRepository) {}

  onModuleInit() {
    if (process.env.SUBMISSION_SWEEPER_ENABLED === 'false') return;
    this.timer = setInterval(() => void this.sweep(), 5 * 60_000);
    this.timer.unref();
    setTimeout(() => void this.sweep(), 30_000).unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep() {
    try {
      const count = await this.submissions.sweepStuckPending(10);
      if (count) this.logger.warn(`Đã chuyển ${count} bài nộp kẹt pending sang system_error`);
      return count;
    } catch (error) {
      this.logger.error('Không dọn được bài nộp kẹt pending', error as Error);
      return 0;
    }
  }
}

@Injectable()
export class QuerySubmissionsUseCase {
  constructor(@Inject(SUBMISSION_REPOSITORY) private readonly submissions: SubmissionRepository) {}

  async list(user: AuthenticatedUser, query: ListMySubmissionsDto) {
    const result = await this.submissions.listOwned(
      requireHumanId(user),
      query.exerciseId,
      query.page,
      query.limit,
    );
    return { ...result, items: result.items.map((item) => view(item)) };
  }

  adminStats(days: number) {
    return this.submissions.adminStats(days);
  }

  async detail(user: AuthenticatedUser, id: string) {
    const result = await this.submissions.findOwned(id, requireHumanId(user));
    if (!result) throw new NotFoundException('Không tìm thấy bài nộp');
    return view(result, true);
  }
}
