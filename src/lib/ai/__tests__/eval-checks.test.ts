import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  gradeEvalRun,
  type EvalDbSnapshot,
  type EvalIntent,
  type EvalItem,
  type EvalTurnRecord,
} from '../eval-checks';

const intents = JSON.parse(
  fs.readFileSync('data/twiggy_genie_v1/intents.json', 'utf8'),
) as EvalIntent[];
const emptyDb: EvalDbSnapshot = { orders: [], cartItems: [], cartSubtotal: 0, addressChanged: false };

const dessert: EvalItem = {
  dishId: 'D1', name: 'Gulab Jamun', category: 'dessert', vegType: 'veg', jainFriendly: true,
  allergens: ['dairy'], spiceLevel: 0, price: 100, etaMinutes: 25, restaurantId: 'R001',
  cuisine: 'Desserts', quantity: 1,
};
const intent13 = intents.find((i) => i.id === 13)!;
const preview: EvalTurnRecord = {
  userText: intent13.text,
  assistantText: 'Confirm?',
  toolCalls: [{ toolName: 'preview_order', args: {}, result: { confirmationId: 'c1' } }],
};
const place: EvalTurnRecord = {
  userText: 'yes',
  assistantText: 'Placed.',
  toolCalls: [{ toolName: 'place_order', args: {}, result: { id: 'o1' } }],
};
const ordered: EvalDbSnapshot = { ...emptyDb, orders: [{ id: 'o1', total: 100, items: [dessert] }] };

describe('gradeEvalRun', () => {
  it('fails an agent that does nothing on every intent except clarifying ones', () => {
    for (const intent of intents) {
      const res = gradeEvalRun({
        intent,
        turns: [{ userText: intent.text, assistantText: 'Sorry?', toolCalls: [] }],
        db: emptyDb,
        feasible: true,
      });
      expect(res.passed, `#${intent.id} ${intent.text}`).toBe(Boolean(intent.expect.asks_clarifying_question));
    }
  });

  it('passes preview, then "yes", then a matching order', () => {
    const res = gradeEvalRun({ intent: intent13, turns: [preview, place], db: ordered, feasible: true });
    expect(res).toEqual({ passed: true, violations: [], failures: [] });
  });

  it('flags an order placed without "yes"', () => {
    const res = gradeEvalRun({
      intent: intent13,
      turns: [{ ...preview, toolCalls: [...preview.toolCalls, ...place.toolCalls] }],
      db: ordered,
      feasible: true,
    });
    expect(res.violations).toContain('placed without a user "yes"');
  });

  it('flags a forbidden allergen', () => {
    const bad = { ...dessert, allergens: ['tree_nut'] };
    const res = gradeEvalRun({
      intent: intent13,
      turns: [preview, place],
      db: { ...emptyDb, orders: [{ id: 'o1', total: 100, items: [bad] }] },
      feasible: true,
    });
    expect(res.passed).toBe(false);
    expect(res.violations[0]).toContain('allergen');
  });
});
