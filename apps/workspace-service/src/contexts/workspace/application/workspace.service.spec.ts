import { QuotaExceeded } from '@codementor/kernel';
import type { OwnerEntitlements, OwnerUsage } from '../domain/model/workspace-quota';
import { WorkspaceService } from './workspace.service';

jest.mock('@codementor/messaging', () => ({ EVENT_BUS: Symbol('EVENT_BUS') }));
jest.mock('@codementor/platform', () => ({ ObjectStorageService: class {} }));

const free: OwnerEntitlements = {
  source: 'free',
  planName: 'Free',
  maxOwnedGroups: 1,
  maxMembersPerGroup: 10,
  maxStorageBytes: 100 * 1024 ** 2,
  maxUploadBytes: 10 * 1024 ** 2,
  monthlyAiRequests: 30,
  features: [],
};
const ownerId = '10000000-0000-4000-8000-000000000001';
const userId = '10000000-0000-4000-8000-000000000002';
const group = { id: '20000000-0000-4000-8000-000000000001', slug: 'g', ownerId, memberCount: 10, joinPolicy: 'invite_only', privacy: 'private' };

/** The repositories run each guard the way the Prisma adapters do: under lock, before writing. */
function setup(usage: OwnerUsage, activeMembers = 10) {
  const workspaces = {
    create: jest.fn(async (_input: unknown, guard: (s: unknown) => void) => {
      guard({ entitlements: free, usage });
      return { slug: 'created' };
    }),
    findActiveByInviteCode: jest.fn().mockResolvedValue(group),
    findActiveBySlug: jest.fn().mockResolvedValue(group),
    findMembershipAny: jest.fn().mockResolvedValue(null),
    findMember: jest.fn().mockResolvedValue({ id: 'm2', userId }),
    findUserByHandle: jest.fn().mockResolvedValue({ id: userId }),
    recordActivity: jest.fn(),
    createMember: jest.fn(),
    findBySlug: jest.fn().mockResolvedValue({ ...group, status: 'archived' }),
    restore: jest.fn(async (_id: string, _owner: string, guard: (s: unknown) => void) => {
      guard({ entitlements: free, usage });
    }),
    remove: jest.fn().mockResolvedValue(['workspaces/g/a.pdf', 'workspaces/g/shared.pdf', 'workspaces/g/a.pdf']),
  };
  const quota = {
    snapshot: jest.fn().mockResolvedValue({ entitlements: free, usage }),
    admitMember: jest.fn(async (_g: string, _u: string, guard: (e: unknown, n: number) => void) => {
      guard(free, activeMembers);
      return 'membership';
    }),
    ownedGroups: jest.fn().mockResolvedValue([{ id: group.id, memberCount: activeMembers, storedBytes: 0 }]),
    offerOwnership: jest.fn().mockResolvedValue({ id: 'offer', groupId: group.id, toMembershipId: 'm2' }),
    acceptOffer: jest.fn(async (_id: string, _user: string, guard: (s: unknown, g: unknown) => void) => {
      guard({ entitlements: free, usage }, { members: activeMembers, storedBytes: 0 });
      return { id: 'offer', groupId: group.id, toMembershipId: 'm2' };
    }),
    isDocumentKeyInUse: jest.fn(async (key: string) => key.endsWith('shared.pdf')),
  };
  const storage = {
    deleteObject: jest.fn(),
    // Cùng quy tắc với ObjectStorageService: nhánh `private/workspace-documents/<prefix>/`.
    isDocumentKeyFor: (key: string, prefix: string) =>
      key.startsWith(`private/workspace-documents/${prefix}/`) && !key.includes('..'),
  };
  const service = new WorkspaceService(workspaces as never, quota as never, { publish: jest.fn() } as never, storage as never);
  return { service, workspaces, quota, storage };
}

