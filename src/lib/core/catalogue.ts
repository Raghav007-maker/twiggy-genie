import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/lib/db';
import { dishes, restaurants } from '@/lib/db/schema';
import { getOrCreateCart, persistMonotonicLimits } from './cart';
import { DISH_CATEGORIES, type DishCategory } from './categories';
import { isEnforceOpenHours } from './config';
import { notFound } from './errors';
import { getUserProfileAndAddress } from './profile';
import {
  calculateDistanceKm,
  calculateEtaMinutes,
  evaluateRestaurantAvailability,
  findBlockedAllergens,
  isDietAllowed,
  normalizeAllergens,
} from './rules';

export interface ClockOptions {
  now?: Date;
  enforceOpenHours?: boolean;
}

export const searchRestaurantsSchema = z.object({
  query: z.string().trim().max(100).optional(),
  cuisine: z.string().trim().max(60).optional(),
  city: z.string().trim().max(60).optional(),
  maxPrice: z.number().int().positive().max(100_000).optional(),
  minRating: z.number().min(0).max(5).optional(),
  maxEtaMinutes: z.number().int().positive().max(240).optional(),
  spiceMin: z.number().int().min(0).max(5).optional(),
  spiceMax: z.number().int().min(0).max(5).optional(),
  category: z.enum(DISH_CATEGORIES).optional(),
  excludeAllergens: z.array(z.string().min(1).max(60)).max(30).optional(),
  includeClosed: z.boolean().optional(),
  limit: z.number().int().min(1).max(10).default(5),
  dishesPerRestaurant: z.number().int().min(1).max(5).default(4),
});

export type SearchRestaurantsInput = z.infer<typeof searchRestaurantsSchema>;

export const getMenuFiltersSchema = z.object({
  query: z.string().trim().max(100).optional(),
  maxPrice: z.number().int().positive().max(100_000).optional(),
  spiceMin: z.number().int().min(0).max(5).optional(),
  spiceMax: z.number().int().min(0).max(5).optional(),
  category: z.enum(DISH_CATEGORIES).optional(),
  excludeAllergens: z.array(z.string().min(1).max(60)).max(30).optional(),
  includeBlocked: z.boolean().default(false),
});

export type GetMenuFiltersInput = z.infer<typeof getMenuFiltersSchema>;

/** Explicit safe restaurant column projection — NEVER includes `description`. */
const safeRestaurantColumns = {
  id: restaurants.id,
  name: restaurants.name,
  city: restaurants.city,
  cuisine: restaurants.cuisine,
  lat: restaurants.lat,
  lng: restaurants.lng,
  rating: restaurants.rating,
  openHours: restaurants.openHours,
  isOpen: restaurants.isOpen,
  priceBand: restaurants.priceBand,
};

const safeDishColumns = {
  id: dishes.id,
  restaurantId: dishes.restaurantId,
  name: dishes.name,
  baseName: dishes.baseName,
  category: dishes.category,
  vegType: dishes.vegType,
  jainFriendly: dishes.jainFriendly,
  spiceLevel: dishes.spiceLevel,
  allergens: dishes.allergens,
  price: dishes.price,
  prepMinutes: dishes.prepMinutes,
  rating: dishes.rating,
};

async function getEffectiveAllergens(
  userId: string,
  extraAllergens: readonly string[] | undefined,
  now: Date,
) {
  const { profile, address } = await getUserProfileAndAddress(userId);
  const cart = await getOrCreateCart(userId, now);

  return {
    profile,
    address,
    cartId: cart.id,
    cartMaxTotal: cart?.maxTotal ?? null,
    effectiveAllergens: normalizeAllergens([
      ...profile.allergens,
      ...(cart?.excludedAllergens ?? []),
      ...(extraAllergens ?? []),
    ]),
  };
}

/**
 * Searches restaurants and returns matching safe dishes for each restaurant
 * so assistants never have to open menu after menu to find a valid dish.
 * Never selects or returns `restaurants.description`.
 */
