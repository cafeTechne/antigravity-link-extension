import assert from 'assert';
import crypto from 'crypto';
import {
    generateHybridIdentity,
    getPublicIdentity,
    signHybrid,
    verifyHybrid,
    issueScopedToken,
    verifyScopedToken,
    generateHybridKemKeypair,
    clientEncapsulateHybrid,
    serverDecapsulateHybrid,
    encryptEnvelope,
    decryptEnvelope,
    encryptAtRest,
    decryptAtRest,
    probePqTlsSupport
} from '../crypto/pqc';

describe('Post-Quantum Hybrid Cryptography (src/crypto/pqc.ts)', () => {
    it('signs and verifies messages with hybrid Ed25519 + ML-DSA-65 (NIST FIPS 204)', () => {
        const id = generateHybridIdentity();
        const pub = getPublicIdentity(id);
        const msg = Buffer.from('antigravity-link-pqc-test', 'utf8');
        const sig = signHybrid(id, msg);

        assert.strictEqual(verifyHybrid(pub, msg, sig), true);
        // Tampered message must fail
        assert.strictEqual(verifyHybrid(pub, Buffer.from('tampered', 'utf8'), sig), false);
        // Tampered ML-DSA signature must fail even if Ed25519 is intact (AND-combiner)
        assert.strictEqual(verifyHybrid(pub, msg, { ...sig, mlDsa65SigB64: 'AAAA' }), false);
    });

    it('issues and verifies hybrid-signed scoped tokens with scope enforcement', () => {
        const id = generateHybridIdentity();
        const pub = getPublicIdentity(id);
        const tok = issueScopedToken(id, { sub: 'claude-code', scopes: ['ag:read', 'ag:chat'], ttlSeconds: 300 });
        assert.ok(tok.startsWith('agpqc1.'));

        const okRead = verifyScopedToken(pub, tok, 'ag:read');
        assert.strictEqual(okRead.valid, true);
        assert.strictEqual(okRead.payload?.sub, 'claude-code');

        const deniedTerm = verifyScopedToken(pub, tok, 'ag:terminal');
        assert.strictEqual(deniedTerm.valid, false);
        assert.strictEqual(deniedTerm.reason, 'insufficient_scope');

        const expired = issueScopedToken(id, { sub: 'claude-code', scopes: ['ag:admin'], ttlSeconds: -10 });
        const expCheck = verifyScopedToken(pub, expired, 'ag:read');
        assert.strictEqual(expCheck.valid, false);
        assert.strictEqual(expCheck.reason, 'expired');
    });

    it('completes hybrid X25519 + ML-KEM-768 (NIST FIPS 203) key exchange with identical derived keys', () => {
        const serverKem = generateHybridKemKeypair();
        const client = clientEncapsulateHybrid({
            x25519PublicKeyDerB64: serverKem.x25519PublicKeyDerB64,
            mlKem768PublicKeyB64: serverKem.mlKem768PublicKeyB64
        });
        const server = serverDecapsulateHybrid(
            serverKem,
            client.clientX25519PubDerB64,
            client.mlKemCiphertextB64,
            client.saltB64
        );

        assert.strictEqual(Buffer.compare(client.sessionKeyC2S, server.sessionKeyC2S), 0);
        assert.strictEqual(Buffer.compare(client.sessionKeyS2C, server.sessionKeyS2C), 0);
        assert.notStrictEqual(Buffer.compare(client.sessionKeyC2S, client.sessionKeyS2C), 0);
    });

    it('encrypts/decrypts AES-256-GCM envelopes and rejects tampering & replay', () => {
        const key = crypto.randomBytes(32);
        const env = encryptEnvelope(key, '{"message":"hello pqc"}', 'pqc-sess-1', 5);
        assert.strictEqual(decryptEnvelope(key, env, 5), '{"message":"hello pqc"}');

        // Replay check
        assert.throws(() => decryptEnvelope(key, env, 6), /Replay detected/);
        // Tampered ciphertext check
        assert.throws(() => decryptEnvelope(key, { ...env, ct: 'AAAA' }, 5));
        // Wrong key check
        assert.throws(() => decryptEnvelope(crypto.randomBytes(32), env, 5));
    });

    it('encrypts and decrypts at-rest blobs with AES-256-GCM', () => {
        const key = crypto.randomBytes(32);
        const blob = encryptAtRest(key, 'sensitive handoff state');
        assert.strictEqual(decryptAtRest(key, blob), 'sensitive handoff state');
    });

    it('probes runtime PQ TLS 1.3 support cleanly without throwing', () => {
        const res = probePqTlsSupport();
        assert.strictEqual(typeof res.supported, 'boolean');
        assert.strictEqual(typeof res.preferredGroups, 'string');
    });
});
