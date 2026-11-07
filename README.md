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

Milestone 0: workspace, CI, API with health and readiness checks, agent and
indexer skeletons, database schema and first migration.

## Layout

```
apps/
  api/        HTTP API (Hono): /healthz, /readyz, /v1/catalog
  agents/     intake, router, keeper, qa workers
  indexer/    follows contract events through Stellar RPC
packages/
  shared/     domain types mirrored from the contracts, env loading, networks
  db/         Drizzle schema and migrations (Postgres)
```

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

The apps run TypeScript directly with Node's built in type stripping, so there
is no build step. That is why the code uses `.ts` import paths and avoids enums
and other syntax Node cannot strip.

## Checks

```bash
pnpm ci:check     # Biome lint and format
pnpm typecheck    # TypeScript, every package
pnpm test         # Vitest
```

## Supply chain

`pnpm-workspace.yaml` only installs package versions published at least a day
ago, and dependency install scripts are blocked unless listed in
`onlyBuiltDependencies`.

## License

[Apache 2.0](LICENSE)
