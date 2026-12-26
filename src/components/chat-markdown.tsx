import { Fragment, type ReactNode } from 'react';

export type InlineToken =
  | { type: 'text'; value: string }
  | { type: 'strong'; value: string }
  | { type: 'em'; value: string }
  | { type: 'code'; value: string };

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[]; start?: number }
  | { type: 'paragraph'; lines: string[] };

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+?\*\*|\*[^*\n]+?\*)/g;

/**
 * Splits a single line of text into inline Markdown tokens.
 * Plain text and raw HTML tags remain literal text tokens (React escapes them automatically).
 */
export function parseInlineTokens(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(INLINE_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      tokens.push({ type: 'text', value: text.slice(lastIndex, idx) });
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      tokens.push({ type: 'code', value: token.slice(1, -1) });
    } else if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
      tokens.push({ type: 'strong', value: token.slice(2, -2) });
    } else if (token.startsWith('*') && token.endsWith('*') && token.length >= 2) {
      tokens.push({ type: 'em', value: token.slice(1, -1) });
    } else {
      tokens.push({ type: 'text', value: token });
    }
    lastIndex = idx + token.length;
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return tokens;
}

/**
 * Parses safe block-level Markdown structures (headings, bullet lists, numbered lists, paragraphs).
 */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3;
      blocks.push({ type: 'heading', level, text: headingMatch[2] });
      i++;
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        const m = cur.match(/^[-*]\s+(.*)$/);
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    const olStartMatch = trimmed.match(/^(\d+)\.\s+/);
    if (olStartMatch) {
      const start = Number(olStartMatch[1]);
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        const m = cur.match(/^\d+\.\s+(.*)$/);
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      blocks.push(start !== 1 ? { type: 'ol', start, items } : { type: 'ol', items });
      continue;
    }

    const pLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (!cur || /^(#{1,3})\s+/.test(cur) || /^[-*]\s+/.test(cur) || /^\d+\.\s+/.test(cur)) {
        break;
      }
      pLines.push(lines[i].trimEnd());
      i++;
    }
    blocks.push({ type: 'paragraph', lines: pLines });
  }

  return blocks;
}

function renderInline(text: string, isUser: boolean): ReactNode[] {
  return parseInlineTokens(text).map((tok, idx) => {
    switch (tok.type) {
      case 'strong':
        return (
          <strong key={idx} className="font-semibold">
            {tok.value}
          </strong>
        );
      case 'em':
        return <em key={idx}>{tok.value}</em>;
      case 'code':
        return (
          <code
            key={idx}
            className={`rounded px-1 py-0.5 font-mono text-[12px] ${
              isUser ? 'bg-orange-700/60 text-white' : 'bg-stone-200/80 text-stone-800'
            }`}
          >
            {tok.value}
          </code>
        );
      case 'text':
        return <Fragment key={idx}>{tok.value}</Fragment>;
    }
  });
}

/**
 * Renders chat Markdown safely as React elements (never uses dangerouslySetInnerHTML or raw HTML).
 */
export function ChatMarkdown({ text, isUser = false }: { text: string; isUser?: boolean }) {
  const blocks = parseMarkdownBlocks(text);
  if (blocks.length === 0) return null;

  return (
    <div className="space-y-1.5 leading-relaxed">
      {blocks.map((block, bIdx) => {
        if (block.type === 'heading') {
          const cls =
            block.level === 1
              ? 'text-base font-bold'
              : block.level === 2
                ? 'text-sm font-bold'
                : 'text-sm font-semibold';
          return (
            <p key={bIdx} className={cls}>
              {renderInline(block.text, isUser)}
            </p>
          );
        }

        if (block.type === 'ul') {
          return (
            <ul key={bIdx} className="list-disc space-y-0.5 pl-5">
              {block.items.map((item, idx) => (
                <li key={idx}>{renderInline(item, isUser)}</li>
              ))}
            </ul>
          );
        }

        if (block.type === 'ol') {
          return (
            <ol key={bIdx} start={block.start} className="list-decimal space-y-0.5 pl-5">
              {block.items.map((item, idx) => (
                <li key={idx}>{renderInline(item, isUser)}</li>
              ))}
            </ol>
          );
        }

        return (
          <p key={bIdx}>
            {block.lines.map((line, lIdx) => (
              <Fragment key={lIdx}>
                {lIdx > 0 && <br />}
                {renderInline(line, isUser)}
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}
