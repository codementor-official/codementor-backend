import { BusinessRuleViolation, Result } from '@codementor/kernel';
import type { ExerciseKind } from './exercise';

/**
 * Thân bài — khớp 1-1 với validator của collection `exercise_contents`.
 *
 * Collection đang `validationLevel: strict` + `additionalProperties: false`, nên một
 * trường thừa hay sai kiểu là bị MongoDB từ chối. Kiểu ở đây là bản sao của schema đó,
 * không phải mô hình tự do.
 */
export interface TestCase {
  order: number;
  /** stdin/stdout: đầu vào nạp qua stdin. */
  input?: string;
  /** Chế độ hàm: tham số theo VỊ TRÍ, khớp thứ tự `signature.parameters`. */
  args?: unknown[];
  /** Chuỗi ở chế độ stdin; giá trị JSON bất kỳ ở chế độ hàm. */
  expected?: unknown;
  visibility: 'public' | 'hidden';
  generated?: boolean;
  weight?: number;
}

/** Nút của Type IR: `{ kind: 'list', of: { kind: 'float' } }`. */
export type TypeIR = Record<string, unknown>;

export interface FunctionSignature {
  /** snake_case hoặc camelCase; bộ sinh code đổi sang camelCase cho JS/Java/Go/PHP, Python/C/C++ giữ nguyên. */
  functionName: string;
  parameters: { name: string; type: TypeIR; description?: string }[];
  returnType: TypeIR;
}

export type IoMode = 'stdin_stdout' | 'function';

export interface LanguageConfig {
  id: string;
  label: string;
  monaco?: string;
  starterCode?: string;
  referenceSolution?: string;
}

export interface ExerciseContent {
  statement?: string;
  /** Vắng mặt = `stdin_stdout`. Bài cũ không mang trường này và không bị migrate. */
  ioMode?: IoMode;
  signature?: FunctionSignature;
  constraints?: string[];
  hints?: { order: number; text: string; xpPenalty?: number }[];
  examples?: { input: string; output: string; explanation?: string }[];
  testCases?: TestCase[];
  languages?: LanguageConfig[];
  evaluation?: {
    checker?: 'exact' | 'trimmed' | 'float' | 'custom' | 'unordered';
    floatTolerance?: number;
    customCheckerCode?: string;
    stopOnFirstFailure?: boolean;
  };
  theory?: { summary?: string; objectives?: string[]; contentHtml?: string };
}

const MIN_TEST_CASES = 3;

/**
 * Ngôn ngữ judge-service chạy được (`LANGUAGE_CONFIG` ở execution_config.py). Ngôn ngữ ngoài
 * danh sách vẫn qua gửi duyệt, rồi học viên nộp bài mới nhận 502 (rà soát 2026-11-30, B-09).
 * ponytail: chép tay từ judge-service; thêm ngôn ngữ ở đó thì thêm ở đây.
 */
export const JUDGE_LANGUAGES = ['python', 'c', 'cpp', 'java', 'php', 'javascript', 'typescript', 'go'] as const;

// snake_case hoặc camelCase. Chữ đầu thường: Go coi tên viết hoa là export, Python có True/None.
const FUNCTION_NAME_PATTERN = /^[a-z][a-zA-Z0-9_]*$/;

/**
 * Từ khoá của Python, JavaScript và Java gộp lại.
 *
 * Tên hàm được sinh ra ở cả ba ngôn ngữ, nên trùng từ khoá của BẤT KỲ ngôn ngữ nào là hỏng —
 * và hỏng ở dạng tệ nhất: lỗi cú pháp trong code hệ thống sinh, không phải trong code học
 * viên. ponytail: chỉ liệt kê từ khoá viết thường (tên hàm buộc chữ đầu thường, và không từ
 * khoá nào của ba ngôn ngữ vừa có chữ hoa vừa mở đầu bằng chữ thường); bổ sung khi có ngôn ngữ thứ tư.
 */
const RESERVED_WORDS = new Set([
  'abstract', 'and', 'as', 'assert', 'async', 'await', 'boolean', 'break', 'byte', 'case',
  'catch', 'char', 'class', 'const', 'continue', 'def', 'default', 'del', 'delete', 'do',
  'double', 'elif', 'else', 'enum', 'except', 'export', 'extends', 'false', 'final', 'finally',
  'float', 'for', 'from', 'function', 'global', 'goto', 'if', 'implements', 'import', 'in',
  'instanceof', 'int', 'interface', 'is', 'lambda', 'let', 'long', 'native', 'new', 'none',
  'nonlocal', 'not', 'null', 'or', 'package', 'pass', 'private', 'protected', 'public',
  'raise', 'return', 'short', 'static', 'super', 'switch', 'synchronized', 'this', 'throw',
  'throws', 'transient', 'true', 'try', 'typeof', 'var', 'void', 'volatile', 'while', 'with',
  'yield',
]);

