import http from 'http';
import { WebSocket } from 'ws';
import {
    CDPConnection,
    CDPResult,
    CDPContext,
    CDPInfo,
    CDPTarget
} from '../types';

// Constants for Discovery (mirror standalone dev server)
const PORTS = [
    9000, 9001, 9002, 9003, 9004, 9005,
    9222, 9223, 9224, 9225, 9226, 9227, 9228, 9229, 9230,
    5858
];
// Allow slower hosts to respond and contexts to initialize
const HTTP_TIMEOUT = 2000;
const CDP_CONTEXT_WAIT = 1000;
const CDP_CONNECT_TIMEOUT = 3500;
const CDP_CALL_TIMEOUT = 3500;

// Helper: HTTP GET JSON with timeout
function getJson<T>(url: string, timeout = HTTP_TIMEOUT): Promise<T> {
    return new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve(JSON.parse(data) as T); } catch (e) {
                    // Silent fail for JSON parse errors on non-debug pages
                    reject(e);
                }
            });
        });

        req.on('error', reject);
        req.setTimeout(timeout, () => {
            req.destroy();
            reject(new Error(`Timeout after ${timeout}ms`));
        });
    });
}

// Find all Antigravity CDP endpoints (with logging to aid target selection)
export async function discoverInstances(): Promise<CDPInfo[]> {
    const allInstances: CDPInfo[] = [];
    const seen = new Set<string>();
    const targetFilter = (process.env.AG_CDP_TARGET_FILTER || '').toLowerCase();
    const strictWorkbenchOnly = (process.env.AG_STRICT_WORKBENCH_ONLY || 'true').toLowerCase() !== 'false';
    const includeFallbackTargets = (process.env.AG_INCLUDE_FALLBACK_TARGETS || 'false').toLowerCase() === 'true';

    type RankedCandidate = CDPInfo & { __rank: number; __isWorkbench: boolean; __isJetski: boolean; __isLaunchpad: boolean; __isExtensionView: boolean };
    const rankedCandidates: RankedCandidate[] = [];

    const listsByPort = await Promise.all(
        PORTS.map(async (port) => {
            try {
                const list = await getJson<CDPTarget[]>(`http://127.0.0.1:${port}/json/list`);
                return { port, list };
            } catch {
                return { port, list: [] as CDPTarget[] };
            }
        })
    );

    for (const { port, list } of listsByPort) {
        for (const t of list) {
            const title = t.title || '';
            const url = t.url || '';
            const type = (t as any).type || '';
            const lowerTitle = title.toLowerCase();
            const lowerUrl = url.toLowerCase();

            const isSelf = title === 'Antigravity Link' || title === 'Antigravity-Link';
            const isBridgeUi = lowerTitle === 'antigravity link' || lowerTitle === 'antigravity-link'
                || lowerTitle === 'antigravity link qr';
            const isDevtools = lowerTitle.includes('devtools') || lowerUrl.includes('devtools');
            const isWebview = lowerTitle.includes('vscode-webview') || lowerUrl.includes('vscode-webview');
            const isOwnExtensionWebview = isWebview && lowerUrl.includes('extensionid=cafetechne.antigravity-link-extension');
            const isServiceWorker = type === 'service_worker';
            const isLaunchpad = lowerTitle.includes('launchpad');
            const isWorkbench = lowerUrl.includes('workbench.html');
            const isJetski = lowerUrl.includes('workbench-jetski-agent.html') || lowerUrl.includes('jetski');
            // Antigravity IDE 2.0+ hosts the chat UI in a nested OOPIF served by `agy --hub`
            // (e.g. http://127.0.0.1:<port>/?extensionView=true&...&hostVariant=antigravity-ide...)
            const isExtensionView =
                lowerUrl.includes('extensionview=true') ||
                (lowerUrl.startsWith('http://127.0.0.1:') && lowerUrl.includes('hostvariant=antigravity'));
            const isBlank = title.trim().length === 0 || lowerTitle.startsWith('instance :');
            const looksChat =
                isExtensionView ||
                lowerTitle.includes('antigravity') ||
                lowerUrl.includes('workbench') ||
                lowerUrl.includes('jetski') ||
                lowerUrl.includes('/chat') ||
                lowerUrl.includes('/assistant');
            const matchesFilter = !targetFilter || lowerTitle.includes(targetFilter) || lowerUrl.includes(targetFilter);

            if (isSelf || isBridgeUi || isDevtools || isOwnExtensionWebview || isServiceWorker || (isBlank && !isExtensionView) || !looksChat) continue;
            if (!matchesFilter) continue;
            if (!t.webSocketDebuggerUrl) continue;

            const dedupeKey = (t.webSocketDebuggerUrl || `${port}-${t.id || title}`).toLowerCase();
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);

            let rank = 0;
            if (isExtensionView) rank += 40;
            if (lowerUrl.includes('workbench.html') || lowerTitle.includes('workbench')) rank += 8;
            if (lowerUrl.includes('workbench-jetski-agent.html') || lowerUrl.includes('jetski')) rank += 6;
            if (lowerTitle.includes('antigravity')) rank += 3;
            if (isWebview) rank -= 1;
            if (isLaunchpad) rank -= 2;
            if (strictWorkbenchOnly && (isWorkbench || isExtensionView)) rank += 20;
            if (!strictWorkbenchOnly && isJetski) rank -= 1;
            if (targetFilter && (lowerTitle.includes(targetFilter) || lowerUrl.includes(targetFilter))) rank += 20;

            let displayTitle = title || `Instance :${port}`;
            if (isExtensionView) {
                try {
                    const parsed = new URL(url);
                    const wsUri = parsed.searchParams.get('workspaceUri') || '';
                    const folder = wsUri ? decodeURIComponent(wsUri).replace(/\/+$/, '').split('/').pop() : '';
                    displayTitle = folder ? `${folder} - Antigravity` : `Antigravity Chat (:${port})`;
                } catch {
                    displayTitle = `Antigravity Chat (:${port})`;
                }
            }

            rankedCandidates.push({
                id: t.id || t.webSocketDebuggerUrl || `${port}-${title}`,
                port,
                url: t.webSocketDebuggerUrl,
                title: displayTitle,
                __rank: rank,
                __isWorkbench: isWorkbench,
                __isJetski: isJetski,
                __isLaunchpad: isLaunchpad,
                __isExtensionView: isExtensionView
            });
        }
    }

    const byRank = (a: RankedCandidate, b: RankedCandidate) => b.__rank - a.__rank;

    let selected: RankedCandidate[] = [];
    if (strictWorkbenchOnly) {
        // Primary: Antigravity 2.0 extensionView iframe + classic workbench.html, excluding Launchpad
        selected = rankedCandidates.filter(c => (c.__isExtensionView || c.__isWorkbench) && !c.__isLaunchpad);
        // Fallback for newer Antigravity layouts: include jetski/workbench-like targets except Launchpad
        if (selected.length === 0) {
            selected = rankedCandidates.filter(c => (c.__isExtensionView || c.__isWorkbench || c.__isJetski) && !c.__isLaunchpad);
        }
    } else {
        selected = rankedCandidates.filter(c => includeFallbackTargets || !c.__isLaunchpad);
    }

    // On Antigravity IDE 2.0+, each window exposes both an extensionView=true OOPIF
    // (the actual chat UI) and an outer workbench.html shell on the same CDP port.
    // When extensionView targets exist on a port, drop the outer workbench shells
    // on that port so each window only appears once in Active Instances.
    const portsWithExtensionView = new Set(
        selected.filter(c => c.__isExtensionView).map(c => c.port)
    );
    if (portsWithExtensionView.size > 0) {
        selected = selected.filter(c => c.__isExtensionView || !portsWithExtensionView.has(c.port));
    }

    selected.sort(byRank);
    for (const c of selected) {
        allInstances.push({
            id: c.id,
            port: c.port,
            url: c.url,
            title: c.title
        });
    }

    return allInstances;
}

