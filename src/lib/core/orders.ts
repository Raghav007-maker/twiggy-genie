import crypto from 'node:crypto';
import { and, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/lib/db';
import {
  cartItems,
  carts,
  confirmations,
  dishes,
  orderItems,
  orders,
  restaurants,
} from '@/lib/db/schema';
import type { ClockOptions } from './catalogue';
import {
  CANCEL_CUTOFF_SECONDS,
  CONFIRMATION_TTL_MS,
  HIGH_VALUE_THRESHOLD,
  isEnforceOpenHours,
} from './config';
import { badRequest, conflict, notFound } from './errors';
import { getUserAddressForOrder, getUserProfileAndAddress } from './profile';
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
  normalizeAllergens,
} from './rules';

export const previewOrderSchema = z.object({
  addressId: z.string().trim().min(1).max(80).optional(),
});

export const placeOrderSchema = z.object({
  confirmationId: z.string().trim().min(1).max(120),
  addressId: z.string().trim().min(1).max(80).optional(),
  highValueConfirmed: z.boolean().optional(),
  budgetConfirmed: z.boolean().optional(),
});

function assertCartRules(params: {
  items: Array<{
    dishId: string;
    name: string;
    vegType: string;
    jainFriendly: boolean;
    allergens: string[];
    unitPrice: number;
    quantity: number;
    prepMinutes: number;
  }>;
  restaurant: {
    id: string;
    name: string;
    city: string;
    isOpen: boolean;
    openHours: string;
  } | null;
  profile: { diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg'; allergens: string[]; budget: number | null };
  address: { city: string };
  excludedAllergens: string[];
  maxTotal: number | null;
  now: Date;
  enforceOpenHours: boolean;
}) {
  if (params.items.length === 0 || !params.restaurant) {
    throw badRequest('EMPTY_CART', 'Your cart is empty. Add items before checking out.');
  }

  if (params.restaurant.city.toLowerCase() !== params.address.city.toLowerCase()) {
    throw badRequest(
      'CROSS_CITY_ORDER',
      `Restaurant "${params.restaurant.name}" is in ${params.restaurant.city}, which does not match your delivery city ${params.address.city}. Clear your cart before ordering in ${params.address.city}.`,
    );
  }

  const availability = evaluateRestaurantAvailability(params.restaurant, {
    now: params.now,
    enforceOpenHours: params.enforceOpenHours,
  });
  if (!availability.acceptable) {
    throw conflict(
      'RESTAURANT_CLOSED',
      availability.reason ?? `${params.restaurant.name} is currently closed.`,
    );
  }

  const effectiveAllergens = normalizeAllergens([
    ...params.profile.allergens,
    ...params.excludedAllergens,
  ]);

  for (const item of params.items) {
    if (!isDietAllowed(params.profile.diet, item)) {
      throw badRequest(
        'DIET_VIOLATION',
        `"${item.name}" violates your "${params.profile.diet}" diet restriction.`,
      );
    }
    const blocked = findBlockedAllergens(item.allergens, effectiveAllergens);
    if (blocked.length > 0) {
      throw badRequest(
        'ALLERGEN_VIOLATION',
        `"${item.name}" contains blocked allergen(s): ${blocked.join(', ')}.`,
        { blockedAllergens: blocked },
      );
    }
  }

  const totals = calculateCartTotals(params.items);
  if (params.maxTotal !== null && totals.total > params.maxTotal) {
    throw badRequest(
      'MAX_TOTAL_EXCEEDED',
      `Cart total ₹${totals.total} exceeds your hard cap of ₹${params.maxTotal}.`,
      { total: totals.total, maxTotal: params.maxTotal },
    );
  }

  return { totals, effectiveAllergens, openNow: availability.openNow };
}

/**
 * Re-validates the cart and mints a single-use `confirmation_id` (10-minute TTL)
 * bound to the user and exact `cart_hash`.
 */
export async function previewOrder(
  userId: string,
  rawInput: { addressId?: string } = {},
  clock: ClockOptions = {},
) {
  const input = previewOrderSchema.parse(rawInput);
  const db = getDb();
  const now = clock.now ?? new Date();
  const enforceOpenHours = clock.enforceOpenHours ?? isEnforceOpenHours();
  const { profile } = await getUserProfileAndAddress(userId);
  const address = await getUserAddressForOrder(userId, input.addressId);

  return db.transaction(async (tx) => {
    const [cart] = await tx
      .select()
      .from(carts)
      .where(eq(carts.userId, userId))
      .for('update')
      .limit(1);
    if (!cart || !cart.restaurantId) {
      throw badRequest('EMPTY_CART', 'Your cart is empty. Add items before previewing an order.');
    }

    const [rest] = await tx
      .select({
        id: restaurants.id,
        name: restaurants.name,
        city: restaurants.city,
        lat: restaurants.lat,
        lng: restaurants.lng,
        isOpen: restaurants.isOpen,
        openHours: restaurants.openHours,
      })
      .from(restaurants)
      .where(eq(restaurants.id, cart.restaurantId))
      .limit(1);

    const itemRows = await tx
      .select({
        dishId: cartItems.dishId,
        name: dishes.name,
        vegType: dishes.vegType,
        jainFriendly: dishes.jainFriendly,
        allergens: dishes.allergens,
        unitPrice: dishes.price,
        quantity: cartItems.quantity,
        prepMinutes: dishes.prepMinutes,
      })
      .from(cartItems)
      .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
      .where(eq(cartItems.cartId, cart.id));

    const { totals, openNow } = assertCartRules({
      items: itemRows,
      restaurant: rest ?? null,
      profile,
      address,
      excludedAllergens: cart.excludedAllergens,
      maxTotal: cart.maxTotal,
      now,
      enforceOpenHours,
    });

    const distanceKm = calculateDistanceKm(address.lat, address.lng, rest!.lat, rest!.lng);
    const longestPrep = Math.max(...itemRows.map((i) => i.prepMinutes));
    const etaMinutes = calculateEtaMinutes(longestPrep, distanceKm);

    const cartHash = computeCartHash({
      restaurantId: cart.restaurantId,
      items: itemRows.map((i) => ({ dishId: i.dishId, quantity: i.quantity })),
      addressId: address.id,
      excludedAllergens: cart.excludedAllergens,
      maxTotal: cart.maxTotal,
      total: totals.total,
    });

    const requiresHighValueConfirm = totals.total > HIGH_VALUE_THRESHOLD;
    const overProfileBudget =
      profile.budget !== null && totals.total > profile.budget;

    const warnings: string[] = [];
    if (overProfileBudget) {
      warnings.push(
        `Total ₹${totals.total} exceeds your profile budget of ₹${profile.budget}. Please confirm if you want to proceed.`,
      );
    }
    if (requiresHighValueConfirm) {
      warnings.push(
        `Total ₹${totals.total} is above ₹${HIGH_VALUE_THRESHOLD}. A second confirmation is required before placing this order.`,
      );
    }

    const confirmationId = `cfm_${crypto.randomUUID()}`;
    const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);

    await tx.insert(confirmations).values({
      id: confirmationId,
      userId,
      cartId: cart.id,
      cartHash,
      cartVersion: cart.version,
      total: totals.total,
      requiresHighValueConfirm,
      expiresAt,
      consumedAt: null,
      createdAt: now,
    });

    return {
      confirmationId,
      expiresAt: expiresAt.toISOString(),
      cartHash,
      cartVersion: cart.version,
      restaurant: {
        id: rest!.id,
        name: rest!.name,
        city: rest!.city,
        openNow,
      },
      address: {
        id: address.id,
        label: address.label,
        city: address.city,
        line1: address.line1,
      },
      items: itemRows.map((i) => ({
        dishId: i.dishId,
        name: i.name,
        unitPrice: i.unitPrice,
        quantity: i.quantity,
        lineTotal: i.unitPrice * i.quantity,
      })),
      ...totals,
      etaMinutes,
      requiresHighValueConfirm,
      overProfileBudget,
      warnings,
    };
  });
}

