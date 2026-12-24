import { getToolName, isTextUIPart, isToolUIPart, type UIMessage } from 'ai';

const NEGATION_PATTERN = /\b(no|nope|nah|cancel|stop|wait|hold|don't|dont|do not|never|not yet|change|instead|modify)\b/i;
const AFFIRMATIVE_PATTERN =
  /^\s*(yes|yep|yeah|yup|sure|ok|okay|confirm|confirmed|go ahead|proceed|place it|place order|place the order|do it|haan|ha|haa)\b|\b(yes,?\s*(please|confirm|go ahead|place|proceed|i confirm)|confirm\s*(and\s*)?place(\s*order)?|place\s*(the\s*)?order\s*now)\b/i;

/** Returns true only when the user's message clearly expresses affirmative confirmation without negation. */
export function hasExplicitUserConfirmation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (NEGATION_PATTERN.test(trimmed)) return false;
  return AFFIRMATIVE_PATTERN.test(trimmed);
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
 * Returns true if `preview_order` succeeded in an assistant message strictly BEFORE
 * the latest user message, ensuring the user saw the summary and responded before `place_order`.
 */
export function didPreviewBeforeLatestUserTurn(messages: readonly UIMessage[]): boolean {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx <= 0) return false;

  for (let i = lastUserIdx - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    for (const part of msg.parts) {
      if (!isToolUIPart(part)) continue;
      if (getToolName(part) === 'preview_order' && part.state === 'output-available') {
        const out = part.output as { error?: unknown; confirmationId?: unknown } | undefined;
        if (out && !out.error && typeof out.confirmationId === 'string') {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Server-side gate preventing `place_order` from ever executing in the same turn
 * as `preview_order` or without an explicit affirmative user turn.
 */
export function evaluatePlaceOrderGate(params: {
  messages: readonly UIMessage[];
  previewCalledInCurrentRequest: boolean;
}): { allowed: true } | { allowed: false; code: string; message: string } {
  if (params.previewCalledInCurrentRequest) {
    return {
      allowed: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'You just called preview_order in this turn. Present the summary and wait for the user to reply "yes" or click Confirm before calling place_order.',
    };
  }

  if (!didPreviewBeforeLatestUserTurn(params.messages)) {
    return {
      allowed: false,
      code: 'PREVIEW_REQUIRED_BEFORE_USER_YES',
      message:
        'Call preview_order first, show the order summary to the user, and wait for their explicit "yes" before calling place_order.',
    };
  }

  const latestUserText = extractLatestUserText(params.messages);
  if (!hasExplicitUserConfirmation(latestUserText)) {
    return {
      allowed: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'The user has not explicitly confirmed yet. Ask the user to confirm with "yes" or click the Confirm button before calling place_order.',
    };
  }

  return { allowed: true };
}
