import postgres from "postgres";
import { createDb } from "./index.ts";
import { migrateDb } from "./migrate.ts";

/** Set to run integration tests. Each test file empties every table. */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

/** Migrates the test database, empties every table and returns a client. */
export async function freshTestDb(url: string) {
  await migrateDb(url);
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const tables = await sql<{ tablename: string }[]>`
      select tablename from pg_tables where schemaname = 'public'`;
    if (tables.length > 0) {
      await sql.unsafe(
        `truncate ${tables.map((t) => `"${t.tablename}"`).join(", ")} restart identity cascade`,
      );
    }
  } finally {
    await sql.end();
  }
  return createDb(url);
}
