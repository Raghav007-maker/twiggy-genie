export type SpeechRecognitionLang = 'en-IN' | 'hi-IN';

export interface BrowserSpeechRecognitionResult {
  readonly length: number;
  readonly isFinal?: boolean;
  [index: number]: { transcript: string };
}

export interface BrowserSpeechRecognitionResultList {
  readonly length: number;
  [index: number]: BrowserSpeechRecognitionResult;
}

export interface BrowserSpeechRecognitionEvent {
  results: BrowserSpeechRecognitionResultList;
}

export interface BrowserSpeechRecognitionErrorEvent {
  error: string;
}

export interface BrowserSpeechRecognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

type WindowWithSpeech = Window & {
  SpeechRecognition?: SpeechRecognitionCtor;
  webkitSpeechRecognition?: SpeechRecognitionCtor;
};

/** Returns the browser SpeechRecognition constructor when supported, or null on SSR / unsupported browsers. */
export function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as WindowWithSpeech;
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

/** Returns true when Web Speech Synthesis (text-to-speech) is available in the browser. */
export function canUseSpeechSynthesis(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

/**
 * Combines continuous speech recognition results onto `baseInput` while removing
 * consecutive duplicate chunks and prefix overlaps emitted by Chrome/Android.
 */
export function extractSpeechTranscript(
  results: BrowserSpeechRecognitionResultList,
  baseInput: string,
): string {
  const finalChunks: string[] = [];
  const interimChunks: string[] = [];

  for (let i = 0; i < results.length; i += 1) {
    const result = results[i];
    const chunk = result?.[0]?.transcript?.trim().replace(/\s+/g, ' ') ?? '';
    if (!chunk) continue;

    const bucket = result.isFinal === false ? interimChunks : finalChunks;
    const prev = bucket[bucket.length - 1];
    if (!prev) {
      bucket.push(chunk);
      continue;
    }

    const prevLower = prev.toLowerCase();
    const chunkLower = chunk.toLowerCase();
    if (chunkLower === prevLower) continue;
    if (chunkLower.startsWith(`${prevLower} `)) {
      bucket[bucket.length - 1] = chunk;
      continue;
    }
    if (prevLower.startsWith(`${chunkLower} `)) continue;
    bucket.push(chunk);
  }

  const finalText = finalChunks.join(' ').trim();
  let interimText = interimChunks.join(' ').trim();

  if (finalText && interimText) {
    const finalLower = finalText.toLowerCase();
    const interimLower = interimText.toLowerCase();
    if (interimLower === finalLower || finalLower.endsWith(interimLower)) {
      interimText = '';
    } else if (interimLower.startsWith(`${finalLower} `)) {
      interimText = interimText.slice(finalText.length).trim();
    }
  }

  return [baseInput.trim(), finalText, interimText].filter(Boolean).join(' ');
}

/** Picks an Indian English voice for English/Hinglish text, or Hindi when Devanagari script is present. */
export function pickVoiceLang(text: string): 'en-IN' | 'hi-IN' {
  return /[\u0900-\u097F]/.test(text) ? 'hi-IN' : 'en-IN';
}

/** Strips basic Markdown syntax so text-to-speech reads natural sentences instead of punctuation names. */
export function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/\*([^*\n]+?)\*/g, '$1')
    .replace(/`([^`\n]+?)`/g, '$1')
    .replace(/\n{2,}/g, '. ')
    .replace(/\n/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
