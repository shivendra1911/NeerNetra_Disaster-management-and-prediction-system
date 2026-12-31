package com.neernetra.disaster;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Zero-dependency hardware-backed security layer for NeerNetra offline mesh & DTN cache:
 * - AndroidKeyStore EC P-256 identity keypair (non-exportable private key in TEE/StrongBox)
 * - SHA256withECDSA DER signatures (byte-compatible with Node.js crypto.createVerify("SHA256"))
 * - 12-bit hashcash Proof-of-Work Sybil defense (computed once on install)
 * - TOFU (Trust On First Use) peer public-key pinning
 * - ECDH P-256 + RFC 5869 HKDF-SHA256 + AES-256-GCM sealed location envelopes for non-SOS privacy
 */
public final class NeerNetraCrypto {
    private static final String TAG = "NeerNetraCrypto";
    private static final String KEYSTORE_ALIAS = "neernetra_node_id_key_v1";
    private static final String PREFS_NAME = "neernetra_crypto_prefs";
    private static final int POW_ZERO_BITS = 12;

    // Static Command Center public key ONLY (SPKI DER base64) — private key lives strictly on server env!
    public static final String COMMAND_CENTER_PUB_SPKI_B64 =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEmYftDZVyUz1bL5eBYU/4HNP7FqwP1U71kyMThz6YeNIhUEcVxdBknJEJm7t+MzOIR4JYfjJEYKEieQqKypp6mw==";

    private static volatile NeerNetraCrypto instance;
    private final Context appContext;
    private final SecureRandom secureRandom = new SecureRandom();
    private final Map<String, Integer> badSigCounts = new ConcurrentHashMap<>();
    private final Map<String, Long> bannedPeersUntil = new ConcurrentHashMap<>();

    private PrivateKey identityPrivateKey;
    private PublicKey identityPublicKey;
    private String publicKeySpkiB64 = "";
    private String pubFingerprint10 = "";
    private String powNonce = "";

    private NeerNetraCrypto(Context ctx) {
        this.appContext = ctx.getApplicationContext();
        initIdentityKeyAndPow();
    }

    public static synchronized NeerNetraCrypto getInstance(Context ctx) {
        if (instance == null) {
            instance = new NeerNetraCrypto(ctx);
        }
        return instance;
    }

