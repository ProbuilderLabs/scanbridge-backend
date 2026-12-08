import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.ts";

export { schema };

export function createDb(url: string, { max = 10 }: { max?: number } = {}) {
  const client = postgres(url, { max });
  return { db: drizzle(client, { schema }), close: () => client.end() };
}

export type Db = ReturnType<typeof createDb>["db"];
export { MIGRATIONS_FOLDER, migrateDb } from "./migrate.ts";
