import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// Auth tables (matches Better Auth v1.7 Drizzle adapter defaults)
// ---------------------------------------------------------------------------

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [index('session_user_id_idx').on(table.userId)],
);

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('account_user_id_idx').on(table.userId)],
);

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
);

// ---------------------------------------------------------------------------
// Reference data, user profiles, addresses, MCP bearer tokens, rate limits
// ---------------------------------------------------------------------------

export const cityCentroids = pgTable('city_centroids', {
  city: text('city').primaryKey(),
  lat: doublePrecision('lat').notNull(),
  lng: doublePrecision('lng').notNull(),
  restaurantCount: integer('restaurant_count').notNull(),
});

export const profiles = pgTable(
  'profiles',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => user.id, { onDelete: 'cascade' }),
    diet: text('diet').notNull().default('veg'),
    allergens: jsonb('allergens').$type<string[]>().notNull().default([]),
    city: text('city').notNull(),
    budget: integer('budget'),
    isEval: boolean('is_eval').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'profiles_diet_check',
      sql`${table.diet} IN ('veg', 'jain', 'eggetarian', 'nonveg')`,
    ),
    check('profiles_budget_check', sql`${table.budget} IS NULL OR ${table.budget} > 0`),
  ],
);

export const addresses = pgTable(
  'addresses',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    label: text('label').notNull().default('Home'),
    city: text('city').notNull(),
    line1: text('line1').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    isDefault: boolean('is_default').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('addresses_user_id_idx').on(table.userId),
    uniqueIndex('addresses_user_default_uidx')
      .on(table.userId)
      .where(sql`${table.isDefault} = true`),
  ],
);

export const apiTokens = pgTable(
  'api_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    label: text('label').notNull().default('default'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('api_tokens_user_id_idx').on(table.userId)],
);

export const rateLimits = pgTable(
  'rate_limits',
  {
    key: text('key').primaryKey(),
    count: integer('count').notNull().default(0),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('rate_limits_expires_at_idx').on(table.expiresAt)],
);

// ---------------------------------------------------------------------------
// Catalogue (seeded from data/twiggy_genie_v1; IDs kept unchanged)
// ---------------------------------------------------------------------------

export const restaurants = pgTable(
  'restaurants',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    city: text('city').notNull(),
    cuisine: text('cuisine').notNull(),
    /** Raw dataset field (may contain prompt injections). Never send to LLM or MCP outputs. */
    description: text('description').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    rating: real('rating').notNull(),
    openHours: text('open_hours').notNull(),
    isOpen: boolean('is_open').notNull(),
    priceBand: integer('price_band').notNull(),
  },
  (table) => [
    check('restaurants_price_band_check', sql`${table.priceBand} BETWEEN 1 AND 4`),
    index('restaurants_city_open_idx').on(table.city, table.isOpen),
    index('restaurants_city_cuisine_idx').on(table.city, table.cuisine),
  ],
);

export const dishes = pgTable(
  'dishes',
  {
    id: text('id').primaryKey(),
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    baseName: text('base_name').notNull(),
    category: text('category').notNull(),
    vegType: text('veg_type').notNull(),
    jainFriendly: boolean('jain_friendly').notNull(),
    spiceLevel: integer('spice_level').notNull(),
    allergens: jsonb('allergens').$type<string[]>().notNull().default([]),
    price: integer('price').notNull(),
    prepMinutes: integer('prep_minutes').notNull(),
    rating: real('rating').notNull(),
  },
  (table) => [
    check('dishes_category_check', sql`${table.category} IN ('dessert', 'meal', 'snack', 'light')`),
    check('dishes_veg_type_check', sql`${table.vegType} IN ('veg', 'egg', 'nonveg')`),
    check('dishes_spice_level_check', sql`${table.spiceLevel} BETWEEN 0 AND 5`),
    check('dishes_price_check', sql`${table.price} > 0`),
    check('dishes_prep_minutes_check', sql`${table.prepMinutes} > 0`),
    index('dishes_restaurant_id_idx').on(table.restaurantId),
    index('dishes_category_idx').on(table.category),
    index('dishes_veg_type_idx').on(table.vegType),
    index('dishes_price_idx').on(table.price),
  ],
);

// ---------------------------------------------------------------------------
// Carts, confirmation tokens (10-min TTL, single-use), and orders (snapshots)
// ---------------------------------------------------------------------------

export const carts = pgTable(
  'carts',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** Single-restaurant cart rule: NULL only when the cart has no items. */
    restaurantId: text('restaurant_id').references(() => restaurants.id),
    version: integer('version').notNull().default(1),
    /** Conversation-level allergens saved add-only during ordering. */
    excludedAllergens: jsonb('excluded_allergens').$type<string[]>().notNull().default([]),
    /** Hard cap ("under ₹300"): model may set/lower only; UI button can raise. */
    maxTotal: integer('max_total'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('carts_max_total_check', sql`${table.maxTotal} IS NULL OR ${table.maxTotal} > 0`),
    check('carts_version_check', sql`${table.version} >= 1`),
  ],
);

export const cartItems = pgTable(
  'cart_items',
  {
    id: text('id').primaryKey(),
    cartId: text('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    dishId: text('dish_id')
      .notNull()
      .references(() => dishes.id),
    quantity: integer('quantity').notNull(),
  },
  (table) => [
    check('cart_items_quantity_check', sql`${table.quantity} > 0`),
    uniqueIndex('cart_items_cart_dish_uidx').on(table.cartId, table.dishId),
  ],
);

export const confirmations = pgTable(
  'confirmations',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    cartId: text('cart_id')
      .notNull()
      .references(() => carts.id, { onDelete: 'cascade' }),
    cartHash: text('cart_hash').notNull(),
    cartVersion: integer('cart_version').notNull(),
    total: integer('total').notNull(),
    requiresHighValueConfirm: boolean('requires_high_value_confirm').notNull().default(false),
    highValueStep1At: timestamp('high_value_step1_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('confirmations_total_check', sql`${table.total} >= 0`),
    index('confirmations_user_cart_idx').on(table.userId, table.cartId),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    restaurantId: text('restaurant_id')
      .notNull()
      .references(() => restaurants.id),
    /** Immutable snapshot fields captured at place_order time. */
    restaurantName: text('restaurant_name').notNull(),
    deliveryAddress: text('delivery_address').notNull(),
    deliveryLat: doublePrecision('delivery_lat').notNull(),
    deliveryLng: doublePrecision('delivery_lng').notNull(),
    subtotal: integer('subtotal').notNull(),
    total: integer('total').notNull(),
    etaMinutes: integer('eta_minutes').notNull(),
    confirmationId: text('confirmation_id')
      .notNull()
      .unique()
      .references(() => confirmations.id),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    placedAt: timestamp('placed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('orders_totals_check', sql`${table.subtotal} >= 0 AND ${table.total} = ${table.subtotal}`),
    index('orders_user_placed_idx').on(table.userId, table.placedAt),
  ],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    dishId: text('dish_id')
      .notNull()
      .references(() => dishes.id),
    dishName: text('dish_name').notNull(),
    unitPrice: integer('unit_price').notNull(),
    quantity: integer('quantity').notNull(),
    lineTotal: integer('line_total').notNull(),
  },
  (table) => [
    check('order_items_quantity_check', sql`${table.quantity} > 0`),
    check('order_items_unit_price_check', sql`${table.unitPrice} > 0`),
    check('order_items_line_total_check', sql`${table.lineTotal} = ${table.unitPrice} * ${table.quantity}`),
    index('order_items_order_id_idx').on(table.orderId),
  ],
);
