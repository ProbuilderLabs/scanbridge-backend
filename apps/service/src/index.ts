// Runs migrations, then the API, agents and indexer in this one process. Small
// hosts give one instance with little memory, and one process loads the
// Stellar SDK and database driver once instead of three times. See DEPLOY.md.
import { migrateDb } from "@scanbridge/db";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
await migrateDb(url);

// The host says which port to serve on; that is the API's port.
if (process.env.PORT) process.env.API_PORT = process.env.PORT;

await import("../../api/src/index.ts");
await import("../../agents/src/index.ts");
// Last, because the indexer's module keeps running its loop until shutdown.
await import("../../indexer/src/index.ts");