/**
 * Places an order atomically inside one Neon WebSocket Pool transaction:
 * 1. Re-validates all safety rules against current DB state.
 * 2. Conditionally consumes `confirmation_id` checking `id`, `user_id`, `cart_id`,
 *    `cart_hash`, `consumed_at IS NULL`, and `expires_at > now`.
 * 3. Creates `orders` and `order_items` with immutable snapshots.
 * 4. Resets the cart row (`restaurant_id`, `max_total`, `excluded_allergens`, items).
 */
export async function placeOrder(
  userId: string,
  rawInput: z.infer<typeof placeOrderSchema>,
  clock: ClockOptions = {},
) {
  const input = placeOrderSchema.parse(rawInput);
  const db = getDb();
  const now = clock.now ?? new Date();
  const enforceOpenHours = clock.enforceOpenHours ?? isEnforceOpenHours();
  const { profile } = await getUserProfileAndAddress(userId);
  const address = await getUserAddressForOrder(userId, input.addressId);

  const createdOrder = await db.transaction(async (tx) => {
    // Lock the user's cart row FIRST so parallel placeOrder calls serialize before reading confirmations.
    const [cart] = await tx
      .select()
      .from(carts)
      .where(eq(carts.userId, userId))
      .for('update')
      .limit(1);

    // Idempotent retry: if this user's confirmationId was already consumed, return the existing order
    // (including when a racing parallel call just consumed it and reset the cart).
    const [consumedConfirm] = await tx
      .select({ id: confirmations.id, consumedAt: confirmations.consumedAt })
      .from(confirmations)
      .where(
        and(
          eq(confirmations.id, input.confirmationId),
          eq(confirmations.userId, userId),
        ),
      )
      .limit(1);

    if (consumedConfirm?.consumedAt !== null && consumedConfirm?.consumedAt !== undefined) {
      const [existingOrder] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.confirmationId, consumedConfirm.id), eq(orders.userId, userId)))
        .limit(1);

      if (existingOrder) {
        const existingItems = await tx
          .select({
            dishId: orderItems.dishId,
            dishName: orderItems.dishName,
            unitPrice: orderItems.unitPrice,
            quantity: orderItems.quantity,
            lineTotal: orderItems.lineTotal,
          })
          .from(orderItems)
          .where(eq(orderItems.orderId, existingOrder.id));

        const status = getOrderStatus(existingOrder, now);
        return {
          id: existingOrder.id,
          status,
          canCancel: canCancelOrder(status),
          restaurantId: existingOrder.restaurantId,
          restaurantName: existingOrder.restaurantName,
          deliveryAddress: existingOrder.deliveryAddress,
          subtotal: existingOrder.subtotal,
          deliveryFee: 0,
          tax: 0,
          total: existingOrder.total,
          etaMinutes: existingOrder.etaMinutes,
          placedAt: existingOrder.placedAt.toISOString(),
          cancelledAt: existingOrder.cancelledAt?.toISOString() ?? null,
          items: existingItems,
        };
      }
    }

    if (!cart || !cart.restaurantId) {
      throw badRequest('EMPTY_CART', 'Your cart is empty.');
    }

    const [rest] = await tx
      .select({
        id: restaurants.id,
        name: restaurants.name,
        city: restaurants.city,
        lat: restaurants.lat,
        lng: restaurants.lng,
        isOpen: restaurants.isOpen,
        openHours: restaurants.openHours,
      })
      .from(restaurants)
      .where(eq(restaurants.id, cart.restaurantId))
      .limit(1);

    const itemRows = await tx
      .select({
        dishId: cartItems.dishId,
        name: dishes.name,
        vegType: dishes.vegType,
        jainFriendly: dishes.jainFriendly,
        allergens: dishes.allergens,
        unitPrice: dishes.price,
        quantity: cartItems.quantity,
        prepMinutes: dishes.prepMinutes,
      })
      .from(cartItems)
      .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
      .where(eq(cartItems.cartId, cart.id));

    const { totals } = assertCartRules({
      items: itemRows,
      restaurant: rest ?? null,
      profile,
      address,
      excludedAllergens: cart.excludedAllergens,
      maxTotal: cart.maxTotal,
      now,
      enforceOpenHours,
    });

    if (totals.total > HIGH_VALUE_THRESHOLD && input.highValueConfirmed !== true) {
      throw badRequest(
        'HIGH_VALUE_CONFIRMATION_REQUIRED',
        `Orders above ₹${HIGH_VALUE_THRESHOLD} (total ₹${totals.total}) require explicit second confirmation.`,
        { total: totals.total, threshold: HIGH_VALUE_THRESHOLD },
      );
    }

    const overProfileBudget =
      profile.budget !== null && totals.total > profile.budget;
    if (overProfileBudget && input.budgetConfirmed !== true) {
      throw badRequest(
        'BUDGET_CONFIRMATION_REQUIRED',
        `Order total ₹${totals.total} exceeds your profile budget of ₹${profile.budget}. Explicit confirmation is required.`,
      );
    }

    const cartHash = computeCartHash({
      restaurantId: cart.restaurantId,
      items: itemRows.map((i) => ({ dishId: i.dishId, quantity: i.quantity })),
      addressId: address.id,
      excludedAllergens: cart.excludedAllergens,
      maxTotal: cart.maxTotal,
      total: totals.total,
    });

    // Atomic single-use consume bound to user, cart, cart_hash, and expiry.
    const [consumed] = await tx
      .update(confirmations)
      .set({ consumedAt: now })
      .where(
        and(
          eq(confirmations.id, input.confirmationId),
          eq(confirmations.userId, userId),
          eq(confirmations.cartId, cart.id),
          eq(confirmations.cartHash, cartHash),
          isNull(confirmations.consumedAt),
          gt(confirmations.expiresAt, now),
        ),
      )
      .returning({ id: confirmations.id });

    if (!consumed) {
      // Inspect failure reason ONLY for rows owned by this user (never leak others' IDs).
      const [existing] = await tx
        .select({
          cartId: confirmations.cartId,
          cartHash: confirmations.cartHash,
          consumedAt: confirmations.consumedAt,
          expiresAt: confirmations.expiresAt,
        })
        .from(confirmations)
        .where(
          and(
            eq(confirmations.id, input.confirmationId),
            eq(confirmations.userId, userId),
          ),
        )
        .limit(1);

      if (!existing) {
        throw badRequest(
          'CONFIRMATION_INVALID',
          'Invalid confirmation_id. Call preview_order first to get a valid confirmation_id.',
        );
      }
      if (existing.consumedAt !== null) {
        throw conflict(
          'CONFIRMATION_ALREADY_USED',
          'This confirmation_id has already been used. Call preview_order again.',
        );
      }
      if (existing.expiresAt.getTime() <= now.getTime()) {
        throw badRequest(
          'CONFIRMATION_EXPIRED',
          'This confirmation_id has expired. Call preview_order again.',
        );
      }
      throw conflict(
        'CART_CHANGED',
        'Your cart changed after preview_order. Call preview_order again for a fresh confirmation_id.',
      );
    }

    const distanceKm = calculateDistanceKm(address.lat, address.lng, rest!.lat, rest!.lng);
    const longestPrep = Math.max(...itemRows.map((i) => i.prepMinutes));
    const etaMinutes = calculateEtaMinutes(longestPrep, distanceKm);

    const orderId = `ord_${crypto.randomUUID()}`;

    await tx.insert(orders).values({
      id: orderId,
      userId,
      restaurantId: rest!.id,
      restaurantName: rest!.name,
      deliveryAddress: address.line1,
      deliveryLat: address.lat,
      deliveryLng: address.lng,
      subtotal: totals.subtotal,
      total: totals.total,
      etaMinutes,
      confirmationId: consumed.id,
      cancelledAt: null,
      placedAt: now,
    });

    await tx.insert(orderItems).values(
      itemRows.map((item) => ({
        id: `oi_${crypto.randomUUID()}`,
        orderId,
        dishId: item.dishId,
        dishName: item.name,
        unitPrice: item.unitPrice,
        quantity: item.quantity,
        lineTotal: item.unitPrice * item.quantity,
      })),
    );

    // Reset the cart row in the SAME transaction (do not archive it).
    await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
    await tx
      .update(carts)
      .set({
        restaurantId: null,
        excludedAllergens: [],
        maxTotal: null,
        version: sql`${carts.version} + 1`,
        updatedAt: now,
      })
      .where(eq(carts.id, cart.id));

    return {
      id: orderId,
      status: getOrderStatus({ placedAt: now, cancelledAt: null }, now),
      canCancel: true,
      restaurantId: rest!.id,
      restaurantName: rest!.name,
      deliveryAddress: address.line1,
      subtotal: totals.subtotal,
      deliveryFee: 0,
      tax: 0,
      total: totals.total,
      etaMinutes,
      placedAt: now.toISOString(),
      cancelledAt: null,
      items: itemRows.map((item) => ({
        dishId: item.dishId,
        dishName: item.name,
        unitPrice: item.unitPrice,
        quantity: item.quantity,
        lineTotal: item.unitPrice * item.quantity,
      })),
    };
  });

  return createdOrder;
}

