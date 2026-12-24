import { getRequestUser } from '@/lib/core/auth';
import { searchRestaurants, searchRestaurantsSchema } from '@/lib/core/catalogue';
import { badRequest } from '@/lib/core/errors';
import {
  errorJsonNoStore,
  jsonNoStore,
  parseQueryBoolean,
  parseQueryNumber,
} from '@/lib/core/http';

export async function GET(request: Request) {
  try {
    const { userId } = await getRequestUser(request);
    const url = new URL(request.url);
    const sp = url.searchParams;

    const excludeAllergensRaw = sp.get('excludeAllergens');
    const excludeAllergens = excludeAllergensRaw
      ? excludeAllergensRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

    const parsed = searchRestaurantsSchema.safeParse({
      query: sp.get('q') ?? undefined,
      cuisine: sp.get('cuisine') ?? undefined,
      city: sp.get('city') ?? undefined,
      maxPrice: parseQueryNumber(sp.get('maxPrice')),
      minRating: parseQueryNumber(sp.get('minRating')),
      maxEtaMinutes: parseQueryNumber(sp.get('maxEta')),
      spiceMin: parseQueryNumber(sp.get('spiceMin')),
      spiceMax: parseQueryNumber(sp.get('spiceMax')),
      category: sp.get('category') ?? undefined,
      excludeAllergens,
      includeClosed: parseQueryBoolean(sp.get('includeClosed')),
      limit: parseQueryNumber(sp.get('limit')) ?? 5,
      dishesPerRestaurant: parseQueryNumber(sp.get('dishesPerRestaurant')) ?? 4,
    });

    if (!parsed.success) {
      throw badRequest('INVALID_INPUT', 'Invalid search query parameters.', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const result = await searchRestaurants(userId, parsed.data);
    return jsonNoStore(result);
  } catch (error) {
    return errorJsonNoStore(error);
  }
}