    private synchronized void initIdentityKeyAndPow() {
        try {
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
            ks.load(null);
            if (!ks.containsAlias(KEYSTORE_ALIAS)) {
                KeyPairGenerator kpg = KeyPairGenerator.getInstance(
                    KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore"
                );
                KeyGenParameterSpec.Builder spec = new KeyGenParameterSpec.Builder(
                    KEYSTORE_ALIAS,
                    KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY
                )
                    .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    try {
                        spec.setIsStrongBoxBacked(false); // wide compatibility across Vivo/Moto/Samsung
                    } catch (Exception ignored) {}
                }
                kpg.initialize(spec.build());
                kpg.generateKeyPair();
                Log.i(TAG, "Generated hardware-backed EC P-256 identity keypair");
            }
            identityPrivateKey = (PrivateKey) ks.getKey(KEYSTORE_ALIAS, null);
            identityPublicKey = ks.getCertificate(KEYSTORE_ALIAS).getPublicKey();
            byte[] spki = identityPublicKey.getEncoded();
            publicKeySpkiB64 = Base64.encodeToString(spki, Base64.NO_WRAP);
            pubFingerprint10 = sha256Hex(spki).substring(0, 10);

            SharedPreferences sp = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String cachedPub = sp.getString("cached_pub_spki", "");
            String cachedPow = sp.getString("cached_pow_nonce", "");
            if (publicKeySpkiB64.equals(cachedPub) && verifySybilPow(publicKeySpkiB64, cachedPow, POW_ZERO_BITS)) {
                powNonce = cachedPow;
            } else {
                powNonce = solveSybilPow(publicKeySpkiB64, POW_ZERO_BITS);
                sp.edit()
                    .putString("cached_pub_spki", publicKeySpkiB64)
                    .putString("cached_pow_nonce", powNonce)
                    .apply();
            }
            Log.i(TAG, "Identity ready fp10=" + pubFingerprint10 + " pow=" + powNonce);
        } catch (Exception e) {
            Log.e(TAG, "Failed to init AndroidKeyStore EC keypair: " + e.getMessage());
        }
    }

    public String getPublicKeySpkiB64() {
        return publicKeySpkiB64;
    }

    public String getPubFingerprint10() {
        return pubFingerprint10;
    }

    public String getPowNonce() {
        return powNonce;
    }

    public boolean isReady() {
        return identityPrivateKey != null && !publicKeySpkiB64.isEmpty();
    }

    public boolean isPeerBanned(String peerId) {
        if (peerId == null || peerId.isEmpty()) return false;
        Long until = bannedPeersUntil.get(peerId.toLowerCase(Locale.US));
        if (until == null) return false;
        if (System.currentTimeMillis() < until) return true;
        bannedPeersUntil.remove(peerId.toLowerCase(Locale.US));
        badSigCounts.remove(peerId.toLowerCase(Locale.US));
        return false;
    }

    public void recordBadSignature(String peerId) {
        if (peerId == null || peerId.isEmpty()) return;
        String k = peerId.toLowerCase(Locale.US);
        int count = badSigCounts.getOrDefault(k, 0) + 1;
        badSigCounts.put(k, count);
        if (count >= 5) {
            bannedPeersUntil.put(k, System.currentTimeMillis() + 5 * 60_000L);
            Log.w(TAG, "Temporarily banned peer " + peerId + " for 5m after 5 invalid signatures");
        }
    }

    // Match Number.toFixed(5) on the exact binary double, including negative zero.
    private static String fixed5(double x) {
        return (x < 0 ? "-" : "") + new java.math.BigDecimal(Math.abs(x))
            .setScale(5, java.math.RoundingMode.HALF_UP).toPlainString();
    }

    public static String canonicalDtnMessage(String id, String fp10, int seq, long tsSec,
                                             String st, double la, double ln, int bat, boolean stale) {
        int clampedBat = Math.max(0, Math.min(100, bat));
        String normSt = (st == null || st.trim().isEmpty()) ? "SAFE" : st.trim().toUpperCase(Locale.US);
        return String.format(
            Locale.US,
            "v1|%s|%s|%d|%d|%s|%s|%s|%d|%d",
            id != null ? id.trim() : "",
            fp10 != null ? fp10 : "",
            seq,
            tsSec,
            normSt,
            fixed5(la),
            fixed5(ln),
            clampedBat,
            stale ? 1 : 0
        );
    }

    public static String canonicalWitnessMessage(String witnessId, String victimId, int victimSeq,
                                                 long victimTsSec, String cause, double phi,
                                                 int lastBat, boolean shockCorroborated, long detectedTsSec) {
        long phi10 = Math.round(phi * 10.0);
        int clampedBat = Math.max(0, Math.min(100, lastBat));
        return String.format(
            Locale.US,
            "w1|%s|%s|%d|%d|%s|%d|%d|%d|%d",
            witnessId != null ? witnessId.trim() : "",
            victimId != null ? victimId.trim() : "",
            victimSeq,
            victimTsSec,
            cause != null ? cause : "SUSPECT_SILENT",
            phi10,
            clampedBat,
            shockCorroborated ? 1 : 0,
            detectedTsSec
        );
    }

    public static String canonicalHazardMessage(String reporterId, String hazardId, String vote,
                                                double lat, double lng, int radiusM, long tsSec) {
        return String.format(
            Locale.US,
            "h1|%s|%s|%s|%s|%s|%d|%d",
            reporterId != null ? reporterId.trim() : "",
            hazardId != null ? hazardId.trim() : "",
            vote != null ? vote.trim().toUpperCase(Locale.US) : "FLOOD",
            fixed5(lat),
            fixed5(lng),
            Math.max(10, Math.min(200, radiusM)),
            tsSec
        );
    }

    /** Verifies a mesh-synced flood/roadblock hazard vote (ECDSA P-256 + Sybil PoW + TOFU pin). */
    public boolean verifyHazardVote(String reporterId, String spkiB64, String sigB64, String pow,
                                    String hazardId, String vote, double lat, double lng,
                                    int radiusM, long tsSec) {
        if (spkiB64 == null || spkiB64.isEmpty() || sigB64 == null || sigB64.isEmpty()) return false;
        if (!verifySybilPow(spkiB64, pow, POW_ZERO_BITS)) return false;
        String key = reporterId != null ? reporterId.trim().toLowerCase(Locale.US) : "";
        if (!key.isEmpty()) {
            String pinned = pins().getString(key, null);
            if (pinned != null && !pinned.equals(spkiB64)) {
                Log.w(TAG, "TOFU key substitution blocked on hazard vote for " + reporterId);
                return false;
            }
        }
        String canonical = canonicalHazardMessage(reporterId, hazardId, vote, lat, lng, radiusM, tsSec);
        if (!verifyEcdsa(spkiB64, canonical, sigB64)) return false;
        return pinVerified(reporterId, spkiB64);
    }

    public String signCanonical(String canonicalMsg) {
        if (identityPrivateKey == null || canonicalMsg == null) return "";
        try {
            Signature s = Signature.getInstance("SHA256withECDSA");
            s.initSign(identityPrivateKey);
            s.update(canonicalMsg.getBytes(StandardCharsets.UTF_8));
            return Base64.encodeToString(s.sign(), Base64.NO_WRAP);
        } catch (Exception e) {
            Log.w(TAG, "signCanonical error: " + e.getMessage());
            return "";
        }
    }

    /** Returns: 1 = VERIFIED, 0 = LEGACY_UNSIGNED, -1 = INVALID_SIG */
    public int verifyDtnEntry(String id, String spkiB64, String sigB64, String pow,
                              int seq, long tsSec, String st, double la, double ln,
                              int bat, boolean stale) {
        if ((spkiB64 == null || spkiB64.isEmpty()) && (sigB64 == null || sigB64.isEmpty())) {
            return 0; // legacy APK rollout compatibility
        }
        if (spkiB64 == null || spkiB64.isEmpty() || sigB64 == null || sigB64.isEmpty()) {
            return -1;
        }
        if (!verifySybilPow(spkiB64, pow, POW_ZERO_BITS)) {
            return -1;
        }
        String key = id != null ? id.trim().toLowerCase(Locale.US) : "";
        if (!key.isEmpty()) {
            String pinned = pins().getString(key, null);
            if (pinned != null && !pinned.equals(spkiB64)) {
                Log.w(TAG, "TOFU key substitution blocked for peer " + id);
                return -1;
            }
        }
        try {
            byte[] der = Base64.decode(spkiB64, Base64.NO_WRAP);
            String fp10 = sha256Hex(der).substring(0, 10);
            String canonical = canonicalDtnMessage(id, fp10, seq, tsSec, st, la, ln, bat, stale);
            if (!verifyEcdsa(spkiB64, canonical, sigB64)) {
                return -1;
            }
            return pinVerified(id, spkiB64) ? 1 : -1;
        } catch (Exception e) {
            return -1;
        }
    }

    /** Relay verification for sealed non-SOS envelopes (checks PoW + TOFU + non-empty sig; CC decrypts & verifies ECDSA). */
    public int verifySealedHeader(String id, String spkiB64, String sigB64, String pow) {
        if (spkiB64 == null || spkiB64.isEmpty() || sigB64 == null || sigB64.isEmpty()) {
            return -1;
        }
        if (!verifySybilPow(spkiB64, pow, POW_ZERO_BITS)) {
            return -1;
        }
        String key = id != null ? id.trim().toLowerCase(Locale.US) : "";
        if (!key.isEmpty()) {
            String pinned = pins().getString(key, null);
            if (pinned != null && !pinned.equals(spkiB64)) {
                Log.w(TAG, "TOFU key substitution blocked on sealed entry for peer " + id);
                return -1;
            }
            // Only the command center can verify sealed content. Never enroll from a header.
        }
        return 1;
    }

    private SharedPreferences pins() {
        return appContext.getSharedPreferences("mesh_verified_keys_v1", Context.MODE_PRIVATE);
    }

    public synchronized boolean pinVerified(String id, String pub) {
        String key = id == null ? "" : id.trim().toLowerCase(Locale.US);
        if (key.isEmpty() || key.length() > 128) return false;
        String pinned = pins().getString(key, null);
        if (pinned != null) return pinned.equals(pub);
        if (pins().getAll().size() >= 2500) return false;
        pins().edit().putString(key, pub).apply();
        return true;
    }

    /** Generates a real ephemeral EC P-256 demo victim signature for stage simulation (passes strict double-sig verification). */
    public JSONObject buildDemoSignedVictimEntry(String victimId, String victimName, double la, double ln,
                                                  double acc, int bat, long tsSec, int seq) {
        try {
            KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
            kpg.initialize(new ECGenParameterSpec("secp256r1"), secureRandom);
            KeyPair kp = kpg.generateKeyPair();
            String spki = Base64.encodeToString(kp.getPublic().getEncoded(), Base64.NO_WRAP);
            String fp10 = sha256Hex(kp.getPublic().getEncoded()).substring(0, 10);
            String pow = solveSybilPow(spki, POW_ZERO_BITS);
            String canonical = canonicalDtnMessage(victimId, fp10, seq, tsSec, "SAFE", la, ln, bat, false);
            Signature s = Signature.getInstance("SHA256withECDSA");
            s.initSign(kp.getPrivate());
            s.update(canonical.getBytes(StandardCharsets.UTF_8));
            String sig = Base64.encodeToString(s.sign(), Base64.NO_WRAP);

            JSONObject o = new JSONObject();
            o.put("id", victimId);
            o.put("nm", victimName);
            o.put("la", la);
            o.put("ln", ln);
            o.put("acc", acc);
            o.put("ts", tsSec);
            o.put("seq", seq);
            o.put("st", "SAFE");
            o.put("bat", bat);
            o.put("pub", spki);
            o.put("sig", sig);
            o.put("pow", pow);
            o.put("sig_status", "VERIFIED");
            return o;
        } catch (Exception e) {
            Log.w(TAG, "buildDemoSignedVictimEntry error: " + e.getMessage());
            return null;
        }
    }

    public boolean verifyEcdsa(String spkiB64, String canonicalMsg, String sigB64) {
        try {
            byte[] pubBytes = Base64.decode(spkiB64, Base64.NO_WRAP);
            byte[] sigBytes = Base64.decode(sigB64, Base64.NO_WRAP);
            KeyFactory kf = KeyFactory.getInstance("EC");
            PublicKey pub = kf.generatePublic(new X509EncodedKeySpec(pubBytes));
            Signature v = Signature.getInstance("SHA256withECDSA");
            v.initVerify(pub);
            v.update(canonicalMsg.getBytes(StandardCharsets.UTF_8));
            return v.verify(sigBytes);
        } catch (Exception e) {
            return false;
        }
    }

    /** Encrypts sensitive non-SOS GPS to Command Center public key using ECDH P-256 + HKDF-SHA256 + AES-256-GCM. */
    public JSONObject encryptSealedLocation(double la, double ln, double acc, String nm) {
        try {
            KeyFactory kf = KeyFactory.getInstance("EC");
            PublicKey ccPub = kf.generatePublic(
                new X509EncodedKeySpec(Base64.decode(COMMAND_CENTER_PUB_SPKI_B64, Base64.NO_WRAP))
            );
            KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
            kpg.initialize(new ECGenParameterSpec("secp256r1"), secureRandom);
            KeyPair eph = kpg.generateKeyPair();

            KeyAgreement ka = KeyAgreement.getInstance("ECDH");
            ka.init(eph.getPrivate());
            ka.doPhase(ccPub, true);
            byte[] shared = ka.generateSecret();

            byte[] aesKey = hkdfSha256(
                shared,
                "neernetra-dtn-v1".getBytes(StandardCharsets.UTF_8),
                "sealed-loc".getBytes(StandardCharsets.UTF_8),
                32
            );

            byte[] iv = new byte[12];
            secureRandom.nextBytes(iv);

            JSONObject plainObj = new JSONObject();
            plainObj.put("la", la);
            plainObj.put("ln", ln);
            plainObj.put("acc", acc);
            plainObj.put("nm", nm != null ? nm : "");

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(aesKey, "AES"), new GCMParameterSpec(128, iv));
            byte[] ctWithTag = cipher.doFinal(plainObj.toString().getBytes(StandardCharsets.UTF_8));

            JSONObject out = new JSONObject();
            out.put("epk", Base64.encodeToString(eph.getPublic().getEncoded(), Base64.NO_WRAP));
            out.put("iv", Base64.encodeToString(iv, Base64.NO_WRAP));
            out.put("ct", Base64.encodeToString(ctWithTag, Base64.NO_WRAP));
            out.put("grid", String.format(Locale.US, "%.2f,%.2f", la, ln));
            return out;
        } catch (Exception e) {
            Log.w(TAG, "encryptSealedLocation error: " + e.getMessage());
            return null;
        }
    }

    private static byte[] hkdfSha256(byte[] ikm, byte[] salt, byte[] info, int outLen) throws Exception {
        Mac hmac = Mac.getInstance("HmacSHA256");
        hmac.init(new SecretKeySpec(salt, "HmacSHA256"));
        byte[] prk = hmac.doFinal(ikm);

        hmac.init(new SecretKeySpec(prk, "HmacSHA256"));
        byte[] out = new byte[outLen];
        byte[] t = new byte[0];
        int pos = 0;
        byte counter = 1;
        while (pos < outLen) {
            hmac.reset();
            hmac.update(t);
            hmac.update(info);
            hmac.update(counter++);
            t = hmac.doFinal();
            int copy = Math.min(t.length, outLen - pos);
            System.arraycopy(t, 0, out, pos, copy);
            pos += copy;
        }
        return out;
    }

    public static String sha256Hex(byte[] input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(input);
            StringBuilder sb = new StringBuilder(d.length * 2);
            for (byte b : d) {
                sb.append(String.format(Locale.US, "%02x", b & 0xFF));
            }
            return sb.toString();
        } catch (Exception e) {
            return "0000000000";
        }
    }

    public static boolean verifySybilPow(String spkiB64, String pow, int requiredBits) {
        if (spkiB64 == null || spkiB64.isEmpty() || pow == null || pow.isEmpty()) return false;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest((spkiB64 + ":" + pow).getBytes(StandardCharsets.UTF_8));
            int bits = 0;
            for (byte b : d) {
                int ub = b & 0xFF;
                if (ub == 0) {
                    bits += 8;
                    continue;
                }
                bits += Integer.numberOfLeadingZeros(ub) - 24;
                break;
            }
            return bits >= requiredBits;
        } catch (Exception e) {
            return false;
        }
    }

    private static String solveSybilPow(String spkiB64, int requiredBits) {
        for (int i = 0; i < 500_000; i++) {
            String candidate = Integer.toHexString(i);
            if (verifySybilPow(spkiB64, candidate, requiredBits)) {
                return candidate;
            }
        }
        return "0";
    }
}
