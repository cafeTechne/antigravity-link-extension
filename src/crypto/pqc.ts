import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import tls from 'tls';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

export interface HybridIdentityPublic {
    ed25519PublicKeyDerB64: string;
    mlDsa65PublicKeyB64: string;
    fingerprint: string;
}

export interface HybridIdentity extends HybridIdentityPublic {
    ed25519PrivateKeyDerB64: string;
    mlDsa65SecretKeyB64: string;
}

export interface HybridSignature {
    ed25519SigB64: string;
    mlDsa65SigB64: string;
}

export interface HybridKemKeypair {
    x25519PublicKeyDerB64: string;
    x25519PrivateKeyDerB64: string;
    mlKem768PublicKeyB64: string;
    mlKem768SecretKeyB64: string;
}

export interface EncryptedEnvelope {
    alg: 'X25519-MLKEM768-AES256GCM';
    sid: string;
    seq: number;
    iv: string;
    ct: string;
    tag: string;
}

export interface ScopedTokenPayload {
    jti: string;
    sub: string;
    aud: 'antigravity-link';
    scopes: string[];
    iat: number;
    exp: number;
}

function b64uEncode(buf: Buffer | Uint8Array): string {
    return Buffer.from(buf).toString('base64url');
}

function b64uDecode(str: string): Buffer {
    return Buffer.from(str, 'base64url');
}

export function computeIdentityFingerprint(ed25519PubDer: Buffer, mlDsa65Pub: Uint8Array): string {
    return crypto.createHash('sha256')
        .update(ed25519PubDer)
        .update(Buffer.from(mlDsa65Pub))
        .digest('base64url');
}

// ── Hybrid Identity (Ed25519 + ML-DSA-65, NIST FIPS 204) ────────────────────

export function generateHybridIdentity(): HybridIdentity {
    const ed = crypto.generateKeyPairSync('ed25519');
    const edPubDer = ed.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const edPrivDer = ed.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
    const mlSeed = crypto.randomBytes(32);
    const ml = ml_dsa65.keygen(mlSeed);

    return {
        ed25519PublicKeyDerB64: b64uEncode(edPubDer),
        ed25519PrivateKeyDerB64: b64uEncode(edPrivDer),
        mlDsa65PublicKeyB64: b64uEncode(ml.publicKey),
        mlDsa65SecretKeyB64: b64uEncode(ml.secretKey),
        fingerprint: computeIdentityFingerprint(edPubDer, ml.publicKey)
    };
}

export function loadOrCreateHybridIdentity(storageDir: string): HybridIdentity {
    const filePath = path.join(storageDir, 'pqc-identity.json');
    if (fs.existsSync(filePath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as HybridIdentity;
            if (parsed.ed25519PublicKeyDerB64 && parsed.mlDsa65PublicKeyB64 && parsed.mlDsa65SecretKeyB64) {
                return parsed;
            }
        } catch { /* regenerate if corrupt */ }
    }
    const id = generateHybridIdentity();
    fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, JSON.stringify(id, null, 2), { mode: 0o600 });
    if (process.platform !== 'win32') {
        try { fs.chmodSync(filePath, 0o600); } catch { /* best-effort */ }
    }
    return id;
}

export function getPublicIdentity(id: HybridIdentity): HybridIdentityPublic {
    return {
        ed25519PublicKeyDerB64: id.ed25519PublicKeyDerB64,
        mlDsa65PublicKeyB64: id.mlDsa65PublicKeyB64,
        fingerprint: id.fingerprint
    };
}

export function signHybrid(id: HybridIdentity, message: Buffer | Uint8Array): HybridSignature {
    const msgBuf = Buffer.from(message);
    const edPriv = crypto.createPrivateKey({ key: b64uDecode(id.ed25519PrivateKeyDerB64), format: 'der', type: 'pkcs8' });
    const edSig = crypto.sign(null, msgBuf, edPriv);
    const mlSig = ml_dsa65.sign(msgBuf, new Uint8Array(b64uDecode(id.mlDsa65SecretKeyB64)));
    return {
        ed25519SigB64: b64uEncode(edSig),
        mlDsa65SigB64: b64uEncode(mlSig)
    };
}

export function verifyHybrid(pub: HybridIdentityPublic, message: Buffer | Uint8Array, sig: HybridSignature): boolean {
    try {
        const msgBuf = Buffer.from(message);
        const edPub = crypto.createPublicKey({ key: b64uDecode(pub.ed25519PublicKeyDerB64), format: 'der', type: 'spki' });
        const edOk = crypto.verify(null, msgBuf, edPub, b64uDecode(sig.ed25519SigB64));
        if (!edOk) return false;
        const mlOk = ml_dsa65.verify(
            new Uint8Array(b64uDecode(sig.mlDsa65SigB64)),
            msgBuf,
            new Uint8Array(b64uDecode(pub.mlDsa65PublicKeyB64))
        );
        return Boolean(edOk && mlOk);
    } catch {
        return false;
    }
}

