// Barrel của platform/messaging nạp jwks-rsa (ESM) — jest không chạy được; use case chỉ cần hai thứ này.
jest.mock('@codementor/platform', () => ({ requireHumanId: (user: { id: string }) => user.id }));

import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { TOPICS } from '@codementor/contracts';
import type { AuthenticatedUser } from '@codementor/platform';
import type {
  ExerciseGradingPort,
  JudgePort,
  WorkspaceAssignmentPort,
} from '../domain/grading.port';
import type { JudgeResult, SubmissionRecord } from '../domain/submission';
import {
  DuplicateSubmissionError,
  type EventsFor,
  type SubmissionRepository,
} from '../domain/submission.repository';
import { CreateSubmissionUseCase, StuckSubmissionSweeper } from './submission.usecases';

const HIDDEN_EXPECTED = '918273645';

function record(overrides: Partial<SubmissionRecord> = {}): SubmissionRecord {
  return {
    id: 'sub-1',
    userId: 'user-1',
    exerciseId: '00000000-0000-4000-8000-000000000001',
    assignmentId: null,
    language: 'python',
    sourceCode: 'def f(n): return n',
    verdict: 'pending',
    score: null,
    passedTests: null,
    totalTests: null,
    runtimeMs: null,
    memoryKb: null,
    attemptNumber: 1,
    isLate: false,
    runDetailRef: null,
    submittedAt: new Date('2026-11-10T00:00:00Z'),
    ...overrides,
  } as SubmissionRecord;
}

