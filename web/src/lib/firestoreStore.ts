import crypto from "crypto";

export interface AlertRow {
  id?: string;
  device_id?: string | null;
  lat?: number | null;
  lng?: number | null;
  status?: string | null;
  sos_type?: string | null;
  battery_level?: number | null;
  notes?: string | null;
  created_at: string;
  [key: string]: any;
}

interface FirestoreCreds {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

interface CacheState {
  rows: AlertRow[];
  fetchedAtMs: number;
  backoffUntilMs: number;
  inFlight: Promise<AlertRow[]> | null;
}

declare global {
  var __NEERNETRA_FS_TOKEN__: { token: string; expiresAt: number } | undefined;
  var __NEERNETRA_FS_CACHE__: CacheState | undefined;
}

const COLLECTION = "sos_alerts";
const STATE_COLLECTION = "neernetra_state";
const READ_CACHE_TTL_MS = 12_000; // Share 1 Firestore query across all routes for 12s
const STATE_CACHE_TTL_MS = 6_000; // Single-doc read (1 read!) cached for 6s
const RATE_LIMIT_BACKOFF_MS = 15_000;
const QUERY_LIMIT = 150;

function getCache(): CacheState {
  if (!global.__NEERNETRA_FS_CACHE__) {
    global.__NEERNETRA_FS_CACHE__ = {
      rows: [],
      fetchedAtMs: 0,
      backoffUntilMs: 0,
      inFlight: null,
    };
  }
  return global.__NEERNETRA_FS_CACHE__;
}

function getCreds(): FirestoreCreds | null {
  try {
    const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (rawJson) {
      const parsed = JSON.parse(rawJson);
      if (parsed.project_id && parsed.client_email && parsed.private_key) {
        return {
          projectId: String(parsed.project_id),
          clientEmail: String(parsed.client_email),
          privateKey: String(parsed.private_key).replace(/\\n/g, "\n"),
        };
      }
    }
    const projectId = process.env.FIREBASE_PROJECT_ID || "";
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL || "";
    const privateKey = (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
    if (projectId && clientEmail && privateKey) {
      return { projectId, clientEmail, privateKey };
    }
  } catch {}
  return null;
}

export function isFirestoreConfigured(): boolean {
  return getCreds() !== null;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function getAccessToken(creds: FirestoreCreds): Promise<string> {
  const now = Date.now();
  if (global.__NEERNETRA_FS_TOKEN__ && global.__NEERNETRA_FS_TOKEN__.expiresAt > now + 60_000) {
    return global.__NEERNETRA_FS_TOKEN__.token;
  }

  const iat = Math.floor(now / 1000);
  const exp = iat + 3600;
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: creds.clientEmail,
      scope: "https://www.googleapis.com/auth/datastore",
      aud: "https://oauth2.googleapis.com/token",
      iat,
      exp,
    })
  );
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claim}`);
  signer.end();
  const signature = base64Url(signer.sign(creds.privateKey));
  const assertion = `${header}.${claim}.${signature}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    cache: "no-store",
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`OAuth token exchange failed (${res.status}): ${errText.slice(0, 120)}`);
  }
  const data = await res.json();
  const token = String(data.access_token || "");
  const expiresIn = Number(data.expires_in) || 3600;
  global.__NEERNETRA_FS_TOKEN__ = { token, expiresAt: now + expiresIn * 1000 };
  return token;
}

function toFsValue(v: any): any {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { nullValue: null };
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  return { stringValue: typeof v === "string" ? v : JSON.stringify(v) };
}

function fromFsValue(v: any): any {
  if (!v || typeof v !== "object") return null;
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return Boolean(v.booleanValue);
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("stringValue" in v) return String(v.stringValue);
  if ("timestampValue" in v) return String(v.timestampValue);
  return null;
}

function docToRow(doc: any): AlertRow {
  const fields = doc?.fields || {};
  const row: AlertRow = {
    id: doc?.name ? String(doc.name).split("/").pop() : undefined,
    created_at: "",
  };
  for (const [k, val] of Object.entries(fields)) {
    row[k] = fromFsValue(val);
  }
  if (!row.created_at) {
    row.created_at = String(doc?.createTime || new Date().toISOString());
  }
  return row;
}

function rowToDocFields(row: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined) continue;
    fields[k] = toFsValue(v);
  }
  return fields;
}

