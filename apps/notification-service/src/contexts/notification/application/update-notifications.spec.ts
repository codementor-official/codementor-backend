import { fromCourseUpdated, fromRoadmapUpdated } from './notification-content.factory';

describe('thông báo bản cập nhật cho người đang học', () => {
  const course = { courseId: 'c1', slug: 'css', title: 'CSS hiện đại', changeNote: null, recipientExternalIds: ['kc-1'] };

  it('gửi riêng cho từng người học, trỏ về trang khoá học', () => {
    const draft = fromCourseUpdated(course, 'kc-1');
    expect(draft.isOk).toBe(true);
    const value = draft.value;
    expect(value).toMatchObject({
      type: 'COURSE_UPDATED',
      audienceType: 'USER',
      audienceKey: 'kc-1',
      referenceType: 'COURSE',
      referenceId: 'c1',
      actionUrl: '/courses/c1',
    });
    expect(value.message).toContain('“CSS hiện đại”');
  });

  it('kèm ghi chú thay đổi của giảng viên khi có', () => {
    const draft = fromCourseUpdated({ ...course, changeNote: '  Thêm bài Grid area  ' }, 'kc-1');
    expect(draft.value.message).toContain('Giảng viên ghi chú: “Thêm bài Grid area”');
  });

  it('cắt ghi chú dài để câu thông báo vẫn trong giới hạn', () => {
    const draft = fromCourseUpdated({ ...course, changeNote: 'x'.repeat(2000) }, 'kc-1');
    expect(draft.isOk).toBe(true);
    expect(draft.value.message.length).toBeLessThan(500);
    expect(draft.value.message).toContain('…');
  });

  it('lộ trình trỏ về trang lộ trình', () => {
    const draft = fromRoadmapUpdated({ roadmapId: 'r1', slug: 'fe', title: 'Frontend', recipientExternalIds: ['kc-2'] }, 'kc-2');
    expect(draft.value).toMatchObject({
      type: 'ROADMAP_UPDATED',
      audienceKey: 'kc-2',
      referenceType: 'ROADMAP',
      actionUrl: '/roadmaps/r1',
    });
  });
});
