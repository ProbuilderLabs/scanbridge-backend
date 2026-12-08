import { CasesErrorCode } from "@scanbridge/shared";
import { ContractCallError } from "@scanbridge/stellar";
import { describe, expect, it } from "vitest";
import type { AgentActionRecord, CaseToRoute } from "../queries.ts";
import type { Candidate } from "./ranking.ts";
import { type RouterDeps, runRouter } from "./router.ts";

const now = new Date("2026-12-08T12:00:00Z");

const routine: CaseToRoute = {
  id: 1n,
  facilityAddress: "GF",
  modality: 1,
  jurisdiction: "NG",
  urgency: "Routine",
  deadline: new Date("2026-12-09T12:00:00Z"),
};

const reader = (address: string, completed = 0): Candidate => ({
  address,
  completed,
  claimExpired: 0,
  disputesLost: 0,
  disputesWon: 0,
  activeCases: 0,
  timezone: "Africa/Lagos",
});

function setup(over: Partial<RouterDeps> & { cases?: CaseToRoute[]; pool?: Candidate[] } = {}) {
  const records: AgentActionRecord[] = [];
  const offers: { caseId: bigint; readers: string[]; until: Date }[] = [];
  const deps: RouterDeps = {
    findCases: async () => over.cases ?? [routine],
    previouslyOffered: async () => [],
    findCandidates: async (_c, _now, exclude) =>
      (over.pool ?? []).filter((r) => !exclude.includes(r.address)),
    isEligible: async () => true,
    offer: async (caseId, readers, until) => {
      offers.push({ caseId, readers, until });
      return { hash: "tx" };
    },
    hasDecision: async (caseId, decision) =>
      records.some((r) => r.caseId === caseId && r.decision === decision),
    record: async (r) => {
      records.push(r);
    },
    now: () => now,
    ...over,
  };
  return { deps, records, offers };
}

describe("runRouter", () => {
  it("offers a routine case to the single best reader for fifteen minutes", async () => {
    const { deps, offers, records } = setup({ pool: [reader("GA"), reader("GB", 40)] });

    expect(await runRouter(deps)).toEqual({ offered: 1, waiting: 0, failed: 0 });
    expect(offers).toEqual([
      { caseId: 1n, readers: ["GB"], until: new Date("2026-12-08T12:15:00Z") },
    ]);
    expect(records[0]).toMatchObject({ agent: "router", decision: "offer", txHash: "tx" });
    expect(records[0]?.input).toMatchObject({ readers: ["GB"], ranking: [{ address: "GB" }] });
  });

  it("goes wider for urgent and STAT cases", async () => {
    const pool = ["GA", "GB", "GC", "GD"].map((a) => reader(a));
    const urgent = setup({ cases: [{ ...routine, urgency: "Urgent" }], pool });
    await runRouter(urgent.deps);
    expect(urgent.offers[0]?.readers).toHaveLength(2);

    const stat = setup({ cases: [{ ...routine, urgency: "Stat" }], pool });
    await runRouter(stat.deps);
    expect(stat.offers[0]?.readers).toHaveLength(3);
  });

  it("skips readers the registry says are not eligible", async () => {
    const { deps, offers } = setup({
      pool: [reader("GA", 50), reader("GB", 10)],
      isEligible: async (address) => address !== "GA",
    });
    await runRouter(deps);
    expect(offers[0]?.readers).toEqual(["GB"]);
  });

  it("tries new readers once a shortlist has lapsed", async () => {
    const { deps, offers } = setup({
      pool: [reader("GA", 50), reader("GB", 10)],
      previouslyOffered: async () => ["GA"],
    });
    await runRouter(deps);
    expect(offers[0]?.readers).toEqual(["GB"]);
  });

  it("notes once when nobody is available", async () => {
    const { deps, records, offers } = setup({ pool: [] });
    expect(await runRouter(deps)).toEqual({ offered: 0, waiting: 1, failed: 0 });
    await runRouter(deps);
    expect(offers).toEqual([]);
    expect(records.map((r) => r.decision)).toEqual(["no_candidates"]);
  });

  it("notes once when every reader has had a chance", async () => {
    const { deps, records } = setup({
      pool: [reader("GA")],
      previouslyOffered: async () => ["GA"],
    });
    await runRouter(deps);
    await runRouter(deps);
    expect(records.map((r) => r.decision)).toEqual(["exhausted"]);
  });

  it("treats a case claimed mid flight as a skip, not a failure", async () => {
    const { deps, records } = setup({
      pool: [reader("GA")],
      offer: async () => {
        throw new ContractCallError("offer", "Error(Contract, #8)", CasesErrorCode.WrongStatus);
      },
    });
    expect(await runRouter(deps)).toEqual({ offered: 0, waiting: 0, failed: 0 });
    expect(records[0]).toMatchObject({ decision: "skip" });
  });

  it("logs other offer failures as errors", async () => {
    const { deps, records } = setup({
      pool: [reader("GA")],
      offer: async () => {
        throw new Error("rpc down");
      },
    });
    expect(await runRouter(deps)).toEqual({ offered: 0, waiting: 0, failed: 1 });
    expect(records[0]).toMatchObject({ decision: "error" });
  });

  it("caps the shortlist window at the claim deadline", async () => {
    const soon = new Date("2026-12-08T12:05:00Z");
    const { deps, offers } = setup({
      cases: [{ ...routine, deadline: soon }],
      pool: [reader("GA")],
    });
    await runRouter(deps);
    expect(offers[0]?.until).toEqual(soon);
  });

  it("sends a web push with modality and urgency only on offer and drops gone subscriptions", async () => {
    const sent: { endpoint: string; payload: { modality: number; urgency: string } }[] = [];
    const dropped: string[] = [];
    const activeSub = { endpoint: "https://push.example.test/active", p256dh: "k1", auth: "a1" };
    const goneSub = { endpoint: "https://push.example.test/gone", p256dh: "k2", auth: "a2" };

    const { deps } = setup({
      cases: [{ ...routine, modality: 4, urgency: "Stat" }],
      pool: [reader("GA", 30)],
      push: {
        findSubscriptions: async (readers) => (readers.includes("GA") ? [activeSub, goneSub] : []),
        send: async (sub, payload) => {
          sent.push({ endpoint: sub.endpoint, payload });
          return sub.endpoint === goneSub.endpoint ? "gone" : "sent";
        },
        drop: async (endpoint) => {
          dropped.push(endpoint);
        },
      },
    });

    expect(await runRouter(deps)).toEqual({ offered: 1, waiting: 0, failed: 0 });
    expect(sent).toEqual([
      { endpoint: activeSub.endpoint, payload: { modality: 4, urgency: "Stat" } },
      { endpoint: goneSub.endpoint, payload: { modality: 4, urgency: "Stat" } },
    ]);
    expect(Object.keys(sent[0]?.payload ?? {})).toEqual(["modality", "urgency"]);
    expect(dropped).toEqual([goneSub.endpoint]);
  });
});
