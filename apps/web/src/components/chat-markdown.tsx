import { Fragment, type ReactNode } from 'react';

/**
 * A small, dependency-free Markdown renderer for assistant replies in the agent chat.
 * It builds React elements (never raw HTML), so message text cannot inject markup.
 * Supported: paragraphs and line breaks, `#`–`###` headings, `-`/`*` and `1.` lists,
 * ``` fenced code, `inline code`, **bold**, *italic* / _italic_, and [links](https://…)
 * (http/https only, opened in a new tab). Anything else renders as plain text.
 */

type Block =
  | { type: 'p'; lines: string[] }
  | { type: 'h'; level: 1 | 2 | 3; text: string }
  | { type: 'ul' | 'ol'; items: string[] }
  | { type: 'code'; text: string };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^(#{1,3})\s+(.*)$/;
const FENCE = /^\s*```/;

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (FENCE.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i]!)) body.push(lines[i++]!);
      i++; // closing fence (or end of text)
      blocks.push({ type: 'code', text: body.join('\n') });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({
        type: 'h',
        level: heading[1]!.length as 1 | 2 | 3,
        text: heading[2]!.trim(),
      });
      i++;
      continue;
    }
    const listRe = BULLET.test(line) ? BULLET : NUMBERED.test(line) ? NUMBERED : null;
    if (listRe) {
      const items: string[] = [];
      while (i < lines.length && listRe.test(lines[i]!)) items.push(listRe.exec(lines[i++]!)![1]!);
      blocks.push({ type: listRe === BULLET ? 'ul' : 'ol', items });
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !FENCE.test(lines[i]!) &&
      !HEADING.test(lines[i]!) &&
      !BULLET.test(lines[i]!) &&
      !NUMBERED.test(lines[i]!)
    ) {
      para.push(lines[i++]!);
    }
    blocks.push({ type: 'p', lines: para });
  }
  return blocks;
}

const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(\*(?=\S)[^*\n]*?\S\*)|(\b_(?=\S)[^_\n]*?\S_\b)/g;

export function renderInline(text: string, keyPrefix = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const match of text.matchAll(INLINE)) {
    const token = match[0];
    const start = match.index ?? 0;
    if (start > last) out.push(text.slice(last, start));
    const key = `${keyPrefix}-${n++}`;
    if (token.startsWith('`')) {
      out.push(
        <code
          key={key}
          className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[0.85em] text-ink"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**')) {
      out.push(
        <strong key={key} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('[')) {
      const m = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token)!;
      out.push(
        <a
          key={key}
          href={m[2]}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-brand underline decoration-brand/30 underline-offset-2 hover:decoration-brand"
        >
          {m[1]}
        </a>,
      );
    } else {
      out.push(<em key={key}>{token.slice(1, -1)}</em>);
    }
    last = start + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function ChatMarkdown({ content }: { content: string }) {
  const blocks = parseBlocks(content);
  return (
    <div className="flex flex-col gap-3 break-words">
      {blocks.map((b, bi) => {
        const k = `b${bi}`;
        switch (b.type) {
          case 'h':
            return (
              <p key={k} className="font-semibold text-ink">
                {renderInline(b.text, k)}
              </p>
            );
          case 'ul':
          case 'ol': {
            const List = b.type;
            return (
              <List
                key={k}
                className={`flex flex-col gap-1 pl-5 ${b.type === 'ul' ? 'list-disc' : 'list-decimal'} marker:text-subtle`}
              >
                {b.items.map((item, ii) => (
                  <li key={ii} className="pl-1">
                    {renderInline(item, `${k}-${ii}`)}
                  </li>
                ))}
              </List>
            );
          }
          case 'code':
            return (
              <pre
                key={k}
                className="overflow-x-auto rounded-xl bg-slate-900 px-4 py-3 font-mono text-[13px] leading-relaxed text-slate-100"
              >
                <code>{b.text}</code>
              </pre>
            );
          default:
            return (
              <p key={k}>
                {b.lines.map((line, li) => (
                  <Fragment key={li}>
                    {li > 0 ? <br /> : null}
                    {renderInline(line, `${k}-${li}`)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
