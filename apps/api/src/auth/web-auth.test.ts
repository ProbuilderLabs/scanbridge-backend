import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthError, createWebAuth } from "./web-auth.ts";

const server = Keypair.random();
const auth = createWebAuth({
  signer: server,
  networkPassphrase: Networks.TESTNET,
  homeDomain: "scanbridge.test",
  webAuthDomain: "api.scanbridge.test",
});

function sign(challenge: string, ...keys: Keypair[]) {
  const tx = TransactionBuilder.fromXDR(challenge, Networks.TESTNET);
  for (const key of keys) tx.sign(key);
  return tx.toEnvelope().toXDR("base64");
}

describe("web auth", () => {
  afterEach(() => vi.useRealTimers());

  it("accepts a challenge signed by the account", () => {
    const wallet = Keypair.random();
    const signed = sign(auth.challenge(wallet.publicKey()), wallet);
    expect(auth.verify(signed)).toBe(wallet.publicKey());
  });

  it("rejects a challenge the account did not sign", () => {
    const wallet = Keypair.random();
    const challenge = auth.challenge(wallet.publicKey());
    expect(() => auth.verify(challenge)).toThrow(AuthError);
    expect(() => auth.verify(sign(challenge, Keypair.random()))).toThrow(AuthError);
  });

  it("rejects a challenge from another server", () => {
    const wallet = Keypair.random();
    const other = createWebAuth({
      signer: Keypair.random(),
      networkPassphrase: Networks.TESTNET,
      homeDomain: "scanbridge.test",
      webAuthDomain: "api.scanbridge.test",
    });
    const signed = sign(other.challenge(wallet.publicKey()), wallet);
    expect(() => auth.verify(signed)).toThrow(AuthError);
  });

  it("rejects an expired challenge", () => {
    vi.useFakeTimers();
    const wallet = Keypair.random();
    const signed = sign(auth.challenge(wallet.publicKey()), wallet);
    vi.advanceTimersByTime(10 * 60_000);
    expect(() => auth.verify(signed)).toThrow(AuthError);
  });

  it("only issues challenges for plain accounts", () => {
    expect(() => auth.challenge("GNOTANACCOUNT")).toThrow(AuthError);
    expect(() =>
      auth.challenge("CCGMK2WTKCU5NJB4X4UU6XI2KYLOTNDJCPKIXPDJV6GEQGOJJFBU5DSE"),
    ).toThrow(AuthError);
  });

  it("rejects garbage", () => {
    expect(() => auth.verify("not xdr")).toThrow(AuthError);
  });
});
