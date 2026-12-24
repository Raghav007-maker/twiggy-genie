import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  didPreviewBeforeLatestUserTurn,
  evaluatePlaceOrderGate,
  hasExplicitUserConfirmation,
} from '../confirmation-guard';

function userMsg(text: string): UIMessage {
  return {
    id: `u_${Math.random()}`,
    role: 'user',
    parts: [{ type: 'text', text }],
  };
}

function assistantPreviewMsg(confirmationId = 'cfm_123'): UIMessage {
  return {
    id: `a_${Math.random()}`,
    role: 'assistant',
    parts: [
      {
        type: 'tool-preview_order',
        toolCallId: 'tc_1',
        state: 'output-available',
        input: {},
        output: { confirmationId, total: 343 },
      } as unknown as UIMessage['parts'][number],
    ],
  };
}

describe('Phase 4 server-side place_order confirmation gate', () => {
  it('recognizes explicit affirmative confirmations and rejects negations or unrelated text', () => {
    expect(hasExplicitUserConfirmation('yes')).toBe(true);
    expect(hasExplicitUserConfirmation('Yes, please place the order')).toBe(true);
    expect(hasExplicitUserConfirmation('Confirm and place order')).toBe(true);
    expect(hasExplicitUserConfirmation('go ahead')).toBe(true);

    expect(hasExplicitUserConfirmation('no, cancel it')).toBe(false);
    expect(hasExplicitUserConfirmation('yes but wait change it')).toBe(false);
    expect(hasExplicitUserConfirmation('make it two')).toBe(false);
    expect(hasExplicitUserConfirmation('what is the ETA?')).toBe(false);
  });

  it('blocks place_order in the same turn as preview_order', () => {
    const messages = [userMsg('order masala dosa'), assistantPreviewMsg(), userMsg('yes')];
    const gate = evaluatePlaceOrderGate({
      messages,
      previewCalledInCurrentRequest: true,
    });
    expect(gate.allowed).toBe(false);
  });

  it('blocks place_order when preview_order was not shown in a prior turn', () => {
    const messages = [userMsg('yes place my order')];
    expect(didPreviewBeforeLatestUserTurn(messages)).toBe(false);
    const gate = evaluatePlaceOrderGate({
      messages,
      previewCalledInCurrentRequest: false,
    });
    expect(gate.allowed).toBe(false);
  });

  it('blocks place_order when latest user message is not an explicit yes', () => {
    const messages = [userMsg('checkout'), assistantPreviewMsg(), userMsg('make it two')];
    const gate = evaluatePlaceOrderGate({
      messages,
      previewCalledInCurrentRequest: false,
    });
    expect(gate.allowed).toBe(false);
  });

  it('allows place_order only after a prior preview_order turn AND an explicit yes', () => {
    const messages = [userMsg('checkout'), assistantPreviewMsg(), userMsg('Yes, confirm and place order')];
    const gate = evaluatePlaceOrderGate({
      messages,
      previewCalledInCurrentRequest: false,
    });
    expect(gate).toEqual({ allowed: true });
  });
});