async function fsCommitWrites(creds: FirestoreCreds, token: string, writes: any[]): Promise<void> {
  if (writes.length === 0) return;
  const url = `https://firestore.googleapis.com/v1/projects/${creds.projectId}/databases/(default)/documents:commit`;
  for (let i = 0; i < writes.length; i += 400) {
    const chunk = writes.slice(i, i + 400);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ writes: chunk }),
      cache: "no-store",
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Firestore commit failed (${res.status}): ${txt.slice(0, 140)}`);
    }
  }
}

async function fsFetchRecentCached(creds: FirestoreCreds, token: string, bypassCache = false): Promise<AlertRow[]> {
  const cache = getCache();
  const now = Date.now();

  if (!bypassCache && cache.rows.length > 0 && now - cache.fetchedAtMs < READ_CACHE_TTL_MS) {
    return cache.rows;
  }
  if (!bypassCache && now < cache.backoffUntilMs) {
    if (cache.rows.length > 0) return cache.rows;
    throw new Error("Firestore quota backoff active (retrying shortly)");
  }
  if (cache.inFlight) {
    return cache.inFlight;
  }

  const p = (async () => {
    const url = `https://firestore.googleapis.com/v1/projects/${creds.projectId}/databases/(default)/documents:runQuery`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: COLLECTION }],
          orderBy: [{ field: { fieldPath: "created_at" }, direction: "DESCENDING" }],
          limit: QUERY_LIMIT,
        },
      }),
      cache: "no-store",
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      if (res.status === 429) {
        cache.backoffUntilMs = Date.now() + RATE_LIMIT_BACKOFF_MS;
        if (cache.rows.length > 0) return cache.rows;
      }
      throw new Error(`Firestore query failed (${res.status}): ${txt.slice(0, 140)}`);
    }
    const arr = (await res.json()) as any[];
    const out: AlertRow[] = [];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item?.document) out.push(docToRow(item.document));
      }
    }
    cache.rows = out;
    cache.fetchedAtMs = Date.now();
    cache.backoffUntilMs = 0;
    return out;
  })();

  cache.inFlight = p;
  try {
    return await p;
  } finally {
    cache.inFlight = null;
  }
}

type Filter =
  | { op: "eq"; col: string; val: any }
  | { op: "neq"; col: string; val: any }
  | { op: "in"; col: string; vals: any[] }
  | { op: "gte"; col: string; val: any };

function matchesFilters(row: AlertRow, filters: Filter[]): boolean {
  for (const f of filters) {
    const rv = row[f.col];
    if (f.op === "eq") {
      if (String(rv ?? "") !== String(f.val ?? "")) return false;
    } else if (f.op === "neq") {
      if (String(rv ?? "") === String(f.val ?? "")) return false;
    } else if (f.op === "in") {
      if (!f.vals.some((x) => String(x) === String(rv ?? ""))) return false;
    } else if (f.op === "gte") {
      if (rv === null || rv === undefined) return false;
      if (f.col === "created_at") {
        if ((Date.parse(String(rv)) || 0) < (Date.parse(String(f.val)) || 0)) return false;
      } else if (Number.isFinite(Number(rv)) && Number.isFinite(Number(f.val))) {
        if (Number(rv) < Number(f.val)) return false;
      } else if (String(rv) < String(f.val)) {
        return false;
      }
    }
  }
  return true;
}

export class FirestoreAlertQuery {
  private mode: "select" | "insert" | "update" | "delete" = "select";
  private insertRows: Record<string, any>[] = [];
  private updatePatch: Record<string, any> = {};
  private filters: Filter[] = [];
  private orderCol: string | null = null;
  private orderAsc = false;
  private limitNum = QUERY_LIMIT;

  select(_cols?: string) {
    if (this.mode !== "insert" && this.mode !== "update" && this.mode !== "delete") {
      this.mode = "select";
    }
    return this;
  }

  insert(rows: Record<string, any> | Record<string, any>[]) {
    this.mode = "insert";
    this.insertRows = Array.isArray(rows) ? rows : [rows];
    return this;
  }

  update(patch: Record<string, any>) {
    this.mode = "update";
    this.updatePatch = patch || {};
    return this;
  }

  delete() {
    this.mode = "delete";
    return this;
  }

  eq(col: string, val: any) {
    this.filters.push({ op: "eq", col, val });
    return this;
  }

  neq(col: string, val: any) {
    this.filters.push({ op: "neq", col, val });
    return this;
  }

  in(col: string, vals: any[]) {
    this.filters.push({ op: "in", col, vals: Array.isArray(vals) ? vals : [] });
    return this;
  }

  gte(col: string, val: any) {
    this.filters.push({ op: "gte", col, val });
    return this;
  }

  order(col: string, opts?: { ascending?: boolean }) {
    this.orderCol = col;
    this.orderAsc = Boolean(opts?.ascending);
    return this;
  }

  limit(n: number) {
    this.limitNum = Math.max(1, Math.min(Number(n) || QUERY_LIMIT, 500));
    return this;
  }

