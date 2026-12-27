import express, { type NextFunction, type Request, type Response } from 'express';
import { join } from 'node:path';
import { z } from 'zod';
import { chat, loadChat, resetChat, type GenieEvent } from './agent.js';
import { changeCart, clearCart, readCart } from './cart.js';
import { getCatalogue, getMenu, searchRestaurants } from './catalogue.js';
import { getDb } from './db.js';
import { llmConfigured } from './llm.js';
import { handleMcp } from './mcp.js';
import { cancelOrder, favourites, listOrders, placeOrder, previewOrder, trackOrder } from './orders.js';
import { ALLERGENS } from './rules.js';
import { AppError, type User } from './types.js';
import { checkLogin, createUser, issueToken, revokeToken, updateProfile, userForToken } from './users.js';

const COOKIE = 'twiggy_session';
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

const bearer = (req: Request) => req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
const cookie = (req: Request) => req.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`))?.[1];

async function requireUser(req: Request): Promise<User> {
  const user = await userForToken(bearer(req) ?? cookie(req));
  if (!user) throw new AppError('NOT_LOGGED_IN', 'Please log in first.', 401);
  return user;
}

async function startSession(res: Response, user: User) {
  const token = await issueToken(user, 'session');
  // JavaScript can't read this cookie, and other sites can't send it with their POST requests.
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: Boolean(process.env.VERCEL), maxAge: 7 * 24 * 3600_000, path: '/' });
  res.json({ user });
}

const profileFields = {
  diet: z.string().optional(),
  allergens: z.array(z.string()).max(20).optional(),
  city: z.string().optional(),
  address: z.string().max(300).optional(),
  lat: z.number().min(-90).max(90).nullish(),
  lng: z.number().min(-180).max(180).nullish(),
  budget: z.number().int().positive().max(100_000).nullish(),
};
const signupBody = z.object({ name: z.string().trim().min(1).max(80), email: z.email(), password: z.string().min(8).max(200), ...profileFields });
const loginBody = z.object({ email: z.string(), password: z.string() });
const cartBody = z.object({
  dish_id: z.string(), quantity: z.number().int().min(0).max(50).default(1),
  mode: z.enum(['add', 'set']).default('add'), replace_cart: z.boolean().default(false),
});
const numberParam = z.coerce.number().optional();
const searchQuery = z.object({
  query: z.string().optional(), cuisine: z.string().optional(), veg_only: z.stringbool().optional(), max_price: numberParam,
  min_rating: numberParam, max_eta_minutes: numberParam, min_spice: numberParam, max_spice: numberParam, limit: numberParam,
});

// ---- Accounts ----
app.post('/api/auth/signup', async (req, res) => startSession(res, await createUser('member', signupBody.parse(req.body))));
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = loginBody.parse(req.body);
  await startSession(res, await checkLogin(email, password));
});
app.post('/api/auth/guest', async (req, res) => startSession(res, await createUser('guest', z.object(profileFields).parse(req.body ?? {}))));
app.post('/api/auth/logout', async (req, res) => {
  const token = cookie(req);
  if (token) await revokeToken(token);
  res.clearCookie(COOKIE, { path: '/' }).json({ ok: true });
});
app.get('/api/me', async (req, res) => {
  const user = await requireUser(req);
  res.json({ user, favourites: await favourites(user) });
});
app.put('/api/me', async (req, res) => {
  const user = await requireUser(req);
  res.json({ user: await updateProfile(user, z.object(profileFields).parse(req.body)) });
});
app.post('/api/me/mcp-token', async (req, res) => res.json({ token: await issueToken(await requireUser(req), 'mcp') }));

/** Required by the contest: makes a fresh user with the given profile and returns an MCP token for it. */
app.post('/api/eval/token', async (req, res) => {
  const user = await createUser('eval', { name: 'Eval user', ...z.object(profileFields).parse(req.body ?? {}) });
  res.json({ token: await issueToken(user, 'eval') });
});

// ---- Food, cart and orders ----
app.get('/api/options', async (_req, res) => {
  const { centres } = await getCatalogue();
  res.json({ cities: [...centres.keys()].sort(), diets: ['veg', 'jain', 'eggetarian', 'nonveg'], allergens: ALLERGENS });
});
app.get('/api/restaurants', async (req, res) => res.json(await searchRestaurants(await requireUser(req), searchQuery.parse(req.query))));
app.get('/api/restaurants/:id/menu', async (req, res) => res.json(await getMenu(await requireUser(req), req.params.id)));
app.get('/api/cart', async (req, res) => res.json(await readCart(await requireUser(req))));
app.post('/api/cart/items', async (req, res) => res.json(await changeCart(await requireUser(req), cartBody.parse(req.body))));
app.delete('/api/cart', async (req, res) => res.json(await clearCart(await requireUser(req))));
app.post('/api/orders/preview', async (req, res) => res.json(await previewOrder(await requireUser(req))));
app.post('/api/orders', async (req, res) => {
  const { confirmation_id } = z.object({ confirmation_id: z.string() }).parse(req.body);
  res.json(await placeOrder(await requireUser(req), confirmation_id));
});
app.get('/api/orders', async (req, res) => res.json({ orders: await listOrders(await requireUser(req)) }));
app.get('/api/orders/:id', async (req, res) => res.json(await trackOrder(await requireUser(req), req.params.id)));
app.post('/api/orders/:id/cancel', async (req, res) => res.json(await cancelOrder(await requireUser(req), req.params.id)));

// ---- Server-sent events: live order status and the chat stream ----
function openStream(res: Response) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
  return (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`);
}

