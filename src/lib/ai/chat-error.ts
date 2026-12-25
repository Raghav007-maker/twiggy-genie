/**
 * Maps upstream LLM / stream failures to clear, user-safe messages without leaking secrets or stacks.
 */
export function formatChatStreamError(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const msg = raw.toLowerCase();

  if (
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('503') ||
    msg.includes('unavailable')
  ) {
    return 'Gemini is temporarily busy due to high demand. Your cart was not lost — click Retry or confirm if a preview is shown.';
  }

  if (msg.includes('quota') || msg.includes('rate limit') || msg.includes('429')) {
    return 'Gemini rate limit reached. Please wait a moment and click Retry.';
  }

  if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('abort')) {
    return 'Genie timed out waiting for a response. Please click Retry.';
  }

  return 'Genie could not complete that response. Please retry.';
}
