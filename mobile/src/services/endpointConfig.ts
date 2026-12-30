/**
 * Centralized NeerNetra API endpoint configuration.
 * Replaces scattered hardcoded/stale LAN IPs with prioritized cloud + LAN + emulator targets.
 */

export const SUPABASE_REST_URL = 'https://nratutjgjodkbysxyxem.supabase.co/rest/v1';
export const SUPABASE_ANON_KEY = 'sb_publishable_sqCaR-QnTPSE2PVW3FmCtg_AKwBWJpN';

export const CLOUD_ENDPOINTS: string[] = [
  'https://data-sih-three.vercel.app',
  'https://data-sih.vercel.app',
];

// Current host LAN IP first, then localhost (adb reverse), then Android emulator loopback
export const LOCAL_ENDPOINTS: string[] = [
  'http://192.168.31.205:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3000',
  'http://10.0.2.2:3000',
  'http://192.168.31.205:8000',
  'http://127.0.0.1:8000',
  'http://localhost:8000',
  'http://10.0.2.2:8000',
];

export const ALL_CANDIDATE_ENDPOINTS: string[] = [
  ...CLOUD_ENDPOINTS,
  ...LOCAL_ENDPOINTS,
];

let customGatewayUrl: string | null = null;

export function setCustomGatewayUrl(url: string | null) {
  customGatewayUrl = url ? url.replace(/\/+$/, '') : null;
}

export function getPrioritizedEndpoints(): string[] {
  const list = [...ALL_CANDIDATE_ENDPOINTS];
  if (customGatewayUrl) {
    return [customGatewayUrl, ...list.filter((u) => u !== customGatewayUrl)];
  }
  return list;
}

/**
 * Broadcasts a JSON POST to cloud AND local endpoints in parallel,
 * returning the first successful parsed JSON response (or null if offline).
 */
export async function postJsonParallel<T = any>(
  path: string,
  bodyObj: Record<string, any>,
  timeoutMs: number = 4500
): Promise<{ base: string; data: T } | null> {
  const jsonBody = JSON.stringify(bodyObj);
  const endpoints = getPrioritizedEndpoints();

  const tasks = endpoints.map(async (base) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), base.includes('vercel.app') ? timeoutMs : Math.min(timeoutMs, 1800));
    try {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: jsonBody,
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as T;
      return { base, data };
    } finally {
      clearTimeout(timer);
    }
  });

  try {
    // Promise.any is unavailable on older Hermes targets; implement first-success manually
    return await new Promise<{ base: string; data: T } | null>((resolve) => {
      let pending = tasks.length;
      let settled = false;
      for (const p of tasks) {
        p.then((val) => {
          if (!settled) {
            settled = true;
            resolve(val);
          }
        }).catch(() => {
          pending -= 1;
          if (pending <= 0 && !settled) {
            settled = true;
            resolve(null);
          }
        });
      }
    });
  } catch {
    return null;
  }
}

/**
 * Performs a fast GET against prioritized endpoints, returning the first OK JSON payload.
 */
export async function getJsonFast<T = any>(
  path: string,
  timeoutMs: number = 2500
): Promise<{ base: string; data: T } | null> {
  const endpoints = getPrioritizedEndpoints();
  for (const base of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), base.includes('vercel.app') ? timeoutMs : 1000);
    try {
      const res = await fetch(`${base}${path}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (res.ok) {
        const data = (await res.json()) as T;
        return { base, data };
      }
    } catch {
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
