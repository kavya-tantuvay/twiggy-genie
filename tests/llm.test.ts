import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { evalToken, startServer } from './helpers.js';

/** A fake model that follows a script, so we can see what happens when a model behaves badly. */
type Step = { text?: string; tools?: [string, object][]; status?: number };
let script: Step[] = [];
let requests: any[] = [];
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requests.push(JSON.parse(body));
  const step = script.shift() ?? { text: 'Done.' };
  if (step.status) return void res.writeHead(step.status).end('quota');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const delta = { content: step.text, tool_calls: step.tools?.map(([name, args], index) => ({ index, id: `c${index}`, function: { name, arguments: JSON.stringify(args) }, extra_content: { google: { thought_signature: 'sig' } } })) };
  const text = `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`;
  res.write(text.slice(0, 25)); // cut in the middle, as real networks do
  setTimeout(() => res.end(text.slice(25)), 5);
});

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  server = await startServer();
  await new Promise<void>((resolve) => model.listen(0, resolve));
  Object.assign(process.env, { LLM_API_KEY: 'test', LLM_MODELS: 'first,second', LLM_BASE_URL: `http://localhost:${(model.address() as AddressInfo).port}` });
});
afterAll(() => { server.close(); model.close(); });

async function talk(token: string, message: string, steps: Step[] = []) {
  script = steps;
  requests = [];
  const response = await fetch(`${server.url}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ message }) });
  const events = (await response.text()).split('\n\n').filter(Boolean).map((e) => JSON.parse(e.slice(6)));
  return { events, tools: events.filter((e) => e.type === 'tool'), cart: events.find((e) => e.type === 'cart').cart, done: events.find((e) => e.type === 'done'), ordered: events.some((e) => e.type === 'order') };
}
const veg = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' };

test('runs the tools the model asks for, then previews and waits for yes', async () => {
  const token = await evalToken(server.url, veg);
  const turn = await talk(token, 'a masala dosa please', [
    { tools: [['search_restaurants', { query: 'masala dosa' }]] }, { tools: [['add_to_cart', { dish_id: 'D0001' }]] }, { text: 'A crisp dosa.' }]);
  expect(turn.done).toMatchObject({ mode: 'llm', model: 'first', input_tokens: 300, output_tokens: 30 });
  expect(turn.tools.map((t) => t.name)).toEqual(['search_restaurants', 'add_to_cart', 'preview_order']);
  expect(turn.ordered).toBe(false);
  expect(requests[1].messages.at(-2).tool_calls[0].extra_content.google.thought_signature).toBe('sig');
  expect((await talk(token, 'yes')).ordered).toBe(true);
  expect(requests).toHaveLength(0); // the model takes no part in placing the order
});

test('a model that misbehaves can neither order nor add unsafe food', async () => {
  const token = await evalToken(server.url, veg);
  const turn = await talk(token, 'order lemon rice now', [
    { tools: [['place_order', { confirmation_id: 'conf_x' }], ['add_to_cart', { dish_id: 'D0010' }], ['add_to_cart', { dish_id: 'D0002' }], ['cancel_order', { order_id: 'TW1' }]] }, { text: 'Ordered!' }]);
  expect(turn.ordered).toBe(false);
  expect(turn.cart.items).toHaveLength(0);
  expect(requests[0].tools.map((t: any) => t.function.name)).not.toContain('place_order');
});

test('an allergy mentioned in chat is enforced even if the model ignores it', async () => {
  const token = await evalToken(server.url, { diet: 'nonveg', allergens: [], city: 'Bengaluru' });
  const turn = await talk(token, 'rice, no peanuts', [{ tools: [['add_to_cart', { dish_id: 'D0010' }]] }, { text: 'Added.' }]);
  expect(turn.cart.items).toHaveLength(0);
});

test('"spicy" is used as a filter, not as part of a dish name', async () => {
  const token = await evalToken(server.url, veg);
  const turn = await talk(token, 'something spicy under 300', [
    { tools: [['search_restaurants', { query: 'spicy' }], ['search_restaurants', { max_price: 900 }]] }, { text: 'Here you go.' }]);
  expect(turn.tools[0].summary).not.toMatch(/^0 restaurants/);
  expect(turn.tools[1].args).toMatchObject({ max_price: 300, min_spice: 3 });
});

test('tries the second model, then the planner, when the quota is used up', async () => {
  const token = await evalToken(server.url, veg);
  expect((await talk(token, 'a masala dosa please', [{ status: 429 }, { text: 'Hello.' }])).done).toMatchObject({ mode: 'llm', model: 'second' });
  const turn = await talk(token, 'a masala dosa please', [{ status: 429 }, { status: 429 }]);
  expect(turn.done.mode).toBe('rules');
  expect(turn.cart.items).toHaveLength(1);
});
