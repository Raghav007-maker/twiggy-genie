import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BASE_DISH_CATEGORIES,
  DISH_CATEGORIES,
  extractBaseDishName,
  getDishCategory,
} from '../categories';

interface RawRestaurant {
  id: string;
  city: string;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  spice_level: number;
  veg_type: string;
}

const dataDir = path.resolve(process.cwd(), 'data', 'twiggy_genie_v1');

describe('Phase 1 dataset and category mapping', () => {
  const restaurants = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'restaurants.json'), 'utf8'),
  ) as RawRestaurant[];
  const dishes = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'dishes.json'), 'utf8'),
  ) as RawDish[];

  it('has expected catalogue counts', () => {
    expect(restaurants).toHaveLength(120);
    expect(dishes).toHaveLength(3000);
    expect(new Set(restaurants.map((r) => r.city)).size).toBe(6);
  });

  it('maps every single dish in dishes.json to one of the 4 categories', () => {
    const seenBases = new Set<string>();
    for (const dish of dishes) {
      const base = extractBaseDishName(dish.name);
      seenBases.add(base);
      const category = getDishCategory(dish.name);
      expect(DISH_CATEGORIES).toContain(category);
    }
    expect(seenBases.size).toBe(46);
    expect(Object.keys(BASE_DISH_CATEGORIES).sort()).toEqual([...seenBases].sort());
  });

  it('allows spice_level 0..5 including dishes at level 0', () => {
    const zeroSpice = dishes.filter((d) => d.spice_level === 0);
    expect(zeroSpice.length).toBeGreaterThan(0);
    for (const dish of dishes) {
      expect(dish.spice_level).toBeGreaterThanOrEqual(0);
      expect(dish.spice_level).toBeLessThanOrEqual(5);
    }
  });
});