export async function searchRestaurants(
  userId: string,
  rawInput: SearchRestaurantsInput = { limit: 5, dishesPerRestaurant: 4 },
  clock: ClockOptions = {},
) {
  const params = searchRestaurantsSchema.parse(rawInput);
  const now = clock.now ?? new Date();
  const enforceOpenHours = clock.enforceOpenHours ?? isEnforceOpenHours();
  const inputExcludedAllergens = params.excludeAllergens?.length
    ? normalizeAllergens(params.excludeAllergens)
    : [];
  const { profile, address, cartId, effectiveAllergens } = await getEffectiveAllergens(
    userId,
    inputExcludedAllergens,
    now,
  );
  if (inputExcludedAllergens.length > 0) {
    await persistMonotonicLimits(cartId, { excludeAllergens: inputExcludedAllergens }, now);
  }

  const targetCity = params.city ?? address.city;
  const db = getDb();

  const restConditions = [sql`LOWER(${restaurants.city}) = LOWER(${targetCity})`];
  if (params.cuisine) {
    restConditions.push(sql`LOWER(${restaurants.cuisine}) = LOWER(${params.cuisine})`);
  }
  if (params.minRating !== undefined) {
    restConditions.push(gte(restaurants.rating, params.minRating));
  }

  const restaurantRows = await db
    .select(safeRestaurantColumns)
    .from(restaurants)
    .where(and(...restConditions))
    .orderBy(desc(restaurants.rating), asc(restaurants.id));

  if (restaurantRows.length === 0) {
    return {
      city: targetCity,
      diet: profile.diet,
      excludedAllergens: effectiveAllergens,
      restaurants: [],
    };
  }

  const restaurantById = new Map(restaurantRows.map((r) => [r.id, r]));
  const dishConditions = [inArray(dishes.restaurantId, [...restaurantById.keys()])];

  if (params.maxPrice !== undefined) {
    dishConditions.push(lte(dishes.price, params.maxPrice));
  }
  if (params.spiceMin !== undefined) {
    dishConditions.push(gte(dishes.spiceLevel, params.spiceMin));
  }
  if (params.spiceMax !== undefined) {
    dishConditions.push(lte(dishes.spiceLevel, params.spiceMax));
  }
  if (params.category) {
    dishConditions.push(eq(dishes.category, params.category));
  }

  const dishRows = await db
    .select(safeDishColumns)
    .from(dishes)
    .where(and(...dishConditions))
    .orderBy(desc(dishes.rating), asc(dishes.price), asc(dishes.id));

  const queryLower = params.query?.toLowerCase() ?? '';
  const dishesByRestaurant = new Map<
    string,
    Array<{
      id: string;
      name: string;
      category: DishCategory;
      vegType: string;
      jainFriendly: boolean;
      spiceLevel: number;
      allergens: string[];
      price: number;
      prepMinutes: number;
      etaMinutes: number;
      rating: number;
    }>
  >();

  for (const dish of dishRows) {
    const rest = restaurantById.get(dish.restaurantId);
    if (!rest) continue;

    if (!isDietAllowed(profile.diet, dish)) continue;
    if (findBlockedAllergens(dish.allergens, effectiveAllergens).length > 0) continue;

    if (queryLower) {
      const restMatch = rest.name.toLowerCase().includes(queryLower) || rest.cuisine.toLowerCase().includes(queryLower);
      const dishMatch = dish.name.toLowerCase().includes(queryLower);
      if (!restMatch && !dishMatch) continue;
    }

    const distanceKm = calculateDistanceKm(address.lat, address.lng, rest.lat, rest.lng);
    const etaMinutes = calculateEtaMinutes(dish.prepMinutes, distanceKm);
    if (params.maxEtaMinutes !== undefined && etaMinutes > params.maxEtaMinutes) continue;

    const list = dishesByRestaurant.get(rest.id) ?? [];
    if (list.length < params.dishesPerRestaurant) {
      list.push({
        id: dish.id,
        name: dish.name,
        category: dish.category as DishCategory,
        vegType: dish.vegType,
        jainFriendly: dish.jainFriendly,
        spiceLevel: dish.spiceLevel,
        allergens: dish.allergens,
        price: dish.price,
        prepMinutes: dish.prepMinutes,
        etaMinutes,
        rating: dish.rating,
      });
      dishesByRestaurant.set(rest.id, list);
    }
  }

  const results = [];
  for (const rest of restaurantRows) {
    const availability = evaluateRestaurantAvailability(rest, { now, enforceOpenHours });
    if (!params.includeClosed && !availability.acceptable) continue;

    const matchingDishes = dishesByRestaurant.get(rest.id) ?? [];
    if (matchingDishes.length === 0) continue;

    const distanceKm = calculateDistanceKm(address.lat, address.lng, rest.lat, rest.lng);
    results.push({
      id: rest.id,
      name: rest.name,
      city: rest.city,
      cuisine: rest.cuisine,
      rating: rest.rating,
      priceBand: rest.priceBand,
      openHours: rest.openHours,
      isOpen: rest.isOpen,
      openNow: availability.openNow,
      matchesUserCity: rest.city.toLowerCase() === address.city.toLowerCase(),
      distanceKm: Math.round(distanceKm * 100) / 100,
      minEtaMinutes: Math.min(...matchingDishes.map((d) => d.etaMinutes)),
      matchingDishes,
    });

    if (results.length >= params.limit) break;
  }

  return {
    city: targetCity,
    diet: profile.diet,
    excludedAllergens: effectiveAllergens,
    restaurants: results,
  };
}

