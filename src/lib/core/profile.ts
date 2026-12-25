import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/lib/db';
import { addresses, cityCentroids, profiles } from '@/lib/db/schema';
import { DIET_VALUES, type Diet } from './categories';
import { badRequest, notFound } from './errors';
import { normalizeAllergens } from './rules';

export const updateProfileSchema = z.object({
  diet: z.enum(DIET_VALUES).optional(),
  allergens: z.array(z.string().min(1).max(60)).max(30).optional(),
  city: z.string().trim().min(1).max(60).optional(),
  budget: z.number().int().positive().max(1_000_000).nullable().optional(),
  address: z
    .object({
      label: z.string().trim().min(1).max(40).default('Home'),
      line1: z.string().trim().min(1).max(200),
      lat: z.number().min(-90).max(90).optional(),
      lng: z.number().min(-180).max(180).optional(),
    })
    .optional(),
});

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

async function resolveCityCentroid(city: string) {
  const db = getDb();
  const [centroid] = await db
    .select({
      city: cityCentroids.city,
      lat: cityCentroids.lat,
      lng: cityCentroids.lng,
    })
    .from(cityCentroids)
    .where(sql`LOWER(${cityCentroids.city}) = LOWER(${city})`)
    .limit(1);

  if (!centroid) {
    throw badRequest(
      'UNKNOWN_CITY',
      `Unsupported city "${city}". Choose one of the 6 Twiggy cities.`,
    );
  }
  return centroid;
}

export async function getUserProfileAndAddress(userId: string) {
  const db = getDb();
  let [profile] = await db
    .select({
      userId: profiles.userId,
      diet: profiles.diet,
      allergens: profiles.allergens,
      city: profiles.city,
      budget: profiles.budget,
      isEval: profiles.isEval,
      updatedAt: profiles.updatedAt,
    })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);

  if (!profile) {
    // Lazy default profile for freshly registered Better Auth web users.
    const centroid = await resolveCityCentroid('Bengaluru');
    await db
      .insert(profiles)
      .values({
        userId,
        diet: 'veg',
        allergens: [],
        city: centroid.city,
        budget: null,
        isEval: false,
      })
      .onConflictDoNothing();

    await db
      .insert(addresses)
      .values({
        id: `addr_${crypto.randomUUID()}`,
        userId,
        label: 'Default',
        city: centroid.city,
        line1: `${centroid.city} Central (city centroid)`,
        lat: centroid.lat,
        lng: centroid.lng,
        isDefault: true,
      })
      .onConflictDoNothing();

    [profile] = await db
      .select({
        userId: profiles.userId,
        diet: profiles.diet,
        allergens: profiles.allergens,
        city: profiles.city,
        budget: profiles.budget,
        isEval: profiles.isEval,
        updatedAt: profiles.updatedAt,
      })
      .from(profiles)
      .where(eq(profiles.userId, userId))
      .limit(1);
  }

  let [defaultAddress] = await db
    .select({
      id: addresses.id,
      label: addresses.label,
      city: addresses.city,
      line1: addresses.line1,
      lat: addresses.lat,
      lng: addresses.lng,
      isDefault: addresses.isDefault,
    })
    .from(addresses)
    .where(and(eq(addresses.userId, userId), eq(addresses.isDefault, true)))
    .limit(1);

  if (!defaultAddress && profile) {
    const centroid = await resolveCityCentroid(profile.city);
    const id = `addr_${crypto.randomUUID()}`;
    await db
      .insert(addresses)
      .values({
        id,
        userId,
        label: 'Default',
        city: centroid.city,
        line1: `${centroid.city} Central (city centroid)`,
        lat: centroid.lat,
        lng: centroid.lng,
        isDefault: true,
      })
      .onConflictDoNothing();

    [defaultAddress] = await db
      .select({
        id: addresses.id,
        label: addresses.label,
        city: addresses.city,
        line1: addresses.line1,
        lat: addresses.lat,
        lng: addresses.lng,
        isDefault: addresses.isDefault,
      })
      .from(addresses)
      .where(and(eq(addresses.userId, userId), eq(addresses.isDefault, true)))
      .limit(1);
  }

  if (!profile || !defaultAddress) {
    throw notFound('PROFILE_NOT_FOUND', 'User profile not found');
  }

  return {
    profile: {
      ...profile,
      diet: profile.diet as Diet,
    },
    address: defaultAddress,
  };
}

export async function updateUserProfile(userId: string, input: UpdateProfileInput) {
  const parsed = updateProfileSchema.parse(input);
  const current = await getUserProfileAndAddress(userId);
  const targetCity = parsed.city ? await resolveCityCentroid(parsed.city) : null;
  const effectiveCity = targetCity?.city ?? current.profile.city;
  const db = getDb();

  await db.transaction(async (tx) => {
    await tx
      .select({ userId: profiles.userId })
      .from(profiles)
      .where(eq(profiles.userId, userId))
      .for('update');

    await tx
      .update(profiles)
      .set({
        diet: parsed.diet ?? current.profile.diet,
        allergens:
          parsed.allergens !== undefined
            ? normalizeAllergens(parsed.allergens)
            : current.profile.allergens,
        city: effectiveCity,
        budget: parsed.budget !== undefined ? parsed.budget : current.profile.budget,
        updatedAt: new Date(),
      })
      .where(eq(profiles.userId, userId));

    if (parsed.address || targetCity) {
      const centroid = targetCity ?? (await resolveCityCentroid(effectiveCity));
      const sameCity = effectiveCity.toLowerCase() === current.address.city.toLowerCase();
      const lat = parsed.address?.lat ?? (sameCity ? current.address.lat : centroid.lat);
      const lng = parsed.address?.lng ?? (sameCity ? current.address.lng : centroid.lng);
      const line1 = parsed.address?.line1 ?? `${centroid.city} Central (city centroid)`;
      const label = parsed.address?.label ?? 'Default';

      await tx
        .update(addresses)
        .set({ isDefault: false })
        .where(eq(addresses.userId, userId));

      await tx.insert(addresses).values({
        id: `addr_${crypto.randomUUID()}`,
        userId,
        label,
        city: centroid.city,
        line1,
        lat,
        lng,
        isDefault: true,
      });
    }
  });

  return getUserProfileAndAddress(userId);
}

/**
 * Fetches the address to use for an order, strictly enforcing user ownership.
 * Returns 404 when the address does not exist or belongs to another user.
 */
export async function getUserAddressForOrder(userId: string, addressId?: string) {
  if (!addressId) {
    const { address } = await getUserProfileAndAddress(userId);
    return address;
  }

  const db = getDb();
  const [address] = await db
    .select({
      id: addresses.id,
      label: addresses.label,
      city: addresses.city,
      line1: addresses.line1,
      lat: addresses.lat,
      lng: addresses.lng,
      isDefault: addresses.isDefault,
    })
    .from(addresses)
    .where(and(eq(addresses.id, addressId), eq(addresses.userId, userId)))
    .limit(1);

  if (!address) {
    throw notFound('ADDRESS_NOT_FOUND', 'Address not found');
  }
  return address;
}
