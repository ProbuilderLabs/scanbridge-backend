export interface ChainHistoryEvent {
  source: "chain";
  kind: string;
  time: string;
  txHash: string;
}

export interface AgentHistoryAction {
  source: "agent";
  agent: string;
  decision: string;
  reason: string;
  time: string;
  txHash: string | null;
}

export type CaseHistoryItem = ChainHistoryEvent | AgentHistoryAction;

export interface CaseHistoryResponse {
  caseId: string;
  events: CaseHistoryItem[];
}
