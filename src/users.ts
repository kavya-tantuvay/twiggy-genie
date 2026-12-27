import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { getCatalogue } from './catalogue.js';
import { getDb } from './db.js';
import { normaliseAllergens, normaliseDiet } from './rules.js';
import { AppError, type User } from './types.js';

const scryptAsync = promisify(scrypt) as (password: string, salt: string, length: number) => Promise<Buffer>;
const HOUR = 3600_000;
const LIFETIME = { session: 7 * 24 * HOUR, mcp: 60 * 24 * HOUR, eval: 24 * HOUR };

const USER_COLUMNS = 'id, name, email, kind, diet, allergens, city, address, lat, lng, budget';
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

async function hashPassword(password: string, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${(await scryptAsync(password, salt, 32)).toString('hex')}`;
}

export interface ProfileInput {
  diet?: string;
  allergens?: string[];
  city?: string;
  address?: string;
  lat?: number | null;
  lng?: number | null;
  budget?: number | null;
}

/** Checks profile fields and fills the gaps. Without exact coordinates, we use the city centre for the ETA. */
async function cleanProfile(input: ProfileInput, current?: User) {
  const { centres } = await getCatalogue();
  const askedCity = input.city ?? current?.city ?? 'Bengaluru';
  const city = [...centres.keys()].find((c) => c.toLowerCase() === askedCity.trim().toLowerCase());
  if (!city) throw new AppError('UNKNOWN_CITY', `We deliver in ${[...centres.keys()].join(', ')}, not ${askedCity}.`);
  const moved = city !== current?.city;
  const centre = centres.get(city)!;
  return {
    diet: input.diet === undefined ? current?.diet ?? 'nonveg' : normaliseDiet(input.diet),
    allergens: input.allergens ? normaliseAllergens(input.allergens) : current?.allergens ?? [],
    city,
    address: input.address?.trim() || (!moved && current?.address) || `${city} city centre`,
    lat: input.lat ?? (moved ? centre.lat : current.lat),
    lng: input.lng ?? (moved ? centre.lng : current.lng),
    budget: input.budget === undefined ? current?.budget ?? null : input.budget,
  };
}

export async function createUser(
  kind: User['kind'],
  input: ProfileInput & { name?: string; email?: string; password?: string },
): Promise<User> {
  const db = await getDb();
  const p = await cleanProfile(input);
  const email = input.email?.trim().toLowerCase() ?? null;
  const passwordHash = input.password ? await hashPassword(input.password) : null;
  const rows = await db.query<User>(
    `INSERT INTO users (id, name, email, password_hash, kind, diet, allergens, city, address, lat, lng, budget)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12) ON CONFLICT (email) DO NOTHING RETURNING ${USER_COLUMNS}`,
    [randomUUID(), input.name?.trim() || 'Guest', email, passwordHash, kind, p.diet, JSON.stringify(p.allergens),
      p.city, p.address, p.lat, p.lng, p.budget],
  );
  if (!rows[0]) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists. Please log in.', 409);
  return rows[0];
}

export async function updateProfile(user: User, input: ProfileInput): Promise<User> {
  const db = await getDb();
  const p = await cleanProfile(input, user);
  const rows = await db.query<User>(
    `UPDATE users SET diet=$2, allergens=$3::jsonb, city=$4, address=$5, lat=$6, lng=$7, budget=$8
     WHERE id=$1 RETURNING ${USER_COLUMNS}`,
    [user.id, p.diet, JSON.stringify(p.allergens), p.city, p.address, p.lat, p.lng, p.budget],
  );
  return rows[0]!;
}

export async function checkLogin(email: string, password: string): Promise<User> {
  const db = await getDb();
  const [row] = await db.query<User & { password_hash: string | null }>(
    `SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = $1`, [email.trim().toLowerCase()]);
  // Hash even when the email is unknown, so response time does not reveal which emails exist.
  const stored = row?.password_hash ?? `${'0'.repeat(32)}:${'0'.repeat(64)}`;
  const attempt = await hashPassword(password, stored.split(':')[0]);
  if (!row?.password_hash || !timingSafeEqual(Buffer.from(attempt), Buffer.from(stored))) {
    throw new AppError('WRONG_LOGIN', 'Email or password is incorrect.', 401);
  }
  const { password_hash: _hidden, ...user } = row;
  return user;
}

/** Tokens are random and only their hash is stored, so a leaked database cannot be used to log in. */
export async function issueToken(user: User, kind: keyof typeof LIFETIME): Promise<string> {
  const db = await getDb();
  const token = `tw_${randomBytes(32).toString('base64url')}`;
  await db.query('INSERT INTO tokens (token_hash, user_id, kind, expires_at) VALUES ($1,$2,$3,$4)', [
    hashToken(token), user.id, kind, new Date(Date.now() + LIFETIME[kind]).toISOString()]);
  return token;
}

export async function userForToken(token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const db = await getDb();
  const columns = USER_COLUMNS.split(', ').map((c) => `u.${c}`).join(', ');
  const [user] = await db.query<User>(
    `SELECT ${columns} FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1 AND t.expires_at > now()`,
    [hashToken(token)]);
  return user ?? null;
}

export async function revokeToken(token: string) {
  await (await getDb()).query('DELETE FROM tokens WHERE token_hash = $1', [hashToken(token)]);
}
