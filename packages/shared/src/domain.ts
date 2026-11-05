// Mirrors scanbridge-shared in scanbridge-contracts. Keep values identical.

export const Modality = {
  XRAY: 1 << 0,
  ECG: 1 << 1,
  ULTRASOUND: 1 << 2,
  ECHO: 1 << 3,
  CT: 1 << 4,
  MRI: 1 << 5,
  MAMMOGRAM: 1 << 6,
  EEG: 1 << 7,
} as const;

export type ModalityKey = keyof typeof Modality;

export const ALL_MODALITIES = Object.values(Modality).reduce((all, flag) => all | flag, 0);

export interface ModalityInfo {
  key: ModalityKey;
  flag: number;
  label: string;
  specialist: string;
  /** Phase in which the modality is supported (see the plan, section 9). */
  phase: "mvp" | "phase2" | "phase3";
}

export const MODALITIES: readonly ModalityInfo[] = [
  { key: "XRAY", flag: Modality.XRAY, label: "X-ray", specialist: "Radiologist", phase: "mvp" },
  { key: "ECG", flag: Modality.ECG, label: "ECG", specialist: "Cardiologist", phase: "mvp" },
  {
    key: "ULTRASOUND",
    flag: Modality.ULTRASOUND,
    label: "Ultrasound",
    specialist: "Radiologist or sonologist",
    phase: "phase2",
  },
  {
    key: "ECHO",
    flag: Modality.ECHO,
    label: "Echocardiogram",
    specialist: "Cardiologist",
    phase: "phase2",
  },
  { key: "CT", flag: Modality.CT, label: "CT", specialist: "Radiologist", phase: "phase3" },
  { key: "MRI", flag: Modality.MRI, label: "MRI", specialist: "Radiologist", phase: "phase3" },
  {
    key: "MAMMOGRAM",
    flag: Modality.MAMMOGRAM,
    label: "Mammogram",
    specialist: "Breast radiologist",
    phase: "phase3",
  },
  { key: "EEG", flag: Modality.EEG, label: "EEG", specialist: "Neurologist", phase: "phase3" },
];

/** A single known modality, as used on a case. */
export function isSingleModality(flag: number): boolean {
  return flag > 0 && (flag & ~ALL_MODALITIES) === 0 && (flag & (flag - 1)) === 0;
}

/** A non empty set of known modalities, as held by a specialist. */
export function isValidModalitySet(flags: number): boolean {
  return flags > 0 && (flags & ~ALL_MODALITIES) === 0;
}

export const URGENCIES = ["Routine", "Urgent", "Stat"] as const;
export type Urgency = (typeof URGENCIES)[number];

export const CASE_STATUSES = [
  "Open",
  "Claimed",
  "Reported",
  "Disputed",
  "Paid",
  "Refunded",
  "Split",
] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export function isTerminalStatus(status: CaseStatus): boolean {
  return status === "Paid" || status === "Refunded" || status === "Split";
}

/** USDC on Stellar uses 7 decimals. */
export const USDC_DECIMALS = 7;

/** Error codes of the cases contract, as in `CasesError`. */
export const CasesErrorCode = {
  Unauthorized: 1,
  InvalidFee: 2,
  InvalidPrice: 3,
  InvalidWindow: 4,
  NotFacility: 5,
  InvalidModality: 6,
  CaseNotFound: 7,
  WrongStatus: 8,
  DeadlinePassed: 9,
  NotEligible: 10,
  NotOffered: 11,
  ConflictOfInterest: 12,
  InvalidOffer: 13,
  DeadlineNotReached: 14,
  InvalidShare: 15,
} as const;

/** Error codes of the registry contract, as in `RegistryError`. */
export const RegistryErrorCode = {
  Unauthorized: 1,
  AlreadyRegistered: 2,
  NotRegistered: 3,
  InvalidModalities: 4,
  InvalidJurisdictions: 5,
  LicenseExpired: 6,
} as const;