/**
 * Walk the `parentId` chain on `/json/list` to find the parent `type: "page"`
 * (`workbench.html`) target for an OOPIF target (e.g. `extensionView=true`).
 * Needed because Electron rejects `Page.captureScreenshot` directly on OOPIFs.
 */
export async function discoverParentPageTarget(targetId?: string, port?: number): Promise<CDPInfo | null> {
    const portsToScan = typeof port === 'number' ? [port] : PORTS;
    for (const p of portsToScan) {
        try {
            const list = await getJson<Array<CDPTarget & { parentId?: string; type?: string }>>(`http://127.0.0.1:${p}/json/list`);
            if (!Array.isArray(list) || list.length === 0) continue;
            const byId = new Map(list.map(t => [t.id, t]));

            if (targetId && byId.has(targetId)) {
                let cur: (CDPTarget & { parentId?: string; type?: string }) | undefined = byId.get(targetId);
                let hops = 0;
                while (cur && hops < 6) {
                    if (cur.type === 'page' && cur.webSocketDebuggerUrl) {
                        return { id: cur.id, port: p, url: cur.webSocketDebuggerUrl, title: cur.title || `Page :${p}` };
                    }
                    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
                    hops++;
                }
            }

            // Fallback: first workbench.html page target on this port
            const wb = list.find(t =>
                t.type === 'page' &&
                t.webSocketDebuggerUrl &&
                String(t.url || '').toLowerCase().includes('workbench.html')
            );
            if (wb) {
                return { id: wb.id, port: p, url: wb.webSocketDebuggerUrl, title: wb.title || `Workbench :${p}` };
            }
        } catch { /* try next port */ }
    }
    return null;
}

