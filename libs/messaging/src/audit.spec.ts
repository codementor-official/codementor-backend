import { recordAdminEdit, recordAudit } from './audit';

describe('nhật ký kiểm toán (C-08)', () => {
  const target = { kind: 'course' as const, id: 'c1', title: 'Khoá A', ownerId: 'u-lecturer' };

  it('ghi khi admin sửa nội dung của giảng viên', async () => {
    const bus = { publish: jest.fn() };
    await recordAdminEdit(bus, { id: 'u-admin', externalId: 'kc-admin', displayName: 'Admin', role: 'admin' }, target, 'thông tin');
    expect(bus.publish).toHaveBeenCalledWith(
      'evt.audit.recorded.v1',
      expect.objectContaining({ action: 'course.edited_by_admin', targetId: 'c1', actorExternalId: 'kc-admin' }),
    );
  });

  it('không ghi khi tác giả tự sửa, kể cả tác giả là admin', async () => {
    const bus = { publish: jest.fn() };
    await recordAdminEdit(bus, { id: 'u-lecturer', externalId: 'kc', role: 'lecturer' }, target, 'thông tin');
    await recordAdminEdit(bus, { id: 'u-lecturer', externalId: 'kc', role: 'admin' }, target, 'thông tin');
    expect(bus.publish).not.toHaveBeenCalled();
  });

  it('Kafka lỗi không làm hỏng thao tác chính', async () => {
    const bus = { publish: jest.fn().mockRejectedValue(new Error('kafka down')) };
    await expect(recordAudit(bus, { externalId: 'kc' }, { action: 'x', targetType: 't', targetId: 'i', summary: 's' })).resolves.toBeUndefined();
  });
});
