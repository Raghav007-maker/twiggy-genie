export const CITIES = [
  'Bengaluru',
  'Mumbai',
  'Delhi',
  'Hyderabad',
  'Chennai',
  'Pune',
] as const;

export type City = (typeof CITIES)[number];

/** Straight-line delivery speed assumption (single configurable knob). */
export const DELIVERY_SPEED_KMH = 20;

/** Confirmation token lifetime: 10 minutes. */
export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

/** Idle empty-cart max_total cap lifetime: 30 minutes. */
export const IDLE_CART_CAP_TTL_MS = 30 * 60 * 1000;

/** Orders strictly above ₹2,000 require a second confirmation. */
export const HIGH_VALUE_THRESHOLD = 2000;

/** Max quantity allowed for a single dish in a cart. */
export const MAX_ITEM_QUANTITY = 99;

/** Timestamp-based order status boundaries in seconds since placedAt. */
export const ORDER_STAGE_SECONDS = {
  accepted: 20,
  preparing: 60,
  outForDelivery: 120,
  delivered: 180,
} as const;

/** Shared cancel cutoff: orders can only be cancelled before PREPARING (60s). */
export const CANCEL_CUTOFF_SECONDS = ORDER_STAGE_SECONDS.preparing;

/** Rate limit for POST /api/eval/token (generous for automated test suites). */
export const EVAL_TOKEN_RATE_LIMIT = {
  maxRequests: 60,
  windowMs: 60_000,
} as const;

export function isEnforceOpenHours(): boolean {
  return process.env.ENFORCE_OPEN_HOURS === 'true';
}
