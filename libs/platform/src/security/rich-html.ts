import sanitizeHtml from 'sanitize-html';

/**
 * Lọc HTML do trình soạn thảo TipTap sinh ra trước khi lưu.
 *
 * Nội dung bài học, bài viết và bài lý thuyết được render bằng `dangerouslySetInnerHTML` ở
 * trang học viên VÀ trang duyệt của admin. Không lọc thì giảng viên chèn `<img onerror>` là
 * chạy JS trong phiên admin (rà soát 2026-11-30, B-02). Danh sách cho phép bám đúng các
 * extension đang dùng: StarterKit, Image, TextAlign, Youtube, CodeBlockLowlight.
 */
const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'u', 's', 'strike',
    'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a', 'img', 'span', 'div', 'mark', 'sub', 'sup',
    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'figure', 'figcaption', 'iframe',
  ],
  allowedAttributes: {
    a: ['href', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height'],
    iframe: ['src', 'width', 'height', 'allowfullscreen', 'allow', 'frameborder'],
    ol: ['start'],
    th: ['colspan', 'rowspan'],
    td: ['colspan', 'rowspan'],
    '*': ['class', 'style', 'data-youtube-video'],
  },
  allowedStyles: { '*': { 'text-align': [/^(left|right|center|justify)$/] } },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['http', 'https'] },
  allowedIframeHostnames: ['www.youtube.com', 'www.youtube-nocookie.com', 'youtube.com', 'youtube-nocookie.com'],
  transformTags: {
    a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer nofollow' }),
  },
};

export function sanitizeRichHtml(html: string): string {
  return sanitizeHtml(html, OPTIONS);
}
