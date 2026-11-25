// The whole facility to reader path through the real app: sign in, upload,
// link, then reading the study back as each party.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import { Modality } from "@scanbridge/shared";
import type { OnchainCase } from "@scanbridge/stellar";
import { createFsStore } from "@scanbridge/storage";
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { createSessions } from "./auth/session.ts";
import { createWebAuth } from "./auth/web-auth.ts";
import { createIntake } from "./intake/service.ts";

const facility = Keypair.random();
const reader = Keypair.random();
const stranger = Keypair.random();
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe.skipIf(!TEST_DATABASE_URL)("upload to reading flow", () => {
  let handle: Awaited<ReturnType<typeof freshTestDb>>;
  let dir: string;
  let app: ReturnType<typeof createApp>;
  const onchain = new Map<bigint, OnchainCase>();

  async function signIn(wallet: Keypair) {
    const res = await app.request(`/v1/auth?account=${wallet.publicKey()}`);
    const { transaction } = (await res.json()) as { transaction: string };
    const tx = TransactionBuilder.fromXDR(transaction, Networks.TESTNET);
    tx.sign(wallet);
    const post = await app.request("/v1/auth", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction: tx.toEnvelope().toXDR("base64") }),
    });
    const { token } = (await post.json()) as { token: string };
    return (path: string, init: RequestInit = {}) =>
      app.request(path, {
        ...init,
        headers: { ...init.headers, authorization: `Bearer ${token}` },
      });
  }

  beforeAll(async () => {
    handle = await freshTestDb(TEST_DATABASE_URL as string);
    dir = await mkdtemp(join(tmpdir(), "scanbridge-flow-"));
    const intake = createIntake({
      db: handle.db,
      store: createFsStore(dir),
      masterKey: randomBytes(32),
      cases: { getCase: async (id) => onchain.get(id) ?? null },
    });
    app = createApp({
      version: "x",
      logger: pino({ level: "silent" }),
      checks: {},
      db: handle.db,
      intake,
      auth: {
        networkPassphrase: Networks.TESTNET,
        webAuth: createWebAuth({
          signer: Keypair.random(),
          networkPassphrase: Networks.TESTNET,
          homeDomain: "scanbridge.test",
          webAuthDomain: "api.scanbridge.test",
        }),
        sessions: createSessions({ secret: "f".repeat(32), issuer: "t", ttlSeconds: 600 }),
      },
    });
    await handle.db.insert(schema.facilities).values({
      accountAddress: facility.publicKey(),
      country: "NG",
      status: "Active",
      registeredAt: new Date(),
    });
  });
  afterAll(async () => {
    await handle.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("gets a study from the facility to the reader holding the case", async () => {
    const asFacility = await signIn(facility);
    const me = await asFacility("/v1/me");
    expect(await me.json()).toMatchObject({ facility: { status: "Active" }, reader: null });

    const form = new FormData();
    form.set("modality", String(Modality.XRAY));
    form.append("file", new Blob([png]), "chest.png");
    const upload = await asFacility("/v1/studies", { method: "POST", body: form });
    expect(upload.status).toBe(201);
    const { studyId, studyHash } = (await upload.json()) as { studyId: string; studyHash: string };

    // The facility's wallet opens case 1 onchain with that hash.
    onchain.set(1n, {
      facility: facility.publicKey(),
      modality: Modality.XRAY,
      studyHash,
      status: "Open",
      price: 10_000_000n,
      claimWindow: 3600,
      reportWindow: 3600,
    });
    const link = await asFacility(`/v1/studies/${studyId}/case`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ caseId: "1" }),
    });
    expect(link.status).toBe(200);

    // The indexer projects the claim.
    await handle.db.insert(schema.cases).values({
      id: 1n,
      facilityAddress: facility.publicKey(),
      readerAddress: reader.publicKey(),
      modality: Modality.XRAY,
      jurisdiction: "NG",
      urgency: "Routine",
      price: 10_000_000n,
      status: "Claimed",
      openedAt: new Date(),
    });

    const asReader = await signIn(reader);
    const file = await asReader(`/v1/studies/${studyId}/files/0`);
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(png);

    const asStranger = await signIn(stranger);
    expect((await asStranger(`/v1/studies/${studyId}/files/0`)).status).toBe(404);
    const steal = await asStranger(`/v1/studies/${studyId}/case`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ caseId: "1" }),
    });
    expect(steal.status).toBe(404);
  });
});
