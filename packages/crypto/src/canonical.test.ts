import { describe, expect, it } from "vitest";
import { CanonicalJsonError, canonicalJson, hashCanonical, sha256Hex } from "./canonical.ts";

describe("canonicalJson", () => {
  it("sorts keys at every depth and drops whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: "x" } })).toBe(
      '{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}',
    );
  });

  it("gives the same output whatever the key order", () => {
    const one = { modality: "XRAY", files: [{ sha: "aa", bytes: 10 }], version: 1 };
    const two = { version: 1, files: [{ bytes: 10, sha: "aa" }], modality: "XRAY" };
    expect(canonicalJson(one)).toBe(canonicalJson(two));
    expect(hashCanonical(one)).toBe(hashCanonical(two));
  });

  it("keeps array order, since order is meaning", () => {
    expect(hashCanonical([1, 2])).not.toBe(hashCanonical([2, 1]));
  });

  it("encodes strings and numbers like JSON", () => {
    expect(canonicalJson({ s: 'line\n"quote" é', n: -0.5, e: 1e21, t: true, z: null })).toBe(
      '{"e":1e+21,"n":-0.5,"s":"line\\n\\"quote\\" é","t":true,"z":null}',
    );
  });

  it("skips undefined object fields like JSON.stringify", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it("refuses values that are not JSON", () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ big: 1n })).toThrow(/bigint/);
    expect(() => canonicalJson({ when: new Date() })).toThrow(/plain objects/);
    expect(() => canonicalJson([() => 1])).toThrow(/\$\[0\]/);
  });
});

describe("sha256Hex", () => {
  it("matches the known digest of the empty string", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});
