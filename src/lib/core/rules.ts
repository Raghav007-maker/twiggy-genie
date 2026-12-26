import crypto from 'node:crypto';
import type { Diet } from './categories';
import { CANCEL_CUTOFF_SECONDS, DELIVERY_SPEED_KMH, ORDER_STAGE_SECONDS } from './config';
import { badRequest } from './errors';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

export const CANONICAL_ALLERGENS = [
  'dairy',
  'egg',
  'gluten',
  'peanut',
  'shellfish',
  'soy',
  'tree_nut',
] as const;

const ALLERGEN_ALIASES: Record<string, readonly string[]> = {
  dairy: ['dairy'],
  milk: ['dairy'],
  lactose: ['dairy'],
  cheese: ['dairy'],
  paneer: ['dairy'],
  egg: ['egg'],
  eggs: ['egg'],
  gluten: ['gluten'],
  wheat: ['gluten'],
  peanut: ['peanut'],
  peanuts: ['peanut'],
  groundnut: ['peanut'],
  groundnuts: ['peanut'],
  shellfish: ['shellfish'],
  prawn: ['shellfish'],
  prawns: ['shellfish'],
  shrimp: ['shellfish'],
  crab: ['shellfish'],
  soy: ['soy'],
  soya: ['soy'],
  soybean: ['soy'],
  soybeans: ['soy'],
  tree_nut: ['tree_nut'],
  treenut: ['tree_nut'],
  treenuts: ['tree_nut'],
  tree_nuts: ['tree_nut'],
  cashew: ['tree_nut'],
  cashews: ['tree_nut'],
  almond: ['tree_nut'],
  almonds: ['tree_nut'],
  walnut: ['tree_nut'],
  walnuts: ['tree_nut'],
  pistachio: ['tree_nut'],
  pistachios: ['tree_nut'],
  nut: ['peanut', 'tree_nut'],
  nuts: ['peanut', 'tree_nut'],
  // Common Hinglish allergen aliases
  doodh: ['dairy'],
  dahi: ['dairy'],
  ghee: ['dairy'],
  makkhan: ['dairy'],
  anda: ['egg'],
  ande: ['egg'],
  gehu: ['gluten'],
  moongfali: ['peanut'],
  mungfali: ['peanut'],
  singdana: ['peanut'],
  jhinga: ['shellfish'],
  kaju: ['tree_nut'],
  badam: ['tree_nut'],
  akhrot: ['tree_nut'],
  pista: ['tree_nut'],
};

/** Normalizes an allergen string into canonical dataset keys (e.g. "nuts" -> ["peanut", "tree_nut"]). Rejects unknown values. */
export function expandAllergen(raw: string): string[] {
  const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!cleaned) return [];
  const mapped = ALLERGEN_ALIASES[cleaned];
  if (!mapped) {
    throw badRequest(
      'INVALID_ALLERGEN',
      `Unknown allergen "${raw.trim()}". Valid allergens are: ${CANONICAL_ALLERGENS.join(', ')}.`,
      { validAllergens: [...CANONICAL_ALLERGENS] },
    );
  }
  return [...mapped];
}

/** Normalizes a single allergen string to its primary canonical key. */
export function normalizeAllergen(raw: string): string {
  return expandAllergen(raw)[0] ?? '';
}

/** Normalizes, expands (e.g. "nuts" -> both peanut & tree_nut), deduplicates, and sorts allergens. */
export function normalizeAllergens(list: readonly string[]): string[] {
  const set = new Set<string>();
  for (const item of list) {
    for (const expanded of expandAllergen(item)) {
      set.add(expanded);
    }
  }
  return [...set].sort();
}

/** Checks whether a dish satisfies the user's dietary rule. */
export function isDietAllowed(
  diet: Diet,
  dish: { vegType: string; jainFriendly: boolean },
): boolean {
  switch (diet) {
    case 'veg':
      return dish.vegType === 'veg';
    case 'jain':
      return dish.vegType === 'veg' && dish.jainFriendly === true;
    case 'eggetarian':
      return dish.vegType === 'veg' || dish.vegType === 'egg';
    case 'nonveg':
      return true;
  }
}

/** Returns canonical allergens present on the dish that are forbidden for the user. */
export function findBlockedAllergens(
  dishAllergens: readonly string[],
  forbiddenAllergens: readonly string[],
): string[] {
  if (dishAllergens.length === 0 || forbiddenAllergens.length === 0) {
    return [];
  }
  const forbidden = new Set(normalizeAllergens(forbiddenAllergens));
  return normalizeAllergens(dishAllergens).filter((a) => forbidden.has(a));
}

