import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createSessions } from "../auth/session.ts";
import { createWebAuth } from "../auth/web-auth.ts";
import { authRoutes } from "./auth.ts";

const deps = {
  webAuth: createWebAuth({
    signer: Keypair.random(),
    networkPassphrase: Networks.TESTNET,
    homeDomain: "scanbridge.test",
    webAuthDomain: "api.scanbridge.test",
  }),
  sessions: createSessions({ secret: "s".repeat(32), issuer: "scanbridge", ttlSeconds: 600 }),
  networkPassphrase: Networks.TESTNET,
};
const app = authRoutes(deps);

async function signIn(wallet: Keypair, json = true) {
  const res = await app.request(`/auth?account=${wallet.publicKey()}`);
  const { transaction } = (await res.json()) as { transaction: string };
  const tx = TransactionBuilder.fromXDR(transaction, Networks.TESTNET);
  tx.sign(wallet);
  const xdr = tx.toEnvelope().toXDR("base64");
  return app.request("/auth", {
    method: "POST",
    ...(json
      ? {
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ transaction: xdr }),
        }
      : { body: new URLSearchParams({ transaction: xdr }) }),
  });
}

describe("auth routes", () => {
  it("hands out a challenge with the network passphrase", async () => {
    const res = await app.request(`/auth?account=${Keypair.random().publicKey()}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ network_passphrase: Networks.TESTNET });
  });

  it("refuses a challenge for a bad account", async () => {
    expect((await app.request("/auth?account=nope")).status).toBe(400);
    expect((await app.request("/auth")).status).toBe(400);
  });

  it("signs in with a signed challenge, as JSON or a form", async () => {
    const wallet = Keypair.random();
    for (const json of [true, false]) {
      const res = await signIn(wallet, json);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { token: string; account: string };
      expect(body.account).toBe(wallet.publicKey());
      expect(await deps.sessions.verify(body.token)).toBe(wallet.publicKey());
    }
  });

  it("refuses an unsigned challenge", async () => {
    const res = await app.request(`/auth?account=${Keypair.random().publicKey()}`);
    const { transaction } = (await res.json()) as { transaction: string };
    const post = await app.request("/auth", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction }),
    });
    expect(post.status).toBe(401);
  });

  it("serves /me for a signed in account", async () => {
    const wallet = Keypair.random();
    const { token } = (await (await signIn(wallet)).json()) as { token: string };
    const me = await app.request("/me", { headers: { authorization: `Bearer ${token}` } });
    expect(await me.json()).toEqual({ account: wallet.publicKey(), facility: null, reader: null });
    expect((await app.request("/me")).status).toBe(401);
  });
});
