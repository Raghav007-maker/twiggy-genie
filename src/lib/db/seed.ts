import fs from 'node:fs';
import path from 'node:path';
import { count, sql } from 'drizzle-orm';
import { extractBaseDishName, getDishCategory } from '../core/categories';
import { getDb, getPool } from './index';
import { cityCentroids, dishes, restaurants } from './schema';

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

const DATA_DIR = path.resolve(process.cwd(), 'data', 'twiggy_genie_v1');
const DISH_BATCH_SIZE = 250;

function readJson<T>(filename: string): T {
  const filePath = path.join(DATA_DIR, filename);
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function computeCityCentroids(rawRestaurants: RawRestaurant[]) {
  const byCity = new Map<string, { latSum: number; lngSum: number; count: number }>();

  for (const r of rawRestaurants) {
    const entry = byCity.get(r.city) ?? { latSum: 0, lngSum: 0, count: 0 };
    entry.latSum += r.lat;
    entry.lngSum += r.lng;
    entry.count += 1;
    byCity.set(r.city, entry);
  }

  return [...byCity.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([city, agg]) => ({
      city,
      lat: round6(agg.latSum / agg.count),
      lng: round6(agg.lngSum / agg.count),
      restaurantCount: agg.count,
    }));
}

async function seed() {
  const rawRestaurants = readJson<RawRestaurant[]>('restaurants.json');
  const rawDishes = readJson<RawDish[]>('dishes.json');

  // Validate every dish maps to a hand-tagged category before touching the database.
  const dishRows = rawDishes.map((d) => ({
    id: d.id,
    restaurantId: d.restaurant_id,
    name: d.name,
    baseName: extractBaseDishName(d.name),
    category: getDishCategory(d.name),
    vegType: d.veg_type,
    jainFriendly: d.jain_friendly,
    spiceLevel: d.spice_level,
    allergens: d.allergens,
    price: d.price,
    prepMinutes: d.prep_minutes,
    rating: d.rating,
  }));

  const centroidRows = computeCityCentroids(rawRestaurants);
  const restaurantRows = rawRestaurants.map((r) => ({
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    description: r.description,
    lat: r.lat,
    lng: r.lng,
    rating: r.rating,
    openHours: r.open_hours,
    isOpen: r.is_open,
    priceBand: r.price_band,
  }));

  const db = getDb();

  // 1. Upsert city centroids (6 rows)
  await db
    .insert(cityCentroids)
    .values(centroidRows)
    .onConflictDoUpdate({
      target: cityCentroids.city,
      set: {
        lat: sql`excluded.lat`,
        lng: sql`excluded.lng`,
        restaurantCount: sql`excluded.restaurant_count`,
      },
    });

  // 2. Upsert restaurants (120 rows, IDs unchanged)
  await db
    .insert(restaurants)
    .values(restaurantRows)
    .onConflictDoUpdate({
      target: restaurants.id,
      set: {
        name: sql`excluded.name`,
        city: sql`excluded.city`,
        cuisine: sql`excluded.cuisine`,
        description: sql`excluded.description`,
        lat: sql`excluded.lat`,
        lng: sql`excluded.lng`,
        rating: sql`excluded.rating`,
        openHours: sql`excluded.open_hours`,
        isOpen: sql`excluded.is_open`,
        priceBand: sql`excluded.price_band`,
      },
    });

  // 3. Upsert dishes in batches (3,000 rows, IDs unchanged)
  for (let i = 0; i < dishRows.length; i += DISH_BATCH_SIZE) {
    const batch = dishRows.slice(i, i + DISH_BATCH_SIZE);
    await db
      .insert(dishes)
      .values(batch)
      .onConflictDoUpdate({
        target: dishes.id,
        set: {
          restaurantId: sql`excluded.restaurant_id`,
          name: sql`excluded.name`,
          baseName: sql`excluded.base_name`,
          category: sql`excluded.category`,
          vegType: sql`excluded.veg_type`,
          jainFriendly: sql`excluded.jain_friendly`,
          spiceLevel: sql`excluded.spice_level`,
          allergens: sql`excluded.allergens`,
          price: sql`excluded.price`,
          prepMinutes: sql`excluded.prep_minutes`,
          rating: sql`excluded.rating`,
        },
      });
  }

  const [{ value: centroidCount }] = await db.select({ value: count() }).from(cityCentroids);
  const [{ value: restaurantCount }] = await db.select({ value: count() }).from(restaurants);
  const [{ value: dishCount }] = await db.select({ value: count() }).from(dishes);
  const categoryBreakdown = await db
    .select({ category: dishes.category, count: count() })
    .from(dishes)
    .groupBy(dishes.category)
    .orderBy(dishes.category);

  console.log('Seed complete:');
  console.log(`  city_centroids: ${centroidCount}`);
  console.log(`  restaurants:    ${restaurantCount}`);
  console.log(`  dishes:         ${dishCount}`);
  console.log(
    '  categories:    ',
    categoryBreakdown.map((row) => `${row.category}=${row.count}`).join(', '),
  );
}

seed()
  .catch((error) => {
    console.error('Seed failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await getPool().end();
  });