/** Straight-line Haversine distance between two coordinates in kilometres. */
export function calculateDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const earthRadiusKm = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusKm * c;
}

/** ETA = prep_minutes + travel time at 20 km/h (rounded to nearest integer minute). */
export function calculateEtaMinutes(
  prepMinutes: number,
  distanceKm: number,
  speedKmh: number = DELIVERY_SPEED_KMH,
): number {
  return Math.round(prepMinutes + (distanceKm / speedKmh) * 60);
}

/** Single total formula for the whole app: total = subtotal (₹0 fee and ₹0 tax). */
export function calculateCartTotals(
  items: readonly { unitPrice: number; quantity: number }[],
): { subtotal: number; deliveryFee: number; tax: number; total: number } {
  const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  return {
    subtotal,
    deliveryFee: 0,
    tax: 0,
    total: subtotal,
  };
}

/** Deterministic SHA-256 hash binding a confirmation_id to the exact cart state. */
export function computeCartHash(input: {
  restaurantId: string | null;
  items: readonly { dishId: string; quantity: number }[];
  addressId: string;
  excludedAllergens: readonly string[];
  maxTotal: number | null;
  total: number;
}): string {
  const canonical = {
    restaurantId: input.restaurantId,
    items: [...input.items]
      .map((i) => ({ dishId: i.dishId, quantity: i.quantity }))
      .sort((a, b) => a.dishId.localeCompare(b.dishId)),
    addressId: input.addressId,
    excludedAllergens: normalizeAllergens(input.excludedAllergens),
    maxTotal: input.maxTotal,
    total: input.total,
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function parseMinutesOfDay(hhmm: string): number | null {
  const match = hhmm.trim().match(/^(\d{2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/** Returns minutes since midnight in IST (UTC+05:30), independent of server timezone. */
export function getIstMinutesOfDay(date: Date): number {
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  const ist = new Date(istMs);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

/**
 * Checks whether an `open_hours` string like `10:00-23:00` or overnight `18:00-02:00`
 * is open at the given instant in IST.
 */
export function isOpenAt(openHours: string, now: Date): boolean {
  const parts = openHours.split('-');
  if (parts.length !== 2) return false;
  const start = parseMinutesOfDay(parts[0]);
  const end = parseMinutesOfDay(parts[1]);
  if (start === null || end === null) return false;

  const current = getIstMinutesOfDay(now);
  if (start === end) return true;
  if (start < end) {
    return current >= start && current < end;
  }
  // Overnight window, e.g. 18:00-02:00
  return current >= start || current < end;
}

/**
 * Evaluates restaurant availability:
 * - `isOpen: false` ALWAYS blocks.
 * - `openNow` always reflects both `isOpen` and IST `openHours`.
 * - `openHours` blocks only when `enforceOpenHours` is true.
 */
export function evaluateRestaurantAvailability(
  restaurant: { isOpen: boolean; openHours: string },
  opts: { now?: Date; enforceOpenHours?: boolean } = {},
): { openNow: boolean; acceptable: boolean; reason?: string } {
  const now = opts.now ?? new Date();
  const enforceOpenHours = opts.enforceOpenHours ?? false;

  if (!restaurant.isOpen) {
    return { openNow: false, acceptable: false, reason: 'Restaurant is currently closed.' };
  }

  const withinHours = isOpenAt(restaurant.openHours, now);
  if (enforceOpenHours && !withinHours) {
    return {
      openNow: false,
      acceptable: false,
      reason: `Restaurant is outside opening hours (${restaurant.openHours} IST).`,
    };
  }

  return { openNow: withinHours, acceptable: true };
}

/** Computes order status from timestamps (no background worker needed). */
export function getOrderStatus(
  order: { placedAt: Date; cancelledAt: Date | null },
  now: Date = new Date(),
): OrderStatus {
  if (order.cancelledAt) {
    return 'CANCELLED';
  }
  const elapsedSec = Math.max(0, (now.getTime() - order.placedAt.getTime()) / 1000);
  if (elapsedSec < ORDER_STAGE_SECONDS.accepted) return 'PLACED';
  if (elapsedSec < CANCEL_CUTOFF_SECONDS) return 'ACCEPTED';
  if (elapsedSec < ORDER_STAGE_SECONDS.outForDelivery) return 'PREPARING';
  if (elapsedSec < ORDER_STAGE_SECONDS.delivered) return 'OUT_FOR_DELIVERY';
  return 'DELIVERED';
}

export function canCancelOrder(status: OrderStatus): boolean {
  return status === 'PLACED' || status === 'ACCEPTED';
}