/** Tên kiểu dễ đọc cho thông báo: `list<int>`, `map<string, int>`. */
function describeType(type: TypeIR | undefined): string {
  const kind = String(type?.kind ?? '?');
  if (kind === 'list' || kind === 'optional') return `${kind}<${describeType(type?.of as TypeIR)}>`;
  if (kind === 'map') return `map<${describeType(type?.key as TypeIR)}, ${describeType(type?.value as TypeIR)}>`;
  return kind;
}

/**
 * Giá trị JSON có hợp kiểu Type IR không. Kiểu lạ thì coi là hợp (không chặn nhầm ngôn ngữ mới).
 *
 * Số nguyên phải là số nguyên "an toàn" (|n| <= 2^53-1): từ trình duyệt tới Mongo mọi số đều là
 * double, nên số lớn hơn đã bị làm tròn trước khi tới đây (điều tra 2026-12-17) — thà báo lỗi
 * còn hơn lưu im lặng một test sai. ponytail: muốn hỗ trợ đủ 64 bit phải truyền số dạng chuỗi
 * hoặc BigInt xuyên FE → BE → Mongo (Long) → judge.
 */
export function valueFitsType(value: unknown, type: TypeIR | undefined): string | null {
  const kind = type?.kind;
  const bad = (why: string) => why;
  switch (kind) {
    case 'int':
    case 'long':
      if (typeof value !== 'number' || !Number.isInteger(value)) return bad('cần là số nguyên');
      if (!Number.isSafeInteger(value))
        return bad('số nguyên vượt ±2^53 nên đã mất chính xác khi lưu, chưa hỗ trợ giá trị lớn như vậy');
      return null;
    case 'float':
      return typeof value === 'number' && Number.isFinite(value) ? null : bad('cần là số');
    case 'bool':
      return typeof value === 'boolean' ? null : bad('cần là true/false');
    case 'string':
      return typeof value === 'string' ? null : bad('cần là chuỗi');
    case 'void':
      return value === null || value === undefined ? null : bad('hàm không trả về giá trị, đáp án phải là null');
    case 'optional':
      return value === null ? null : valueFitsType(value, type?.of as TypeIR);
    case 'list': {
      if (!Array.isArray(value)) return bad('cần là danh sách');
      for (const [index, item] of value.entries()) {
        const problem = valueFitsType(item, type?.of as TypeIR);
        if (problem) return `phần tử ${index + 1}: ${problem}`;
      }
      return null;
    }
    case 'map': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad('cần là từ điển (object)');
      for (const [key, item] of Object.entries(value)) {
        const problem = valueFitsType(item, type?.value as TypeIR);
        if (problem) return `khoá "${key}": ${problem}`;
      }
      return null;
    }
    default:
      return null;
  }
}

/** Thông báo cho mọi giá trị test sai kiểu so với chữ ký; mảng rỗng nếu ổn. */
function typeProblems(content: ExerciseContent, signature: FunctionSignature): string[] {
  const parameters = signature.parameters ?? [];
  const problems: string[] = [];
  for (const testCase of content.testCases ?? []) {
    // Lệch số tham số đã được báo riêng; không đoán cột nào là cột nào.
    if ((testCase.args?.length ?? -1) === parameters.length) {
      parameters.forEach((parameter, index) => {
        const problem = valueFitsType(testCase.args?.[index], parameter.type);
        if (problem)
          problems.push(`test case ${testCase.order}, tham số "${parameter.name}" (${describeType(parameter.type)}): ${problem}`);
      });
    }
    // null được chấp nhận làm đáp án (hàm trả None/null) — chỉ kiểm khi đáp án có giá trị.
    if (testCase.expected !== undefined && testCase.expected !== null && signature.returnType?.kind) {
      const problem = valueFitsType(testCase.expected, signature.returnType);
      if (problem)
        problems.push(`test case ${testCase.order}, đáp án (${describeType(signature.returnType)}): ${problem}`);
    }
  }
  return problems;
}

/**
 * Kiểm phần riêng của chế độ hàm.
 *
 * Kiểm kiểu của `args`/`expected` theo chữ ký (`checkTypes`) chỉ cần nhìn giá trị JSON, không
 * cần chạy lời giải mẫu. Chỉ bật ở lúc gửi duyệt và lưu bài công khai; khi admin duyệt khoá
 * thì tắt để không chặn bài cũ đã có sẵn trên hệ thống.
 */
