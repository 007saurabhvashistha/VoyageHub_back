import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { EmbeddedPostgresPool } from './embeddedPool.js';
import { databaseConnectionOptions } from '../config/deployment.js';
import { logger } from '../utils/logger.js';

const { Pool } = pg;

function envInt(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return value;
}

// Pool settings for the API process. Scripts (migrations, imports) keep pg defaults and no statement timeout.
// Server-side timeouts stop a runaway query or an abandoned transaction from holding a connection;
// 0 turns a timeout off. With Neon, prefer the pooled (PgBouncer) connection string for the API.
export function apiPoolOptions(env = process.env) {
  const statementTimeout = envInt(env, 'DB_STATEMENT_TIMEOUT_MS', 15000, { max: 600000 });
  const idleInTransactionTimeout = envInt(env, 'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', 30000, { max: 600000 });
  return {
    max: envInt(env, 'DB_POOL_MAX', 10, { min: 1, max: 200 }),
    idleTimeoutMillis: envInt(env, 'DB_POOL_IDLE_TIMEOUT_MS', 30000, { max: 3600000 }),
    connectionTimeoutMillis: envInt(env, 'DB_POOL_CONNECTION_TIMEOUT_MS', 5000, { max: 120000 }),
    keepAlive: true,
    application_name: 'voyagehub-api',
    ...(statementTimeout ? { statement_timeout: statementTimeout } : {}),
    ...(idleInTransactionTimeout ? { idle_in_transaction_session_timeout: idleInTransactionTimeout } : {}),
  };
}

export async function createDatabase({ poolOptions = {} } = {}) {
  if (process.env.DATABASE_URL) {
    const options = { ...poolOptions, ...databaseConnectionOptions(process.env.DATABASE_URL, { production: process.env.NODE_ENV === 'production' }) };
    let pool;
    try {
      pool = new Pool(options);
      // A dropped idle connection must not crash the process; the pool replaces it.
      pool.on('error', (error) => logger.warn('database_idle_client_error', { code: error?.code }));
      await pool.query('SELECT 1');
      return { pool, close: () => pool.end(), mode: 'managed-postgresql' };
    } catch {
      await pool?.end().catch(() => {});
      throw new Error('Database connection failed. Check DATABASE_URL and server database access.');
    }
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('DATABASE_URL is required in production.');
  }

  const dataDirectory = resolve(process.env.LOCAL_DATABASE_DIRECTORY ?? '.data/lead-exchange');
  await mkdir(dataDirectory, { recursive: true });
  const database = new PGlite(dataDirectory);
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  return { pool, close: () => pool.end(), mode: 'embedded-postgresql' };
}