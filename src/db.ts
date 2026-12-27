import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

/** The small part of a database the app needs. Both Postgres and the in-memory test database fit it. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  transaction<T>(work: (db: Db) => Promise<T>): Promise<T>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS restaurants (
    id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL,
    description text NOT NULL, lat float8 NOT NULL, lng float8 NOT NULL, rating float8 NOT NULL,
    open_hours text NOT NULL, is_open boolean NOT NULL, price_band int NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS dishes (
    id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants(id), name text NOT NULL,
    veg_type text NOT NULL, jain_friendly boolean NOT NULL, spice_level int NOT NULL,
    allergens jsonb NOT NULL, price int NOT NULL, prep_minutes int NOT NULL, rating float8 NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY, name text NOT NULL, email text UNIQUE, password_hash text,
    kind text NOT NULL, diet text NOT NULL, allergens jsonb NOT NULL, city text NOT NULL,
    address text NOT NULL, lat float8 NOT NULL, lng float8 NOT NULL, budget int,
    created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS tokens (
    token_hash text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL, expires_at timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS carts (
    user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    restaurant_id text REFERENCES restaurants(id), version int NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS cart_items (
    user_id text NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
    dish_id text NOT NULL REFERENCES dishes(id), quantity int NOT NULL CHECK (quantity > 0),
    PRIMARY KEY (user_id, dish_id))`,
  `CREATE TABLE IF NOT EXISTS confirmations (
    id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cart_version int NOT NULL, total int NOT NULL, step int NOT NULL,
    expires_at timestamptz NOT NULL, used_at timestamptz)`,
  `CREATE TABLE IF NOT EXISTS orders (
    id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    restaurant_id text NOT NULL REFERENCES restaurants(id), items jsonb NOT NULL, total int NOT NULL,
    address text NOT NULL, eta_minutes int NOT NULL, placed_at timestamptz NOT NULL DEFAULT now(),
    cancelled_at timestamptz)`,
  `CREATE INDEX IF NOT EXISTS orders_by_user ON orders (user_id, placed_at DESC)`,
  `CREATE TABLE IF NOT EXISTS chats (
    user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, state jsonb NOT NULL)`,
];

/** A public account for judges, listed in the README. This is the hash of its password. */
const DEMO_HASH =
  '6e80e7390db476cc56cd4d702815b1e5:d6f469e19dda3500a7770588b47482bed22202066264de32cca80e87abdf5a62';

const readData = (file: string) => readFileSync(join(process.cwd(), 'data', file), 'utf8');

/** Creates the tables and loads the dataset the first time. Safe to run on every start. */
async function prepare(db: Db) {
  const done = await db.query<{ t: string | null }>(`SELECT to_regclass('public.chats')::text AS t`);
  if (done[0]?.t) {
    const [row] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM dishes');
    if (row && row.n > 0) return;
  }
  await db.transaction(async (tx) => {
    // Two servers may start together. The lock lets only one of them create and load the data.
    await tx.query('SELECT pg_advisory_xact_lock(727001)');
    for (const statement of SCHEMA) await tx.query(statement);
    await tx.query(
      `INSERT INTO restaurants SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(
         id text, name text, city text, cuisine text, description text, lat float8, lng float8,
         rating float8, open_hours text, is_open boolean, price_band int) ON CONFLICT DO NOTHING`,
      [readData('restaurants.json')],
    );
    await tx.query(
      `INSERT INTO dishes SELECT * FROM jsonb_to_recordset($1::jsonb) AS d(
         id text, restaurant_id text, name text, veg_type text, jain_friendly boolean, spice_level int,
         allergens jsonb, price int, prep_minutes int, rating float8) ON CONFLICT DO NOTHING`,
      [readData('dishes.json')],
    );
    await tx.query(
      `INSERT INTO users (id, name, email, password_hash, kind, diet, allergens, city, address, lat, lng, budget)
       VALUES ('demo', 'Demo', 'demo@twiggy.example', $1, 'member', 'veg', '["peanut"]', 'Bengaluru', 'Bengaluru city centre', 12.968, 77.5871, 500)
       ON CONFLICT DO NOTHING`,
      [DEMO_HASH],
    );
  });
}

function postgres(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  const wrap = (client: pg.Pool | pg.PoolClient): Db => ({
    query: async <T>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as T[],
    transaction: async (work) => {
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        const result = await work(wrap(connection));
        await connection.query('COMMIT');
        return result;
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      } finally {
        connection.release();
      }
    },
  });
  return wrap(pool);
}

/** Postgres running inside Node, for local development and tests. */
async function inMemory(): Promise<Db> {
  const packageName = '@electric-sql/pglite'; // a variable, so production bundles leave it out
  const { PGlite } = await import(packageName);
  const lite = new PGlite();
  const wrap = (client: any): Db => ({
    query: async <T>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as T[],
    transaction: (work) => lite.transaction((tx: any) => work(wrap(tx))),
  });
  return wrap(lite);
}

let ready: Promise<Db> | undefined;

export function getDb(): Promise<Db> {
  ready ??= (async () => {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url && process.env.VERCEL) throw new Error('DATABASE_URL is not set');
    const db = url ? postgres(url) : await inMemory();
    await prepare(db);
    return db;
  })().catch((error) => {
    ready = undefined; // try again on the next request
    throw error;
  });
  return ready;
}
