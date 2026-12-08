import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { migrateDb } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("migrations", () => {
  it("apply cleanly and are idempotent", async () => {
    const dbUrl = url as string;
    await migrateDb(dbUrl);
    await migrateDb(dbUrl);
    const sql = postgres(dbUrl, { max: 1 });
    try {
      const rows = await sql<{ table_name: string }[]>`
        select table_name from information_schema.tables
        where table_schema = 'public' order by table_name`;
      expect(rows.map((r) => r.table_name)).toEqual([
        "agent_actions",
        "cases",
        "chain_events",
        "facilities",
        "indexer_cursors",
        "offers",
        "push_subscriptions",
        "readers",
        "reports",
        "studies",
        "uploads",
      ]);
    } finally {
      await sql.end();
    }
  });
});
