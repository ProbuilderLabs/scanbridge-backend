# Architecture

```mermaid
flowchart LR
  FE[scanbridge-frontend] -->|HTTP| API
  subgraph backend
    API[api] --> Q[(job queue in Postgres)]
    Q --> IA[intake agent]
    Q --> RA[router agent]
    Q --> KA[keeper agent]
    Q --> QA[qa agent]
    IDX[indexer] --> DB[(Postgres)]
    API --> DB
  end
  IDX -->|getEvents| RPC[Stellar RPC]
  RA & KA & QA -->|contract calls via OpenZeppelin Channels| RPC
```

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

| Agent  | Trigger                      | Action                                                     |
| ------ | ---------------------------- | ---------------------------------------------------------- |
| intake | upload completed             | check, encrypt, store, open the case                       |
| router | case opened or claim expired | rank eligible specialists, send offers                     |
| keeper | every minute                 | call `expire_open`, `expire_claim`, `finalize` when due    |
| qa     | report submitted             | check completeness, page the facility on critical findings |

## Milestones

- 0 (now): skeletons, health checks, schema, CI.
- 2: real intake, router, keeper, indexer projections, uploads.
- 3: smart account budget for the facility agent, ECG, QA agent.
- 4: x402 preread service, disputes, blind second reads.
