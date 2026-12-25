import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { getPendingPreview } from '../genie-chat';

function makePreviewMessage(): UIMessage {
  return {
    id: 'a_preview',
    role: 'assistant',
    parts: [
      {
        type: 'tool-preview_order',
        toolCallId: 'call_preview',
        state: 'output-available',
        input: {},
        output: {
          confirmationId: 'cfm_123',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          cartVersion: 1,
          restaurant: { name: 'Spice Hub', city: 'Bengaluru' },
          items: [{ dishId: 'D1', name: 'Dosa', quantity: 1, lineTotal: 150 }],
          total: 150,
          etaMinutes: 25,
          requiresHighValueConfirm: false,
          overProfileBudget: false,
          warnings: [],
        },
      } as unknown as UIMessage['parts'][number],
    ],
  };
}

describe('getPendingPreview (Bug 6)', () => {
  it('shows preview immediately after preview_order assistant message', () => {
    const messages: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'preview my order' }] },
      makePreviewMessage(),
    ];
    const preview = getPendingPreview(messages);
    expect(preview?.confirmationId).toBe('cfm_123');
  });

  it('hides preview once another user message is sent after the preview', () => {
    const messages: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'preview my order' }] },
      makePreviewMessage(),
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'actually what about desserts?' }] },
    ];
    expect(getPendingPreview(messages)).toBeNull();
  });
});
