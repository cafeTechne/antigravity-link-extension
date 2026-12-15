import assert from 'assert';
import { authMiddleware, safeTokenEquals } from '../middleware/auth';

function runMiddleware(mw: any, reqOverrides: Record<string, any> = {}) {
    return new Promise<{ status: number; body: any; nextCalled: boolean }>((resolve) => {
        let status = 200;
        let body: any = null;
        let nextCalled = false;
        const req: any = {
            method: 'GET',
            path: '/snapshot',
            headers: {},
            query: {},
            ip: '127.0.0.1',
            ...reqOverrides
        };
        const res: any = {
            status(code: number) { status = code; return this; },
            json(payload: any) { body = payload; resolve({ status, body, nextCalled }); return this; }
        };
        mw(req, res, () => {
            nextCalled = true;
            resolve({ status, body, nextCalled });
        });
    });
}

describe('Auth Middleware Security (Phase 1 P0)', () => {
    it('safeTokenEquals matches identical tokens and rejects mismatches/empty', () => {
        assert.strictEqual(safeTokenEquals('abc123', 'abc123'), true);
        assert.strictEqual(safeTokenEquals('abc123', 'abc124'), false);
        assert.strictEqual(safeTokenEquals('short', 'much-longer-token'), false);
        assert.strictEqual(safeTokenEquals('', 'abc123'), false);
        assert.strictEqual(safeTokenEquals('abc123', ''), false);
    });

    it('blocks unauthenticated .json, .png, and /sys routes (fixes wildcard bypass)', async () => {
        const mw = authMiddleware('secret-token-256bit');
        for (const p of ['/artifacts/secret.json', '/artifacts/media/shot.png', '/sys', '/snapshot', '/ide/diagnostics']) {
            const r = await runMiddleware(mw, { path: p });
            assert.strictEqual(r.status, 401, `Expected 401 on ${p}`);
            assert.strictEqual(r.nextCalled, false);
        }
    });

    it('allows only exact public static bootstrap paths without auth', async () => {
        const mw = authMiddleware('secret-token-256bit');
        for (const p of ['/', '/index.html', '/manifest.json', '/icon.png', '/ping']) {
            const r = await runMiddleware(mw, { path: p });
            assert.strictEqual(r.nextCalled, true, `Expected public allow on ${p}`);
        }
    });

    it('supports immediate token rotation via getter callback', async () => {
        let current = 'token-v1';
        const mw = authMiddleware(() => current);

        const r1 = await runMiddleware(mw, { headers: { authorization: 'Bearer token-v1' } });
        assert.strictEqual(r1.nextCalled, true);

        current = 'token-v2';
        const rOld = await runMiddleware(mw, { headers: { authorization: 'Bearer token-v1' } });
        assert.strictEqual(rOld.status, 401);

        const rNew = await runMiddleware(mw, { headers: { authorization: 'Bearer token-v2' } });
        assert.strictEqual(rNew.nextCalled, true);
    });

    it('rate-limits repeated failed auth attempts with 429', async () => {
        const mw = authMiddleware('good-token', { maxFailures: 3, windowMs: 60_000, blockMs: 60_000 });
        for (let i = 0; i < 3; i++) {
            const r = await runMiddleware(mw, { ip: '192.168.1.99', headers: { authorization: 'Bearer wrong' } });
            assert.strictEqual(r.status, 401);
        }
        const blocked = await runMiddleware(mw, { ip: '192.168.1.99', headers: { authorization: 'Bearer good-token' } });
        assert.strictEqual(blocked.status, 429);
    });

    it('blocks cross-origin mutating requests from external internet origins (403)', async () => {
        const mw = authMiddleware('good-token');
        const evil = await runMiddleware(mw, {
            method: 'POST',
            path: '/send',
            headers: { origin: 'https://evil.example', authorization: 'Bearer good-token' }
        });
        assert.strictEqual(evil.status, 403);

        const lan = await runMiddleware(mw, {
            method: 'POST',
            path: '/send',
            headers: { origin: 'https://192.168.1.50:3000', authorization: 'Bearer good-token' }
        });
        assert.strictEqual(lan.nextCalled, true);
    });
});
