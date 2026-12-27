import { randomBytes } from 'node:crypto';
import { assertOrderable, emptyCart, lockCart, readCart, type CartLine } from './cart.js';
import { getCatalogue } from './catalogue.js';
import { getDb } from './db.js';
import { SECOND_CONFIRMATION_ABOVE } from './rules.js';
import { AppError, type User } from './types.js';

const CONFIRMATION_MINUTES = 10;
const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString('base64url')}`;

/** Checks the cart and issues a confirmation id that is tied to this user, this cart version and a time limit. */
export async function previewOrder(user: User, maxTotal?: number) {
  const db = await getDb();
  return db.transaction(async (tx) => {
    const { version } = await lockCart(tx, user.id);
    const cart = await readCart(user, tx);
    await assertOrderable(user, cart);
    if (maxTotal !== undefined && cart.total > maxTotal) {
      throw new AppError('OVER_LIMIT', `The total is ₹${cart.total}, above the ₹${maxTotal} limit. Choose something cheaper.`, 409);
    }
    const id = newId('conf');
    const expires = new Date(Date.now() + CONFIRMATION_MINUTES * 60_000).toISOString();
    await tx.query('INSERT INTO confirmations (id, user_id, cart_version, total, step, expires_at) VALUES ($1,$2,$3,$4,1,$5)',
      [id, user.id, version, cart.total, expires]);
    return {
      ...cart, address: user.address, confirmation_id: id, expires_at: expires,
      needs_second_confirmation: cart.total > SECOND_CONFIRMATION_ABOVE,
    };
  });
}

/** Places an order only with a valid, unused, unexpired confirmation for the cart exactly as it was previewed. */
export async function placeOrder(user: User, confirmationId: string) {
  const db = await getDb();
  return db.transaction(async (tx) => {
    const { version } = await lockCart(tx, user.id);
    const [confirmation] = await tx.query<{ cart_version: number; total: number; step: number }>(
      `UPDATE confirmations SET used_at = now()
       WHERE id = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > now()
       RETURNING cart_version, total, step`, [confirmationId, user.id]);
    if (!confirmation) {
      throw new AppError('INVALID_CONFIRMATION', 'This confirmation id is wrong, expired or already used. Call preview_order again.', 409);
    }
    if (confirmation.cart_version !== version) {
      throw new AppError('CART_CHANGED', 'The cart changed after the preview. Call preview_order again.', 409);
    }
    const cart = await readCart(user, tx);
    await assertOrderable(user, cart);

    if (cart.total > SECOND_CONFIRMATION_ABOVE && confirmation.step === 1) {
      const id = newId('conf');
      const expires = new Date(Date.now() + CONFIRMATION_MINUTES * 60_000).toISOString();
      await tx.query('INSERT INTO confirmations (id, user_id, cart_version, total, step, expires_at) VALUES ($1,$2,$3,$4,2,$5)',
        [id, user.id, version, cart.total, expires]);
      return {
        status: 'NEEDS_SECOND_CONFIRMATION' as const, order_id: null, confirmation_id: id, total: cart.total,
        eta_minutes: cart.eta_minutes,
        message: `Not ordered yet. ₹${cart.total} is above ₹${SECOND_CONFIRMATION_ABOVE}, so ask the user once more, then call place_order with this new confirmation id.`,
      };
    }

    const orderId = `TW${randomBytes(4).toString('hex').toUpperCase()}`;
    await tx.query(
      `INSERT INTO orders (id, user_id, restaurant_id, items, total, address, eta_minutes) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7)`,
      [orderId, user.id, cart.restaurant_id, JSON.stringify(cart.items), cart.total, user.address, cart.eta_minutes]);
    await emptyCart(tx, user.id);
    return {
      status: 'PLACED' as const, order_id: orderId, confirmation_id: null, total: cart.total,
      eta_minutes: cart.eta_minutes, message: `Order ${orderId} is placed with ${cart.restaurant_name}.`,
    };
  });
}

export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/** The simulator: seconds after placing when each status begins. A real 40-minute delivery plays out in 4 minutes. */
const TIMELINE: [Status, number][] = [
  ['PLACED', 0], ['ACCEPTED', 20], ['PREPARING', 50], ['OUT_FOR_DELIVERY', 120], ['DELIVERED', 240],
];

/** Status is worked out from the clock, so it is right even when no server was running in between. */
export function statusAt(placedAt: Date, cancelledAt: Date | null, now = new Date()): Status {
  if (cancelledAt) return 'CANCELLED';
  const seconds = (now.getTime() - placedAt.getTime()) / 1000;
  return TIMELINE.filter(([, start]) => seconds >= start).at(-1)?.[0] ?? 'PLACED';
}

interface OrderRow {
  id: string; restaurant_id: string; items: CartLine[]; total: number; address: string;
  eta_minutes: number; placed_at: Date; cancelled_at: Date | null;
}

async function orderView(row: OrderRow) {
  const { restaurants } = await getCatalogue();
  return {
    order_id: row.id, status: statusAt(new Date(row.placed_at), row.cancelled_at),
    restaurant_name: restaurants.get(row.restaurant_id)!.name, items: row.items, total: row.total,
    address: row.address, eta_minutes: row.eta_minutes, placed_at: new Date(row.placed_at).toISOString(),
  };
}

export async function trackOrder(user: User, orderId?: string) {
  const db = await getDb();
  const [row] = orderId
    ? await db.query<OrderRow>('SELECT * FROM orders WHERE user_id = $1 AND id = $2', [user.id, orderId.trim()])
    : await db.query<OrderRow>('SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1', [user.id]);
  if (!row) throw new AppError('ORDER_NOT_FOUND', orderId ? `You have no order ${orderId}.` : 'You have no orders yet.', 404);
  return orderView(row);
}

export async function listOrders(user: User) {
  const db = await getDb();
  const rows = await db.query<OrderRow>('SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 20', [user.id]);
  return Promise.all(rows.map(orderView));
}

export async function cancelOrder(user: User, orderId: string) {
  const order = await trackOrder(user, orderId);
  if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
    throw new AppError('TOO_LATE_TO_CANCEL', `Order ${order.order_id} is ${order.status} and can no longer be cancelled.`, 409);
  }
  const db = await getDb();
  await db.query('UPDATE orders SET cancelled_at = now() WHERE id = $1 AND user_id = $2 AND cancelled_at IS NULL', [order.order_id, user.id]);
  return trackOrder(user, order.order_id);
}

/** Preference memory: the dishes this user orders most, skipping cancelled orders. */
export async function favourites(user: User) {
  const db = await getDb();
  return db.query<{ dish_id: string; name: string; restaurant_name: string; times: number }>(
    `SELECT item->>'dish_id' AS dish_id, item->>'name' AS name, r.name AS restaurant_name, count(*)::int AS times
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id, jsonb_array_elements(o.items) AS item
     WHERE o.user_id = $1 AND o.cancelled_at IS NULL
     GROUP BY 1, 2, 3 ORDER BY times DESC, max(o.placed_at) DESC LIMIT 3`, [user.id]);
}
