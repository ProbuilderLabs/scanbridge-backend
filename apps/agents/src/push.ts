import { createPrivateKey, sign } from "node:crypto";
import type { Urgency } from "@scanbridge/shared";

export interface PushSubscriptionRecord {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * Offer notification payload sent over Web Push.
 * Strictly limited to modality and urgency — never patient details.
 */
export interface OfferPushPayload {
  modality: number;
  urgency: Urgency;
}

export type PushSendResult = "sent" | "gone" | "failed";

export type PushSender = (
  subscription: PushSubscriptionRecord,
  payload: OfferPushPayload,
) => Promise<PushSendResult>;

export interface VapidConfig {
  /** Base64url-encoded uncompressed P-256 public key (65 bytes). */
  publicKey: string;
  /** Base64url-encoded raw P-256 private key (32 bytes) or PEM string. */
  privateKey: string;
  /** Contact URI (`mailto:...` or `https://...`). */
  subject: string;
}

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function loadVapidPrivateKey(config: VapidConfig) {
  if (config.privateKey.includes("BEGIN")) {
    return createPrivateKey(config.privateKey);
  }
  const pubBytes = Buffer.from(config.publicKey, "base64url");
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error("VAPID_PUBLIC_KEY must be an uncompressed 65-byte P-256 key (base64url)");
  }
  const x = pubBytes.subarray(1, 33).toString("base64url");
  const y = pubBytes.subarray(33, 65).toString("base64url");
  return createPrivateKey({
    key: { kty: "EC", crv: "P-256", x, y, d: config.privateKey },
    format: "jwk",
  });
}

/** Builds an RFC 8292 VAPID ES256 JWT for the push service origin. */
export function createVapidJwt(
  audience: string,
  config: VapidConfig,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const header = toBase64Url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = toBase64Url(
    JSON.stringify({ aud: audience, exp: nowSec + 12 * 3600, sub: config.subject }),
  );
  const signingInput = `${header}.${claims}`;
  const key = loadVapidPrivateKey(config);
  const sig = sign("sha256", Buffer.from(signingInput), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${sig.toString("base64url")}`;
}

/**
 * Sends a VAPID-authenticated Web Push notification for a new offer.
 * Returns `"gone"` when the push service responds with 404 or 410 so the
 * caller can drop the expired subscription.
 */
export function createVapidPushSender(
  config: VapidConfig,
  fetchImpl: typeof fetch = fetch,
): PushSender {
  return async (subscription, payload) => {
    const origin = new URL(subscription.endpoint).origin;
    const jwt = createVapidJwt(origin, config);
    const body = JSON.stringify({
      type: "offer",
      modality: payload.modality,
      urgency: payload.urgency,
    });
    const res = await fetchImpl(subscription.endpoint, {
      method: "POST",
      headers: {
        Authorization: `vapid t=${jwt}, k=${config.publicKey}`,
        TTL: "900",
        Urgency: payload.urgency === "Stat" ? "high" : "normal",
        "Content-Type": "application/json",
      },
      body,
    });
    if (res.status === 404 || res.status === 410) return "gone";
    if (res.ok) return "sent";
    return "failed";
  };
}
