import type { Cart } from './cart.js';
import { words, type Catalogue, type searchRestaurants, type SearchFilters } from './catalogue.js';
import type { Understanding } from './understand.js';

type SearchResult = Awaited<ReturnType<typeof searchRestaurants>>;
export type ToolResult = { ok: true; data: any } | { ok: false; code: string; message: string };
export type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

interface Context {
  u: Understanding;
  cart: Cart;
  catalogue: Catalogue;
  favourites: { dish_id: string; name: string; restaurant_name: string }[];
  budget: number | null;
  call: CallTool;
}

/**
 * Genie without an AI model. It follows fixed steps with the same tools, so ordering keeps working when the
 * free model quota runs out. It returns the reply. The agent adds the preview and the question "shall I order?".
 */
export async function plan(ctx: Context): Promise<string> {
  const { u, cart, call } = ctx;
  switch (u.action) {
    case 'track': {
      const r = await call('track_order', {});
      return r.ok ? `Order ${r.data.order_id} from ${r.data.restaurant_name} is ${readable(r.data.status)}.` : r.message;
    }
    case 'cancel': {
      const latest = await call('track_order', {});
      if (!latest.ok) return latest.message;
      const r = await call('cancel_order', { order_id: latest.data.order_id });
      return r.ok ? `Order ${r.data.order_id} is cancelled.` : r.message;
    }
    case 'show_cart':
      return cart.items.length ? `Your cart has ${list(cart)}.` : 'Your cart is empty.';
    case 'ask_about_cart':
      return cart.items.map((i) => `${i.name} has spice level ${i.spice_level} out of 5 and contains ${ctx.catalogue.dishes.get(i.dish_id)!.allergens.join(', ').replace(/_/g, ' ') || 'none of the allergens we track'}.`).join(' ');
    case 'clear':
      for (const item of cart.items) await call('add_to_cart', { dish_id: item.dish_id, quantity: 0, mode: 'set' });
      return 'Your cart is empty now. What would you like instead?';
    case 'set_quantity':
    case 'remove': {
      const item = findInCart(ctx);
      if (!item) return `Which one do you mean? Your cart has ${list(cart)}.`;
      const quantity = u.action === 'remove' ? 0 : u.quantity!;
      const r = await call('add_to_cart', { dish_id: item.dish_id, quantity, mode: 'set' });
      if (!r.ok) return r.message;
      return quantity ? `Done, ${quantity} × ${item.name}.` : `I removed ${item.name}.`;
    }
    case 'swap':
      return swap(ctx);
    case 'usual': {
      const usual = ctx.favourites[0];
      if (!usual) return "You haven't ordered anything yet, so I don't know your usual. What would you like?";
      const r = await call('add_to_cart', { dish_id: usual.dish_id, quantity: u.quantity ?? 1, mode: 'set', replace_cart: true });
      return r.ok ? `Your usual ${usual.name} from ${usual.restaurant_name}.` : r.message;
    }
    default:
      return order(ctx);
  }
}

async function order({ u, call, cart, budget }: Context): Promise<string> {
  const quantity = u.quantity ?? 1;
  const filters: SearchFilters = {
    cuisine: u.cuisine, min_spice: u.minSpice, max_spice: u.maxSpice, max_eta_minutes: u.maxEta,
    max_price: u.maxTotal || budget ? Math.floor((u.maxTotal ?? budget!) / quantity) : undefined,
  };
  const dishQuery = u.dishWords.join(' ');
  const query = [dishQuery, u.restaurant].filter(Boolean).join(' ') || undefined;
  if (dishQuery) delete filters.cuisine; // the dish name is more exact than the cuisine

  const first = await call('search_restaurants', { ...filters, query });
  if (!first.ok) return first.message;
  let found = first.data as SearchResult;
  let note = '';

  if (!found.restaurants.length) {
    const asked = query ?? u.cuisine ?? 'that';
    const { allergen, diet, examples } = { ...found.hidden, examples: found.hidden.examples };
    if (allergen || diet) {
      // The user asked for something unsafe for them. Explain and offer, but do not pick for them.
      return `I can't add ${asked} for you: ${examples[0]}.${await alternatives(u, call)}`;
    }
    // Nothing matches. Drop one detail at a time, and say so.
    if (!u.maxTotal) delete filters.max_price; // the usual budget is a preference, a stated limit is not
    const attempts: [SearchFilters, string][] = [
      ...(budget && !u.maxTotal ? [[{ ...filters, query }, 'This is above your usual budget.'] as [SearchFilters, string]] : []),
      ...(u.restaurant ? [[{ ...filters, query: dishQuery || undefined }, `I couldn't find "${u.restaurant}" in ${found.city}.`] as [SearchFilters, string]] : []),
      ...u.dishWords.map((w) => [{ ...filters, query: w }, `No ${dishQuery} near you in ${found.city}, so here is the closest match.`] as [SearchFilters, string]),
      ...(u.maxEta ? [[{ ...filters, query, max_eta_minutes: undefined }, `Nothing arrives within ${u.maxEta} minutes, so this one takes a little longer.`] as [SearchFilters, string]] : []),
    ];
    for (const [relaxed, explanation] of attempts) {
      const r = await call('search_restaurants', { ...relaxed });
      if (r.ok && r.data.restaurants.length) { found = r.data; note = `${explanation} `; break; }
    }
    if (!found.restaurants.length) return `I couldn't find any ${asked.toLowerCase()} option that fits in ${found.city}.${await alternatives(u, call)}`;
  }

  const restaurant = found.restaurants[0]!;
  const dish = restaurant.dishes[0]!;
  // A different dish from the same restaurant joins the cart. Anything else starts a new one.
  const sameRestaurant = cart.restaurant_id === restaurant.restaurant_id;
  const r = await call('add_to_cart', { dish_id: dish.dish_id, quantity, replace_cart: !sameRestaurant });
  if (!r.ok) return r.message;
  return `${note}I picked ${quantity} × ${dish.name} from ${restaurant.name}, rated ${dish.rating}, spice ${dish.spice_level}/5.`;
}