  private async execute(): Promise<{ data: any; error: { message: string } | null }> {
    const creds = getCreds();
    if (!creds) {
      return { data: null, error: { message: "Firestore credentials not configured" } };
    }
    const cache = getCache();
    try {
      const token = await getAccessToken(creds);
      const basePath = `projects/${creds.projectId}/databases/(default)/documents/${COLLECTION}`;

      if (this.mode === "insert") {
        const nowIso = new Date().toISOString();
        const created: AlertRow[] = [];
        const writes = this.insertRows.map((input, idx) => {
          const {__receiptId,...raw}=input;
          // A timeout after commit must replay into the same immutable event identity.
          const id = /^sos_[a-f0-9]{64}$/.test(__receiptId) ? __receiptId : `${Date.now().toString(36)}_${idx}_${crypto.randomBytes(4).toString("hex")}`;
          const row: AlertRow = { ...raw, id, created_at: raw.created_at || nowIso };
          created.push(row);
          return {
            update: {
              name: `${basePath}/${id}`,
              fields: rowToDocFields(row),
            },
          };
        });
        await fsCommitWrites(creds, token, writes);
        // Write-through to shared in-memory cache so immediate GETs see writes with 0 extra reads!
        if (cache.rows.length > 0) {
          const ids=new Set(created.map(r=>r.id));
          cache.rows = [...created, ...cache.rows.filter(r=>!ids.has(r.id))]
            .sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at)).slice(0,QUERY_LIMIT);
        }
        return { data: created, error: null };
      }

      const recent = await fsFetchRecentCached(creds, token, this.mode !== "select");
      let matched = recent.filter((r) => matchesFilters(r, this.filters));

      if (this.mode === "select") {
        if (this.orderCol) {
          const col = this.orderCol;
          matched.sort((a, b) => {
            const av = col === "created_at" ? Date.parse(String(a[col] || "")) || 0 : a[col];
            const bv = col === "created_at" ? Date.parse(String(b[col] || "")) || 0 : b[col];
            if (av < bv) return this.orderAsc ? -1 : 1;
            if (av > bv) return this.orderAsc ? 1 : -1;
            return 0;
          });
        }
        return { data: matched.slice(0, this.limitNum), error: null };
      }

      if (this.mode === "update") {
        const patchFields = rowToDocFields(this.updatePatch);
        const fieldPaths = Object.keys(patchFields);
        const writes = matched
          .filter((r) => r.id)
          .map((r) => ({
            update: {
              name: `${basePath}/${r.id}`,
              fields: patchFields,
            },
            updateMask: { fieldPaths },
          }));
        await fsCommitWrites(creds, token, writes);
        const matchedIds = new Set(matched.map((m) => m.id));
        cache.rows = cache.rows.map((r) => (matchedIds.has(r.id) ? { ...r, ...this.updatePatch } : r));
        cache.fetchedAtMs = Date.now();
        return { data: matched, error: null };
      }

      if (this.mode === "delete") {
        const writes = matched
          .filter((r) => r.id)
          .map((r) => ({ delete: `${basePath}/${r.id}` }));
        await fsCommitWrites(creds, token, writes);
        const matchedIds = new Set(matched.map((m) => m.id));
        cache.rows = cache.rows.filter((r) => !matchedIds.has(r.id));
        cache.fetchedAtMs = Date.now();
        return { data: matched, error: null };
      }

