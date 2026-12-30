/**
 * Shared in-memory state store for Landslide 1/3rd Sector Quorum Consensus
 * and USAR Building Collapse Sentinels on Next.js serverless/Node runtime.
 * Automatically synchronizes with FastAPI backend (http://127.0.0.1:8000) when available.
 */

export interface LandslideSectorState {
  sector_id: string;
  sector_name: string;
  lat: number;
  lng: number;
  total_active_phones: number;
  quorum_threshold: number;
  status: "MONITORING" | "PENDING_QUORUM" | "CONFIRMED_LANDSLIDE" | "RESOLVED_SAFE";
  reporting_devices: string[];
  reports: Array<{
    id: string;
    device_uuid: string;
    tremor_g: number;
    frequency_hz: number;
    duration_s: number;
    timestamp_sec: number;
    received_at: string;
  }>;
  first_detected_at?: string | null;
  last_report_at?: string | null;
  latest_tremor_g: number;
  latest_frequency_hz: number;
  confirmed_at?: string | null;
  has_active_directive?: boolean;
}

export interface DeviceFallReport {
  device_id: string;
  phone_model?: string;
  peak_g: number;
  free_fall_ms?: number;
  confidence?: number;
  timestamp: string;
  lat?: number;
  lng?: number;
  notes?: string;
}

export interface CollapseClusterState {
  cluster_id: string;
  status: "PENDING_QUORUM" | "CONFIRMED_COLLAPSE" | "RESOLVED_SAFE";
  priority: string;
  centroid_lat: number;
  centroid_lng: number;
  radius_meters: number;
  reporting_devices: string[];
  reporting_devices_details?: DeviceFallReport[];
  trapped_headcount: number;
  total_active_phones?: number;
  quorum_threshold?: number;
  first_detected_at: string;
  last_report_at: string;
  max_peak_g: number;
  average_confidence: number;
  elapsed_seconds: number;
  dispatched?: boolean;
  dispatched_at?: string | null;
  area_name?: string;
  disaster_type?: string;
  disaster_title?: string;
  disaster_description?: string;
  confirmation_evidence?: string;
  is_confirmed?: boolean;
}

export function isValidGps(lat: unknown, lng: unknown): boolean {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false;
  if (Math.abs(la) > 90 || Math.abs(ln) > 180) return false;
  if (Math.abs(la) < 0.001 && Math.abs(ln) < 0.001) return false;
  return true;
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/** Collapse quorum: minimum 3 distinct fallen phones within 100m, scaling with 1/3rd of active nearby nodes. */
export function computeCollapseThreshold(activeNodes: number): number {
  return Math.max(3, Math.ceil(Math.max(3, activeNodes) / 3));
}

/** Landslide 1/3rd sector quorum: minimum 2 distinct phones within 2.5km (avoids 1-phone false alarms when N=3..6). */
export function computeLandslideThreshold(activeNodes: number): number {
  return Math.max(2, Math.ceil(Math.max(3, activeNodes) / 3));
}

/** Excludes synthetic/admin/simulated IDs from contaminating real active-node denominators. */
export function isCountableActiveDevice(id: unknown): boolean {
  const s = String(id || "").trim().toLowerCase();
  if (!s) return false;
  if (
    s.startsWith("admin_") ||
    s.startsWith("peer_node_") ||
    s.startsWith("peer_ls_") ||
    s.startsWith("sim_ls_") ||
    s.startsWith("sim_") ||
    s.includes("mock") ||
    s.includes("dummy") ||
    s.includes("synthetic") ||
    s.includes("test_")
  ) {
    return false;
  }
  return true;
}

export function normalizeSectorId(lat: number, lng: number, explicit?: string): string {
  const trimmed = String(explicit || "").trim();
  if (trimmed) {
    return trimmed.replace(/[.\-\s]/g, "_");
  }
  return `sector_${lat.toFixed(2).replace(/[.-]/g, "_")}_${lng.toFixed(2).replace(/[.-]/g, "_")}`;
}

export interface StormAlertState {
  id: string;
  device_uuid: string;
  severity: "NORMAL" | "SQUALL_WARNING" | "CLOUDBURST_CRITICAL";
  pressure_delta_hpa: number;
  current_pressure_hpa: number;
  baseline_pressure_hpa: number;
  lat: number;
  lng: number;
  timestamp: string;
  notes: string;
}

interface SentinelGlobalState {
  sectors: Record<string, LandslideSectorState>;
  directives: Array<any>;
  collapseClusters: Record<string, CollapseClusterState>;
  stormAlerts: StormAlertState[];
}

declare global {
  // eslint-disable-next-line no-var
  var __neernetra_sentinel_state: SentinelGlobalState | undefined;
}

function initDefaultState(): SentinelGlobalState {
  return {
    sectors: {},
    directives: [],
    collapseClusters: {},
    stormAlerts: [],
  };
}

export function getGlobalState(): SentinelGlobalState {
  if (!global.__neernetra_sentinel_state) {
    global.__neernetra_sentinel_state = initDefaultState();
  }
  if (!global.__neernetra_sentinel_state.stormAlerts) {
    global.__neernetra_sentinel_state.stormAlerts = [];
  }
  return global.__neernetra_sentinel_state;
}

export const BACKEND_URL = process.env.BACKEND_URL || "http://127.0.0.1:8000";

export async function proxyToBackend<T>(path: string, options?: RequestInit): Promise<T | null> {
  // On Vercel serverless without explicit custom BACKEND_URL, bypass external proxy immediately
  if (process.env.VERCEL || (!process.env.BACKEND_URL && process.env.NODE_ENV === "production")) {
    return null;
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 250);
    const res = await fetch(`${BACKEND_URL}${path}`, {
      ...options,
      signal: controller.signal,
      cache: "no-store",
    });
    clearTimeout(timeout);
    if (res.ok) {
      return (await res.json()) as T;
    }
  } catch {}
  return null;
}
