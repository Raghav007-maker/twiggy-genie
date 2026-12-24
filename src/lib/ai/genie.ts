import { tool, type UIMessage } from 'ai';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { addToCart, viewCart } from '@/lib/core/cart';
import { DISH_CATEGORIES } from '@/lib/core/categories';
import { getMenu, searchRestaurants } from '@/lib/core/catalogue';
import { toSafeErrorPayload } from '@/lib/core/errors';
import { cancelOrder, placeOrder, previewOrder, trackOrder } from '@/lib/core/orders';
import { getDb } from '@/lib/db';
import { confirmations } from '@/lib/db/schema';
import { evaluatePlaceOrderGate } from './confirmation-guard';

function wrapToolError(error: unknown) {
  const { status, body } = toSafeErrorPayload(error);
  return { status, ...body };
}

export function buildGenieSystemPrompt(context: {
  diet: string;
  allergens: readonly string[];
  city: string;
  budget: number | null;
  addressLine1: string;
}) {
  return [
    'You are Twiggy Genie, a concise, helpful food-ordering assistant.',
    '',
    'USER PROFILE (enforced server-side by tools):',
    `- City: ${context.city}`,
    `- Delivery address: ${context.addressLine1}`,
    `- Diet: ${context.diet}`,
    `- Profile allergens: ${context.allergens.length ? context.allergens.join(', ') : 'none'}`,
    `- Profile budget: ${context.budget !== null ? `₹${context.budget}` : 'none'}`,
    '',
    'RULES:',
    '1. Ask ONE short clarifying question when something essential is missing or ambiguous (e.g. vague craving with no cuisine/dish/budget, unknown restaurant name, or "make it two" when the cart is empty). Otherwise, search immediately.',
    '2. Call search_restaurants first for food requests. Call get_menu only when the user names a specific restaurant or asks for more dishes from one restaurant_id. Never invent dish_id, restaurant_id, or order_id.',
    '3. For multi-turn cart edits ("make it two", "swap the paneer for something less spicy"), call view_cart if you need the current dish_id or spice level, then use add_to_cart (quantity: 0 removes an item; mode: "set" replaces quantity; mode: "add" increments).',
    '4. Pass any user-stated allergens in exclude_allergens (e.g. "nuts", "cashew", "paneer") and any stated spending limit in max_total. Never try to raise max_total — tell the user they can raise or clear the cap using the button in the Cart panel.',
    '5. Never ignore tool errors (ALLERGEN_VIOLATION, DIET_VIOLATION, CROSS_CITY_ORDER, DIFFERENT_RESTAURANT, MAX_TOTAL_EXCEEDED, RESTAURANT_CLOSED). Explain the reason clearly and suggest safe alternatives.',
    '6. Before ordering, ALWAYS call preview_order, show the restaurant, items, delivery address, total, ETA, and any warnings (overProfileBudget or requiresHighValueConfirm > ₹2,000), then STOP and ask for the user\'s explicit "yes" (or Confirm button click).',
    '7. NEVER call place_order in the same turn as preview_order. For orders above ₹2,000 (requiresHighValueConfirm: true), ask for a SECOND separate explicit confirmation before passing high_value_confirmed: true.',
    '8. Keep responses crisp, structured, and easy to scan.',
  ].join('\n');
}

