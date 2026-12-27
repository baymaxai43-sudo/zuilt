import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatMarkdown, parseBlocks } from './chat-markdown';

const md = (content: string) => renderToStaticMarkup(createElement(ChatMarkdown, { content }));

describe('chat markdown', () => {
  it('splits paragraphs, headings, lists and code fences', () => {
    const blocks = parseBlocks(
      '# Plan\nFirst line\nsecond line\n\n- one\n- two\n\n1. a\n2. b\n\n```\nconst x = 1;\n```',
    );
    expect(blocks.map((b) => b.type)).toEqual(['h', 'p', 'ul', 'ol', 'code']);
    expect(blocks[1]).toEqual({ type: 'p', lines: ['First line', 'second line'] });
  });

  it('renders inline code, bold, italic and safe links', () => {
    const html = md('Use `pnpm`, **really**, *now*. See [docs](https://example.com/a).');
    expect(html).toContain('<code');
    expect(html).toContain('<strong class="font-semibold text-ink">really</strong>');
    expect(html).toContain('<em>now</em>');
    expect(html).toContain('href="https://example.com/a"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('never renders raw HTML or non-http links', () => {
    const html = md('<script>alert(1)</script> [x](javascript:alert(1))');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('href="javascript');
  });

  it('leaves snake_case and lone asterisks alone', () => {
    const html = md('my_variable_name and 2 * 3 * 4');
    expect(html).not.toContain('<em>');
  });
});
