import { NotAuthorized, NotFound, QuotaExceeded } from '@codementor/kernel';
import {
  WORKSPACE_PERMISSIONS,
  type EffectivePermissions,
  type WorkspacePermission,
} from '../domain/model/workspace-policy';
import { WorkspaceContentService } from './workspace-content.service';

jest.mock('@codementor/platform', () => ({
  DOCUMENT_CONTENT_TYPES: [],
  ObjectStorageService: class ObjectStorageService {},
}));

describe('WorkspaceContentService permission boundaries', () => {
  const userId = '10000000-0000-4000-8000-000000000001';
  const otherUserId = '10000000-0000-4000-8000-000000000002';
  const workspaceId = '20000000-0000-4000-8000-000000000001';
  const contentId = '30000000-0000-4000-8000-000000000001';

  function createService(granted: WorkspacePermission[]) {
    const permissions = Object.fromEntries(
      WORKSPACE_PERMISSIONS.map((permission) => [permission, granted.includes(permission)]),
    ) as EffectivePermissions;
    const workspaces = {
      isPlatformAdmin: jest.fn().mockResolvedValue(false),
      detail: jest.fn().mockResolvedValue({
        id: workspaceId,
        memberCount: 5,
        plan: { name: 'Plus', features: ['advanced_assignments'], restriction: null },
        currentMembership: { id: contentId, role: 'deputy', permissions },
      }),
    };
    const content = {
      findDocument: jest.fn().mockResolvedValue({
        id: contentId,
        uploaderId: otherUserId,
        deletedAt: null,
      }),
      updateDocument: jest.fn().mockResolvedValue({ id: contentId }),
      exerciseDetail: jest.fn().mockResolvedValue({
        id: contentId,
        authorId: otherUserId,
        publicationStatus: 'published',
        assignmentMemberIds: [],
      }),
      updateExercise: jest.fn().mockResolvedValue({ id: contentId }),
      assignmentNotificationRecipients: jest.fn().mockResolvedValue([]),
      softDeleteExercise: jest.fn().mockResolvedValue(true),
    };
    return {
      service: new WorkspaceContentService(
        workspaces as never,
        content as never,
        {} as never,
        {} as never,
        {} as never,
        { publish: jest.fn() } as never,
      ),
      content,
      workspaces,
    };
  }

  describe('exerciseDetail (studio payload)', () => {
    const stored = {
      exerciseId: 'ex-1',
      testCases: [
        { order: 1, visibility: 'public', expected: '1' },
        { order: 2, visibility: 'hidden', expected: 'SECRET' },
      ],
      languages: [{ id: 'python', referenceSolution: 'SECRET_SOLUTION' }],
    };
    function build(granted: WorkspacePermission[], authorId = otherUserId) {
      const made = createService(granted);
      made.content.exerciseDetail.mockResolvedValue({
        id: contentId, exerciseId: 'ex-1', authorId, visibility: 'group',
        publicationStatus: 'published', assignmentMemberIds: [],
      });
      (made.content as Record<string, unknown>).listAssignments = jest.fn().mockResolvedValue({ items: [] });
      const mongo = { collection: () => ({ findOne: async () => structuredClone(stored) }) };
      const service = new WorkspaceContentService(
        made.workspaces as never, made.content as never, {} as never, {} as never, mongo as never, { publish: jest.fn() } as never,
      );
      return service;
    }

    it('does not send reference solutions or hidden tests to a plain member', async () => {
      const result = await build(['view_exercise']).exerciseDetail(userId, 'workspace', contentId);
      expect(JSON.stringify(result.content)).not.toContain('SECRET');
      expect(result.canEdit).toBe(false);
    });

    it('sends the full content to someone allowed to edit', async () => {
      const result = await build(['view_exercise', 'edit_exercise']).exerciseDetail(userId, 'workspace', contentId);
      expect(JSON.stringify(result.content)).toContain('SECRET_SOLUTION');
      expect(JSON.stringify(result.content)).toContain('SECRET');
    });
  });

  describe('reading one document (report deep link)', () => {
    const removed = { id: contentId, uploaderId: otherUserId, status: 'published', deletedAt: new Date(), storageKey: null, url: 'https://x.test/doc.pdf' };

    it('shows a platform admin a removed document, even without view_doc', async () => {
      const { service, content, workspaces } = createService([]);
      workspaces.isPlatformAdmin.mockResolvedValue(true);
      content.findDocument.mockResolvedValue(removed);
      await expect(service.document(userId, 'workspace', contentId)).resolves.toMatchObject({ id: contentId });
      await expect(service.documentDownload(userId, 'workspace', contentId, true)).resolves.toMatchObject({ url: removed.url });
    });

    it('hides a removed document from a member, and an unpublished one without review rights', async () => {
      const { service, content } = createService(['view_doc']);
      content.findDocument.mockResolvedValue(removed);
      await expect(service.document(userId, 'workspace', contentId)).rejects.toBeInstanceOf(NotFound);
      content.findDocument.mockResolvedValue({ ...removed, deletedAt: null, status: 'pending' });
      await expect(service.documentDownload(userId, 'workspace', contentId)).rejects.toBeInstanceOf(NotFound);
    });

    it('refuses a member without view_doc', async () => {
      const { service } = createService([]);
      await expect(service.document(userId, 'workspace', contentId)).rejects.toBeInstanceOf(NotAuthorized);
    });
  });

  it('allows approve_doc to change status without granting metadata editing', async () => {
    const { service, content } = createService(['approve_doc']);

    await expect(
      service.updateDocument(userId, 'workspace', contentId, { status: 'published' }),
    ).resolves.toEqual({ id: contentId });
    await expect(
      service.updateDocument(userId, 'workspace', contentId, { title: 'Không được phép' }),
    ).rejects.toBeInstanceOf(NotAuthorized);
    expect(content.updateDocument).toHaveBeenCalledTimes(1);
  });

  it('does not let delete_doc approve a document', async () => {
    const { service } = createService(['delete_doc']);

    await expect(
      service.updateDocument(userId, 'workspace', contentId, { status: 'published' }),
    ).rejects.toBeInstanceOf(NotAuthorized);
  });

  it('allows edit_doc to edit metadata without granting approval', async () => {
    const { service, content } = createService(['edit_doc']);

    await expect(
      service.updateDocument(userId, 'workspace', contentId, { title: 'Tiêu đề mới' }),
    ).resolves.toEqual({ id: contentId });
    await expect(
      service.updateDocument(userId, 'workspace', contentId, { status: 'published' }),
    ).rejects.toBeInstanceOf(NotAuthorized);
    expect(content.updateDocument).toHaveBeenCalledTimes(1);
  });

  it('allows assign_exercise to update assignment fields only', async () => {
    const { service, content } = createService(['assign_exercise']);

    await expect(
      service.updateExercise(userId, 'workspace', contentId, { memberIds: [contentId] }),
    ).resolves.toEqual({ updated: true });
    await expect(
      service.updateExercise(userId, 'workspace', contentId, { title: 'Không được phép' }),
    ).rejects.toBeInstanceOf(NotAuthorized);
    expect(content.updateExercise).toHaveBeenCalledTimes(1);
  });

  it('XP là trường nội dung: cần quyền sửa bài, và được ghi xuống', async () => {
    const assigner = createService(['assign_exercise']);
    await expect(
      assigner.service.updateExercise(userId, 'workspace', contentId, { xpReward: 500 }),
    ).rejects.toBeInstanceOf(NotAuthorized);
    expect(assigner.content.updateExercise).not.toHaveBeenCalled();

    const editor = createService(['edit_exercise']);
    editor.content.exerciseDetail.mockResolvedValue({
      id: contentId,
      authorId: userId,
      visibility: 'group',
      publicationStatus: 'published',
      assignmentMemberIds: [],
    });
    await editor.service.updateExercise(userId, 'workspace', contentId, { xpReward: 50 });
    expect(editor.content.updateExercise).toHaveBeenCalledWith(
      expect.anything(),
      contentId,
      expect.objectContaining({ xpReward: 50 }),
    );
  });

  it('không cho sửa nội dung bài kho chung, kể cả chủ nhóm', async () => {
    const { service, content } = createService(['edit_exercise']);
    content.exerciseDetail.mockResolvedValue({
      id: contentId,
      authorId: 'tac-gia-khac',
      visibility: 'public',
      publicationStatus: 'published',
      assignmentMemberIds: [],
    });
    await expect(
      service.updateExercise(userId, 'workspace', contentId, { title: 'Sửa bài của cả hệ thống' }),
    ).rejects.toThrow('kho bài chung');
    expect(content.updateExercise).not.toHaveBeenCalled();
  });

  it('allows edit_own_exercise to edit own content but not assignments', async () => {
    const { service, content } = createService(['edit_own_exercise']);
    content.exerciseDetail.mockResolvedValue({
      id: contentId,
      authorId: userId,
      visibility: 'group',
      publicationStatus: 'published',
      assignmentMemberIds: [],
    });

    await expect(
      service.updateExercise(userId, 'workspace', contentId, { title: 'Bài của tôi' }),
    ).resolves.toEqual({ updated: true });
    await expect(
      service.updateExercise(userId, 'workspace', contentId, { memberIds: [contentId] }),
    ).rejects.toBeInstanceOf(NotAuthorized);
  });

  it('does not let edit_exercise delete another author exercise', async () => {
    const { service } = createService(['edit_exercise']);

    await expect(service.deleteExercise(userId, 'workspace', contentId)).rejects.toBeInstanceOf(
      NotAuthorized,
    );
  });

  it('allows delete_exercise to remove any exercise without granting content editing', async () => {
    const { service, content } = createService(['delete_exercise']);

    await expect(service.deleteExercise(userId, 'workspace', contentId, { reason: 'Không còn phù hợp' })).resolves.toBeUndefined();
    await expect(
      service.updateExercise(userId, 'workspace', contentId, { title: 'Không được phép' }),
    ).rejects.toBeInstanceOf(NotAuthorized);
    expect(content.softDeleteExercise).toHaveBeenCalledTimes(1);
  });
});

