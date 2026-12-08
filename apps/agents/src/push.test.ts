import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createVapidJwt, createVapidPushSender } from "./push.ts";

function makeVapidPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" }) as { x: string; y: string; d: string };
  const pubUncompressed = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]).toString("base64url");
  expect(publicKey).toBeDefined();
  return {
    publicKey: pubUncompressed,
    privateKey: jwk.d,
    subject: "mailto:alerts@scanbridge.local",
  };
}

const SUB = {
  endpoint: "https://push.example.test/v1/sub-1",
  p256dh: "p256dh-key",
  auth: "auth-key",
};

describe("VAPID web push sender", () => {
  it("signs an ES256 VAPID JWT and posts modality + urgency only", async () => {
    const config = makeVapidPair();
    const jwt = createVapidJwt("https://push.example.test", config, 1_700_000_000);
    expect(jwt.split(".")).toHaveLength(3);

    const fetchMock = vi.fn(async () => new Response(null, { status: 201 }));
    const send = createVapidPushSender(config, fetchMock as unknown as typeof fetch);
    const result = await send(SUB, { modality: 2, urgency: "Stat" });

    expect(result).toBe("sent");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(SUB.endpoint);
    expect((init.headers as Record<string, string>).Authorization).toMatch(/^vapid t=.+, k=.+$/);
    expect((init.headers as Record<string, string>).Urgency).toBe("high");
    expect(JSON.parse(String(init.body))).toEqual({
      type: "offer",
      modality: 2,
      urgency: "Stat",
    });
  });

  it("returns gone on HTTP 410 and 404", async () => {
    const config = makeVapidPair();
    const send410 = createVapidPushSender(
      config,
      vi.fn(async () => new Response(null, { status: 410 })) as unknown as typeof fetch,
    );
    expect(await send410(SUB, { modality: 1, urgency: "Routine" })).toBe("gone");

    const send404 = createVapidPushSender(
      config,
      vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch,
    );
    expect(await send404(SUB, { modality: 1, urgency: "Urgent" })).toBe("gone");
  });
});
