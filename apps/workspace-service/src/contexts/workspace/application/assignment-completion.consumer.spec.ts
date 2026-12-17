jest.mock('@codementor/platform', () => ({ PrismaService: class {} }));
jest.mock('@codementor/messaging', () => ({ EventConsumer: class {} }));

import { AssignmentCompletionConsumer } from './assignment-completion.consumer';

const base = {
  submissionId: 's1', userId: 'u1', exerciseId: 'e1', assignmentId: 'a1',
  accepted: true, score: 100, firstAccepted: true, xpAwarded: 100,
};

function setup(isLate = false) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    submissions: { findUnique: jest.fn().mockResolvedValue({ is_late: isLate }) },
    assignments: { updateMany },
  };
  const consumer = new AssignmentCompletionConsumer({} as never, prisma as never);
  return { consumer, updateMany };
}

describe('AssignmentCompletionConsumer', () => {
  it('đánh dấu done khi nộp đạt', async () => {
    const { consumer, updateMany } = setup();
    await consumer.handle(base);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'a1', status: { in: ['notstarted', 'inprogress'] } },
        data: expect.objectContaining({ status: 'done' }),
      }),
    );
  });
  it('đánh dấu late khi nộp trễ hạn', async () => {
    const { consumer, updateMany } = setup(true);
    await consumer.handle(base);
    expect(updateMany.mock.calls[0][0].data.status).toBe('late');
  });
  it('bỏ qua bài không đạt hoặc không thuộc bài giao', async () => {
    const { consumer, updateMany } = setup();
    await consumer.handle({ ...base, accepted: false });
    await consumer.handle({ ...base, assignmentId: null });
    expect(updateMany).not.toHaveBeenCalled();
  });
});