describe('WorkspaceContentService uploads against the owner plan', () => {
  const MB = 1024 ** 2;
  const ownerId = '10000000-0000-4000-8000-000000000009';
  const groupId = '20000000-0000-4000-8000-000000000002';
  const key = `docs/workspaces/${groupId}/file.pdf`;
  const permissions = Object.fromEntries(WORKSPACE_PERMISSIONS.map((p) => [p, true])) as EffectivePermissions;
  const free = { source: 'free', planName: 'Free', maxOwnedGroups: 1, maxMembersPerGroup: 10, maxStorageBytes: 100 * MB, maxUploadBytes: 10 * MB, monthlyAiRequests: 30, features: [] };

  function setup(usage = { ownedGroups: 1, storedBytes: 0, reservedBytes: 0 }, restriction: unknown = null) {
    const workspaces = {
      detail: jest.fn().mockResolvedValue({
        id: groupId,
        owner: { id: ownerId },
        plan: { name: 'Free', features: [], restriction },
        currentMembership: { id: 'm', role: 'member', permissions },
      }),
    };
    const content = { createDocument: jest.fn().mockResolvedValue({ id: 'doc' }) };
    const quota = {
      snapshot: jest.fn().mockResolvedValue({ entitlements: free, usage }),
      // Run the guard the way the repository does: against the snapshot read under lock.
      reserveUpload: jest.fn(async (input: { guard: (s: unknown) => void }) => input.guard({ entitlements: free, usage })),
      isDocumentKeyInUse: jest.fn().mockResolvedValue(false),
    };
    const storage = {
      presignDocumentUpload: jest.fn().mockResolvedValue({ isFail: false, value: { objectKey: key, uploadUrl: 'u' } }),
      uploadUrlTtlSeconds: 900,
      isDocumentKeyFor: jest.fn().mockReturnValue(true),
      objectSize: jest.fn().mockResolvedValue(4 * MB),
      maxDocumentUploadBytes: 50 * MB,
    };
    const service = new WorkspaceContentService(
      workspaces as never,
      content as never,
      quota as never,
      storage as never,
      {} as never,
      { publish: jest.fn() } as never,
    );
    return { service, content, quota, storage, workspaces };
  }

  it('refuses uploads in a read-only group without reserving anything', async () => {
    const { service, quota } = setup(undefined, { stage: 'read_only', reasons: ['members'], hiddenAt: new Date() });
    await expect(
      service.presign('uploader', 'g', { filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 1 * MB } as never),
    ).rejects.toMatchObject({ code: 'WORKSPACE_GROUP_READ_ONLY' });
    expect(quota.reserveUpload).not.toHaveBeenCalled();
  });

  it('keeps deadlines and partial assignment for plans with advanced assignments', async () => {
    const { service, workspaces } = setup();
    workspaces.detail.mockResolvedValue({
      id: groupId,
      owner: { id: ownerId },
      memberCount: 5,
      plan: { name: 'Free', features: [], restriction: null },
      currentMembership: { id: 'm', role: 'owner', permissions },
    });
    await expect(
      service.attachExercise('owner', 'g', { exerciseId: 'e', memberIds: ['a', 'b', 'c', 'd'], dueAt: '2026-12-01T00:00:00Z' } as never),
    ).rejects.toMatchObject({ code: 'WORKSPACE_FEATURE_LOCKED' });
    await expect(
      service.attachExercise('owner', 'g', { exerciseId: 'e', memberIds: ['a', 'b'] } as never),
    ).rejects.toMatchObject({ code: 'WORKSPACE_FEATURE_LOCKED' });
  });

  it('reserves the signed size against the group owner, not the uploader', async () => {
    const { service, quota } = setup();
    await service.presign('uploader', 'g', { filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 4 * MB } as never);
    expect(quota.reserveUpload).toHaveBeenCalledWith(expect.objectContaining({ ownerId, groupId, objectKey: key, bytes: 4 * MB }));
  });

  it('refuses a file above the plan limit before handing out a URL that works', async () => {
    const { service } = setup();
    await expect(
      service.presign('uploader', 'g', { filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 11 * MB } as never),
    ).rejects.toMatchObject({ code: 'WORKSPACE_FILE_SIZE_EXCEEDED' });
  });

  it('refuses when the remaining storage is too small', async () => {
    const { service } = setup({ ownedGroups: 1, storedBytes: 98 * MB, reservedBytes: 0 });
    await expect(
      service.presign('uploader', 'g', { filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 5 * MB } as never),
    ).rejects.toBeInstanceOf(QuotaExceeded);
  });

  it('records the size stored in S3, not the size in the request', async () => {
    const { service, content } = setup();
    await service.createDocument('uploader', 'g', { title: 'T', docType: 'PDF', sizeBytes: 1, storageKey: key, url: 'u' } as never);
    expect(content.createDocument).toHaveBeenCalledWith(groupId, expect.objectContaining({ sizeBytes: 4 * MB }), expect.objectContaining({ ownerId }));
  });

  it('refuses to register the same stored object twice', async () => {
    const { service, quota, content } = setup();
    quota.isDocumentKeyInUse.mockResolvedValue(true);
    await expect(
      service.createDocument('uploader', 'g', { title: 'T', docType: 'PDF', sizeBytes: 1, storageKey: key, url: 'u' } as never),
    ).rejects.toThrow('đã được thêm');
    expect(content.createDocument).not.toHaveBeenCalled();
  });
});