app.get('/api/orders/:id/stream', async (req, res) => {
  const user = await requireUser(req);
  const order = await trackOrder(user, req.params.id);
  const send = openStream(res);
  let last = '';
  let open = true;
  res.on('close', () => { open = false; });
  // Servers here may run for a limited time. The browser reconnects by itself until the order is finished.
  for (const end = Date.now() + 45_000; open && Date.now() < end; await new Promise((r) => setTimeout(r, 2000))) {
    const now = await trackOrder(user, order.order_id);
    if (now.status !== last) send({ order_id: now.order_id, status: (last = now.status) });
    if (now.status === 'DELIVERED' || now.status === 'CANCELLED') break;
  }
  res.end();
});

app.get('/api/chat', async (req, res) => {
  const state = await loadChat(await requireUser(req));
  res.json({ messages: state.messages, waiting_for_yes: Boolean(state.awaiting) });
});
app.delete('/api/chat', async (req, res) => {
  await resetChat(await requireUser(req));
  res.json({ ok: true });
});
app.post('/api/chat', async (req, res) => {
  const user = await requireUser(req);
  const { message } = z.object({ message: z.string().trim().min(1).max(1000) }).parse(req.body);
  const send = openStream(res);
  try {
    await chat(user, message, (event: GenieEvent) => send(event));
  } catch (error) {
    console.error(error);
    send({ type: 'error', message: error instanceof AppError ? error.message : 'Something went wrong. Please try again.' });
  }
  res.end();
});

// ---- MCP ----
app.use('/mcp', (req, res, next) => {
  // Browser-based MCP clients live on other sites. Only the token gives access here, never the cookie.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return void res.status(204).end();
  if (req.method !== 'POST') {
    return void res.status(405).setHeader('Allow', 'POST').json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'This server is stateless. Use POST.' } });
  }
  next();
});
app.post('/mcp', async (req, res) => {
  const user = await userForToken(bearer(req));
  if (!user) {
    return void res.status(401).setHeader('WWW-Authenticate', 'Bearer').json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Send a valid token: Authorization: Bearer <token>' } });
  }
  await handleMcp(req, res, user);
});

app.get('/api/health', async (_req, res) => {
  const [row] = await (await getDb()).query<{ n: number }>('SELECT count(*)::int AS n FROM dishes');
  res.json({ ok: true, dishes: row?.n, ai_model: llmConfigured() ? 'connected' : 'not configured, using the rule-based planner' });
});

app.use(express.static(join(process.cwd(), 'public')));
app.use((_req, res) => void res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such page.' } }));

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof AppError) return void res.status(error.status).json({ error: { code: error.code, message: error.message } });
  if (error instanceof z.ZodError) {
    const issue = error.issues[0]!;
    return void res.status(400).json({ error: { code: 'BAD_REQUEST', message: `${issue.path.join('.') || 'body'}: ${issue.message}` } });
  }
  if (error instanceof SyntaxError) return void res.status(400).json({ error: { code: 'BAD_JSON', message: 'The request body is not valid JSON.' } });
  console.error(error);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong. Please try again.' } });
});

export default app;
