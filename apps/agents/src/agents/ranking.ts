/**
 * How the router picks readers. Kept pure and simple on purpose: every offer
 * stores the score breakdown, so anyone can see why a reader was chosen.
 */
import type { Urgency } from "@scanbridge/shared";

export interface Candidate {
  address: string;
  completed: number;
  claimExpired: number;
  disputesLost: number;
  disputesWon: number;
  /** Cases the reader currently holds (claimed, not yet reported). */
  activeCases: number;
  /** IANA time zone, for example `Africa/Lagos`. */
  timezone: string;
}

export interface Ranked {
  address: string;
  score: number;
  parts: { reliability: number; quality: number; load: number; daytime: number };
}

export const WEIGHTS = { reliability: 0.4, quality: 0.3, load: 0.2, daytime: 0.1 } as const;

/** Readers offered at once, by urgency. STAT goes wide so the fastest wins. */
export const OFFER_SIZE: Record<Urgency, number> = { Routine: 1, Urgent: 2, Stat: 3 };

/** How long a shortlist holds before the next readers are tried. */
export const OFFER_WINDOW_MS = 15 * 60 * 1000;

function localHour(timezone: string, at: Date): number {
  try {
    const hour = new Intl.DateTimeFormat("en-GB", {
      hour: "numeric",
      hourCycle: "h23",
      timeZone: timezone,
    }).format(at);
    return Number(hour);
  } catch {
    return at.getUTCHours();
  }
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export function score(c: Candidate, at: Date): Ranked {
  // Smoothed so a new reader starts in the middle, not at zero or one.
  const reliability = (c.completed + 1) / (c.completed + c.claimExpired + 2);
  const decided = c.completed + c.disputesLost + c.disputesWon;
  const quality = 1 - c.disputesLost / (decided + 2);
  const load = 1 / (1 + c.activeCases);
  const hour = localHour(c.timezone, at);
  const daytime = hour >= 8 && hour < 20 ? 1 : 0.5;
  const parts = {
    reliability: round(reliability),
    quality: round(quality),
    load: round(load),
    daytime,
  };
  const total =
    WEIGHTS.reliability * reliability +
    WEIGHTS.quality * quality +
    WEIGHTS.load * load +
    WEIGHTS.daytime * daytime;
  return { address: c.address, score: round(total), parts };
}

/** Best first; ties broken by address so the order is stable. */
export function rank(candidates: readonly Candidate[], at: Date): Ranked[] {
  return candidates
    .map((c) => score(c, at))
    .sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
}

/** When a shortlist ends: the offer window, but never past the claim deadline. */
export function offerUntil(now: Date, claimDeadline: Date): Date {
  return new Date(Math.min(now.getTime() + OFFER_WINDOW_MS, claimDeadline.getTime()));
}