describe('WorkspaceContentService.submissionHistory', () => {
  const HIDDEN_EXPECTED = '918273645';
  const runDetail = {
    submissionId: 'sub-1',
    cases: [
      { order: 1, passed: true, verdict: 'accepted', expected: '21', actual: '21', stderr: '', runtimeMs: 1, memoryKb: 1 },
      {
        order: 2,
        passed: false,
        verdict: 'wrong_answer',
        expected: HIDDEN_EXPECTED,
        actual: '1',
        stderr: 'hidden stderr',
        runtimeMs: 1,
        memoryKb: 1,
      },
    ],
  };

  function createService(canReview: boolean) {
    const collections: Record<string, unknown[]> = {
      submission_run_details: [runDetail],
      exercise_contents: [
        { exerciseId: 'ex-1', testCases: [{ order: 1, visibility: 'public' }, { order: 2, visibility: 'hidden' }] },
      ],
    };
    const mongo = {
      collection: (name: string) => ({ find: () => ({ toArray: async () => collections[name] }) }),
    };
    const workspaces = {
      detail: jest.fn().mockResolvedValue({
        id: 'group-1',
        currentMembership: { id: 'member-1', role: 'member', permissions: { review_submission: canReview } },
      }),
    };
    const content = {
      assignmentExists: jest.fn().mockResolvedValue(true),
      submissionHistory: jest.fn().mockResolvedValue([{ id: 'sub-1', exerciseId: 'ex-1' }]),
    };
    return new WorkspaceContentService(
      workspaces as never,
      content as never,
      {} as never,
      {} as never,
      mongo as never,
      { publish: jest.fn() } as never,
    );
  }

  it('thành viên thường không thấy expected, actual, stderr của test ẩn', async () => {
    const history = await createService(false).submissionHistory('user-1', 'g', 'assignment-1');
    const serialized = JSON.stringify(history);
    expect(serialized).not.toContain(HIDDEN_EXPECTED);
    expect(serialized).not.toContain('hidden stderr');
    expect(serialized).toContain('"expected":"21"');
  });

  it('người duyệt vẫn thấy bản đầy đủ', async () => {
    const history = await createService(true).submissionHistory('user-1', 'g', 'assignment-1');
    expect(JSON.stringify(history)).toContain(HIDDEN_EXPECTED);
  });
});
