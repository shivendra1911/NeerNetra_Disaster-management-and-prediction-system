import { NextResponse } from "next/server";
import { getCommandCenterPublicKeyB64, pubFingerprint10 } from "@/lib/meshCrypto";

export const dynamic = "force-dynamic";

export async function GET() {
  const pubB64 = getCommandCenterPublicKeyB64();
  if (!pubB64) {
    return NextResponse.json(
      { ok: false, error: "COMMAND_CENTER_PUBLIC_KEY_B64 is not configured" },
      { status: 503 }
    );
  }
  return NextResponse.json(
    {
      ok: true,
      algorithm: "ECDH-P256+HKDF-SHA256+AES-256-GCM",
      public_key_spki_b64: pubB64,
      fp10: pubFingerprint10(pubB64),
    },
    {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=3600",
      },
    }
  );
}