      return { data: null, error: null };
    } catch (err: any) {
      console.error("[FirestoreStore]", this.mode, err?.message || err);
      return { data: null, error: { message: err?.message || "firestore_error" } };
    }
  }

  then<TResult1 = { data: any; error: { message: string } | null }, TResult2 = never>(
    onfulfilled?: ((value: { data: any; error: { message: string } | null }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null
  ): Promise<{ data: any; error: { message: string } | null } | TResult> {
    return this.execute().catch(onrejected);
  }
}

export function createFirestoreAlertQuery() {
  return new FirestoreAlertQuery();
}

declare global {
  var __NEERNETRA_FS_STATE_DOCS__:
    | Map<
        string,
        {
          payload: any;
          fetchedAtMs: number;
          backoffUntilMs: number;
          inFlight: Promise<{ data: any; error: string | null }> | null;
        }
      >
    | undefined;
}

const STATE_DOC_TTL_MS = 10_000;
const STATE_DOC_BACKOFF_MS = 20_000;

/** 1-read Firestore single-document loader with single-flight dedup & 429 backoff. */
export async function loadFirestoreStateDoc<T = any>(
  docId: string,
  bypassCache = false,
  ttlMsOverride?: number
): Promise<{ data: T | null; error: string | null; version?: string | null }> {
  const creds = getCreds();
  if (!creds) return { data: null, error: "Firestore not configured" };
  if (!global.__NEERNETRA_FS_STATE_DOCS__) {
    global.__NEERNETRA_FS_STATE_DOCS__ = new Map();
  }
  const map = global.__NEERNETRA_FS_STATE_DOCS__;
  const existing = map.get(docId);
  const now = Date.now();
  const effectiveTtl = ttlMsOverride ?? STATE_DOC_TTL_MS;
  if (!bypassCache && existing && existing.fetchedAtMs > 0 && now - existing.fetchedAtMs < effectiveTtl) {
    return { data: existing.payload as T, error: null };
  }
  if (existing && now < existing.backoffUntilMs) {
    if (docId !== "survival_ledger" && !bypassCache && existing.fetchedAtMs > 0) return { data: existing.payload as T, error: null };
    return { data: null, error: "Firestore quota backoff active (retrying shortly)" };
  }
  if (!bypassCache && existing?.inFlight) {
    return (await existing.inFlight) as { data: T | null; error: string | null; version?: string | null };
  }

  const slot = (!bypassCache && existing) || { payload: null, fetchedAtMs: 0, backoffUntilMs: 0, inFlight: null };
  const p = (async (): Promise<{ data: any; error: string | null; version?: string | null }> => {
    try {
      const token = await getAccessToken(creds);
      const url = `https://firestore.googleapis.com/v1/projects/${creds.projectId}/databases/(default)/documents/${STATE_COLLECTION}/${encodeURIComponent(docId)}`;
      const res = await fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.status === 404) {
        slot.payload = null;
        slot.fetchedAtMs = Date.now();
        slot.backoffUntilMs = 0;

        return { data: null, error: null, version: null };
      }
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        if (res.status === 429) {
          slot.backoffUntilMs = Date.now() + STATE_DOC_BACKOFF_MS;

        }
        if (docId !== "survival_ledger" && !bypassCache && slot.fetchedAtMs > 0) return { data: slot.payload, error: null };
        return { data: null, error: `State doc read failed (${res.status}): ${txt.slice(0, 120)}` };
      }
      const doc = await res.json();
      const rawJson = doc?.fields?.json?.stringValue;
      const parsed = rawJson ? (JSON.parse(rawJson) as T) : null;
      if (bypassCache && (!parsed || !doc.updateTime)) throw new Error("Invalid Firestore state");
      slot.payload = parsed;
      slot.fetchedAtMs = Date.now();
      slot.backoffUntilMs = 0;

      return { data: parsed, error: null, version: doc.updateTime };
    } catch (err: any) {
      if (docId !== "survival_ledger" && !bypassCache && slot.fetchedAtMs > 0) return { data: slot.payload, error: null };
      return { data: null, error: err?.message || "state_read_error" };
    } finally {
      slot.inFlight = null;
    }
  })();

  slot.inFlight = p;
  map.set(docId, slot);
  return (await p) as { data: T | null; error: string | null; version?: string | null };
}

/** 1-write Firestore single-document saver for compact snapshots. */
export async function saveFirestoreStateDoc(docId: string, payload: any, version?: string | null): Promise<{ ok: boolean; error: string | null }> {
  const creds = getCreds();
  if (!creds) return { ok: false, error: "Firestore not configured" };
  if (!global.__NEERNETRA_FS_STATE_DOCS__) {
    global.__NEERNETRA_FS_STATE_DOCS__ = new Map();
  }
  try {
    const token = await getAccessToken(creds);
    const url = `https://firestore.googleapis.com/v1/projects/${creds.projectId}/databases/(default)/documents/${STATE_COLLECTION}/${encodeURIComponent(docId)}`;
    const condition = version === undefined ? "" : version === null
      ? "?currentDocument.exists=false"
      : "?currentDocument.updateTime=" + encodeURIComponent(version);
    const res = await fetch(url + condition, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fields: {
          json: { stringValue: JSON.stringify(payload) },
          updated_at: { stringValue: new Date().toISOString() },
        },
      }),
      cache: "no-store",
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      if (res.status === 429) {
        const slot = global.__NEERNETRA_FS_STATE_DOCS__.get(docId) || {
          payload: null,
          fetchedAtMs: 0,
          backoffUntilMs: 0,
          inFlight: null,
        };
        slot.backoffUntilMs = Date.now() + STATE_DOC_BACKOFF_MS;
        global.__NEERNETRA_FS_STATE_DOCS__.set(docId, slot);
      }
      return { ok: false, error: `State doc save failed (${res.status}): ${txt.slice(0, 120)}` };
    }
    global.__NEERNETRA_FS_STATE_DOCS__.set(docId, {
      payload,
      fetchedAtMs: Date.now(),
      backoffUntilMs: 0,
      inFlight: null,
    });
    return { ok: true, error: null };
  } catch (err: any) {
    return { ok: false, error: err?.message || "state_save_error" };
  }
}
