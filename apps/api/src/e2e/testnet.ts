/**
 * Runs one case through ScanBridge on testnet, against a running API,
 * indexer and agents: upload, open_case, the router's offer, claim, the
 * reader's report, submit_report, the critical finding acknowledgement and
 * accept, checking what each side sees along the way.
 *
 * The facility and reader are stellar CLI identities made by
 * scanbridge-contracts/scripts/seed-testnet.sh. Their keys are read from the
 * CLI at run time and never written anywhere.
 *
 *   pnpm --filter @scanbridge/api e2e:testnet
 *
 * Optional: E2E_API_URL (default http://localhost:8787), E2E_FACILITY and
 * E2E_READER (identity names), E2E_PRICE (token units, default 1 USDC).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { hashCanonical } from "@scanbridge/crypto";
import { NETWORKS, resolveContractIds } from "@scanbridge/shared";
import { createInvoker } from "@scanbridge/stellar";
import { Keypair, nativeToScVal, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

const API = process.env.E2E_API_URL ?? "http://localhost:8787";
const RPC = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PRICE = BigInt(process.env.E2E_PRICE ?? "10000000");
const { passphrase } = NETWORKS.testnet;
const ids = resolveContractIds("testnet", {
  registry: process.env.REGISTRY_CONTRACT_ID,
  cases: process.env.CASES_CONTRACT_ID,
});
const TOKEN = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const DAY = 24 * 3600;

const identity = (name: string) =>
  Keypair.fromSecret(execFileSync("stellar", ["keys", "show", name], { encoding: "utf8" }).trim());
const facility = identity(process.env.E2E_FACILITY ?? "scanbridge-facility");
const reader = identity(process.env.E2E_READER ?? "scanbridge-reader");
const asFacility = createInvoker({ rpcUrl: RPC, networkPassphrase: passphrase, signer: facility });
const asReader = createInvoker({ rpcUrl: RPC, networkPassphrase: passphrase, signer: reader });

const started = Date.now();
function step(text: string) {
  console.log(`[${((Date.now() - started) / 1000).toFixed(0).padStart(4)} s] ${text}`);
}

function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`check failed: ${what}`);
}

async function api<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  if (typeof init.body === "string") headers.set("content-type", "application/json");
  const res = await fetch(`${API}${path}`, { ...init, headers });
  const body = await res.json().catch(() => null);
  if (!res.ok)
    throw new Error(`${init.method ?? "GET"} ${path}: ${res.status} ${JSON.stringify(body)}`);
  return body as T;
}

/** Polls until `probe` returns something truthy; the indexer and router run on timers. */
async function until<T>(
  what: string,
  probe: () => Promise<T | null | undefined | false>,
  ms = 180_000,
) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe().catch(() => null);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 3_000));
  }
}

async function signIn(key: Keypair) {
  const { transaction } = await api<{ transaction: string }>(`/v1/auth?account=${key.publicKey()}`);
  const tx = TransactionBuilder.fromXDR(transaction, passphrase);
  tx.sign(key);
  const { token } = await api<{ token: string }>("/v1/auth", {
    method: "POST",
    body: JSON.stringify({ transaction: tx.toXDR() }),
  });
  return token;
}

/** A small uncompressed DICOM, unique per run so the study hash is new. */
function sampleDicom(): Uint8Array {
  const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
  const u32 = (n: number) => [...u16(n & 0xffff), ...u16(n >>> 16)];
  const text = (s: string) => [...(s.length % 2 ? `${s} ` : s)].map((c) => c.charCodeAt(0));
  const el = (g: number, e: number, vr: string, value: number[]) =>
    ["OB", "OW"].includes(vr)
      ? [...u16(g), ...u16(e), ...text(vr), 0, 0, ...u32(value.length), ...value]
      : [...u16(g), ...u16(e), ...text(vr), ...u16(value.length), ...value];
  const syntax = [...text("1.2.840.10008.1.2.1".padEnd(20, "\0"))];
  const meta = el(0x0002, 0x0010, "UI", syntax);
  const size = 64;
  const pixels = Array.from({ length: size * size }, (_, i) => (i * 7 + started) & 0xff);
  return new Uint8Array([
    ...new Array(128).fill(0),
    ...text("DICM"),
    ...el(0x0002, 0x0000, "UL", u32(meta.length)),
    ...meta,
    ...el(0x0008, 0x0060, "CS", text("DX")),
    ...el(0x0028, 0x0002, "US", u16(1)),
    ...el(0x0028, 0x0004, "CS", text("MONOCHROME2")),
    ...el(0x0028, 0x0010, "US", u16(size)),
    ...el(0x0028, 0x0011, "US", u16(size)),
    ...el(0x0028, 0x0100, "US", u16(8)),
    ...el(0x7fe0, 0x0010, "OB", pixels),
  ]);
}

interface CaseView {
  case: { status: string; readerAddress: string | null; reportHash: string | null };
}
const caseStatus = (id: string, status: string) => () =>
  api<CaseView>(`/v1/cases/${id}`).then((d) => (d.case.status === status ? d.case : null));
const usdc = (key: Keypair) =>
  asFacility.read(TOKEN, "balance", [
    nativeToScVal(key.publicKey(), { type: "address" }),
  ]) as Promise<bigint>;

