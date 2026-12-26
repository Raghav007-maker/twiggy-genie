import { describe, expect, it } from 'vitest';
import {
  canUseSpeechSynthesis,
  extractSpeechTranscript,
  getSpeechRecognitionCtor,
  pickVoiceLang,
  stripMarkdownForSpeech,
  type BrowserSpeechRecognitionResultList,
} from '../voice';

function makeResults(
  entries: Array<{ text: string; isFinal?: boolean }>,
): BrowserSpeechRecognitionResultList {
  const list = entries.map((entry) => {
    const item = { 0: { transcript: entry.text }, length: 1, isFinal: entry.isFinal ?? true };
    return item;
  });
  return Object.assign(list, { length: list.length });
}

describe('voice helpers', () => {
  it('strips Markdown formatting so speech output reads cleanly', () => {
    const raw = [
      '### Order Preview',
      '- **Gulab Jamun** x1 (`₹148`)',
      '- *Total:* ₹148',
      '1. Shall I place this order?',
    ].join('\n');

    const spoken = stripMarkdownForSpeech(raw);
    expect(spoken).not.toContain('**');
    expect(spoken).not.toContain('###');
    expect(spoken).not.toContain('`');
    expect(spoken).toContain('Order Preview');
    expect(spoken).toContain('Gulab Jamun x1 (₹148)');
    expect(spoken).toContain('Total: ₹148');
    expect(spoken).toContain('Shall I place this order?');
  });

  it('chooses en-IN for English and Hinglish, hi-IN when Devanagari is present', () => {
    expect(pickVoiceLang('Order placed for ₹148')).toBe('en-IN');
    expect(pickVoiceLang('Haan kar do, order place ho gaya')).toBe('en-IN');
    expect(pickVoiceLang('आपका ऑर्डर तैयार है')).toBe('hi-IN');
  });

  it('handles non-browser SSR environments safely', () => {
    expect(getSpeechRecognitionCtor()).toBeNull();
    expect(canUseSpeechSynthesis()).toBe(false);
  });

  it('combines continuous final and interim results cleanly onto base input', () => {
    const results = makeResults([
      { text: 'find veg dosa', isFinal: true },
      { text: 'under 300', isFinal: false },
    ]);
    expect(extractSpeechTranscript(results, 'please')).toBe('please find veg dosa under 300');
  });

  it('deduplicates repeated consecutive chunks and Android prefix overlaps', () => {
    // Identical consecutive finalized chunks emitted by mobile Chrome
    expect(
      extractSpeechTranscript(
        makeResults([
          { text: 'paneer biryani', isFinal: true },
          { text: 'Paneer Biryani', isFinal: true },
        ]),
        '',
      ),
    ).toBe('paneer biryani');

    // Prefix overlap where the second result extends the first
    expect(
      extractSpeechTranscript(
        makeResults([
          { text: 'bina', isFinal: true },
          { text: 'bina moongfali', isFinal: true },
          { text: 'bina moongfali dessert', isFinal: true },
        ]),
        '',
      ),
    ).toBe('bina moongfali dessert');

    // Empty / whitespace-only results preserve base input unchanged
    expect(
      extractSpeechTranscript(makeResults([{ text: '   ', isFinal: true }]), 'existing text'),
    ).toBe('existing text');
  });

  it('drops interim text that duplicates already finalized text', () => {
    expect(
      extractSpeechTranscript(
        makeResults([
          { text: 'veg biryani', isFinal: true },
          { text: 'veg biryani', isFinal: false },
        ]),
        '',
      ),
    ).toBe('veg biryani');
  });
});
