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
and offers, and the API serves cases, readers and offers. Facilities and
readers sign in with their Stellar wallet, facilities upload sealed studies,
and the reader holding a case can open its files.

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

| Method | Path                               | What it does                                                |
| ------ | ---------------------------------- | ----------------------------------------------------------- |
| GET    | `/healthz`, `/readyz`              | liveness, and readiness of RPC and database                 |
| GET    | `/v1/catalog`                      | modalities, urgencies, statuses                             |
| GET    | `/v1/cases`                        | list by `status` (comma list), `facility`, `reader`, paging |
| GET    | `/v1/cases/:id`                    | one case with its current shortlist                         |
| GET    | `/v1/readers/:address`             | reader record and track record                              |
| GET    | `/v1/readers/:address/offers`      | live offers for a reader                                    |
| GET    | `/v1/readers/:address/earnings`    | paid by month, in escrow, payouts with their transaction    |
| GET    | `/v1/facilities/:address`          | facility record                                             |
| GET    | `/v1/facilities/:address/summary`  | case counts per status and USDC still in escrow             |
| GET    | `/v1/stats`                        | cases read, median turnaround, readers, paid                |
| GET    | `/v1/auth?account=G...`            | sign in challenge (SEP-10)                                  |
| POST   | `/v1/auth`                         | signed challenge in, session token out                      |
| GET    | `/v1/me`                           | the signed in account and its onchain records               |
| GET    | `/v1/me/offers`                    | the reader's live offers with brief and report window       |
| GET    | `/v1/me/critical`                  | the facility's critical findings not yet acknowledged       |
| POST   | `/v1/studies`                      | multipart upload: `modality`, `file`, `region`, `question`  |
| POST   | `/v1/studies/:id/case`             | link a study to the case opened for it                      |
| GET    | `/v1/studies/:id`                  | manifest and brief, for the facility or the case's reader   |
| GET    | `/v1/studies/:id/files/:n`         | one decrypted file, same rule                               |
| GET    | `/v1/cases/:id/study`              | the study behind a case, same rule                          |
| PUT    | `/v1/cases/:id/report`             | the reader saves the signed report and gets its hash        |
| GET    | `/v1/cases/:id/report`             | the report, checked against the hash onchain                |
| POST   | `/v1/cases/:id/report/acknowledge` | the facility confirms it acted on a critical finding        |

Routes under `/v1/me`, `/v1/studies` and the `/v1/cases/:id` study and
report routes need `Authorization: Bearer <token>`.

### Signing in

1. `GET /v1/auth?account=G...` returns `transaction`, a challenge the server
   has signed, and `network_passphrase`.
2. The wallet signs it (for example with Freighter's `signTransaction`).
3. `POST /v1/auth` with `{ "transaction": "<signed xdr>" }` returns a token
   that lasts `SESSION_TTL_SECONDS` (8 hours by default).

The token only proves who the caller is. What they may do is looked up on
every request from the onchain records, so a suspension applies at once. Only
the account's master key can sign in for now; multisig accounts come later.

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

### End to end on testnet

`apps/api/src/e2e/testnet.ts` takes one case through the whole flow against
the running API, indexer and agents: upload, `open_case`, the router's offer,
claim, study download, the reader's report and `submit_report`, the critical
finding acknowledgement and `accept`, checking what each side sees.

1. Seed the identities, roles and trustlines once with
   `scanbridge-contracts/scripts/seed-testnet.sh`.
2. Send testnet USDC to the facility address it prints, from
   [faucet.circle.com](https://faucet.circle.com). Each run costs 1 USDC.
3. Point `.env` at testnet, with `AGENT_SECRET_KEY` holding the router
   identity's key, and use a database the test suite does not reset.
4. Start the api, indexer and agents, then run:

```bash
pnpm --filter @scanbridge/api e2e:testnet
```

The facility and reader keys are read from the stellar CLI at run time.
`E2E_FACILITY`, `E2E_READER`, `E2E_PRICE` and `E2E_API_URL` override the
defaults. A run takes about a minute.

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
