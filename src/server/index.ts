import express, { Router } from 'express';
import https from 'https';
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import selfsigned from 'selfsigned';
import { WebSocketServer, WebSocket } from 'ws';
import { discoverInstances, connectCDP, discoverParentPageTarget, discoverBrowserPreviewTargets } from '../services/cdp';
import {
    injectFile, injectMessage, captureSnapshot, captureSnapshotDebug, clickElement,
    listModels, setModel, getUsage, listConversations, newConversation, switchConversation, searchConversations,
    getPendingPrompts, expandStep, rateResponse, getChangedFiles, getBranch, switchBranch, switchProject,
    revertToTurn, conversationRowAction, loadOlderMessages, captureScreenshot, getModelReasoningLevels,
    inspectBrowserPreview, captureBrowserConsoleAndNetwork
} from '../services/antigravity';
import {
    HybridIdentity, HybridKemKeypair, loadOrCreateHybridIdentity, getPublicIdentity, signHybrid,
    issueScopedToken, verifyScopedToken, generateHybridKemKeypair, serverDecapsulateHybrid,
    probePqTlsSupport
} from '../crypto/pqc';
import { getLsConnection, invalidateLsCache, cancelCascadeInvocation } from '../services/ls-discovery';
import { CDPConnection, Snapshot, CDPInfo, IdeBridgeCallbacks } from '../types';
import { authMiddleware, safeTokenEquals } from '../middleware/auth';
import { securityMiddleware } from '../middleware/security';
import { IsGeneratingTracker } from './isGeneratingTracker';

// Config defaults (aligned with root server)
// JSON body ceiling for legacy base64 / API calls; raw binary streaming /upload has no fixed cap
// and is bounded only by available free space on the target drive (minus a 64 MB safety reserve).
const JSON_BODY_LIMIT_MB = 256;
const DISK_SPACE_RESERVE_BYTES = 64 * 1024 * 1024;
const POLL_INTERVAL = 3000;
const HTTP_TIMEOUT = 2000;

const TOKEN_FILENAME = '.token';
const CERT_FILENAME = 'cert.pem';
const KEY_FILENAME = 'key.pem';

interface State {
    cdpConnections: CDPConnection[];
    lastSnapshot: Snapshot | null;
    lastSnapshotHash: string | null;
    activePort: number | null;
    activeTargetId: string | null;
    snapshotCache: Map<number, Snapshot>;
    wssRef: WebSocketServer | null;
    pollInterval: NodeJS.Timeout | null;
    missedSnapshots: number;
    reinitInProgress: boolean;
    lastCdpInitAttemptAt: number;
    lastBroadcastIsGenerating: boolean;
}

export class AntigravityServer {
    private app: express.Express;
    private server?: http.Server | https.Server;
    private wss?: WebSocketServer;
    private uploadsDir: string;
    private publicDir: string;
    private themeSymbolsDir: string | null = null;
    private extensionPath: string;
    private storageDir: string;
    private workspaceRoot: string;
    private port: number;
    private useHttps: boolean;
    private preferredHost: string;
    private bindAddress: string;
    private ephemeralToken: boolean;
    private tlsMinVersion: 'TLSv1.3' | 'TLSv1.2';
    private requirePqc: boolean;
    private pqcIdentity: HybridIdentity;
    private pqcKemKeys: HybridKemKeypair;
    private pqcSessions = new Map<string, { sessionKeyC2S: Buffer; sessionKeyS2C: Buffer; nextSeq: number; createdAt: number }>();
    private elicitations = new Map<string, { message: string; status: 'pending' | 'approved' | 'declined'; expiresAt: number }>();
    private pqTlsProbe = probePqTlsSupport();
    private _localUrl = '';
    private _secureUrl = '';
    private authToken: string;
    private state: State;
    private useAuth: boolean;

    private primarySendFn: ((msg: string) => Promise<boolean>) | null = null;
    private getActiveCascadeIdFn: (() => Promise<string>) | null = null;
    private ideBridge: IdeBridgeCallbacks | null = null;
    private isGeneratingTracker = new IsGeneratingTracker(10_000);
    private sendInFlight = false;
    private lastSentMessage = '';
    private lastSentAt = 0;
    private mcpSessions = new Map<string, { createdAt: number; sseClients: Set<express.Response> }>();

    constructor(
        port: number,
        extensionPath: string,
        workspaceRoot?: string,
        useHttps = true,
        preferredHost = '',
        primarySendFn?: (message: string) => Promise<boolean>,
        getActiveCascadeIdFn?: () => Promise<string>,
        ideBridge?: IdeBridgeCallbacks,
        options?: { storageDir?: string; ephemeralToken?: boolean; bindAddress?: string; initialToken?: string; tlsMinVersion?: string; requirePqc?: boolean; themeSymbolsDir?: string }
    ) {
        this.port = port;
        this.useHttps = useHttps;
        this.preferredHost = preferredHost.trim();
        this.bindAddress = (options?.bindAddress === '127.0.0.1') ? '127.0.0.1' : '0.0.0.0';
        this.ephemeralToken = Boolean(options?.ephemeralToken);
        this.tlsMinVersion = options?.tlsMinVersion === 'TLSv1.2' ? 'TLSv1.2' : 'TLSv1.3';
        this.requirePqc = Boolean(options?.requirePqc);
        this.themeSymbolsDir = (options?.themeSymbolsDir && fs.existsSync(options.themeSymbolsDir))
            ? path.resolve(options.themeSymbolsDir)
            : null;
        this.primarySendFn = primarySendFn || null;
        this.getActiveCascadeIdFn = getActiveCascadeIdFn || null;
        this.ideBridge = ideBridge || null;
        this.extensionPath = extensionPath;
        // Store secrets (.token, cert.pem, key.pem, pqc-identity.json) strictly outside the extension install dir
        // so they can never be accidentally bundled into a .vsix package.
        this.storageDir = options?.storageDir || path.join(os.homedir(), '.antigravity-link');
        if (!fs.existsSync(this.storageDir)) {
            fs.mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
        }
        this.pqcIdentity = loadOrCreateHybridIdentity(this.storageDir);
        this.pqcKemKeys = generateHybridKemKeypair();
        this.app = express();
        // Prefer workspace root uploads/public (matches npm run dev), fall back to extension path
        const rootBase = workspaceRoot || process.cwd();
        this.workspaceRoot = rootBase;
        const rootUploads = path.join(rootBase, 'uploads');
        const rootPublic = path.join(rootBase, 'public');
        this.uploadsDir = fs.existsSync(rootUploads) ? rootUploads : path.join(extensionPath, 'uploads');
        // Only prefer the workspace's public/ if it contains index.html; otherwise a
        // workspace that happens to have a public/ folder (React, Next, etc.) would
        // shadow the extension's own index.html, returning a blank page.
        const extPublic = path.join(extensionPath, 'public');
        this.publicDir = (fs.existsSync(rootPublic) && fs.existsSync(path.join(rootPublic, 'index.html')))
            ? rootPublic
            : extPublic;
        this.state = {
            cdpConnections: [],
            lastSnapshot: null,
            lastSnapshotHash: null,
            activePort: null,
            activeTargetId: null,
            snapshotCache: new Map(),
            wssRef: null,
            pollInterval: null,
            missedSnapshots: 0,
            reinitInProgress: false,
            lastCdpInitAttemptAt: 0,
            lastBroadcastIsGenerating: false
        };
        this.useAuth = true;
        this.authToken = (!this.ephemeralToken && options?.initialToken && options.initialToken.length >= 20)
            ? options.initialToken
            : this.loadOrCreateToken(this.storageDir);
        if (options?.initialToken && !this.ephemeralToken) {
            this.writeSecretFile(path.join(this.storageDir, TOKEN_FILENAME), this.authToken);
        }

        if (!fs.existsSync(this.uploadsDir)) {
            fs.mkdirSync(this.uploadsDir, { recursive: true });
        }

        this.configureMiddleware();
        this.configureRoutes();
    }

    public get localUrl() { return this._localUrl; }
    public get secureUrl() { return this._secureUrl; }
    public get token() { return this.authToken; }

    private writeSecretFile(filePath: string, content: string | Buffer): void {
        fs.writeFileSync(filePath, content, { mode: 0o600 });
        if (process.platform !== 'win32') {
            try { fs.chmodSync(filePath, 0o600); } catch { /* best-effort */ }
        }
    }

    private generateSecureToken(): string {
        return crypto.randomBytes(32).toString('base64url');
    }

    private loadOrCreateToken(basePath: string): string {
        const tokenPath = path.join(basePath, TOKEN_FILENAME);
        if (process.env.AUTH_TOKEN) return process.env.AUTH_TOKEN;
        if (!this.ephemeralToken && fs.existsSync(tokenPath)) {
            const existing = fs.readFileSync(tokenPath, 'utf8').trim();
            if (existing.length >= 20) return existing;
        }
        const token = this.generateSecureToken();
        this.writeSecretFile(tokenPath, token);
        return token;
    }

    public rotateToken(): string {
        const nextToken = this.generateSecureToken();
        this.authToken = nextToken;
        const tokenPath = path.join(this.storageDir, TOKEN_FILENAME);
        this.writeSecretFile(tokenPath, nextToken);
        // Refresh advertised URLs with new token
        const protocol = this.useHttps ? 'https' : 'http';
        const host = this.bindAddress === '127.0.0.1' ? '127.0.0.1' : this.pickBestLocalIp(os.networkInterfaces());
        const authQuery = this.useAuth ? `?token=${this.authToken}` : '';
        this._localUrl = `${protocol}://${host}:${this.port}/${authQuery}`;
        this._secureUrl = this.useHttps ? this._localUrl : '';
        // Disconnect existing WS clients so old tokens are immediately revoked
        if (this.wss) {
            this.wss.clients.forEach(c => { try { c.close(1008, 'Token rotated'); } catch { } });
        }
        return nextToken;
    }


    private configureMiddleware() {
        this.app.use(express.json({ limit: `${JSON_BODY_LIMIT_MB}mb` }));
        this.app.use(express.urlencoded({ limit: `${JSON_BODY_LIMIT_MB}mb`, extended: true }));
        this.app.use(express.static(this.publicDir, {
            etag: false,
            lastModified: false,
            maxAge: 0,
            setHeaders: (res) => {
                res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
                res.setHeader('Pragma', 'no-cache');
                res.setHeader('Expires', '0');
            }
        }));
        if (this.useAuth) {
            const pubId = getPublicIdentity(this.pqcIdentity);
            this.app.use(authMiddleware(() => this.authToken, {
                verifyScopedToken: (tok, req) => {
                    const p = req.path;
                    const requiredScope =
                        p.startsWith('/ide/terminals/send') ? 'ag:terminal'
                            : (p.startsWith('/changes') || p.startsWith('/git/commit') || p.startsWith('/git/stage') ? 'ag:diffs'
                                : (req.method === 'GET' ? 'ag:read' : 'ag:chat'));
                    const res = verifyScopedToken(pubId, tok, requiredScope);
                    return { valid: res.valid, reason: res.reason, requiredScope };
                }
            }));
        }
        this.app.use(securityMiddleware);
    }

    // CDP helpers
    private scoreTarget(target: { title?: string; url?: string }): number {
        const title = (target.title || '').toLowerCase();
        const url = (target.url || '').toLowerCase();
        let score = 0;
        if (url.includes('extensionview=true') || url.includes('hostvariant=antigravity')) score += 30;
        if (title.includes('antigravity chat') || (title.includes(' - antigravity') && !title.includes('antigravity ide'))) score += 12;
        if (url.includes('workbench') || url.includes('jetski')) score += 6;
        if (title.includes('antigravity-link')) score += 6;
        if (title.includes('launchpad')) score += 2; // lower priority than chat
        if (title.includes('antigravity')) score += 2;
        if (title.includes('auth.ts')) score -= 6;
        if (url.includes('devtools') || title.includes('visual studio code')) score -= 8;
        if (title.includes('vscode-webview')) score -= 8;
        if (url.includes('/chat') || url.includes('/assistant')) score += 4;
        if (url.includes('workbench.html')) score += 5;
        return score;
    }

    private isWorkbenchTarget(target: { title?: string; url?: string }): boolean {
        const title = (target.title || '').toLowerCase();
        const url = (target.url || '').toLowerCase();
        return url.includes('extensionview=true') ||
            url.includes('hostvariant=antigravity') ||
            url.includes('workbench') ||
            url.includes('jetski') ||
            title.includes('antigravity') ||
            title.includes('launchpad');
    }

    // Prefer chat targets (exclude QR/devtools/extension webviews)
    private isChatTarget(target: { title?: string; url?: string }): boolean {
        const title = (target.title || '').toLowerCase();
        const url = (target.url || '').toLowerCase();
        if (title.includes('devtools') || url.includes('devtools')) return false;
        if (title.includes('vscode-webview')) return false;
        if (title.includes('auth.ts')) return false;
        return this.isWorkbenchTarget(target);
    }