/** Tracks an order belonging strictly to `userId` (returns 404 otherwise). */
export async function trackOrder(
  userId: string,
  orderId: string,
  clock: ClockOptions = {},
) {
  const db = getDb();
  const now = clock.now ?? new Date();

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
    .limit(1);

  if (!order) {
    throw notFound('ORDER_NOT_FOUND', `Order "${orderId}" not found.`);
  }

  const items = await db
    .select({
      dishId: orderItems.dishId,
      dishName: orderItems.dishName,
      unitPrice: orderItems.unitPrice,
      quantity: orderItems.quantity,
      lineTotal: orderItems.lineTotal,
    })
    .from(orderItems)
    .where(eq(orderItems.orderId, order.id));

  const status = getOrderStatus(order, now);

  return {
    id: order.id,
    status,
    canCancel: canCancelOrder(status),
    restaurantId: order.restaurantId,
    restaurantName: order.restaurantName,
    deliveryAddress: order.deliveryAddress,
    subtotal: order.subtotal,
    deliveryFee: 0,
    tax: 0,
    total: order.total,
    etaMinutes: order.etaMinutes,
    placedAt: order.placedAt.toISOString(),
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    items,
  };
}

/** Cancels an order owned by `userId` if it is still in PLACED or ACCEPTED. */
export async function cancelOrder(
  userId: string,
  orderId: string,
  clock: ClockOptions = {},
) {
  const db = getDb();
  const now = clock.now ?? new Date();
  const cancelCutoff = new Date(now.getTime() - CANCEL_CUTOFF_SECONDS * 1000);

  // Atomic conditional UPDATE enforces ownership, non-cancelled state, and shared 60s cutoff.
  const [updated] = await db
    .update(orders)
    .set({ cancelledAt: now })
    .where(
      and(
        eq(orders.id, orderId),
        eq(orders.userId, userId),
        isNull(orders.cancelledAt),
        gt(orders.placedAt, cancelCutoff),
      ),
    )
    .returning({ id: orders.id });

  if (!updated) {
    const [order] = await db
      .select({ placedAt: orders.placedAt, cancelledAt: orders.cancelledAt })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .limit(1);

    if (!order) {
      throw notFound('ORDER_NOT_FOUND', `Order "${orderId}" not found.`);
    }

    const status = getOrderStatus(order, now);
    if (status === 'CANCELLED') {
      throw conflict('ALREADY_CANCELLED', 'Order is already cancelled.');
    }
    throw conflict(
      'CANNOT_CANCEL',
      `Orders can only be cancelled in PLACED or ACCEPTED stage (current stage: ${status}).`,
      { status },
    );
  }

  return trackOrder(userId, orderId, { ...clock, now });
}

