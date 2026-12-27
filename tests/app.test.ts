import { afterAll, beforeAll, expect, test } from 'vitest';
import { evalToken, startServer } from './helpers.js';

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { server = await startServer(); });
afterAll(() => server.close());

const send = (path: string, method: string, body?: object, headers: Record<string, string> = {}) =>
  fetch(server.url + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });

/** Sends a chat message and collects the reply. */
async function talk(token: string, message: string) {
  const body = await (await send('/api/chat', 'POST', { message }, { Authorization: `Bearer ${token}` })).text();
  const events = body.split('\n\n').filter(Boolean).map((e) => JSON.parse(e.slice(6)));
  return { text: events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), events, body, cart: events.find((e) => e.type === 'cart')?.cart };
}

test('signs up, logs in, and rejects wrong passwords and repeated emails', async () => {
  const account = { name: 'Asha', email: 'Asha@example.com', password: 'long-password', diet: 'veg', city: 'Pune' };
  const created = await send('/api/auth/signup', 'POST', account);
  expect(created.status).toBe(200);
  const cookie = created.headers.get('set-cookie')!;
  expect(cookie).toMatch(/HttpOnly/);
  const me = await (await send('/api/me', 'GET', undefined, { Cookie: cookie.split(';')[0]! })).json();
  expect(me.user).toMatchObject({ name: 'Asha', diet: 'veg', city: 'Pune' });
  expect(JSON.stringify(me)).not.toMatch(/password/);
  expect((await send('/api/auth/signup', 'POST', account)).status).toBe(409);
  expect((await send('/api/auth/login', 'POST', { email: 'asha@example.com', password: 'wrong-password' })).status).toBe(401);
  expect((await send('/api/auth/login', 'POST', { email: 'asha@example.com', password: 'long-password' })).status).toBe(200);
});

test("one user can't see another user's order", async () => {
  const [a, b] = await Promise.all([evalToken(server.url, { city: 'Bengaluru' }), evalToken(server.url, { city: 'Bengaluru' })]);
  await talk(a, 'masala dosa');
  const { events } = await talk(a, 'yes');
  const id = events.find((e) => e.type === 'order').order_id;
  expect((await send(`/api/orders/${id}`, 'GET', undefined, { Authorization: `Bearer ${a}` })).status).toBe(200);
  expect((await send(`/api/orders/${id}`, 'GET', undefined, { Authorization: `Bearer ${b}` })).status).toBe(404);
});

test('Genie edits the cart over several messages and orders only after yes', async () => {
  const token = await evalToken(server.url, { diet: 'veg', allergens: [], city: 'Bengaluru' });
  const first = await talk(token, 'something spicy under 300');
  expect(first.text).toMatch(/Reply yes/);
  expect(first.events.some((e) => e.type === 'order')).toBe(false);
  expect(first.body).not.toMatch(/conf_/); // the confirmation id never leaves the server
  expect((await talk(token, 'make it two')).cart.items[0].quantity).toBe(2);
  const before = (await talk(token, 'is it spicy?')).cart;
  const swapped = (await talk(token, 'swap it for something less spicy')).cart;
  expect(swapped.items[0].spice_level).toBeLessThan(before.items[0].spice_level);
  expect((await talk(token, 'yes')).events.some((e) => e.type === 'order')).toBe(true);
});

test('a yes that answers something else never places an order', async () => {
  const token = await evalToken(server.url, { diet: 'veg', allergens: [], city: 'Bengaluru' });
  await talk(token, 'masala dosa');
  await talk(token, 'is it spicy?');
  expect((await talk(token, 'yes')).events.some((e) => e.type === 'order')).toBe(false);
});

test('asks one question when the request is too vague', async () => {
  const token = await evalToken(server.url, { diet: 'veg', allergens: [], city: 'Delhi' });
  const { text, cart } = await talk(token, 'something nice');
  expect(text).toMatch(/\?/);
  expect(cart.items).toHaveLength(0);
});