    private isSnapshotUsable(snapshot: Snapshot): boolean {
        const html = String(snapshot?.html || '');
        if (!html || html.length < 64) return false;

        const controlsMeta: any = (snapshot as any).controlsMeta || {};
        const surfaceSignals: any = (snapshot as any).surfaceSignals || {};
        const modeText = String(controlsMeta?.mode?.text || '').trim();
        const modelText = String(controlsMeta?.model?.text || '').trim();
        const hasControlMeta = !!(modeText || modelText);

        const hasCascade = !!surfaceSignals.hasCascade ||
            /id\s*=\s*["'](?:cascade|conversation|chat|thread|messages|history|session)["']/i.test(html) ||
            /data-testid\s*=\s*["'](?:conversation-view|aux-pane-split|agent-input-box|home-greeting)["']/i.test(html);
        const hasComposer = !!surfaceSignals.hasComposer ||
            /contenteditable\s*=\s*["']true["']/i.test(html) ||
            /data-lexical-editor/i.test(html) ||
            /role\s*=\s*["'](?:textbox|combobox)["']/i.test(html);
        const hasMessages = !!surfaceSignals.hasMessages ||
            /data-message-id|role\s*=\s*["']article["']|class\s*=\s*["'][^"']*message/i.test(html);

        const commandPaletteSignals =
            /developer:\s|reload window|recently used|other commands|command palette|type a command/i.test(html) ||
            !!surfaceSignals.hasCommandPalette;

        if (commandPaletteSignals && !hasCascade && !hasComposer && !hasMessages && !hasControlMeta) {
            return false;
        }

        return hasCascade || hasComposer || hasMessages || hasControlMeta;
    }

    private async probeCandidateForChat(candidate: CDPInfo): Promise<{ ok: boolean; score: number; reason: string; connection?: CDPConnection }> {
        const probeExpression = `(() => {
            const q = (s) => document.querySelector(s);
            const hasCascade = !!q('#cascade, #conversation, #chat, #thread, #messages, #history, #session, [data-testid="conversation-view"], [data-testid="aux-pane-split"], [data-testid="agent-input-box"], [data-testid="home-greeting"], [id*="cascade"], [id*="conversation"], [id*="chat"], [id*="thread"], [id*="message"]');
            const hasComposer = !!q('[data-lexical-editor="true"][contenteditable="true"], [contenteditable="true"][role="textbox"], [contenteditable="true"][role="combobox"], textarea');
            const hasMessages = !!q('[data-message-id], [data-testid*="message" i], [class*="message"], article, [role="article"]');
            const hasCommandPalette = !!q('.quick-input-widget, [id*="quickInput" i], [aria-label*="Type a command" i]');
            return { hasCascade, hasComposer, hasMessages, hasCommandPalette, title: String(document.title || ''), href: String(location.href || '') };
        })()`;

        try {
            const conn = await connectCDP(candidate.url, candidate.id, candidate.title);
            const ctxIds = conn.contexts.map(c => c.id);
            let bestScore = -999;
            let bestDiag: any = null;
            let hadResult = false;

            for (const ctxId of ctxIds) {
                try {
                    const result = await conn.call("Runtime.evaluate", {
                        expression: probeExpression,
                        returnByValue: true,
                        contextId: ctxId
                    });
                    const value = result?.result?.value;
                    if (!value) continue;
                    hadResult = true;
                    const score =
                        (value.hasCascade ? 6 : 0) +
                        (value.hasComposer ? 7 : 0) +
                        (value.hasMessages ? 5 : 0) +
                        (value.hasCommandPalette ? -5 : 0);
                    if (score > bestScore) {
                        bestScore = score;
                        bestDiag = value;
                    }
                } catch { }
            }

            if (!hadResult) {
                try {
                    const result = await conn.call("Runtime.evaluate", {
                        expression: probeExpression,
                        returnByValue: true
                    });
                    const value = result?.result?.value;
                    if (value) {
                        const score =
                            (value.hasCascade ? 6 : 0) +
                            (value.hasComposer ? 7 : 0) +
                            (value.hasMessages ? 5 : 0) +
                            (value.hasCommandPalette ? -5 : 0);
                        bestScore = score;
                        bestDiag = value;
                        hadResult = true;
                    }
                } catch { }
            }

            const titleScore = this.scoreTarget(candidate);
            const finalScore = (hadResult ? bestScore : -10) + titleScore;
            const isPaletteOnly = !!bestDiag?.hasCommandPalette && !bestDiag?.hasCascade && !bestDiag?.hasComposer && !bestDiag?.hasMessages;
            const ok = finalScore >= 4 && !isPaletteOnly;
            const reason = ok ? 'chat_surface' : (isPaletteOnly ? 'command_palette_surface' : 'weak_chat_signal');
            console.log(`[TRACE] cdp.probe ${JSON.stringify({ id: candidate.id, title: candidate.title, score: finalScore, reason, diag: bestDiag || null })}`);
            if (!ok) {
                try { conn.ws.close(); } catch { }
                return { ok: false, score: finalScore, reason };
            }
            return { ok: true, score: finalScore, reason, connection: conn };
        } catch (error) {
            return { ok: false, score: -999, reason: (error as Error)?.message || 'connect_failed' };
        }
    }

    private async initCDP(targetId?: string): Promise<void> {
        const instances = await discoverInstances();

        // Select target by id if provided, else best-scoring chat target, else best overall
        let chosen = targetId ? instances.find(i => i.id === targetId) : null;
        if (!chosen) {
            const chatTargets = instances.filter(i => this.isChatTarget(i));
            const prioritizedChat = [...chatTargets].sort((a, b) => this.scoreTarget(b) - this.scoreTarget(a));
            chosen = prioritizedChat[0] || [...instances].sort((a, b) => this.scoreTarget(b) - this.scoreTarget(a))[0];
        }

        // Close existing
        this.state.cdpConnections.forEach(c => { try { c.ws.close(); } catch { } });
        this.state.cdpConnections = [];
        this.state.activeTargetId = null;
        this.state.activePort = null;
        // Reset generation tracking so stale hash state doesn't produce false positives
        this.isGeneratingTracker.reset();
        this.state.lastBroadcastIsGenerating = false;

        // User explicitly selected a target: honor it first and keep it if it connects.
        if (targetId && chosen) {
            try {
                const conn = await connectCDP(chosen.url, chosen.id, chosen.title);
                this.state.cdpConnections.push(conn);
                this.state.activePort = chosen.port;
                this.state.activeTargetId = chosen.id;
                await this.updateSnapshot();
                return;
            } catch {
                // fall through to probing fallback candidates
            }
        }

        const prioritized = [...instances].sort((a, b) => this.scoreTarget(b) - this.scoreTarget(a));
        const candidates = chosen ? [chosen, ...prioritized.filter(t => t.id !== chosen!.id)] : prioritized;
        if (candidates.length === 0) return;

        let selectedConn: CDPConnection | null = null;
        let selectedTarget: CDPInfo | null = null;
        let fallbackConn: CDPConnection | null = null;
        let fallbackTarget: CDPInfo | null = null;

        for (const candidate of candidates) {
            const probe = await this.probeCandidateForChat(candidate);
            if (probe.ok && probe.connection) {
                selectedConn = probe.connection;
                selectedTarget = candidate;
                break;
            }

            if (!fallbackConn) {
                try {
                    fallbackConn = await connectCDP(candidate.url, candidate.id, candidate.title);
                    fallbackTarget = candidate;
                } catch { }
            }
        }

        if (!selectedConn && fallbackConn && fallbackTarget) {
            selectedConn = fallbackConn;
            selectedTarget = fallbackTarget;
            console.log(`[TRACE] cdp.fallback_target ${JSON.stringify({ id: fallbackTarget.id, title: fallbackTarget.title })}`);
        }

        if (selectedConn && selectedTarget) {
            this.state.cdpConnections.push(selectedConn);
            this.state.activePort = selectedTarget.port;
            this.state.activeTargetId = selectedTarget.id;
        }

        await this.updateSnapshot();
    }

    private async updateSnapshot(forceBroadcast = false): Promise<boolean> {
        if (this.state.cdpConnections.length === 0) {
            const now = Date.now();
            if (!this.state.reinitInProgress && (now - this.state.lastCdpInitAttemptAt > 2000)) {
                this.state.reinitInProgress = true;
                this.state.lastCdpInitAttemptAt = now;
                console.log('[TRACE] cdp.reconnect attempting init from empty-connection state');
                try {
                    await this.initCDP();
                } catch (err) {
                    console.log('[TRACE] cdp.reconnect failed:', (err as Error).message);
                } finally {
                    this.state.reinitInProgress = false;
                }
            }
            return false;
        }

        // Only capture from active target (first/only connection)
        const cdp = this.state.activeTargetId
            ? this.state.cdpConnections.find(c => c.id === this.state.activeTargetId)
            : this.state.cdpConnections[0];
        if (!cdp) return false;
        try {
            const snapshot = await captureSnapshot(cdp);
            if (snapshot && !snapshot.error) {
                if (!this.isSnapshotUsable(snapshot)) {
                    console.log('[TRACE] snapshot.rejected unusable surface');
                    this.state.missedSnapshots += 1;
                    // If we were broadcasting isGenerating:true but the cancel button is
                    // no longer visible in this (unusable) snapshot, clear stop state now
                    // rather than waiting for reinit (which takes 3+ poll cycles).
                    if (this.state.lastBroadcastIsGenerating && !(snapshot as any).isGenerating) {
                        this.isGeneratingTracker.reset();
                        this.state.lastBroadcastIsGenerating = false;
                        if (this.state.lastSnapshot) {
                            (this.state.lastSnapshot as any).isGenerating = false;
                            this.broadcastSnapshot(this.state.lastSnapshot);
                        }
                    }
                    return false;
                }
                const hash = this.hashString(snapshot.html);
                const wasGenerating = this.state.lastBroadcastIsGenerating;
                // Ground-truth DOM signal: Antigravity's cancel button
                // ([data-tooltip-id="input-send-button-cancel-tooltip"]) is only visible
                // while generation is actively running. Do not OR in hash-change heuristics,
                // because relative timestamps ("3m ago" -> "4m ago") and UI toggles mutate
                // snapshot.html while idle and cause phantom stop-button cycling.
                const isGenerating = !!(snapshot as any).isGenerating;
                if (!isGenerating && wasGenerating) this.isGeneratingTracker.reset();
                (snapshot as any).isGenerating = isGenerating;

                // When generation first starts, capture button inventory for stop-button debugging.
                if (!wasGenerating && isGenerating) {
                    this.captureStopProbe(cdp).catch(() => { /* best-effort */ });
                }

                if (forceBroadcast || hash !== this.state.lastSnapshotHash) {
                    // HTML changed or broadcast was explicitly requested (e.g. after /click opened a portal menu in controlsHtml)
                    this.state.lastSnapshot = snapshot;
                    this.state.lastSnapshotHash = hash;
                    this.state.missedSnapshots = 0;
                    this.state.lastBroadcastIsGenerating = isGenerating;
                    if (this.state.activePort) this.state.snapshotCache.set(this.state.activePort, snapshot);
                    this.broadcastSnapshot(snapshot);
                    return true;
                }

                // HTML unchanged but isGenerating flipped — push fresh snapshot so client clears stop UI
                if (isGenerating !== this.state.lastBroadcastIsGenerating) {
                    this.state.lastBroadcastIsGenerating = isGenerating;
                    this.state.lastSnapshot = snapshot;
                    if (this.state.activePort) this.state.snapshotCache.set(this.state.activePort, snapshot);
                    this.broadcastSnapshot(snapshot);
                }
                this.state.missedSnapshots = 0;
                return false;
            } else if (snapshot && snapshot.error) {
                console.error(`⚠️ Capture Error (${cdp.title}):`, snapshot.error);
            }
        } catch (err) {
            console.error('Snapshot error:', (err as Error).message);
        }

        this.state.missedSnapshots += 1;
        if (this.state.missedSnapshots >= 3 && !this.state.reinitInProgress) {
            this.state.reinitInProgress = true;
            console.log('[TRACE] snapshot.missed_reinit attempting CDP rebind');
            try {
                await this.initCDP();
            } catch (err) {
                console.log('[TRACE] snapshot.missed_reinit failed:', (err as Error).message);
            } finally {
                this.state.reinitInProgress = false;
                this.state.missedSnapshots = 0;
            }
        }
        return false;
    }

    private broadcastSnapshot(snapshot: Snapshot): void {
        if (!this.wss) return;
        const message = JSON.stringify({
            type: 'snapshot',
            data: snapshot,
            timestamp: new Date().toISOString()
        });
        this.wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        });
        // Push MCP resource update notification to any active Streamable HTTP SSE subscribers
        if (this.mcpSessions.size > 0) {
            const ssePayload = `data: ${JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/resources/updated',
                params: { uri: 'antigravity://conversation/active' }
            })}\n\n`;
            this.mcpSessions.forEach(session => {
                session.sseClients.forEach(client => {
                    try { client.write(ssePayload); } catch { /* ignore closed */ }
                });
            });
        }
    }

    /**
     * Runs when isGenerating first flips true.  Captures a full button inventory
     * from the main VS Code frame (no contextId) and saves to ag-stop-probe.json
     * so we can see exactly what the Cancel/Stop button looks like in the live DOM.
     */
    private async captureStopProbe(cdp: CDPConnection): Promise<void> {
        // Runs in ALL contexts (main world + every sub-frame) when generation first starts.
        // Captures a full button inventory so we can identify the Cancel button's attributes.
        const PROBE = `(() => {
            try {
                const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
                const btnData = (b) => {
                    const r = b.getBoundingClientRect();
                    return {
                        aria: norm(b.getAttribute('aria-label') || ''),
                        title: norm(b.getAttribute('title') || ''),
                        cls: (b.className || '').toString().slice(0, 100),
                        text: norm(b.textContent || '').slice(0, 60),
                        innerHTML: b.innerHTML.replace(/\\s+/g, ' ').slice(0, 200),
                        hasSvg: !!b.querySelector('svg'),
                        dataAttrs: Object.fromEntries(
                            Array.from(b.attributes)
                                .filter(a => a.name.startsWith('data-'))
                                .map(a => [a.name, a.value.slice(0, 40)])
                        ),
                        visible: r.width > 0 && r.height > 0,
                        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
                    };
                };
                const allBtns = Array.from(document.querySelectorAll('button,[role="button"]'));
                // Priority: dump the input box buttons in full (these contain the cancel button)
                const inputBox = document.querySelector('#antigravity\\\\.agentSidePanelInputBox') ||
                                 document.querySelector('[id*="SidePanel"][id*="Input"]');
                const inputBoxBtns = inputBox
                    ? Array.from(inputBox.querySelectorAll('button,[role="button"]')).map(btnData)
                    : null;
                return {
                    frameUrl: window.location.href,
                    totalBtns: allBtns.length,
                    inputBoxFound: !!inputBox,
                    inputBoxBtns,
                    buttons: allBtns.slice(0, 40).map(btnData)
                };
            } catch(e) { return { error: String(e) }; }
        })()`;

        try {
            const allContextIds: Array<number | null> = [null, ...cdp.contexts.map(c => c.id)];
            const contextResults: object[] = [];
            for (const ctxId of allContextIds) {
                try {
                    const params: Record<string, unknown> = { expression: PROBE, returnByValue: true };
                    if (ctxId !== null) params.contextId = ctxId;
                    const result = await cdp.call("Runtime.evaluate", params);
                    const val = result?.result?.value;
                    if (val) contextResults.push({ ctxId: ctxId ?? 'main', ...val });
                } catch { /* skip failed context */ }
            }
            const out = { ts: new Date().toISOString(), source: 'auto-on-generation-start', contexts: contextResults };
            fs.writeFileSync(path.join(this.workspaceRoot, 'ag-stop-probe.json'), JSON.stringify(out, null, 2));
            const totalBtns = contextResults.reduce((s, c: any) => s + (c.totalBtns || 0), 0);
            console.log('[STOP-PROBE] saved', contextResults.length, 'contexts,', totalBtns, 'total buttons to ag-stop-probe.json');
        } catch { /* best-effort — never throws to caller */ }
    }

    private hashString(input: string): string {
        let hash = 0;
        for (let i = 0; i < input.length; i++) {
            const chr = input.charCodeAt(i);
            hash = ((hash << 5) - hash) + chr;
            hash |= 0;
        }
        return hash.toString();
    }

    private isPrivateIPv4(ip: string): boolean {
        if (!ip || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
        const parts = ip.split('.').map(n => Number(n));
        if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return false;
        if (parts[0] === 10) return true;
        if (parts[0] === 192 && parts[1] === 168) return true;
        if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
        return false;
    }

    private pickBestLocalIp(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string {
        if (this.preferredHost && this.isPrivateIPv4(this.preferredHost)) return this.preferredHost;

        const candidates: { name: string; addr: string }[] = [];
        for (const name of Object.keys(interfaces)) {
            for (const iface of interfaces[name] || []) {
                if (!iface.internal && iface.family === 'IPv4') {
                    candidates.push({ name, addr: iface.address });
                }
            }
        }
        if (candidates.length === 0) return 'localhost';

        const scored = candidates.map(c => {
            const lname = c.name.toLowerCase();
            let score = 0;
            if (this.isPrivateIPv4(c.addr)) score += 20;
            if (c.addr.startsWith('192.168.')) score += 8;
            if (lname.includes('wi-fi') || lname.includes('wireless')) score += 5;
            if (lname.includes('ethernet') || /^en\d+$/i.test(c.name) || /^eth\d+$/i.test(c.name)) score += 4;
            if (lname.includes('virtual') || lname.includes('vbox') || lname.includes('wsl') || lname.includes('vpn') || lname.includes('tailscale')) score -= 15;
            if (lname.includes('vethernet') || lname.includes('hyper-v') || lname.includes('docker')) score -= 20;
            // Filter out APIPA (169.254.x.x) and Docker bridge (172.17.x.x) ranges
            if (c.addr.startsWith('169.254.')) score -= 30;
            if (c.addr.startsWith('172.17.') || c.addr.startsWith('172.18.') || c.addr.startsWith('172.19.')) score -= 20;
            return { ...c, score };
        }).sort((a, b) => b.score - a.score);

        return scored[0]?.addr || 'localhost';
    }

    /**
     * Resolve a CDPConnection for an optional per-call `target` (exact target ID or
     * case-insensitive title substring). When `target` refers to a different window than
     * the currently active one, opens a short-lived connection and returns a `close()`
     * callback so the active mobile view is NOT hijacked.
     */
    private async resolveCdp(targetQuery?: string): Promise<{ cdp: CDPConnection | null; close: () => void }> {
        const noop = () => { };
        const activeCdp = this.state.activeTargetId
            ? this.state.cdpConnections.find(c => c.id === this.state.activeTargetId)
            : this.state.cdpConnections[0];

        const q = String(targetQuery || '').trim();
        if (!q) return { cdp: activeCdp || null, close: noop };

        const lower = q.toLowerCase();
        if (activeCdp && (activeCdp.id === q || String(activeCdp.title || '').toLowerCase().includes(lower))) {
            return { cdp: activeCdp, close: noop };
        }

        const instances = await discoverInstances();
        const match = instances.find(i => i.id === q)
            || instances.find(i => String(i.title || '').toLowerCase().includes(lower));
        if (!match) return { cdp: null, close: noop };

        const tempConn = await connectCDP(match.url, match.id, match.title);
        return {
            cdp: tempConn,
            close: () => { try { tempConn.ws.close(); } catch { } }
        };
    }

    private findBrainFile(filename: string): string | null {
        const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
        if (!fs.existsSync(brainDir)) return null;
        try {
            const entries = fs.readdirSync(brainDir, { withFileTypes: true })
                .filter(e => e.isDirectory())
                .map(e => {
                    const full = path.join(brainDir, e.name);
                    try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return { full, mtime: 0 }; }
                })
                .sort((a, b) => b.mtime - a.mtime);
            for (const entry of entries) {
                const filePath = path.join(entry.full, filename);
                if (fs.existsSync(filePath)) return filePath;
            }
        } catch { }
        return null;
    }

    private configureRoutes() {
        const router = Router();

        router.get('/ping', (_req, res) => res.send('pong'));

        // Cross-platform local proxy for Antigravity IDE's built-in theme-symbols SVGs
        // (avoids bundling proprietary icon assets in the extension/repo).
        router.get('/theme-symbols/*', (req, res) => {
            if (!this.themeSymbolsDir) return res.status(404).end();
            const rawRel = String((req.params as any)[0] || '').replace(/\\/g, '/');
            if (!rawRel || rawRel.includes('..') || !rawRel.toLowerCase().endsWith('.svg')) {
                return res.status(403).end();
            }
            const resolved = path.resolve(this.themeSymbolsDir, rawRel);
            if (!resolved.startsWith(this.themeSymbolsDir + path.sep)) {
                return res.status(403).end();
            }
            if (!fs.existsSync(resolved)) return res.status(404).end();
            res.setHeader('Content-Type', 'image/svg+xml');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.sendFile(resolved);
        });

        router.get('/sys', (_req, res) => {
            res.json({
                interfaces: os.networkInterfaces(),
                platform: os.platform(),
                arch: os.arch(),
                uptime: os.uptime()
            });
        });

        router.get('/snapshot', async (req, res) => {
            const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
            if (target) {
                const { cdp, close } = await this.resolveCdp(target);
                if (!cdp) return res.status(404).json({ error: `Target not found: ${target}` });
                try {
                    const snap = await captureSnapshot(cdp);
                    if (!snap || snap.error) return res.status(503).json({ error: snap?.error || 'Snapshot failed' });
                    return res.json(snap);
                } finally {
                    close();
                }
            }
            if (!this.state.lastSnapshot) return res.status(503).json({ error: 'No snapshot available yet' });
            res.json(this.state.lastSnapshot);
        });

        router.get('/artifacts', (req, res) => {
            const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            if (!fs.existsSync(brainRoot)) return res.json({ ok: true, brainId: null, artifacts: [], recentBrains: [] });
            try {
                const brainDirs = fs.readdirSync(brainRoot, { withFileTypes: true })
                    .filter(e => e.isDirectory())
                    .map(e => {
                        const full = path.join(brainRoot, e.name);
                        try { return { id: e.name, full, mtime: fs.statSync(full).mtimeMs }; } catch { return { id: e.name, full, mtime: 0 }; }
                    })
                    .sort((a, b) => b.mtime - a.mtime);

                const requestedBrain = typeof req.query.brainId === 'string' ? path.basename(req.query.brainId.trim()) : '';
                const activeBrain = requestedBrain
                    ? brainDirs.find(b => b.id === requestedBrain)
                    : brainDirs[0];

                const artifacts = activeBrain
                    ? fs.readdirSync(activeBrain.full, { withFileTypes: true })
                        .filter(e => e.isFile() && /\.(md|resolved|txt|json)$/i.test(e.name) && !e.name.startsWith('.'))
                        .map(e => {
                            const fp = path.join(activeBrain.full, e.name);
                            const st = fs.statSync(fp);
                            return { name: e.name, size: st.size, mtime: new Date(st.mtimeMs).toISOString() };
                        })
                        .sort((a, b) => b.mtime.localeCompare(a.mtime))
                    : [];

                res.json({
                    ok: true,
                    brainId: activeBrain?.id || null,
                    artifacts,
                    recentBrains: brainDirs.slice(0, 10).map(b => ({ id: b.id, mtime: new Date(b.mtime).toISOString() }))
                });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.get('/artifacts/:name', (req, res) => {
            const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            const safeName = path.basename(String(req.params.name || ''));
            if (!safeName || safeName.startsWith('.')) return res.status(400).json({ error: 'Invalid artifact name' });
            const requestedBrain = typeof req.query.brainId === 'string' ? path.basename(req.query.brainId.trim()) : '';
            let filePath: string | null = null;
            if (requestedBrain) {
                const candidate = path.resolve(brainRoot, requestedBrain, safeName);
                if (candidate.startsWith(path.resolve(brainRoot) + path.sep) && fs.existsSync(candidate)) {
                    filePath = candidate;
                }
            } else {
                filePath = this.findBrainFile(safeName);
            }
            if (!filePath) return res.status(404).json({ error: `Artifact not found: ${safeName}` });
            try {
                const content = fs.readFileSync(filePath, 'utf8');
                res.json({ ok: true, name: safeName, path: filePath, content });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.post('/changes/accept', async (req, res) => {
            const target = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
            if (!target && this.ideBridge) {
                const ok = await this.ideBridge.runCommand('antigravity.acceptAllChanges');
                if (ok) {
                    setTimeout(() => this.updateSnapshot(true), 250);
                    return res.json({ ok: true, method: 'vscode_command', command: 'antigravity.acceptAllChanges' });
                }
            }
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await clickElement(cdp, 'Accept All', 'button');
                if (r.success) setTimeout(() => this.updateSnapshot(true), 250);
                res.status(r.success ? 200 : 404).json({ ok: r.success, method: 'cdp_click', result: r });
            } finally {
                close();
            }
        });

        router.post('/changes/reject', async (req, res) => {
            const target = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
            if (!target && this.ideBridge) {
                const ok = await this.ideBridge.runCommand('antigravity.rejectAllChanges');
                if (ok) {
                    setTimeout(() => this.updateSnapshot(true), 250);
                    return res.json({ ok: true, method: 'vscode_command', command: 'antigravity.rejectAllChanges' });
                }
            }
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await clickElement(cdp, 'Reject All', 'button');
                if (r.success) setTimeout(() => this.updateSnapshot(true), 250);
                res.status(r.success ? 200 : 404).json({ ok: r.success, method: 'cdp_click', result: r });
            } finally {
                close();
            }
        });

        // ── Phase 2–5 Expanded Bridge Endpoints ────────────────────────────────

        router.get('/windows/status', async (_req, res) => {
            try {
                const instances = await discoverInstances();
                const results = await Promise.all(instances.map(async (inst) => {
                    const { cdp, close } = await this.resolveCdp(inst.id);
                    if (!cdp) return { id: inst.id, title: inst.title, port: inst.port, ok: false };
                    try {
                        const [snap, prompts, changes] = await Promise.all([
                            captureSnapshot(cdp).catch(() => null),
                            getPendingPrompts(cdp).catch(() => ({ prompts: [] })),
                            getChangedFiles(cdp).catch(() => ({ summary: null, count: 0 }))
                        ]);
                        return {
                            id: inst.id,
                            title: inst.title,
                            port: inst.port,
                            isActive: inst.id === this.state.activeTargetId,
                            ok: Boolean(snap && !snap.error),
                            isGenerating: Boolean(snap?.isGenerating),
                            model: snap?.controlsMeta?.model?.text || null,
                            pendingPromptsCount: prompts?.prompts?.length || 0,
                            pendingPrompts: prompts?.prompts || [],
                            changedFilesSummary: changes?.summary || null
                        };
                    } finally {
                        close();
                    }
                }));
                res.json({ ok: true, activeTargetId: this.state.activeTargetId, windows: results });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.get('/transcript', (req, res) => {
            const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            if (!fs.existsSync(brainRoot)) return res.status(404).json({ error: 'Brain directory not found' });
            try {
                const requestedBrain = typeof req.query.brainId === 'string' ? path.basename(req.query.brainId.trim()) : '';
                let brainDir = '';
                if (requestedBrain) {
                    const candidate = path.resolve(brainRoot, requestedBrain);
                    if (candidate.startsWith(path.resolve(brainRoot) + path.sep) && fs.existsSync(candidate)) {
                        brainDir = candidate;
                    }
                } else {
                    const dirs = fs.readdirSync(brainRoot, { withFileTypes: true })
                        .filter(e => e.isDirectory())
                        .map(e => {
                            const full = path.join(brainRoot, e.name);
                            const tx = path.join(full, '.system_generated', 'logs', 'transcript.jsonl');
                            const mtime = fs.existsSync(tx) ? fs.statSync(tx).mtimeMs : 0;
                            return { full, mtime };
                        })
                        .filter(d => d.mtime > 0)
                        .sort((a, b) => b.mtime - a.mtime);
                    brainDir = dirs[0]?.full || '';
                }
                if (!brainDir) return res.status(404).json({ error: 'No transcript found' });
                const txPath = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
                if (!fs.existsSync(txPath)) return res.status(404).json({ error: 'transcript.jsonl not found', brainId: path.basename(brainDir) });

                const lines = fs.readFileSync(txPath, 'utf8').split('\n').filter(l => l.trim().length > 0);
                const total = lines.length;
                const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
                const offsetParam = req.query.offset !== undefined ? Math.max(0, Number(req.query.offset)) : Math.max(0, total - limit);
                const slice = lines.slice(offsetParam, offsetParam + limit).map((l, i) => {
                    try { return { line: offsetParam + i + 1, ...JSON.parse(l) }; } catch { return { line: offsetParam + i + 1, raw: l }; }
                });
                res.json({ ok: true, brainId: path.basename(brainDir), totalLines: total, offset: offsetParam, count: slice.length, entries: slice });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.post('/interrupt', async (req, res) => {
            const target = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
            if (!target && this.ideBridge) {
                const ok = await this.ideBridge.runCommand('antigravity.dynamic.interruptAgent');
                if (ok) {
                    setTimeout(() => this.updateSnapshot(true), 200);
                    return res.json({ ok: true, method: 'vscode_command' });
                }
            }
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await clickElement(cdp, '', 'button', undefined, undefined, '[data-tooltip-id="input-send-button-cancel-tooltip"]');
                res.status(r.success ? 200 : 404).json({ ok: r.success, method: 'cdp_cancel', result: r });
            } finally {
                close();
            }
        });

        router.get('/prompts', async (req, res) => {
            const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                res.json(await getPendingPrompts(cdp));
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.post('/steps/expand', async (req, res) => {
            const { index, matchText, target } = req.body as { index?: number; matchText?: string; target?: string };
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await expandStep(cdp, index, matchText);
                res.status(r.ok ? 200 : 404).json(r);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.post('/rate', async (req, res) => {
            const { rating, turnIndex, target } = req.body as { rating?: 'up' | 'down'; turnIndex?: number; target?: string };
            if (rating !== 'up' && rating !== 'down') return res.status(400).json({ error: 'rating must be "up" or "down"' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await rateResponse(cdp, rating, turnIndex);
                res.status(r.ok ? 200 : 404).json(r);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.get('/changes', async (req, res) => {
            const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                res.json(await getChangedFiles(cdp));
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        const diffCommandRoute = (routePath: string, command: string) => {
            router.post(routePath, async (req, res) => {
                if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
                const filePath = typeof req.body?.filePath === 'string' ? req.body.filePath.trim() : '';
                if (filePath) await this.ideBridge.openFile(filePath);
                const ok = await this.ideBridge.runCommand(command);
                if (ok) setTimeout(() => this.updateSnapshot(true), 200);
                res.status(ok ? 200 : 500).json({ ok, command, ...(filePath ? { filePath } : {}) });
            });
        };
        diffCommandRoute('/changes/accept-file', 'antigravity.inlineDiff.acceptAll');
        diffCommandRoute('/changes/reject-file', 'antigravity.inlineDiff.rejectAll');
        diffCommandRoute('/changes/accept-hunk', 'antigravity.inlineDiff.acceptFocusedHunk');
        diffCommandRoute('/changes/reject-hunk', 'antigravity.inlineDiff.rejectFocusedHunk');
        diffCommandRoute('/changes/undo', 'antigravity.inlineDiff.undo');
        diffCommandRoute('/changes/redo', 'antigravity.inlineDiff.redo');

        router.get('/git/branch', async (req, res) => {
            const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await getBranch(cdp);
                res.status(r.ok ? 200 : 404).json(r);
            } finally {
                close();
            }
        });

        router.post('/git/branch', async (req, res) => {
            const { branch, target } = req.body as { branch?: string; target?: string };
            if (!branch) return res.status(400).json({ error: 'branch is required' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await switchBranch(cdp, branch);
                res.status(r.ok ? 200 : 404).json(r);
            } finally {
                close();
            }
        });

        router.post('/project', async (req, res) => {
            const { project, target } = req.body as { project?: string; target?: string };
            if (!project) return res.status(400).json({ error: 'project is required' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await switchProject(cdp, project);
                res.status(r.ok ? 200 : 404).json(r);
            } finally {
                close();
            }
        });

        router.post('/git/commit-message', async (_req, res) => {
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const ok = await this.ideBridge.runCommand('antigravity.generateCommitMessage');
            res.status(ok ? 200 : 500).json({ ok, command: 'antigravity.generateCommitMessage' });
        });

        router.post('/conversation/revert', async (req, res) => {
            const { turnIndex, confirm, target } = req.body as { turnIndex?: number; confirm?: boolean; target?: string };
            if (!confirm) return res.status(400).json({ error: 'confirm: true is required to revert a turn' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await revertToTurn(cdp, turnIndex);
                if (r.ok && !target) setTimeout(() => this.updateSnapshot(true), 300);
                res.status(r.ok ? 200 : 404).json(r);
            } finally {
                close();
            }
        });

        router.post('/conversations/archive', async (req, res) => {
            const { title, target } = req.body as { title?: string; target?: string };
            if (!title) return res.status(400).json({ error: 'title is required' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await conversationRowAction(cdp, title, 'archive');
                res.status(r.ok ? 200 : 404).json(r);
            } finally {
                close();
            }
        });

        router.post('/conversations/pin', async (req, res) => {
            const { title, target } = req.body as { title?: string; target?: string };
            if (!title) return res.status(400).json({ error: 'title is required' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await conversationRowAction(cdp, title, 'pin');
                res.status(r.ok ? 200 : 404).json(r);
            } finally {
                close();
            }
        });

        router.post('/conversations/delete', async (req, res) => {
            const { title, confirm, target } = req.body as { title?: string; confirm?: boolean; target?: string };
            if (!title) return res.status(400).json({ error: 'title is required' });
            if (!confirm) return res.status(400).json({ error: 'confirm: true is required to delete a conversation' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await conversationRowAction(cdp, title, 'delete');
                res.status(r.ok ? 200 : 404).json(r);
            } finally {
                close();
            }
        });

        router.post('/conversations/load-older', async (req, res) => {
            const target = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await loadOlderMessages(cdp);
                if (r.ok && !target) setTimeout(() => this.updateSnapshot(true), 300);
                res.status(r.ok ? 200 : 404).json(r);
            } finally {
                close();
            }
        });

        router.post('/conversations/navigate', async (req, res) => {
            const direction = req.body?.direction;
            if (direction !== 'previous' && direction !== 'next') {
                return res.status(400).json({ error: 'direction must be "previous" or "next"' });
            }
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const cmd = direction === 'previous'
                ? 'antigravity.dynamic.conversation.selectPrevious'
                : 'antigravity.dynamic.conversation.selectNext';
            const ok = await this.ideBridge.runCommand(cmd);
            if (ok) setTimeout(() => this.updateSnapshot(true), 300);
            res.status(ok ? 200 : 500).json({ ok, direction, command: cmd });
        });

        router.post('/conversations/reset', async (req, res) => {
            if (!req.body?.confirm) return res.status(400).json({ error: 'confirm: true is required to reset conversation state' });
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const ok = await this.ideBridge.runCommand('antigravity.resetConversationState');
            res.status(ok ? 200 : 500).json({ ok, command: 'antigravity.resetConversationState' });
        });

        router.post('/context/file', async (req, res) => {
            const filePath = typeof req.body?.filePath === 'string' ? req.body.filePath.trim() : '';
            if (!filePath) return res.status(400).json({ error: 'filePath is required' });
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const ok = await this.ideBridge.addFileToChat(filePath);
            res.status(ok ? 200 : 500).json({ ok, filePath });
        });

        router.post('/context/snippet', async (req, res) => {
            const { filePath, startLine, endLine, comment } = req.body as { filePath?: string; startLine?: number; endLine?: number; comment?: string };
            if (!filePath || typeof startLine !== 'number') return res.status(400).json({ error: 'filePath and startLine are required' });
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const ok = await this.ideBridge.addCodeSnippet(filePath, startLine, endLine || startLine, comment);
            res.status(ok ? 200 : 500).json({ ok, filePath, startLine, endLine: endLine || startLine });
        });

        router.post('/context/terminal', async (_req, res) => {
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const ok = await this.ideBridge.runCommand('antigravity.insertTerminalOutput');
            res.status(ok ? 200 : 500).json({ ok, command: 'antigravity.insertTerminalOutput' });
        });

        router.post('/editor/open', async (req, res) => {
            const { filePath, line, column } = req.body as { filePath?: string; line?: number; column?: number };
            if (!filePath) return res.status(400).json({ error: 'filePath is required' });
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const ok = await this.ideBridge.openFile(filePath, line, column);
            res.status(ok ? 200 : 500).json({ ok, filePath, line, column });
        });

        router.get('/screenshot', async (req, res) => {
            const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
            const fullPage = String(req.query.fullPage || '').toLowerCase() === 'true';
            const rawRegion = String(req.query.region || 'window').toLowerCase();
            const region: 'window' | 'chat' | 'editor' =
                rawRegion === 'chat' ? 'chat' : (rawRegion === 'editor' ? 'editor' : 'window');

            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                // Always prefer the parent `type: "page"` (workbench.html) target for screenshots
                // because Electron rejects Page.captureScreenshot on cross-origin OOPIF iframes,
                // and parent page lets us clip cleanly to `chat`, `editor`, or full `window`.
                const parentPage = await discoverParentPageTarget(cdp.id, this.state.activePort || undefined);
                if (parentPage) {
                    const pageConn = await connectCDP(parentPage.url, parentPage.id, parentPage.title);
                    try {
                        const shot = await captureScreenshot(pageConn, fullPage, region);
                        if (shot.ok) return res.json({ ...shot, target: parentPage.title });
                    } finally {
                        try { pageConn.ws.close(); } catch { }
                    }
                }
                // Direct fallback (works for non-OOPIF workbench targets)
                const fallbackShot = await captureScreenshot(cdp, fullPage, region);
                res.status(fallbackShot.ok ? 200 : 500).json(fallbackShot);
            } finally {
                close();
            }
        });

        router.get('/browser/targets', async (_req, res) => {
            try {
                const targets = await discoverBrowserPreviewTargets();
                res.json({ ok: true, count: targets.length, previews: targets });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.get('/browser/preview', async (req, res) => {
            const targetId = typeof req.query.targetId === 'string' ? req.query.targetId.trim() : '';
            const includeScreenshot = String(req.query.includeScreenshot || '').toLowerCase() === 'true';
            try {
                const targets = await discoverBrowserPreviewTargets();
                if (targets.length === 0) return res.json({ ok: true, previews: [], message: 'No embedded browser previews open' });
                const chosen = targetId ? targets.find(t => t.id === targetId || t.pageUrl.includes(targetId)) : targets[0];
                if (!chosen) return res.status(404).json({ error: `Browser preview target not found: ${targetId}` });
                const conn = await connectCDP(chosen.url, chosen.id, chosen.title);
                try {
                    const info = await inspectBrowserPreview(conn, includeScreenshot);
                    res.json({ ...info, targetId: chosen.id, port: chosen.port });
                } finally {
                    try { conn.ws.close(); } catch { }
                }
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.get('/ide/diagnostics', async (req, res) => {
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const severity = typeof req.query.severity === 'string' ? req.query.severity : 'all';
            const file = typeof req.query.file === 'string' ? req.query.file : '';
            res.json(await this.ideBridge.getDiagnostics(severity, file));
        });

        router.get('/ide/editors', async (_req, res) => {
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            res.json(await this.ideBridge.getOpenEditors());
        });

        router.get('/ide/terminals', async (_req, res) => {
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            res.json(await this.ideBridge.listTerminals());
        });

        router.post('/ide/terminals/send', async (req, res) => {
            const { text, name, execute } = req.body as { text?: string; name?: string; execute?: boolean };
            if (!text) return res.status(400).json({ error: 'text is required' });
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            res.json(await this.ideBridge.sendTerminalCommand(text, name, execute !== false));
        });

        router.get('/ide/terminals/output', async (req, res) => {
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const name = typeof req.query.name === 'string' ? req.query.name : undefined;
            const lines = req.query.lines !== undefined ? Number(req.query.lines) : 100;
            const rawAnsi = String(req.query.rawAnsi || '').toLowerCase() === 'true';
            const result = await this.ideBridge.readTerminalOutput(name, lines, rawAnsi);
            res.status(result.ok ? 200 : 404).json(result);
        });

        router.get('/ide/logs', (req, res) => {
            const linesCount = Math.min(500, Math.max(10, Number(req.query.lines) || 100));
            const logsRoot = path.join(os.homedir(), '.config', 'Antigravity IDE', 'logs');
            if (!fs.existsSync(logsRoot)) return res.status(404).json({ error: 'IDE logs directory not found' });
            try {
                const found: { file: string; mtime: number }[] = [];
                const walk = (dir: string, depth: number) => {
                    if (depth > 4) return;
                    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                        const full = path.join(dir, entry.name);
                        if (entry.isDirectory()) walk(full, depth + 1);
                        else if (entry.isFile() && /antigravity.*\.log$/i.test(entry.name)) {
                            found.push({ file: full, mtime: fs.statSync(full).mtimeMs });
                        }
                    }
                };
                walk(logsRoot, 0);
                found.sort((a, b) => b.mtime - a.mtime);
                const latest = found[0];
                if (!latest) return res.status(404).json({ error: 'No Antigravity log files found' });
                const content = fs.readFileSync(latest.file, 'utf8').split('\n').slice(-linesCount).join('\n');
                res.json({ ok: true, file: latest.file, lines: linesCount, content });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.post('/artifacts/search', (req, res) => {
            const query = String(req.body?.query || '').trim();
            if (!query) return res.status(400).json({ error: 'query is required' });
            const maxBrains = Math.min(30, Math.max(1, Number(req.body?.maxBrains) || 15));
            const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            if (!fs.existsSync(brainRoot)) return res.json({ ok: true, query, matches: [] });
            try {
                const qLower = query.toLowerCase();
                const brainDirs = fs.readdirSync(brainRoot, { withFileTypes: true })
                    .filter(e => e.isDirectory())
                    .map(e => ({ id: e.name, full: path.join(brainRoot, e.name), mtime: fs.statSync(path.join(brainRoot, e.name)).mtimeMs }))
                    .sort((a, b) => b.mtime - a.mtime)
                    .slice(0, maxBrains);

                const matches: any[] = [];
                for (const b of brainDirs) {
                    for (const f of fs.readdirSync(b.full, { withFileTypes: true })) {
                        if (!f.isFile() || !/\.(md|resolved|txt)$/i.test(f.name) || f.name.startsWith('.')) continue;
                        const fp = path.join(b.full, f.name);
                        const lines = fs.readFileSync(fp, 'utf8').split('\n');
                        for (let i = 0; i < lines.length; i++) {
                            if (lines[i].toLowerCase().includes(qLower)) {
                                matches.push({ brainId: b.id, file: f.name, line: i + 1, snippet: lines[i].trim().slice(0, 220) });
                                if (matches.length >= 50) break;
                            }
                        }
                        if (matches.length >= 50) break;
                    }
                    if (matches.length >= 50) break;
                }
                res.json({ ok: true, query, count: matches.length, matches });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.post('/artifacts/scratch', (req, res) => {
            const filename = path.basename(String(req.body?.filename || '').trim());
            const content = typeof req.body?.content === 'string' ? req.body.content : '';
            if (!filename || filename.startsWith('.')) return res.status(400).json({ error: 'Valid filename is required' });
            if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) return res.status(413).json({ error: 'Content exceeds 2MB limit' });
            const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            if (!fs.existsSync(brainRoot)) return res.status(404).json({ error: 'Brain directory not found' });
            try {
                const requestedBrain = typeof req.body?.brainId === 'string' ? path.basename(req.body.brainId.trim()) : '';
                let targetBrain = '';
                if (requestedBrain) {
                    const candidate = path.resolve(brainRoot, requestedBrain);
                    if (candidate.startsWith(path.resolve(brainRoot) + path.sep) && fs.existsSync(candidate)) targetBrain = candidate;
                } else {
                    const dirs = fs.readdirSync(brainRoot, { withFileTypes: true })
                        .filter(e => e.isDirectory())
                        .map(e => ({ full: path.join(brainRoot, e.name), mtime: fs.statSync(path.join(brainRoot, e.name)).mtimeMs }))
                        .sort((a, b) => b.mtime - a.mtime);
                    targetBrain = dirs[0]?.full || '';
                }
                if (!targetBrain) return res.status(404).json({ error: 'No brain directory available' });
                const scratchDir = path.join(targetBrain, 'scratch');
                fs.mkdirSync(scratchDir, { recursive: true });
                const outPath = path.resolve(scratchDir, filename);
                if (!outPath.startsWith(path.resolve(scratchDir) + path.sep)) return res.status(400).json({ error: 'Invalid path' });
                fs.writeFileSync(outPath, content, 'utf8');
                res.json({ ok: true, brainId: path.basename(targetBrain), path: outPath, bytes: Buffer.byteLength(content, 'utf8') });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.get('/artifacts/media', (req, res) => {
            const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            if (!fs.existsSync(brainRoot)) return res.json({ ok: true, brainId: null, media: [] });
            try {
                const requestedBrain = typeof req.query.brainId === 'string' ? path.basename(req.query.brainId.trim()) : '';
                const dirs = fs.readdirSync(brainRoot, { withFileTypes: true })
                    .filter(e => e.isDirectory())
                    .map(e => ({ id: e.name, full: path.join(brainRoot, e.name), mtime: fs.statSync(path.join(brainRoot, e.name)).mtimeMs }))
                    .sort((a, b) => b.mtime - a.mtime);
                const active = requestedBrain ? dirs.find(d => d.id === requestedBrain) : dirs[0];
                if (!active) return res.json({ ok: true, brainId: null, media: [] });
                const media = fs.readdirSync(active.full, { withFileTypes: true })
                    .filter(e => e.isFile() && /\.(png|jpe?g|webp|gif)$/i.test(e.name))
                    .map(e => {
                        const st = fs.statSync(path.join(active.full, e.name));
                        return { name: e.name, size: st.size, mtime: new Date(st.mtimeMs).toISOString() };
                    })
                    .sort((a, b) => b.mtime.localeCompare(a.mtime));
                res.json({ ok: true, brainId: active.id, media });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.get('/artifacts/media/:name', (req, res) => {
            const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            const safeName = path.basename(String(req.params.name || ''));
            if (!safeName || !/\.(png|jpe?g|webp|gif)$/i.test(safeName)) return res.status(400).json({ error: 'Invalid media filename' });
            const requestedBrain = typeof req.query.brainId === 'string' ? path.basename(req.query.brainId.trim()) : '';
            let filePath: string | null = null;
            if (requestedBrain) {
                const candidate = path.resolve(brainRoot, requestedBrain, safeName);
                if (candidate.startsWith(path.resolve(brainRoot) + path.sep) && fs.existsSync(candidate)) filePath = candidate;
            } else {
                filePath = this.findBrainFile(safeName);
            }
            if (!filePath) return res.status(404).json({ error: `Media not found: ${safeName}` });
            try {
                const ext = path.extname(safeName).toLowerCase();
                const mimeType = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : (ext === '.gif' ? 'image/gif' : 'image/jpeg'));
                const data = fs.readFileSync(filePath).toString('base64');
                res.json({ ok: true, name: safeName, mimeType, data });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.get('/models/levels', async (req, res) => {
            const model = typeof req.query.model === 'string' ? req.query.model.trim() : '';
            if (!model) return res.status(400).json({ error: 'model query parameter is required' });
            const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });
            try {
                const r = await getModelReasoningLevels(cdp, model);
                res.status(r.ok ? 200 : 404).json(r);
            } finally {
                close();
            }
        });

        router.get('/ide/settings', async (_req, res) => {
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            res.json({ ok: true, settings: await this.ideBridge.getSettings() });
        });

        router.post('/ide/settings', async (req, res) => {
            const { key, value } = req.body as { key?: string; value?: unknown };
            if (!key) return res.status(400).json({ error: 'key is required' });
            if (!this.ideBridge) return res.status(503).json({ error: 'IDE bridge unavailable' });
            const r = await this.ideBridge.updateSetting(key, value);
            res.status(r.ok ? 200 : 400).json(r);
        });

        router.get('/customizations', (_req, res) => {
            const listNames = (dir: string) => {
                try {
                    if (!fs.existsSync(dir)) return [];
                    return fs.readdirSync(dir).filter(n => !n.startsWith('.'));
                } catch { return []; }
            };
            const agRoot = path.join(os.homedir(), '.gemini', 'antigravity');
            const wsAgents = path.join(this.workspaceRoot, '.agents');
            res.json({
                ok: true,
                global: {
                    skills: listNames(path.join(agRoot, 'skills')),
                    rules: listNames(path.join(agRoot, 'rules')),
                    plugins: listNames(path.join(agRoot, 'plugins')),
                    builtinSkills: listNames(path.join(agRoot, 'builtin', 'skills'))
                },
                workspace: {
                    root: this.workspaceRoot,
                    skills: listNames(path.join(wsAgents, 'skills')),
                    rules: listNames(path.join(wsAgents, 'rules'))
                }
            });
        });

        // ── Phase 2, 4, 5 Round-3 Bridge Endpoints ─────────────────────────────

        router.get('/lsp/symbols', async (req, res) => {
            const query = typeof req.query.query === 'string' ? req.query.query : '';
            if (!this.ideBridge?.findSymbols) return res.status(503).json({ error: 'LSP bridge unavailable' });
            res.json(await this.ideBridge.findSymbols(query));
        });

        router.get('/lsp/outline', async (req, res) => {
            const filePath = typeof req.query.filePath === 'string' ? req.query.filePath.trim() : '';
            if (!filePath) return res.status(400).json({ error: 'filePath is required' });
            if (!this.ideBridge?.getDocumentOutline) return res.status(503).json({ error: 'LSP bridge unavailable' });
            res.json(await this.ideBridge.getDocumentOutline(filePath));
        });

        router.get('/lsp/definition', async (req, res) => {
            const filePath = typeof req.query.filePath === 'string' ? req.query.filePath.trim() : '';
            const line = Number(req.query.line);
            const col = Number(req.query.col) || 1;
            if (!filePath || !line) return res.status(400).json({ error: 'filePath and line are required' });
            if (!this.ideBridge?.goToDefinition) return res.status(503).json({ error: 'LSP bridge unavailable' });
            res.json(await this.ideBridge.goToDefinition(filePath, line, col));
        });

        router.get('/lsp/references', async (req, res) => {
            const filePath = typeof req.query.filePath === 'string' ? req.query.filePath.trim() : '';
            const line = Number(req.query.line);
            const col = Number(req.query.col) || 1;
            const includeDeclaration = String(req.query.includeDeclaration ?? 'true').toLowerCase() !== 'false';
            if (!filePath || !line) return res.status(400).json({ error: 'filePath and line are required' });
            if (!this.ideBridge?.findReferences) return res.status(503).json({ error: 'LSP bridge unavailable' });
            res.json(await this.ideBridge.findReferences(filePath, line, col, includeDeclaration));
        });

        router.get('/lsp/hover', async (req, res) => {
            const filePath = typeof req.query.filePath === 'string' ? req.query.filePath.trim() : '';
            const line = Number(req.query.line);
            const col = Number(req.query.col) || 1;
            if (!filePath || !line) return res.status(400).json({ error: 'filePath and line are required' });
            if (!this.ideBridge?.getHoverDocs) return res.status(503).json({ error: 'LSP bridge unavailable' });
            res.json(await this.ideBridge.getHoverDocs(filePath, line, col));
        });

        router.post('/lsp/rename', async (req, res) => {
            const { filePath, line, col, newName, apply } = req.body as { filePath?: string; line?: number; col?: number; newName?: string; apply?: boolean };
            if (!filePath || typeof line !== 'number' || !newName) return res.status(400).json({ error: 'filePath, line, and newName are required' });
            if (!this.ideBridge?.renameSymbol) return res.status(503).json({ error: 'LSP bridge unavailable' });
            res.json(await this.ideBridge.renameSymbol(filePath, line, col || 1, newName, Boolean(apply)));
        });

        router.get('/git/diff', async (req, res) => {
            const filePath = typeof req.query.filePath === 'string' ? req.query.filePath.trim() : undefined;
            const staged = String(req.query.staged || '').toLowerCase() === 'true';
            if (!this.ideBridge?.getFileDiff) return res.status(503).json({ error: 'Git bridge unavailable' });
            const r = await this.ideBridge.getFileDiff(filePath, staged);
            res.status(r.ok ? 200 : 404).json(r);
        });

        router.get('/ide/debug', async (_req, res) => {
            if (!this.ideBridge?.getDebugState) return res.status(503).json({ error: 'Debug bridge unavailable' });
            res.json(await this.ideBridge.getDebugState());
        });

        router.post('/ide/debug/evaluate', async (req, res) => {
            const { expression, frameId } = req.body as { expression?: string; frameId?: number };
            if (!expression) return res.status(400).json({ error: 'expression is required' });
            if (!this.ideBridge?.debugEvaluate) return res.status(503).json({ error: 'Debug bridge unavailable' });
            const r = await this.ideBridge.debugEvaluate(expression, frameId);
            res.status(r.ok ? 200 : 400).json(r);
        });

        router.get('/ide/tasks', async (_req, res) => {
            if (!this.ideBridge?.listVscodeTasks) return res.status(503).json({ error: 'Tasks bridge unavailable' });
            res.json(await this.ideBridge.listVscodeTasks());
        });

        router.post('/ide/tasks/run', async (req, res) => {
            const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
            if (!name) return res.status(400).json({ error: 'name is required' });
            if (!this.ideBridge?.runVscodeTask) return res.status(503).json({ error: 'Tasks bridge unavailable' });
            const r = await this.ideBridge.runVscodeTask(name);
            res.status(r.ok ? 200 : 404).json(r);
        });

        // Cross-agent handoff checkpoints (stored in storageDir/handoffs/)
        const handoffsDir = path.join(this.storageDir, 'handoffs');
        const safeHandoffId = (raw: string) => raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);

        router.get('/handoffs', (_req, res) => {
            try {
                if (!fs.existsSync(handoffsDir)) return res.json({ ok: true, handoffs: [] });
                const list = fs.readdirSync(handoffsDir)
                    .filter(f => f.endsWith('.json'))
                    .map(f => {
                        try {
                            const data = JSON.parse(fs.readFileSync(path.join(handoffsDir, f), 'utf8'));
                            return { id: data.id, createdAt: data.createdAt, fromAgent: data.fromAgent, toAgent: data.toAgent, summary: String(data.summary || '').slice(0, 160) };
                        } catch { return null; }
                    })
                    .filter(Boolean)
                    .sort((a: any, b: any) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
                res.json({ ok: true, count: list.length, handoffs: list });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.post('/handoffs', (req, res) => {
            try {
                fs.mkdirSync(handoffsDir, { recursive: true, mode: 0o700 });
                const rawId = typeof req.body?.id === 'string' && req.body.id.trim()
                    ? req.body.id.trim()
                    : `handoff-${Date.now().toString(36)}`;
                const id = safeHandoffId(rawId);
                const record = {
                    id,
                    createdAt: new Date().toISOString(),
                    fromAgent: req.body?.fromAgent || 'claude-code',
                    toAgent: req.body?.toAgent || 'antigravity',
                    workspace: req.body?.workspace || this.workspaceRoot,
                    summary: String(req.body?.summary || ''),
                    openFiles: Array.isArray(req.body?.openFiles) ? req.body.openFiles : [],
                    changedFiles: Array.isArray(req.body?.changedFiles) ? req.body.changedFiles : [],
                    nextSteps: Array.isArray(req.body?.nextSteps) ? req.body.nextSteps : [],
                    metadata: req.body?.metadata || {}
                };
                const fp = path.join(handoffsDir, `${id}.json`);
                this.writeSecretFile(fp, JSON.stringify(record, null, 2));
                res.json({ ok: true, id, path: fp });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.get('/handoffs/:id', (req, res) => {
            const id = safeHandoffId(String(req.params.id || ''));
            const fp = path.join(handoffsDir, `${id}.json`);
            if (!fs.existsSync(fp)) return res.status(404).json({ error: `Handoff not found: ${id}` });
            try {
                res.json({ ok: true, handoff: JSON.parse(fs.readFileSync(fp, 'utf8')) });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.delete('/handoffs/:id', (req, res) => {
            const id = safeHandoffId(String(req.params.id || ''));
            const fp = path.join(handoffsDir, `${id}.json`);
            if (!fs.existsSync(fp)) return res.status(404).json({ error: `Handoff not found: ${id}` });
            fs.unlinkSync(fp);
            res.json({ ok: true, deleted: id });
        });

        // Audit log inspection
        router.get('/audit', (req, res) => {
            const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
            const auditFile = path.join(this.storageDir, 'mcp-audit.jsonl');
            if (!fs.existsSync(auditFile)) return res.json({ ok: true, count: 0, entries: [] });
            try {
                const lines = fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).slice(-limit);
                const entries = lines.map(l => { try { return JSON.parse(l); } catch { return { raw: l }; } });
                res.json({ ok: true, count: entries.length, entries });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        // ── Round 4: OAuth 2.1 Metadata, PQC Handshake, Crypto Status, URL Elicitation, Git & Search ──

        router.get('/.well-known/oauth-protected-resource', (_req, res) => {
            const proto = this.useHttps ? 'https' : 'http';
            res.json({
                resource: `${proto}://127.0.0.1:${this.port}/mcp`,
                bearer_methods_supported: ['header'],
                scopes_supported: ['ag:read', 'ag:chat', 'ag:diffs', 'ag:terminal', 'ag:admin'],
                pqc_identity_fingerprint: this.pqcIdentity.fingerprint,
                pqc_algorithms: ['X25519MLKEM768', 'ML-KEM-768', 'ML-DSA-65', 'AES-256-GCM']
            });
        });

        router.get('/pqc/public-key', (_req, res) => {
            const identity = getPublicIdentity(this.pqcIdentity);
            const kemPub = {
                x25519PublicKeyDerB64: this.pqcKemKeys.x25519PublicKeyDerB64,
                mlKem768PublicKeyB64: this.pqcKemKeys.mlKem768PublicKeyB64
            };
            const sig = signHybrid(this.pqcIdentity, Buffer.from(JSON.stringify(kemPub), 'utf8'));
            res.json({ ok: true, identity, kem: kemPub, signature: sig });
        });

        router.post('/pqc/handshake', (req, res) => {
            const { clientX25519PubDerB64, mlKemCiphertextB64, saltB64 } = req.body as {
                clientX25519PubDerB64?: string; mlKemCiphertextB64?: string; saltB64?: string;
            };
            if (!clientX25519PubDerB64 || !mlKemCiphertextB64 || !saltB64) {
                return res.status(400).json({ error: 'clientX25519PubDerB64, mlKemCiphertextB64, and saltB64 are required' });
            }
            try {
                const { sessionKeyC2S, sessionKeyS2C } = serverDecapsulateHybrid(
                    this.pqcKemKeys, clientX25519PubDerB64, mlKemCiphertextB64, saltB64
                );
                const sid = `pqc-${crypto.randomBytes(12).toString('base64url')}`;
                this.pqcSessions.set(sid, { sessionKeyC2S, sessionKeyS2C, nextSeq: 0, createdAt: Date.now() });
                res.json({ ok: true, sid, alg: 'X25519-MLKEM768-AES256GCM', identityFingerprint: this.pqcIdentity.fingerprint });
            } catch (e) {
                res.status(400).json({ error: `PQC handshake failed: ${(e as Error).message}` });
            }
        });

        router.post('/pqc/token', (req, res) => {
            const sub = typeof req.body?.sub === 'string' ? req.body.sub : 'mcp-client';
            const scopes = Array.isArray(req.body?.scopes) && req.body.scopes.length > 0 ? req.body.scopes : ['ag:read', 'ag:chat'];
            const ttlSeconds = typeof req.body?.ttlSeconds === 'number' ? Math.min(86400, Math.max(60, req.body.ttlSeconds)) : 3600;
            const token = issueScopedToken(this.pqcIdentity, { sub, scopes, ttlSeconds });
            res.json({ ok: true, token, alg: 'Ed25519+ML-DSA-65', scopes, expiresIn: ttlSeconds, fingerprint: this.pqcIdentity.fingerprint });
        });

        router.get('/security/crypto-status', (req, res) => {
            const sock: any = req.socket;
            const tlsVersion = typeof sock?.getProtocol === 'function' ? sock.getProtocol() : (this.useHttps ? 'unknown' : 'plaintext');
            const cipher = typeof sock?.getCipher === 'function' ? sock.getCipher() : null;
            const ephemeralKeyInfo = typeof sock?.getEphemeralKeyInfo === 'function' ? sock.getEphemeralKeyInfo() : null;
            res.json({
                ok: true,
                transport: {
                    https: this.useHttps,
                    minVersion: this.tlsMinVersion,
                    negotiatedTlsVersion: tlsVersion,
                    cipher,
                    ephemeralKeyInfo,
                    pqTlsSupported: this.pqTlsProbe.supported,
                    preferredGroups: this.pqTlsProbe.preferredGroups,
                    opensslVersion: this.pqTlsProbe.opensslVersion
                },
                applicationLayerPqc: {
                    kemAlgorithm: 'X25519+ML-KEM-768 (NIST FIPS 203)',
                    signatureAlgorithm: 'Ed25519+ML-DSA-65 (NIST FIPS 204)',
                    symmetricCipher: 'AES-256-GCM',
                    identityFingerprint: this.pqcIdentity.fingerprint,
                    activePqcSessions: this.pqcSessions.size,
                    requirePqc: this.requirePqc
                }
            });
        });

        // URL-Mode Elicitation endpoints (R4-T1.3)
        router.post('/elicit', (req, res) => {
            const message = String(req.body?.message || 'Confirm sensitive action');
            const id = crypto.randomBytes(16).toString('base64url');
            this.elicitations.set(id, { message, status: 'pending', expiresAt: Date.now() + 5 * 60_000 });
            const proto = this.useHttps ? 'https' : 'http';
            res.json({ ok: true, id, url: `${proto}://127.0.0.1:${this.port}/elicit/${id}` });
        });

        router.get('/elicit/:id', (req, res) => {
            const rec = this.elicitations.get(req.params.id);
            if (!rec || rec.expiresAt < Date.now()) return res.status(404).json({ error: 'Elicitation expired or not found' });
            res.json({ ok: true, id: req.params.id, message: rec.message, status: rec.status });
        });

        router.post('/elicit/:id', (req, res) => {
            const rec = this.elicitations.get(req.params.id);
            if (!rec || rec.expiresAt < Date.now()) return res.status(404).json({ error: 'Elicitation expired or not found' });
            rec.status = req.body?.approved ? 'approved' : 'declined';
            res.json({ ok: true, id: req.params.id, status: rec.status });
        });

        // Workspace Git Write Ops & IDE Search (R4-T2.2, R4-T2.3)
        router.get('/git/status', async (_req, res) => {
            if (!this.ideBridge?.gitStatus) return res.status(503).json({ error: 'Git bridge unavailable' });
            res.json(await this.ideBridge.gitStatus());
        });

        router.get('/git/log', async (req, res) => {
            if (!this.ideBridge?.gitLog) return res.status(503).json({ error: 'Git bridge unavailable' });
            res.json(await this.ideBridge.gitLog(Number(req.query.maxEntries) || 20));
        });

        router.post('/git/stage', async (req, res) => {
            const files = Array.isArray(req.body?.files) ? req.body.files : [];
            if (files.length === 0) return res.status(400).json({ error: 'files array is required' });
            if (!this.ideBridge?.gitStageFiles) return res.status(503).json({ error: 'Git bridge unavailable' });
            res.json(await this.ideBridge.gitStageFiles(files));
        });

        router.post('/git/unstage', async (req, res) => {
            const files = Array.isArray(req.body?.files) ? req.body.files : [];
            if (files.length === 0) return res.status(400).json({ error: 'files array is required' });
            if (!this.ideBridge?.gitUnstageFiles) return res.status(503).json({ error: 'Git bridge unavailable' });
            res.json(await this.ideBridge.gitUnstageFiles(files));
        });

        router.post('/git/commit', async (req, res) => {
            const { message, confirm } = req.body as { message?: string; confirm?: boolean };
            if (!message) return res.status(400).json({ error: 'message is required' });
            if (!confirm) return res.status(400).json({ error: 'confirm: true is required to commit' });
            if (!this.ideBridge?.gitCommit) return res.status(503).json({ error: 'Git bridge unavailable' });
            res.json(await this.ideBridge.gitCommit(message));
        });

        router.get('/workspace/files', async (req, res) => {
            if (!this.ideBridge?.findFiles) return res.status(503).json({ error: 'Workspace bridge unavailable' });
            const glob = typeof req.query.glob === 'string' ? req.query.glob : '**/*';
            const exclude = typeof req.query.exclude === 'string' ? req.query.exclude : '**/node_modules/**';
            const maxResults = Number(req.query.maxResults) || 100;
            res.json(await this.ideBridge.findFiles(glob, exclude, maxResults));
        });

        router.post('/workspace/search', async (req, res) => {
            const { query, glob, isRegex, maxMatches } = req.body as { query?: string; glob?: string; isRegex?: boolean; maxMatches?: number };
            if (!query) return res.status(400).json({ error: 'query is required' });
            if (!this.ideBridge?.searchWorkspaceText) return res.status(503).json({ error: 'Workspace bridge unavailable' });
            res.json(await this.ideBridge.searchWorkspaceText(query, glob, Boolean(isRegex), maxMatches));
        });

        // Live Browser Preview Console & Network Traces (R4-T2.1)
        router.get('/browser/console', async (req, res) => {
            const targetId = typeof req.query.targetId === 'string' ? req.query.targetId.trim() : '';
            const errorsOnly = String(req.query.errorsOnly || '').toLowerCase() === 'true';
            const targets = await discoverBrowserPreviewTargets();
            if (targets.length === 0) return res.json({ ok: true, consoleEvents: [], message: 'No embedded browser previews open' });
            const chosen = targetId ? targets.find(t => t.id === targetId || t.pageUrl.includes(targetId)) : targets[0];
            if (!chosen) return res.status(404).json({ error: `Browser preview not found: ${targetId}` });
            const conn = await connectCDP(chosen.url, chosen.id, chosen.title);
            try {
                const cap = await captureBrowserConsoleAndNetwork(conn, 1000, errorsOnly);
                res.json({ ok: true, targetId: chosen.id, consoleEvents: cap.consoleEvents });
            } finally {
                try { conn.ws.close(); } catch { }
            }
        });

        router.get('/browser/network', async (req, res) => {
            const targetId = typeof req.query.targetId === 'string' ? req.query.targetId.trim() : '';
            const errorsOnly = String(req.query.errorsOnly ?? 'true').toLowerCase() !== 'false';
            const targets = await discoverBrowserPreviewTargets();
            if (targets.length === 0) return res.json({ ok: true, networkEvents: [], message: 'No embedded browser previews open' });
            const chosen = targetId ? targets.find(t => t.id === targetId || t.pageUrl.includes(targetId)) : targets[0];
            if (!chosen) return res.status(404).json({ error: `Browser preview not found: ${targetId}` });
            const conn = await connectCDP(chosen.url, chosen.id, chosen.title);
            try {
                const cap = await captureBrowserConsoleAndNetwork(conn, 1000, errorsOnly);
                res.json({ ok: true, targetId: chosen.id, networkEvents: cap.networkEvents });
            } finally {
                try { conn.ws.close(); } catch { }
            }
        });

        // ── Streamable HTTP MCP Transport (R2-T2.4 + R4-T1.2 stateless) ───────
        const isAllowedMcpOrigin = (origin?: string): boolean => {
            if (!origin) return true; // non-browser CLI/curl clients omit Origin
            try {
                const u = new URL(origin);
                const h = u.hostname.toLowerCase();
                return h === 'localhost' || h === '127.0.0.1' || h === '::1' || this.isPrivateIPv4(h);
            } catch {
                return false;
            }
        };

        router.get('/mcp', (req, res) => {
            if (!isAllowedMcpOrigin(req.headers.origin)) return res.status(403).json({ error: 'Origin not allowed' });
            const sessionId = String(req.headers['mcp-session-id'] || '');
            const session = this.mcpSessions.get(sessionId);
            if (!session) return res.status(400).json({ error: 'Missing or unknown Mcp-Session-Id' });
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache, no-transform',
                'Connection': 'keep-alive'
            });
            res.write(': connected\n\n');
            session.sseClients.add(res);
            req.on('close', () => { session.sseClients.delete(res); });
        });

        router.delete('/mcp', (req, res) => {
            if (!isAllowedMcpOrigin(req.headers.origin)) return res.status(403).json({ error: 'Origin not allowed' });
            const sessionId = String(req.headers['mcp-session-id'] || '');
            const session = this.mcpSessions.get(sessionId);
            if (session) {
                session.sseClients.forEach(c => { try { c.end(); } catch { } });
                this.mcpSessions.delete(sessionId);
            }
            res.status(204).end();
        });

        router.post('/mcp', async (req, res) => {
            if (!isAllowedMcpOrigin(req.headers.origin)) return res.status(403).json({ error: 'Origin not allowed' });
            const msg = req.body;
            if (!msg || typeof msg !== 'object' || !msg.method) {
                return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } });
            }
            let sessionId = String(req.headers['mcp-session-id'] || '');
            if (msg.method === 'server/discover') {
                return res.json({
                    jsonrpc: '2.0',
                    id: msg.id ?? null,
                    result: {
                        protocolVersions: ['2026-07-28', '2025-06-18', '2025-03-26', '2024-11-05'],
                        serverInfo: { name: 'antigravity-link', version: '1.1.0', transport: 'streamable-http' },
                        capabilities: { tools: {}, resources: { subscribe: true, listChanged: false }, prompts: { listChanged: false }, logging: {} },
                        pqcIdentityFingerprint: this.pqcIdentity.fingerprint,
                        pqTlsSupported: this.pqTlsProbe.supported
                    }
                });
            }
            if (msg.method === 'initialize') {
                sessionId = `ag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
                this.mcpSessions.set(sessionId, { createdAt: Date.now(), sseClients: new Set() });
                res.setHeader('Mcp-Session-Id', sessionId);
                return res.json({
                    jsonrpc: '2.0',
                    id: msg.id ?? null,
                    result: {
                        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
                        capabilities: { tools: {}, resources: { subscribe: true, listChanged: false }, prompts: { listChanged: false }, logging: {} },
                        serverInfo: { name: 'antigravity-link', version: '1.1.0', transport: 'streamable-http' }
                    }
                });
            }
            if (sessionId) res.setHeader('Mcp-Session-Id', sessionId);
            if (msg.method === 'ping') return res.json({ jsonrpc: '2.0', id: msg.id ?? null, result: {} });
            if (msg.method.startsWith('notifications/')) return res.status(202).end();
            if (msg.method === 'resources/list') {
                return res.json({
                    jsonrpc: '2.0', id: msg.id ?? null,
                    result: {
                        resources: [
                            { uri: 'antigravity://instances', name: 'Antigravity IDE Windows', mimeType: 'application/json' },
                            { uri: 'antigravity://conversation/active', name: 'Active Conversation', mimeType: 'application/json' },
                            { uri: 'antigravity://usage', name: 'Usage & Quota', mimeType: 'application/json' },
                            { uri: 'antigravity://artifacts', name: 'Brain Artifacts', mimeType: 'application/json' }
                        ]
                    }
                });
            }
            if (msg.method === 'tools/list') {
                return res.json({
                    jsonrpc: '2.0', id: msg.id ?? null,
                    result: {
                        tools: [
                            { name: 'ping_bridge', description: 'Check bridge health and active target.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
                            { name: 'get_instances', description: 'List open Antigravity IDE windows.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
                            { name: 'send_message', description: 'Send a message to Antigravity chat.', inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string' }, target: { type: 'string' } } }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
                            { name: 'get_usage', description: 'Check live model usage and quota.', inputSchema: { type: 'object', properties: { target: { type: 'string' } } }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
                            { name: 'take_screenshot', description: 'Capture PNG screenshot of Antigravity IDE.', inputSchema: { type: 'object', properties: { target: { type: 'string' }, region: { type: 'string', enum: ['window', 'chat', 'editor'] } } }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
                        ]
                    }
                });
            }
            if (msg.method === 'tools/call') {
                const name = String(msg.params?.name || '');
                const args = msg.params?.arguments || {};
                try {
                    if (name === 'ping_bridge') {
                        return res.json({ jsonrpc: '2.0', id: msg.id ?? null, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, activeTargetId: this.state.activeTargetId, isGenerating: Boolean(this.state.lastSnapshot?.isGenerating) }) }] } });
                    }
                    if (name === 'get_instances') {
                        const instances = await discoverInstances();
                        return res.json({ jsonrpc: '2.0', id: msg.id ?? null, result: { content: [{ type: 'text', text: JSON.stringify({ activeTargetId: this.state.activeTargetId, instances }) }] } });
                    }
                    if (name === 'send_message') {
                        const { cdp, close } = await this.resolveCdp(args.target);
                        if (!cdp) throw new Error('CDP not connected');
                        try {
                            const r = await injectMessage(cdp, String(args.message || ''));
                            return res.json({ jsonrpc: '2.0', id: msg.id ?? null, result: { content: [{ type: 'text', text: JSON.stringify(r) }] } });
                        } finally { close(); }
                    }
                    if (name === 'get_usage') {
                        const { cdp, close } = await this.resolveCdp(args.target);
                        if (!cdp) throw new Error('CDP not connected');
                        try {
                            const r = await getUsage(cdp);
                            return res.json({ jsonrpc: '2.0', id: msg.id ?? null, result: { content: [{ type: 'text', text: JSON.stringify(r) }] } });
                        } finally { close(); }
                    }
                    if (name === 'take_screenshot') {
                        const { cdp, close } = await this.resolveCdp(args.target);
                        if (!cdp) throw new Error('CDP not connected');
                        try {
                            const parent = await discoverParentPageTarget(cdp.id, this.state.activePort || undefined);
                            const conn = parent ? await connectCDP(parent.url, parent.id, parent.title) : cdp;
                            try {
                                const shot = await captureScreenshot(conn, false, args.region || 'window');
                                if (!shot.ok || !shot.data) throw new Error(shot.error || 'Screenshot failed');
                                return res.json({ jsonrpc: '2.0', id: msg.id ?? null, result: { content: [{ type: 'image', data: shot.data, mimeType: 'image/png' }] } });
                            } finally { if (parent && conn !== cdp) { try { conn.ws.close(); } catch { } } }
                        } finally { close(); }
                    }
                    return res.json({ jsonrpc: '2.0', id: msg.id ?? null, result: { content: [{ type: 'text', text: `Unknown tool on HTTP transport: ${name}` }], isError: true } });
                } catch (err) {
                    return res.json({ jsonrpc: '2.0', id: msg.id ?? null, result: { content: [{ type: 'text', text: (err as Error).message }], isError: true } });
                }
            }
            return res.json({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: `Method not found: ${msg.method}` } });
        });

        router.get('/task', (_req, res) => {
            const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            const candidates = ['task.md.resolved', 'task.md'];
            for (const name of candidates) {
                const filePath = this.findBrainFile(name);
                if (filePath) {
                    try {
                        const content = fs.readFileSync(filePath, 'utf8');
                        return res.json({ content, path: filePath });
                    } catch (e) {
                        return res.status(500).json({ error: (e as Error).message });
                    }
                }
            }
            res.status(404).json({ error: 'Task file not found', searched: brainDir });
        });

        router.get('/walkthrough', (_req, res) => {
            const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            const candidates = ['walkthrough.md.resolved', 'walkthrough.md'];
            for (const name of candidates) {
                const filePath = this.findBrainFile(name);
                if (filePath) {
                    try {
                        const content = fs.readFileSync(filePath, 'utf8');
                        return res.json({ content, path: filePath });
                    } catch (e) {
                        return res.status(500).json({ error: (e as Error).message });
                    }
                }
            }
            res.status(404).json({ error: 'Walkthrough file not found', searched: brainDir });
        });

        router.get('/plan', (_req, res) => {
            const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
            const candidates = [
                'implementation_plan.md.resolved', 'plan.md.resolved',
                'implementation_plan.md', 'plan.md'
            ];
            for (const name of candidates) {
                const filePath = this.findBrainFile(name);
                if (filePath) {
                    try {
                        const content = fs.readFileSync(filePath, 'utf8');
                        return res.json({ content, path: filePath });
                    } catch (e) {
                        return res.status(500).json({ error: (e as Error).message });
                    }
                }
            }
            res.status(404).json({ error: 'Plan file not found', searched: brainDir });
        });

        router.get('/models', async (req, res) => {
            const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: target ? `Target not found: ${target}` : 'CDP not connected' });
            try {
                const result = await listModels(cdp);
                res.json(result);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.post('/model', async (req, res) => {
            const { model, reasoningLevel, target } = req.body as { model?: string; reasoningLevel?: string; target?: string };
            if (!model) return res.status(400).json({ error: 'model is required' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: target ? `Target not found: ${target}` : 'CDP not connected' });
            try {
                const result = await setModel(cdp, model, reasoningLevel);
                if (result.ok && !target) setTimeout(() => this.updateSnapshot(true), 200);
                res.status(result.ok ? 200 : 404).json(result);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.get('/usage', async (req, res) => {
            const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: target ? `Target not found: ${target}` : 'CDP not connected' });
            try {
                const result = await getUsage(cdp);
                res.status(result.ok ? 200 : 500).json(result);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.get('/conversations', async (req, res) => {
            const target = typeof req.query.target === 'string' ? req.query.target.trim() : '';
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: target ? `Target not found: ${target}` : 'CDP not connected' });
            try {
                const result = await listConversations(cdp);
                res.json(result);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.post('/conversations/new', async (req, res) => {
            const target = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: target ? `Target not found: ${target}` : 'CDP not connected' });
            try {
                const result = await newConversation(cdp);
                if (result.ok && !target) setTimeout(() => this.updateSnapshot(true), 300);
                res.status(result.ok ? 200 : 404).json(result);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.post('/conversations/switch', async (req, res) => {
            const { title, target } = req.body as { title?: string; target?: string };
            if (!title) return res.status(400).json({ error: 'title is required' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: target ? `Target not found: ${target}` : 'CDP not connected' });
            try {
                const result = await switchConversation(cdp, title);
                if (result.ok && !target) setTimeout(() => this.updateSnapshot(true), 300);
                res.status(result.ok ? 200 : 404).json(result);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.post('/conversations/search', async (req, res) => {
            const { query, target } = req.body as { query?: string; target?: string };
            if (!query) return res.status(400).json({ error: 'query is required' });
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: target ? `Target not found: ${target}` : 'CDP not connected' });
            try {
                const result = await searchConversations(cdp, query);
                res.json(result);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.get('/instances', async (_req, res) => {
            try {
                const instances = await discoverInstances();
                res.json({
                    activeTargetId: this.state.activeTargetId,
                    activePort: this.state.activePort,
                    instances: instances.map(i => ({ id: i.id, port: i.port, url: i.url, title: i.title }))
                });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.post('/instance', async (req, res) => {
            const { targetId } = req.body as { targetId: string };
            if (!targetId) return res.status(400).json({ error: 'targetId required' });
            try {
                if (this.state.activeTargetId !== targetId || !this.state.lastSnapshot) {
                    await this.initCDP(targetId);
                } else if (this.state.lastSnapshot) {
                    this.broadcastSnapshot(this.state.lastSnapshot);
                }
                res.json({ success: true, activeTargetId: this.state.activeTargetId, activePort: this.state.activePort });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.post('/send', async (req, res) => {
            const { message, target } = req.body as { message?: string; target?: string };
            if (!message) return res.status(400).json({ error: 'Message required' });

            const now = Date.now();
            const normalized = `${target || ''}|${message.trim()}`;
            if (this.sendInFlight || (normalized === this.lastSentMessage && now - this.lastSentAt < 2500)) {
                return res.json({ success: true, method: 'deduped', target: target || 'antigravity' });
            }
            this.sendInFlight = true;
            this.lastSentMessage = normalized;
            this.lastSentAt = now;

            const { cdp, close } = await this.resolveCdp(target);
            try {
                // Prefer CDP Lexical/DOM injection when connected (reliably inserts and submits in Antigravity 2.0)
                if (cdp) {
                    try {
                        const result = await injectMessage(cdp, message);
                        if (result.ok) return res.json({ success: true, method: result.method, target: cdp.title });
                    } catch { /* fall through to VS Code command fallback */ }
                }

                // Fallback to VS Code command injection when CDP is unavailable or failed (active window only)
                if (!target && this.primarySendFn) {
                    try {
                        const ok = await this.primarySendFn(message);
                        if (ok) return res.json({ success: true, method: 'vscode_command', target: 'antigravity' });
                    } catch { /* fall through to error */ }
                }

                if (!cdp) return res.status(503).json({ error: target ? `Target not found: ${target}` : 'CDP not connected' });
                res.status(500).json({ success: false, reason: 'editor_not_found' });
            } finally {
                close();
                this.sendInFlight = false;
            }
        });

        router.post('/click', async (req, res) => {
            const { text, tag, x, y, selector, target } = req.body as { text?: string, tag?: string, x?: number, y?: number, selector?: string, target?: string };
            const { cdp, close } = await this.resolveCdp(target);
            if (!cdp) return res.status(503).json({ error: target ? `Target not found: ${target}` : 'CDP not connected' });
            const activeCdp = cdp;

            try {
                const result = await clickElement(activeCdp, text, tag, x, y, selector);
                if (result.success) {
                    // Fast initial refresh (120ms) + follow-up refresh (600ms) so both instant UI
                    // toggles and slower backend Yes/No transitions reflect without waiting 3s.
                    if (!target) {
                        setTimeout(() => this.updateSnapshot(true), 120);
                        setTimeout(() => this.updateSnapshot(true), 600);
                    }
                    return res.json({ success: true, target: activeCdp.title });
                }
                res.status(404).json({ error: 'Could not find element to click in active target' });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            } finally {
                close();
            }
        });

        router.post('/stop', async (_req, res) => {
            const stopLog: Record<string, unknown> = { ts: new Date().toISOString() };

            // Step 1: LS RPC CancelCascadeInvocation
            // getActiveCascadeIdFromLs() queries the LS directly — no VS Code command needed.
            let cascadeId = '';
            let lsConn: import('../services/ls-discovery').LsConnection | null = null;
            try {
                lsConn = await getLsConnection();
                stopLog.lsConn = lsConn ? { port: lsConn.port, useTls: lsConn.useTls } : null;
                if (this.getActiveCascadeIdFn) {
                    cascadeId = await this.getActiveCascadeIdFn();
                }
            } catch (err) {
                stopLog.cascadeIdError = (err as Error).message;
            }
            stopLog.cascadeId = cascadeId;

            let rpcOk = false;
            let rpcResult: { ok: boolean; status?: number; body?: string } | null = null;
            if (cascadeId && lsConn) {
                try {
                    rpcResult = await cancelCascadeInvocation(cascadeId, lsConn);
                    if (!rpcResult.ok && rpcResult.status === 401) {
                        invalidateLsCache();
                        const conn2 = await getLsConnection();
                        if (conn2) {
                            rpcResult = await cancelCascadeInvocation(cascadeId, conn2);
                            rpcOk = rpcResult.ok;
                        }
                    } else {
                        rpcOk = rpcResult.ok;
                    }
                } catch (err) {
                    stopLog.rpcError = (err as Error).message;
                    invalidateLsCache();
                }
            }
            stopLog.rpcResult = rpcResult;
            stopLog.rpcOk = rpcOk;

            // Step 1.5: Use the stop-button selector cached by the last snapshot poll.
            // collectControls() already located this selector with full aria+text heuristics.
            // This is the most reliable path — skip the heavier search if we have it.
            const cdpForStop = this.state.activeTargetId
                ? this.state.cdpConnections.find(c => c.id === this.state.activeTargetId)
                : this.state.cdpConnections[0];

            if (cdpForStop) {
                const cachedSel = this.state.lastSnapshot?.controlsMeta?.stop?.selector;
                if (cachedSel) {
                    try {
                        const selJson = JSON.stringify(cachedSel);
                        const expr = `(() => {
                            try {
                                const el = document.querySelector(${selJson});
                                if (el) { el.click(); return { found: true, method: 'cached-selector' }; }
                                return { found: false, reason: 'selector-not-found' };
                            } catch(e) { return { found: false, error: String(e) }; }
                        })()`;
                        const result = await cdpForStop.call("Runtime.evaluate", { expression: expr, returnByValue: true });
                        if (result?.result?.value?.found) {
                            console.log('[STOP] clicked via cached selector:', cachedSel);
                            rpcOk = true;
                        } else {
                            console.log('[STOP] cached selector missed, falling through to heuristic search');
                        }
                    } catch (err) {
                        console.log('[STOP] cached selector error:', (err as Error).message);
                    }
                }
            }

            // Step 2: DOM click — always run this regardless of RPC result.
            // The LS RPC returns 200/{} (empty body) when the cascade ID is wrong — a silent no-op.
            // The DOM click with the tooltip-id selector is reliable and confirmed from ag_bridge.
            if (cdpForStop) {
                // Ground-truth selector from ag_bridge poke.mjs (2026-03-28).
                // data-tooltip-id="input-send-button-cancel-tooltip" is the real cancel button.
                const CANCEL_CLICK = `(() => {
                        try {
                            const btn = document.querySelector('[data-tooltip-id="input-send-button-cancel-tooltip"]');
                            if (!btn || btn.offsetParent === null) {
                                return { found: false, frameUrl: window.location.href };
                            }
                            btn.click();
                            return {
                                found: true,
                                aria: btn.getAttribute('aria-label') || '',
                                tooltipId: btn.getAttribute('data-tooltip-id') || '',
                                cls: btn.className.toString().slice(0, 80),
                                frameUrl: window.location.href
                            };
                        } catch(e) {
                            return { found: false, error: String(e) };
                        }
                    })()`;

                const domResults: object[] = [];
                const allContextIds: Array<number | null> = [null, ...cdpForStop.contexts.map(c => c.id)];
                for (const ctxId of allContextIds) {
                    try {
                        const params: Record<string, unknown> = { expression: CANCEL_CLICK, returnByValue: true };
                        if (ctxId !== null) params.contextId = ctxId;
                        const result = await cdpForStop.call("Runtime.evaluate", params);
                        const val = result?.result?.value;
                        if (val) domResults.push({ ctxId, ...val });
                        if (val?.found) {
                            console.log('[STOP] cancel click in context', ctxId ?? 'main', JSON.stringify({ tooltipId: val.tooltipId, aria: val.aria }));
                            rpcOk = true;
                            break;
                        }
                    } catch (err) {
                        domResults.push({ ctxId, error: (err as Error).message });
                    }
                }
                stopLog.domResults = domResults;
            }

            // Always write the full stop log so every attempt is self-documenting
            try {
                fs.writeFileSync(
                    path.join(this.workspaceRoot, 'ag-stop-probe.json'),
                    JSON.stringify(stopLog, null, 2),
                );
            } catch { /* best-effort */ }

            if (rpcOk) {
                setTimeout(() => this.updateSnapshot(), 200);
                return res.json({ ok: true });
            }
            res.json({ ok: false, reason: 'no_stop_button_found', cascadeId });
        });

        router.post('/upload', async (req, res) => {
            // Allow long transfers (e.g. large PDFs/textbooks over LAN Wi-Fi) without hitting Node's default request timeout
            req.setTimeout(0);

            const cdp = this.state.activeTargetId
                ? this.state.cdpConnections.find(c => c.id === this.state.activeTargetId)
                : this.state.cdpConnections[0];
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });

            const checkDiskSpace = (requiredBytes: number): { ok: boolean; availableBytes?: number; error?: string } => {
                try {
                    if (!fs.existsSync(this.uploadsDir)) fs.mkdirSync(this.uploadsDir, { recursive: true });
                    const statfsSync = (fs as any).statfsSync;
                    if (typeof statfsSync !== 'function') return { ok: true };
                    const stat = statfsSync(this.uploadsDir);
                    const availableBytes = Number(stat.bavail) * Number(stat.bsize);
                    if (Number.isFinite(availableBytes) && requiredBytes + DISK_SPACE_RESERVE_BYTES > availableBytes) {
                        const needMb = (requiredBytes / (1024 * 1024)).toFixed(1);
                        const availMb = (availableBytes / (1024 * 1024)).toFixed(1);
                        return {
                            ok: false,
                            availableBytes,
                            error: `Not enough free space on target drive (file is ${needMb} MB, ${availMb} MB available).`
                        };
                    }
                    return { ok: true, availableBytes };
                } catch {
                    return { ok: true };
                }
            };

            const contentType = String(req.headers['content-type'] || '').toLowerCase();
            const isBinaryStream = contentType.startsWith('application/octet-stream') || Boolean(req.headers['x-file-name']);

            if (isBinaryStream) {
                let rawName = '';
                try {
                    rawName = decodeURIComponent(String(req.headers['x-file-name'] || '')).trim();
                } catch {
                    rawName = String(req.headers['x-file-name'] || '').trim();
                }
                if (!rawName) return res.status(400).json({ error: 'X-File-Name header is required for binary upload' });

                const targetSelector = req.headers['x-target-selector'] ? String(req.headers['x-target-selector']) : undefined;
                const declaredBytes = Number(req.headers['content-length'] || 0);
                if (Number.isFinite(declaredBytes) && declaredBytes > 0) {
                    const space = checkDiskSpace(declaredBytes);
                    if (!space.ok) {
                        req.resume();
                        return res.status(507).json({ error: space.error, availableBytes: space.availableBytes, requiredBytes: declaredBytes });
                    }
                }

                if (!fs.existsSync(this.uploadsDir)) fs.mkdirSync(this.uploadsDir, { recursive: true });
                const safeName = `${Date.now()}-${path.basename(rawName)}`;
                const targetPath = path.join(this.uploadsDir, safeName);

                try {
                    const bytesWritten = await new Promise<number>((resolve, reject) => {
                        const ws = fs.createWriteStream(targetPath);
                        let written = 0;
                        let settled = false;
                        const fail = (err: any) => {
                            if (settled) return;
                            settled = true;
                            try { ws.destroy(); } catch { /* ignore */ }
                            try { if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath); } catch { /* ignore */ }
                            reject(err);
                        };
                        req.on('data', (chunk: Buffer) => { written += chunk.length; });
                        req.on('error', fail);
                        req.on('aborted', () => fail(new Error('Upload aborted by client')));
                        ws.on('error', fail);
                        ws.on('finish', () => {
                            if (settled) return;
                            settled = true;
                            resolve(written);
                        });
                        req.pipe(ws);
                    });

                    const injectionResult = await injectFile(cdp, targetPath, targetSelector);
                    if (injectionResult.ok) {
                        return res.json({ success: true, path: targetPath, bytesWritten, injected: true });
                    }
                    return res.json({ success: true, path: targetPath, bytesWritten, injected: false, reason: injectionResult.reason || 'injection_failed' });
                } catch (e: any) {
                    const isNoSpace = e?.code === 'ENOSPC';
                    return res.status(isNoSpace ? 507 : 500).json({
                        error: isNoSpace ? 'Not enough free space on target drive to complete upload.' : String(e?.message || e)
                    });
                }
            }

            // Legacy JSON base64 upload path (used by MCP upload_file & external API clients)
            const { name, content, targetSelector } = (req.body || {}) as { name?: string, content?: string, targetSelector?: string };
            if (!name || !content) return res.status(400).json({ error: 'Name and content required' });

            try {
                const base64Data = content.replace(/^data:.*,/, '');
                const buffer = Buffer.from(base64Data, 'base64');
                const space = checkDiskSpace(buffer.length);
                if (!space.ok) {
                    return res.status(507).json({ error: space.error, availableBytes: space.availableBytes, requiredBytes: buffer.length });
                }
                if (!fs.existsSync(this.uploadsDir)) fs.mkdirSync(this.uploadsDir, { recursive: true });
                const safeName = `${Date.now()}-${path.basename(name)}`;
                const targetPath = path.join(this.uploadsDir, safeName);
                fs.writeFileSync(targetPath, buffer);

                const injectionResult = await injectFile(cdp, targetPath, targetSelector);
                if (injectionResult.ok) {
                    res.json({ success: true, path: targetPath, bytesWritten: buffer.length, injected: true });
                } else {
                    res.json({ success: true, path: targetPath, bytesWritten: buffer.length, injected: false, reason: injectionResult.reason || 'injection_failed' });
                }
            } catch (e: any) {
                const isNoSpace = e?.code === 'ENOSPC';
                res.status(isNoSpace ? 507 : 500).json({
                    error: isNoSpace ? 'Not enough free space on target drive to complete upload.' : String(e?.message || e)
                });
            }
        });

        this.app.use('/', router);

        // Debug: list targets and active binding
        router.get('/debug/targets', async (_req, res) => {
            try {
                const instances = await discoverInstances();
                res.json({
                    activeTargetId: this.state.activeTargetId,
                    activePort: this.state.activePort,
                    connected: this.state.cdpConnections.map(c => ({ title: c.title, url: c.url, contexts: c.contexts.length })),
                    instances: instances.map(i => ({ id: i.id, port: i.port, title: i.title, url: i.url }))
                });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        router.get('/debug/snapshot-meta', (_req, res) => {
            const snapshot = this.state.lastSnapshot;
            if (!snapshot) {
                return res.status(503).json({
                    error: 'No snapshot available yet',
                    activeTargetId: this.state.activeTargetId,
                    activePort: this.state.activePort
                });
            }

            const controlsMeta: any = (snapshot as any).controlsMeta || null;
            const surfaceSignals: any = (snapshot as any).surfaceSignals || null;
            const html = String(snapshot.html || '');
            res.json({
                activeTargetId: this.state.activeTargetId,
                activePort: this.state.activePort,
                usable: this.isSnapshotUsable(snapshot),
                htmlLength: html.length,
                hasCascadeInHtml: /id\s*=\s*["'](?:cascade|conversation|chat)["']/i.test(html),
                isGenerating: (snapshot as any).isGenerating ?? null,
                controlsMeta,
                surfaceSignals
            });
        });

        // Debug: probe file inputs
        router.get('/debug/upload-probe', async (_req, res) => {
            const script = `(() => {
                const results = { inputs: [], buttons: [], contextHtml: '' };
                function isVisible(el) {
                    const rect = el.getBoundingClientRect();
                    return rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
                }
                function getDocs() {
                    const docs = [document];
                    const iframes = Array.from(document.querySelectorAll('iframe'));
                    for (const frame of iframes) {
                        try { if (frame.contentDocument) docs.push(frame.contentDocument); } catch (e) {}
                    }
                    return docs;
                }
                function collect(doc) {
                    doc.querySelectorAll('input[type="file"]').forEach(i => {
                        results.inputs.push({ id: i.id, className: i.className, visible: isVisible(i) });
                    });
                    doc.querySelectorAll('button, [role="button"]').forEach(b => {
                        const txt = (b.textContent || '').trim();
                        const aria = b.getAttribute('aria-label') || '';
                        if (txt.length > 0 || aria.length > 0) {
                            results.buttons.push({ text: txt, aria, visible: isVisible(b) });
                        }
                    });
                    // Capture open overlays in this doc
                    const overlays = Array.from(doc.querySelectorAll('.fixed, .absolute, [role="menu"], [role="dialog"], [role="listbox"]'))
                        .filter(el => isVisible(el))
                        .sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
                    if (overlays.length > 0 && !results.contextHtml) {
                        const top = overlays[0];
                        results.contextHtml = top.outerHTML.slice(0, 50000); // cap to avoid huge payload
                    }
                }
                getDocs().forEach(collect);
                return results;
            })()`;

            try {
                if (this.state.cdpConnections.length === 0) return res.status(503).json({ error: 'CDP not connected' });

                const allResults: any[] = [];
                for (const cdp of this.state.cdpConnections) {
                    const targetResults: any[] = [];
                    for (const ctx of cdp.contexts) {
                        try {
                            const probeResult = await cdp.call("Runtime.evaluate", {
                                expression: script,
                                returnByValue: true,
                                contextId: ctx.id
                            });
                            if (probeResult.result?.value) {
                                targetResults.push({ contextId: ctx.id, name: ctx.name, origin: ctx.origin, data: probeResult.result.value });
                            }
                        } catch (e) {
                            targetResults.push({ contextId: ctx.id, error: (e as Error).message });
                        }
                    }
                    allResults.push({ target: cdp.title, url: cdp.url, contexts: targetResults });
                }
                res.json({ success: true, targets: allResults });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        // Debug: generation state probe — hit this while a query is running
        router.get('/debug/generating', async (_req, res) => {
            if (this.state.cdpConnections.length === 0) return res.status(503).json({ error: 'CDP not connected' });
            const cdp = this.state.activeTargetId
                ? this.state.cdpConnections.find(c => c.id === this.state.activeTargetId)
                : this.state.cdpConnections[0];
            if (!cdp) return res.status(503).json({ error: 'no active CDP' });

            const probeScript = `(() => {
                const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
                const inputBox = document.querySelector('#antigravity\\\\.agentSidePanelInputBox');
                const composer = document.querySelector('[data-lexical-editor="true"]');
                const allBodyBtns = Array.from(document.body.querySelectorAll('button,[role="button"]'));
                const inputBoxBtns = inputBox ? Array.from(inputBox.querySelectorAll('button,[role="button"]')) : [];
                const spinners = Array.from(document.body.querySelectorAll(
                    '[class*="spinner"],[class*="loading"],[class*="generating"],[role="progressbar"],[aria-busy="true"]'
                ));
                const ariaBusy = Array.from(document.body.querySelectorAll('[aria-busy="true"]'));
                return {
                    inputBoxExists: !!inputBox,
                    composerExists: !!composer,
                    composerContenteditable: composer ? composer.getAttribute('contenteditable') : null,
                    composerAriaDisabled: composer ? composer.getAttribute('aria-disabled') : null,
                    inputBoxButtonCount: inputBoxBtns.length,
                    inputBoxButtons: inputBoxBtns.map(b => ({
                        tag: b.tagName, aria: norm(b.getAttribute('aria-label')),
                        text: norm(b.textContent || '').slice(0, 40),
                        disabled: b.hasAttribute('disabled'),
                        classes: b.className.toString().slice(0, 80),
                        innerHTML: b.innerHTML.replace(/\\s+/g, ' ').slice(0, 300)
                    })),
                    bodyButtonsWithStop: allBodyBtns
                        .filter(b => {
                            const aria = norm(b.getAttribute('aria-label'));
                            const txt = norm(b.textContent || '');
                            return /stop|cancel/i.test(aria) || /^(stop|cancel)/i.test(txt);
                        })
                        .map(b => ({ aria: norm(b.getAttribute('aria-label')), text: norm(b.textContent || '').slice(0,40) })),
                    spinnerCount: spinners.length,
                    spinners: spinners.map(el => ({ tag: el.tagName, cls: el.className.toString().slice(0,60), aria: el.getAttribute('aria-busy') })),
                    ariaBusyElements: ariaBusy.map(el => ({ tag: el.tagName, id: el.id, cls: el.className.toString().slice(0,60) })),
                    snapshotIsGenerating: ${JSON.stringify(this.state.lastSnapshot?.isGenerating ?? null)}
                };
            })()`;

            const ctx = cdp.contexts[0];
            try {
                const result = await cdp.call('Runtime.evaluate', {
                    expression: probeScript,
                    returnByValue: true,
                    ...(ctx ? { contextId: ctx.id } : {})
                });
                const payload = { ok: true, data: result?.result?.value, error: result?.exceptionDetails };
                // Write to file so it can be opened in VS Code without browser clipboard issues
                const outPath = path.join(this.workspaceRoot, 'ag-generating-debug.json');
                try { fs.writeFileSync(outPath, JSON.stringify(payload, null, 2)); } catch { }
                res.json(payload);
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        // Debug: snapshot capture diagnostics
        router.get('/debug/capture', async (_req, res) => {
            if (this.state.cdpConnections.length === 0) return res.status(503).json({ error: 'CDP not connected' });

            const cdp = this.state.activeTargetId
                ? this.state.cdpConnections.find(c => c.id === this.state.activeTargetId)
                : this.state.cdpConnections[0];
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });

            try {
                const result = await captureSnapshotDebug(cdp);
                res.json({
                    debugVersion: 'capture-v7',
                    target: cdp.title,
                    url: cdp.url,
                    contextCount: cdp.contexts.length,
                    errors: result.errors,
                    contexts: result.contexts,
                    snapshotOk: !!result.snapshot
                });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        // Debug: dump input box buttons in real-time via CDP — call this DURING generation
        // to see exactly what buttons are in the input box (aria, title, class, innerHTML).
        router.get('/debug/input-box', async (_req, res) => {
            const cdp = this.state.activeTargetId
                ? this.state.cdpConnections.find(c => c.id === this.state.activeTargetId)
                : this.state.cdpConnections[0];
            if (!cdp) return res.status(503).json({ error: 'CDP not connected' });

            const SCRIPT = `(() => {
                try {
                    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
                    const inputBox = document.querySelector('#antigravity\\\\.agentSidePanelInputBox') ||
                                     document.querySelector('[id*="SidePanel"][id*="Input"]');
                    if (!inputBox) return { inputBoxFound: false };
                    const btns = Array.from(inputBox.querySelectorAll('button,[role="button"]'));
                    return {
                        inputBoxFound: true,
                        inputBoxId: inputBox.id,
                        count: btns.length,
                        buttons: btns.map((b, i) => {
                            const r = b.getBoundingClientRect();
                            return {
                                index: i,
                                aria: norm(b.getAttribute('aria-label') || ''),
                                title: norm(b.getAttribute('title') || ''),
                                cls: (b.className || '').toString().slice(0, 120),
                                innerText: norm(b.innerText || '').slice(0, 60),
                                textContent: norm(b.textContent || '').slice(0, 80),
                                hasSvg: !!b.querySelector('svg'),
                                svgTitle: norm((b.querySelector('svg title') || {textContent:''}).textContent || ''),
                                dataAttrs: Object.fromEntries(
                                    Array.from(b.attributes)
                                        .filter(a => a.name.startsWith('data-') || ['role','type','disabled'].includes(a.name))
                                        .map(a => [a.name, a.value.slice(0, 60)])
                                ),
                                visible: r.width > 0 && r.height > 0,
                                rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
                            };
                        })
                    };
                } catch(e) { return { error: String(e) }; }
            })()`;

            try {
                const result = await cdp.call('Runtime.evaluate', { expression: SCRIPT, returnByValue: true });
                res.json({ ts: new Date().toISOString(), ...result?.result?.value });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });

        // Debug: show raw GetAllCascadeTrajectories response and resolved cascadeId
        router.get('/debug/cascade-id', async (_req, res) => {
            try {
                const { getLsConnection, getActiveCascadeIdFromLs } = await import('../services/ls-discovery');
                const conn = await getLsConnection();
                if (!conn) return res.json({ error: 'LS not found', conn: null });

                const proto = conn.useTls ? 'https' : 'http';
                const url = `${proto}://127.0.0.1:${conn.port}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`;

                const mod = conn.useTls ? https : http;
                let rawBody = '';
                await new Promise<void>((resolve) => {
                    const payload = '{}';
                    const req = (mod as typeof https).request(url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'x-codeium-csrf-token': conn.csrfToken },
                        rejectUnauthorized: false, timeout: 5000,
                    }, (r) => {
                        r.on('data', (c: Buffer) => { rawBody += c.toString(); });
                        r.on('end', resolve);
                    });
                    req.on('error', () => resolve());
                    req.on('timeout', () => { req.destroy(); resolve(); });
                    req.write(payload);
                    req.end();
                });

                let parsed: unknown = null;
                try { parsed = JSON.parse(rawBody); } catch { /* ignore */ }

                const cascadeId = await getActiveCascadeIdFromLs();
                res.json({ conn: { port: conn.port, useTls: conn.useTls }, cascadeId, rawBody: rawBody.slice(0, 2000), parsed });
            } catch (e) {
                res.status(500).json({ error: (e as Error).message });
            }
        });
    }

    public async start(): Promise<{ localUrl: string; secureUrl: string; token: string }> {
        return new Promise(async (resolve, reject) => {
            try {
                if (this.useHttps) {
                    const certPath = path.join(this.storageDir, CERT_FILENAME);
                    const keyPath = path.join(this.storageDir, KEY_FILENAME);
                    let cert: string | Buffer;
                    let key: string | Buffer;
                    if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
                        cert = fs.readFileSync(certPath);
                        key = fs.readFileSync(keyPath);
                    } else {
                        const attrs = [{ name: 'commonName', value: 'Antigravity Link Extension' }];
                        // @ts-ignore
                        const pems = await selfsigned.generate(attrs, { days: 365 });
                        cert = pems.cert;
                        key = pems.private;
                        this.writeSecretFile(certPath, cert);
                        this.writeSecretFile(keyPath, key);
                    }
                    const tlsOpts: https.ServerOptions = {
                        key,
                        cert,
                        minVersion: this.tlsMinVersion,
                        ...(this.pqTlsProbe.supported ? { ecdhCurve: this.pqTlsProbe.preferredGroups } : {})
                    };
                    this.server = https.createServer(tlsOpts, this.app);
                } else {
                    this.server = http.createServer(this.app);
                }

                this.wss = new WebSocketServer({ server: this.server });
                this.state.wssRef = this.wss;

                this.wss.on('connection', (ws, req) => {
                    if (this.useAuth) {
                        const url = new URL(req.url || '', `http://${req.headers.host}`);
                        const token = url.searchParams.get('token') || '';
                        const authHdr = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
                        const headerToken = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
                        if (!safeTokenEquals(token, this.authToken) && !safeTokenEquals(headerToken, this.authToken)) {
                            ws.close(1008, 'Unauthorized');
                            return;
                        }
                    }
                    if (this.state.lastSnapshot) {
                        ws.send(JSON.stringify({ type: 'snapshot', data: this.state.lastSnapshot, timestamp: new Date().toISOString() }));
                    }
                    ws.on('message', (data) => {
                        try {
                            const msg = JSON.parse(data.toString());
                            if (msg.type === 'request_snapshot' && this.state.lastSnapshot) {
                                ws.send(JSON.stringify({ type: 'snapshot', data: this.state.lastSnapshot, timestamp: new Date().toISOString() }));
                            }
                        } catch { }
                    });
                });

                this.server.on('error', (e) => reject(e));

                this.server.listen(this.port, this.bindAddress, async () => {
                    const interfaces = os.networkInterfaces();
                    const localIp = this.bindAddress === '127.0.0.1' ? '127.0.0.1' : this.pickBestLocalIp(interfaces);

                    const protocol = this.useHttps ? 'https' : 'http';
                    const authQuery = this.useAuth ? `?token=${this.authToken}` : '';

                    this._localUrl = `${protocol}://${localIp}:${this.port}/${authQuery}`;
                    this._secureUrl = this.useHttps ? this._localUrl : '';

                    try {
                        await this.initCDP();
                    } catch (err) {
                        console.log('⚠️ Initial CDP connection failed, will keep polling...');
                    }

                    this.state.pollInterval = setInterval(() => this.updateSnapshot(), POLL_INTERVAL);

                    resolve({
                        localUrl: this._localUrl,
                        secureUrl: this._secureUrl,
                        token: this.authToken
                    });
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    public stop() {
        if (this.state.pollInterval) clearInterval(this.state.pollInterval);
        this.state.pollInterval = null;
        this.wss?.close();
        this.server?.close();
        this.state.cdpConnections.forEach(c => c.ws.close());
        this.state.cdpConnections = [];
        this.state.activeTargetId = null;
        this.state.activePort = null;
    }
}