/** Safe dishes within the user's limits, offered but not added. */
async function alternatives(u: Understanding, call: CallTool): Promise<string> {
  const r = await call('search_restaurants', { max_price: u.maxTotal, max_eta_minutes: u.maxEta, limit: 3 });
  const names = r.ok ? (r.data as SearchResult).restaurants.map((x) => `${x.dishes[0]!.name} (₹${x.dishes[0]!.price}, ${x.name})`) : [];
  return names.length ? ` Safe options near you: ${names.join('; ')}. Would you like one of these?` : ' Could you try another dish or a higher limit?';
}

async function swap({ u, cart, call, catalogue }: Context): Promise<string> {
  const item = findInCart({ u, cart } as Context) ?? cart.items[0];
  if (!item) return 'Your cart is empty. What would you like?';
  const old = catalogue.dishes.get(item.dish_id)!;
  // Words that are not in the old dish describe the new one: "swap the paneer for dal".
  const query = u.dishWords.filter((w) => !words(old.name).includes(w)).join(' ') || undefined;
  const wantsMilder = u.maxSpice !== undefined;
  const filters: SearchFilters = { query, max_price: u.maxTotal, max_spice: wantsMilder ? Math.max(0, old.spice_level - 1) : undefined, min_spice: u.minSpice, limit: 20 };
  const r = await call('search_restaurants', { ...filters });
  if (!r.ok) return r.message;
  const { restaurants } = r.data as SearchResult;
  const differentName = (d: { name: string }) => d.name.split(' (')[0] !== old.name.split(' (')[0];
  const here = restaurants.find((x) => x.restaurant_id === cart.restaurant_id);
  const choice = [here, ...restaurants].flatMap((x) => (x ? x.dishes.filter(differentName).map((d) => ({ restaurant: x, dish: d })) : []))[0];
  if (!choice) return `I couldn't find a good swap for ${item.name}. What should I look for?`;

  const stays = choice.restaurant.restaurant_id === cart.restaurant_id;
  if (stays) await call('add_to_cart', { dish_id: item.dish_id, quantity: 0, mode: 'set' });
  const added = await call('add_to_cart', { dish_id: choice.dish.dish_id, quantity: item.quantity, mode: 'set', replace_cart: !stays });
  if (!added.ok) return added.message;
  return `Swapped ${item.name} for ${choice.dish.name} from ${choice.restaurant.name} (spice ${choice.dish.spice_level}/5 instead of ${old.spice_level}/5).`;
}

/** The cart line the user means: the one that shares a word with the message, or the only one. */
function findInCart({ u, cart }: Pick<Context, 'u' | 'cart'>) {
  const named = cart.items.filter((i) => words(i.name).some((w) => u.dishWords.includes(w)));
  if (named.length === 1) return named[0];
  return cart.items.length === 1 ? cart.items[0] : undefined;
}

const list = (cart: Cart) => cart.items.map((i) => `${i.quantity} × ${i.name}`).join(', ');
const readable = (status: string) => status.toLowerCase().replace(/_/g, ' ');