/**
 * Discover embedded browser/preview targets inside Antigravity IDE (excluding
 * workbench.html, extensionView chat iframes, devtools, and our own QR webview).
 */
export async function discoverBrowserPreviewTargets(): Promise<Array<CDPInfo & { pageUrl: string; type: string }>> {
    const found: Array<CDPInfo & { pageUrl: string; type: string }> = [];
    const seen = new Set<string>();
    const listsByPort = await Promise.all(
        PORTS.map(async (port) => {
            try {
                const list = await getJson<Array<CDPTarget & { type?: string }>>(`http://127.0.0.1:${port}/json/list`);
                return { port, list };
            } catch {
                return { port, list: [] as Array<CDPTarget & { type?: string }> };
            }
        })
    );

    for (const { port, list } of listsByPort) {
        for (const t of list) {
            const url = String(t.url || '');
            const lowerUrl = url.toLowerCase();
            const title = String(t.title || '');
            const lowerTitle = title.toLowerCase();
            const type = String(t.type || '');
            if (!t.webSocketDebuggerUrl) continue;
            if (type !== 'page' && type !== 'iframe' && type !== 'webview') continue;
            if (!url || lowerUrl === 'about:blank') continue;
            if (lowerUrl.includes('workbench.html') || lowerUrl.includes('workbench-jetski-agent.html')) continue;
            if (lowerUrl.includes('extensionview=true') || lowerUrl.includes('hostvariant=antigravity')) continue;
            if (lowerUrl.includes('vscode-webview://')) continue;
            if (lowerUrl.includes('devtools://') || lowerTitle.includes('devtools')) continue;
            if (lowerTitle === 'antigravity link qr' || lowerTitle === 'antigravity link') continue;
            const key = t.webSocketDebuggerUrl.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            found.push({
                id: t.id || key,
                port,
                url: t.webSocketDebuggerUrl,
                pageUrl: url,
                title: title || url,
                type
            });
        }
    }
    return found;
}

// Connect to CDP
export async function connectCDP(url: string, id: string, title?: string): Promise<CDPConnection> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { ws.terminate(); } catch { }
            reject(new Error(`CDP websocket open timeout after ${CDP_CONNECT_TIMEOUT}ms`));
        }, CDP_CONNECT_TIMEOUT);

        const cleanup = () => {
            clearTimeout(timer);
            ws.off('open', onOpen);
            ws.off('error', onError);
        };

        const onOpen = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
        };

        const onError = (error: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
        };

        ws.on('open', onOpen);
        ws.on('error', onError);
    });

    let idCounter = 1;
    const call = (method: string, params: Record<string, unknown>, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
        const id = idCounter++;
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`CDP call timeout after ${CDP_CALL_TIMEOUT}ms for ${method}`));
        }, CDP_CALL_TIMEOUT);

        const cleanup = () => {
            clearTimeout(timer);
            ws.off('message', handler);
            ws.off('close', onClose);
        };

        const onClose = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`CDP connection closed while waiting for ${method}`));
        };

        const handler = (msg: Buffer | string) => {
            if (settled) return;
            try {
                const data = JSON.parse(msg.toString()) as { id?: number; error?: { message: string }; result?: any };
                if (data.id === id) {
                    settled = true;
                    cleanup();
                    if (data.error) reject(data.error);
                    else resolve(data.result);
                }
            } catch {
                // ignore non-JSON frames
            }
        };
        ws.on('message', handler);
        ws.on('close', onClose);

        const payload: any = { id, method, params };
        if (sessionId) payload.sessionId = sessionId;

        ws.send(JSON.stringify(payload), (error) => {
            if (!error || settled) return;
            settled = true;
            cleanup();
            reject(error);
        });
    });

    const contexts: CDPContext[] = [];
    ws.on('message', (msg: Buffer | string) => {
        try {
            const data = JSON.parse(msg.toString()) as { method?: string; params?: any };
            if (data.method === 'Runtime.executionContextCreated') {
                const ctx = data.params.context;
                contexts.push(ctx);
            }
        } catch { }
    });

    await call("Runtime.enable", {});

    // Wait briefly for contexts
    await new Promise(r => setTimeout(r, CDP_CONTEXT_WAIT));

    return { id, ws, call, contexts, title, url };
}