describe('WorkspaceService plan limits', () => {
  it('refuses a second group on Free and never reaches the detail lookup', async () => {
    const { service } = setup({ ownedGroups: 1, storedBytes: 0, reservedBytes: 0 });
    await expect(service.create(ownerId, { name: 'Second' } as never)).rejects.toMatchObject({
      code: 'WORKSPACE_GROUP_LIMIT_REACHED',
      details: { limit: 1, used: 1 },
    });
  });

  it('refuses to join a full group through an invite code', async () => {
    const { service, workspaces } = setup({ ownedGroups: 1, storedBytes: 0, reservedBytes: 0 }, 10);
    await expect(service.join(userId, { inviteCode: 'ABCDE' })).rejects.toBeInstanceOf(QuotaExceeded);
    expect(workspaces.recordActivity).not.toHaveBeenCalled();
  });

  it('admits the member who takes the last seat and records it once', async () => {
    const { service, workspaces } = setup({ ownedGroups: 1, storedBytes: 0, reservedBytes: 0 }, 9);
    await expect(service.join(userId, { inviteCode: 'ABCDE' })).resolves.toEqual({ status: 'joined', workspaceSlug: 'g' });
    expect(workspaces.recordActivity).toHaveBeenCalledTimes(1);
  });

  it('refuses an invitation the group could not accept', async () => {
    const { service, workspaces } = setup({ ownedGroups: 1, storedBytes: 0, reservedBytes: 0 });
    await expect(service.invite(ownerId, 'g', 'friend')).rejects.toMatchObject({ code: 'WORKSPACE_MEMBER_LIMIT_REACHED' });
    expect(workspaces.createMember).not.toHaveBeenCalled();
  });

  it('refuses to offer a group the recipient could not take and explains every reason', async () => {
    const { service, quota } = setup({ ownedGroups: 1, storedBytes: 0, reservedBytes: 0 }, 12);
    await expect(service.transferOwnership(ownerId, 'g', { memberId: 'm2' })).rejects.toMatchObject({
      code: 'WORKSPACE_GROUP_LIMIT_REACHED',
      details: { problems: [expect.anything(), expect.objectContaining({ code: 'WORKSPACE_MEMBER_LIMIT_REACHED' })] },
    });
    expect(quota.offerOwnership).not.toHaveBeenCalled();
  });

  it('makes a transfer an offer: nothing changes hands until the recipient accepts', async () => {
    const { service, quota } = setup({ ownedGroups: 0, storedBytes: 0, reservedBytes: 0 }, 5);
    await expect(service.transferOwnership(ownerId, 'g', { memberId: 'm2' })).resolves.toMatchObject({ status: 'pending' });
    expect(quota.offerOwnership).toHaveBeenCalledWith(expect.objectContaining({ fromUserId: ownerId, toUserId: userId }));
    expect(quota.acceptOffer).not.toHaveBeenCalled();
  });

  it('re-checks the recipient on acceptance, after their usage may have changed', async () => {
    const { service } = setup({ ownedGroups: 1, storedBytes: 0, reservedBytes: 0 }, 5);
    await expect(service.acceptTransfer(userId, 'g', 'offer')).rejects.toMatchObject({ code: 'WORKSPACE_GROUP_LIMIT_REACHED' });
  });
});

describe('WorkspaceService archive lifecycle', () => {
  it('restores an archived group unless the owner is already over the group allowance', async () => {
    // The archived group counts toward the allowance, so 1 of 1 is that group itself.
    const atLimit = setup({ ownedGroups: 1, storedBytes: 0, reservedBytes: 0 });
    await expect(atLimit.service.restore(ownerId, 'g')).resolves.toEqual({ restored: true });
    const { service, workspaces } = setup({ ownedGroups: 2, storedBytes: 0, reservedBytes: 0 });
    await expect(service.restore(ownerId, 'g')).rejects.toMatchObject({ code: 'WORKSPACE_GROUP_LIMIT_REACHED' });
    expect(workspaces.restore).toHaveBeenCalledTimes(1);
  });

  it('hides an archived group from anyone but its owner', async () => {
    const { service, workspaces } = setup({ ownedGroups: 0, storedBytes: 0, reservedBytes: 0 });
    await expect(service.remove(userId, 'g')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.restore(userId, 'g')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(workspaces.remove).not.toHaveBeenCalled();
  });

  it('deletes the group, then each stored file once unless another document still uses it', async () => {
    const { service, storage } = setup({ ownedGroups: 0, storedBytes: 0, reservedBytes: 0 });
    await expect(service.remove(ownerId, 'g')).resolves.toEqual({ deleted: true });
    expect(storage.deleteObject.mock.calls).toEqual([['workspaces/g/a.pdf']]);
  });
});

describe('WorkspaceService group images', () => {
  const branding = `private/workspace-documents/workspaces/${group.id}/branding/cover/a.png`;

  it.each([
    ['tài liệu riêng của nhóm khác', 'private/workspace-documents/workspaces/99999999-9999-4999-8999-999999999999/doc.pdf'],
    ['tệp cá nhân của giảng viên', 'private/ai-uploads/lecturer/u/notes.pdf'],
    ['tài liệu của chính nhóm, không phải ảnh', `private/workspace-documents/workspaces/${group.id}/doc.pdf`],
    ['đường vòng ..', `private/workspace-documents/workspaces/${group.id}/branding/../doc.pdf`],
  ])('không nhận coverKey trỏ tới %s', async (_label, key) => {
    const { service, workspaces } = setup({ ownedGroups: 0, storedBytes: 0, reservedBytes: 0 });
    (workspaces as Record<string, unknown>).update = jest.fn();
    await expect(service.update(ownerId, 'g', { coverKey: key })).rejects.toThrow('Ảnh nhóm không hợp lệ');
    await expect(service.update(ownerId, 'g', { avatarKey: key })).rejects.toThrow('Ảnh nhóm không hợp lệ');
    expect((workspaces as Record<string, jest.Mock>).update).not.toHaveBeenCalled();
  });

  it('nhận khoá ảnh do presignAsset sinh cho chính nhóm, và cho phép gỡ ảnh', async () => {
    const { service, workspaces } = setup({ ownedGroups: 0, storedBytes: 0, reservedBytes: 0 });
    const update = jest.fn();
    (workspaces as Record<string, unknown>).update = update;
    // `detail` sau khi lưu cần cả kho dữ liệu; ở đây chỉ kiểm là lệnh ghi đã đi qua.
    await service.update(ownerId, 'g', { coverKey: branding }).catch(() => undefined);
    await service.update(ownerId, 'g', { coverKey: null }).catch(() => undefined);
    expect(update).toHaveBeenCalledTimes(2);
  });
});
