# Architecture

```mermaid
flowchart LR
  FE[scanbridge-frontend] -->|HTTP| API
  FW[facility wallet] -->|open_case| RPC
  subgraph backend
    API[api] --> DB[(Postgres)]
    API --> S3[(S3: sealed studies)]
    IDX[indexer] --> DB
    KA[keeper agent] --> DB
    RA[router agent] --> DB
  end
  IDX -->|getEvents| RPC[Stellar RPC]
  API -->|get_case reads| RPC
  RA & KA -->|signed contract calls| RPC
```

## A case, end to end

1. The facility signs in with its wallet (SEP-10), then its browser
   deidentifies the study and posts it to `POST /v1/studies`. The API checks file types and limits, seals every file
   with a fresh data key and returns the study hash. The region and clinical question for the reader are sealed with
   the same key; they are not part of the hash.
2. The facility's own wallet calls `open_case` with that hash, which moves the
   price into escrow. The backend never holds facility funds or keys.
3. The facility app calls `POST /v1/studies/:id/case`. The API reads the case
   from the contract and links it only if the facility and hash match.
4. The indexer sees `case_opened` and projects the case into Postgres.
5. The router ranks eligible readers and sends an `offer` onchain.
6. A reader claims onchain, then opens the files through
   `GET /v1/studies/:id/files/:n`, which only answers the reader holding the
   case while it is claimed, reported or disputed.
7. The reader saves the report with `PUT /v1/cases/:id/report`, which seals it
   with the study's key and returns its canonical hash, then signs
   `submit_report` with that hash. The facility reads it through
   `GET /v1/cases/:id/report`, which checks the text against the hash onchain.
   A critical report stays on `GET /v1/me/critical` until the facility
   confirms it acted with `POST /v1/cases/:id/report/acknowledge`. The first
   acknowledgement, with its time and account, is kept.
8. The facility accepts or disputes, or the review window ends, and the
   contract pays. The keeper calls the public deadline functions when nobody
   else has.

## Principles

- **The contracts are the source of truth.** Postgres holds projections the
  indexer rebuilds from events, plus offchain data (studies, reports, audit log).
- **Agents are rule based and auditable.** Every decision is written to
  `agent_actions` with its input and reason. An LLM can be added behind an
  interface later; nothing depends on one.
- **Patient identifiers never reach the backend.** The frontend strips them
  before upload.
- **Idempotent workers.** The keeper may race with anyone else calling the public
  deadline functions; a failed call because the case already moved is fine.
- **The indexer must not fall behind more than about 7 days**, the default event
  retention of Stellar RPC.

## Agents

| Agent  | Trigger        | Action                                                       |
| ------ | -------------- | ------------------------------------------------------------ |
| keeper | every minute   | call `expire_open`, `expire_claim`, `finalize` when due      |
| router | every 15 s     | rank eligible readers, send offers, widen the list on expiry |
| qa     | report (later) | check completeness, page the facility on critical findings   |

Intake is not an agent: it runs inside the API request, because the facility
has to sign `open_case` itself.

The router score is transparent: reliability 0.4, quality 0.3, current load
0.2, local daytime 0.1. Routine cases go to one reader at a time, urgent to two
and STAT to three. Offers last 15 minutes, never past the claim deadline.

## Study storage

- One data key per study, AES-256-GCM, wrapped by `MASTER_KEY` with the study
  id as associated data, so a wrapped key cannot be moved to another study.
- Each file is sealed with the study id and file index as associated data.
- Object keys are `studies/<uuid>/<index>`. File names are never stored.
- The study hash is sha256 over a canonical JSON manifest of the file hashes,
  so the same files always give the same hash.

## Milestones

- 0: skeletons, health checks, schema, CI.
- 2 (now): indexer projections, keeper, router, read API, sealed uploads.
- 3: smart account budget for the facility agent, ECG, QA agent.
- 4: x402 preread service, disputes, blind second reads.
