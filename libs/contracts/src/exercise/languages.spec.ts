import { languageListProblem, normalizeLanguageLabels } from './languages';

describe('exercise languages', () => {
  it('đưa tên về tên chuẩn theo id, giữ nguyên id lạ', () => {
    const content = normalizeLanguageLabels({
      languages: [
        { id: 'go', label: 'Go 1.22' },
        { id: 'cobol', label: 'COBOL 85' },
      ],
    });
    expect(content.languages?.map((language) => language.label)).toEqual(['Go', 'COBOL 85']);
  });

  it('không có languages thì trả nguyên', () => {
    const content: { statement: string; languages?: Array<{ id: string; label: string }> } = { statement: 'đề' };
    expect(normalizeLanguageLabels(content)).toBe(content);
  });

  it('báo id lạ và id trùng', () => {
    expect(languageListProblem(undefined)).toBeNull();
    expect(languageListProblem([{ id: 'python' }, { id: 'go' }])).toBeNull();
    expect(languageListProblem([{ id: 'Python' }])).toContain('không hỗ trợ: Python');
    expect(languageListProblem([{ id: 'go' }, { id: 'go' }])).toContain('khai trùng: go');
  });
});
