import { z } from 'zod';
import { changeCart, readCart } from './cart.js';
import { getMenu, searchRestaurants } from './catalogue.js';
import { cancelOrder, placeOrder, previewOrder, STATUSES, trackOrder } from './orders.js';
import type { User } from './types.js';

/** The 8 tools. Their names are fixed by the brief. Genie and outside assistants use exactly the same ones. */

const dish = {
  dish_id: z.string(), name: z.string(), price: z.number().describe('Rupees'), veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(), spice_level: z.number().describe('0 (none) to 5 (very hot)'), allergens: z.array(z.string()),
  rating: z.number(), prep_minutes: z.number(), eta_minutes: z.number().describe('Cooking plus delivery time'),
};
const restaurant = {
  restaurant_id: z.string(), name: z.string(), about: z.string(), cuisine: z.string(), city: z.string(), rating: z.number(),
  open_hours: z.string(), is_open: z.boolean(), price_band: z.number(), distance_km: z.number(),
};
const line = z.object({
  dish_id: z.string(), name: z.string(), quantity: z.number(), price: z.number(), line_total: z.number(), spice_level: z.number(),
});
const cart = {
  restaurant_id: z.string().nullable(), restaurant_name: z.string().nullable(), items: z.array(line),
  total: z.number().describe('Rupees. There are no extra fees.'), eta_minutes: z.number().nullable(), warnings: z.array(z.string()),
};
const order = {
  order_id: z.string(), status: z.enum(STATUSES), restaurant_name: z.string(), items: z.array(line), total: z.number(),
  address: z.string(), eta_minutes: z.number(), placed_at: z.string(),
};

interface Tool<I extends z.ZodRawShape = z.ZodRawShape> {
  description: string;
  input: I;
  output: z.ZodRawShape;
  readOnly?: boolean;
  destructive?: boolean;
  run(user: User, args: z.infer<z.ZodObject<I>>): Promise<object>;
}
const tool = <I extends z.ZodRawShape>(t: Tool<I>) => t as unknown as Tool;

export const TOOLS: Record<string, Tool> = {
  search_restaurants: tool({
    description:
      "Find dishes the user can safely eat, grouped by restaurant, in the user's city. Dishes that break the user's diet or contain their allergens are already left out; `hidden` counts them so you can explain an empty result.",
    input: {
      query: z.string().max(100).optional().describe('Dish or restaurant words, e.g. "paneer biryani". Leave out words like spicy or cheap and use the filters.'),
      cuisine: z.enum(['South Indian', 'North Indian', 'Chinese', 'Street Food', 'Healthy', 'Seafood', 'Biryani', 'Desserts']).optional(),
      veg_only: z.boolean().optional(),
      max_price: z.number().positive().optional().describe('Highest price of one dish in rupees'),
      min_rating: z.number().min(0).max(5).optional().describe('Lowest restaurant rating'),
      max_eta_minutes: z.number().positive().optional(),
      min_spice: z.number().min(0).max(5).optional().describe('Use 3 for "spicy"'),
      max_spice: z.number().min(0).max(5).optional().describe('Use 1 for "mild"'),
      limit: z.number().int().min(1).max(20).optional(),
    },
    output: {
      city: z.string(), restaurants: z.array(z.object({ ...restaurant, dishes: z.array(z.object(dish)) })), total_restaurants: z.number(),
      hidden: z.object({ allergen: z.number(), diet: z.number(), closed: z.number(), examples: z.array(z.string()) }),
    },
    readOnly: true,
    run: (user, args) => searchRestaurants(user, args),
  }),
  get_menu: tool({
    description: 'Full menu of one restaurant. Dishes with allowed=false cannot be added for this user.',
    input: { restaurant_id: z.string().describe('For example R001') },
    output: {
      restaurant: z.object(restaurant),
      dishes: z.array(z.object({ ...dish, allowed: z.boolean(), blocked_reason: z.string().nullable() })),
    },
    readOnly: true,
    run: (user, args) => getMenu(user, args.restaurant_id),
  }),
  add_to_cart: tool({
    description:
      'Add a dish, or change or remove one with mode "set" (quantity 0 removes it). Unsafe dishes and closed restaurants are refused. One cart holds one restaurant.',
    input: {
      dish_id: z.string().describe('For example D0001'),
      quantity: z.number().int().min(0).max(50).default(1),
      mode: z.enum(['add', 'set']).default('add'),
      replace_cart: z.boolean().default(false).describe('Empty a cart from another restaurant first'),
    },
    output: cart,
    run: (user, args) => changeCart(user, args),
  }),
  view_cart: tool({
    description: 'Show the current cart.', input: {}, output: cart, readOnly: true, run: (user) => readCart(user),
  }),
  preview_order: tool({
    description:
      'Check the cart and get a confirmation_id, valid for 10 minutes. Show the user the items, total, address and ETA, and wait for a clear yes before place_order.',
    input: { max_total: z.number().positive().optional().describe('The spending limit the user stated, if any. A higher total is refused.') },
    output: { ...cart, address: z.string(), confirmation_id: z.string(), expires_at: z.string(), needs_second_confirmation: z.boolean() },
    run: (user, args) => previewOrder(user, args.max_total),
  }),
  place_order: tool({
    description:
      'Place the previewed order. Only call this after the user has seen the preview and said yes. Above ₹2000 the first call returns NEEDS_SECOND_CONFIRMATION with a new id: ask the user again, then call once more.',
    input: { confirmation_id: z.string() },
    output: {
      status: z.enum(['PLACED', 'NEEDS_SECOND_CONFIRMATION']), order_id: z.string().nullable(), confirmation_id: z.string().nullable(),
      total: z.number(), eta_minutes: z.number().nullable(), message: z.string(),
    },
    destructive: true,
    run: (user, args) => placeOrder(user, args.confirmation_id),
  }),
  track_order: tool({
    description: 'Status of an order. Without an id it returns the latest one.',
    input: { order_id: z.string().optional() }, output: order, readOnly: true,
    run: (user, args) => trackOrder(user, args.order_id),
  }),
  cancel_order: tool({
    description: 'Cancel an order that is still PLACED or ACCEPTED. Only when the user asks.',
    input: { order_id: z.string() }, output: order, destructive: true,
    run: (user, args) => cancelOrder(user, args.order_id),
  }),
};
