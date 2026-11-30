import { sanitizeRichHtml } from './rich-html';

describe('sanitizeRichHtml (B-02)', () => {
  it('bỏ script, handler sự kiện và javascript:', () => {
    const out = sanitizeRichHtml(
      '<p>x<script>alert(1)</script><img src=x onerror=alert(2)><a href="javascript:alert(3)">a</a></p>',
    );
    expect(out).not.toMatch(/script|onerror|javascript:/i);
  });

  it('giữ định dạng TipTap: căn lề, code block, ảnh https, youtube', () => {
    const html =
      '<p style="text-align: center">t</p><pre><code class="language-js">x</code></pre>' +
      '<img src="https://cdn.example.com/a.png" alt="a">' +
      '<div data-youtube-video=""><iframe src="https://www.youtube-nocookie.com/embed/abc"></iframe></div>';
    const out = sanitizeRichHtml(html);
    expect(out).toContain('text-align:center');
    expect(out).toContain('class="language-js"');
    expect(out).toContain('src="https://cdn.example.com/a.png"');
    expect(out).toContain('youtube-nocookie.com/embed/abc');
  });

  it('bỏ iframe ngoài YouTube', () => {
    expect(sanitizeRichHtml('<iframe src="https://evil.example/x"></iframe>')).not.toContain('evil');
  });
});
