import { ConfigService } from '@nestjs/config';
import { PasswordResetService, maskEmail } from './password-reset.service';

jest.mock('@codementor/messaging', () => ({ EVENT_BUS: Symbol('EVENT_BUS') }));
jest.mock('@codementor/platform', () => ({ RedisService: class {} }));
jest.mock('../infrastructure/keycloak-admin.service', () => ({ KeycloakAdminService: class {} }));

const ID = '3f1c2a9e-1b2c-4d5e-8f90-123456789abc';

function setup(redis?: { hit: (key: string, windowMs: number) => Promise<number | null> }) {
  let stamp = '1700000000000';
  const account = { id: ID, email: 'owner@example.test', displayName: 'Owner', enabled: true };
  const keycloak = {
    findByEmail: jest.fn(async (email: string) => (email === account.email ? account : null)),
    account: jest.fn(async () => account),
    passwordStamp: jest.fn(async () => stamp),
    setPassword: jest.fn(async () => { stamp = String(Date.now()); }),
    logoutSessions: jest.fn(),
    checkPassword: jest.fn(async (_u: string, p: string) => p === 'old-password'),
  };
  const eventBus = { publish: jest.fn() };
  const service = new PasswordResetService(keycloak as never, eventBus as never,
    new ConfigService({ KEYCLOAK_USER_SERVICE_CLIENT_SECRET: 'secret' }), redis as never);
  const token = () => eventBus.publish.mock.calls.at(-1)![1].token as string;
  return { service, keycloak, eventBus, token, account };
}

describe('PasswordResetService', () => {
  it('emails a link only for a known, enabled account and answers the same otherwise', async () => {
    const { service, eventBus } = setup();
    await service.request('nobody@example.test', 'ip');
    expect(eventBus.publish).not.toHaveBeenCalled();
    await service.request(' Owner@Example.test ', 'ip');
    expect(eventBus.publish).toHaveBeenCalledWith('cmd.identity.password-reset-email.v1',
      expect.objectContaining({ email: 'owner@example.test', displayName: 'Owner' }));
  });

  it('sends at most one email per address per minute', async () => {
    const { service, eventBus } = setup();
    await service.request('owner@example.test', 'ip');
    await service.request('owner@example.test', 'ip');
    expect(eventBus.publish).toHaveBeenCalledTimes(1);
  });

  it('counts in Redis when it is there, so every instance and restart shares the limit', async () => {
    const counts = new Map<string, number>();
    const redis = { hit: jest.fn(async (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1).get(key)!) };
    const first = setup(redis);
    const second = setup(redis); // another core-service instance, same Redis
    await first.service.request('owner@example.test', 'ip');
    await second.service.request('owner@example.test', 'ip');
    expect(first.eventBus.publish).toHaveBeenCalledTimes(1);
    expect(second.eventBus.publish).not.toHaveBeenCalled();
    expect(redis.hit).toHaveBeenCalledWith('password-reset:email:owner@example.test', 60_000);
  });

  it('falls back to memory when Redis is unavailable', async () => {
    const { service, eventBus } = setup({ hit: async () => null });
    await service.request('owner@example.test', 'ip');
    await service.request('owner@example.test', 'ip');
    expect(eventBus.publish).toHaveBeenCalledTimes(1);
  });

  it('accepts its link once: the new password voids it', async () => {
    const { service, keycloak, token } = setup();
    await service.request('owner@example.test', 'ip');
    const link = token();
    await expect(service.check(link, 'ip')).resolves.toEqual({ valid: true, email: 'ow•••r@example.test' });
    await service.reset(link, 'new-password-1', 'ip');
    expect(keycloak.setPassword).toHaveBeenCalledWith(ID, 'new-password-1');
    expect(keycloak.logoutSessions).toHaveBeenCalledWith(ID);
    await expect(service.check(link, 'ip')).resolves.toEqual({ valid: false, email: null });
    await expect(service.reset(link, 'another-pass', 'ip')).rejects.toThrow('hết hạn hoặc đã được dùng');
  });

  it('refuses a tampered, foreign or expired link', async () => {
    const { service, token } = setup();
    await service.request('owner@example.test', 'ip');
    const [id, expires, sig] = token().split('.');
    const other = new PasswordResetService({} as never, {} as never, new ConfigService({ KEYCLOAK_USER_SERVICE_CLIENT_SECRET: 'other' }));
    expect((await service.check(`${id}.${expires}.${sig.slice(1)}x`, 'ip')).valid).toBe(false);
    expect((await service.check(`${id}.${Number(expires) + 1}.${sig}`, 'ip')).valid).toBe(false);
    expect((await service.check(`${id}.1600000000000.${sig}`, 'ip')).valid).toBe(false);
    expect((await other.check('junk', 'ip')).valid).toBe(false);
  });

  it('changes the password only with the current one, then signs out everywhere', async () => {
    const { service, keycloak } = setup();
    await expect(service.change(ID, 'wrong', 'new-password-1')).rejects.toThrow('không đúng');
    await expect(service.change(ID, 'old-password', 'old-password')).rejects.toThrow('khác mật khẩu hiện tại');
    expect(keycloak.setPassword).not.toHaveBeenCalled();
    await expect(service.change(ID, 'old-password', 'new-password-1')).resolves.toEqual({ signedOut: true });
    expect(keycloak.setPassword).toHaveBeenCalledWith(ID, 'new-password-1');
    expect(keycloak.logoutSessions).toHaveBeenCalledWith(ID);
  });

  it('sends a social-only account to the reset flow instead', async () => {
    const { service, keycloak } = setup();
    keycloak.passwordStamp.mockResolvedValueOnce('none');
    await expect(service.change(ID, 'x', 'new-password-1')).rejects.toThrow('Quên mật khẩu');
  });

  it('masks the email it shows', () => {
    expect(maskEmail('nguyenvana@gmail.com')).toBe('ng•••a@gmail.com');
    expect(maskEmail('ab@x.vn')).toBe('a•••@x.vn');
  });
});