function validateFunctionMode(content: ExerciseContent, missing: string[], checkTypes: boolean): void {
  const signature = content.signature;
  if (!signature?.functionName?.trim()) {
    missing.push('chữ ký hàm');
    return;
  }

  const name = signature.functionName.trim();
  if (!FUNCTION_NAME_PATTERN.test(name)) {
    missing.push(`tên hàm "${name}" phải là snake_case hoặc camelCase (bắt đầu bằng chữ thường; chỉ chữ, số, gạch dưới)`);
  } else if (RESERVED_WORDS.has(name)) {
    missing.push(`tên hàm "${name}" trùng từ khoá của Python/JavaScript/Java`);
  }

  const parameters = signature.parameters ?? [];
  if (parameters.length === 0) {
    missing.push('ít nhất một tham số');
  }
  const names = parameters.map((parameter) => parameter.name);
  if (new Set(names).size !== names.length) {
    missing.push('tên tham số bị trùng nhau');
  }
  if (!signature.returnType?.kind) {
    missing.push('kiểu trả về');
  }

  // args phải khớp số lượng tham số. Lệch một cái là mọi case đều lỗi khi chạy, và học viên
  // lãnh thay — chặn ở đây rẻ hơn nhiều so với để admin phát hiện.
  const mismatched = (content.testCases ?? [])
    .filter((testCase) => (testCase.args?.length ?? -1) !== parameters.length)
    .map((testCase) => testCase.order);
  if (mismatched.length > 0) {
    missing.push(
      `test case ${mismatched.join(', ')} có số tham số không khớp chữ ký (cần ${parameters.length})`,
    );
  }

  if (checkTypes) missing.push(...typeProblems(content, signature));

  const withoutExpected = (content.testCases ?? [])
    .filter((testCase) => testCase.expected === undefined)
    .map((testCase) => testCase.order);
  if (withoutExpected.length > 0) {
    missing.push(`đáp án cho test case ${withoutExpected.join(', ')}`);
  }
}

/**
 * Điều kiện gửi duyệt, kiểm **tĩnh**.
 *
 * `codementor-content-model.md` §8.3 còn đòi chạy `referenceSolution` qua toàn bộ
 * testcase — việc đó cần sandbox của judge-service, hiện chưa có, nên để Phase 5b.
 * Những gì kiểm được mà không cần chạy code thì kiểm ở đây, vì mỗi lỗi lọt qua là một
 * lần admin phải tự phát hiện bằng tay.
 */
export function validateForSubmission(
  kind: ExerciseKind,
  content: ExerciseContent,
  options: { checkTypes?: boolean } = {},
): Result<true, BusinessRuleViolation> {
  const missing: string[] = [];

  if (kind === 'code') {
    if (!content.statement?.trim()) missing.push('đề bài');

    const languages = content.languages ?? [];
    if (languages.length === 0) {
      missing.push('ít nhất một ngôn ngữ');
    } else {
      // Không có lời giải mẫu thì không có gì để đối chiếu khi judge chạy thật ở 5b,
      // và admin cũng không có cách kiểm bài nhanh.
      const withoutSolution = languages
        .filter((language) => !language.referenceSolution?.trim())
        .map((language) => language.label || language.id);
      if (withoutSolution.length > 0) {
        missing.push(`lời giải mẫu cho ${withoutSolution.join(', ')}`);
      }
      const unsupported = languages
        .filter((language) => !(JUDGE_LANGUAGES as readonly string[]).includes(language.id))
        .map((language) => language.label || language.id);
      if (unsupported.length > 0) {
        missing.push(`ngôn ngữ được hệ thống chấm hỗ trợ (chưa hỗ trợ: ${unsupported.join(', ')})`);
      }
    }

    const testCases = content.testCases ?? [];
    if (testCases.length < MIN_TEST_CASES) {
      missing.push(`tối thiểu ${MIN_TEST_CASES} test case (đang có ${testCases.length})`);
    }
    // Không có case công khai thì học viên không thấy được ví dụ nào trong workspace.
    if (!testCases.some((testCase) => testCase.visibility === 'public')) {
      missing.push('ít nhất một test case công khai');
    }

    // Đề stdin/stdout đã ngừng hỗ trợ. Bài cũ vẫn chấm được (judge rẽ nhánh theo `ioMode`),
    // nhưng muốn gửi duyệt lại thì phải chuyển sang chữ ký hàm.
    if (content.ioMode === 'function') {
      validateFunctionMode(content, missing, options.checkTypes ?? true);
    } else {
      missing.push('đề theo chữ ký hàm (đề stdin/stdout đã ngừng hỗ trợ)');
    }
  }

  if (kind === 'theory' && !content.theory?.contentHtml?.trim()) {
    missing.push('nội dung bài lý thuyết');
  }

  if (missing.length > 0) {
    return Result.fail(
      new BusinessRuleViolation(`Chưa gửi duyệt được, còn thiếu: ${missing.join('; ')}`, { missing }),
    );
  }
  return Result.ok(true);
}
