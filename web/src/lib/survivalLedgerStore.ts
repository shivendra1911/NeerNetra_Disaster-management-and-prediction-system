import { isFirestoreConfigured, loadFirestoreStateDoc, saveFirestoreStateDoc } from "@/lib/firestoreStore";

export type SilenceCause = "BATTERY_DEAD" | "LEFT_RANGE" | "SUSPECT_SILENT" | "SILENT_CLUSTER";
export type VictimResolution = "ACTIVE" | "DISPATCHED" | "RECOVERED" | "RESCUED" | "DISMISSED";

export interface PersistedSilentVictim {
  victim_id: string;
  victim_name: string;
  cause: SilenceCause;
  lat: number;
  lng: number;
  area_name: string;
  accuracy_radius_m: number;
  last_bat: number;
  last_rssi_dbm: number;
  rssi_slope: number;
  phi: number;
  victim_seq: number;
  victim_last_seen_ms: number;
  detected_ms: number;
  shock_corroborated: boolean;
  confidence: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  victim_sig_status: "VERIFIED" | "LEGACY_UNSIGNED" | "INVALID_SIG";
  witness_sig_status: "VERIFIED" | "LEGACY_UNSIGNED" | "INVALID_SIG";
  sealed_origin: boolean;
  witnesses: string[];
  cluster_id?: string;
  triage_score: number;
  resolution: VictimResolution;
  resolved_at_ms?: number;
  resolved_by?: string;
  simulated: boolean;
}

export interface PersistedSurvivalLedgerState {
  victims: Record<string, PersistedSilentVictim>;
  dispatches: Record<string, string>; // cluster_id -> dispatched_at_iso
  reset_all_ms: number;
  updated_at_ms: number;
}

export const SURVIVAL_LEDGER_DOC_ID = "survival_ledger";

declare global {
  var __NEERNETRA_SURVIVAL_LEDGER__: PersistedSurvivalLedgerState | undefined;
}

function emptySurvivalLedger(): PersistedSurvivalLedgerState {
  return {
    victims: {},
    dispatches: {},
    reset_all_ms: 0,
    updated_at_ms: 0,
  };
}

export async function loadSurvivalLedger(bypassCache = false): Promise<PersistedSurvivalLedgerState> {
  if (!global.__NEERNETRA_SURVIVAL_LEDGER__) {
    global.__NEERNETRA_SURVIVAL_LEDGER__ = emptySurvivalLedger();
  }
  if (!isFirestoreConfigured()) {
    return global.__NEERNETRA_SURVIVAL_LEDGER__;
  }
  const { data } = await loadFirestoreStateDoc<PersistedSurvivalLedgerState>(
    SURVIVAL_LEDGER_DOC_ID,
    bypassCache
  );
  if (data && data.victims && typeof data.victims === "object") {
    const merged: PersistedSurvivalLedgerState = {
      victims: data.victims,
      dispatches: data.dispatches || {},
      reset_all_ms: Number(data.reset_all_ms) || 0,
      updated_at_ms: Number(data.updated_at_ms) || 0,
    };
    global.__NEERNETRA_SURVIVAL_LEDGER__ = merged;
    return merged;
  }
  return global.__NEERNETRA_SURVIVAL_LEDGER__;
}

export async function saveSurvivalLedger(state: PersistedSurvivalLedgerState): Promise<boolean> {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const prunedVictims: Record<string, PersistedSilentVictim> = {};
  const sorted = Object.values(state.victims || {})
    .filter((v) => v && v.detected_ms >= cutoff)
    .sort((a, b) => b.detected_ms - a.detected_ms)
    .slice(0, 200);
  for (const v of sorted) {
    prunedVictims[v.victim_id] = v;
  }
  const pruned: PersistedSurvivalLedgerState = {
    victims: prunedVictims,
    dispatches: state.dispatches || {},
    reset_all_ms: Number(state.reset_all_ms) || 0,
    updated_at_ms: Date.now(),
  };
  global.__NEERNETRA_SURVIVAL_LEDGER__ = pruned;
  if (!isFirestoreConfigured()) return true;
  const res = await saveFirestoreStateDoc(SURVIVAL_LEDGER_DOC_ID, pruned);
  return res.ok;
}
