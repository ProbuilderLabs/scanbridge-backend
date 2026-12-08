/**
 * Onboarding after a wallet registers itself in the registry. The profile the
 * person typed is checked against the profile hash they signed onchain, then
 * its display fields are saved. On the testnet demo a verifier key approves
 * the record straight away; elsewhere it stays Pending for a person to check.
 */
import { hashCanonical } from "@scanbridge/crypto";
import { type Db, schema } from "@scanbridge/db";
import type { OnchainRecord, ReaderApproval } from "@scanbridge/stellar";
import { z } from "zod";

const country = z.string().regex(/^[A-Z]{2}$/, "a two letter country code");
const name = z
  .string()
  .min(2)
  .max(120)
  .refine((s) => s === s.trim(), "no spaces at either end");

function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const profileSchema = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("facility"), name, country }),
  z.strictObject({
    role: z.literal("reader"),
    displayName: name,
    country,
    licenceNumber: z.string().min(3).max(64),
    modalities: z
      .number()
      .int()
      .refine((n) => n > 0 && (n & ~0xff) === 0, "a set of modality flags"),
    timezone: z.string().max(64).refine(isTimeZone, "an IANA time zone"),
  }),
]);

export type Profile = z.infer<typeof profileSchema>;

export type OnboardingFailure = "not_registered" | "mismatch" | "suspended";

export class OnboardingError extends Error {
  override name = "OnboardingError";
  readonly reason: OnboardingFailure;
  constructor(reason: OnboardingFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface Verifier {
  address: string;
  verifyFacility(verifier: string, facility: string): Promise<unknown>;
  verifyReader(verifier: string, reader: string, approval: ReaderApproval): Promise<unknown>;
}

export interface OnboardingDeps {
  db: Db;
  registry: {
    getFacility(facility: string): Promise<OnchainRecord | null>;
    getReader(reader: string): Promise<OnchainRecord | null>;
  };
  /** Testnet demo only: approves new records as soon as their profile checks out. */
  verifier?: Verifier | undefined;
  now?: () => Date;
}

const YEAR_MS = 365 * 24 * 3600 * 1000;

export function createOnboarding({
  db,
  registry,
  verifier,
  now = () => new Date(),
}: OnboardingDeps) {
  return {
    autoApprove: verifier !== undefined,

    async submit(account: string, profile: Profile): Promise<{ status: string }> {
      const record =
        profile.role === "facility"
          ? await registry.getFacility(account)
          : await registry.getReader(account);
      if (!record) {
        throw new OnboardingError("not_registered", `no ${profile.role} record for this account`);
      }
      if (hashCanonical(profile) !== record.profileHash) {
        throw new OnboardingError("mismatch", "profile does not match the registered profile hash");
      }
      if (profile.role === "facility" && record.country !== profile.country) {
        throw new OnboardingError("mismatch", "country does not match the registered country");
      }
      if (record.status === "Suspended") {
        throw new OnboardingError("suspended", "this record is suspended");
      }

      const status = record.status as "Pending" | "Active";
      // The indexer may not have seen the registration yet, so the row is
      // created here if needed; its own insert then does nothing.
      if (profile.role === "facility") {
        await db
          .insert(schema.facilities)
          .values({
            accountAddress: account,
            country: profile.country,
            status,
            registeredAt: record.registeredAt,
            name: profile.name,
          })
          .onConflictDoUpdate({
            target: schema.facilities.accountAddress,
            set: { name: profile.name },
          });
      } else {
        await db
          .insert(schema.readers)
          .values({
            accountAddress: account,
            status,
            registeredAt: record.registeredAt,
            displayName: profile.displayName,
            timezone: profile.timezone,
          })
          .onConflictDoUpdate({
            target: schema.readers.accountAddress,
            set: { displayName: profile.displayName, timezone: profile.timezone },
          });
      }

      if (status === "Active" || !verifier) return { status };
      if (profile.role === "facility") {
        await verifier.verifyFacility(verifier.address, account);
      } else {
        await verifier.verifyReader(verifier.address, account, {
          modalities: profile.modalities,
          jurisdictions: [profile.country],
          licenseExpiry: new Date(now().getTime() + YEAR_MS),
          credentialHash: record.profileHash,
        });
      }
      // The indexer moves the row to Active when it reads the verify event.
      return { status: "Active" };
    },
  };
}

export type Onboarding = ReturnType<typeof createOnboarding>;
