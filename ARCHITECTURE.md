# Architecture

How the ScanBridge backend is put together: its services, how a case flows
through them, what it stores, and how it fails safely. Contract level detail
lives in the
[contracts architecture](https://github.com/ProbuilderLabs/scanbridge-contracts/blob/main/ARCHITECTURE.md).

## Contents

- [System overview](#system-overview)
- [Services](#services)
- [A case, end to end](#a-case-end-to-end)
- [Principles](#principles)
- [Authentication and access](#authentication-and-access)
- [Study and report storage](#study-and-report-storage)
- [Indexer](#indexer)
- [Agents](#agents)
- [Data model](#data-model)
- [Trust model](#trust-model)
- [Failure handling](#failure-handling)
- [Testing strategy](#testing-strategy)
- [Known limits and next steps](#known-limits-and-next-steps)

## System overview

```mermaid
flowchart LR
  FE[scanbridge-frontend] -->|HTTPS| API
  FW[Facility and reader wallets] -->|open_case, claim, submit_report, accept| RPC
  subgraph backend
    API[api] --> DB[(Postgres)]
    API --> OS[(Object store)]
    IDX[indexer] --> DB
    AG[agents: router, keeper] --> DB
  end
  IDX -->|getEvents| RPC[Stellar RPC]
  API -->|get_case, registry reads| RPC
  AG -->|offer, expire_open, expire_claim, finalize| RPC
  RPC --- C[registry and cases contracts]
```

The contracts own money, status and reputation. The backend owns what must
stay offchain (sealed studies and reports, the audit log) and keeps a
projection of the chain in Postgres for fast reads. Users sign their own
contract calls; the backend only signs the router's offers and the public
deadline calls.

## Services

| Service   | Process                        | Responsibility                                                        | Talks to                    |
| --------- | ------------------------------ | --------------------------------------------------------------------- | --------------------------- |
| `api`     | `apps/api`, port 8787          | Sign in, uploads, reports, reads for both portals and the public site | Postgres, object store, RPC |
| `indexer` | `apps/indexer`, health on 8788 | Pull contract events, store them raw, update projections              | RPC, Postgres               |
| `agents`  | `apps/agents`                  | Router and keeper on timers, each decision logged                     | Postgres, RPC               |

Shared code sits in `packages/`: `shared` (domain types mirrored from the
contracts, env loading, networks), `db` (schema and migrations), `stellar`
(event decoding, reads, signed calls), `crypto` (canonical hashing, envelope
encryption) and `storage` (disk or S3).

## A case, end to end

```mermaid
sequenceDiagram
  participant F as Facility browser
  participant A as api
  participant C as cases contract
  participant I as indexer
  participant R as router agent
  participant D as Reader browser
  F->>A: POST /v1/studies (deidentified files)
  A-->>F: study id and study hash
  F->>C: open_case(study hash, price)
  F->>A: POST /v1/studies/:id/case
  A->>C: get_case, check facility and hash
  C-->>I: case_opened
  I->>I: project case
  R->>C: offer(shortlist)
  D->>C: claim
  D->>A: GET /v1/studies/:id/files/:n
  D->>A: PUT /v1/cases/:id/report
  A-->>D: report hash
  D->>C: submit_report(report hash)
  F->>A: GET /v1/cases/:id/report (checked against the hash onchain)
  F->>C: accept, and the reader is paid
```

1. The facility signs in, its browser strips patient identifiers, and it
   posts the files to `POST /v1/studies`. The API checks each file by its
   content, seals it, and returns the study hash. The region and clinical
   question are sealed with the same key and are not part of the hash.
2. The facility's own wallet calls `open_case` with that hash, moving the
   price into escrow.
3. `POST /v1/studies/:id/case` links the study to the case only after reading
   the case onchain and matching the facility and hash.
4. The indexer projects `case_opened`; the router ranks eligible readers and
   sends an `offer`.
5. A reader claims onchain and opens the files. Only the reader holding the
   case may, and only while it is claimed, reported or disputed.
6. The reader saves the report with `PUT /v1/cases/:id/report`, which seals it
   and returns its canonical hash, then signs `submit_report` with that hash.
7. The facility reads the report, checked against the hash onchain. A
   critical finding stays on `GET /v1/me/critical` until the facility
   confirms it acted; the first confirmation, with its time and account, is
   kept.
8. The facility accepts or disputes, or the review window ends, and the
   contract pays. The keeper calls the deadline functions when nobody else
   has.

## Principles

- **The contracts are the source of truth.** Postgres projections can be
  dropped and rebuilt from events at any time.
- **No custody.** The backend never holds facility funds or user keys.
- **Patient identifiers never reach the backend.** The frontend strips them
  before upload; the backend stores only sealed content and hashes.
- **Rule based, auditable agents.** Every decision goes to `agent_actions`
  with its input and reason. An LLM could sit behind an interface later;
  nothing depends on one.
- **Idempotent workers.** The keeper may race anyone calling the same public
  functions; a call that fails because the case already moved is fine.
- **Validate at every edge.** zod checks env, HTTP bodies and RPC responses.

## Authentication and access

```mermaid
sequenceDiagram
  participant W as Wallet
  participant A as api
  participant R as registry
  W->>A: GET /v1/auth?account=G...
  A-->>W: challenge signed by AUTH_SIGNING_SECRET
  W->>A: POST /v1/auth (challenge signed by the account)
  A-->>W: session token (HS256, 8 hours)
  W->>A: request with Bearer token
  A->>R: is this account a verified facility or eligible reader now?
  A-->>W: response, or 403
```

- SEP-10 challenges are checked for both signatures, the network, the home
  domain and their five minute expiry. The SDK does not check time bounds,
  so the API does.
- The token proves identity only. Roles come from the registry on each
  request, so a suspension applies at once without revoking tokens.
- Study and report routes check the case onchain: the facility that opened
  it, or the reader currently holding it.

## Study and report storage

- Each study gets its own data key, AES-256-GCM, wrapped by `MASTER_KEY` with
  the study id as associated data, so a wrapped key cannot be moved to
  another study.
- Each file is sealed with the study id and its index as associated data.
  Object keys are `studies/<uuid>/<index>`; file names are never stored.
- The study hash is sha256 over a canonical JSON manifest of the file hashes,
  kinds and sizes, so the same files always give the same hash.
- Reports are sealed with the study's key. Their hash is taken over canonical
  JSON, the same way the reader's browser computes it before signing.
- Limits: 50 files per study, 100 MiB per file, 512 MiB per upload. File
  types are sniffed from content (DICOM, JPEG, PNG, PDF), never trusted from
  the name.

### Resumable uploads

A phone on a weak connection can upload each file in chunks over tus 1.0.0
(core, creation, termination and expiration), implemented in
`apps/api/src/routes/uploads.ts`.

- `POST /v1/uploads` with `Upload-Length` creates an upload for one file and
  returns its `Location`. `HEAD` gives the offset to resume from, `PATCH`
  sends the next chunk at exactly that offset, and a wrong offset gets 409
  with the offset the server has.
- Each upload has its own data key, wrapped by `MASTER_KEY` with the upload id
  as associated data. Each chunk is sealed with the upload id and its offset,
  and stored as its own object, `uploads/<uuid>/<offset>.<random>`, because S3
  cannot append. The random suffix and a conditional update on the offset
  mean two racing writers can never both land; the loser deletes its chunk.
- `POST /v1/studies` with `{ modality, region, question, uploads: [ids] }`
  opens the finished uploads in order, ingests them like a multipart upload,
  then deletes the uploads.
- Limits: 8 MiB per chunk, 100 unfinished uploads per facility, and uploads
  expire after 24 hours. The API sweeps expired uploads every hour.
- CORS allows the tus headers and exposes `Location`, `Upload-Offset`,
  `Upload-Length` and `Upload-Expires` to the browser.

## Indexer

- Polls `getEvents` for both contracts from a cursor kept in
  `indexer_cursors`, draining every page each tick.
- Stores each event raw in `chain_events`, keyed by its RPC event id, then
  updates the projections in the same transaction. Replaying an event that is
  already stored does nothing.
- Events it cannot decode are kept raw and reported, not projected.
- Records the transaction that settled each case, which powers payout links.
- Must not fall more than about 7 days behind, the event retention of Stellar
  RPC. [RUNBOOK.md](RUNBOOK.md) covers catching up and rebuilding.

## Agents

| Agent  | Trigger      | Action                                                                   |
| ------ | ------------ | ------------------------------------------------------------------------ |
| router | every 15 s   | Rank eligible readers, send offers, widen the list when an offer expires |
| keeper | every minute | Call `expire_open`, `expire_claim` and `finalize` when due               |
| qa     | milestone 3  | Check report completeness and page the facility on critical findings     |

The router score is open: reliability 0.4, quality 0.3, current load 0.2,
local daytime 0.1. Routine cases go to one reader at a time, urgent to two
and STAT to three. Offers last 15 minutes and never run past the claim
deadline.

Intake is not an agent. It runs inside the API request, because the facility
has to sign `open_case` itself.

## Data model

```mermaid
erDiagram
  facilities ||--o{ cases : opens
  readers ||--o{ cases : claims
  cases ||--o{ offers : "shortlists"
  studies ||--o| cases : "linked to"
  facilities ||--o{ uploads : "sends"
  cases ||--o| reports : has
  cases ||--o{ agent_actions : "decisions about"
```

| Table                             | Source             | Holds                                                           |
| --------------------------------- | ------------------ | --------------------------------------------------------------- |
| `facilities`, `readers`           | Indexer projection | Registry state, plus offchain profile fields                    |
| `cases`, `offers`                 | Indexer projection | Case status, money, deadlines, shortlists, settling transaction |
| `studies`                         | API                | Manifest, wrapped key, sealed brief, link to the case           |
| `uploads`                         | API                | Unfinished resumable uploads: offset, chunk list, wrapped key   |
| `reports`                         | API                | Sealed report, its hash, critical flag, acknowledgement         |
| `agent_actions`                   | Agents             | What each agent saw, decided and why, with the transaction      |
| `chain_events`, `indexer_cursors` | Indexer            | Raw events and how far each stream has been read                |

Migrations are generated by Drizzle (`pnpm --filter @scanbridge/db generate`)
and applied with `pnpm --filter @scanbridge/db migrate`.

## Trust model

| If this is compromised    | Worst case                                            | Limit                                                                             |
| ------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| `MASTER_KEY`              | Sealed studies and reports can be decrypted           | No patient identifiers are stored; re-wrap every study key (steps in the runbook) |
| `AUTH_SIGNING_SECRET`     | Forged sign in challenges                             | The frontend can pin the signing key; the key holds no funds                      |
| `SESSION_SECRET`          | Forged session tokens                                 | Roles still come from the registry; rotate to cut all sessions                    |
| `AGENT_SECRET_KEY`        | Bad shortlists, deadline calls sent early (they fail) | It has only the router role; it cannot move money                                 |
| Postgres                  | Wrong projections shown                               | Rebuild from chain events; payouts and refunds are onchain                        |
| The whole backend offline | Uploads, reads and offers stop                        | Escrow, payouts and refunds still work onchain                                    |

## Failure handling

| Situation                         | Behaviour                                                                                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| RPC unreachable                   | `/readyz` fails; the indexer and agents retry on their next tick                                                                                |
| Agent call loses a race           | `WrongStatus` or `DeadlineNotReached` is logged and skipped                                                                                     |
| Two processes share the agent key | Sequence errors; run one agents process per key                                                                                                 |
| Indexer behind less than 7 days   | It catches up from its cursor on restart                                                                                                        |
| Indexer behind more than 7 days   | It clamps to the oldest ledger RPC serves; replay the gap from full history                                                                     |
| Upload interrupted                | The client asks `HEAD /v1/uploads/:id` for the offset and sends the rest; chunks already stored are kept for 24 hours                           |
| Link interrupted                  | A study is linked only once its case exists onchain; the frontend keeps the study id and retries the link, so nothing is uploaded or paid twice |

## Testing strategy

| Layer    | What it covers                                                                  |
| -------- | ------------------------------------------------------------------------------- |
| Unit     | Ranking, deadlines, manifest and canonical hashing, envelope encryption, config |
| Route    | Every API route with fakes for RPC and storage, auth rules included             |
| Database | Projections, migrations and queries against a real Postgres                     |
| Storage  | Disk and S3 stores against a real S3 server                                     |
| Testnet  | `e2e:testnet` runs one case through the live contracts, API, indexer and agents |

## Known limits and next steps

- Sign in works for classic accounts with a master key; smart accounts
  (SEP-45) and multisig come with milestone 3.
- The QA agent is registered but does not act yet.
- Contract IDs are kept in `packages/shared`; they move to the
  `@probuilderlabs/scanbridge-contracts` package once it is published.
- A case event timeline per case needs the case id stored on `chain_events`.
- Planned: SEP-24 top ups, the x402 preread service and blind second reads.
