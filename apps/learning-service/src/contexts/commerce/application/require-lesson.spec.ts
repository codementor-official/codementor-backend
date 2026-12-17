jest.mock('jwks-rsa', () => ({ passportJwtSecret: jest.fn() }));
jest.mock('../infrastructure/commerce.store', () => ({ CommerceStore: class {} }));
import { ForbiddenException } from '@nestjs/common';
import { CommerceAccessService } from './commerce-access.service';

const learner = { id: 'u1', role: 'learner', actorType: 'human' } as any;

// Hai truy vấn liên tiếp: bài học (is_preview, created_by), rồi grant của người học.
const service = (lesson: { is_preview: boolean } | null, grant: boolean) => {
  const queries = [lesson ? [{ ...lesson, created_by: 'owner' }] : [], grant ? [{ ok: 1 }] : []];
  return new CommerceAccessService({ db: { $queryRaw: jest.fn(async () => queries.shift()) } } as any);
};

describe('requireLesson', () => {
  it('bài cho học trước mở cho người chưa có quyền', async () => {
    await expect(service({ is_preview: true }, false).requireLesson(learner, 'c', 'l')).resolves.toBeUndefined();
  });

  it('bài thường cần grant, kể cả khoá miễn phí', async () => {
    await expect(service({ is_preview: false }, false).requireLesson(learner, 'c', 'l')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('đã đăng ký hoặc đã mua thì xem được', async () => {
    await expect(service({ is_preview: false }, true).requireLesson(learner, 'c', 'l')).resolves.toBeUndefined();
  });
});
