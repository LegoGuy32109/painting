// Creates a throwaway `painting-test-<slug>` Turso database (real tursodb
// engine, so BEGIN CONCURRENT works), migrates it, runs the db test suite
// against it, then deletes it — regardless of whether the tests pass. The
// time-slug means multiple runs (local + CI, or several CI jobs) can each
// have their own database on the account at once without colliding.
//
// Usage: bun run test:e2e:routes

const API_BASE = "https://api.turso.tech/v1";

const apiKey = requireEnv("TURSO_API_KEY");
const orgSlug = requireEnv("TURSO_ORG_SLUG");

function requireEnv(name: string): string {
  const value = Bun.env[name];
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

function slug(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

async function api(path: string, options: RequestInit = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
  });
  if (!res.ok) {
    throw new Error(
      `${options.method ?? "GET"} ${path} -> ${res.status}: ${await res
        .text()}`,
    );
  }
  return res.json();
}

async function createDatabase(name: string): Promise<{ hostname: string }> {
  const result = await api(`/organizations/${orgSlug}/databases`, {
    method: "POST",
    body: JSON.stringify({ name, group: "default", use_tursodb: true }),
  });
  return { hostname: result.database.Hostname };
}

async function createToken(name: string): Promise<string> {
  const result = await api(
    `/organizations/${orgSlug}/databases/${name}/auth/tokens?expiration=never&authorization=full-access`,
    { method: "POST" },
  );
  return result.jwt;
}

async function deleteDatabase(name: string): Promise<void> {
  await api(`/organizations/${orgSlug}/databases/${name}`, {
    method: "DELETE",
  });
}

const name = `painting-test-${slug()}`;
console.log(`Creating ephemeral database: ${name}`);
const { hostname } = await createDatabase(name);
const token = await createToken(name);
const dbUrl = `libsql://${hostname}`;

let exitCode = 1;
try {
  const { createDb } = await import("../src/server/db.ts");
  const { migrateDatabase } = await import("../src/server/migrations.ts");
  Bun.env.TURSO_DB_URL = dbUrl;
  Bun.env.TURSO_DB_TOKEN = token;

  const db = createDb();
  await migrateDatabase(db);
  console.log(`Migrated ${name}, running tests...`);

  const testProcess = Bun.spawn([
    process.execPath,
    "--no-env-file",
    "test",
    "--isolate",
    "--timeout",
    "60000",
    "./tests/db_test.ts",
    "./tests/sync-routes_test.ts",
    "./tests/auth-merge_test.ts",
    "./tests/transfer-codes_test.ts",
  ], {
    env: {
      ...Bun.env,
      TURSO_DB_URL: dbUrl,
      TURSO_DB_TOKEN: token,
      GUEST_SESSION_SECRET: "ephemeral-test-guest-session-secret-32-bytes",
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  exitCode = await testProcess.exited;
} finally {
  console.log(`Deleting ephemeral database: ${name}`);
  await deleteDatabase(name);
}

process.exit(exitCode);
