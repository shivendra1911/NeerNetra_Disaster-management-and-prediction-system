import { isFirestoreConfigured, loadFirestoreStateDoc, saveFirestoreStateDoc } from "@/lib/firestoreStore";
import { checkAndPinDeviceKey, sha256Bytes } from "@/lib/meshCrypto";

// Enroll only after signature verification. One versioned registry per project,
// one read per signed batch, no write when all devices are already enrolled.
export async function deviceRegistry() {
  const doc = "mesh_device_pins_v1";
  const cloud = isFirestoreConfigured();
  const read = cloud ? await loadFirestoreStateDoc<Record<string, string>>(doc, true) : null;
  if (read && (read.error || read.version === undefined)) return null;
  const pins = new Map(Object.entries(read?.data || {}));
  const initialSize = pins.size;
  return {
    accept(id: string, pub: string) {
      const key = id.trim().toLowerCase();
      if (!key || key.length > 128) return false;
      if (!cloud) return checkAndPinDeviceKey(key, pub);
      const fingerprint = sha256Bytes(Buffer.from(pub, "base64")).toString("hex");
      if (pins.has(key)) return pins.get(key) === fingerprint;
      pins.set(key, fingerprint);
      return true;
    },
    async save() {
      if (!read || pins.size === initialSize) return true;
      const payload = Object.fromEntries(pins);
      if (Buffer.byteLength(JSON.stringify(payload)) > 950000) return false;
      return (await saveFirestoreStateDoc(doc, payload, read.version)).ok;
    },
  };
}

export async function acceptVerifiedKeys(keys: Array<[string, string]>): Promise<"ok" | "mismatch" | "retry"> {
  const registry = await deviceRegistry();
  if (!registry) return "retry";
  if (!keys.every(([id, pub]) => registry.accept(id, pub))) return "mismatch";
  return (await registry.save()) ? "ok" : "retry";
}