// ── Hybrid Signed Scoped Tokens (agpqc1.<payload>.<ed25519>.<mldsa65>) ──────

export function issueScopedToken(
    id: HybridIdentity,
    opts: { sub: string; scopes: string[]; ttlSeconds?: number }
): string {
    const now = Math.floor(Date.now() / 1000);
    const payload: ScopedTokenPayload = {
        jti: crypto.randomBytes(12).toString('base64url'),
        sub: opts.sub,
        aud: 'antigravity-link',
        scopes: opts.scopes,
        iat: now,
        exp: now + (opts.ttlSeconds ?? 3600)
    };
    const payloadB64 = b64uEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
    const sig = signHybrid(id, Buffer.from(`agpqc1.${payloadB64}`, 'utf8'));
    return `agpqc1.${payloadB64}.${sig.ed25519SigB64}.${sig.mlDsa65SigB64}`;
}

export function verifyScopedToken(
    pub: HybridIdentityPublic,
    token: string,
    requiredScope?: string
): { valid: boolean; payload?: ScopedTokenPayload; reason?: string } {
    const parts = String(token || '').split('.');
    if (parts.length !== 4 || parts[0] !== 'agpqc1') {
        return { valid: false, reason: 'invalid_format' };
    }
    const [, payloadB64, edSigB64, mlSigB64] = parts;
    const sigOk = verifyHybrid(pub, Buffer.from(`agpqc1.${payloadB64}`, 'utf8'), {
        ed25519SigB64: edSigB64,
        mlDsa65SigB64: mlSigB64
    });
    if (!sigOk) return { valid: false, reason: 'invalid_signature' };

    let payload: ScopedTokenPayload;
    try {
        payload = JSON.parse(b64uDecode(payloadB64).toString('utf8'));
    } catch {
        return { valid: false, reason: 'invalid_payload' };
    }
    if (payload.aud !== 'antigravity-link') return { valid: false, reason: 'invalid_audience' };
    if (typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) {
        return { valid: false, reason: 'expired' };
    }
    if (requiredScope && !payload.scopes.includes('ag:admin') && !payload.scopes.includes(requiredScope)) {
        return { valid: false, payload, reason: 'insufficient_scope' };
    }
    return { valid: true, payload };
}

// ── Hybrid KEM (X25519 + ML-KEM-768, NIST FIPS 203) + HKDF-SHA-256 ──────────

export function generateHybridKemKeypair(): HybridKemKeypair {
    const x = crypto.generateKeyPairSync('x25519');
    const xPubDer = x.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const xPrivDer = x.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
    const kemSeed = crypto.randomBytes(64);
    const kem = ml_kem768.keygen(kemSeed);
    return {
        x25519PublicKeyDerB64: b64uEncode(xPubDer),
        x25519PrivateKeyDerB64: b64uEncode(xPrivDer),
        mlKem768PublicKeyB64: b64uEncode(kem.publicKey),
        mlKem768SecretKeyB64: b64uEncode(kem.secretKey)
    };
}

function deriveHybridSessionKeys(
    ssClassical: Buffer,
    ssPq: Uint8Array,
    clientX25519PubDer: Buffer,
    serverX25519PubDer: Buffer,
    mlKemCiphertext: Uint8Array,
    salt: Buffer
): { sessionKeyC2S: Buffer; sessionKeyS2C: Buffer } {
    const ikm = Buffer.concat([
        ssClassical,
        Buffer.from(ssPq),
        clientX25519PubDer,
        serverX25519PubDer,
        Buffer.from(mlKemCiphertext)
    ]);
    const sessionKeyC2S = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('ag-link-pqc-v1-c2s'), 32));
    const sessionKeyS2C = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('ag-link-pqc-v1-s2c'), 32));
    return { sessionKeyC2S, sessionKeyS2C };
}

