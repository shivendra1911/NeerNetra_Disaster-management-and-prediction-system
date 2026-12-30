import crypto from "crypto";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});

const pubSpkiB64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const privPkcs8B64 = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
const fp10 = crypto.createHash("sha256").update(Buffer.from(pubSpkiB64, "base64")).digest("hex").slice(0, 10);

console.log(JSON.stringify({ fp10, pubSpkiB64, privPkcs8B64 }, null, 2));
