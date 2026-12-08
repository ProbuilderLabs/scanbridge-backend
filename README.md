# ScanBridge backend

[![CI](https://github.com/ProbuilderLabs/scanbridge-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/ProbuilderLabs/scanbridge-backend/actions/workflows/ci.yml)
[![Live demo](https://img.shields.io/badge/demo-live-0F766E.svg)](https://scanbridge-frontend.vercel.app)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Stellar testnet](https://img.shields.io/badge/Stellar-testnet-7D00FF.svg)](https://github.com/ProbuilderLabs/scanbridge-contracts#deployments)
[![Node 24+](https://img.shields.io/badge/node-%3E%3D24-339933.svg)](.nvmrc)
[![TypeScript 7](https://img.shields.io/badge/TypeScript-7-3178C6.svg)](tsconfig.base.json)

API, indexer and agents for **ScanBridge**, an open network that gets medical
scans and tracings read by verified specialists anywhere in the world, with
escrow and instant USDC payouts on Stellar.

**Live demo:** [scanbridge-frontend.vercel.app](https://scanbridge-frontend.vercel.app)
on Stellar testnet, backed by the API at
[scanbridge-api.onrender.com](https://scanbridge-api.onrender.com/readyz).

| Repo                                                                           | What it holds                                    |
| ------------------------------------------------------------------------------ | ------------------------------------------------ |
| [scanbridge-contracts](https://github.com/ProbuilderLabs/scanbridge-contracts) | Registry and case escrow contracts (Soroban)     |
| **scanbridge-backend** (this repo)                                             | API, indexer and the agents that run the network |
| [scanbridge-frontend](https://github.com/ProbuilderLabs/scanbridge-frontend)   | Facility portal, reader workstation, public site |

## Contents

- [Why ScanBridge](#why-scanbridge)
- [What this repo does](#what-this-repo-does)
- [Agents](#agents)
- [Features](#features)
- [How it works](#how-it-works)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [API](#api)
- [End to end on testnet](#end-to-end-on-testnet)
- [Testing](#testing)
- [Documentation](#documentation)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## Why ScanBridge

Hospitals and diagnostic centres across Nigeria and the rest of Africa now
own X-ray, ECG and ultrasound machines, but the specialists who read the
results are scarce, and many have moved abroad. A chest X-ray can wait days
for a report while the patient waits too. Thousands of radiologists and
cardiologists abroad could read it in minutes, but a facility has no way to
know who is qualified, no guarantee the work gets done, and no cheap way to
pay a few dollars across a border.

ScanBridge connects the two. A facility sends a deidentified scan and pays a
fee into escrow. A verified specialist claims it, reads it and signs a
report. The contract pays the specialist in USDC seconds after the report is
accepted, and refunds the facility if nobody reads it in time. The
[contracts](https://github.com/ProbuilderLabs/scanbridge-contracts) hold the
money and the rules; this repo is everything that makes it work day to day.

## What this repo does

The contracts hold the money and the truth about every case. This repo makes
that fast and usable:

- **API**: wallet sign in, sealed study uploads, report storage, and quick
  reads of cases, readers, offers, earnings and network figures.
- **Indexer**: follows contract events through Stellar RPC and keeps Postgres
  projections in step, so pages load without querying the chain.
- **Agents**: small services that keep cases moving without anyone at a
  desk: they pick who gets offered each case and make sure no deadline is
  missed. See [Agents](#agents).

The backend never holds facility funds or user keys. Facilities and readers
sign their own contract calls in their own wallets.

## Agents

A case should not stall because nobody was watching at 3 a.m. The agents run
in `apps/agents`, read the Postgres projections the indexer keeps, and act
onchain with one agent wallet. That wallet holds only the `router` role on
the cases contract: it can shortlist readers and call the public deadline
functions, but it can never claim a case, move escrow to itself or change a
report. Every decision is written to the `agent_actions` table with what the
agent saw, what it did, why, and the transaction, so any routing or deadline
call can be audited later.

| Agent      | Runs           | What it does                                                                                                                                                                                                                                                                                                                                                                            | Status      |
| ---------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| **Router** | every 15 s     | Ranks the readers verified for the case's modality and jurisdiction and offers it to the best ones first. The score is open: reliability 40%, report quality 30%, current load 20%, local daytime 10%. Routine cases go to one reader at a time, urgent to two, STAT to three. An unanswered offer expires after 15 minutes and the next readers get it, never past the claim deadline. | Live        |
| **Keeper** | every minute   | Calls `expire_open` to refund an unclaimed case, `expire_claim` to reopen one a reader sat on, and `finalize` to pay the reader when the facility's review window ends. Anyone may call these, so funds are never trapped if ScanBridge is down; the keeper just makes sure someone does.                                                                                               | Live        |
| **QA**     | on each report | Checks a report against its template (required sections, ECG intervals in range) and pages the facility on a critical finding until someone confirms they acted. Critical finding alerts and acknowledgement already work through the API today.                                                                                                                                        | Milestone 3 |

Intake is deliberately not an agent: it runs inside the upload request,
because the facility signs `open_case` itself. Start the agents with
`pnpm --filter @scanbridge/agents dev`; `ROUTER_INTERVAL_MS` and
`KEEPER_INTERVAL_MS` change how often they run.

## Features

- Sign in with any Stellar wallet by signing a SEP-10 challenge. Permissions
  are read from the onchain registry on every request, so a suspension takes
  effect at once.
- Study uploads checked by content (DICOM, JPEG, PNG, PDF), up to 50 files,
  each file sealed with AES-256-GCM under its own study key.
- Resumable uploads over the tus protocol, so a dropped connection on a
  phone or a weak hospital line picks up from the last chunk instead of
  starting again.
- A canonical study hash the facility puts onchain, so both sides can prove
  exactly which files were read.
- Only the facility and the reader holding the case can open its files, and
  only while the case is claimed, reported or disputed.
- Signed reports stored sealed, checked against the hash onchain on every
  read, with critical findings held until the facility confirms it acted.
- Router agent with a transparent score (reliability, quality, current load,
  local daytime) and wider shortlists for urgent and STAT cases.
- Keeper agent that calls the public deadline functions on time.
- Every agent decision written to an audit table with its input and reason.
- Reader earnings by month with the transaction behind each payout, facility
  summaries, and public network stats.

## How it works

```mermaid
flowchart LR
  FE[scanbridge-frontend] -->|HTTPS + session token| API
  FE -->|signed contract calls| RPC[Stellar RPC]
  subgraph backend
    API[api] --> DB[(Postgres)]
    API --> S3[(Object store: sealed studies and reports)]
    IDX[indexer] --> DB
    AG[router and keeper agents] --> DB
  end
  IDX -->|getEvents| RPC
  API -->|get_case, registry reads| RPC
  AG -->|offer, expire, finalize| RPC
  RPC --- C[registry and cases contracts]
```

1. The facility signs in, deidentifies the study in its browser and uploads
   it. The API seals every file and returns the study hash.
2. The facility's wallet calls `open_case` with that hash and the price moves
   into escrow. The API links the study to the case after checking it onchain.
3. The indexer sees `case_opened`; the router ranks eligible readers and
   sends an `offer`.
4. A reader claims onchain, opens the files, saves a signed report and calls
   `submit_report` with its hash.
5. The facility accepts or disputes, or the review window ends, and the
   contract pays. The keeper steps in when a deadline passes.

[ARCHITECTURE.md](ARCHITECTURE.md) covers each step, the data model, the
agents, encryption and failure handling.

## Tech stack

| Area         | Choice                                                            |
| ------------ | ----------------------------------------------------------------- |
| Runtime      | Node 24 or newer, running TypeScript directly with type stripping |
| HTTP         | Hono 4 on `@hono/node-server`                                     |
| Database     | Postgres 17 with Drizzle ORM and generated migrations             |
| Object store | S3 compatible (SeaweedFS locally) or local disk                   |
| Stellar      | `@stellar/stellar-sdk` 17, Soroban RPC, SEP-10 web auth           |
| Validation   | zod 4 for env, request bodies and RPC responses                   |
| Logging      | pino                                                              |
| Tooling      | pnpm 10 workspaces, TypeScript 7, Biome 2, Vitest 5               |

There is no build step. That is why the code imports local files with `.ts`
extensions and avoids enums and other syntax Node cannot strip.

## Repository layout

```
apps/
  api/          HTTP API: auth, studies, reports, chain reads, testnet end to end script
  indexer/      contract events into Postgres projections, with a health endpoint
  agents/       router and keeper on timers, writing to the audit table
  service/      all three in one process, for small hosts (see DEPLOY.md)
packages/
  shared/       domain types mirrored from the contracts, env loading, networks
  db/           Drizzle schema, migrations and test helpers
  stellar/      event decoding, contract reads and signed calls
  crypto/       canonical JSON hashing and envelope encryption
  storage/      blob store on disk or S3
docker-compose.yml   Postgres, S3 and a local Stellar network
RUNBOOK.md           operating the services
DEPLOY.md            the testnet demo on Render and Supabase
render.yaml          Render Blueprint for that demo
```

## Getting started

### Prerequisites

- Node 24 or newer (CI uses the version in `.nvmrc`) and pnpm 10
  (`corepack enable` gives you the pinned version)
- Docker, for Postgres, the object store and a local Stellar network

### Run locally

```bash
pnpm install
cp .env.example .env     # then fill in the secrets, see Configuration
pnpm services:up         # Postgres, S3 (SeaweedFS), local Stellar network
pnpm --filter @scanbridge/db migrate
pnpm dev                 # api, indexer and agents in watch mode
```

Then open http://localhost:8787/readyz.

### Run against testnet

Set `STELLAR_NETWORK=testnet` and
`STELLAR_RPC_URL=https://soroban-testnet.stellar.org`. The testnet contract
IDs and the ledger to start indexing from are already recorded in
`packages/shared`. The agents need `AGENT_SECRET_KEY` holding a key with the
router role on the cases contract.

### Deploy the demo

[DEPLOY.md](DEPLOY.md) puts the API, agents and indexer on Render's free plan
with Postgres and storage on Supabase, using [render.yaml](render.yaml).

## Configuration

All settings come from `.env` and are validated at start up.
[.env.example](.env.example) lists every one with a comment.

| Variable                                                               | Used by      | Purpose                                                              |
| ---------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------- |
| `STELLAR_NETWORK`, `STELLAR_RPC_URL`                                   | all          | `local` or `testnet`, and the RPC endpoint                           |
| `REGISTRY_CONTRACT_ID`, `CASES_CONTRACT_ID`                            | all          | Needed on a local network; testnet uses the recorded deployment      |
| `DATABASE_URL`                                                         | all          | Postgres connection                                                  |
| `DATABASE_POOL_SIZE`                                                   | all          | Most connections per process, 10 by default                          |
| `MASTER_KEY`                                                           | api          | 32 random bytes, base64; wraps every study key                       |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | api          | Object store; leave the endpoint empty to use `STORAGE_DIR`          |
| `S3_REGION`                                                            | api          | Signing region: `auto`, or the project's region on Supabase          |
| `AUTH_SIGNING_SECRET`                                                  | api          | Key that signs SEP-10 challenges; needs no funds                     |
| `SESSION_SECRET`, `SESSION_TTL_SECONDS`                                | api          | Session token signing and lifetime (8 hours by default)              |
| `AUTH_HOME_DOMAIN`, `AUTH_WEB_DOMAIN`, `CORS_ORIGINS`                  | api          | Sign in domains and allowed frontend origins                         |
| `API_PORT`, `INDEXER_PORT`                                             | api, indexer | 8787 and 8788 by default                                             |
| `INDEXER_POLL_MS`, `INDEXER_START_LEDGER`                              | indexer      | Polling interval and where to start without a cursor                 |
| `KEEPER_INTERVAL_MS`, `ROUTER_INTERVAL_MS`                             | agents       | One minute and 15 seconds by default                                 |
| `AGENT_SECRET_KEY`                                                     | agents       | Testnet or local key with the router role                            |
| `DEMO_VERIFIER_SECRET`                                                 | api          | Testnet demo only: key with the verifier role that approves sign ups |
| `LOG_LEVEL`                                                            | all          | pino level                                                           |

Generate your own secrets; never reuse them across environments or commit
`.env`.

## API

| Method | Path                               | What it does                                                   |
| ------ | ---------------------------------- | -------------------------------------------------------------- |
| GET    | `/healthz`, `/readyz`              | liveness, and readiness of RPC and database                    |
| GET    | `/v1/catalog`                      | modalities, urgencies, statuses                                |
| GET    | `/v1/cases`                        | list by `status` (comma list), `facility`, `reader`, paging    |
| GET    | `/v1/cases/:id`                    | one case with its current shortlist                            |
| GET    | `/v1/readers/:address`             | reader record and track record                                 |
| GET    | `/v1/readers/:address/offers`      | live offers for a reader                                       |
| GET    | `/v1/readers/:address/earnings`    | paid by month, in escrow, payouts with their transaction       |
| GET    | `/v1/facilities/:address`          | facility record                                                |
| GET    | `/v1/facilities/:address/summary`  | case counts per status and USDC still in escrow                |
| GET    | `/v1/stats`                        | cases read, median turnaround, readers, paid                   |
| GET    | `/v1/auth?account=G...`            | sign in challenge (SEP-10)                                     |
| POST   | `/v1/auth`                         | signed challenge in, session token out                         |
| GET    | `/v1/me`                           | the signed in account and its onchain records                  |
| GET    | `/v1/me/offers`                    | the reader's live offers with brief and report window          |
| GET    | `/v1/me/critical`                  | the facility's critical findings not yet acknowledged          |
| GET    | `/v1/onboarding`                   | whether new records are approved straight away (`autoApprove`) |
| POST   | `/v1/onboarding`                   | the profile of a wallet that just registered itself            |
| POST   | `/v1/uploads`                      | start a resumable upload of one file (tus, `Upload-Length`)    |
| HEAD   | `/v1/uploads/:id`                  | the offset to resume from                                      |
| PATCH  | `/v1/uploads/:id`                  | the next chunk, at most 8 MiB, at `Upload-Offset`              |
| DELETE | `/v1/uploads/:id`                  | cancel an upload and drop its chunks                           |
| POST   | `/v1/studies`                      | multipart files, or JSON with the ids of finished uploads      |
| POST   | `/v1/studies/:id/case`             | link a study to the case opened for it                         |
| GET    | `/v1/studies/:id`                  | manifest and brief, for the facility or the case's reader      |
| GET    | `/v1/studies/:id/files/:n`         | one decrypted file, same rule                                  |
| GET    | `/v1/cases/:id/study`              | the study behind a case, same rule                             |
| PUT    | `/v1/cases/:id/report`             | the reader saves the signed report and gets its hash           |
| GET    | `/v1/cases/:id/report`             | the report, checked against the hash onchain                   |
| POST   | `/v1/cases/:id/report/acknowledge` | the facility confirms it acted on a critical finding           |

Routes under `/v1/me`, `/v1/uploads`, `/v1/studies`, `POST /v1/onboarding` and
the `/v1/cases/:id` study and report routes need `Authorization: Bearer <token>`. Amounts and case ids are strings,
since they do not fit in a JavaScript number.

### Signing up

A new wallet registers itself with `register_facility` or `register_reader`,
passing the sha256 of its profile in canonical JSON as `profile_hash`. It then
signs in and sends the same profile to `POST /v1/onboarding`:

- Facility: `{ "role": "facility", "name", "country" }`
- Specialist: `{ "role": "reader", "displayName", "country", "licenceNumber", "modalities", "timezone" }`

The API checks the profile hashes to the onchain record and saves the name and
time zone; the licence number is never stored. It answers 409 when there is no
record yet and 422 when the profile does not match. With `DEMO_VERIFIER_SECRET`
set (testnet only) the API then approves the record itself; otherwise it stays
Pending for a verifier.

### Signing in

1. `GET /v1/auth?account=G...` returns `transaction`, a challenge the server
   has signed, and `network_passphrase`.
2. The wallet signs it (for example with Freighter's `signTransaction`).
3. `POST /v1/auth` with `{ "transaction": "<signed xdr>" }` returns a token
   that lasts `SESSION_TTL_SECONDS`.

The token only proves who the caller is. What they may do is looked up from
the onchain records on every request. Only an account's master key can sign
in for now; multisig and smart accounts come later.

## End to end on testnet

`apps/api/src/e2e/testnet.ts` takes one case through the whole flow against
the running API, indexer and agents: upload, `open_case`, the router's offer,
claim, study download, the report and `submit_report`, the critical finding
acknowledgement and `accept`, checking what each side sees.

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

## Testing

```bash
pnpm ci:check     # Biome lint and format
pnpm typecheck    # TypeScript, every package
pnpm test         # Vitest
```

Database and S3 tests run only when `TEST_DATABASE_URL` and
`TEST_S3_ENDPOINT` are set, and they reset that database. Tests that read the
testnet contracts run with `STELLAR_TESTNET_TESTS=1`. CI runs everything on
every push and pull request with Postgres and an S3 server as services.

### Supply chain

`pnpm-workspace.yaml` only installs package versions published at least a
day ago, and dependency install scripts are blocked unless listed in
`onlyBuiltDependencies`.

## Documentation

| Document                                                                                                 | What it covers                                                                      |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [ARCHITECTURE.md](ARCHITECTURE.md)                                                                       | Services, a case end to end, data model, agents, encryption, failure handling       |
| [DEPLOY.md](DEPLOY.md)                                                                                   | The testnet demo on Render and Supabase, step by step                               |
| [RUNBOOK.md](RUNBOOK.md)                                                                                 | Health checks, a lagging indexer, rebuilding projections, failing agent calls, keys |
| [CONTRIBUTING.md](CONTRIBUTING.md)                                                                       | Setup and code rules                                                                |
| [SECURITY.md](SECURITY.md)                                                                               | How to report a vulnerability                                                       |
| [Contract reference](https://github.com/ProbuilderLabs/scanbridge-contracts/blob/main/docs/CONTRACTS.md) | Every contract function, error and event                                            |

## Roadmap

| Milestone | Scope                                                                          | Status  |
| --------- | ------------------------------------------------------------------------------ | ------- |
| 0         | Skeletons, health checks, schema, CI                                           | Done    |
| 2         | Indexer, keeper, router, read API, sealed uploads, reports, testnet end to end | Done    |
| 3         | Smart account budget for the facility agent, ECG, QA agent, SEP-24 top ups     | Next    |
| 4         | x402 preread service, blind second reads                                       | Planned |

## Contributing

Contributions are welcome, including through
[Drips Wave](https://www.drips.network/wave). Read
[CONTRIBUTING.md](CONTRIBUTING.md) first; `pnpm ci:check`, `pnpm typecheck`
and `pnpm test` must pass before a pull request.

## Security

Please report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md). Everything runs on testnet with test funds; never
upload real patient data.

## License

[Apache 2.0](LICENSE)