export function clientEncapsulateHybrid(serverPub: { x25519PublicKeyDerB64: string; mlKem768PublicKeyB64: string }) {
    const clientX = crypto.generateKeyPairSync('x25519');
    const clientXPubDer = clientX.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const serverXPubDer = b64uDecode(serverPub.x25519PublicKeyDerB64);
    const serverXPub = crypto.createPublicKey({ key: serverXPubDer, format: 'der', type: 'spki' });
    const ssClassical = crypto.diffieHellman({ privateKey: clientX.privateKey, publicKey: serverXPub });

    const serverMlKemPub = new Uint8Array(b64uDecode(serverPub.mlKem768PublicKeyB64));
    const { cipherText, sharedSecret } = ml_kem768.encapsulate(serverMlKemPub);
    const salt = crypto.randomBytes(32);

    const { sessionKeyC2S, sessionKeyS2C } = deriveHybridSessionKeys(
        ssClassical, sharedSecret, clientXPubDer, serverXPubDer, cipherText, salt
    );
    return {
        clientX25519PubDerB64: b64uEncode(clientXPubDer),
        mlKemCiphertextB64: b64uEncode(cipherText),
        saltB64: b64uEncode(salt),
        sessionKeyC2S,
        sessionKeyS2C
    };
}

export function serverDecapsulateHybrid(
    serverKeys: HybridKemKeypair,
    clientX25519PubDerB64: string,
    mlKemCiphertextB64: string,
    saltB64: string
): { sessionKeyC2S: Buffer; sessionKeyS2C: Buffer } {
    const serverXPriv = crypto.createPrivateKey({ key: b64uDecode(serverKeys.x25519PrivateKeyDerB64), format: 'der', type: 'pkcs8' });
    const clientXPubDer = b64uDecode(clientX25519PubDerB64);
    const clientXPub = crypto.createPublicKey({ key: clientXPubDer, format: 'der', type: 'spki' });
    const ssClassical = crypto.diffieHellman({ privateKey: serverXPriv, publicKey: clientXPub });

    const serverMlKemSecret = new Uint8Array(b64uDecode(serverKeys.mlKem768SecretKeyB64));
    const cipherText = new Uint8Array(b64uDecode(mlKemCiphertextB64));
    const ssPq = ml_kem768.decapsulate(cipherText, serverMlKemSecret);

    const serverXPubDer = b64uDecode(serverKeys.x25519PublicKeyDerB64);
    const salt = b64uDecode(saltB64);
    return deriveHybridSessionKeys(ssClassical, ssPq, clientXPubDer, serverXPubDer, cipherText, salt);
}

// ── AES-256-GCM Authenticated Envelopes & At-Rest Encryption ────────────────

export function encryptEnvelope(key32: Buffer, plaintext: string, sid: string, seq: number): EncryptedEnvelope {
    const iv = crypto.randomBytes(12);
    const alg: EncryptedEnvelope['alg'] = 'X25519-MLKEM768-AES256GCM';
    const aad = Buffer.from(`${sid}:${seq}:${alg}`, 'utf8');
    const cipher = crypto.createCipheriv('aes-256-gcm', key32, iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return { alg, sid, seq, iv: b64uEncode(iv), ct: b64uEncode(ct), tag: b64uEncode(tag) };
}

export function decryptEnvelope(key32: Buffer, env: EncryptedEnvelope, expectedMinSeq = 0): string {
    if (env.alg !== 'X25519-MLKEM768-AES256GCM') throw new Error(`Unsupported envelope alg: ${env.alg}`);
    if (typeof env.seq !== 'number' || env.seq < expectedMinSeq) {
        throw new Error(`Replay detected: seq ${env.seq} < ${expectedMinSeq}`);
    }
    const aad = Buffer.from(`${env.sid}:${env.seq}:${env.alg}`, 'utf8');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key32, b64uDecode(env.iv));
    decipher.setAAD(aad);
    decipher.setAuthTag(b64uDecode(env.tag));
    const pt = Buffer.concat([decipher.update(b64uDecode(env.ct)), decipher.final()]);
    return pt.toString('utf8');
}

export function encryptAtRest(key32: Buffer, plaintext: string): string {
    const env = encryptEnvelope(key32, plaintext, 'at-rest', 0);
    return JSON.stringify(env);
}

export function decryptAtRest(key32: Buffer, serialized: string): string {
    const env = JSON.parse(serialized) as EncryptedEnvelope;
    return decryptEnvelope(key32, env, 0);
}

// ── Transport-Layer PQ TLS 1.3 Runtime Probe ────────────────────────────────

export function probePqTlsSupport(): { supported: boolean; preferredGroups: string; opensslVersion: string } {
    const opensslVersion = process.versions.openssl || '0.0.0';
    const groups = 'X25519MLKEM768:X25519:P-256';
    try {
        tls.createSecureContext({ ecdhCurve: groups });
        return { supported: true, preferredGroups: groups, opensslVersion };
    } catch {
        return { supported: false, preferredGroups: 'auto', opensslVersion };
    }
}