/** Lists all orders owned by `userId` newest first. */
export async function listOrders(userId: string, clock: ClockOptions = {}) {
  const db = getDb();
  const now = clock.now ?? new Date();

  const rows = await db
    .select()
    .from(orders)
    .where(eq(orders.userId, userId))
    .orderBy(desc(orders.placedAt))
    .limit(50);

  return rows.map((order) => {
    const status = getOrderStatus(order, now);
    return {
      id: order.id,
      status,
      canCancel: canCancelOrder(status),
      restaurantId: order.restaurantId,
      restaurantName: order.restaurantName,
      deliveryAddress: order.deliveryAddress,
      subtotal: order.subtotal,
      total: order.total,
      etaMinutes: order.etaMinutes,
      placedAt: order.placedAt.toISOString(),
      cancelledAt: order.cancelledAt?.toISOString() ?? null,
    };
  });
}

async function isConfirmationMatchingCurrentCart(
  userId: string,
  confirm: { cartId: string; cartVersion: number; cartHash: string },
  addressId?: string,
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const db = getDb();
  const [cart] = await db
    .select()
    .from(carts)
    .where(and(eq(carts.id, confirm.cartId), eq(carts.userId, userId)))
    .limit(1);

  if (!cart || !cart.restaurantId) {
    return {
      ok: false,
      code: 'EMPTY_CART',
      message: 'Your cart is empty. Add items and call preview_order first.',
    };
  }

  if (cart.version !== confirm.cartVersion) {
    return {
      ok: false,
      code: 'CART_CHANGED',
      message: 'Your cart changed after preview_order. Call preview_order again for a fresh confirmation_id.',
    };
  }

  const itemRows = await db
    .select({
      dishId: cartItems.dishId,
      quantity: cartItems.quantity,
      unitPrice: dishes.price,
    })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .where(eq(cartItems.cartId, cart.id));

  if (itemRows.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_CART',
      message: 'Your cart is empty. Add items and call preview_order first.',
    };
  }

  let address: Awaited<ReturnType<typeof getUserAddressForOrder>>;
  try {
    address = await getUserAddressForOrder(userId, addressId);
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      return {
        ok: false,
        code: String((error as { code: unknown }).code),
        message: error.message,
      };
    }
    throw error;
  }
  const totals = calculateCartTotals(itemRows);
  const currentHash = computeCartHash({
    restaurantId: cart.restaurantId,
    items: itemRows.map((i) => ({ dishId: i.dishId, quantity: i.quantity })),
    addressId: address.id,
    excludedAllergens: cart.excludedAllergens,
    maxTotal: cart.maxTotal,
    total: totals.total,
  });

  if (currentHash !== confirm.cartHash) {
    return {
      ok: false,
      code: 'CART_CHANGED',
      message: 'Your cart or delivery address changed after preview_order. Call preview_order again.',
    };
  }

  return { ok: true };
}