/**
 * Fetches a restaurant's menu (never includes `restaurants.description`),
 * tagging safety status against the user's diet and normalized allergens.
 */
export async function getMenu(
  userId: string,
  restaurantId: string,
  rawFilters: GetMenuFiltersInput = { includeBlocked: false },
  clock: ClockOptions = {},
) {
  const filters = getMenuFiltersSchema.parse(rawFilters);
  const now = clock.now ?? new Date();
  const enforceOpenHours = clock.enforceOpenHours ?? isEnforceOpenHours();
  const { profile, address, effectiveAllergens } = await getEffectiveAllergens(
    userId,
    filters.excludeAllergens,
    now,
  );

  const db = getDb();
  const [rest] = await db
    .select(safeRestaurantColumns)
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);

  if (!rest) {
    throw notFound('RESTAURANT_NOT_FOUND', `Restaurant "${restaurantId}" not found.`);
  }

  const availability = evaluateRestaurantAvailability(rest, { now, enforceOpenHours });
  const distanceKm = calculateDistanceKm(address.lat, address.lng, rest.lat, rest.lng);

  const dishConditions = [eq(dishes.restaurantId, restaurantId)];
  if (filters.maxPrice !== undefined) dishConditions.push(lte(dishes.price, filters.maxPrice));
  if (filters.spiceMin !== undefined) dishConditions.push(gte(dishes.spiceLevel, filters.spiceMin));
  if (filters.spiceMax !== undefined) dishConditions.push(lte(dishes.spiceLevel, filters.spiceMax));
  if (filters.category) dishConditions.push(eq(dishes.category, filters.category));

  const dishRows = await db
    .select(safeDishColumns)
    .from(dishes)
    .where(and(...dishConditions))
    .orderBy(asc(dishes.category), desc(dishes.rating), asc(dishes.id));

  const queryLower = filters.query?.toLowerCase() ?? '';
  let hiddenUnsafeCount = 0;

  const menuDishes = [];
  for (const dish of dishRows) {
    if (queryLower && !dish.name.toLowerCase().includes(queryLower)) continue;

    const blockedReasons: string[] = [];
    if (!isDietAllowed(profile.diet, dish)) {
      blockedReasons.push(`diet:${profile.diet}`);
    }
    const blockedAllergens = findBlockedAllergens(dish.allergens, effectiveAllergens);
    for (const allergen of blockedAllergens) {
      blockedReasons.push(`allergen:${allergen}`);
    }

    const safeForUser = blockedReasons.length === 0;
    if (!safeForUser && !filters.includeBlocked) {
      hiddenUnsafeCount += 1;
      continue;
    }

    menuDishes.push({
      id: dish.id,
      name: dish.name,
      category: dish.category as DishCategory,
      vegType: dish.vegType,
      jainFriendly: dish.jainFriendly,
      spiceLevel: dish.spiceLevel,
      allergens: dish.allergens,
      price: dish.price,
      prepMinutes: dish.prepMinutes,
      etaMinutes: calculateEtaMinutes(dish.prepMinutes, distanceKm),
      rating: dish.rating,
      safeForUser,
      blockedReasons,
    });
  }

  return {
    restaurant: {
      id: rest.id,
      name: rest.name,
      city: rest.city,
      cuisine: rest.cuisine,
      rating: rest.rating,
      priceBand: rest.priceBand,
      openHours: rest.openHours,
      isOpen: rest.isOpen,
      openNow: availability.openNow,
      matchesUserCity: rest.city.toLowerCase() === address.city.toLowerCase(),
      distanceKm: Math.round(distanceKm * 100) / 100,
    },
    diet: profile.diet,
    excludedAllergens: effectiveAllergens,
    hiddenUnsafeCount,
    dishes: menuDishes,
  };
}
