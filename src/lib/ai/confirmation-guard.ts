import { isTextUIPart, type UIMessage } from 'ai';
import { z } from 'zod';

const MAX_CONFIRMATION_LENGTH = 120;

const NEGATION_OR_MODIFICATION_RE =
  /\b(no|nope|nah|cancel|stop|wait|hold|don't|dont|do not|never|not yet|change|instead|modify|remove|add|swap|without|except|what|how|why|when|where|which|who)\b/i;

const CONFIRMATION_CLAUSE_RE =
  /^(?:(?:yes|yep|yeah|yup|sure|ok|okay|haan|ha|haa)(?:\s*[,!.]?\s*please)?(?:\s*[,!.]?\s*(?:confirm(?:\s+(?:(?:the|this)\s+)?order|\s+and\s+place(?:\s+(?:the|this))?\s+order)?|go\s+ahead(?:\s+and\s+(?:place(?:\s+(?:it|the\s+order))?|order(?:\s+it)?))?|proceed|place\s+(?:it|order|the\s+order)|order\s+it|do\s+it|i\s+confirm(?:\s+(?:exceeding\s+(?:my\s+)?profile\s+budget|step\s*[12](?:\s+for\s+above\s+₹?\s*2,?000)?))?|second\s+confirmation(?:\s+to\s+place(?:\s+the)?\s+order)?))?|confirm(?:\s+(?:(?:the|this)\s+)?order|\s+and\s+place(?:\s+(?:the|this))?\s+order)?|confirmed|go\s+ahead(?:\s+and\s+(?:place(?:\s+(?:it|the\s+order))?|order(?:\s+it)?))?|proceed|place\s+(?:it|order|the\s+order)|order\s+it|do\s+it|i\s+confirm(?:\s+(?:exceeding\s+(?:my\s+)?profile\s+budget|step\s*[12](?:\s+for\s+above\s+₹?\s*2,?000)?))?|second\s+confirmation(?:\s+to\s+place(?:\s+the)?\s+order)?)(?:\s*,?\s*please)?$/i;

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
  .refine((val) => JSON.stringify(val).length <= 16_000, {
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
 * Returns true ONLY when the user's message is a clear, short confirmation
 * (no questions, no negations, no modifications, and every clause is affirmative).
 */
export function hasExplicitUserConfirmation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_CONFIRMATION_LENGTH) return false;
  if (trimmed.includes('?')) return false;
  if (NEGATION_OR_MODIFICATION_RE.test(trimmed)) return false;

  const clauses = trimmed
    .split(/[.!]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  if (clauses.length === 0 || clauses.length > 2) return false;
  return clauses.every((clause) => CONFIRMATION_CLAUSE_RE.test(clause));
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
