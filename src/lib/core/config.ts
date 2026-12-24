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

/** Generous rate limits on `/api/chat` protecting LLM quota without blocking single-IP eval runs. */
export function getChatRateLimits() {
  const parseEnvInt = (raw: string | undefined, fallback: number) => {
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
  };
  return {
    userPerMin: 30,
    userDaily: parseEnvInt(process.env.CHAT_USER_DAILY_LIMIT, 300),
    ipPerMin: parseEnvInt(process.env.CHAT_IP_PER_MIN_LIMIT, 120),
    ipDaily: parseEnvInt(process.env.CHAT_IP_DAILY_LIMIT, 1000),
    minuteWindowMs: 60_000,
    dailyWindowMs: 24 * 60 * 60_000,
  };
}

export function isEnforceOpenHours(): boolean {
  return process.env.ENFORCE_OPEN_HOURS === 'true';
}
