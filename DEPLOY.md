# Deploying the testnet demo

The demo runs on free plans with no card:

| Piece                     | Where                               |
| ------------------------- | ----------------------------------- |
| API, agents and indexer   | One Render free web service         |
| Postgres and study files  | One Supabase free project           |
| Keeping the service awake | UptimeRobot, a ping every 5 minutes |
| Frontend                  | Vercel (see the frontend README)    |

The three apps run in one process (`apps/service`), which runs the database
migrations first. One process uses about 130 MB, well inside Render's 512 MB.

## Before you start

- **Timing.** A new database is filled by reading contract events from the
  testnet deploy onwards. Stellar RPC only keeps about 7 days of events, so this
  works only while the deploy ledger (6,133,400) is still in that window, that
  is until about 14 December 2026. After that, cases and registrations made
  before the oldest ledger RPC keeps will be missing (see RUNBOOK.md, "The
  indexer fell behind").
- **One agent key, one process.** The agents on Render use `AGENT_SECRET_KEY`.
  Stop any local `pnpm dev` that uses the same key while Render runs, or the two
  will fight over the account's sequence number (`txBAD_SEQ`).
- **File size.** Supabase's free plan stores files of at most 50 MB. The API
  accepts files up to 100 MB, so very large DICOM studies will fail on the demo.
  X-ray photos and most single images are far smaller.

## 1. Supabase: database and storage

1. Sign in at supabase.com with GitHub and create a project.
   - Region: **Central EU (Frankfurt)**, next to the Render service.
   - Set a database password and keep it; it goes into the connection string.
2. **Database connection.** Click **Connect** at the top of the project.
   - Choose **Session pooler** (Render cannot reach the direct connection,
     which is IPv6 only).
   - Copy the URI. It looks like
     `postgresql://postgres.<ref>:<password>@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`.
   - Put your password in place of `[YOUR-PASSWORD]`. If the password has
     characters such as `@`, `#` or `/`, URL encode them.
   - Add `?sslmode=require` to the end. This is `DATABASE_URL`.
3. **Storage keys.** Go to **Storage → S3 Configuration** (Project Settings →
   Storage in some layouts).
   - Make sure the S3 connection is enabled.
   - Copy the **Endpoint** (`https://<ref>.storage.supabase.co/storage/v1/s3`).
     This is `S3_ENDPOINT`.
   - Copy the **Region** (for example `eu-central-1`). This is `S3_REGION`.
   - Click **New access key**. Copy the access key ID and the secret; the secret
     is shown once. These are `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`.
4. You do not need to create the bucket. The API creates `scanbridge-studies`
   on its first start. Afterwards, check under **Storage** that the bucket is
   **not** public. Files in it are sealed, but it should still be private.

## 2. Secrets

Run these on your own machine. Never commit the values or paste them anywhere
but Render.

| Variable               | How to get it                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| `MASTER_KEY`           | New one for the demo: `node -e "console.log(crypto.randomBytes(32).toString('base64'))"`             |
| `SESSION_SECRET`       | New one, the same command                                                                            |
| `AUTH_SIGNING_SECRET`  | `stellar keys show scanbridge-auth`; its public key is the frontend's `NEXT_PUBLIC_AUTH_SIGNING_KEY` |
| `AGENT_SECRET_KEY`     | `stellar keys show scanbridge-router`, the key that holds the router role on the cases contract      |
| `DEMO_VERIFIER_SECRET` | `stellar keys show scanbridge-verifier`, the key that holds the verifier role on the registry        |

Keep `MASTER_KEY` somewhere safe as well: losing it makes every stored study
unreadable.

`DEMO_VERIFIER_SECRET` is for the testnet demo only. With it set, the API
approves every new facility and specialist as soon as they sign up, so anyone
can try the app without waiting for a person. The API refuses to start with it
on any network but testnet or local. Leave it unset wherever real licences
matter. Render does not ask for it on its own (the blueprint only asks for
values when the service is first created): add it in the service's
**Environment** tab. Afterwards `https://scanbridge-api.onrender.com/v1/onboarding`
should answer `{"autoApprove":true}`.

## 3. Render: the service

1. Sign in at render.com with GitHub. Allow Render to see the
   `ProbuilderLabs/scanbridge-backend` repository.
2. Click **New → Blueprint**, pick the repository and the `main` branch. Render
   reads `render.yaml` and shows one service, `scanbridge-api`, on the free plan.
3. Fill in the values it asks for:

   | Variable                                                                  | Value                                                                 |
   | ------------------------------------------------------------------------- | --------------------------------------------------------------------- |
   | `DATABASE_URL`                                                            | From Supabase, step 1.2                                               |
   | `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`    | From Supabase, step 1.3                                               |
   | `MASTER_KEY`, `SESSION_SECRET`, `AUTH_SIGNING_SECRET`, `AGENT_SECRET_KEY` | From step 2                                                           |
   | `AUTH_WEB_DOMAIN`                                                         | `scanbridge-api.onrender.com` (the service's own host, no `https://`) |
   | `AUTH_HOME_DOMAIN`                                                        | For now `localhost`; set it to the Vercel host in step 5              |
   | `CORS_ORIGINS`                                                            | For now `http://localhost:3000`; add the Vercel address in step 5     |

   If Render gives the service a different address (when the name is taken it
   adds a suffix), use that host for `AUTH_WEB_DOMAIN` instead.
4. Click **Apply**. The first build takes a few minutes. When it is live, open
   `https://scanbridge-api.onrender.com/readyz`. It should say
   `{"status":"ready",...}`.
5. In the **Logs** tab you should see `api listening`, `agents started` and
   `indexer started`, then `indexed` lines while the indexer catches up from the
   deploy ledger.

## 4. Vercel: the frontend

Deploy `ProbuilderLabs/scanbridge-frontend` on Vercel with:

| Variable                       | Value                                  |
| ------------------------------ | -------------------------------------- |
| `NEXT_PUBLIC_API_URL`          | `https://scanbridge-api.onrender.com`  |
| `NEXT_PUBLIC_STELLAR_NETWORK`  | `testnet`                              |
| `NEXT_PUBLIC_AUTH_SIGNING_KEY` | `stellar keys address scanbridge-auth` |

Leave the other `NEXT_PUBLIC_` variables empty.

## 5. Connect the two

Back in Render, open the service's **Environment** tab and set:

- `CORS_ORIGINS` to the Vercel address, for example
  `https://scanbridge.vercel.app`. Exact origin, no trailing slash. Keep
  `http://localhost:3000` too, comma separated, if you want local frontends to
  reach the demo API.
- `AUTH_HOME_DOMAIN` to the Vercel host, for example `scanbridge.vercel.app`.

Save; Render redeploys. Then sign in on the Vercel site with a registered
facility or reader wallet.

## 6. Keep it awake

Render stops a free service after 15 minutes without requests, and the agents
and indexer stop with it. To keep it running:

1. Sign in at uptimerobot.com (free, no card).
2. Add an **HTTP(s)** monitor for `https://scanbridge-api.onrender.com/healthz`
   every 5 minutes.

Render gives 750 free hours a month, enough for one service running all month.
If it ever does stop, the next request wakes it in up to a minute, and the
indexer and keeper carry on from where they stopped.

## Updating

Every push to `main` redeploys the service. Migrations run on start, so there
is nothing else to do.
