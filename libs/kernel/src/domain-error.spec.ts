import { activeBlockers, assertSameVersion, InUse, NotFound, StaleVersion } from './domain-error';

describe('NotFound', () => {
  it('không lặp "Không tìm thấy" khi chỗ gọi truyền cả câu', () => {
    expect(new NotFound('Không tìm thấy nhóm học tập').message).toBe('Không tìm thấy nhóm học tập');
    expect(new NotFound('nhóm học tập').message).toBe('Không tìm thấy nhóm học tập');
    expect(new NotFound('Bài tập', 'x1').message).toBe('Không tìm thấy Bài tập với id x1');
  });
});

describe('InUse.by', () => {
  it('nêu đủ từng loại đang chặn, bỏ loại có số 0, và trả blockers trong details', () => {
    const blockers = activeBlockers([
      { kind: 'roadmap', label: 'lộ trình', count: 0 },
      { kind: 'learner', label: 'học viên', count: 3 },
      { kind: 'order', label: 'đơn hàng', count: 1 },
    ]);
    const error = InUse.by('Khóa học', blockers);
    expect(error.code).toBe('IN_USE');
    expect(error.message).toContain('3 học viên, 1 đơn hàng');
    expect(error.message).not.toContain('lộ trình');
    expect(error.details).toEqual({ blockers });
  });
});

describe('assertSameVersion (C-02)', () => {
  const current = new Date('2026-12-01T10:00:00.123Z');
  it('bỏ qua khi client không gửi phiên bản', () => {
    expect(() => assertSameVersion(current, undefined)).not.toThrow();
  });
  it('cho qua khi đúng bản admin đã xem', () => {
    expect(() => assertSameVersion(current, '2026-12-01T10:00:00.123Z')).not.toThrow();
  });
  it('409 khi nội dung đã đổi sau khi mở', () => {
    expect(() => assertSameVersion(current, '2026-12-01T09:59:00.000Z')).toThrow(StaleVersion);
  });
});
