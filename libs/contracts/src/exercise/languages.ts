/**
 * Ngôn ngữ bộ chấm chạy được và tên hiển thị chuẩn của từng cái — khớp `LANGUAGES` của
 * `@codementor/solve` ở frontend. exercise-service và workspace-service cùng ghi
 * `exercise_contents`, nên cùng một bảng ở đây thay vì mỗi nơi một bản chép.
 * ponytail: chép tay từ judge-service; thêm ngôn ngữ ở đó thì thêm ở đây.
 */
export const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  python: 'Python',
  c: 'C',
  cpp: 'C++',
  java: 'Java',
  php: 'PHP',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  go: 'Go',
};

type WithLanguages = { languages?: Array<{ id: string; label: string }> };

/**
 * `languages[].label` về tên chuẩn theo id. Lecter từng lưu "Python 3.11", "Go 1.22"; trang giải
 * bài khớp theo tên nên rơi về đủ 8 ngôn ngữ với template rỗng. Id lạ giữ nguyên để lỗi kiểm tra
 * nói đúng thứ đã gửi.
 */
export function normalizeLanguageLabels<T extends WithLanguages>(content: T): T {
  if (!Array.isArray(content.languages)) return content;
  return {
    ...content,
    languages: content.languages.map((language) => ({
      ...language,
      label: LANGUAGE_LABELS[language.id] ?? language.label,
    })),
  };
}

/**
 * Lý do danh sách ngôn ngữ không lưu được, hoặc `null`. Id lạ thì học viên nộp bài sẽ nhận 400
 * "Ngôn ngữ không được bài tập này hỗ trợ"; id trùng thì trang giải bài hiện hai lựa chọn cùng
 * tên và lời giải mẫu nào được chấm là may rủi.
 */
export function languageListProblem(languages: Array<{ id: string }> | undefined): string | null {
  if (!languages) return null;
  const unknown = languages.map((language) => language.id).filter((id) => !(id in LANGUAGE_LABELS));
  if (unknown.length) {
    return `Ngôn ngữ không hỗ trợ: ${[...new Set(unknown)].join(', ')}. Chỉ nhận ${Object.keys(LANGUAGE_LABELS).join(', ')}.`;
  }
  const seen = new Set<string>();
  const duplicated = languages.map((language) => language.id).filter((id) => seen.has(id) || !seen.add(id));
  if (duplicated.length) return `Ngôn ngữ bị khai trùng: ${[...new Set(duplicated)].join(', ')}.`;
  return null;
}
