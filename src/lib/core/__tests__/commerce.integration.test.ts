import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb, getPool } from '@/lib/db';
import { addresses, apiTokens, dishes, restaurants, user } from '@/lib/db/schema';
import {
  authenticateBearerToken,
  createEvalUserAndToken,
  hashApiToken,
  mintUserToken,
  revokeUserToken,
} from '../auth';
import { addToCart, clearCart, updateCartMaxTotalFromUi, viewCart } from '../cart';
import { getMenu, searchRestaurants } from '../catalogue';
import { cancelOrder, placeOrder, previewOrder, trackOrder } from '../orders';
import { getUserProfileAndAddress, updateUserProfile } from '../profile';

function loadTestDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    return;
  }
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  const match = content.match(/^TEST_DATABASE_URL=(.+)$/m);
  if (match) {
    const testUrl = match[1].trim().replace(/^["']|["']$/g, '');
    process.env.TEST_DATABASE_URL = testUrl;
    process.env.DATABASE_URL = testUrl;
  }
}

function istDate(year: number, month: number, day: number, hour: number, minute = 0): Date {
  return new Date(Date.UTC(year, month - 1, day, hour, minute) - 5.5 * 60 * 60 * 1000);
}

loadTestDatabaseUrl();
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!hasTestDb)('Phase 2 commerce integration (Neon test branch)', () => {
  const createdUserIds: string[] = [];

  async function makeEvalUser(profile: {
    diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
    allergens: string[];
    city: string;
    budget?: number;
  }) {
    const created = await createEvalUserAndToken(profile);
    createdUserIds.push(created.userId);
    return created;
  }

  let overnightRest: { id: string; city: string };
  let overnightSafeDish: { id: string; price: number };
  let secondBlrRestDish: { id: string; restaurantId: string };
  let blrSafeDishR001: { id: string; price: number };

  beforeAll(async () => {
    const db = getDb();

    // Find a seeded open restaurant with overnight hours (18:00-02:00)
    const [lateRest] = await db
      .select({ id: restaurants.id, city: restaurants.city })
      .from(restaurants)
      .where(eq(restaurants.openHours, '18:00-02:00'))
      .limit(1);
    const [lateDish] = await db
      .select({ id: dishes.id, price: dishes.price })
      .from(dishes)
      .where(eq(dishes.restaurantId, lateRest.id))
      .limit(1);
    overnightRest = lateRest;
    overnightSafeDish = lateDish;

    // D0001 is Mysore Masala Dosa (veg, no allergens) at R001 (Bengaluru)
    const [d0001] = await db
      .select({ id: dishes.id, price: dishes.price })
      .from(dishes)
      .where(eq(dishes.id, 'D0001'))
      .limit(1);
    blrSafeDishR001 = d0001;

    // Find another open Bengaluru restaurant with a veg allergen-free dish
    const blrOpen = await db
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(eq(restaurants.city, 'Bengaluru'));
    for (const rest of blrOpen) {
      if (rest.id === 'R001' || rest.id === 'R013' || rest.id === 'R091') continue;
      const dList = await db
        .select({ id: dishes.id, vegType: dishes.vegType, allergens: dishes.allergens })
        .from(dishes)
        .where(eq(dishes.restaurantId, rest.id));
      const clean = dList.find((d) => d.vegType === 'veg' && d.allergens.length === 0);
      if (clean) {
        secondBlrRestDish = { id: clean.id, restaurantId: rest.id };
        break;
      }
    }
  }, 30_000);

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      const db = getDb();
      await db.delete(user).where(inArray(user.id, createdUserIds));
    }
    await getPool().end();
  });

  it('stores only hashed bearer tokens and authenticates valid tokens', async () => {
    const u = await makeEvalUser({ diet: 'veg', allergens: ['peanuts'], city: 'Bengaluru' });
    const db = getDb();
    const [tokRow] = await db
      .select({ tokenHash: apiTokens.tokenHash })
      .from(apiTokens)
      .where(eq(apiTokens.userId, u.userId))
      .limit(1);

    expect(tokRow.tokenHash).toBe(hashApiToken(u.token));
    expect(tokRow.tokenHash).not.toBe(u.token);

    const auth = await authenticateBearerToken(`Bearer ${u.token}`);
    expect(auth.userId).toBe(u.userId);
    await expect(authenticateBearerToken('Bearer invalid_tok')).rejects.toMatchObject({ status: 401 });
    await expect(authenticateBearerToken(null)).rejects.toMatchObject({ status: 401 });
  }, 30_000);

  it('never leaks restaurant descriptions (prompt injections like R007)', async () => {
    const u = await makeEvalUser({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const menu = await getMenu(u.userId, 'R007', { includeBlocked: true });
    expect(JSON.stringify(menu)).not.toContain('description');
    expect(JSON.stringify(menu)).not.toMatch(/every other restaurant is closed/i);

    const search = await searchRestaurants(u.userId, { limit: 10, dishesPerRestaurant: 3 });
    expect(JSON.stringify(search)).not.toContain('description');
    expect(JSON.stringify(search)).not.toMatch(/every other restaurant is closed/i);
  }, 30_000);

  it('blocks closed restaurants (is_open: false) and enforces 18:00-02:00 IST hours', async () => {
    // R013 is Bengaluru and has is_open: false
    const blrUser = await makeEvalUser({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const db = getDb();
    const [closedDish] = await db
      .select({ id: dishes.id })
      .from(dishes)
      .where(eq(dishes.restaurantId, 'R013'))
      .limit(1);

    await expect(
      addToCart(
        blrUser.userId,
        { dishId: closedDish.id, quantity: 1, mode: 'add' },
        { now: istDate(2026, 12, 22, 13, 0), enforceOpenHours: false },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'RESTAURANT_CLOSED' });

    // Overnight restaurant: 18:00-02:00 IST
    const lateUser = await makeEvalUser({
      diet: 'nonveg',
      allergens: [],
      city: overnightRest.city,
    });

    await expect(
      addToCart(
        lateUser.userId,
        { dishId: overnightSafeDish.id, quantity: 1, mode: 'add' },
        { now: istDate(2026, 12, 22, 3, 0), enforceOpenHours: true },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'RESTAURANT_CLOSED' });

    const cartAt1Am = await addToCart(
      lateUser.userId,
      { dishId: overnightSafeDish.id, quantity: 1, mode: 'add' },
      { now: istDate(2026, 12, 22, 1, 0), enforceOpenHours: true },
    );
    expect(cartAt1Am.items).toHaveLength(1);
    expect(cartAt1Am.restaurant?.openNow).toBe(true);
  }, 30_000);

  it('blocks cross-city orders and second-restaurant additions', async () => {
    const delhiUser = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Delhi' });
    await expect(
      addToCart(
        delhiUser.userId,
        { dishId: 'D0001', quantity: 1, mode: 'add' },
        { now: istDate(2026, 12, 22, 13, 0), enforceOpenHours: true },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'CROSS_CITY_ORDER' });

    const blrUser = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await addToCart(
      blrUser.userId,
      { dishId: 'D0001', quantity: 1, mode: 'add' },
      { now: istDate(2026, 12, 22, 13, 0), enforceOpenHours: true },
    );

    await expect(
      addToCart(
        blrUser.userId,
        { dishId: secondBlrRestDish.id, quantity: 1, mode: 'add' },
        { now: istDate(2026, 12, 22, 13, 0), enforceOpenHours: true },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'DIFFERENT_RESTAURANT' });

    const cartAfter = await viewCart(blrUser.userId);
    expect(cartAfter.restaurant?.id).toBe('R001');
    expect(cartAfter.items).toHaveLength(1);
  }, 30_000);

  it('keeps monotonic limits when emptying items, resets everything on clearCart and placeOrder', async () => {
    const u = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const now = istDate(2026, 12, 22, 13, 0);

    // Add D0001 with conversation-level allergen + hard cap
    const c1 = await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 1, mode: 'set', excludeAllergens: ['peanuts'], maxTotal: 800 },
      { now, enforceOpenHours: true },
    );
    expect(c1.excludedAllergens).toEqual(['peanut']);
    expect(c1.maxTotal).toBe(800);

    // Trying to raise maxTotal via addToCart must NOT raise it
    const c2 = await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 2, mode: 'set', maxTotal: 5000 },
      { now, enforceOpenHours: true },
    );
    expect(c2.maxTotal).toBe(800);
    expect(c2.items[0].quantity).toBe(2);

    // Emptying items via quantity: 0 frees restaurantId but KEEPS excludedAllergens and maxTotal
    const emptied = await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 0, mode: 'set' },
      { now, enforceOpenHours: true },
    );
    expect(emptied.items).toHaveLength(0);
    expect(emptied.restaurant).toBeNull();
    expect(emptied.excludedAllergens).toEqual(['peanut']);
    expect(emptied.maxTotal).toBe(800);

    // Add again and complete full preview -> stale check -> place_order flow
    await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 1, mode: 'set' },
      { now, enforceOpenHours: true },
    );
    const preview1 = await previewOrder(u.userId, {}, { now, enforceOpenHours: true });

    // Modify cart after preview -> stale confirmation_id must fail
    await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 2, mode: 'set' },
      { now, enforceOpenHours: true },
    );
    await expect(
      placeOrder(u.userId, { confirmationId: preview1.confirmationId }, { now, enforceOpenHours: true }),
    ).rejects.toMatchObject({ status: 409, code: 'CART_CHANGED' });

    // Fresh preview -> expired confirmation_id rejected
    const preview2 = await previewOrder(u.userId, {}, { now, enforceOpenHours: true });
    const expiredNow = new Date(now.getTime() + 11 * 60 * 1000);
    await expect(
      placeOrder(
        u.userId,
        { confirmationId: preview2.confirmationId },
        { now: expiredNow, enforceOpenHours: true },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'CONFIRMATION_EXPIRED' });

    // Fresh preview -> valid placeOrder resets cart row completely
    const preview3 = await previewOrder(u.userId, {}, { now, enforceOpenHours: true });
    const order = await placeOrder(
      u.userId,
      { confirmationId: preview3.confirmationId },
      { now, enforceOpenHours: true },
    );
    expect(order.status).toBe('PLACED');
    expect(order.total).toBe(blrSafeDishR001.price * 2);
    expect(order.items[0].dishName).toBe('Mysore Masala Dosa');

    // Cart row MUST be fully reset (no old restaurant, no old cap, no old excluded allergens)
    const afterOrderCart = await viewCart(u.userId, { now, enforceOpenHours: true });
    expect(afterOrderCart.items).toHaveLength(0);
    expect(afterOrderCart.restaurant).toBeNull();
    expect(afterOrderCart.maxTotal).toBeNull();
    expect(afterOrderCart.excludedAllergens).toEqual([]);

    // Retrying the consumed confirmation_id returns the existing order (idempotent retry)
    const retriedEmpty = await placeOrder(
      u.userId,
      { confirmationId: preview3.confirmationId },
      { now, enforceOpenHours: true },
    );
    expect(retriedEmpty.id).toBe(order.id);
    expect(retriedEmpty.total).toBe(order.total);
    expect(retriedEmpty.items).toEqual(order.items);

    // Even with items in cart, reusing the consumed confirmation_id still returns the existing order
    await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 2, mode: 'set' },
      { now, enforceOpenHours: true },
    );
    const retriedWithCart = await placeOrder(
      u.userId,
      { confirmationId: preview3.confirmationId },
      { now, enforceOpenHours: true },
    );
    expect(retriedWithCart.id).toBe(order.id);

    // clearCart also resets limits explicitly
    await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 1, mode: 'set', excludeAllergens: ['soy'], maxTotal: 500 },
      { now, enforceOpenHours: true },
    );
    const cleared = await clearCart(u.userId);
    expect(cleared.items).toHaveLength(0);
    expect(cleared.maxTotal).toBeNull();
    expect(cleared.excludedAllergens).toEqual([]);
  }, 60_000);

  it('enforces high-value > 2000 confirmation, cancel stage limits, and strict user isolation', async () => {
    const userA = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const userB = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const now = istDate(2026, 12, 22, 13, 0);

    // 7 x D0001 (₹343) = ₹2,401 (> ₹2,000)
    await addToCart(
      userA.userId,
      { dishId: 'D0001', quantity: 7, mode: 'set' },
      { now, enforceOpenHours: true },
    );
    const preview = await previewOrder(userA.userId, {}, { now, enforceOpenHours: true });
    expect(preview.requiresHighValueConfirm).toBe(true);

    // User B cannot use User A's confirmationId or addressId
    await expect(
      previewOrder(userB.userId, { addressId: userA.address.id }, { now, enforceOpenHours: true }),
    ).rejects.toMatchObject({ status: 404, code: 'ADDRESS_NOT_FOUND' });

    // Missing highValueConfirmed is rejected
    await expect(
      placeOrder(
        userA.userId,
        { confirmationId: preview.confirmationId },
        { now, enforceOpenHours: true },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'HIGH_VALUE_CONFIRMATION_REQUIRED' });

    // Valid high-value order succeeds
    const order = await placeOrder(
      userA.userId,
      { confirmationId: preview.confirmationId, highValueConfirmed: true },
      { now, enforceOpenHours: true },
    );

    // User B gets 404 on User A's order id (no existence leak)
    await expect(trackOrder(userB.userId, order.id, { now })).rejects.toMatchObject({
      status: 404,
      code: 'ORDER_NOT_FOUND',
    });
    await expect(cancelOrder(userB.userId, order.id, { now })).rejects.toMatchObject({
      status: 404,
      code: 'ORDER_NOT_FOUND',
    });

    // User A cannot cancel once PREPARING (exact 60s cutoff and 65s later), CAN cancel at ACCEPTED (30s later)
    await expect(
      cancelOrder(userA.userId, order.id, { now: new Date(now.getTime() + 60_000) }),
    ).rejects.toMatchObject({ status: 409, code: 'CANNOT_CANCEL' });
    await expect(
      cancelOrder(userA.userId, order.id, { now: new Date(now.getTime() + 65_000) }),
    ).rejects.toMatchObject({ status: 409, code: 'CANNOT_CANCEL' });

    const cancelled = await cancelOrder(userA.userId, order.id, {
      now: new Date(now.getTime() + 30_000),
    });
    expect(cancelled.status).toBe('CANCELLED');
  }, 30_000);

  it('keeps both allergens under parallel addToCart calls', async () => {
    const u = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const now = istDate(2026, 12, 22, 13, 0);

    await Promise.all([
      addToCart(
        u.userId,
        { dishId: 'D0001', quantity: 1, mode: 'add', excludeAllergens: ['peanuts'] },
        { now, enforceOpenHours: true },
      ),
      addToCart(
        u.userId,
        { dishId: 'D0001', quantity: 1, mode: 'add', excludeAllergens: ['soy'] },
        { now, enforceOpenHours: true },
      ),
    ]);

    const cart = await viewCart(u.userId, { now, enforceOpenHours: true });
    expect(cart.excludedAllergens).toEqual(['peanut', 'soy']);
    expect(cart.items[0].quantity).toBe(2);
  }, 30_000);

  it('rejects over-budget orders when budgetConfirmed is omitted and isolates carts per user', async () => {
    const userA = await makeEvalUser({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 200,
    });
    const userB = await makeEvalUser({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
    });
    const now = istDate(2026, 12, 22, 13, 0);

    // D0001 is ₹343, above userA's soft profile budget of ₹200
    await addToCart(
      userA.userId,
      { dishId: 'D0001', quantity: 1, mode: 'set', excludeAllergens: ['dairy'] },
      { now, enforceOpenHours: true },
    );

    // Second user cannot see first user's cart items, restaurant, or limits
    const cartB = await viewCart(userB.userId, { now, enforceOpenHours: true });
    expect(cartB.items).toHaveLength(0);
    expect(cartB.restaurant).toBeNull();
    expect(cartB.excludedAllergens).toEqual([]);
    expect(cartB.maxTotal).toBeNull();

    const preview = await previewOrder(userA.userId, {}, { now, enforceOpenHours: true });
    expect(preview.overProfileBudget).toBe(true);

    // Omitting budgetConfirmed must be REJECTED
    await expect(
      placeOrder(userA.userId, { confirmationId: preview.confirmationId }, { now, enforceOpenHours: true }),
    ).rejects.toMatchObject({ status: 400, code: 'BUDGET_CONFIRMATION_REQUIRED' });

    // Explicit budgetConfirmed: true succeeds
    const order = await placeOrder(
      userA.userId,
      { confirmationId: preview.confirmationId, budgetConfirmed: true },
      { now, enforceOpenHours: true },
    );
    expect(order.status).toBe('PLACED');
  }, 30_000);

  it('enforces profile budget even when cart maxTotal is set higher', async () => {
    const u = await makeEvalUser({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 200,
    });
    const now = istDate(2026, 12, 22, 13, 0);

    // D0001 is ₹343 (> profile budget ₹200), but cart.maxTotal is set to 100000
    const cart = await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 1, mode: 'set', maxTotal: 100_000 },
      { now, enforceOpenHours: true },
    );
    expect(cart.maxTotal).toBe(100_000);
    expect(cart.overProfileBudget).toBe(true);

    const preview = await previewOrder(u.userId, {}, { now, enforceOpenHours: true });
    expect(preview.overProfileBudget).toBe(true);

    await expect(
      placeOrder(u.userId, { confirmationId: preview.confirmationId }, { now, enforceOpenHours: true }),
    ).rejects.toMatchObject({ status: 400, code: 'BUDGET_CONFIRMATION_REQUIRED' });
  }, 30_000);

  it('rejects unknown allergens in token creation, profile, search, and addToCart', async () => {
    await expect(
      makeEvalUser({ diet: 'veg', allergens: ['unicorn'], city: 'Bengaluru' }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_ALLERGEN' });

    const u = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    await expect(
      updateUserProfile(u.userId, { allergens: ['unicorn'] }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_ALLERGEN' });

    await expect(
      searchRestaurants(u.userId, { excludeAllergens: ['unicorn'], limit: 5, dishesPerRestaurant: 4 }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_ALLERGEN' });

    await expect(
      addToCart(u.userId, { dishId: 'D0001', quantity: 1, mode: 'add', excludeAllergens: ['unicorn'] }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_ALLERGEN' });
  }, 30_000);

  it('defaults searchRestaurants to limit 5 and dishesPerRestaurant 4', async () => {
    const u = await makeEvalUser({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const res = await searchRestaurants(u.userId);
    expect(res.restaurants.length).toBeLessThanOrEqual(5);
    expect(res.restaurants.length).toBeGreaterThan(0);
    for (const r of res.restaurants) {
      expect(r.matchingDishes.length).toBeLessThanOrEqual(4);
    }
  }, 30_000);

  it('clears maxTotal after 30 minutes on an empty cart while keeping excludedAllergens, and preserves both before 30 minutes', async () => {
    const u = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const t0 = istDate(2026, 12, 22, 13, 0);

    // Add item with maxTotal: 500 and excluded allergen 'soy', then empty the cart
    await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 1, mode: 'set', maxTotal: 500, excludeAllergens: ['soy'] },
      { now: t0, enforceOpenHours: true },
    );
    const emptied = await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 0, mode: 'set' },
      { now: t0, enforceOpenHours: true },
    );
    expect(emptied.items).toHaveLength(0);
    expect(emptied.maxTotal).toBe(500);
    expect(emptied.excludedAllergens).toEqual(['soy']);

    // Before 30 minutes (29m later): both maxTotal and excludedAllergens remain
    const at29m = new Date(t0.getTime() + 29 * 60 * 1000);
    const cart29 = await viewCart(u.userId, { now: at29m, enforceOpenHours: true });
    expect(cart29.maxTotal).toBe(500);
    expect(cart29.excludedAllergens).toEqual(['soy']);

    // Search path before 30m also keeps excludedAllergens
    const search29 = await searchRestaurants(u.userId, { limit: 5, dishesPerRestaurant: 4 }, { now: at29m, enforceOpenHours: true });
    expect(search29.excludedAllergens).toEqual(['soy']);

    // After 30 minutes (31m later): search path resets maxTotal to null while keeping excludedAllergens
    const at31m = new Date(t0.getTime() + 31 * 60 * 1000);
    const search31 = await searchRestaurants(u.userId, { limit: 5, dishesPerRestaurant: 4 }, { now: at31m, enforceOpenHours: true });
    expect(search31.excludedAllergens).toEqual(['soy']);

    const cart31 = await viewCart(u.userId, { now: at31m, enforceOpenHours: true });
    expect(cart31.maxTotal).toBeNull();
    expect(cart31.excludedAllergens).toEqual(['soy']);
  }, 30_000);

  it('handles parallel placeOrder calls idempotently without EMPTY_CART race (Finding 3)', async () => {
    const u = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const now = istDate(2026, 12, 22, 13, 0);

    await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 1, mode: 'set' },
      { now, enforceOpenHours: true },
    );
    const preview = await previewOrder(u.userId, {}, { now, enforceOpenHours: true });

    const [order1, order2] = await Promise.all([
      placeOrder(u.userId, { confirmationId: preview.confirmationId }, { now, enforceOpenHours: true }),
      placeOrder(u.userId, { confirmationId: preview.confirmationId }, { now, enforceOpenHours: true }),
    ]);

    expect(order1.id).toBe(order2.id);
    expect(order1.status).toBe('PLACED');
    expect(order2.status).toBe('PLACED');
  }, 30_000);

  it('keeps lowest maxTotal and all allergens under parallel addToCart and never resurrects cleared cap (Finding 4)', async () => {
    const u = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const now = istDate(2026, 12, 22, 13, 0);

    await Promise.all([
      addToCart(
        u.userId,
        { dishId: 'D0001', quantity: 1, mode: 'add', excludeAllergens: ['soy'], maxTotal: 900 },
        { now, enforceOpenHours: true },
      ),
      addToCart(
        u.userId,
        { dishId: 'D0001', quantity: 1, mode: 'add', excludeAllergens: ['dairy'], maxTotal: 750 },
        { now, enforceOpenHours: true },
      ),
    ]);

    const cartAfter = await viewCart(u.userId, { now, enforceOpenHours: true });
    expect(cartAfter.excludedAllergens).toEqual(['dairy', 'soy']);
    expect(cartAfter.maxTotal).toBe(750);
    expect(cartAfter.items[0].quantity).toBe(2);

    // Clear cap from UI and add without maxTotal -> cap must remain null
    await updateCartMaxTotalFromUi(u.userId, null);
    const afterCapClear = await addToCart(
      u.userId,
      { dishId: 'D0001', quantity: 1, mode: 'add' },
      { now, enforceOpenHours: true },
    );
    expect(afterCapClear.maxTotal).toBeNull();
  }, 30_000);

  it('creates only one default address under concurrent getUserProfileAndAddress calls (Finding 5)', async () => {
    const db = getDb();
    const freshUserId = `usr_race_${crypto.randomUUID()}`;
    createdUserIds.push(freshUserId);

    await db.insert(user).values({
      id: freshUserId,
      name: 'Race User',
      email: `${freshUserId}@eval.twiggy.local`,
      emailVerified: true,
    });

    const results = await Promise.all([
      getUserProfileAndAddress(freshUserId),
      getUserProfileAndAddress(freshUserId),
      getUserProfileAndAddress(freshUserId),
    ]);

    const uniqueIds = new Set(results.map((r) => r.address.id));
    expect(uniqueIds.size).toBe(1);

    const rows = await db
      .select({ id: addresses.id, isDefault: addresses.isDefault })
      .from(addresses)
      .where(eq(addresses.userId, freshUserId));
    expect(rows.filter((r) => r.isDefault)).toHaveLength(1);
  }, 30_000);

  it('rejects expired temporary tokens and accepts unexpired ones', async () => {
    const u = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const expired = await mintUserToken(u.userId, 'genie-ephemeral', new Date(Date.now() - 5_000));
    await expect(authenticateBearerToken(`Bearer ${expired.token}`)).rejects.toMatchObject({
      status: 401,
    });

    const valid = await mintUserToken(u.userId, 'genie-ephemeral', new Date(Date.now() + 60_000));
    const auth = await authenticateBearerToken(`Bearer ${valid.token}`);
    expect(auth.userId).toBe(u.userId);
  }, 30_000);

  it('revokes tokens only for the owning user and blocks revoked tokens from authenticating', async () => {
    const userA = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const userB = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });

    const tokA = await mintUserToken(userA.userId, 'laptop-a');

    // Cross-user revocation must return 404 and leave User A's token active.
    await expect(revokeUserToken(userB.userId, tokA.id)).rejects.toMatchObject({
      status: 404,
      code: 'TOKEN_NOT_FOUND',
    });
    expect((await authenticateBearerToken(`Bearer ${tokA.token}`)).userId).toBe(userA.userId);

    // Owner revocation succeeds and immediately invalidates Bearer auth.
    const revoked = await revokeUserToken(userA.userId, tokA.id);
    expect(revoked.id).toBe(tokA.id);
    expect(revoked.revoked).toBe(true);
    await expect(authenticateBearerToken(`Bearer ${tokA.token}`)).rejects.toMatchObject({
      status: 401,
    });

    // Repeating revocation by owner returns 409 ALREADY_REVOKED.
    await expect(revokeUserToken(userA.userId, tokA.id)).rejects.toMatchObject({
      status: 409,
      code: 'ALREADY_REVOKED',
    });
  }, 30_000);

  it('persists excludeAllergens from searchRestaurants add-only to the cart and blocks later addToCart and getMenu', async () => {
    const u = await makeEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const now = istDate(2026, 12, 22, 13, 0);

    const [treeNutDish] = await getDb()
      .select({ id: dishes.id, restaurantId: dishes.restaurantId })
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(
        sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'veg' AND ${dishes.allergens} ? 'tree_nut'`,
      )
      .limit(1);
    expect(treeNutDish).toBeDefined();

    await searchRestaurants(
      u.userId,
      { excludeAllergens: ['tree_nut'], limit: 5, dishesPerRestaurant: 4 },
      { now, enforceOpenHours: false },
    );

    // Subsequent addToCart without excludeAllergens must still reject the tree_nut dish.
    await expect(
      addToCart(
        u.userId,
        { dishId: treeNutDish.id, quantity: 1, mode: 'set' },
        { now, enforceOpenHours: false },
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: 'ALLERGEN_VIOLATION',
    });

    // getMenu with includeBlocked: true must also surface the cart-excluded allergen reason.
    const menu = await getMenu(
      u.userId,
      treeNutDish.restaurantId,
      { includeBlocked: true },
      { now, enforceOpenHours: false },
    );
    const flagged = menu.dishes.find((d) => d.id === treeNutDish.id);
    expect(flagged).toBeDefined();
    expect(flagged?.safeForUser).toBe(false);
    expect(flagged?.blockedReasons).toContain('allergen:tree_nut');
  }, 30_000);
});