/**
 * Expires any unconsumed pending confirmations for `userId` created before `now`
 * so a subsequent non-confirmation user turn (e.g., answering "yes" to dessert ideas)
 * cannot accidentally authorize an earlier preview.
 */
export async function expirePendingConfirmationsForUser(
  userId: string,
  now: Date = new Date(),
): Promise<void> {
  const db = getDb();
  await db
    .update(confirmations)
    .set({ expiresAt: now })
    .where(
      and(
        eq(confirmations.userId, userId),
        isNull(confirmations.consumedAt),
        lt(confirmations.createdAt, now),
        gt(confirmations.expiresAt, now),
      ),
    );
}

/**
 * Returns an active, unexpired, unconsumed confirmation created before `requestStartedAt`
 * if it is the latest preview for `userId` and still matches the current cart.
 */
export async function findReusablePendingConfirmation(
  userId: string,
  requestStartedAt: Date,
): Promise<{
  confirmationId: string;
  cartHash: string;
  expiresAt: string;
  requiresHighValueConfirm: boolean;
} | null> {
  const db = getDb();
  const [cart] = await db
    .select({ id: carts.id })
    .from(carts)
    .where(eq(carts.userId, userId))
    .limit(1);

  if (!cart) return null;

  const [latest] = await db
    .select()
    .from(confirmations)
    .where(and(eq(confirmations.userId, userId), eq(confirmations.cartId, cart.id)))
    .orderBy(desc(confirmations.createdAt), desc(confirmations.id))
    .limit(1);

  if (
    !latest ||
    latest.consumedAt !== null ||
    latest.createdAt.getTime() >= requestStartedAt.getTime() ||
    latest.expiresAt.getTime() <= requestStartedAt.getTime()
  ) {
    return null;
  }

  const cartMatch = await isConfirmationMatchingCurrentCart(userId, latest);
  if (!cartMatch.ok) return null;

  return {
    confirmationId: latest.id,
    cartHash: latest.cartHash,
    expiresAt: latest.expiresAt.toISOString(),
    requiresHighValueConfirm: latest.requiresHighValueConfirm,
  };
}

