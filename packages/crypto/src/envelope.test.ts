import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EnvelopeError,
  generateDataKey,
  open,
  parseMasterKey,
  seal,
  unwrapDataKey,
  wrapDataKey,
} from "./envelope.ts";

const master = randomBytes(32);
const scan = Buffer.from("DICM fake pixel data ".repeat(100));

describe("seal and open", () => {
  it("round trips with the same key and context", () => {
    const key = generateDataKey();
    const sealed = seal(scan, key, "study-1");
    expect(sealed.includes(scan.subarray(0, 20))).toBe(false);
    expect(open(sealed, key, "study-1")).toEqual(scan);
  });

  it("uses a fresh iv every time", () => {
    const key = generateDataKey();
    expect(seal(scan, key)).not.toEqual(seal(scan, key));
  });

  it("refuses the wrong key, the wrong context and tampered bytes", () => {
    const key = generateDataKey();
    const sealed = seal(scan, key, "study-1");
    expect(() => open(sealed, generateDataKey(), "study-1")).toThrow(EnvelopeError);
    expect(() => open(sealed, key, "study-2")).toThrow(/wrong context/);
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1;
    expect(() => open(tampered, key, "study-1")).toThrow(EnvelopeError);
  });

  it("rejects unknown versions and short input", () => {
    const key = generateDataKey();
    const sealed = seal(scan, key);
    sealed[0] = 9;
    expect(() => open(sealed, key)).toThrow(/known version/);
    expect(() => open(Buffer.alloc(5), key)).toThrow(/known version/);
  });

  it("checks key sizes", () => {
    expect(() => seal(scan, Buffer.alloc(16))).toThrow(/32 bytes/);
  });
});

describe("data keys", () => {
  it("wrap and unwrap under the master key", () => {
    const key = generateDataKey();
    const wrapped = wrapDataKey(key, master, "study-1");
    expect(typeof wrapped).toBe("string");
    expect(unwrapDataKey(wrapped, master, "study-1")).toEqual(key);
  });

  it("cannot be unwrapped for another study or with another master key", () => {
    const wrapped = wrapDataKey(generateDataKey(), master, "study-1");
    expect(() => unwrapDataKey(wrapped, master, "study-2")).toThrow(EnvelopeError);
    expect(() => unwrapDataKey(wrapped, randomBytes(32), "study-1")).toThrow(EnvelopeError);
  });

  it("parses a base64 master key and rejects the wrong length", () => {
    expect(parseMasterKey(master.toString("base64"))).toEqual(master);
    expect(() => parseMasterKey(randomBytes(16).toString("base64"))).toThrow(/32 bytes/);
  });
});