describe('CreateSubmissionUseCase', () => {
  const judgeResult: JudgeResult = {
    verdict: 'wrong_answer',
    score: 50,
    passedTests: 1,
    totalTests: 2,
    runtimeMs: 4,
    memoryKb: 100,
    cases: [
      {
        order: 1,
        verdict: 'accepted',
        expected: '21',
        actual: '21',
        stderr: '',
        runtimeMs: 2,
        memoryKb: 100,
      },
      {
        order: 2,
        verdict: 'wrong_answer',
        expected: HIDDEN_EXPECTED,
        actual: '546372819',
        stderr: 'hidden stderr',
        runtimeMs: 2,
        memoryKb: 100,
      },
    ],
  };
  const judge: JudgePort = { run: jest.fn().mockResolvedValue(judgeResult) };
  const grading: ExerciseGradingPort = {
    getSnapshot: jest.fn().mockResolvedValue({
      id: 'ex-1',
      xpReward: 10,
      timeLimitMs: 1000,
      memoryLimitKb: 65536,
      content: {
        languages: [{ id: 'python', label: 'Python' }],
        testCases: [
          { order: 1, args: [12], expected: 21, visibility: 'public' },
          { order: 2, args: [546372819], expected: 918273645, visibility: 'hidden' },
        ],
      },
    }),
  };
  const submissions = {
    hasAccepted: jest.fn().mockResolvedValue(false),
    createPending: jest.fn().mockResolvedValue(record()),
    complete: jest.fn().mockResolvedValue(record({ verdict: 'wrong_answer', score: 50 })),
    failPending: jest.fn().mockResolvedValue(undefined),
    findByIdempotencyKey: jest.fn().mockResolvedValue(null),
  } as unknown as SubmissionRepository;
  const useCase = new CreateSubmissionUseCase(submissions, grading, judge, {} as WorkspaceAssignmentPort);
  const user = { id: 'user-1', externalId: 'kc-1', kind: 'human' } as unknown as AuthenticatedUser;
  /** Event mà use case giao cho repository ghi vào outbox cùng transaction với `complete`. */
  const evaluatedEvents = (done: SubmissionRecord) =>
    ((submissions.complete as jest.Mock).mock.calls.at(-1)[2] as EventsFor)(done);

  it('phản hồi cho học viên không chứa expected, actual hay stderr của test ẩn', async () => {
    const response = await useCase.execute(
      user,
      { exerciseId: record().exerciseId, language: 'python', sourceCode: 'x' },
      'Bearer t',
    );

    expect(JSON.stringify(response)).not.toContain(HIDDEN_EXPECTED);
    expect(JSON.stringify(response)).not.toContain('hidden stderr');
    expect(response.cases).toEqual([
      judgeResult.cases[0],
      { order: 2, verdict: 'wrong_answer', hidden: true, runtimeMs: 2, memoryKb: 100 },
    ]);
  });

  it('vẫn lưu bản đầy đủ cho người ra đề', async () => {
    await useCase.execute(
      user,
      { exerciseId: record().exerciseId, language: 'python', sourceCode: 'x' },
      'Bearer t',
    );
    expect(submissions.complete).toHaveBeenCalledWith('sub-1', judgeResult, expect.any(Function));
  });

  it('ghi SUBMISSION_CREATED vào outbox cùng transaction với bài pending', async () => {
    await useCase.execute(
      user,
      { exerciseId: record().exerciseId, language: 'python', sourceCode: 'x' },
      'Bearer t',
    );
    const [input, events] = (submissions.createPending as jest.Mock).mock.calls.at(-1);
    expect(input.idempotencyKey).toBeNull();
    expect((events as EventsFor)(record({ attemptNumber: 3 }))).toEqual([
      expect.objectContaining({
        topic: TOPICS.SUBMISSION_CREATED,
        payload: expect.objectContaining({ submissionId: 'sub-1', attemptNumber: 3 }),
      }),
    ]);
  });

  it('đạt lần đầu trong bài học: SUBMISSION_EVALUATED cộng XP và EXERCISE_SOLVED, cùng correlationId', async () => {
    (judge.run as jest.Mock).mockClear();
    await useCase.execute(
      user,
      {
        exerciseId: record().exerciseId,
        language: 'python',
        sourceCode: 'x',
        courseId: '00000000-0000-4000-8000-0000000000c1',
        lessonId: '00000000-0000-4000-8000-0000000000e1',
      },
      'Bearer t',
    );
    // Judge không còn nhận ngữ cảnh bài học nên không tự phát event tiến độ nữa.
    expect((judge.run as jest.Mock).mock.calls[0][0]).not.toHaveProperty('context');

    const [evaluated, solved] = evaluatedEvents(record({ verdict: 'accepted', score: 100 }));
    expect(evaluated).toMatchObject({
      topic: TOPICS.SUBMISSION_EVALUATED,
      payload: { accepted: true, firstAccepted: true, xpAwarded: 10 },
    });
    expect(solved).toMatchObject({
      topic: TOPICS.EXERCISE_SOLVED,
      payload: {
        externalUserId: 'kc-1',
        courseId: '00000000-0000-4000-8000-0000000000c1',
        lessonId: '00000000-0000-4000-8000-0000000000e1',
      },
    });
    expect(solved.correlationId).toBe(evaluated.correlationId);
  });

  it('chưa đạt, hoặc đạt ngoài bài học: không có EXERCISE_SOLVED, không cộng XP', async () => {
    await useCase.execute(
      user,
      { exerciseId: record().exerciseId, language: 'python', sourceCode: 'x' },
      'Bearer t',
    );
    expect(evaluatedEvents(record({ verdict: 'wrong_answer', score: 50 }))).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ accepted: false, xpAwarded: 0 }) }),
    ]);
    expect(evaluatedEvents(record({ verdict: 'accepted', score: 100 })).map((e) => e.topic)).toEqual([
      TOPICS.SUBMISSION_EVALUATED,
    ]);
  });

  it('phản hồi nộp bài trả đúng XP được cộng: lần đạt đầu có XP, đã giải rồi thì 0', async () => {
    const dto = { exerciseId: record().exerciseId, language: 'python', sourceCode: 'x' };
    (submissions.complete as jest.Mock).mockResolvedValueOnce(record({ verdict: 'accepted', score: 100 }));
    expect(await useCase.execute(user, dto, 'Bearer t')).toMatchObject({ xpAwarded: 10 });

    (submissions.hasAccepted as jest.Mock).mockResolvedValueOnce(true);
    (submissions.complete as jest.Mock).mockResolvedValueOnce(record({ verdict: 'accepted', score: 100 }));
    expect(await useCase.execute(user, dto, 'Bearer t')).toMatchObject({ xpAwarded: 0 });

    expect(await useCase.execute(user, dto, 'Bearer t')).toMatchObject({ xpAwarded: 0 });
  });

  describe('idempotencyKey', () => {
    const key = '00000000-0000-4000-8000-0000000000aa';
    const dto = { exerciseId: record().exerciseId, language: 'python', sourceCode: 'x', idempotencyKey: key };

    it('gửi lại khoá đã chấm xong: trả bài cũ, không chấm và không tạo bài mới', async () => {
      (judge.run as jest.Mock).mockClear();
      (submissions.createPending as jest.Mock).mockClear();
      (submissions.findByIdempotencyKey as jest.Mock).mockResolvedValueOnce(
        record({ verdict: 'accepted', score: 100 }),
      );

      const response = await useCase.execute(user, dto, 'Bearer t');

      expect(response).toMatchObject({ id: 'sub-1', verdict: 'accepted', cases: [] });
      expect(judge.run).not.toHaveBeenCalled();
      expect(submissions.createPending).not.toHaveBeenCalled();
    });

    it('khoá đang chấm dở (request song song): 409', async () => {
      (submissions.createPending as jest.Mock).mockRejectedValueOnce(new DuplicateSubmissionError(record()));
      await expect(useCase.execute(user, dto, 'Bearer t')).rejects.toBeInstanceOf(ConflictException);
    });

    it('khoá của bài lỗi hệ thống: vẫn 503 như lần đầu', async () => {
      (submissions.findByIdempotencyKey as jest.Mock).mockResolvedValueOnce(record({ verdict: 'system_error' }));
      await expect(useCase.execute(user, dto, 'Bearer t')).rejects.toMatchObject({ status: 503 });
    });

    it('khoá dùng cho bài tập khác: 409', async () => {
      (submissions.findByIdempotencyKey as jest.Mock).mockResolvedValueOnce(
        record({ verdict: 'accepted', exerciseId: '00000000-0000-4000-8000-000000000099' }),
      );
      await expect(useCase.execute(user, dto, 'Bearer t')).rejects.toBeInstanceOf(ConflictException);
    });
  });

  // TC-19: mất kết nối judge thì học viên nhận 503 và bài nộp chuyển `system_error`,
  // không kẹt `pending`, không phát SUBMISSION_EVALUATED (không cộng XP, không tính lượt).
  it('TC-19: mất kết nối judge thì báo 503 và bài nộp chuyển system_error, không kẹt pending', async () => {
    (submissions.createPending as jest.Mock).mockClear();
    (submissions.complete as jest.Mock).mockClear();
    (submissions.failPending as jest.Mock).mockClear();
    (judge.run as jest.Mock).mockRejectedValueOnce(
      new ServiceUnavailableException('Không kết nối được judge-service'),
    );

    await expect(
      useCase.execute(
        user,
        { exerciseId: record().exerciseId, language: 'python', sourceCode: 'x' },
        'Bearer t',
      ),
    ).rejects.toMatchObject({ status: 503, message: expect.stringContaining('không bị tính lượt') });
    expect(submissions.createPending).toHaveBeenCalledTimes(1);
    expect(submissions.failPending).toHaveBeenCalledWith('sub-1');
    // SUBMISSION_EVALUATED chỉ được ghi trong `complete`, nên không complete là không có event.
    expect(submissions.complete).not.toHaveBeenCalled();
  });

  it('judge từ chối dữ liệu (400) thì giữ nguyên lỗi 400 và vẫn không để bài kẹt pending', async () => {
    (submissions.failPending as jest.Mock).mockClear();
    (judge.run as jest.Mock).mockRejectedValueOnce(new BadRequestException('Mã nguồn quá lớn'));

    await expect(
      useCase.execute(
        user,
        { exerciseId: record().exerciseId, language: 'python', sourceCode: 'x' },
        'Bearer t',
      ),
    ).rejects.toMatchObject({ status: 400, message: 'Mã nguồn quá lớn' });
    expect(submissions.failPending).toHaveBeenCalledWith('sub-1');
  });
});

describe('StuckSubmissionSweeper', () => {
  it('chuyển bài pending quá 10 phút sang system_error và không ném lỗi khi DB lỗi', async () => {
    const repo = {
      sweepStuckPending: jest.fn().mockResolvedValueOnce(2).mockRejectedValueOnce(new Error('db down')),
    } as unknown as SubmissionRepository;
    const sweeper = new StuckSubmissionSweeper(repo);
    await expect(sweeper.sweep()).resolves.toBe(2);
    expect(repo.sweepStuckPending).toHaveBeenCalledWith(10);
    await expect(sweeper.sweep()).resolves.toBe(0);
  });
});