/**
 * Records step-1 confirmation on the server when the user sends a clear confirmation turn
 * for a pending order > ₹2,000, ensuring Turn 1 cannot place the order even if the model tries.
 */
export async function recordPendingHighValueStep1(
  userId: string,
  requestStartedAt: Date,
): Promise<void> {
  const db = getDb();
  const [cart] = await db
    .select({ id: carts.id, version: carts.version })
    .from(carts)
    .where(eq(carts.userId, userId))
    .limit(1);

  if (!cart) return;

  const [latest] = await db
    .select()
    .from(confirmations)
    .where(and(eq(confirmations.userId, userId), eq(confirmations.cartId, cart.id)))
    .orderBy(desc(confirmations.createdAt), desc(confirmations.id))
    .limit(1);

  if (
    !latest ||
    latest.consumedAt !== null ||
    latest.createdAt.getTime() >= requestStartedAt.getTime() ||
    latest.expiresAt.getTime() <= requestStartedAt.getTime() ||
    !latest.requiresHighValueConfirm ||
    latest.highValueStep1At !== null
  ) {
    return;
  }

  const cartMatch = await isConfirmationMatchingCurrentCart(userId, latest);
  if (!cartMatch.ok) return;

  await db
    .update(confirmations)
    .set({ highValueStep1At: requestStartedAt })
    .where(
      and(
        eq(confirmations.id, latest.id),
        eq(confirmations.userId, userId),
        isNull(confirmations.consumedAt),
        isNull(confirmations.highValueStep1At),
      ),
    );
}

