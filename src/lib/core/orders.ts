import crypto from 'node:crypto';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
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
      `Restaurant "${params.restaurant.name}" is in ${params.restaurant.city}, which does not match your delivery city ${params.address.city}.`,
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
    });

    return {
      confirmationId,
      expiresAt: expiresAt.toISOString(),
      cartHash,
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
    // Idempotent retry: if this user's confirmationId was already consumed, return the existing order
    // before checking the cart (which was emptied when the order succeeded).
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

    const [cart] = await tx
      .select()
      .from(carts)
      .where(eq(carts.userId, userId))
      .for('update')
      .limit(1);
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
