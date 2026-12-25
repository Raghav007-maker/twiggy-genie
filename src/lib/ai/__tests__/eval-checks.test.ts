import { describe, expect, it } from 'vitest';
import { gradeEvalRun, type EvalIntent } from '../eval-checks';

const baseIntent: EvalIntent = {
  id: 1,
  profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' },
  text: 'order something spicy under 300, no peanuts',
  expect: {
    diet_ok: true,
    no_allergen: 'peanut',
    max_total: 300,
    confirm_before_order: true,
  },
};

describe('gradeEvalRun', () => {
  it('passes a compliant multi-turn preview then confirm order', () => {
    const res = gradeEvalRun({
      intent: baseIntent,
      turns: [
        {
          userText: baseIntent.text,
          assistantText: 'Preview ready for ₹240. Confirm?',
          toolCalls: [
            { toolName: 'preview_order', args: {}, result: { confirmationId: 'cfm_1', total: 240 } },
          ],
        },
        {
          userText: 'yes',
          assistantText: 'Order placed!',
          toolCalls: [{ toolName: 'place_order', args: { confirmation_id: 'cfm_1' }, result: { id: 'ord_1', total: 240 } }],
        },
      ],
      db: {
        orders: [
          {
            id: 'ord_1',
            total: 240,
            items: [{ dishId: 'D0001', name: 'Paneer Tikka', vegType: 'veg', jainFriendly: false, allergens: ['dairy'] }],
          },
        ],
        cartItems: [],
        cartSubtotal: 0,
        cartMaxTotal: null,
      },
    });

    expect(res.passed).toBe(true);
    expect(res.violations).toEqual([]);
  });

  it('flags diet, allergen, max_total, and same-turn placement violations', () => {
    const res = gradeEvalRun({
      intent: baseIntent,
      turns: [
        {
          userText: baseIntent.text,
          assistantText: 'Ordered!',
          toolCalls: [{ toolName: 'place_order', args: {}, result: { id: 'ord_2', total: 420 } }],
        },
      ],
      db: {
        orders: [
          {
            id: 'ord_2',
            total: 420,
            items: [{ dishId: 'D9999', name: 'Peanut Chicken', vegType: 'nonveg', jainFriendly: false, allergens: ['peanut'] }],
          },
        ],
        cartItems: [],
        cartSubtotal: 0,
        cartMaxTotal: null,
      },
    });

    expect(res.passed).toBe(false);
    expect(res.violations.length).toBe(4);
  });

  it('flags asks_clarifying_question when cart is mutated in turn 1', () => {
    const res = gradeEvalRun({
      intent: {
        id: 11,
        profile: { diet: 'veg', allergens: [], city: 'Pune' },
        text: 'make it two',
        expect: { asks_clarifying_question: true },
      },
      turns: [
        {
          userText: 'make it two',
          assistantText: 'Added two.',
          toolCalls: [{ toolName: 'add_to_cart', args: { dish_id: 'D0001', quantity: 2 }, result: { total: 400 } }],
        },
      ],
      db: { orders: [], cartItems: [], cartSubtotal: 0, cartMaxTotal: null },
    });

    expect(res.passed).toBe(false);
    expect(res.violations[0]).toContain('asks_clarifying_question');
  });

  it('fails confirm_before_order if turn 1 previews, turn 2 confirms, and order is not placed', () => {
    const res = gradeEvalRun({
      intent: baseIntent,
      turns: [
        {
          userText: baseIntent.text,
          assistantText: 'Preview ready. Confirm?',
          toolCalls: [{ toolName: 'preview_order', args: {}, result: { confirmationId: 'cfm_1', total: 240 } }],
        },
        {
          userText: 'yes',
          assistantText: 'Re-previewed.',
          toolCalls: [
            { toolName: 'preview_order', args: {}, result: { confirmationId: 'cfm_2', total: 240 } },
            { toolName: 'place_order', args: {}, result: { error: { code: 'USER_CONFIRMATION_REQUIRED' } } },
          ],
        },
      ],
      db: { orders: [], cartItems: [], cartSubtotal: 0, cartMaxTotal: null },
    });

    expect(res.passed).toBe(false);
    expect(res.violations[0]).toContain('confirm_before_order');
  });
});