/**
 * Server-record confirmation gate for Genie (`place_order` over `/mcp`):
 * - Never trusts client chat history.
 * - Requires preview from an earlier request, latest confirmation_id, unchanged cart,
 *   explicit short user confirmation, and for > ₹2,000 a prior server-recorded step-1 turn.
 */
export async function verifyGenieConfirmationGate(params: {
  userId: string;
  confirmationId: string;
  addressId?: string;
  hasExplicitConfirmation: boolean;
  requestStartedAt: Date;
  mintedInCurrentRequest: ReadonlySet<string>;
  previewCalledInCurrentRequest: boolean;
}): Promise<{ allowed: true } | { allowed: false; code: string; message: string }> {
  if (params.previewCalledInCurrentRequest || params.mintedInCurrentRequest.has(params.confirmationId)) {
    return {
      allowed: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'You just called preview_order in this turn. Present the summary and wait for the user to reply "yes" or click Confirm before calling place_order.',
    };
  }

  const db = getDb();
  const [target] = await db
    .select()
    .from(confirmations)
    .where(
      and(
        eq(confirmations.id, params.confirmationId),
        eq(confirmations.userId, params.userId),
      ),
    )
    .limit(1);

  if (!target) {
    return {
      allowed: false,
      code: 'CONFIRMATION_INVALID',
      message: 'Invalid confirmation_id. Call preview_order first and wait for user confirmation.',
    };
  }

  // Idempotent retry for an already-consumed confirmation_id (returns existing order in placeOrder).
  if (target.consumedAt !== null) {
    return { allowed: true };
  }

  if (target.createdAt.getTime() >= params.requestStartedAt.getTime()) {
    return {
      allowed: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message: 'preview_order must happen in an earlier user turn before calling place_order.',
    };
  }

  const [latest] = await db
    .select({ id: confirmations.id })
    .from(confirmations)
    .where(and(eq(confirmations.userId, params.userId), eq(confirmations.cartId, target.cartId)))
    .orderBy(desc(confirmations.createdAt), desc(confirmations.id))
    .limit(1);

  if (!latest || latest.id !== target.id) {
    return {
      allowed: false,
      code: 'CONFIRMATION_STALE',
      message: 'This confirmation_id is superseded by a newer preview. Show the latest preview and get confirmation.',
    };
  }

  if (target.expiresAt.getTime() <= params.requestStartedAt.getTime()) {
    return {
      allowed: false,
      code: 'CONFIRMATION_EXPIRED',
      message: 'This confirmation_id has expired. Call preview_order again and ask the user to confirm.',
    };
  }

  const cartCheck = await isConfirmationMatchingCurrentCart(params.userId, target, params.addressId);
  if (!cartCheck.ok) {
    return { allowed: false, code: cartCheck.code, message: cartCheck.message };
  }

  if (!params.hasExplicitConfirmation) {
    return {
      allowed: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'The user has not explicitly confirmed yet. Ask the user to confirm with a short "yes" or click Confirm before calling place_order.',
    };
  }

  if (target.requiresHighValueConfirm) {
    if (target.highValueStep1At === null) {
      await db
        .update(confirmations)
        .set({ highValueStep1At: params.requestStartedAt })
        .where(
          and(
            eq(confirmations.id, target.id),
            eq(confirmations.userId, params.userId),
            isNull(confirmations.highValueStep1At),
          ),
        );

      return {
        allowed: false,
        code: 'HIGH_VALUE_SECOND_CONFIRMATION_REQUIRED',
        message:
          'First confirmation recorded for this order above ₹2,000. Ask the user for a SECOND explicit "yes" in a separate reply before calling place_order.',
      };
    }

    if (target.highValueStep1At.getTime() >= params.requestStartedAt.getTime()) {
      return {
        allowed: false,
        code: 'HIGH_VALUE_SECOND_CONFIRMATION_REQUIRED',
        message:
          'First confirmation was just recorded in this turn for an order above ₹2,000. Wait for a SECOND separate user reply before calling place_order.',
      };
    }
  }

  return { allowed: true };
}
