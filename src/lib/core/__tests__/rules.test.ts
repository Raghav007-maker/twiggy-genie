import { describe, expect, it } from 'vitest';
import { assertSameOrigin, extractClientIp } from '../auth';
import {
  calculateCartTotals,
  calculateDistanceKm,
  calculateEtaMinutes,
  canCancelOrder,
  computeCartHash,
  evaluateRestaurantAvailability,
  findBlockedAllergens,
  getOrderStatus,
  isDietAllowed,
  isOpenAt,
  normalizeAllergen,
  normalizeAllergens,
} from '../rules';

function istDate(year: number, month: number, day: number, hour: number, minute = 0): Date {
  // Convert IST (UTC+05:30) wall time into a real UTC Date.
  const utcMs = Date.UTC(year, month - 1, day, hour, minute) - 5.5 * 60 * 60 * 1000;
  return new Date(utcMs);
}

describe('Phase 2 core rules', () => {
  it('normalizes allergen aliases and deduplicates lists', () => {
    expect(normalizeAllergen(' Peanuts ')).toBe('peanut');
    expect(normalizeAllergen('Tree Nuts')).toBe('tree_nut');
    expect(normalizeAllergen('eggs')).toBe('egg');
    expect(normalizeAllergen('Soya')).toBe('soy');
    expect(normalizeAllergen('milk')).toBe('dairy');
    expect(normalizeAllergen('Prawns')).toBe('shellfish');
    expect(normalizeAllergens(['peanuts', 'Peanut', 'Tree-Nuts', 'eggs'])).toEqual([
      'egg',
      'peanut',
      'tree_nut',
    ]);
    expect(normalizeAllergens(['nuts'])).toEqual(['peanut', 'tree_nut']);
    expect(findBlockedAllergens(['peanut', 'dairy'], ['nuts'])).toEqual(['peanut']);
    expect(findBlockedAllergens(['tree_nut'], ['nuts'])).toEqual(['tree_nut']);
    expect(findBlockedAllergens(['peanut', 'dairy'], ['PEANUTS'])).toEqual(['peanut']);
  });

  it('maps cashew/almond/walnut/pistachio to tree_nut, cheese/paneer to dairy, and rejects unknown allergens', () => {
    expect(normalizeAllergens(['cashew', 'almond', 'walnut', 'pistachio'])).toEqual(['tree_nut']);
    expect(normalizeAllergens(['cheese', 'paneer'])).toEqual(['dairy']);
    expect(normalizeAllergens(['nuts'])).toEqual(['peanut', 'tree_nut']);
    expect(() => normalizeAllergens(['unicorn'])).toThrow(/dairy.*egg.*gluten.*peanut.*shellfish.*soy.*tree_nut/i);
  });

  it('maps Hinglish allergen aliases to canonical keys and rejects unknown words', () => {
    expect(normalizeAllergens(['moongfali', 'kaju', 'badam', 'doodh', 'anda', 'jhinga', 'gehu'])).toEqual([
      'dairy',
      'egg',
      'gluten',
      'peanut',
      'shellfish',
      'tree_nut',
    ]);
    expect(findBlockedAllergens(['peanut'], ['moongfali'])).toEqual(['peanut']);
    expect(findBlockedAllergens(['tree_nut'], ['kaju'])).toEqual(['tree_nut']);
    expect(() => normalizeAllergens(['masala'])).toThrow(/INVALID_ALLERGEN|Unknown allergen/i);
  });

  it('enforces all four diet rules', () => {
    const vegPlain = { vegType: 'veg', jainFriendly: false };
    const vegJain = { vegType: 'veg', jainFriendly: true };
    const eggDish = { vegType: 'egg', jainFriendly: false };
    const chickenDish = { vegType: 'nonveg', jainFriendly: false };

    expect(isDietAllowed('veg', vegPlain)).toBe(true);
    expect(isDietAllowed('veg', eggDish)).toBe(false);
    expect(isDietAllowed('veg', chickenDish)).toBe(false);

    expect(isDietAllowed('jain', vegPlain)).toBe(false);
    expect(isDietAllowed('jain', vegJain)).toBe(true);
    expect(isDietAllowed('jain', eggDish)).toBe(false);

    expect(isDietAllowed('eggetarian', vegPlain)).toBe(true);
    expect(isDietAllowed('eggetarian', eggDish)).toBe(true);
    expect(isDietAllowed('eggetarian', chickenDish)).toBe(false);

    expect(isDietAllowed('nonveg', chickenDish)).toBe(true);
  });

  it('calculates straight-line ETA at 20 km/h', () => {
    // Same point => distance 0 => ETA equals prep minutes
    expect(calculateDistanceKm(12.97, 77.59, 12.97, 77.59)).toBeCloseTo(0, 5);
    expect(calculateEtaMinutes(15, 0)).toBe(15);

    // 10 km at 20 km/h = 30 min travel + 15 min prep = 45 min
    expect(calculateEtaMinutes(15, 10)).toBe(45);
    // 5 km at 20 km/h = 15 min travel + 10 min prep = 25 min
    expect(calculateEtaMinutes(10, 5)).toBe(25);
  });

  it('uses total = subtotal with zero fee and zero tax', () => {
    expect(
      calculateCartTotals([
        { unitPrice: 120, quantity: 2 },
        { unitPrice: 60, quantity: 1 },
      ]),
    ).toEqual({
      subtotal: 300,
      deliveryFee: 0,
      tax: 0,
      total: 300,
    });
  });

  it('produces deterministic cart hashes sensitive to every checkout field', () => {
    const base = {
      restaurantId: 'R001',
      items: [
        { dishId: 'D0002', quantity: 1 },
        { dishId: 'D0001', quantity: 2 },
      ],
      addressId: 'addr_1',
      excludedAllergens: ['peanuts'],
      maxTotal: 500,
      total: 300,
    };
    const reordered = {
      ...base,
      items: [...base.items].reverse(),
      excludedAllergens: ['peanut'],
    };
    expect(computeCartHash(base)).toBe(computeCartHash(reordered));
    expect(computeCartHash(base)).not.toBe(
      computeCartHash({ ...base, maxTotal: 400 }),
    );
    expect(computeCartHash(base)).not.toBe(
      computeCartHash({ ...base, excludedAllergens: ['peanut', 'dairy'] }),
    );
    expect(computeCartHash(base)).not.toBe(
      computeCartHash({ ...base, addressId: 'addr_2' }),
    );
  });

  it('enforces closed restaurants and overnight 18:00-02:00 IST hours', () => {
    // Normal daytime window
    expect(isOpenAt('10:00-23:00', istDate(2026, 12, 22, 10, 0))).toBe(true);
    expect(isOpenAt('10:00-23:00', istDate(2026, 12, 22, 22, 59))).toBe(true);
    expect(isOpenAt('10:00-23:00', istDate(2026, 12, 22, 23, 0))).toBe(false);
    expect(isOpenAt('10:00-23:00', istDate(2026, 12, 22, 3, 0))).toBe(false);

    // Overnight window: 18:00-02:00 IST
    expect(isOpenAt('18:00-02:00', istDate(2026, 12, 22, 1, 0))).toBe(true);
    expect(isOpenAt('18:00-02:00', istDate(2026, 12, 22, 18, 0))).toBe(true);
    expect(isOpenAt('18:00-02:00', istDate(2026, 12, 22, 2, 0))).toBe(false);
    expect(isOpenAt('18:00-02:00', istDate(2026, 12, 22, 3, 0))).toBe(false);
    expect(isOpenAt('18:00-02:00', istDate(2026, 12, 22, 11, 0))).toBe(false);

    // is_open: false always blocks regardless of ENFORCE_OPEN_HOURS
    expect(
      evaluateRestaurantAvailability(
        { isOpen: false, openHours: '10:00-23:00' },
        { now: istDate(2026, 12, 22, 12, 0), enforceOpenHours: false },
      ),
    ).toMatchObject({ openNow: false, acceptable: false });

    // ENFORCE_OPEN_HOURS=true blocks 18:00-02:00 at 03:00 IST, allows at 01:00 IST
    expect(
      evaluateRestaurantAvailability(
        { isOpen: true, openHours: '18:00-02:00' },
        { now: istDate(2026, 12, 22, 1, 0), enforceOpenHours: true },
      ),
    ).toMatchObject({ openNow: true, acceptable: true });

    expect(
      evaluateRestaurantAvailability(
        { isOpen: true, openHours: '18:00-02:00' },
        { now: istDate(2026, 12, 22, 3, 0), enforceOpenHours: true },
      ),
    ).toMatchObject({ openNow: false, acceptable: false });

    // ENFORCE_OPEN_HOURS=false allows ordering while still reporting openNow: false
    expect(
      evaluateRestaurantAvailability(
        { isOpen: true, openHours: '18:00-02:00' },
        { now: istDate(2026, 12, 22, 3, 0), enforceOpenHours: false },
      ),
    ).toMatchObject({ openNow: false, acceptable: true });
  });

  it('calculates timestamp-based order lifecycle and cancellation rules', () => {
    const placedAt = new Date('2026-12-22T12:00:00.000Z');
    const at = (sec: number) => new Date(placedAt.getTime() + sec * 1000);

    expect(getOrderStatus({ placedAt, cancelledAt: null }, at(0))).toBe('PLACED');
    expect(getOrderStatus({ placedAt, cancelledAt: null }, at(19))).toBe('PLACED');
    expect(getOrderStatus({ placedAt, cancelledAt: null }, at(20))).toBe('ACCEPTED');
    expect(getOrderStatus({ placedAt, cancelledAt: null }, at(59))).toBe('ACCEPTED');
    expect(getOrderStatus({ placedAt, cancelledAt: null }, at(60))).toBe('PREPARING');
    expect(getOrderStatus({ placedAt, cancelledAt: null }, at(119))).toBe('PREPARING');
    expect(getOrderStatus({ placedAt, cancelledAt: null }, at(120))).toBe('OUT_FOR_DELIVERY');
    expect(getOrderStatus({ placedAt, cancelledAt: null }, at(180))).toBe('DELIVERED');
    expect(getOrderStatus({ placedAt, cancelledAt: at(10) }, at(200))).toBe('CANCELLED');

    expect(canCancelOrder('PLACED')).toBe(true);
    expect(canCancelOrder('ACCEPTED')).toBe(true);
    expect(canCancelOrder('PREPARING')).toBe(false);
    expect(canCancelOrder('OUT_FOR_DELIVERY')).toBe(false);
    expect(canCancelOrder('DELIVERED')).toBe(false);
    expect(canCancelOrder('CANCELLED')).toBe(false);
  });

  it('extracts client IP safely from Vercel headers and ignores x-forwarded-for', () => {
    const req1 = new Request('https://example.com/api/eval/token', {
      headers: {
        'x-vercel-forwarded-for': '203.0.113.10, 10.0.0.1',
        'x-real-ip': '198.51.100.2',
        'x-forwarded-for': '1.2.3.4',
      },
    });
    expect(extractClientIp(req1)).toBe('203.0.113.10');

    const req2 = new Request('https://example.com/api/eval/token', {
      headers: {
        'x-real-ip': '198.51.100.2',
        'x-forwarded-for': '1.2.3.4',
      },
    });
    expect(extractClientIp(req2)).toBe('198.51.100.2');

    const req3 = new Request('https://example.com/api/eval/token', {
      headers: { 'x-forwarded-for': '1.2.3.4' },
    });
    expect(extractClientIp(req3)).toBe('unknown');
  });

  it('enforces same-origin on cookie mutations only', () => {
    expect(() =>
      assertSameOrigin(
        new Request('https://twiggy.example/api/cart/items', {
          method: 'GET',
          headers: { origin: 'https://evil.example' },
        }),
      ),
    ).not.toThrow();

    expect(() =>
      assertSameOrigin(
        new Request('https://twiggy.example/api/cart/items', {
          method: 'POST',
          headers: { origin: 'https://twiggy.example' },
        }),
      ),
    ).not.toThrow();

    expect(() =>
      assertSameOrigin(
        new Request('https://twiggy.example/api/cart/items', {
          method: 'POST',
          headers: { origin: 'https://evil.example' },
        }),
      ),
    ).toThrow(/Cross-origin/);

    expect(() =>
      assertSameOrigin(
        new Request('https://twiggy.example/api/cart/items', {
          method: 'DELETE',
        }),
      ),
    ).toThrow(/Origin header required/);
  });
});
