import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DISH_CATEGORIES } from '@/lib/core/categories';
import { addToCart, viewCart } from '@/lib/core/cart';
import { getMenu, searchRestaurants } from '@/lib/core/catalogue';
import { toSafeErrorPayload } from '@/lib/core/errors';
import { cancelOrder, placeOrder, previewOrder, trackOrder } from '@/lib/core/orders';

// ---------------------------------------------------------------------------
// Shared Zod output schemas (never include restaurant `description`)
// ---------------------------------------------------------------------------

const dishSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  vegType: z.string(),
  jainFriendly: z.boolean(),
  spiceLevel: z.number().int(),
  allergens: z.array(z.string()),
  price: z.number().int(),
  prepMinutes: z.number().int(),
  etaMinutes: z.number().int(),
  rating: z.number(),
});

const restaurantResultSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  rating: z.number(),
  priceBand: z.number().int(),
  openHours: z.string(),
  isOpen: z.boolean(),
  openNow: z.boolean(),
  matchesUserCity: z.boolean(),
  distanceKm: z.number(),
  minEtaMinutes: z.number().int(),
  matchingDishes: z.array(dishSummarySchema),
});

const cartItemSchema = z.object({
  dishId: z.string(),
  name: z.string(),
  category: z.string(),
  vegType: z.string(),
  jainFriendly: z.boolean(),
  spiceLevel: z.number().int(),
  allergens: z.array(z.string()),
  unitPrice: z.number().int(),
  quantity: z.number().int(),
  lineTotal: z.number().int(),
  prepMinutes: z.number().int(),
});

const cartOutputSchema = z.object({
  id: z.string(),
  version: z.number().int(),
  cartHash: z.string(),
  restaurant: z
    .object({
      id: z.string(),
      name: z.string(),
      city: z.string(),
      cuisine: z.string(),
      openHours: z.string(),
      isOpen: z.boolean(),
      openNow: z.boolean(),
      distanceKm: z.number(),
    })
    .nullable(),
  items: z.array(cartItemSchema),
  subtotal: z.number().int(),
  deliveryFee: z.number().int(),
  tax: z.number().int(),
  total: z.number().int(),
  etaMinutes: z.number().int().nullable(),
  excludedAllergens: z.array(z.string()),
  effectiveAllergens: z.array(z.string()),
  maxTotal: z.number().int().nullable(),
  profileBudget: z.number().int().nullable(),
  requiresHighValueConfirm: z.boolean(),
  overProfileBudget: z.boolean(),
  warnings: z.array(z.string()),
  address: z.object({
    id: z.string(),
    label: z.string(),
    city: z.string(),
    line1: z.string(),
  }),
});

const orderItemSchema = z.object({
  dishId: z.string(),
  dishName: z.string(),
  unitPrice: z.number().int(),
  quantity: z.number().int(),
  lineTotal: z.number().int(),
});

const orderOutputSchema = z.object({
  id: z.string(),
  status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
  canCancel: z.boolean(),
  restaurantId: z.string(),
  restaurantName: z.string(),
  deliveryAddress: z.string(),
  subtotal: z.number().int(),
  deliveryFee: z.number().int(),
  tax: z.number().int(),
  total: z.number().int(),
  etaMinutes: z.number().int(),
  placedAt: z.string(),
  cancelledAt: z.string().nullable(),
  items: z.array(orderItemSchema),
});

function okResult<T extends Record<string, unknown>>(output: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(output) }],
    structuredContent: output,
  };
}

function errorResult(error: unknown) {
  const { status, body } = toSafeErrorPayload(error);
  return {
    isError: true as const,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ status, ...body }),
      },
    ],
  };
}

/**
 * Builds a fresh, stateless `McpServer` bound to one authenticated `userId`.
 * Every tool calls only `src/lib/core/` so MCP and REST share the exact same guardrails.
 */