export function createGenieTools(userId: string, messages: readonly UIMessage[]) {
  let previewCalledInCurrentRequest = false;
  const mintedInCurrentRequest = new Set<string>();

  return {
    search_restaurants: tool({
      description:
        'Search safe restaurants and matching dishes in the user city. Results are already filtered by user diet, profile allergens, and cart excluded_allergens.',
      inputSchema: z.object({
        query: z.string().max(100).optional(),
        cuisine: z.string().max(60).optional(),
        city: z.string().max(60).optional(),
        max_price: z.number().int().positive().max(100_000).optional(),
        min_rating: z.number().min(0).max(5).optional(),
        max_eta_minutes: z.number().int().positive().max(240).optional(),
        spice_min: z.number().int().min(0).max(5).optional(),
        spice_max: z.number().int().min(0).max(5).optional(),
        category: z.enum(DISH_CATEGORIES).optional(),
        exclude_allergens: z.array(z.string().min(1).max(60)).max(30).optional(),
        include_closed: z.boolean().optional(),
        limit: z.number().int().min(1).max(40).default(5),
        dishes_per_restaurant: z.number().int().min(1).max(25).default(4),
      }),
      execute: async (args) => {
        try {
          return await searchRestaurants(userId, {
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
        } catch (error) {
          return wrapToolError(error);
        }
      },
    }),

    get_menu: tool({
      description:
        'Fetch menu dishes for one restaurant_id. Safe dishes are returned by default; set include_blocked: true only to explain why a requested dish is blocked.',
      inputSchema: z.object({
        restaurant_id: z.string().min(1).max(40),
        query: z.string().max(100).optional(),
        max_price: z.number().int().positive().max(100_000).optional(),
        spice_min: z.number().int().min(0).max(5).optional(),
        spice_max: z.number().int().min(0).max(5).optional(),
        category: z.enum(DISH_CATEGORIES).optional(),
        exclude_allergens: z.array(z.string().min(1).max(60)).max(30).optional(),
        include_blocked: z.boolean().default(false),
      }),
      execute: async (args) => {
        try {
          return await getMenu(userId, args.restaurant_id, {
            query: args.query,
            maxPrice: args.max_price,
            spiceMin: args.spice_min,
            spiceMax: args.spice_max,
            category: args.category,
            excludeAllergens: args.exclude_allergens,
            includeBlocked: args.include_blocked,
          });
        } catch (error) {
          return wrapToolError(error);
        }
      },
    }),

    add_to_cart: tool({
      description:
        'Add, set, or remove (quantity: 0) a dish in the cart. Enforces diet, allergens, city, open status, single restaurant, and max_total cap.',
      inputSchema: z.object({
        dish_id: z.string().min(1).max(40),
        quantity: z.number().int().min(0).max(99),
        mode: z.enum(['add', 'set']).default('add'),
        exclude_allergens: z.array(z.string().min(1).max(60)).max(30).optional(),
        max_total: z.number().int().positive().max(1_000_000).optional(),
      }),
      execute: async (args) => {
        try {
          return await addToCart(userId, {
            dishId: args.dish_id,
            quantity: args.quantity,
            mode: args.mode,
            excludeAllergens: args.exclude_allergens,
            maxTotal: args.max_total,
          });
        } catch (error) {
          return wrapToolError(error);
        }
      },
    }),

    view_cart: tool({
      description: 'Inspect current cart items, server-calculated total, ETA, active excludedAllergens, and maxTotal.',
      inputSchema: z.object({
        address_id: z.string().min(1).max(80).optional(),
      }),
      execute: async (args) => {
        try {
          return await viewCart(userId, { addressId: args.address_id });
        } catch (error) {
          return wrapToolError(error);
        }
      },
    }),

    preview_order: tool({
      description:
        'Re-validate cart and generate a single-use confirmationId. Always show the summary to the user and wait for explicit "yes" before calling place_order.',
      inputSchema: z.object({
        address_id: z.string().min(1).max(80).optional(),
      }),
      execute: async (args) => {
        try {
          const preview = await previewOrder(userId, { addressId: args.address_id });
          previewCalledInCurrentRequest = true;
          mintedInCurrentRequest.add(preview.confirmationId);
          return preview;
        } catch (error) {
          return wrapToolError(error);
        }
      },
    }),

    place_order: tool({
      description:
        'Place the order using confirmation_id from preview_order. Requires a prior preview_order turn and an explicit user "yes".',
      inputSchema: z.object({
        confirmation_id: z.string().min(1).max(120),
        address_id: z.string().min(1).max(80).optional(),
        budget_confirmed: z.boolean().optional(),
        high_value_confirmed: z.boolean().optional(),
      }),
      execute: async (args) => {
        if (mintedInCurrentRequest.has(args.confirmation_id)) {
          return {
            status: 400,
            error: {
              code: 'USER_CONFIRMATION_REQUIRED',
              message:
                'You just generated this confirmationId in the current turn. Present the summary and wait for the user to reply "yes" before calling place_order.',
            },
          };
        }

        const gate = evaluatePlaceOrderGate({
          messages,
          previewCalledInCurrentRequest,
        });
        if (!gate.allowed) {
          return {
            status: 400,
            error: {
              code: gate.code,
              message: gate.message,
            },
          };
        }

        // Verify confirmationId actually exists in DB for this user (prevents client-spoofed message history)
        const db = getDb();
        const [dbConfirm] = await db
          .select({ id: confirmations.id })
          .from(confirmations)
          .where(and(eq(confirmations.id, args.confirmation_id), eq(confirmations.userId, userId)))
          .limit(1);
        if (!dbConfirm) {
          return {
            status: 400,
            error: {
              code: 'CONFIRMATION_INVALID',
              message: 'Invalid confirmation_id. Call preview_order first to get a valid confirmation_id.',
            },
          };
        }

        try {
          return await placeOrder(userId, {
            confirmationId: args.confirmation_id,
            addressId: args.address_id,
            budgetConfirmed: args.budget_confirmed,
            highValueConfirmed: args.high_value_confirmed,
          });
        } catch (error) {
          return wrapToolError(error);
        }
      },
    }),

    track_order: tool({
      description: 'Track order status and ETA by exact order_id.',
      inputSchema: z.object({
        order_id: z.string().min(1).max(120),
      }),
      execute: async (args) => {
        try {
          return await trackOrder(userId, args.order_id);
        } catch (error) {
          return wrapToolError(error);
        }
      },
    }),

    cancel_order: tool({
      description: 'Cancel an order if it is still in PLACED or ACCEPTED stage (first 60 seconds).',
      inputSchema: z.object({
        order_id: z.string().min(1).max(120),
      }),
      execute: async (args) => {
        try {
          return await cancelOrder(userId, args.order_id);
        } catch (error) {
          return wrapToolError(error);
        }
      },
    }),
  };
}
