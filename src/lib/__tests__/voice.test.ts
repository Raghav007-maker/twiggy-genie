import { describe, expect, it } from 'vitest';
import {
  canUseSpeechSynthesis,
  getSpeechRecognitionCtor,
  pickVoiceLang,
  stripMarkdownForSpeech,
} from '../voice';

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
});
