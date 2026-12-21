export const DIET_VALUES = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIET_VALUES)[number];

export const VEG_TYPES = ['veg', 'egg', 'nonveg'] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const DISH_CATEGORIES = ['dessert', 'meal', 'snack', 'light'] as const;
export type DishCategory = (typeof DISH_CATEGORIES)[number];

export const CANONICAL_ALLERGENS = [
  'dairy',
  'egg',
  'gluten',
  'peanut',
  'shellfish',
  'soy',
  'tree_nut',
] as const;
export type Allergen = (typeof CANONICAL_ALLERGENS)[number];

/**
 * Hand-tagged mapping for all 46 base dish names in twiggy_genie_v1.
 * The dataset has no category column, so we assign one explicitly here.
 */
export const BASE_DISH_CATEGORIES: Record<string, DishCategory> = {
  // Desserts (5)
  'Chocolate Brownie': 'dessert',
  'Fruit Custard': 'dessert',
  'Gulab Jamun': 'dessert',
  'Peanut Chikki': 'dessert',
  Rasmalai: 'dessert',

  // Light meals / salads / bowls (7)
  'Grilled Chicken Bowl': 'light',
  'Idli Sambar': 'light',
  'Millet Khichdi': 'light',
  'Paneer Tikka Salad': 'light',
  'Quinoa Salad': 'light',
  'Rava Upma': 'light',
  'Sprouts Chaat': 'light',

  // Snacks / street food / starters (7)
  'Bhel Puri': 'snack',
  'Chicken Kathi Roll': 'snack',
  Dabeli: 'snack',
  'Medu Vada': 'snack',
  'Pani Puri': 'snack',
  'Pav Bhaji': 'snack',
  'Vada Pav': 'snack',

  // Full meals (27)
  'Aloo Paratha': 'meal',
  'Butter Chicken': 'meal',
  'Chettinad Chicken': 'meal',
  'Chilli Paneer': 'meal',
  'Chole Bhature': 'meal',
  'Crab Masala': 'meal',
  'Dal Makhani': 'meal',
  'Egg Biryani': 'meal',
  'Egg Fried Rice': 'meal',
  'Fish Fry': 'meal',
  'Hyderabadi Chicken Biryani': 'meal',
  'Jeera Rice': 'meal',
  'Kadai Paneer': 'meal',
  'Kung Pao Chicken': 'meal',
  'Lemon Rice': 'meal',
  'Masala Dosa': 'meal',
  'Mutton Biryani': 'meal',
  'Mysore Masala Dosa': 'meal',
  'Paneer Biryani': 'meal',
  'Paneer Butter Masala': 'meal',
  'Prawn Curry': 'meal',
  'Rogan Josh': 'meal',
  'Schezwan Fried Rice': 'meal',
  'Veg Dum Biryani': 'meal',
  'Veg Hakka Noodles': 'meal',
  'Veg Manchurian': 'meal',
  'Veg Thali': 'meal',
};

const VARIANT_SUFFIX_RE = /\s*\((Regular|Special|Large|Combo|Coastal)\)\s*$/i;

/** Strips trailing variant labels such as `(Regular)` or `(Coastal)` to get the base dish name. */
export function extractBaseDishName(dishName: string): string {
  let base = dishName.trim();
  while (VARIANT_SUFFIX_RE.test(base)) {
    base = base.replace(VARIANT_SUFFIX_RE, '').trim();
  }
  return base;
}

/** Looks up the hand-tagged category for a dish name; throws if a new base dish is missing. */
export function getDishCategory(dishName: string): DishCategory {
  const base = extractBaseDishName(dishName);
  const category = BASE_DISH_CATEGORIES[base];
  if (!category) {
    throw new Error(`Missing category tag for base dish "${base}" (from "${dishName}")`);
  }
  return category;
}
