import { isWorkspaceAttachmentMessage } from './workspace-chat-content';

describe('WorkspaceChatService attachment editing guard', () => {
  it('recognises uploaded files and images', () => {
    expect(isWorkspaceAttachmentMessage('🖼️ avatar.png\nhttps://cdn.example/avatar.png')).toBe(true);
    expect(isWorkspaceAttachmentMessage('📎 bai-tap.pdf\nhttps://cdn.example/bai-tap.pdf')).toBe(true);
  });

  it('keeps ordinary text and shared links editable', () => {
    expect(isWorkspaceAttachmentMessage('Hẹn học lúc 20:00')).toBe(false);
    expect(isWorkspaceAttachmentMessage('Xem tài liệu https://example.com/tai-lieu')).toBe(false);
  });
});

jest.mock('@codementor/messaging', () => ({ EVENT_BUS: Symbol('EVENT_BUS') }));
jest.mock('@codementor/platform', () => ({ ObjectStorageService: class {} }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { WorkspaceChatService } = require('./workspace-chat.service');

describe('WorkspaceChatService attachment links', () => {
  const groupId = '20000000-0000-4000-8000-000000000001';
  const base = 'https://cdn.example/private/workspace-documents';
  const storage = {
    documentKeyFromUrl: (url: string) => {
      const at = url.indexOf('/private/workspace-documents/');
      return at < 0 ? null : url.slice(at + 1);
    },
    isDocumentKeyFor: (key: string, prefix: string) =>
      key.startsWith(`private/workspace-documents/${prefix}/`) && !key.includes('..'),
    presignDownload: jest.fn().mockResolvedValue({ isFail: false, value: { url: 'signed', expiresInSeconds: 900 } }),
  };
  const service = new WorkspaceChatService(
    { detail: jest.fn().mockResolvedValue({ id: groupId }) } as never,
    {} as never,
    {} as never,
    storage as never,
  );

  it('signs a file from this group chat', async () => {
    await expect(
      service.attachmentView('u', 'g', `${base}/workspaces/${groupId}/chat/a.png`),
    ).resolves.toEqual({ url: 'signed', expiresInSeconds: 900 });
  });

  it.each([
    ['another group', `${base}/workspaces/99999999-9999-4999-8999-999999999999/chat/a.png`],
    ['a group document, not a chat file', `${base}/workspaces/${groupId}/doc.pdf`],
    ['a path escape', `${base}/workspaces/${groupId}/chat/../doc.pdf`],
    ['a link outside storage', 'https://example.com/a.png'],
  ])('refuses %s', async (_label, url) => {
    await expect(service.attachmentView('u', 'g', url)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