async function main() {
  step(`facility ${facility.publicKey()}`);
  step(`reader   ${reader.publicKey()}`);
  const funds = await usdc(facility);
  check(funds >= PRICE, `the facility holds ${funds} USDC units, needs ${PRICE}`);

  const facilityToken = await signIn(facility);
  const readerToken = await signIn(reader);
  step("both signed in with SEP-10");

  const file = sampleDicom();
  const form = new FormData();
  form.set("modality", "1");
  form.set("region", "Chest, PA");
  form.set("question", "End to end check: any acute finding?");
  form.append("file", new Blob([Buffer.from(file)]), "study.dcm");
  const upload = await api<{ studyId: string; studyHash: string }>("/v1/studies", {
    method: "POST",
    body: form,
    token: facilityToken,
  });
  step(`uploaded study ${upload.studyId}`);

  const opened = await asFacility.invoke(ids.cases, "open_case", [
    nativeToScVal(facility.publicKey(), { type: "address" }),
    nativeToScVal(1, { type: "u32" }),
    nativeToScVal("NG", { type: "symbol" }),
    xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Routine")]),
    nativeToScVal(PRICE, { type: "i128" }),
    xdr.ScVal.scvBytes(Buffer.from(upload.studyHash, "hex")),
    nativeToScVal(BigInt(DAY), { type: "u64" }),
    nativeToScVal(BigInt(DAY), { type: "u64" }),
  ]);
  const caseId = String(opened.returnValue);
  step(`open_case funded case #${caseId} (tx ${opened.hash})`);

  await api(`/v1/studies/${upload.studyId}/case`, {
    method: "POST",
    body: JSON.stringify({ caseId }),
    token: facilityToken,
  });
  await until("the indexer to see the case", caseStatus(caseId, "Open"));
  step("indexer shows the case open");

  const offer = await until("the router's offer", () =>
    api<{ offers: { caseId: string; brief: { question: string | null } | null }[] }>(
      "/v1/me/offers",
      { token: readerToken },
    ).then((o) => o.offers.find((x) => x.caseId === caseId)),
  );
  check(offer.brief?.question?.startsWith("End to end"), "the reader sees the clinical question");
  step("router offered the case and the reader sees the brief");

  await asReader.invoke(ids.cases, "claim", [
    nativeToScVal(reader.publicKey(), { type: "address" }),
    nativeToScVal(BigInt(caseId), { type: "u64" }),
  ]);
  await until("the claim to be indexed", caseStatus(caseId, "Claimed"));
  step("reader claimed the case");

  const study = await api<{ studyId: string; manifest: { files: { sha256: string }[] } }>(
    `/v1/cases/${caseId}/study`,
    { token: readerToken },
  );
  const res = await fetch(`${API}/v1/studies/${study.studyId}/files/0`, {
    headers: { authorization: `Bearer ${readerToken}` },
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  const sha = createHash("sha256").update(bytes).digest("hex");
  check(sha === study.manifest.files[0]?.sha256, "the reader's file matches the manifest");
  check(
    Buffer.compare(Buffer.from(bytes), Buffer.from(file)) === 0,
    "the reader gets the bytes uploaded",
  );
  step("reader opened the study and the file matches");

  const report = {
    version: 1 as const,
    caseId,
    modality: 1,
    reader: reader.publicKey(),
    technique: "Synthetic end to end study.",
    findings: [{ label: "Lungs", text: "Test finding, not a real patient." }],
    impression: "End to end check only.",
    critical: true,
    signedAt: new Date().toISOString(),
  };
  const local = hashCanonical(report);
  const saved = await api<{ reportHash: string }>(`/v1/cases/${caseId}/report`, {
    method: "PUT",
    body: JSON.stringify(report),
    token: readerToken,
  });
  check(saved.reportHash === local, "the API's report hash matches the local one");
  await asReader.invoke(ids.cases, "submit_report", [
    nativeToScVal(BigInt(caseId), { type: "u64" }),
    xdr.ScVal.scvBytes(Buffer.from(local, "hex")),
  ]);
  const reported = await until("the report to be indexed", caseStatus(caseId, "Reported"));
  check(reported.reportHash === local, "the indexed onchain hash is the signed one");
  step("report saved, hash checked and put onchain");

  const seen = await api<{ verified: boolean; report: { impression: string } }>(
    `/v1/cases/${caseId}/report`,
    { token: facilityToken },
  );
  check(
    seen.verified && seen.report.impression === report.impression,
    "the facility reads a verified report",
  );
  const alerts = await api<{ critical: { caseId: string }[] }>("/v1/me/critical", {
    token: facilityToken,
  });
  check(
    alerts.critical.some((a) => a.caseId === caseId),
    "the critical finding is listed",
  );
  await api(`/v1/cases/${caseId}/report/acknowledge`, { method: "POST", token: facilityToken });
  const after = await api<{ critical: { caseId: string }[] }>("/v1/me/critical", {
    token: facilityToken,
  });
  check(!after.critical.some((a) => a.caseId === caseId), "the acknowledged finding is cleared");
  step("facility read the verified report and acknowledged the critical finding");

  const before = await usdc(reader);
  await asFacility.invoke(ids.cases, "accept", [nativeToScVal(BigInt(caseId), { type: "u64" })]);
  await until("the payout to be indexed", caseStatus(caseId, "Paid"));
  const paid = (await usdc(reader)) - before;
  check(paid > 0n && paid < PRICE, `the reader was paid ${paid} units, less the fee`);
  step(`facility accepted; reader paid ${Number(paid) / 1e7} USDC`);
  step(`case #${caseId} went end to end`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
