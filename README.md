# ScanBridge backend

API, agents and indexer for **ScanBridge**, an open network that gets medical
scans and tracings read by verified specialists anywhere in the world, with
escrow and instant payouts on Stellar.

| Repo                                                                           | What it holds                                    |
| ------------------------------------------------------------------------------ | ------------------------------------------------ |
| [scanbridge-contracts](https://github.com/ProbuilderLabs/scanbridge-contracts) | Registry and case escrow contracts (Soroban)     |
| **scanbridge-backend** (this repo)                                             | API, agents, indexer                             |
| [scanbridge-frontend](https://github.com/ProbuilderLabs/scanbridge-frontend)   | Facility portal, reader workstation, public site |

## Status

Milestone 2, running against the testnet contracts: the indexer projects
contract events into Postgres, the keeper and router agents act on deadlines
and offers, the API serves cases, readers and offers and accepts sealed study
uploads.

Upload and linking routes trust the facility address in the request until
wallet sign in lands. Do not expose them publicly before then.

## Layout

```
apps/
  api/        HTTP API (Hono): health, case and reader reads, study uploads
  agents/     keeper and router, on timers, with an audit trail
  indexer/    follows contract events through Stellar RPC into projections
packages/
  shared/     domain types mirrored from the contracts, env loading, networks
  db/         Drizzle schema and migrations (Postgres)
  stellar/    event decoding, contract reads and signed calls
  crypto/     canonical JSON hashing and envelope encryption
  storage/    blob store on disk or S3
```

## API

| Method | Path                          | What it does                                     |
| ------ | ----------------------------- | ------------------------------------------------ |
| GET    | `/healthz`, `/readyz`         | liveness, and readiness of RPC and database      |
| GET    | `/v1/catalog`                 | modalities, urgencies, statuses                  |
| GET    | `/v1/cases`                   | list with `status`, `facility`, `reader`, paging |
| GET    | `/v1/cases/:id`               | one case with its current shortlist              |
| GET    | `/v1/readers/:address`        | reader record and track record                   |
| GET    | `/v1/readers/:address/offers` | live offers for a reader                         |
| GET    | `/v1/facilities/:address`     | facility record                                  |
| POST   | `/v1/studies`                 | multipart upload: `facility`, `modality`, `file` |
| POST   | `/v1/studies/:id/case`        | link a study to the case opened for it           |

Amounts and case ids are returned as strings, since they do not fit in a
JavaScript number.

## Quick start

Requirements: Node 24 or newer (CI uses the version in `.nvmrc`), pnpm 10,
Docker for local services.

```bash
pnpm install
cp .env.example .env
pnpm services:up      # Postgres, S3 (SeaweedFS), local Stellar network
pnpm dev              # api, agents and indexer in watch mode
```

Then open http://localhost:8787/readyz.

To run against the testnet contracts instead of a local network, set
`STELLAR_NETWORK=testnet` and the testnet RPC URL. The contract ids and the
ledger to index from are already recorded in `packages/shared`.

The apps run TypeScript directly with Node's built in type stripping, so there
is no build step. That is why the code uses `.ts` import paths and avoids enums
and other syntax Node cannot strip.

## Checks

```bash
pnpm ci:check     # Biome lint and format
pnpm typecheck    # TypeScript, every package
pnpm test         # Vitest
```

Database and S3 tests run only when `TEST_DATABASE_URL` and `TEST_S3_ENDPOINT`
are set, and reset that database. Tests that read the testnet contracts run
with `STELLAR_TESTNET_TESTS=1`.

## Supply chain

`pnpm-workspace.yaml` only installs package versions published at least a day
ago, and dependency install scripts are blocked unless listed in
`onlyBuiltDependencies`.

## License

[Apache 2.0](LICENSE)
