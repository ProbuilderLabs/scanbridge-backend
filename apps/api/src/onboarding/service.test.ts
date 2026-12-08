import { hashCanonical } from "@scanbridge/crypto";
import { type Db, schema } from "@scanbridge/db";
import { freshTestDb, TEST_DATABASE_URL } from "@scanbridge/db/testing";
import type { OnchainRecord, ReaderApproval } from "@scanbridge/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOnboarding, type Profile, profileSchema } from "./service.ts";

const facilityProfile: Profile = {
  role: "facility",
  name: "Lagos Harbour Diagnostics",
  country: "NG",
};
const readerProfile: Profile = {
  role: "reader",
  displayName: "Dr Adaeze Okafor",
  country: "NG",
  licenceNumber: "MDCN/R/48213",
  modalities: 3,
  timezone: "Africa/Lagos",
};

describe("profileSchema", () => {
  it("accepts both profiles", () => {
    expect(profileSchema.safeParse(facilityProfile).success).toBe(true);
    expect(profileSchema.safeParse(readerProfile).success).toBe(true);
  });

  it("refuses bad countries, zones, flags, padding and extra fields", () => {
    const bad = [
      { ...facilityProfile, country: "Nigeria" },
      { ...facilityProfile, name: " Padded" },
      { ...facilityProfile, extra: 1 },
      { ...readerProfile, timezone: "Mars/Olympus" },
      { ...readerProfile, modalities: 0 },
      { ...readerProfile, modalities: 256 },
    ];
    for (const profile of bad) expect(profileSchema.safeParse(profile).success).toBe(false);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("onboarding", () => {
  let handle: Awaited<ReturnType<typeof freshTestDb>>;
  let db: Db;
  const chain = new Map<string, OnchainRecord>();
  const verified: { method: string; account: string; approval?: ReaderApproval }[] = [];
  const verifier = {
    address: Keypair.random().publicKey(),
    async verifyFacility(_v: string, facility: string) {
      verified.push({ method: "verify_facility", account: facility });
    },
    async verifyReader(_v: string, reader: string, approval: ReaderApproval) {
      verified.push({ method: "verify_reader", account: reader, approval });
    },
  };
  const registry = {
    getFacility: async (a: string) => chain.get(`facility:${a}`) ?? null,
    getReader: async (a: string) => chain.get(`reader:${a}`) ?? null,
  };
  const now = () => new Date("2026-12-08T12:00:00Z");
  const registeredAt = new Date("2026-12-08T11:59:00Z");

  beforeAll(async () => {
    handle = await freshTestDb(TEST_DATABASE_URL as string);
    db = handle.db;
  });
  afterAll(() => handle.close());
  beforeEach(() => {
    chain.clear();
    verified.length = 0;
  });

  it("saves a facility profile and approves it on the demo", async () => {
    const account = Keypair.random().publicKey();
    chain.set(`facility:${account}`, {
      profileHash: hashCanonical(facilityProfile),
      status: "Pending",
      registeredAt,
      country: "NG",
    });
    const onboarding = createOnboarding({ db, registry, verifier, now });
    expect(onboarding.autoApprove).toBe(true);
    expect(await onboarding.submit(account, facilityProfile)).toEqual({ status: "Active" });
    expect(verified).toEqual([{ method: "verify_facility", account }]);
    const [row] = await db
      .select()
      .from(schema.facilities)
      .where(eq(schema.facilities.accountAddress, account));
    expect(row).toMatchObject({
      name: "Lagos Harbour Diagnostics",
      country: "NG",
      status: "Pending",
    });
  });

  it("approves a reader for what they applied for, for a year", async () => {
    const account = Keypair.random().publicKey();
    const profileHash = hashCanonical(readerProfile);
    chain.set(`reader:${account}`, { profileHash, status: "Pending", registeredAt });
    const onboarding = createOnboarding({ db, registry, verifier, now });
    await onboarding.submit(account, readerProfile);
    expect(verified[0]?.approval).toEqual({
      modalities: 3,
      jurisdictions: ["NG"],
      licenseExpiry: new Date("2027-12-08T12:00:00Z"),
      credentialHash: profileHash,
    });
    const [row] = await db
      .select()
      .from(schema.readers)
      .where(eq(schema.readers.accountAddress, account));
    expect(row).toMatchObject({ displayName: "Dr Adaeze Okafor", timezone: "Africa/Lagos" });
  });

  it("only updates the profile when the indexer already made the row", async () => {
    const account = Keypair.random().publicKey();
    await db
      .insert(schema.readers)
      .values({ accountAddress: account, status: "Active", registeredAt });
    chain.set(`reader:${account}`, {
      profileHash: hashCanonical(readerProfile),
      status: "Active",
      registeredAt,
    });
    const onboarding = createOnboarding({ db, registry, verifier, now });
    expect(await onboarding.submit(account, readerProfile)).toEqual({ status: "Active" });
    expect(verified).toEqual([]);
    const [row] = await db
      .select()
      .from(schema.readers)
      .where(eq(schema.readers.accountAddress, account));
    expect(row).toMatchObject({ status: "Active", displayName: "Dr Adaeze Okafor" });
  });

  it("leaves the record Pending without a demo verifier", async () => {
    const account = Keypair.random().publicKey();
    chain.set(`facility:${account}`, {
      profileHash: hashCanonical(facilityProfile),
      status: "Pending",
      registeredAt,
      country: "NG",
    });
    const onboarding = createOnboarding({ db, registry, now });
    expect(onboarding.autoApprove).toBe(false);
    expect(await onboarding.submit(account, facilityProfile)).toEqual({ status: "Pending" });
  });

  it("refuses a missing record, a different profile and a suspended record", async () => {
    const account = Keypair.random().publicKey();
    const onboarding = createOnboarding({ db, registry, verifier, now });
    await expect(onboarding.submit(account, facilityProfile)).rejects.toMatchObject({
      reason: "not_registered",
    });

    chain.set(`facility:${account}`, {
      profileHash: hashCanonical({ ...facilityProfile, name: "Someone Else" }),
      status: "Pending",
      registeredAt,
      country: "NG",
    });
    await expect(onboarding.submit(account, facilityProfile)).rejects.toMatchObject({
      reason: "mismatch",
    });

    chain.set(`facility:${account}`, {
      profileHash: hashCanonical(facilityProfile),
      status: "Suspended",
      registeredAt,
      country: "NG",
    });
    await expect(onboarding.submit(account, facilityProfile)).rejects.toMatchObject({
      reason: "suspended",
    });
    expect(verified).toEqual([]);
  });
});
