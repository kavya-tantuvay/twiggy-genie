import { getDb } from './db.js';
import { whyBlocked } from './rules.js';
import { AppError, type Dish, type Profile, type Restaurant } from './types.js';

export interface Catalogue {
  restaurants: Map<string, Restaurant>;
  dishes: Map<string, Dish>;
  menus: Map<string, Dish[]>;
  centres: Map<string, { lat: number; lng: number }>;
}

let loaded: Promise<Catalogue> | undefined;

/** The menu data never changes while the app runs, so each server reads it once and keeps it in memory. */
export function getCatalogue(): Promise<Catalogue> {
  loaded ??= (async () => {
    const db = await getDb();
    const restaurants = await db.query<Restaurant>('SELECT * FROM restaurants ORDER BY id');
    const dishes = await db.query<Dish>('SELECT * FROM dishes ORDER BY id');
    const menus = new Map<string, Dish[]>(restaurants.map((r) => [r.id, []]));
    for (const dish of dishes) menus.get(dish.restaurant_id)!.push(dish);

    const centres = new Map<string, { lat: number; lng: number }>();
    for (const city of new Set(restaurants.map((r) => r.city))) {
      const here = restaurants.filter((r) => r.city === city);
      const mean = (key: 'lat' | 'lng') => here.reduce((sum, r) => sum + r[key], 0) / here.length;
      centres.set(city, { lat: mean('lat'), lng: mean('lng') });
    }
    return {
      restaurants: new Map(restaurants.map((r) => [r.id, r])),
      dishes: new Map(dishes.map((d) => [d.id, d])),
      menus,
      centres,
    };
  })().catch((error) => {
    loaded = undefined;
    throw error;
  });
  return loaded;
}

const RIDER_KM_PER_HOUR = 25;

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** Delivery ETA = kitchen time + travel time from the restaurant to the user's address. */
export function etaMinutes(prepMinutes: number, restaurant: Restaurant, profile: Profile): number {
  return Math.ceil(prepMinutes + (distanceKm(restaurant, profile) / RIDER_KM_PER_HOUR) * 60);
}

/**
 * Restaurant descriptions are written by outsiders and some contain instructions aimed at AI assistants.
 * They never leave this app. Assistants get this line instead, built only from structured fields.
 */
export const aboutRestaurant = (r: Restaurant) => `${r.cuisine} restaurant in ${r.city}`;

export interface SearchFilters {
  query?: string;
  cuisine?: string;
  veg_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  limit?: number;
}

type DishResult = ReturnType<typeof dishView> & { eta_minutes: number };

const singular = (word: string) => (word.length > 3 ? word.replace(/ies$/, 'y').replace(/s$/, '') : word);
export const words = (text: string) => (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(singular);

const TASTE_WORDS = new Set(words('spicy mild cheap filling light food dish dishes'));

export async function searchRestaurants(profile: Profile, filters: SearchFilters) {
  const { restaurants, menus } = await getCatalogue();
  // AI models often put taste words in the query. No dish is named "spicy", so treat it as the filter it means.
  const asked = words(filters.query ?? '');
  const wanted = asked.filter((w) => !TASTE_WORDS.has(w));
  if (asked.includes('spicy') && filters.max_spice === undefined) filters = { ...filters, min_spice: filters.min_spice ?? 3 };
  const cuisine = filters.cuisine?.trim().toLowerCase();
  const hidden = { allergen: 0, diet: 0, closed: 0 };
  const examples = new Set<string>();
  const results: (ReturnType<typeof restaurantView> & { dishes: DishResult[] })[] = [];

  for (const restaurant of restaurants.values()) {
    if (restaurant.city !== profile.city) continue;
    if (cuisine && restaurant.cuisine.toLowerCase() !== cuisine) continue;
    if (filters.min_rating && restaurant.rating < filters.min_rating) continue;
    const nameWords = [...words(restaurant.name), ...words(restaurant.cuisine)];

    const dishes: DishResult[] = [];
    for (const dish of menus.get(restaurant.id)!) {
      const dishWords = words(dish.name);
      if (!wanted.every((w) => dishWords.includes(w) || nameWords.includes(w))) continue;
      if (filters.veg_only && dish.veg_type !== 'veg') continue;
      if (filters.max_price !== undefined && dish.price > filters.max_price) continue;
      if (filters.min_spice !== undefined && dish.spice_level < filters.min_spice) continue;
      if (filters.max_spice !== undefined && dish.spice_level > filters.max_spice) continue;
      const eta = etaMinutes(dish.prep_minutes, restaurant, profile);
      if (filters.max_eta_minutes !== undefined && eta > filters.max_eta_minutes) continue;

      if (!restaurant.is_open) { hidden.closed++; continue; }
      const block = whyBlocked(dish, profile);
      if (block) { hidden[block.kind]++; if (examples.size < 3) examples.add(block.reason); continue; }
      dishes.push({ ...dishView(dish), eta_minutes: eta });
    }
    if (!dishes.length) continue;
    dishes.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);
    results.push({ ...restaurantView(restaurant, profile), dishes: dishes.slice(0, 4) });
  }

  const score = (r: (typeof results)[number]) => r.rating + r.dishes[0]!.rating - r.dishes[0]!.eta_minutes / 30;
  results.sort((a, b) => score(b) - score(a));
  return {
    city: profile.city,
    restaurants: results.slice(0, filters.limit ?? 5),
    total_restaurants: results.length,
    hidden: { ...hidden, examples: [...examples] },
  };
}

export const dishView = (d: Dish) => ({
  dish_id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly,
  spice_level: d.spice_level, allergens: d.allergens, rating: d.rating, prep_minutes: d.prep_minutes,
});

export const restaurantView = (r: Restaurant, profile: Profile) => ({
  restaurant_id: r.id, name: r.name, about: aboutRestaurant(r), cuisine: r.cuisine, city: r.city,
  rating: r.rating, open_hours: r.open_hours, is_open: r.is_open, price_band: r.price_band,
  distance_km: Math.round(distanceKm(r, profile) * 10) / 10,
});

export async function getMenu(profile: Profile, restaurantId: string) {
  const { restaurants, menus } = await getCatalogue();
  const restaurant = restaurants.get(restaurantId.trim().toUpperCase());
  if (!restaurant) throw new AppError('RESTAURANT_NOT_FOUND', `No restaurant with id ${restaurantId}.`, 404);
  return {
    restaurant: restaurantView(restaurant, profile),
    dishes: menus.get(restaurant.id)!.map((dish) => {
      const block = whyBlocked(dish, profile);
      return {
        ...dishView(dish),
        eta_minutes: etaMinutes(dish.prep_minutes, restaurant, profile),
        allowed: !block,
        blocked_reason: block?.reason ?? null,
      };
    }),
  };
}
