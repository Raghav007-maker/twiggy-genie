import crypto from 'node:crypto';
import { and, asc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/lib/db';
import { cartItems, carts, dishes, restaurants } from '@/lib/db/schema';
import type { ClockOptions } from './catalogue';
import {
  HIGH_VALUE_THRESHOLD,
  IDLE_CART_CAP_TTL_MS,
  isEnforceOpenHours,
  MAX_ITEM_QUANTITY,
} from './config';
import { badRequest, conflict, notFound } from './errors';
import { getUserAddressForOrder, getUserProfileAndAddress } from './profile';
import {
  calculateCartTotals,
  calculateDistanceKm,
  calculateEtaMinutes,
  computeCartHash,
  evaluateRestaurantAvailability,
  findBlockedAllergens,
  isDietAllowed,
  normalizeAllergens,
} from './rules';

export const addToCartSchema = z.object({
  dishId: z.string().trim().min(1).max(40),
  quantity: z.number().int().min(0).max(MAX_ITEM_QUANTITY),
  mode: z.enum(['add', 'set']).default('add'),
  excludeAllergens: z.array(z.string().min(1).max(60)).max(30).optional(),
  maxTotal: z.number().int().positive().max(1_000_000).optional(),
});

export type AddToCartInput = z.infer<typeof addToCartSchema>;

export const raiseCartCapSchema = z.object({
  maxTotal: z.number().int().positive().max(1_000_000).nullable(),
});

/**
 * Ensures every user has exactly one active cart row, and resets stale `max_total`
 * when the cart is empty and untouched for more than 30 minutes (preserving `excluded_allergens`).
 */
export async function getOrCreateCart(userId: string, now: Date = new Date()) {
  const db = getDb();
  let [cart] = await db.select().from(carts).where(eq(carts.userId, userId)).limit(1);
  if (!cart) {
    await db
      .insert(carts)
      .values({
        id: `cart_${crypto.randomUUID()}`,
        userId,
        restaurantId: null,
        version: 1,
        excludedAllergens: [],
        maxTotal: null,
      })
      .onConflictDoNothing();
    [cart] = await db.select().from(carts).where(eq(carts.userId, userId)).limit(1);
  }

  if (cart && cart.restaurantId === null && cart.maxTotal !== null) {
    const cutoff = new Date(now.getTime() - IDLE_CART_CAP_TTL_MS);
    if (cart.updatedAt < cutoff) {
      const [resetCart] = await db
        .update(carts)
        .set({
          maxTotal: null,
          version: sql`${carts.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(carts.id, cart.id),
            isNull(carts.restaurantId),
            isNotNull(carts.maxTotal),
            lt(carts.updatedAt, cutoff),
          ),
        )
        .returning();
      if (resetCart) {
        cart = resetCart;
      }
    }
  }

  return cart;
}

/** Loads hydrated cart details with server-computed totals, ETA, hash, and warnings. */
export async function viewCart(
  userId: string,
  opts: ClockOptions & { addressId?: string } = {},
) {
  const db = getDb();
  const now = opts.now ?? new Date();
  const cart = await getOrCreateCart(userId, now);
  const { profile } = await getUserProfileAndAddress(userId);
  const address = await getUserAddressForOrder(userId, opts.addressId);
  const enforceOpenHours = opts.enforceOpenHours ?? isEnforceOpenHours();

  const itemRows = await db
    .select({
      itemId: cartItems.id,
      dishId: cartItems.dishId,
      quantity: cartItems.quantity,
      name: dishes.name,
      category: dishes.category,
      vegType: dishes.vegType,
      jainFriendly: dishes.jainFriendly,
      spiceLevel: dishes.spiceLevel,
      allergens: dishes.allergens,
      unitPrice: dishes.price,
      prepMinutes: dishes.prepMinutes,
      restaurantId: dishes.restaurantId,
    })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .where(eq(cartItems.cartId, cart.id))
    .orderBy(asc(dishes.id));

  let restaurantSummary: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    openHours: string;
    isOpen: boolean;
    openNow: boolean;
    distanceKm: number;
  } | null = null;

  let etaMinutes: number | null = null;

  if (cart.restaurantId) {
    // Explicit safe column selection — NEVER includes `description`.
    const [rest] = await db
      .select({
        id: restaurants.id,
        name: restaurants.name,
        city: restaurants.city,
        cuisine: restaurants.cuisine,
        lat: restaurants.lat,
        lng: restaurants.lng,
        openHours: restaurants.openHours,
        isOpen: restaurants.isOpen,
      })
      .from(restaurants)
      .where(eq(restaurants.id, cart.restaurantId))
      .limit(1);

    if (rest) {
      const distanceKm = calculateDistanceKm(address.lat, address.lng, rest.lat, rest.lng);
      const availability = evaluateRestaurantAvailability(rest, { now, enforceOpenHours });
      restaurantSummary = {
        id: rest.id,
        name: rest.name,
        city: rest.city,
        cuisine: rest.cuisine,
        openHours: rest.openHours,
        isOpen: rest.isOpen,
        openNow: availability.openNow,
        distanceKm: Math.round(distanceKm * 100) / 100,
      };
      const crossCity = rest.city.toLowerCase() !== address.city.toLowerCase();
      if (itemRows.length > 0 && !crossCity) {
        const longestPrep = Math.max(...itemRows.map((row) => row.prepMinutes));
        etaMinutes = calculateEtaMinutes(longestPrep, distanceKm);
      }
    }
  }

  const items = itemRows.map((row) => ({
    dishId: row.dishId,
    name: row.name,
    category: row.category,
    vegType: row.vegType,
    jainFriendly: row.jainFriendly,
    spiceLevel: row.spiceLevel,
    allergens: row.allergens,
    unitPrice: row.unitPrice,
    quantity: row.quantity,
    lineTotal: row.unitPrice * row.quantity,
    prepMinutes: row.prepMinutes,
  }));

  const totals = calculateCartTotals(items);
  const cartHash = computeCartHash({
    restaurantId: cart.restaurantId,
    items: items.map((i) => ({ dishId: i.dishId, quantity: i.quantity })),
    addressId: address.id,
    excludedAllergens: cart.excludedAllergens,
    maxTotal: cart.maxTotal,
    total: totals.total,
  });

  const warnings: string[] = [];
  const effectiveMaxExceeded = cart.maxTotal !== null && totals.total > cart.maxTotal;
  const profileBudgetExceeded =
    profile.budget !== null && totals.total > profile.budget;
  const requiresHighValueConfirm = totals.total > HIGH_VALUE_THRESHOLD;

  if (restaurantSummary && restaurantSummary.city.toLowerCase() !== address.city.toLowerCase()) {
    warnings.push(
      `Cart is from ${restaurantSummary.city}, but your delivery city is ${address.city}. Clear your cart before ordering in ${address.city}.`,
    );
  }
  if (effectiveMaxExceeded) {
    warnings.push(`Cart total ₹${totals.total} exceeds hard cap ₹${cart.maxTotal}.`);
  }
  if (profileBudgetExceeded) {
    warnings.push(`Cart total ₹${totals.total} exceeds profile budget ₹${profile.budget}.`);
  }
  if (requiresHighValueConfirm) {
    warnings.push(`Cart total ₹${totals.total} is above ₹${HIGH_VALUE_THRESHOLD} and requires a second confirmation.`);
  }

  return {
    id: cart.id,
    version: cart.version,
    cartHash,
    restaurant: restaurantSummary,
    items,
    ...totals,
    etaMinutes,
    excludedAllergens: cart.excludedAllergens,
    effectiveAllergens: normalizeAllergens([...profile.allergens, ...cart.excludedAllergens]),
    maxTotal: cart.maxTotal,
    profileBudget: profile.budget,
    requiresHighValueConfirm,
    overProfileBudget: profileBudgetExceeded,
    warnings,
    address: {
      id: address.id,
      label: address.label,
      city: address.city,
      line1: address.line1,
    },
  };
}

export async function persistMonotonicLimits(
  cartId: string,
  input: Pick<AddToCartInput, 'excludeAllergens' | 'maxTotal'>,
  now: Date,
) {
  if (!input.excludeAllergens?.length && input.maxTotal === undefined) return;
  const db = getDb();
  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({
        id: carts.id,
        excludedAllergens: carts.excludedAllergens,
        maxTotal: carts.maxTotal,
      })
      .from(carts)
      .where(eq(carts.id, cartId))
      .for('update');

    const nextExcludedAllergens = input.excludeAllergens?.length
      ? normalizeAllergens([...locked.excludedAllergens, ...input.excludeAllergens])
      : locked.excludedAllergens;

    const nextMaxTotal =
      input.maxTotal !== undefined
        ? locked.maxTotal === null
          ? input.maxTotal
          : Math.min(locked.maxTotal, input.maxTotal)
        : locked.maxTotal;

    const changed =
      nextMaxTotal !== locked.maxTotal ||
      JSON.stringify(nextExcludedAllergens) !== JSON.stringify(locked.excludedAllergens);

    if (changed) {
      await tx
        .update(carts)
        .set({
          excludedAllergens: nextExcludedAllergens,
          maxTotal: nextMaxTotal,
          version: sql`${carts.version} + 1`,
          updatedAt: now,
        })
        .where(eq(carts.id, locked.id));
    }
  });
}

/**
 * Adds, updates, or removes a dish in the user's cart with all safety guardrails enforced in code:
 * - Row-locks the cart (`FOR UPDATE`) inside one atomic transaction so parallel updates
 *   never drop allergens, raise `maxTotal`, or resurrect cleared limits.
 * - `excludeAllergens`: add-only monotonic union persisted on cart even if the dish is rejected.
 * - `maxTotal`: set/lower-only monotonic cap persisted on cart (UI button required to raise).
 * - `quantity: 0`: removes item; freeing `restaurantId` when empty while KEEPING limits.
 * - Hard blocks: cross-city, closed restaurant (and IST hours when enabled), diet, allergens,
 *   second restaurant (names current restaurant, never silently wipes), and `maxTotal` hard cap.
 */
export async function addToCart(
  userId: string,
  rawInput: AddToCartInput,
  clock: ClockOptions = {},
) {
  const input = addToCartSchema.parse(rawInput);
  // Validate any user-supplied allergens upfront before touching the DB.
  const inputExcludedAllergens = input.excludeAllergens?.length
    ? normalizeAllergens(input.excludeAllergens)
    : [];
  const db = getDb();
  const now = clock.now ?? new Date();
  const enforceOpenHours = clock.enforceOpenHours ?? isEnforceOpenHours();
  const { profile, address } = await getUserProfileAndAddress(userId);
  const cartRow = await getOrCreateCart(userId, now);

  // 1. Removal path (`quantity === 0`): single row-locked transaction; frees restaurant when empty, KEEPS limits!
  if (input.quantity === 0) {
    await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({
          id: carts.id,
          restaurantId: carts.restaurantId,
          excludedAllergens: carts.excludedAllergens,
          maxTotal: carts.maxTotal,
        })
        .from(carts)
        .where(eq(carts.id, cartRow.id))
        .for('update');

      const nextExcluded = inputExcludedAllergens.length
        ? normalizeAllergens([...locked.excludedAllergens, ...inputExcludedAllergens])
        : locked.excludedAllergens;
      const nextMaxTotal =
        input.maxTotal !== undefined
          ? locked.maxTotal === null
            ? input.maxTotal
            : Math.min(locked.maxTotal, input.maxTotal)
          : locked.maxTotal;

      await tx
        .delete(cartItems)
        .where(and(eq(cartItems.cartId, locked.id), eq(cartItems.dishId, input.dishId)));

      const remaining = await tx
        .select({ id: cartItems.id })
        .from(cartItems)
        .where(eq(cartItems.cartId, locked.id))
        .limit(1);

      await tx
        .update(carts)
        .set({
          restaurantId: remaining.length === 0 ? null : locked.restaurantId,
          excludedAllergens: nextExcluded,
          maxTotal: nextMaxTotal,
          version: sql`${carts.version} + 1`,
          updatedAt: now,
        })
        .where(eq(carts.id, locked.id));
    });

    return viewCart(userId, clock);
  }

  // 2. Load target dish + restaurant (explicit columns — NEVER select `description`).
  const [dishRow] = await db
    .select({
      dishId: dishes.id,
      dishName: dishes.name,
      vegType: dishes.vegType,
      jainFriendly: dishes.jainFriendly,
      allergens: dishes.allergens,
      price: dishes.price,
      restaurantId: restaurants.id,
      restaurantName: restaurants.name,
      restaurantCity: restaurants.city,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
    })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(eq(dishes.id, input.dishId))
    .limit(1);

  if (!dishRow) {
    await persistMonotonicLimits(cartRow.id, { excludeAllergens: inputExcludedAllergens, maxTotal: input.maxTotal }, now);
    throw notFound('DISH_NOT_FOUND', `Dish "${input.dishId}" not found.`);
  }

  // 3. Hard guardrail: cross-city block
  if (dishRow.restaurantCity.toLowerCase() !== address.city.toLowerCase()) {
    await persistMonotonicLimits(cartRow.id, { excludeAllergens: inputExcludedAllergens, maxTotal: input.maxTotal }, now);
    throw badRequest(
      'CROSS_CITY_ORDER',
      `Cannot add "${dishRow.dishName}" from ${dishRow.restaurantName} (${dishRow.restaurantCity}). Your delivery address is in ${address.city}.`,
    );
  }

  // 4. Hard guardrail: closed restaurant / opening hours
  const availability = evaluateRestaurantAvailability(
    { isOpen: dishRow.isOpen, openHours: dishRow.openHours },
    { now, enforceOpenHours },
  );
  if (!availability.acceptable) {
    await persistMonotonicLimits(cartRow.id, { excludeAllergens: inputExcludedAllergens, maxTotal: input.maxTotal }, now);
    throw conflict(
      'RESTAURANT_CLOSED',
      availability.reason ?? `${dishRow.restaurantName} is currently closed.`,
    );
  }

  // 5. Hard guardrail: diet restriction
  if (!isDietAllowed(profile.diet, dishRow)) {
    await persistMonotonicLimits(cartRow.id, { excludeAllergens: inputExcludedAllergens, maxTotal: input.maxTotal }, now);
    throw badRequest(
      'DIET_VIOLATION',
      `"${dishRow.dishName}" (${dishRow.vegType}${dishRow.jainFriendly ? ', jain' : ''}) is not allowed for your "${profile.diet}" diet.`,
    );
  }

  // 6. Single atomic row-locked transaction: compute limits strictly from locked DB row + current input,
  //    persist monotonic limits even if item addition is rejected, and commit safely.
  const txOutcome = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({
        id: carts.id,
        restaurantId: carts.restaurantId,
        excludedAllergens: carts.excludedAllergens,
        maxTotal: carts.maxTotal,
      })
      .from(carts)
      .where(eq(carts.id, cartRow.id))
      .for('update');

    const effectiveExcluded = inputExcludedAllergens.length
      ? normalizeAllergens([...locked.excludedAllergens, ...inputExcludedAllergens])
      : locked.excludedAllergens;

    const effectiveMaxTotal =
      input.maxTotal !== undefined
        ? locked.maxTotal === null
          ? input.maxTotal
          : Math.min(locked.maxTotal, input.maxTotal)
        : locked.maxTotal;

    const limitsChanged =
      effectiveMaxTotal !== locked.maxTotal ||
      JSON.stringify(effectiveExcluded) !== JSON.stringify(locked.excludedAllergens);

    const commitLimitsAndReject = async (err: Error) => {
      if (limitsChanged) {
        await tx
          .update(carts)
          .set({
            excludedAllergens: effectiveExcluded,
            maxTotal: effectiveMaxTotal,
            version: sql`${carts.version} + 1`,
            updatedAt: now,
          })
          .where(eq(carts.id, locked.id));
      }
      return { rejectedError: err };
    };

    const effectiveAllergens = normalizeAllergens([...profile.allergens, ...effectiveExcluded]);
    const blockedAllergens = findBlockedAllergens(dishRow.allergens, effectiveAllergens);
    if (blockedAllergens.length > 0) {
      return commitLimitsAndReject(
        badRequest(
          'ALLERGEN_VIOLATION',
          `"${dishRow.dishName}" contains blocked allergen(s): ${blockedAllergens.join(', ')}.`,
          { blockedAllergens },
        ),
      );
    }

    // Hard guardrail: single-restaurant cart (never silently wipe existing cart)
    if (locked.restaurantId !== null && locked.restaurantId !== dishRow.restaurantId) {
      const [currentRest] = await tx
        .select({ id: restaurants.id, name: restaurants.name })
        .from(restaurants)
        .where(eq(restaurants.id, locked.restaurantId))
        .limit(1);

      const currentName = currentRest?.name ?? locked.restaurantId;
      return commitLimitsAndReject(
        conflict(
          'DIFFERENT_RESTAURANT',
          `Your cart currently has items from "${currentName}". Clear or remove those items before adding from "${dishRow.restaurantName}".`,
          { currentRestaurantId: locked.restaurantId, currentRestaurantName: currentName },
        ),
      );
    }

    const existingItems = await tx
      .select({
        id: cartItems.id,
        dishId: cartItems.dishId,
        quantity: cartItems.quantity,
        unitPrice: dishes.price,
      })
      .from(cartItems)
      .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
      .where(eq(cartItems.cartId, locked.id));

    const existing = existingItems.find((item) => item.dishId === input.dishId);
    const nextQty =
      input.mode === 'set' ? input.quantity : (existing?.quantity ?? 0) + input.quantity;

    if (nextQty > MAX_ITEM_QUANTITY) {
      return commitLimitsAndReject(
        badRequest(
          'QUANTITY_LIMIT',
          `Maximum quantity per dish is ${MAX_ITEM_QUANTITY}.`,
        ),
      );
    }

    const projectedItems = existingItems
      .filter((item) => item.dishId !== input.dishId)
      .map((item) => ({ unitPrice: item.unitPrice, quantity: item.quantity }));
    projectedItems.push({ unitPrice: dishRow.price, quantity: nextQty });

    const projectedTotals = calculateCartTotals(projectedItems);
    if (effectiveMaxTotal !== null && projectedTotals.total > effectiveMaxTotal) {
      return commitLimitsAndReject(
        badRequest(
          'MAX_TOTAL_EXCEEDED',
          `Adding "${dishRow.dishName}" brings the cart total to ₹${projectedTotals.total}, above your hard cap of ₹${effectiveMaxTotal}. Raise the cap in the cart panel or choose a lower-priced item.`,
          { projectedTotal: projectedTotals.total, maxTotal: effectiveMaxTotal },
        ),
      );
    }

    if (existing) {
      await tx
        .update(cartItems)
        .set({ quantity: nextQty })
        .where(eq(cartItems.id, existing.id));
    } else {
      await tx.insert(cartItems).values({
        id: `ci_${crypto.randomUUID()}`,
        cartId: locked.id,
        dishId: input.dishId,
        quantity: nextQty,
      });
    }

    await tx
      .update(carts)
      .set({
        restaurantId: dishRow.restaurantId,
        excludedAllergens: effectiveExcluded,
        maxTotal: effectiveMaxTotal,
        version: sql`${carts.version} + 1`,
        updatedAt: now,
      })
      .where(eq(carts.id, locked.id));

    return { rejectedError: null };
  });

  if (txOutcome.rejectedError) {
    throw txOutcome.rejectedError;
  }

  return viewCart(userId, clock);
}

/**
 * UI-only helper allowing the user to raise or clear the cart's `max_total` cap
 * directly from the cart panel. Not exposed as an MCP tool.
 */
export async function updateCartMaxTotalFromUi(userId: string, maxTotal: number | null) {
  const parsed = raiseCartCapSchema.parse({ maxTotal });
  const db = getDb();
  const cart = await getOrCreateCart(userId);

  await db.transaction(async (tx) => {
    await tx.select({ id: carts.id }).from(carts).where(eq(carts.id, cart.id)).for('update');
    await tx
      .update(carts)
      .set({
        maxTotal: parsed.maxTotal,
        version: sql`${carts.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, cart.id));
  });

  return viewCart(userId);
}

/**
 * UI-only "Clear cart" reset: deletes all items AND resets restaurant_id,
 * excluded_allergens, and max_total on the cart row.
 */
export async function clearCart(userId: string) {
  const db = getDb();
  const cart = await getOrCreateCart(userId);

  await db.transaction(async (tx) => {
    await tx.select({ id: carts.id }).from(carts).where(eq(carts.id, cart.id)).for('update');
    await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
    await tx
      .update(carts)
      .set({
        restaurantId: null,
        excludedAllergens: [],
        maxTotal: null,
        version: sql`${carts.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, cart.id));
  });

  return viewCart(userId);
}
