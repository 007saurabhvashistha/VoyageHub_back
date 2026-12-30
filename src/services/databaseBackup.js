import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const ALLOWED_PG_TOOLS = new Set(['pg_dump', 'pg_restore', 'psql', 'pg_isready']);
const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

function assertSafeToolName(tool) {
  if (typeof tool !== 'string' || !ALLOWED_PG_TOOLS.has(tool)) {
    throw new Error(`Unsupported PostgreSQL client tool: ${String(tool)}`);
  }
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Libpq reads these instead of command-line arguments, so the password never appears in the process list.
export function pgEnvironment(connectionString) {
  if (typeof connectionString !== 'string' || !connectionString.trim()) {
    throw new Error('Database URL is missing. Check the server environment configuration.');
  }

  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('Database URL is invalid. Check the server environment configuration.');
  }

  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('Database URL must start with postgresql://.');
  }

  const database = safeDecode(url.pathname.replace(/^\/+/, ''));
  if (!database) {
    throw new Error('Database URL is missing a database name.');
  }

  const env = {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: safeDecode(url.username),
    PGPASSWORD: safeDecode(url.password),
    PGDATABASE: database,
    PGAPPNAME: 'voyagehub-operations',
  };

  const params = {
    sslmode: 'PGSSLMODE',
    channel_binding: 'PGCHANNELBINDING',
    options: 'PGOPTIONS',
    sslrootcert: 'PGSSLROOTCERT',
  };

  for (const [name, variable] of Object.entries(params)) {
    const val = url.searchParams.get(name);
    if (val !== null && val !== '') env[variable] = val;
  }

  return env;
}

// Host, port and database only; safe to log and store.
export function describeDatabase(connectionString) {
  const env = pgEnvironment(connectionString);
  return `${env.PGHOST}:${env.PGPORT}/${env.PGDATABASE}`;
}

// Neon pooled and direct hosts differ only by "-pooler", so both point at the same database.
export function sameDatabase(left, right) {
  const normalize = (value) => describeDatabase(value).toLowerCase().replace('-pooler.', '.');
  return normalize(left) === normalize(right);
}

function resolvePgCommand(tool, binDirectory = null) {
  assertSafeToolName(tool);

  if (typeof binDirectory !== 'string') return tool;
  const trimmed = binDirectory.trim();
  if (!trimmed) return tool;

  // Reject quotes/null bytes and normalize relative/Windows-style paths safely on current OS.
  if (trimmed.includes('\0')) {
    throw new Error('Invalid PG_BIN_DIRECTORY path.');
  }

  const normalizedDir = isAbsolute(trimmed) ? resolve(trimmed) : trimmed;
  return join(normalizedDir, tool);
}

function spawnWithGuards(command, args, { env, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS, captureStderr = true }) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const child = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', captureStderr ? 'pipe' : 'ignore'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!child.killed) child.kill('SIGKILL');
      }, 3_000).unref();
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });

    if (captureStderr) {
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
    }

    child.on('error', (error) => {
      if (error?.code === 'ENOENT') {
        finish(
          rejectPromise,
          new Error(
            `${command} was not found. Install PostgreSQL client tools or leave PG_BIN_DIRECTORY unset on Linux/Render.`,
          ),
        );
        return;
      }
      finish(rejectPromise, error);
    });

    child.on('close', (code, signal) => {
      if (timedOut) {
        finish(rejectPromise, new Error(`${command} timed out after ${timeoutMs}ms.`));
        return;
      }
      if (code === 0) {
        finish(resolvePromise, { stdout, stderr: stderr.trim() });
        return;
      }
      const detail = stderr.trim() || signal || `exit code ${code}`;
      finish(
        rejectPromise,
        new Error(`${command} failed (${detail}). Check database connectivity and server configuration.`),
      );
    });
  });
}

export async function runPgTool(tool, args, { connectionString, binDirectory = null, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS }) {
  if (!Array.isArray(args)) {
    throw new Error('PostgreSQL tool arguments must be an array.');
  }
  const command = resolvePgCommand(tool, binDirectory);
  const pgEnv = pgEnvironment(connectionString);
  return spawnWithGuards(command, args, {
    env: { ...process.env, ...pgEnv },
    timeoutMs,
    captureStderr: true,
  });
}

