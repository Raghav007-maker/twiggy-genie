import { describe, expect, it } from 'vitest';
import { formatChatStreamError } from '@/lib/ai/chat-error';
import { parseInlineTokens, parseMarkdownBlocks } from '../chat-markdown';

describe('ChatMarkdown parsers', () => {
  it('parses bold, italic, and inline code without turning raw HTML into markup tokens', () => {
    const tokens = parseInlineTokens('**Restaurant:** `R007` *spicy* <script>alert(1)</script>');
    expect(tokens).toEqual([
      { type: 'strong', value: 'Restaurant:' },
      { type: 'text', value: ' ' },
      { type: 'code', value: 'R007' },
      { type: 'text', value: ' ' },
      { type: 'em', value: 'spicy' },
      { type: 'text', value: ' <script>alert(1)</script>' },
    ]);
  });

  it('parses headings, bullet lists, numbered lists, and paragraphs', () => {
    const blocks = parseMarkdownBlocks(
      [
        '### Preview',
        '',
        '- Gulab Jamun x1 (₹148)',
        '- Paneer Tikka x1 (₹240)',
        '',
        '1. Confirm',
        '2. Enjoy',
        '',
        'Total: ₹388',
      ].join('\n'),
    );

    expect(blocks).toEqual([
      { type: 'heading', level: 3, text: 'Preview' },
      { type: 'ul', items: ['Gulab Jamun x1 (₹148)', 'Paneer Tikka x1 (₹240)'] },
      { type: 'ol', items: ['Confirm', 'Enjoy'] },
      { type: 'paragraph', lines: ['Total: ₹388'] },
    ]);
  });

  it('preserves explicit numbering when bullet lists appear between ordered items', () => {
    const blocks = parseMarkdownBlocks(
      [
        '1. **Tadka Cafe 73**',
        '- Kadai Paneer',
        '2. **Royal Co 19**',
        '- Schezwan Fried Rice',
        '3. **Sweet Corner 85**',
        '- Mysore Masala Dosa',
      ].join('\n'),
    );

    expect(blocks).toEqual([
      { type: 'ol', items: ['**Tadka Cafe 73**'] },
      { type: 'ul', items: ['Kadai Paneer'] },
      { type: 'ol', start: 2, items: ['**Royal Co 19**'] },
      { type: 'ul', items: ['Schezwan Fried Rice'] },
      { type: 'ol', start: 3, items: ['**Sweet Corner 85**'] },
      { type: 'ul', items: ['Mysore Masala Dosa'] },
    ]);
  });
});

describe('formatChatStreamError', () => {
  it('maps Gemini high-demand, rate-limit, and timeout errors to helpful messages', () => {
    expect(
      formatChatStreamError(new Error('This model is currently experiencing high demand.')),
    ).toContain('high demand');
    expect(formatChatStreamError(new Error('Quota exceeded 429'))).toContain('rate limit');
    expect(formatChatStreamError(new Error('The operation timed out'))).toContain('timed out');
    expect(formatChatStreamError(new Error('postgres secret://foo'))).toBe(
      'Genie could not complete that response. Please retry.',
    );
  });
});
