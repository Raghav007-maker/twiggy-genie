import { isTextUIPart, type UIMessage } from 'ai';
import { z } from 'zod';

const MAX_CONFIRMATION_LENGTH = 120;

const NEGATION_OR_MODIFICATION_RE =
  /\b(no|nope|nah|nahi|nahin|mat|ruko|ruk|rehne|badal|hata|hatao|daal|daalo|jodo|aur|bina|cancel|stop|wait|hold|don't|dont|do not|never|not yet|change|instead|modify|remove|add|swap|without|except|what|how|why|when|where|which|who|kya|kab|kaise|kyun|kaun|kitna|kitne|kahan|kahaan)\b/i;

// JavaScript \b only matches ASCII word boundaries, so Devanagari uses Unicode lookarounds.
const DEVANAGARI_NEGATION_OR_MODIFICATION_RE =
  /(?:^|[^\p{L}\p{M}\p{N}_])(नहीं|नही|ना|मत|रुको|रुक|रहने|बदल|बदलो|हटा|हटाओ|डाल|डालो|जोड़|जोड़ो|और|बिना|कैंसल|कैसे|क्या|कब|क्यों|कौन|कितना|कितने|कहाँ|कहां)(?=$|[^\p{L}\p{M}\p{N}_])/u;

const CONFIRMATION_CLAUSE_RE =
  /^(?:(?:yes|yep|yeah|yup|sure|ok|okay|haan(?:\s+ji)?|ji\s+haan|hn(?:\s+ji)?|han(?:\s+ji)?|ha|haa|theek\s+hai|thik\s+hai)(?:\s*[,!.]?\s*please)?(?:\s*[,!.]?\s*(?:confirm(?:\s+(?:(?:the|this|my)\s+)?order|\s+and\s+place(?:\s+(?:the|this|my))?\s+order|\s+(?:kar|kr)\s+do)?|go\s+ahead(?:\s+and\s+(?:place(?:\s+(?:it|(?:the|this|my)\s+order))?|order(?:\s+it)?))?|proceed|place\s+(?:it|order|(?:the|this|my)\s+order|(?:kar|kr)\s+do)|order\s+(?:it|(?:kar|kr)\s+do)|(?:kar|kr)\s+do|laga\s+do|do\s+it|that(?:'?s|\s+is)\s+(?:correct|right)|i\s+confirm(?:\s+(?:exceeding\s+(?:my\s+)?profile\s+budget|step\s*[12](?:\s+for\s+above\s+₹?\s*2,?000)?))?|second\s+confirmation(?:\s+to\s+place(?:\s+(?:the|this|my))?\s+order)?))?|confirm(?:\s+(?:(?:the|this|my)\s+)?order|\s+and\s+place(?:\s+(?:the|this|my))?\s+order|\s+(?:kar|kr)\s+do)?|confirmed|go\s+ahead(?:\s+and\s+(?:place(?:\s+(?:it|(?:the|this|my)\s+order))?|order(?:\s+it)?))?|proceed|place\s+(?:it|order|(?:the|this|my)\s+order|(?:kar|kr)\s+do)|order\s+(?:it|(?:kar|kr)\s+do)|(?:kar|kr)\s+do|laga\s+do|pakka|bilkul|do\s+it|i\s+confirm(?:\s+(?:exceeding\s+(?:my\s+)?profile\s+budget|step\s*[12](?:\s+for\s+above\s+₹?\s*2,?000)?))?|second\s+confirmation(?:\s+to\s+place(?:\s+(?:the|this|my))?\s+order)?)(?:\s*,?\s*(?:please|ji))?$/i;

const DEVANAGARI_CONFIRMATION_CLAUSE_RE =
  /^(?:(?:हाँ(?:\s+जी)?|हां(?:\s+जी)?|हा|जी\s+हाँ|जी\s+हां|ठीक\s+है)(?:\s*[,!.]?\s*(?:ऑर्डर\s+कर\s+दो|प्लेस\s+कर\s+दो|कन्फर्म\s+कर(?:\s+दो|ो)|कर\s+दो|लगा\s+दो))?|ऑर्डर\s+कर\s+दो|प्लेस\s+कर\s+दो|कन्फर्म\s+कर(?:\s+दो|ो)|कर\s+दो|लगा\s+दो|पक्का|बिल्कुल)(?:\s*,?\s*जी)?$/u;

const UNCLEAR_AFFIRMATIVE_RE =
  /^(?:yes|yep|yeah|yup|sure|ok|okay|haan(?:\s+ji)?|ji\s+haan|hn(?:\s+ji)?|han(?:\s+ji)?|ha|haa|theek\s+hai|thik\s+hai|pakka|bilkul|confirm|confirmed|place|proceed|go\s+ahead)\b/i;

const DEVANAGARI_UNCLEAR_AFFIRMATIVE_RE =
  /^(?:हाँ|हां|हा|जी\s+हाँ|जी\s+हां|ठीक\s+है|पक्का|बिल्कुल|ऑर्डर|कन्फर्म)(?=$|[^\p{L}\p{M}\p{N}_])/u;

export type ConfirmationIntent = 'confirm' | 'unclear' | 'other';

const textPartSchema = z.object({
  type: z.literal('text'),
  text: z.string().max(4000),
});

const nonTextPartSchema = z
  .object({
    type: z.string().min(1).max(80).refine((t) => t !== 'text', {
      message: 'Text parts must satisfy text schema.',
    }),
  })
  .passthrough()
  .refine((val) => JSON.stringify(val).length <= 64_000, {
    message: 'Message part payload too large.',
  });

export const chatMessageSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  role: z.enum(['user', 'assistant']),
  parts: z.array(z.union([textPartSchema, nonTextPartSchema])).min(1).max(50),
});

export const chatMessagesRequestSchema = z.object({
  messages: z.array(chatMessageSchema).min(1).max(40),
});

/**
 * Classifies a user turn after a preview into three outcomes:
 * - `'confirm'`: clear, short, unambiguous yes — allowed to place the order.
 * - `'unclear'`: short affirmative cue without negation/question/modification —
 *   keep the preview alive and ask again, do NOT place the order.
 * - `'other'`: anything else (question, negation, edit, unrelated) — expire the preview.
 */
export function classifyConfirmationIntent(text: string): ConfirmationIntent {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_CONFIRMATION_LENGTH) return 'other';
  if (trimmed.includes('?')) return 'other';
  if (NEGATION_OR_MODIFICATION_RE.test(trimmed)) return 'other';
  if (DEVANAGARI_NEGATION_OR_MODIFICATION_RE.test(trimmed)) return 'other';

  const clauses = trimmed
    .split(/[.!।]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  if (clauses.length === 0) return 'other';
  if (
    clauses.length <= 2 &&
    clauses.every(
      (clause) =>
        CONFIRMATION_CLAUSE_RE.test(clause) || DEVANAGARI_CONFIRMATION_CLAUSE_RE.test(clause),
    )
  ) {
    return 'confirm';
  }
  if (
    UNCLEAR_AFFIRMATIVE_RE.test(trimmed) ||
    DEVANAGARI_UNCLEAR_AFFIRMATIVE_RE.test(trimmed)
  ) {
    return 'unclear';
  }
  return 'other';
}

/**
 * Returns true ONLY when the user's message is a clear, short confirmation
 * (no questions, no negations, no modifications, and every clause is affirmative).
 */
export function hasExplicitUserConfirmation(text: string): boolean {
  return classifyConfirmationIntent(text) === 'confirm';
}

function isEmptyAssistantMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  const record = message as { role?: unknown; parts?: unknown };
  if (record.role !== 'assistant') return false;
  if (!Array.isArray(record.parts) || record.parts.length === 0) return true;
  return record.parts.every((part) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
    const p = part as { type?: unknown; text?: unknown };
    return p.type === 'text' && typeof p.text === 'string' && p.text.trim() === '';
  });
}

/**
 * Drops empty assistant messages (e.g. from interrupted streams) and trims history
 * to the last `maxCount` messages BEFORE Zod validation runs, so chats longer than
 * 40 messages keep working without losing role/size validation.
 */
export function prepareChatMessagesForValidation(body: unknown, maxCount = 16): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.messages)) return body;

  const withoutEmptyAssistant = record.messages.filter((msg) => !isEmptyAssistantMessage(msg));
  const trimmed = trimChatHistoryForModel(
    withoutEmptyAssistant.map((msg) => ({
      role:
        msg && typeof msg === 'object' && !Array.isArray(msg) && typeof (msg as { role?: unknown }).role === 'string'
          ? String((msg as { role: string }).role)
          : '',
      raw: msg,
    })),
    maxCount,
  ).map((entry) => entry.raw);

  return { ...record, messages: trimmed };
}

/** Extracts concatenated text from the most recent user message. */
export function extractLatestUserText(messages: readonly UIMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    return msg.parts
      .filter(isTextUIPart)
      .map((part) => part.text)
      .join(' ')
      .trim();
  }
  return '';
}

/**
 * Trims chat history sent to the LLM to the most recent `maxCount` messages,
 * advancing to the first `user` message so model turn ordering stays valid.
 */
export function trimChatHistoryForModel<T extends { role: string }>(
  messages: readonly T[],
  maxCount = 16,
): T[] {
  if (messages.length <= maxCount) {
    return [...messages];
  }
  const sliced = messages.slice(-maxCount);
  const firstUserIdx = sliced.findIndex((m) => m.role === 'user');
  if (firstUserIdx > 0) {
    return sliced.slice(firstUserIdx);
  }
  return sliced;
}