export async function pgToolVersion(tool, binDirectory = null, timeoutMs = 15_000) {
  const command = resolvePgCommand(tool, binDirectory);
  const { stdout } = await spawnWithGuards(command, ['--version'], {
    env: process.env,
    timeoutMs,
    captureStderr: false,
  });
  return stdout.trim();
}

export function sha256File(filePath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectPromise);
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

// Facts a restored copy must reproduce exactly: applied migrations, every table with its row count, and triggers.
export async function captureManifest(db) {
  const migrations = await db.query('SELECT version FROM public.schema_migrations ORDER BY version');
  const tables = await db.query(
    "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  const triggers = await db.query(
    `SELECT c.relname AS table_name, t.tgname AS trigger_name
     FROM pg_catalog.pg_trigger t
     JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND NOT t.tgisinternal
     ORDER BY c.relname, t.tgname`,
  );
  const version = await db.query('SHOW server_version');

  const rowCounts = {};
  const tableRows = tables.rows ?? [];
  if (tableRows.length > 0) {
    const statements = await db.query(
      `SELECT string_agg(
         format('SELECT %L AS table_name, COUNT(*)::bigint AS row_count FROM public.%I', tablename, tablename),
         ' UNION ALL ' ORDER BY tablename
       ) AS sql
       FROM pg_catalog.pg_tables WHERE schemaname = 'public'`,
    );
    const unionSql = statements.rows?.[0]?.sql;
    if (unionSql) {
      const counts = await db.query(unionSql);
      for (const row of counts.rows ?? []) {
        rowCounts[row.table_name] = Number(row.row_count);
      }
    }
  }

  return {
    capturedAt: new Date().toISOString(),
    serverVersion: version.rows?.[0]?.server_version ?? 'unknown',
    migrations: (migrations.rows ?? []).map((row) => Number(row.version)),
    rowCounts: Object.fromEntries(
      Object.entries(rowCounts).sort(([left], [right]) => left.localeCompare(right)),
    ),
    triggers: (triggers.rows ?? []).map((row) => `${row.table_name}.${row.trigger_name}`),
  };
}

export function compareManifests(expected, actual) {
  const problems = [];
  const expMigrations = expected?.migrations ?? [];
  const actMigrations = actual?.migrations ?? [];
  const expCounts = expected?.rowCounts ?? {};
  const actCounts = actual?.rowCounts ?? {};
  const expTriggers = expected?.triggers ?? [];
  const actTriggers = actual?.triggers ?? [];

  const missingMigrations = expMigrations.filter((version) => !actMigrations.includes(version));
  const extraMigrations = actMigrations.filter((version) => !expMigrations.includes(version));
  if (missingMigrations.length) problems.push(`Missing migrations: ${missingMigrations.join(', ')}`);
  if (extraMigrations.length) problems.push(`Unexpected migrations: ${extraMigrations.join(', ')}`);

  for (const [table, count] of Object.entries(expCounts)) {
    if (!(table in actCounts)) {
      problems.push(`Missing table: ${table}`);
    } else if (actCounts[table] !== count) {
      problems.push(`Row count mismatch in ${table}: expected ${count}, restored ${actCounts[table]}`);
    }
  }
  for (const table of Object.keys(actCounts)) {
    if (!(table in expCounts)) problems.push(`Unexpected table: ${table}`);
  }
  for (const trigger of expTriggers) {
    if (!actTriggers.includes(trigger)) problems.push(`Missing trigger: ${trigger}`);
  }

  return {
    ok: problems.length === 0,
    problems,
    tablesChecked: Object.keys(expCounts).length,
    rowsChecked: Object.values(expCounts).reduce((sum, count) => sum + Number(count || 0), 0),
  };
}

export async function recordOperationRun(db, { kind, status, startedAt, finishedAt, details }) {
  await db.query(
    `INSERT INTO operation_runs (id, kind, status, started_at, finished_at, details, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      randomUUID(),
      kind,
      status,
      startedAt,
      finishedAt,
      JSON.stringify(details ?? {}),
      hostname().slice(0, 120),
    ],
  );
}

export function backupFileStem(date = new Date()) {
  const safeDate = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  return `voyagehub-${safeDate.toISOString().replace(/[:.]/g, '-')}`;
}