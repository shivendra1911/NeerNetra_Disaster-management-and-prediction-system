import { isFirestoreConfigured, loadFirestoreStateDoc, saveFirestoreStateDoc } from "@/lib/firestoreStore";

export interface PersistedCollapseReport {
  device_id: string;
  phone_model: string;
  lat: number;
  lng: number;
  peak_g: number;
  free_fall_ms: number;
  confidence: number;
  timestamp: string;
  row_ms: number;
  cluster_id?: string;
  area_name?: string;
  total_active_phones?: number;
  simulated?: boolean;
  notes?: string;
}

export interface PersistedCollapseState {
  reports: PersistedCollapseReport[];
  dispatches: Record<string, string>;
  resolved_clusters: Record<string, number>; // cluster_id -> resolved_at_ms
  resolved_devices: Record<string, number>; // device_id -> safe_at_ms
  reset_all_ms: number;
}

export interface PersistedLandslideReport {
  device_id: string;
  sector_id: string;
  sector_name?: string;
  lat: number;
  lng: number;
  tremor_g: number;
  frequency_hz: number;
  duration_s: number;
  timestamp: string;
  row_ms: number;
  total_active_phones?: number;
  simulated?: boolean;
}

export interface PersistedLandslideState {
  reports: PersistedLandslideReport[];
  reset_by_sector: Record<string, number>; // sector_id -> reset_at_ms
  resolved_devices: Record<string, number>; // device_id -> safe_at_ms
  reset_all_ms: number;
}

export const COLLAPSE_DOC_ID = "collapse_state";
export const LANDSLIDE_DOC_ID = "landslide_state";

declare global {
  var __NEERNETRA_COLLAPSE_DOC__: PersistedCollapseState | undefined;
  var __NEERNETRA_LANDSLIDE_DOC__: PersistedLandslideState | undefined;
}

function emptyCollapseState(): PersistedCollapseState {
  return {
    reports: [],
    dispatches: {},
    resolved_clusters: {},
    resolved_devices: {},
    reset_all_ms: 0,
  };
}

function emptyLandslideState(): PersistedLandslideState {
  return {
    reports: [],
    reset_by_sector: {},
    resolved_devices: {},
    reset_all_ms: 0,
  };
}

export async function loadCollapseState(bypassCache = false): Promise<PersistedCollapseState> {
  if (!global.__NEERNETRA_COLLAPSE_DOC__) {
    global.__NEERNETRA_COLLAPSE_DOC__ = emptyCollapseState();
  }
  if (!isFirestoreConfigured()) {
    return global.__NEERNETRA_COLLAPSE_DOC__;
  }
  const { data } = await loadFirestoreStateDoc<PersistedCollapseState>(COLLAPSE_DOC_ID, bypassCache);
  if (data && Array.isArray(data.reports)) {
    const merged: PersistedCollapseState = {
      reports: data.reports.slice(-250),
      dispatches: data.dispatches || {},
      resolved_clusters: data.resolved_clusters || {},
      resolved_devices: data.resolved_devices || {},
      reset_all_ms: Number(data.reset_all_ms) || 0,
    };
    global.__NEERNETRA_COLLAPSE_DOC__ = merged;
    return merged;
  }
  return global.__NEERNETRA_COLLAPSE_DOC__;
}

export async function saveCollapseState(state: PersistedCollapseState): Promise<boolean> {
  const cutoff = Date.now() - 45 * 60_000;
  const pruned: PersistedCollapseState = {
    reports: (state.reports || []).filter((r) => r.row_ms >= cutoff).slice(-250),
    dispatches: state.dispatches || {},
    resolved_clusters: Object.fromEntries(
      Object.entries(state.resolved_clusters || {}).filter(([, ms]) => ms >= cutoff)
    ),
    resolved_devices: Object.fromEntries(
      Object.entries(state.resolved_devices || {}).filter(([, ms]) => ms >= cutoff)
    ),
    reset_all_ms: Number(state.reset_all_ms) || 0,
  };
  global.__NEERNETRA_COLLAPSE_DOC__ = pruned;
  if (!isFirestoreConfigured()) return true;
  const res = await saveFirestoreStateDoc(COLLAPSE_DOC_ID, pruned);
  return res.ok;
}

export async function loadLandslideState(bypassCache = false): Promise<PersistedLandslideState> {
  if (!global.__NEERNETRA_LANDSLIDE_DOC__) {
    global.__NEERNETRA_LANDSLIDE_DOC__ = emptyLandslideState();
  }
  if (!isFirestoreConfigured()) {
    return global.__NEERNETRA_LANDSLIDE_DOC__;
  }
  const { data } = await loadFirestoreStateDoc<PersistedLandslideState>(LANDSLIDE_DOC_ID, bypassCache);
  if (data && Array.isArray(data.reports)) {
    const merged: PersistedLandslideState = {
      reports: data.reports.slice(-250),
      reset_by_sector: data.reset_by_sector || {},
      resolved_devices: data.resolved_devices || {},
      reset_all_ms: Number(data.reset_all_ms) || 0,
    };
    global.__NEERNETRA_LANDSLIDE_DOC__ = merged;
    return merged;
  }
  return global.__NEERNETRA_LANDSLIDE_DOC__;
}

export async function saveLandslideState(state: PersistedLandslideState): Promise<boolean> {
  const cutoff = Date.now() - 45 * 60_000;
  const pruned: PersistedLandslideState = {
    reports: (state.reports || []).filter((r) => r.row_ms >= cutoff).slice(-250),
    reset_by_sector: Object.fromEntries(
      Object.entries(state.reset_by_sector || {}).filter(([, ms]) => ms >= cutoff)
    ),
    resolved_devices: Object.fromEntries(
      Object.entries(state.resolved_devices || {}).filter(([, ms]) => ms >= cutoff)
    ),
    reset_all_ms: Number(state.reset_all_ms) || 0,
  };
  global.__NEERNETRA_LANDSLIDE_DOC__ = pruned;
  if (!isFirestoreConfigured()) return true;
  const res = await saveFirestoreStateDoc(LANDSLIDE_DOC_ID, pruned);
  return res.ok;
}
