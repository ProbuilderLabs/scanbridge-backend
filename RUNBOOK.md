# Runbook

What to check and do when something in the backend goes wrong.

## Health

| Service | Endpoint           | Healthy when                                    |
| ------- | ------------------ | ----------------------------------------------- |
| api     | `GET :8787/readyz` | RPC and database answer within 2 seconds        |
| indexer | `GET :8788/readyz` | lag behind the chain tip is at most 720 ledgers |
| agents  | logs               | no `keeper pass failed` or `router pass failed` |

720 ledgers is about an hour. Lag that keeps growing means the indexer is down
or RPC is failing.

## The indexer fell behind

Stellar RPC keeps about 7 days of events. Within that window, restart the
indexer and it catches up from its cursor in `indexer_cursors`.

Past that window the cursor points at events RPC no longer has. The indexer
clamps to the oldest ledger RPC still serves, so it keeps running, but the
events in between are missing from the projections. To repair:

1. Stop the indexer.
2. Get the missing range from a provider with full history, or from a Galexie
   data lake export.
3. Replay those events into `chain_events` and the projections. Inserts are
   keyed by event id, so replaying events already stored does nothing.
4. Start the indexer again.

## Rebuilding the projections

The projections (`facilities`, `readers`, `cases`, `offers`) can be dropped and
rebuilt, because the contracts are the source of truth:

```sql
truncate facilities, readers, cases, offers, chain_events, indexer_cursors;
```

This also clears the offchain profile fields kept on those rows (facility name,
reader display name and timezone), so export them first if they are filled in.

Then start the indexer with `INDEXER_START_LEDGER` set to the deploy ledger (on
testnet it defaults to the recorded one). This only works while RPC still has
those events.

## Agent calls failing

- Error code 8 (`WrongStatus`) or 14 (`DeadlineNotReached`): somebody else
  moved the case first, or the clocks differ a little. The agents log these
  and move on.
- `Unauthorized` on `offer`: the agent wallet lost the router role. Grant it
  again with the admin key:

  ```bash
  stellar contract invoke --id <cases> --network testnet -- grant_role \
    --account <agent address> --role router --caller <admin>
  ```

- `send failed` or `txBAD_SEQ`: two processes are using the same agent key.
  Run one agents process per key.
- Insufficient balance: top up the agent wallet with XLM for fees.

Every decision the agents take is in `agent_actions`, with the input it saw,
the reason and the transaction hash.

## Sign in keys

- `AUTH_SIGNING_SECRET` signs challenges. Changing it only invalidates
  challenges in flight, which last five minutes.
- `SESSION_SECRET` signs session tokens. Changing it signs everybody out; do
  it at once if it may have leaked.

## Master key

`MASTER_KEY` wraps every study's data key. Losing it makes every stored study
unreadable, so keep it in the secret store and a backup.

Rotation is not automated yet. To rotate: unwrap each `data_key_wrapped` with
the old key, wrap it with the new one, update the row, then switch the
environment. The sealed files themselves do not change.

## Hourly case reconciliation

The indexer runs a periodic reconciliation pass every `RECONCILE_INTERVAL_MS`
(default `3600000`, one hour). It queries every non-terminal row in `cases`
(`Open`, `Claimed`, `Reported`, `Disputed`), reads authoritative onchain state
via `get_case`, and repairs any drifted `status`, `reader_address`, or `price`.
Terminal cases (`Paid`, `Refunded`, `Split`) are skipped. Every repaired row is
logged as a warning with old and new values (`reconciled drifted case
projection against contract`).
