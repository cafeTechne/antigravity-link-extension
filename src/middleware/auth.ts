import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';

const PUBLIC_EXACT_PATHS = new Set([
    '/',
    '/index.html',
    '/manifest.json',
    '/icon.png',
    '/favicon.ico',
    '/ping',
    '/.well-known/oauth-protected-resource',
    '/pqc/public-key'
]);

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isPrivateOrLocalHost(hostname: string): boolean {
    const h = hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
    const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
}

/**
 * Constant-time token comparison using equal-length SHA-256 digests so neither
 * token length nor character-by-character timing leaks to callers.
 */
export function safeTokenEquals(provided: string, expected: string): boolean {
    if (!provided || !expected) return false;
    const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
    const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
}

export interface AuthRateLimitOptions {
    maxFailures?: number;
    windowMs?: number;
    blockMs?: number;
    verifyScopedToken?: (token: string, req: Request) => { valid: boolean; reason?: string; requiredScope?: string };
}

export const authMiddleware = (
    tokenOrGetter: string | (() => string),
    rateLimitOpts: AuthRateLimitOptions = {}
) => {
    const maxFailures = rateLimitOpts.maxFailures ?? 20;
    const windowMs = rateLimitOpts.windowMs ?? 60_000;
    const blockMs = rateLimitOpts.blockMs ?? 5 * 60_000;
    const failures = new Map<string, { count: number; windowStart: number; blockedUntil: number }>();

    const getToken = typeof tokenOrGetter === 'function' ? tokenOrGetter : () => tokenOrGetter;

    return (req: Request, res: Response, next: NextFunction) => {
        // Strict cross-origin guard on mutating requests (blocks drive-by CSRF / DNS rebinding)
        if (MUTATING_METHODS.has(req.method.toUpperCase()) && req.headers.origin) {
            try {
                const originHost = new URL(req.headers.origin).hostname;
                if (!isPrivateOrLocalHost(originHost)) {
                    res.status(403).json({ error: 'Cross-origin request forbidden' });
                    return;
                }
            } catch {
                res.status(403).json({ error: 'Invalid Origin header' });
                return;
            }
        }

        // Exact allowlist of public static bootstrap assets only — never wildcard *.json / *.png
        if (PUBLIC_EXACT_PATHS.has(req.path)) {
            return next();
        }

        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const now = Date.now();
        const rec = failures.get(ip);
        if (rec && rec.blockedUntil > now) {
            res.status(429).json({ error: 'Too many failed authentication attempts. Try again later.' });
            return;
        }

        const expected = getToken();
        const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
        const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const queryToken = typeof req.query.token === 'string' ? req.query.token : '';

        if ((bearer && safeTokenEquals(bearer, expected)) || (queryToken && safeTokenEquals(queryToken, expected))) {
            if (rec) failures.delete(ip);
            return next();
        }

        // Optional hybrid PQC-signed scoped token verification (agpqc1.*)
        if (bearer && bearer.startsWith('agpqc1.') && rateLimitOpts.verifyScopedToken) {
            const check = rateLimitOpts.verifyScopedToken(bearer, req);
            if (check.valid) {
                if (rec) failures.delete(ip);
                return next();
            }
            if (check.reason === 'insufficient_scope') {
                res.setHeader('WWW-Authenticate', `Bearer realm="antigravity-link", error="insufficient_scope", scope="${check.requiredScope || 'ag:admin'}"`);
                res.status(403).json({ error: 'Insufficient scope', requiredScope: check.requiredScope });
                return;
            }
        }

        // Track failed auth attempts per source IP
        if (!rec || now - rec.windowStart > windowMs) {
            failures.set(ip, { count: 1, windowStart: now, blockedUntil: 0 });
        } else {
            rec.count += 1;
            if (rec.count >= maxFailures) {
                rec.blockedUntil = now + blockMs;
                console.warn(`[SECURITY] Rate-limiting ${ip} for ${Math.round(blockMs / 1000)}s after ${rec.count} failed auth attempts`);
            }
        }

        res.status(401).json({ error: 'Unauthorized' });
    };
};