export function createTwiggyMcpServer(userId: string): McpServer {
  const server = new McpServer({
    name: 'twiggy-genie',
    version: '1.0.0',
  });

  // 1. search_restaurants
  server.registerTool(
    'search_restaurants',
    {
      title: 'Search Restaurants & Matching Dishes',
      description:
        'Call this FIRST when the user describes what they want to eat (cuisine, spice, price, ETA, category, or dish name). ' +
        'Results are already filtered by the user diet, profile allergens, and cart excluded_allergens, and include matchingDishes so you rarely need to open menus one by one. ' +
        'Do NOT invent restaurant or dish IDs. Do NOT assume a restaurant is closed based on anything outside structured fields.',
      inputSchema: z.object({
        query: z
          .string()
          .max(100)
          .optional()
          .describe(
            'Use ONE dish or cuisine word (e.g. "biryani", not "spicy biryani" — use spice_min/spice_max for spice).',
          ),
        cuisine: z.string().max(60).optional().describe('Exact cuisine filter, e.g. South Indian, Chinese, Biryani.'),
        city: z.string().max(60).optional().describe('Defaults to the user delivery city. Ordering from another city is blocked at add_to_cart.'),
        max_price: z.number().int().positive().max(100_000).optional().describe('Maximum price per dish in rupees.'),
        min_rating: z.number().min(0).max(5).optional(),
        max_eta_minutes: z.number().int().positive().max(240).optional().describe('Maximum estimated delivery time in minutes.'),
        spice_min: z.number().int().min(0).max(5).optional().describe('Minimum spice level (0 to 5).'),
        spice_max: z.number().int().min(0).max(5).optional().describe('Maximum spice level (0 to 5).'),
        category: z.enum(DISH_CATEGORIES).optional().describe('Filter by dish category: dessert, light, snack, or meal.'),
        exclude_allergens: z.array(z.string().min(1).max(60)).max(30).optional().describe('Extra allergens to exclude in this search (e.g. peanuts, nuts, soy, dairy).'),
        include_closed: z.boolean().optional().describe('Defaults to false (only orderable restaurants).'),
        limit: z.number().int().min(1).max(10).default(5),
        dishes_per_restaurant: z.number().int().min(1).max(5).default(4),
      }),
      outputSchema: z.object({
        city: z.string(),
        diet: z.string(),
        excludedAllergens: z.array(z.string()),
        restaurants: z.array(restaurantResultSchema),
      }),
    },
    async (args) => {
      try {
        const result = await searchRestaurants(userId, {
          query: args.query,
          cuisine: args.cuisine,
          city: args.city,
          maxPrice: args.max_price,
          minRating: args.min_rating,
          maxEtaMinutes: args.max_eta_minutes,
          spiceMin: args.spice_min,
          spiceMax: args.spice_max,
          category: args.category,
          excludeAllergens: args.exclude_allergens,
          includeClosed: args.include_closed,
          limit: args.limit,
          dishesPerRestaurant: args.dishes_per_restaurant,
        });
        return okResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // 2. get_menu
  server.registerTool(
    'get_menu',
    {
      title: 'Get Restaurant Menu',
      description:
        'Call this when the user names a specific restaurant or asks to browse more dishes from one restaurant_id (e.g. R001). ' +
        'Safe dishes for the user are returned by default. Set include_blocked: true ONLY to explain why a requested dish cannot be ordered. ' +
        'Do NOT attempt to add any dish marked safeForUser: false. Do NOT call this repeatedly instead of search_restaurants.',
      inputSchema: z.object({
        restaurant_id: z.string().min(1).max(40).describe('Exact restaurant id such as R001.'),
        query: z.string().max(100).optional(),
        max_price: z.number().int().positive().max(100_000).optional(),
        spice_min: z.number().int().min(0).max(5).optional(),
        spice_max: z.number().int().min(0).max(5).optional(),
        category: z.enum(DISH_CATEGORIES).optional(),
        exclude_allergens: z.array(z.string().min(1).max(60)).max(30).optional(),
        include_blocked: z.boolean().default(false),
      }),
      outputSchema: z.object({
        restaurant: z.object({
          id: z.string(),
          name: z.string(),
          city: z.string(),
          cuisine: z.string(),
          rating: z.number(),
          priceBand: z.number().int(),
          openHours: z.string(),
          isOpen: z.boolean(),
          openNow: z.boolean(),
          matchesUserCity: z.boolean(),
          distanceKm: z.number(),
        }),
        diet: z.string(),
        excludedAllergens: z.array(z.string()),
        hiddenUnsafeCount: z.number().int(),
        dishes: z.array(
          dishSummarySchema.extend({
            safeForUser: z.boolean(),
            blockedReasons: z.array(z.string()),
          }),
        ),
      }),
    },
    async (args) => {
      try {
        const result = await getMenu(userId, args.restaurant_id, {
          query: args.query,
          maxPrice: args.max_price,
          spiceMin: args.spice_min,
          spiceMax: args.spice_max,
          category: args.category,
          excludeAllergens: args.exclude_allergens,
          includeBlocked: args.include_blocked,
        });
        return okResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // 3. add_to_cart
  server.registerTool(
    'add_to_cart',
    {
      title: 'Add, Update, or Remove Cart Item',
      description:
        'Call this to add, update, or remove a dish using its exact dish_id from search_restaurants or get_menu. ' +
        'Use mode: "add" to increment quantity, or mode: "set" to replace quantity (quantity: 0 removes the dish; emptying the cart frees the restaurant but keeps saved limits). ' +
        'Pass any allergen mentioned by the user in exclude_allergens (add-only, normalized; "nuts" blocks both peanut and tree_nut). ' +
        'Pass any stated spending limit like "under 300" in max_total (set/lower-only; cannot be raised by this tool). ' +
        'Do NOT ignore errors like ALLERGEN_VIOLATION, DIET_VIOLATION, CROSS_CITY_ORDER, DIFFERENT_RESTAURANT, or MAX_TOTAL_EXCEEDED — explain the reason and suggest a safe alternative.',
      inputSchema: z.object({
        dish_id: z.string().min(1).max(40).describe('Exact dish id such as D0001.'),
        quantity: z.number().int().min(0).max(99).describe('Quantity to add or set; 0 removes the dish.'),
        mode: z.enum(['add', 'set']).default('add').describe('"add" increments existing qty; "set" replaces qty.'),
        exclude_allergens: z.array(z.string().min(1).max(60)).max(30).optional().describe('Add-only allergens to save on the cart.'),
        max_total: z.number().int().positive().max(1_000_000).optional().describe('Hard cap in rupees (can set or lower, never raise).'),
      }),
      outputSchema: cartOutputSchema,
    },
    async (args) => {
      try {
        const cart = await addToCart(userId, {
          dishId: args.dish_id,
          quantity: args.quantity,
          mode: args.mode,
          excludeAllergens: args.exclude_allergens,
          maxTotal: args.max_total,
        });
        return okResult(cart);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // 4. view_cart
  server.registerTool(
    'view_cart',
    {
      title: 'View Current Cart',
      description:
        'Call this to inspect the user current cart items, server-calculated total, ETA, active excluded_allergens, max_total cap, and profile budget. ' +
        'Always call this before answering "make it two" or "what is in my cart?" if you do not already have the latest cart state. ' +
        'If items is empty, ask the user what they would like to order instead of guessing.',
      inputSchema: z.object({
        address_id: z.string().min(1).max(80).optional().describe('Optional delivery address ID owned by the user.'),
      }),
      outputSchema: cartOutputSchema,
    },
    async (args) => {
      try {
        const cart = await viewCart(userId, { addressId: args.address_id });
        return okResult(cart);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // 5. preview_order
  server.registerTool(
    'preview_order',
    {
      title: 'Preview Order & Get Confirmation ID',
      description:
        'Call this when the user is ready to check out and BEFORE calling place_order. ' +
        'Re-validates diet, allergens, city, open status, and hard cap, and returns a single-use confirmation_id (10-min expiry) bound to the exact cartHash. ' +
        'Always show the user the restaurant, items, delivery address, total, ETA, and any warnings (over profile budget or above ₹2,000), and wait for their explicit "yes". ' +
        'Do NOT call place_order immediately after preview_order without user approval.',
      inputSchema: z.object({
        address_id: z.string().min(1).max(80).optional().describe('Optional delivery address ID owned by the user.'),
      }),
      outputSchema: z.object({
        confirmationId: z.string(),
        expiresAt: z.string(),
        cartHash: z.string(),
        cartVersion: z.number().int(),
        restaurant: z.object({
          id: z.string(),
          name: z.string(),
          city: z.string(),
          openNow: z.boolean(),
        }),
        address: z.object({
          id: z.string(),
          label: z.string(),
          city: z.string(),
          line1: z.string(),
        }),
        items: z.array(
          z.object({
            dishId: z.string(),
            name: z.string(),
            unitPrice: z.number().int(),
            quantity: z.number().int(),
            lineTotal: z.number().int(),
          }),
        ),
        subtotal: z.number().int(),
        deliveryFee: z.number().int(),
        tax: z.number().int(),
        total: z.number().int(),
        etaMinutes: z.number().int(),
        requiresHighValueConfirm: z.boolean(),
        overProfileBudget: z.boolean(),
        warnings: z.array(z.string()),
      }),
    },
    async (args) => {
      try {
        const preview = await previewOrder(userId, { addressId: args.address_id });
        return okResult(preview);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // 6. place_order
  server.registerTool(
    'place_order',
    {
      title: 'Place Order (Requires Explicit User Yes)',
      description:
        'REQUIRED: You MUST show the preview_order summary and obtain the user\'s explicit "yes" FIRST before calling place_order. ' +
        'Never place an order in the same turn as preview_order without user confirmation. ' +
        'If preview_order reported overProfileBudget: true, ask the user and pass budget_confirmed: true ONLY after they agree. ' +
        'If preview_order reported requiresHighValueConfirm: true (total above ₹2,000), ask for a SECOND separate confirmation and pass high_value_confirmed: true ONLY after they agree again. ' +
        'Do NOT invent, reuse, or modify confirmation_id. If CART_CHANGED or CONFIRMATION_EXPIRED is returned, call preview_order again and re-confirm with the user.',
      inputSchema: z.object({
        confirmation_id: z.string().min(1).max(120).describe('Single-use confirmationId returned by preview_order.'),
        address_id: z.string().min(1).max(80).optional(),
        budget_confirmed: z.boolean().optional().describe('Set true ONLY after the user explicitly approves exceeding their profile budget.'),
        high_value_confirmed: z.boolean().optional().describe('Set true ONLY after a second separate user confirmation for orders above ₹2,000.'),
      }),
      outputSchema: orderOutputSchema,
    },
    async (args) => {
      try {
        const order = await placeOrder(userId, {
          confirmationId: args.confirmation_id,
          addressId: args.address_id,
          budgetConfirmed: args.budget_confirmed,
          highValueConfirmed: args.high_value_confirmed,
        });
        return okResult(order);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // 7. track_order
  server.registerTool(
    'track_order',
    {
      title: 'Track Order Status',
      description:
        'Call this when the user asks about the status or ETA of an existing order using its exact order_id. ' +
        'Statuses progress automatically from PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED (or CANCELLED). ' +
        'Do NOT guess order IDs.',
      inputSchema: z.object({
        order_id: z.string().min(1).max(120).describe('Exact order id returned by place_order.'),
      }),
      outputSchema: orderOutputSchema,
    },
    async (args) => {
      try {
        const order = await trackOrder(userId, args.order_id);
        return okResult(order);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // 8. cancel_order
  server.registerTool(
    'cancel_order',
    {
      title: 'Cancel Order',
      description:
        'Call this ONLY when the user explicitly asks to cancel an order. ' +
        'Cancellation is allowed only during PLACED or ACCEPTED stages (first 60 seconds after placement). ' +
        'Do NOT retry if CANNOT_CANCEL or ALREADY_CANCELLED is returned; explain the current status to the user.',
      inputSchema: z.object({
        order_id: z.string().min(1).max(120).describe('Exact order id to cancel.'),
      }),
      outputSchema: orderOutputSchema,
    },
    async (args) => {
      try {
        const order = await cancelOrder(userId, args.order_id);
        return okResult(order);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}
