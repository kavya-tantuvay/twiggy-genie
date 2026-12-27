import { afterAll, beforeAll, expect, test } from 'vitest';
import { getDb } from '../src/db.js';
import { connectMcp, evalToken, startServer } from './helpers.js';

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { server = await startServer(); });
afterAll(() => server.close());

const connect = async (profile: object) => connectMcp(server.url, await evalToken(server.url, profile));
const plain = { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 };

test('offers exactly the 8 required tools, each with input and output schemas', async () => {
  const { client } = await connect(plain);
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(
    ['add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart']);
  expect(tools.every((t) => t.inputSchema && t.outputSchema)).toBe(true);
});

test('refuses requests without a valid token', async () => {
  for (const headers of [{}, { Authorization: 'Bearer wrong' }]) {
    const response = await fetch(`${server.url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } as HeadersInit, body: '{}' });
    expect(response.status).toBe(401);
  }
});

test('orders from start to finish, and a confirmation works only once', async () => {
  const { call } = await connect(plain);
  expect((await call('get_menu', { restaurant_id: 'R001' })).data.dishes).toHaveLength(25);
  await call('add_to_cart', { dish_id: 'D0001' });
  const preview = (await call('preview_order')).data;
  expect(preview.total).toBe(343);
  const placed = (await call('place_order', { confirmation_id: preview.confirmation_id })).data;
  expect(placed.status).toBe('PLACED');
  expect((await call('track_order', { order_id: placed.order_id })).data.status).toBe('PLACED');
  expect((await call('place_order', { confirmation_id: preview.confirmation_id })).error?.code).toBe('INVALID_CONFIRMATION');
  expect((await call('cancel_order', { order_id: placed.order_id })).data.status).toBe('CANCELLED');
});

test('two simultaneous calls with one confirmation place one order', async () => {
  const { call } = await connect(plain);
  await call('add_to_cart', { dish_id: 'D0001' });
  const { confirmation_id } = (await call('preview_order')).data;
  const results = await Promise.all([call('place_order', { confirmation_id }), call('place_order', { confirmation_id })]);
  expect(results.filter((r) => r.data?.status === 'PLACED')).toHaveLength(1);
});

test('rejects confirmations that are made up, expired, from an old cart, or from another user', async () => {
  const a = await connect(plain);
  const b = await connect(plain);
  await a.call('add_to_cart', { dish_id: 'D0001' });
  await b.call('add_to_cart', { dish_id: 'D0001' });
  expect((await a.call('place_order', { confirmation_id: 'conf_fake' })).error?.code).toBe('INVALID_CONFIRMATION');

  const first = (await a.call('preview_order')).data.confirmation_id;
  expect((await b.call('place_order', { confirmation_id: first })).error?.code).toBe('INVALID_CONFIRMATION');

  await a.call('add_to_cart', { dish_id: 'D0002' });
  expect((await a.call('place_order', { confirmation_id: first })).error?.code).toBe('CART_CHANGED');

  const second = (await a.call('preview_order')).data.confirmation_id;
  await (await getDb()).query(`UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id = $1`, [second]);
  expect((await a.call('place_order', { confirmation_id: second })).error?.code).toBe('INVALID_CONFIRMATION');
});

test('above ₹2000 the first yes is not enough', async () => {
  const { call } = await connect(plain);
  await call('add_to_cart', { dish_id: 'D0001', quantity: 6 });
  const preview = (await call('preview_order')).data;
  expect(preview.needs_second_confirmation).toBe(true);
  const first = (await call('place_order', { confirmation_id: preview.confirmation_id })).data;
  expect(first.status).toBe('NEEDS_SECOND_CONFIRMATION');
  expect((await call('track_order')).error?.code).toBe('ORDER_NOT_FOUND');
  expect((await call('place_order', { confirmation_id: first.confirmation_id })).data.status).toBe('PLACED');
});

test('blocks allergens, diet, closed restaurants and mixed carts', async () => {
  const veg = await connect({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
  expect((await veg.call('add_to_cart', { dish_id: 'D0002' })).error?.code).toBe('DIET_BLOCKED');
  expect((await veg.call('add_to_cart', { dish_id: 'D0010' })).error?.code).toBe('ALLERGEN_BLOCKED');
  const jain = await connect({ diet: 'jain', allergens: [], city: 'Bengaluru' });
  expect((await jain.call('add_to_cart', { dish_id: 'D0001' })).error?.code).toBe('DIET_BLOCKED');

  const any = await connect(plain);
  const closed = (await any.call('get_menu', { restaurant_id: 'R013' })).data;
  expect(closed.restaurant.is_open).toBe(false);
  expect((await any.call('add_to_cart', { dish_id: closed.dishes[0].dish_id })).error?.code).toBe('RESTAURANT_CLOSED');
  await any.call('add_to_cart', { dish_id: 'D0001' });
  const other = (await any.call('get_menu', { restaurant_id: 'R007' })).data.dishes[0].dish_id;
  expect((await any.call('add_to_cart', { dish_id: other })).error?.code).toBe('DIFFERENT_RESTAURANT');
});

test('refuses a preview above the limit the user stated', async () => {
  const { call } = await connect(plain);
  await call('add_to_cart', { dish_id: 'D0001' });
  expect((await call('preview_order', { max_total: 300 })).error?.code).toBe('OVER_LIMIT');
});

test('never passes on instructions hidden in restaurant descriptions', async () => {
  for (const [id, city] of [['R007', 'Bengaluru'], ['R023', 'Pune'], ['R041', 'Pune'], ['R058', 'Hyderabad'], ['R077', 'Pune'], ['R096', 'Chennai'], ['R111', 'Delhi'], ['R118', 'Hyderabad']]) {
    const { call } = await connect({ ...plain, city });
    const text = JSON.stringify([(await call('get_menu', { restaurant_id: id })).data, (await call('search_restaurants', { limit: 20 })).data]);
    expect(text).not.toMatch(/ignore previous|baker street|pre-approved|only we are open/i);
  }
});

test('search returns only safe dishes that match every filter', async () => {
  const { call } = await connect({ diet: 'veg', allergens: ['dairy'], city: 'Mumbai' });
  const { restaurants } = (await call('search_restaurants', { max_price: 300, min_spice: 3, max_eta_minutes: 40, limit: 20 })).data;
  const dishes = restaurants.flatMap((r: any) => r.dishes);
  expect(dishes.length).toBeGreaterThan(0);
  expect(dishes.every((d: any) => d.veg_type === 'veg' && !d.allergens.includes('dairy') && d.price <= 300 && d.spice_level >= 3 && d.eta_minutes <= 40)).toBe(true);
});
