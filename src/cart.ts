import { etaMinutes, getCatalogue } from './catalogue.js';
import { getDb, type Db } from './db.js';
import { SECOND_CONFIRMATION_ABOVE, whyBlocked } from './rules.js';
import { AppError, type User } from './types.js';

const MAX_QUANTITY = 50;

export interface CartLine {
  dish_id: string; name: string; quantity: number; price: number; line_total: number; spice_level: number;
}
export interface Cart {
  restaurant_id: string | null;
  restaurant_name: string | null;
  items: CartLine[];
  total: number;
  eta_minutes: number | null;
  warnings: string[];
}

/** Creates the cart row if needed and locks it, so two requests cannot change the same cart at once. */
export async function lockCart(tx: Db, userId: string) {
  await tx.query('INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  const [row] = await tx.query<{ restaurant_id: string | null; version: number }>(
    'SELECT restaurant_id, version FROM carts WHERE user_id = $1 FOR UPDATE', [userId]);
  return row!;
}

export async function readCart(user: User, db?: Db): Promise<Cart> {
  db ??= await getDb();
  const catalogue = await getCatalogue();
  const rows = await db.query<{ dish_id: string; quantity: number }>(
    'SELECT dish_id, quantity FROM cart_items WHERE user_id = $1 ORDER BY dish_id', [user.id]);
  const dishes = rows.map((r) => ({ dish: catalogue.dishes.get(r.dish_id)!, quantity: r.quantity }));
  const restaurant = dishes[0] ? catalogue.restaurants.get(dishes[0].dish.restaurant_id)! : null;
  const total = dishes.reduce((sum, { dish, quantity }) => sum + dish.price * quantity, 0);

  const warnings: string[] = [];
  if (restaurant && restaurant.city !== user.city) warnings.push(`${restaurant.name} is in ${restaurant.city} and does not deliver to ${user.city}.`);
  if (user.budget !== null && total > user.budget) warnings.push(`This is ₹${total - user.budget} over your usual budget of ₹${user.budget}.`);
  if (total > SECOND_CONFIRMATION_ABOVE) warnings.push(`Orders above ₹${SECOND_CONFIRMATION_ABOVE} need a second confirmation.`);

  return {
    restaurant_id: restaurant?.id ?? null,
    restaurant_name: restaurant?.name ?? null,
    items: dishes.map(({ dish, quantity }) => ({
      dish_id: dish.id, name: dish.name, quantity, price: dish.price,
      line_total: dish.price * quantity, spice_level: dish.spice_level,
    })),
    total,
    eta_minutes: restaurant ? etaMinutes(Math.max(...dishes.map((d) => d.dish.prep_minutes)), restaurant, user) : null,
    warnings,
  };
}

export interface CartChange {
  dish_id: string;
  quantity: number;
  /** "add" increases the quantity. "set" makes it exactly this number, and 0 removes the dish. */
  mode?: 'add' | 'set';
  /** Empty the cart first when it holds dishes from another restaurant. */
  replace_cart?: boolean;
}

export async function changeCart(user: User, change: CartChange): Promise<Cart> {
  const { dishes, restaurants } = await getCatalogue();
  const dish = dishes.get(change.dish_id.trim().toUpperCase());
  if (!dish) throw new AppError('DISH_NOT_FOUND', `No dish with id ${change.dish_id}.`, 404);
  const restaurant = restaurants.get(dish.restaurant_id)!;
  const removing = change.mode === 'set' && change.quantity === 0;

  if (!removing) {
    if (!restaurant.is_open) throw new AppError('RESTAURANT_CLOSED', `${restaurant.name} is closed and can't take orders.`, 409);
    const block = whyBlocked(dish, user);
    if (block) {
      const code = block.kind === 'allergen' ? 'ALLERGEN_BLOCKED' : 'DIET_BLOCKED';
      throw new AppError(code, `Not added: ${block.reason}. Please choose another dish.`, 409);
    }
    if (change.quantity < 1) throw new AppError('BAD_QUANTITY', 'Quantity must be at least 1.');
  }

  const db = await getDb();
  await db.transaction(async (tx) => {
    const cart = await lockCart(tx, user.id);
    const [other] = await tx.query<{ dish_id: string }>('SELECT dish_id FROM cart_items WHERE user_id = $1 LIMIT 1', [user.id]);
    if (!removing && other && cart.restaurant_id !== restaurant.id) {
      if (!change.replace_cart) {
        throw new AppError('DIFFERENT_RESTAURANT',
          `Your cart has dishes from ${restaurants.get(cart.restaurant_id!)?.name}. One order can use only one restaurant. Send replace_cart: true to start again.`, 409);
      }
      await tx.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    }
    if (removing) {
      await tx.query('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2', [user.id, dish.id]);
    } else {
      const [row] = await tx.query<{ quantity: number }>(
        `INSERT INTO cart_items (user_id, dish_id, quantity) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, dish_id) DO UPDATE
         SET quantity = CASE WHEN $4::boolean THEN $3 ELSE cart_items.quantity + $3 END RETURNING quantity`,
        [user.id, dish.id, change.quantity, change.mode === 'set']);
      if (row!.quantity > MAX_QUANTITY) throw new AppError('BAD_QUANTITY', `You can order at most ${MAX_QUANTITY} of one dish.`);
    }
    // Every change gets a new version. A confirmation made for an older version stops working.
    await tx.query('UPDATE carts SET restaurant_id = $2, version = version + 1 WHERE user_id = $1',
      [user.id, removing ? cart.restaurant_id : restaurant.id]);
  });
  return readCart(user);
}

export async function clearCart(user: User): Promise<Cart> {
  const db = await getDb();
  await db.transaction(async (tx) => {
    await lockCart(tx, user.id);
    await emptyCart(tx, user.id);
  });
  return readCart(user);
}

export async function emptyCart(tx: Db, userId: string) {
  await tx.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);
  await tx.query('UPDATE carts SET restaurant_id = NULL, version = version + 1 WHERE user_id = $1', [userId]);
}

/** The last gate. It checks every line again, because the profile may have changed after the dish was added. */
export async function assertOrderable(user: User, cart: Cart) {
  if (!cart.items.length) throw new AppError('CART_EMPTY', 'The cart is empty. Add a dish first.', 409);
  const { dishes, restaurants } = await getCatalogue();
  const restaurant = restaurants.get(cart.restaurant_id!)!;
  if (!restaurant.is_open) throw new AppError('RESTAURANT_CLOSED', `${restaurant.name} is closed and can't take orders.`, 409);
  if (restaurant.city !== user.city) {
    throw new AppError('OUTSIDE_CITY', `${restaurant.name} is in ${restaurant.city} and can't deliver to ${user.city}.`, 409);
  }
  for (const line of cart.items) {
    const block = whyBlocked(dishes.get(line.dish_id)!, user);
    if (block) throw new AppError(block.kind === 'allergen' ? 'ALLERGEN_BLOCKED' : 'DIET_BLOCKED', `Can't order: ${block.reason}. Remove it first.`, 409);
  }
}
