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

// Bind each isolated snapshot to the version read by that request.
const versions = new WeakMap<PersistedSurvivalLedgerState, string | null>();
const localBases = new WeakMap<PersistedSurvivalLedgerState, PersistedSurvivalLedgerState>();

export async function loadSurvivalLedger(bypassCache = false): Promise<PersistedSurvivalLedgerState> {
  if (!isFirestoreConfigured()) {
    if (process.env.VERCEL === "1") throw new Error("Firestore not configured");
    const base = global.__NEERNETRA_SURVIVAL_LEDGER__ ??= emptySurvivalLedger();
    const state = structuredClone(base);
    localBases.set(state, base);
    return state;
  }
  const { data, error, version } = await loadFirestoreStateDoc<PersistedSurvivalLedgerState>(
    SURVIVAL_LEDGER_DOC_ID, bypassCache
  );
  if (error || (data && (!data.victims || typeof data.victims !== "object"))) {
    throw new Error("Survival ledger unavailable");
  }
  const state = structuredClone({ ...emptySurvivalLedger(), ...data });
  if (bypassCache && version !== undefined) versions.set(state, version);
  return state;
}

export async function saveSurvivalLedger(state: PersistedSurvivalLedgerState): Promise<boolean> {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const prunedVictims: Record<string, PersistedSilentVictim> = {};
  const sorted = Object.values(state.victims || {})
    .filter((v) => v && v.detected_ms >= cutoff)
    .sort((a, b) => b.detected_ms - a.detected_ms);
  // Do not silently discard older active victims to make space.
  if (sorted.length > 1000) return false;
  for (const v of sorted) {
    prunedVictims[v.victim_id] = v;
  }
  const pruned: PersistedSurvivalLedgerState = {
    victims: prunedVictims,
    dispatches: state.dispatches || {},
    reset_all_ms: Number(state.reset_all_ms) || 0,
    updated_at_ms: Date.now(),
  };
  if (!isFirestoreConfigured()) {
    if (localBases.get(state) !== global.__NEERNETRA_SURVIVAL_LEDGER__) return false;
    global.__NEERNETRA_SURVIVAL_LEDGER__ = pruned;
    return true;
  }
  if (!versions.has(state) || Buffer.byteLength(JSON.stringify(pruned)) > 950000) return false;
  const res = await saveFirestoreStateDoc(SURVIVAL_LEDGER_DOC_ID, pruned, versions.get(state));
  return res.ok;
}
