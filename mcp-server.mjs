#!/usr/bin/env node
/**
 * Antigravity Link — Full-Featured MCP Server (v1.1.0)
 *
 * Exposes the Antigravity Link extension's local HTTP/HTTPS bridge as Model
 * Context Protocol (MCP) Tools, Resources, Prompts, and Progress Notifications
 * so Claude Code and other MCP clients can read, drive, visually inspect,
 * review diffs in, and orchestrate Antigravity IDE sessions.
 *
 * Usage:
 *   node mcp-server.mjs
 *   AG_BRIDGE_URL=https://127.0.0.1:3000 AG_BRIDGE_TOKEN=<token> node mcp-server.mjs
 *
 * If AG_BRIDGE_TOKEN is omitted, the server automatically locates the `.token`
 * file from the installed Antigravity Link extension or workspace directory.
 */

import readline from 'readline';
import http from 'http';
import https from 'https';
import net from 'net';
import tls from 'tls';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BASE_URL = (process.env.AG_BRIDGE_URL || 'https://127.0.0.1:3000').replace(/\/$/, '');
const SERVER_VERSION = '1.1.4';
const PQ_TLS_GROUPS = (() => {
  try {
    tls.createSecureContext({ ecdhCurve: 'X25519MLKEM768:X25519:P-256' });
    return 'X25519MLKEM768:X25519:P-256';
  } catch {
    return null;
  }
})();

// ── Stdout JSON-RPC helper ──────────────────────────────────────────────────

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendProgress(progressToken, progress, total, message) {
  if (progressToken === undefined || progressToken === null) return;
  emit({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken, progress, ...(total ? { total } : {}), ...(message ? { message } : {}) }
  });
}

// ── Real-Time WebSocket Resource Subscriptions (R2-T2.3) ────────────────────

const subscribedUris = new Set();
let wsSocket = null;
let wsReconnectTimer = null;
let lastNotifiedAt = 0;
let lastWsGenerating = null;
let lastWsPendingSig = '';

function notifyResourceUpdated(uri) {
  if (!subscribedUris.has(uri)) return;
  emit({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } });
}

function handleBridgeWsEvent(payload) {
  if (!payload || payload.type !== 'snapshot' || !payload.data) return;
  const snap = payload.data;
  const gen = Boolean(snap.isGenerating);
  const pending = extractPendingActions(snap.html || '');
  const pendingSig = pending.map((p) => p.text).join('|');
  const now = Date.now();

  const genChanged = lastWsGenerating !== null && gen !== lastWsGenerating;
  const pendingChanged = pendingSig !== lastWsPendingSig && pending.length > 0;
  lastWsGenerating = gen;
  lastWsPendingSig = pendingSig;

  if (pendingChanged) {
    emit({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'notice', logger: 'antigravity-link', data: { event: 'pending_prompt', actions: pending } }
    });
  }

  if (genChanged || pendingChanged || (now - lastNotifiedAt >= 2000)) {
    lastNotifiedAt = now;
    notifyResourceUpdated('antigravity://conversation/active');
  }
}

function closeBridgeWs() {
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (wsSocket) { try { wsSocket.destroy(); } catch { } wsSocket = null; }
}

function ensureBridgeWs() {
  if (wsSocket || subscribedUris.size === 0) return;
  try {
    const u = new URL(BASE_URL);
    const isTls = u.protocol === 'https:';
    const port = Number(u.port) || (isTls ? 443 : 80);
    const token = resolveToken();
    const wsPath = token ? `/?token=${encodeURIComponent(token)}` : '/';
    const key = crypto.randomBytes(16).toString('base64');

    const sock = isTls
      ? tls.connect({ host: u.hostname, port, rejectUnauthorized: false })
      : net.connect({ host: u.hostname, port });
    wsSocket = sock;

    let handshakeDone = false;
    let recvBuf = Buffer.alloc(0);

    sock.on('connect', () => {
      sock.write(
        `GET ${wsPath} HTTP/1.1\r\n` +
        `Host: ${u.hostname}:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });

    sock.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (!handshakeDone) {
        const idx = recvBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        handshakeDone = true;
        recvBuf = recvBuf.subarray(idx + 4);
      }
      // Parse RFC 6455 frames
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0] & 0x0f;
        let len = recvBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (recvBuf.length < 4) return;
          len = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (recvBuf.length < 10) return;
          len = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (recvBuf.length < offset + len) return;
        const body = recvBuf.subarray(offset, offset + len);
        recvBuf = recvBuf.subarray(offset + len);
        if (opcode === 0x8) { sock.end(); return; }
        if (opcode === 0x1) {
          try { handleBridgeWsEvent(JSON.parse(body.toString('utf8'))); } catch { /* ignore */ }
        }
      }
    });

    const onClose = () => {
      if (wsSocket === sock) wsSocket = null;
      if (subscribedUris.size > 0 && !wsReconnectTimer) {
        wsReconnectTimer = setTimeout(() => { wsReconnectTimer = null; ensureBridgeWs(); }, 3000);
      }
    };
    sock.on('error', onClose);
    sock.on('close', onClose);
  } catch {
    wsSocket = null;
  }
}

// ── Token & Storage auto-discovery ──────────────────────────────────────────

function getGlobalStorageCandidates() {
  const home = os.homedir();
  const extId = 'cafetechne.antigravity-link-extension';
  return [
    path.join(home, '.config', 'Antigravity IDE', 'User', 'globalStorage', extId),
    path.join(home, 'Library', 'Application Support', 'Antigravity IDE', 'User', 'globalStorage', extId),
    ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'Antigravity IDE', 'User', 'globalStorage', extId)] : []),
    path.join(home, '.antigravity-link')
  ];
}

function getAuditStorageDir() {
  for (const dir of getGlobalStorageCandidates()) {
    if (fs.existsSync(dir)) return dir;
  }
  const fallback = path.join(os.homedir(), '.antigravity-link');
  try { fs.mkdirSync(fallback, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
  return fallback;
}

function resolveToken() {
  if (process.env.AG_BRIDGE_TOKEN) return process.env.AG_BRIDGE_TOKEN.trim();

  const candidates = [];
  // 1. Per-machine globalStorage directories (Round 3+ secure location)
  for (const dir of getGlobalStorageCandidates()) {
    const tokFile = path.join(dir, '.token');
    try {
      if (fs.existsSync(tokFile)) {
        candidates.push({ file: tokFile, mtime: fs.statSync(tokFile).mtimeMs });
      }
    } catch { /* ignore */ }
  }

  // 2. Legacy installed extension directories (backward compatibility)
  for (const extRoot of [
    path.join(os.homedir(), '.antigravity-ide', 'extensions'),
    path.join(os.homedir(), '.antigravity', 'extensions')
  ]) {
    try {
      if (!fs.existsSync(extRoot)) continue;
      for (const entry of fs.readdirSync(extRoot)) {
        if (!entry.toLowerCase().includes('antigravity-link-extension')) continue;
        const tokFile = path.join(extRoot, entry, '.token');
        if (fs.existsSync(tokFile)) {
          candidates.push({ file: tokFile, mtime: fs.statSync(tokFile).mtimeMs });
        }
      }
    } catch { /* ignore */ }
  }

  // 3. Local directory alongside mcp-server.mjs
  const localTok = path.join(__dirname, '.token');
  if (fs.existsSync(localTok)) {
    try {
      candidates.push({ file: localTok, mtime: fs.statSync(localTok).mtimeMs });
    } catch { /* ignore */ }
  }

  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const c of candidates) {
    try {
      const val = fs.readFileSync(c.file, 'utf8').trim();
      if (val) return val;
    } catch { /* ignore */ }
  }
  return '';
}

// ── Audit Logging & Telemetry (R3-T1.4, R3-T4.2) ────────────────────────────

const telemetry = {
  startedAt: new Date().toISOString(),
  totalCalls: 0,
  totalErrors: 0,
  totalDurationMs: 0,
  callsByTool: {}
};

function recordAudit(tool, target, ok, durationMs, errorMsg = '') {
  telemetry.totalCalls += 1;
  if (!ok) telemetry.totalErrors += 1;
  telemetry.totalDurationMs += durationMs;
  telemetry.callsByTool[tool] = (telemetry.callsByTool[tool] || 0) + 1;
  try {
    const dir = getAuditStorageDir();
    const entry = {
      ts: new Date().toISOString(),
      transport: 'stdio',
      tool,
      readOnly: READ_ONLY_TOOLS.has(tool),
      destructive: DESTRUCTIVE_TOOLS.has(tool),
      target: target || 'active',
      ok,
      durationMs,
      ...(errorMsg ? { error: errorMsg.slice(0, 200) } : {})
    };
    fs.appendFileSync(path.join(dir, 'mcp-audit.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch { /* best-effort */ }
}

// ── Request Cancellation, Async Tasks & Elicitation (R3-T3.1–T3.3) ──────────

const inFlightRequests = new Map();
const asyncTasks = new Map();
const pendingClientRequests = new Map();
let serverRequestSeq = 1;
let clientSupportsElicitation = false;

function requestElicitation(message, confirmLabel = 'Confirm action') {
  return new Promise((resolve) => {
    const reqId = `ag-elicit-${serverRequestSeq++}`;
    const timer = setTimeout(() => {
      pendingClientRequests.delete(reqId);
      resolve({ action: 'timeout' });
    }, 60_000);
    pendingClientRequests.set(reqId, (resp) => {
      clearTimeout(timer);
      resolve(resp?.result || { action: 'cancel' });
    });
    emit({
      jsonrpc: '2.0',
      id: reqId,
      method: 'elicitation/create',
      params: {
        message,
        requestedSchema: {
          type: 'object',
          properties: {
            confirm: { type: 'boolean', title: confirmLabel, default: false }
          },
          required: ['confirm']
        }
      }
    });
  });
}

// ── Native HTTP/HTTPS client (supports local self-signed certs on Node 18+) ──

function api(endpoint, method = 'GET', body = null, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const token = resolveToken();
    const url = new URL(`${BASE_URL}${endpoint}`);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;

    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = { 'Accept': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        // Self-signed local bridge cert (always localhost / LAN bridge)
        rejectUnauthorized: false,
        ...(isHttps && PQ_TLS_GROUPS ? { ecdhCurve: PQ_TLS_GROUPS } : {})
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data;
          try { data = JSON.parse(text); } catch { data = { raw: text }; }
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(data);
          } else {
            reject(new Error(`HTTP ${res.statusCode} ${res.statusMessage || ''}: ${JSON.stringify(data)}`));
          }
        });
      }
    );

    req.on('error', (err) => {
      reject(new Error(`Bridge connection failed (${BASE_URL}${endpoint}): ${err.message}`));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });

    if (payload !== null) req.write(payload);
    req.end();
  });
}

function withTargetQuery(endpoint, target) {
  if (!target) return endpoint;
  const sep = endpoint.includes('?') ? '&' : '?';
  return `${endpoint}${sep}target=${encodeURIComponent(target)}`;
}

// ── HTML → Structured Conversation & Usage Parsers ──────────────────────────

function decodeEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

function htmlToText(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|pre|tr|blockquote)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function extractBalancedDivs(html, attrPattern) {
  const results = [];
  const regex = new RegExp(`<div\\b[^>]*${attrPattern}[^>]*>`, 'gi');
  let match;
  while ((match = regex.exec(html)) !== null) {
    const start = match.index;
    const openEnd = start + match[0].length;
    let depth = 1;
    let pos = openEnd;
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = pos;
    let tagMatch;
    while ((tagMatch = tagRe.exec(html)) !== null) {
      if (tagMatch[0].startsWith('</')) depth--;
      else depth++;
      pos = tagRe.lastIndex;
      if (depth === 0) break;
    }
    results.push({ index: start, html: html.slice(start, pos) });
  }
  return results;
}

function extractPendingActions(html) {
  const actions = [];
  const seen = new Set();
  const actionPattern = /^(yes|no|allow|reject|approve|deny|run|accept|continue|cancel|confirm|skip|always allow|allow once|accept all|reject all|proceed|submit)\b/i;
  const btnRe = /<(button|div)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = btnRe.exec(html)) !== null) {
    const attrs = m[2];
    if (m[1].toLowerCase() === 'div' && !/role=["'](?:button|option|radio)["']/i.test(attrs)) continue;
    const text = htmlToText(m[3]).replace(/\s+/g, ' ').trim();
    if (!text || text.length > 60) continue;
    if (!actionPattern.test(text)) continue;
    const cidMatch = attrs.match(/data-ag-cid=["']([^"']+)["']/i);
    const selector = cidMatch ? `[data-ag-cid="${cidMatch[1]}"]` : null;
    const key = `${text}|${selector || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    actions.push({ text, selector });
  }
  return actions;
}

function extractActiveBackgroundStatus(html) {
  if (!html) return null;
  const matches = [...String(html).matchAll(/<span[^>]*class=["'][^"']*shimmer-text-content[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi)];
  for (let i = matches.length - 1; i >= 0; i--) {
    const text = htmlToText(matches[i][1]).trim();
    if (text && /\b(?:tasks?\s+running|waiting\s+for\b|running\s+command|in\s+progress|working\b|timer\b)/i.test(text)) {
      return text;
    }
  }
  return null;
}

function parseConversation(snapshot, limit = 10) {
  const html = String(snapshot?.html || '');

  const userTurns = extractBalancedDivs(html, 'data-testid=["\']user-message["\']').map((t) => {
    const contentDivs = extractBalancedDivs(t.html, 'data-testid=["\']user-message-content["\']');
    const text = contentDivs.length > 0 ? htmlToText(contentDivs[0].html) : htmlToText(t.html);
    return { index: t.index, role: 'user', text: text.replace(/^You said\s*/i, '').trim() };
  });

  const agentTurns = extractBalancedDivs(html, 'data-testid=["\']agent-response["\']').map((t) => {
    const text = htmlToText(t.html).replace(/^Agent said\s*/i, '').trim();
    return { index: t.index, role: 'assistant', text };
  });

  let messages = [...userTurns, ...agentTurns]
    .filter((m) => m.text.length > 0)
    .sort((a, b) => a.index - b.index)
    .map(({ role, text }, idx) => ({ turn: idx + 1, role, text }));

  if (messages.length === 0 && html.length > 0) {
    const fallbackText = htmlToText(html);
    if (fallbackText) {
      messages = [{ turn: 1, role: 'transcript', text: fallbackText.slice(-8000) }];
    }
  }

  const totalTurns = messages.length;
  if (limit > 0 && messages.length > limit) {
    messages = messages.slice(-limit);
  }

  const changedFilesDivs = extractBalancedDivs(html, 'data-testid=["\']changed-files-card-header["\']');
  const changedFiles = changedFilesDivs.length > 0
    ? htmlToText(changedFilesDivs[changedFilesDivs.length - 1].html)
    : null;

  const backgroundStatus = snapshot?.backgroundStatus || extractActiveBackgroundStatus(html);

  return {
    isGenerating: Boolean(snapshot?.isGenerating),
    hasActiveBackgroundTasks: Boolean(backgroundStatus),
    backgroundStatus: backgroundStatus || null,
    model: snapshot?.controlsMeta?.model?.text || null,
    mode: snapshot?.controlsMeta?.mode?.text || null,
    totalTurns,
    messages,
    pendingActions: extractPendingActions(html),
    changedFiles
  };
}

function parseUsageResponse(res) {
  const raw = String(res?.usage || '');
  const parseSection = (label) => {
    const idx = raw.search(new RegExp(label, 'i'));
    if (idx === -1) return null;
    const slice = raw.slice(idx, idx + 240);
    const weeklyLeft = slice.match(/Weekly limit[\s\S]{0,30}?(\d+%)/i)?.[1] || null;
    const weeklyReset = slice.match(/Weekly limit[\s\S]{0,60}?Resets in\s+([^\n]+)/i)?.[1]?.trim() || null;
    const fiveHourLeft = slice.match(/5h limit[\s\S]{0,30}?(\d+%)/i)?.[1] || null;
    const fiveHourReset = slice.match(/5h limit[\s\S]{0,60}?Resets in\s+([^\n]+)/i)?.[1]?.trim() || null;
    return { weeklyLeft, weeklyReset, fiveHourLeft, fiveHourReset };
  };
  return {
    ok: Boolean(res?.ok),
    gemini: parseSection('Gemini Models'),
    claudeAndGpt: parseSection('Claude and GPT models'),
    raw
  };
}

async function waitForIdle(timeoutSeconds = 120, pollIntervalMs = 1500, requireStart = false, target = '', progressToken = null, signal = null, onStatusUpdate = null) {
  const startedAt = Date.now();
  const totalSec = Math.max(2, timeoutSeconds);
  const deadline = startedAt + totalSec * 1000;
  let sawBusy = !requireStart;
  let idleStreak = 0;
  let lastTextSig = '';
  const REQUIRED_IDLE_STREAK = 3; // Require 3 consecutive idle polls (~4.5s) to avoid false completion between tool calls
  const STARTUP_GRACE_MS = 15000;
  const snapEndpoint = withTargetQuery('/snapshot', target);

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      return { completed: false, cancelled: true, isGenerating: true };
    }
    const elapsedMs = Date.now() - startedAt;
    const elapsedSec = Math.round(elapsedMs / 1000);

    let snap;
    try {
      snap = await api(snapEndpoint);
    } catch {
      sendProgress(progressToken, elapsedSec, totalSec, `Waiting for Antigravity (${elapsedSec}s/${totalSec}s)...`);
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }

    const parsed = parseConversation(snap, 4);
    const gen = Boolean(snap?.isGenerating);
    const bgStatus = parsed.backgroundStatus;
    const lastAssistant = [...parsed.messages].reverse().find((m) => m.role === 'assistant') || null;
    const textSig = `${parsed.totalTurns}:${(lastAssistant?.text || '').slice(-160)}`;
    const textChanged = lastTextSig !== '' && textSig !== lastTextSig;
    lastTextSig = textSig;

    if (parsed.pendingActions.length > 0 && (sawBusy || !requireStart)) {
      if (onStatusUpdate) onStatusUpdate({ phase: 'blocked_on_prompt', backgroundStatus: bgStatus });
      sendProgress(progressToken, elapsedSec, totalSec, 'Paused on approval prompt');
      return {
        completed: false,
        blockedOnPrompt: true,
        isGenerating: gen,
        hasActiveBackgroundTasks: Boolean(bgStatus),
        backgroundStatus: bgStatus,
        model: parsed.model,
        pendingActions: parsed.pendingActions,
        messages: parsed.messages
      };
    }

    const busy = gen || Boolean(bgStatus) || textChanged;
    if (busy) {
      sawBusy = true;
      idleStreak = 0;
      const phase = gen ? 'generating' : (bgStatus ? 'waiting_on_background_task' : 'generating');
      if (onStatusUpdate) onStatusUpdate({ phase, backgroundStatus: bgStatus });
      const msg = bgStatus
        ? `Waiting on background task: ${bgStatus} (${elapsedSec}s/${totalSec}s)...`
        : `Waiting for Antigravity (${elapsedSec}s/${totalSec}s)...`;
      sendProgress(progressToken, elapsedSec, totalSec, msg);
    } else if (sawBusy || (requireStart && elapsedMs >= STARTUP_GRACE_MS)) {
      idleStreak++;
      if (onStatusUpdate) onStatusUpdate({ phase: 'settling', backgroundStatus: null });
      if (idleStreak >= REQUIRED_IDLE_STREAK) {
        sendProgress(progressToken, totalSec, totalSec, 'Completed');
        return {
          completed: true,
          isGenerating: false,
          hasActiveBackgroundTasks: false,
          backgroundStatus: null,
          model: parsed.model,
          pendingActions: parsed.pendingActions,
          lastAssistantMessage: lastAssistant?.text || null,
          changedFiles: parsed.changedFiles
        };
      }
      sendProgress(progressToken, elapsedSec, totalSec, `Confirming idle (${idleStreak}/${REQUIRED_IDLE_STREAK})...`);
    } else {
      sendProgress(progressToken, elapsedSec, totalSec, `Waiting for Antigravity to start (${elapsedSec}s/${totalSec}s)...`);
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  const finalSnap = await api(snapEndpoint).catch(() => null);
  const parsed = finalSnap ? parseConversation(finalSnap, 4) : null;
  return {
    completed: false,
    timedOut: true,
    isGenerating: Boolean(finalSnap?.isGenerating),
    hasActiveBackgroundTasks: Boolean(parsed?.backgroundStatus),
    backgroundStatus: parsed?.backgroundStatus || null,
    pendingActions: parsed?.pendingActions || [],
    messages: parsed?.messages || []
  };
}

// ── MCP Resources & Templates (T1.1) ────────────────────────────────────────

const STATIC_RESOURCES = [
  {
    uri: 'antigravity://instances',
    name: 'Antigravity IDE Windows',
    description: 'Live list of all open CDP-enabled Antigravity IDE windows and active target.',
    mimeType: 'application/json'
  },
  {
    uri: 'antigravity://conversation/active',
    name: 'Active Conversation Transcript',
    description: 'Structured turns, model, status, changed files, and pending prompts of the active Antigravity conversation.',
    mimeType: 'application/json'
  },
  {
    uri: 'antigravity://usage',
    name: 'Antigravity Usage & Quota',
    description: 'Live Gemini and Claude/GPT weekly and 5-hour quota limits and reset timers.',
    mimeType: 'application/json'
  },
  {
    uri: 'antigravity://artifacts',
    name: 'Active Brain Artifacts',
    description: 'Index of markdown/text/json artifacts in the most recent Antigravity brain directory.',
    mimeType: 'application/json'
  }
];

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'antigravity://conversation/{target}',
    name: 'Window Conversation Transcript',
    description: 'Structured conversation transcript for a specific Antigravity window ID or title substring.',
    mimeType: 'application/json'
  },
  {
    uriTemplate: 'antigravity://artifacts/{brainId}/{name}',
    name: 'Brain Artifact Document',
    description: 'Read a specific artifact file (e.g. task.md, implementation_plan.md, walkthrough.md) from a brain directory.',
    mimeType: 'text/markdown'
  },
  {
    uriTemplate: 'antigravity://transcript/{brainId}',
    name: 'Full JSONL Transcript',
    description: 'Read the full unvirtualized JSONL transcript from .system_generated/logs/transcript.jsonl.',
    mimeType: 'application/json'
  }
];

async function readResource(uri) {
  if (uri === 'antigravity://instances') {
    const data = await api('/instances');
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
  }
  if (uri === 'antigravity://conversation/active') {
    const snap = await api('/snapshot');
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(parseConversation(snap, 20), null, 2) }] };
  }
  if (uri === 'antigravity://usage') {
    const data = parseUsageResponse(await api('/usage'));
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
  }
  if (uri === 'antigravity://artifacts') {
    const data = await api('/artifacts');
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] };
  }

  const convMatch = uri.match(/^antigravity:\/\/conversation\/(.+)$/);
  if (convMatch) {
    const target = decodeURIComponent(convMatch[1]);
    const snap = await api(withTargetQuery('/snapshot', target));
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(parseConversation(snap, 20), null, 2) }] };
  }

  const artMatch = uri.match(/^antigravity:\/\/artifacts\/([^/]+)\/(.+)$/);
  if (artMatch) {
    const brainId = decodeURIComponent(artMatch[1]);
    const name = decodeURIComponent(artMatch[2]);
    const res = await api(`/artifacts/${encodeURIComponent(name)}?brainId=${encodeURIComponent(brainId)}`);
    return { contents: [{ uri, mimeType: 'text/markdown', text: String(res?.content || '') }] };
  }

  const txMatch = uri.match(/^antigravity:\/\/transcript\/(.+)$/);
  if (txMatch) {
    const brainId = decodeURIComponent(txMatch[1]);
    const res = await api(`/transcript?brainId=${encodeURIComponent(brainId)}&limit=100`);
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(res, null, 2) }] };
  }

  throw new Error(`Unknown resource URI: ${uri}`);
}

// ── MCP Prompts (T1.2) ──────────────────────────────────────────────────────

const PROMPTS = [
  {
    name: 'delegate-and-review',
    description: 'Delegate a task to Antigravity IDE, wait for completion, inspect changed files and IDE diagnostics, and review before accepting.',
    arguments: [
      { name: 'task', description: 'Task description to delegate to Antigravity.', required: true },
      { name: 'target', description: 'Optional Antigravity window title or ID.', required: false },
      { name: 'model', description: 'Optional model (e.g. "Gemini 4 Neon").', required: false },
      { name: 'reasoningLevel', description: 'Optional effort level ("Low", "Medium", "High").', required: false }
    ]
  },
  {
    name: 'second-opinion',
    description: 'Ask Antigravity IDE (high reasoning) for a second opinion or critique on a plan, architecture, or diff.',
    arguments: [
      { name: 'topic', description: 'Code, plan, or question to critique.', required: true },
      { name: 'model', description: 'Optional model (defaults to "Gemini 4 Neon").', required: false }
    ]
  },
  {
    name: 'handoff-to-antigravity',
    description: 'Attach relevant files and hand off a task cleanly to an Antigravity IDE conversation.',
    arguments: [
      { name: 'summary', description: 'Context summary and next steps for Antigravity.', required: true },
      { name: 'files', description: 'Comma-separated file paths to attach via add_file_to_chat.', required: false },
      { name: 'target', description: 'Optional Antigravity window title or ID.', required: false }
    ]
  },
  {
    name: 'monitor-and-unblock',
    description: 'Inspect all open Antigravity IDE windows and report any blocked Yes/No or Allow/Reject prompts.',
    arguments: []
  }
];

function getPrompt(name, args = {}) {
  switch (name) {
    case 'delegate-and-review':
      return {
        description: 'Delegate task to Antigravity IDE and review diffs before accepting.',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text:
              `Delegate the following task to Antigravity IDE using the antigravity-link MCP tools:\n\n` +
              `Task: ${args.task || '(unspecified)'}\n` +
              (args.target ? `Target window: ${args.target}\n` : '') +
              (args.model ? `Model: ${args.model}${args.reasoningLevel ? ` (${args.reasoningLevel})` : ''}\n` : '') +
              `\nSteps:\n` +
              `1. Call delegate_task with waitForResponse semantics (autoAcceptChanges: false).\n` +
              `2. If blockedOnPrompt is true, inspect get_pending_prompts and ask me before approving destructive actions.\n` +
              `3. Once completed, call get_changed_files and get_ide_diagnostics.\n` +
              `4. Summarize Antigravity's reply, modified files, and any compiler errors before accepting changes.`
          }
        }]
      };
    case 'second-opinion':
      return {
        description: 'Get a high-reasoning second opinion from Antigravity IDE.',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text:
              `Use delegate_task (model: "${args.model || 'Gemini 4 Neon'}", reasoningLevel: "High") to ask Antigravity for a rigorous second opinion on:\n\n` +
              `${args.topic || '(unspecified)'}\n\n` +
              `Then compare Antigravity's critique against our current approach and highlight any blind spots.`
          }
        }]
      };
    case 'handoff-to-antigravity':
      return {
        description: 'Package files and hand off work to Antigravity IDE.',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text:
              `Hand off this work to Antigravity IDE${args.target ? ` (target: "${args.target}")` : ''}:\n` +
              (args.files ? `1. Attach files via add_file_to_chat: ${args.files}\n` : '') +
              `2. Send the handoff summary via send_message:\n\n${args.summary || '(unspecified)'}`
          }
        }]
      };
    case 'monitor-and-unblock':
      return {
        description: 'Check all open Antigravity windows for status and blocked prompts.',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text:
              `Call get_all_windows_status to inspect every open Antigravity IDE window. ` +
              `Report each window's active model, whether it is generating, changed files summary, and any pending approval/Yes-No prompts that need attention.`
          }
        }]
      };
    default:
      throw new Error(`Unknown prompt: ${name}`);
  }
}

// ── Tool definitions (68 tools) ─────────────────────────────────────────────

const TARGET_PROP = { type: 'string', description: 'Optional Antigravity window ID or title substring (avoids switching the global mobile view).' };

const TOOLS = [
  // Core & Multi-Window
  { name: 'ping_bridge', description: 'Check bridge health, active window, model, and generation state.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_instances', description: 'List all running CDP-enabled Antigravity IDE windows.', inputSchema: { type: 'object', properties: {} } },
  { name: 'switch_instance', description: 'Switch the global active Antigravity window by targetId or title substring.', inputSchema: { type: 'object', properties: { targetId: { type: 'string' }, title: { type: 'string' } } } },
  { name: 'get_all_windows_status', description: 'Dashboard status across ALL open Antigravity windows (model, generating, pending prompts, changed files) without switching active target.', inputSchema: { type: 'object', properties: {} } },

  // Conversation I/O & Orchestration
  { name: 'get_conversation', description: 'Read structured user/assistant turns, model, status, changedFiles, and pendingActions.', inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'Max recent turns (default 10; 0 = all).' }, target: TARGET_PROP } } },
  { name: 'get_full_transcript', description: 'Read the full unvirtualized JSONL transcript from .system_generated/logs/transcript.jsonl (supports pagination).', inputSchema: { type: 'object', properties: { brainId: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number', description: 'Lines to return (default 50, max 200).' } } } },
  { name: 'send_message', description: 'Send a message to an Antigravity chat session; optionally waitForResponse until completion or approval prompt.', inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string' }, target: TARGET_PROP, waitForResponse: { type: 'boolean' }, timeoutSeconds: { type: 'number' } } } },
  { name: 'wait_for_completion', description: 'Wait for an in-progress Antigravity generation to finish (or pause on a pending prompt) and return the reply.', inputSchema: { type: 'object', properties: { timeoutSeconds: { type: 'number' }, target: TARGET_PROP } } },
  { name: 'delegate_task', description: 'One-shot orchestration: optionally start a new conversation, check quota guardrails (minQuotaPercent/fallbackModel), set model/reasoningLevel, send message, wait for completion, and return reply + changed files + pending prompts.', inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string' }, target: TARGET_PROP, model: { type: 'string' }, reasoningLevel: { type: 'string' }, newConversation: { type: 'boolean' }, timeoutSeconds: { type: 'number' }, maxDurationSeconds: { type: 'number', description: 'Hard ceiling; auto-interrupts if exceeded.' }, minQuotaPercent: { type: 'number', description: 'Check live quota before delegating; skip or switch to fallbackModel if below threshold.' }, fallbackModel: { type: 'string', description: 'Model to switch to when minQuotaPercent is breached.' }, autoAcceptChanges: { type: 'boolean' } } } },
  { name: 'start_task', description: 'Start a non-blocking async delegated task in Antigravity and immediately return a taskId handle.', inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string' }, target: TARGET_PROP, model: { type: 'string' }, reasoningLevel: { type: 'string' }, newConversation: { type: 'boolean' }, timeoutSeconds: { type: 'number' }, minQuotaPercent: { type: 'number' }, fallbackModel: { type: 'string' }, autoAcceptChanges: { type: 'boolean' } } } },
  { name: 'poll_task', description: 'Check status, elapsed time, pending prompts, or completed result of an async task started with start_task.', inputSchema: { type: 'object', required: ['taskId'], properties: { taskId: { type: 'string' } } } },
  { name: 'cancel_task', description: 'Cancel a running async task and interrupt the target Antigravity agent.', inputSchema: { type: 'object', required: ['taskId'], properties: { taskId: { type: 'string' } } } },
  { name: 'list_tasks', description: 'List all active and recent async background tasks.', inputSchema: { type: 'object', properties: {} } },
  { name: 'broadcast_message', description: 'Send a message to multiple (or all) open Antigravity windows in parallel.', inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string' }, targets: { type: 'array', items: { type: 'string' }, description: 'Optional list of window IDs/titles (defaults to all open windows).' }, waitForResponse: { type: 'boolean' }, timeoutSeconds: { type: 'number' } } } },
  { name: 'stop_generation', description: 'Stop the AI generation currently in progress.', inputSchema: { type: 'object', properties: {} } },
  { name: 'interrupt_agent', description: 'Interrupt the active Antigravity agent via VS Code command (with CDP cancel fallback).', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },

  // Prompts, Steps & Feedback
  { name: 'get_pending_prompts', description: 'Extract structured pending Yes/No, Allow/Reject, and multiple-choice prompts with question text, command preview, and button selectors.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },
  { name: 'respond_to_prompt', description: 'Click a pending Yes/No, Allow/Reject, Run, or choice button in Antigravity.', inputSchema: { type: 'object', required: ['choice'], properties: { choice: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'expand_step', description: 'Expand a collapsed "Worked for Xs" or step-plan section and read its hidden tool calls/details.', inputSchema: { type: 'object', properties: { index: { type: 'number' }, matchText: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'rate_response', description: 'Click thumbs up or thumbs down on an Antigravity response.', inputSchema: { type: 'object', required: ['rating'], properties: { rating: { type: 'string', enum: ['up', 'down'] }, turnIndex: { type: 'number' }, target: TARGET_PROP } } },
  { name: 'click_element', description: 'Click any UI element by CSS selector (e.g. [data-ag-cid="c42"]), visible text, tag, or coordinates.', inputSchema: { type: 'object', properties: { selector: { type: 'string' }, text: { type: 'string' }, tag: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, target: TARGET_PROP } } },

  // Code Review, Diffs & Git
  { name: 'get_changed_files', description: 'Inspect the changed-files card to list modified files and summary counts before accepting/rejecting.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },
  { name: 'accept_all_changes', description: 'Accept all pending file edits proposed by the Antigravity agent.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },
  { name: 'reject_all_changes', description: 'Reject all pending file edits proposed by the Antigravity agent.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },
  { name: 'accept_file_changes', description: 'Accept all pending inline diff changes in a specific file (or active editor).', inputSchema: { type: 'object', properties: { filePath: { type: 'string' } } } },
  { name: 'reject_file_changes', description: 'Reject all pending inline diff changes in a specific file (or active editor).', inputSchema: { type: 'object', properties: { filePath: { type: 'string' } } } },
  { name: 'accept_hunk', description: 'Accept the currently focused inline diff hunk.', inputSchema: { type: 'object', properties: { filePath: { type: 'string' } } } },
  { name: 'reject_hunk', description: 'Reject the currently focused inline diff hunk.', inputSchema: { type: 'object', properties: { filePath: { type: 'string' } } } },
  { name: 'undo_diff', description: 'Undo the last inline diff accept/reject action.', inputSchema: { type: 'object', properties: {} } },
  { name: 'redo_diff', description: 'Redo the last inline diff action.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_branch', description: 'Read the active git branch shown in the Antigravity composer pill.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },
  { name: 'switch_branch', description: 'Switch git branch using the Antigravity composer branch picker.', inputSchema: { type: 'object', required: ['branch'], properties: { branch: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'switch_project', description: 'Switch active project using the Antigravity composer project selector.', inputSchema: { type: 'object', required: ['project'], properties: { project: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'generate_commit_message', description: 'Trigger Antigravity IDE commit message generation.', inputSchema: { type: 'object', properties: {} } },
  { name: 'revert_to_turn', description: 'Click revert on a conversation turn (requires confirm: true).', inputSchema: { type: 'object', required: ['confirm'], properties: { turnIndex: { type: 'number' }, confirm: { type: 'boolean' }, target: TARGET_PROP } } },

  // Models, Reasoning Levels & Usage
  { name: 'list_models', description: 'List all available models and currently selected model.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },
  { name: 'get_model_reasoning_levels', description: 'Inspect the exact available reasoning/effort levels for a specific model without changing selection.', inputSchema: { type: 'object', required: ['model'], properties: { model: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'set_model', description: 'Switch active model and optional reasoningLevel (e.g. "Low", "Medium", "High").', inputSchema: { type: 'object', required: ['model'], properties: { model: { type: 'string' }, reasoningLevel: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'get_usage', description: 'Check live Gemini and Claude/GPT weekly & 5h quota percentages and reset timers.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },

  // Conversation Lifecycle
  { name: 'list_conversations', description: 'List recent conversations in the Antigravity sidebar.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },
  { name: 'new_conversation', description: 'Start a brand-new conversation in an Antigravity window.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },
  { name: 'switch_conversation', description: 'Switch to an existing conversation by title substring.', inputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'search_conversations', description: 'Search older Antigravity conversations by keyword.', inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'archive_conversation', description: 'Archive a sidebar conversation by title substring.', inputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'pin_conversation', description: 'Pin or unpin a sidebar conversation by title substring.', inputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, target: TARGET_PROP } } },
  { name: 'delete_conversation', description: 'Delete a sidebar conversation (requires confirm: true).', inputSchema: { type: 'object', required: ['title', 'confirm'], properties: { title: { type: 'string' }, confirm: { type: 'boolean' }, target: TARGET_PROP } } },
  { name: 'load_older_messages', description: 'Click "Load older messages" to paginate earlier turns into the DOM.', inputSchema: { type: 'object', properties: { target: TARGET_PROP } } },
  { name: 'navigate_conversation', description: 'Select the previous or next conversation in the active IDE window.', inputSchema: { type: 'object', required: ['direction'], properties: { direction: { type: 'string', enum: ['previous', 'next'] } } } },
  { name: 'reset_conversation_state', description: 'Reset Antigravity conversation panel state to recover a stuck UI (requires confirm: true).', inputSchema: { type: 'object', required: ['confirm'], properties: { confirm: { type: 'boolean' } } } },

  // Rich Context Injection & Visual Inspection
  { name: 'upload_file', description: 'Upload/attach a local file from disk via base64 to the active Antigravity chat.', inputSchema: { type: 'object', required: ['filePath'], properties: { filePath: { type: 'string' } } } },
  { name: 'add_file_to_chat', description: 'Attach a workspace file natively using antigravity.addFileToChat.', inputSchema: { type: 'object', required: ['filePath'], properties: { filePath: { type: 'string' } } } },
  { name: 'add_code_snippet', description: 'Select a line range in a file and inject it into Antigravity chat (or create an inline comment).', inputSchema: { type: 'object', required: ['filePath', 'startLine'], properties: { filePath: { type: 'string' }, startLine: { type: 'number' }, endLine: { type: 'number' }, comment: { type: 'string' } } } },
  { name: 'add_terminal_output', description: 'Attach current IDE terminal output to Antigravity chat.', inputSchema: { type: 'object', properties: {} } },
  { name: 'open_file_in_ide', description: 'Open a file in the Antigravity IDE editor and optionally jump to a line/column.', inputSchema: { type: 'object', required: ['filePath'], properties: { filePath: { type: 'string' }, line: { type: 'number' }, column: { type: 'number' } } } },
  { name: 'take_screenshot', description: 'Capture a live PNG screenshot of the Antigravity IDE (window, chat panel, or editor) via CDP and return it as a native MCP image block.', inputSchema: { type: 'object', properties: { target: TARGET_PROP, region: { type: 'string', enum: ['window', 'chat', 'editor'], description: 'Capture region: full IDE window (default), chat panel, or editor area.' }, fullPage: { type: 'boolean' } } } },
  { name: 'list_browser_previews', description: 'List open embedded browser preview targets inside Antigravity IDE.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_browser_preview', description: 'Inspect an embedded browser preview (URL, title, visible text, error banners, and optional PNG screenshot).', inputSchema: { type: 'object', properties: { targetId: { type: 'string' }, includeScreenshot: { type: 'boolean' } } } },
  { name: 'get_snapshot', description: 'Get raw metadata and optional HTML/CSS snapshot (lightweight by default).', inputSchema: { type: 'object', properties: { includeHtml: { type: 'boolean' }, includeCss: { type: 'boolean' }, target: TARGET_PROP } } },

  // IDE Diagnostics, Editors, Terminals & Logs
  { name: 'get_ide_diagnostics', description: 'Read live TypeScript/ESLint/compiler diagnostics from VS Code language servers.', inputSchema: { type: 'object', properties: { severity: { type: 'string', enum: ['all', 'error', 'warning', 'information', 'hint'] }, file: { type: 'string', description: 'Optional file path substring filter.' } } } },
  { name: 'get_open_editors', description: 'List open editor tabs, active file, cursor position, and dirty state.', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_terminals', description: 'List integrated terminals in the Antigravity IDE window.', inputSchema: { type: 'object', properties: {} } },
  { name: 'send_terminal_command', description: 'Send a command or text to an integrated terminal in Antigravity IDE.', inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' }, name: { type: 'string', description: 'Optional terminal name substring.' }, execute: { type: 'boolean', description: 'Press Enter after sending text (default true).' } } } },
  { name: 'read_terminal_output', description: 'Read recent stdout/stderr lines captured from an integrated terminal via VS Code Shell Integration.', inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Optional terminal name substring.' }, lines: { type: 'number', description: 'Trailing lines to return (default 100, max 500).' }, rawAnsi: { type: 'boolean', description: 'Keep ANSI escape codes (default false).' } } } },
  { name: 'get_ide_logs', description: 'Read the tail of the latest Antigravity IDE / extension host log file.', inputSchema: { type: 'object', properties: { lines: { type: 'number', description: 'Number of trailing lines (default 100, max 500).' } } } },

  // Brain Artifacts, Search, Scratch & Media
  { name: 'list_artifacts', description: 'List markdown/text/json artifacts in the active (or specified) brain directory plus 10 most recent brain IDs.', inputSchema: { type: 'object', properties: { brainId: { type: 'string' } } } },
  { name: 'read_artifact', description: 'Read any artifact file by name from the Antigravity brain directory.', inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, brainId: { type: 'string' } } } },
  { name: 'search_artifacts', description: 'Full-text search across recent Antigravity brain markdown artifacts.', inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, maxBrains: { type: 'number' } } } },
  { name: 'write_scratch_file', description: 'Write an intermediate note/spec file into the active brain scratch/ folder.', inputSchema: { type: 'object', required: ['filename', 'content'], properties: { filename: { type: 'string' }, content: { type: 'string' }, brainId: { type: 'string' } } } },
  { name: 'list_brain_media', description: 'List PNG/JPG/WebP/GIF images stored in the active (or specified) brain directory.', inputSchema: { type: 'object', properties: { brainId: { type: 'string' } } } },
  { name: 'read_brain_image', description: 'Read an image from the Antigravity brain directory and return it as a native MCP image block.', inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, brainId: { type: 'string' } } } },
  { name: 'get_task', description: 'Read the current task.md document from the Antigravity brain directory.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_walkthrough', description: 'Read the current walkthrough.md document from the Antigravity brain directory.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_plan', description: 'Read the current implementation_plan.md document from the Antigravity brain directory.', inputSchema: { type: 'object', properties: {} } },

  // Settings & Customizations
  { name: 'get_antigravity_settings', description: 'Read whitelisted Antigravity IDE settings (autoAcceptOnChat, autoOpenFiles, enableInlineDiff, enableComments, etc.).', inputSchema: { type: 'object', properties: {} } },
  { name: 'update_antigravity_setting', description: 'Update a whitelisted Antigravity IDE setting.', inputSchema: { type: 'object', required: ['key', 'value'], properties: { key: { type: 'string' }, value: {} } } },
  { name: 'list_customizations', description: 'List installed global and workspace Antigravity skills, rules, and plugins.', inputSchema: { type: 'object', properties: {} } },

  // Phase 2 (Round 3): Semantic Code Intelligence (VS Code LSP) & Unified Git Diff
  { name: 'find_symbol', description: 'Search workspace symbols (classes, functions, interfaces, variables) via VS Code LSP.', inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } } },
  { name: 'get_document_outline', description: 'Get hierarchical symbol outline of a file via VS Code LSP.', inputSchema: { type: 'object', required: ['filePath'], properties: { filePath: { type: 'string' } } } },
  { name: 'go_to_definition', description: 'Resolve symbol definition location(s) at a file/line/col via VS Code LSP.', inputSchema: { type: 'object', required: ['filePath', 'line'], properties: { filePath: { type: 'string' }, line: { type: 'number' }, col: { type: 'number' } } } },
  { name: 'find_references', description: 'Find all references/call sites of a symbol via VS Code LSP.', inputSchema: { type: 'object', required: ['filePath', 'line'], properties: { filePath: { type: 'string' }, line: { type: 'number' }, col: { type: 'number' }, includeDeclaration: { type: 'boolean' } } } },
  { name: 'get_hover_docs', description: 'Get type signature and JSDoc/TSDoc hover documentation at a file/line/col via VS Code LSP.', inputSchema: { type: 'object', required: ['filePath', 'line'], properties: { filePath: { type: 'string' }, line: { type: 'number' }, col: { type: 'number' } } } },
  { name: 'rename_symbol', description: 'Preview (or apply with apply: true) a workspace-wide LSP symbol rename.', inputSchema: { type: 'object', required: ['filePath', 'line', 'newName'], properties: { filePath: { type: 'string' }, line: { type: 'number' }, col: { type: 'number' }, newName: { type: 'string' }, apply: { type: 'boolean' } } } },
  { name: 'get_file_diff', description: 'Read unified git diff hunks for a file (or full workspace) via VS Code built-in Git API.', inputSchema: { type: 'object', properties: { filePath: { type: 'string' }, staged: { type: 'boolean' } } } },

  // Phase 4 (Round 3): Handoff Checkpoints, Audit Log & Telemetry
  { name: 'save_handoff', description: 'Save a structured cross-agent handoff checkpoint (summary, openFiles, changedFiles, nextSteps).', inputSchema: { type: 'object', required: ['summary'], properties: { id: { type: 'string' }, fromAgent: { type: 'string' }, toAgent: { type: 'string' }, summary: { type: 'string' }, openFiles: { type: 'array', items: { type: 'string' } }, changedFiles: { type: 'array', items: { type: 'string' } }, nextSteps: { type: 'array', items: { type: 'string' } } } } },
  { name: 'load_handoff', description: 'Load a saved cross-agent handoff checkpoint by ID.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'list_handoffs', description: 'List saved cross-agent handoff checkpoints.', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_telemetry', description: 'Read MCP server session telemetry (tool call counts, error count, avg latency, active tasks).', inputSchema: { type: 'object', properties: {} } },
  { name: 'get_audit_log', description: 'Read recent MCP tool invocation audit log entries from mcp-audit.jsonl.', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } } },

  // Phase 5 (Round 3): Debug Adapter & VS Code Tasks
  { name: 'get_debug_state', description: 'Inspect active VS Code debug session, paused stack frames, and breakpoints.', inputSchema: { type: 'object', properties: {} } },
  { name: 'debug_evaluate', description: 'Evaluate an expression in the active VS Code debug session.', inputSchema: { type: 'object', required: ['expression'], properties: { expression: { type: 'string' }, frameId: { type: 'number' } } } },
  { name: 'list_vscode_tasks', description: 'List configured VS Code build/test/lint tasks.', inputSchema: { type: 'object', properties: {} } },
  { name: 'run_vscode_task', description: 'Run a VS Code task by name.', inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },

  // Round 4: PQC Crypto Status, Scoped Tokens, Full Git Ops, Workspace Search & Browser Traces
  { name: 'get_crypto_status', description: 'Inspect live transport TLS version, X25519MLKEM768 PQ key exchange status, ML-KEM-768 / ML-DSA-65 hybrid identity fingerprint, and active PQC sessions.', inputSchema: { type: 'object', properties: {} } },
  { name: 'issue_scoped_token', description: 'Issue a short-lived hybrid Ed25519+ML-DSA-65 signed scoped token (ag:read, ag:chat, ag:diffs, ag:terminal, ag:admin).', inputSchema: { type: 'object', properties: { sub: { type: 'string' }, scopes: { type: 'array', items: { type: 'string' } }, ttlSeconds: { type: 'number' } } } },
  { name: 'git_status', description: 'Get workspace git branch, ahead/behind counts, staged, working tree, and merge changes via vscode.git.', inputSchema: { type: 'object', properties: {} } },
  { name: 'git_log', description: 'Read recent git commits via vscode.git.', inputSchema: { type: 'object', properties: { maxEntries: { type: 'number' } } } },
  { name: 'git_stage_files', description: 'Stage specific file paths in git via vscode.git.', inputSchema: { type: 'object', required: ['files'], properties: { files: { type: 'array', items: { type: 'string' } } } } },
  { name: 'git_unstage_files', description: 'Unstage/revert specific file paths in git via vscode.git.', inputSchema: { type: 'object', required: ['files'], properties: { files: { type: 'array', items: { type: 'string' } } } } },
  { name: 'git_commit', description: 'Commit staged changes via vscode.git (requires confirm: true).', inputSchema: { type: 'object', required: ['message', 'confirm'], properties: { message: { type: 'string' }, confirm: { type: 'boolean' } } } },
  { name: 'find_files', description: 'Find workspace files by glob pattern via VS Code index.', inputSchema: { type: 'object', properties: { glob: { type: 'string' }, exclude: { type: 'string' }, maxResults: { type: 'number' } } } },
  { name: 'search_workspace_text', description: 'Search text or regex across workspace files respecting excludes.', inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, glob: { type: 'string' }, isRegex: { type: 'boolean' }, maxMatches: { type: 'number' } } } },
  { name: 'get_browser_console', description: 'Capture live console logs/errors from an embedded Antigravity browser preview.', inputSchema: { type: 'object', properties: { targetId: { type: 'string' }, errorsOnly: { type: 'boolean' } } } },
  { name: 'get_browser_network', description: 'Capture live network failures and HTTP 4xx/5xx responses from an embedded Antigravity browser preview.', inputSchema: { type: 'object', properties: { targetId: { type: 'string' }, errorsOnly: { type: 'boolean' } } } }
];

// ── Tool Annotations (R2-T2.1), Toolsets (R2-T2.2), Output Schemas (R2-T2.5) ─

const READ_ONLY_ANN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_ANN = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE_ANN = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const READ_ONLY_TOOLS = new Set([
  'ping_bridge', 'get_instances', 'get_all_windows_status', 'get_conversation', 'get_full_transcript',
  'wait_for_completion', 'poll_task', 'list_tasks', 'get_pending_prompts', 'get_changed_files', 'get_file_diff', 'get_branch', 'list_models',
  'get_model_reasoning_levels', 'get_usage', 'list_conversations', 'search_conversations',
  'take_screenshot', 'list_browser_previews', 'get_browser_preview', 'get_snapshot',
  'get_ide_diagnostics', 'get_open_editors', 'list_terminals', 'read_terminal_output', 'get_ide_logs',
  'list_artifacts', 'read_artifact', 'search_artifacts', 'list_brain_media', 'read_brain_image',
  'get_task', 'get_walkthrough', 'get_plan', 'get_antigravity_settings', 'list_customizations',
  'find_symbol', 'get_document_outline', 'go_to_definition', 'find_references', 'get_hover_docs',
  'load_handoff', 'list_handoffs', 'get_telemetry', 'get_audit_log', 'get_debug_state', 'list_vscode_tasks',
  'get_crypto_status', 'git_status', 'git_log', 'find_files', 'search_workspace_text',
  'get_browser_console', 'get_browser_network', 'discover_tools'
]);

const DESTRUCTIVE_TOOLS = new Set([
  'reject_all_changes', 'reject_file_changes', 'reject_hunk', 'revert_to_turn',
  'delete_conversation', 'reset_conversation_state', 'send_terminal_command'
]);

const TOOLSET_MAP = {
  core: new Set([
    'ping_bridge', 'get_instances', 'switch_instance', 'get_all_windows_status',
    'get_conversation', 'send_message', 'wait_for_completion', 'delegate_task',
    'start_task', 'poll_task', 'cancel_task', 'list_tasks',
    'stop_generation', 'get_pending_prompts', 'respond_to_prompt', 'get_usage'
  ]),
  models: new Set(['list_models', 'get_model_reasoning_levels', 'set_model']),
  diffs: new Set([
    'get_changed_files', 'get_file_diff', 'accept_all_changes', 'reject_all_changes', 'accept_file_changes',
    'reject_file_changes', 'accept_hunk', 'reject_hunk', 'undo_diff', 'redo_diff',
    'get_branch', 'switch_branch', 'generate_commit_message',
    'git_status', 'git_log', 'git_stage_files', 'git_unstage_files', 'git_commit'
  ]),
  lsp: new Set([
    'find_symbol', 'get_document_outline', 'go_to_definition', 'find_references', 'get_hover_docs', 'rename_symbol',
    'find_files', 'search_workspace_text'
  ]),
  conversations: new Set([
    'get_full_transcript', 'list_conversations', 'new_conversation', 'switch_conversation',
    'search_conversations', 'archive_conversation', 'pin_conversation', 'delete_conversation',
    'load_older_messages', 'navigate_conversation', 'reset_conversation_state', 'revert_to_turn',
    'broadcast_message', 'interrupt_agent', 'expand_step', 'rate_response'
  ]),
  ide: new Set([
    'click_element', 'upload_file', 'add_file_to_chat', 'add_code_snippet', 'add_terminal_output',
    'open_file_in_ide', 'take_screenshot', 'list_browser_previews', 'get_browser_preview',
    'get_browser_console', 'get_browser_network',
    'get_snapshot', 'get_ide_diagnostics', 'get_open_editors', 'list_terminals',
    'send_terminal_command', 'read_terminal_output', 'get_ide_logs', 'switch_project',
    'get_debug_state', 'debug_evaluate', 'list_vscode_tasks', 'run_vscode_task'
  ]),
  brain: new Set([
    'list_artifacts', 'read_artifact', 'search_artifacts', 'write_scratch_file',
    'list_brain_media', 'read_brain_image', 'get_task', 'get_walkthrough', 'get_plan', 'list_customizations',
    'save_handoff', 'load_handoff', 'list_handoffs', 'get_telemetry', 'get_audit_log'
  ]),
  settings: new Set(['get_antigravity_settings', 'update_antigravity_setting']),
  pqc: new Set(['get_crypto_status', 'issue_scoped_token'])
};

const OUTPUT_SCHEMAS = {
  ping_bridge: { type: 'object', properties: { ok: { type: 'boolean' }, bridgeUrl: { type: 'string' }, instanceCount: { type: 'number' }, isGenerating: { type: 'boolean' }, model: { type: ['string', 'null'] } } },
  get_conversation: { type: 'object', properties: { isGenerating: { type: 'boolean' }, model: { type: ['string', 'null'] }, totalTurns: { type: 'number' }, messages: { type: 'array' }, pendingActions: { type: 'array' }, changedFiles: { type: ['string', 'null'] } } },
  get_usage: { type: 'object', properties: { ok: { type: 'boolean' }, gemini: { type: ['object', 'null'] }, claudeAndGpt: { type: ['object', 'null'] } } },
  get_changed_files: { type: 'object', properties: { ok: { type: 'boolean' }, summary: { type: ['string', 'null'] }, count: { type: 'number' }, files: { type: 'array' } } },
  get_all_windows_status: { type: 'object', properties: { ok: { type: 'boolean' }, activeTargetId: { type: ['string', 'null'] }, windows: { type: 'array' } } },
  get_ide_diagnostics: { type: 'object', properties: { ok: { type: 'boolean' }, totalErrors: { type: 'number' }, totalWarnings: { type: 'number' }, fileCount: { type: 'number' }, files: { type: 'array' } } },
  get_pending_prompts: { type: 'object', properties: { ok: { type: 'boolean' }, count: { type: 'number' }, prompts: { type: 'array' } } }
};

function getToolAnnotations(name) {
  if (DESTRUCTIVE_TOOLS.has(name)) return DESTRUCTIVE_ANN;
  if (READ_ONLY_TOOLS.has(name)) return READ_ONLY_ANN;
  return WRITE_ANN;
}

function getToolToolset(name) {
  for (const [ts, set] of Object.entries(TOOLSET_MAP)) {
    if (set.has(name)) return ts;
  }
  return 'core';
}

const RAW_TOOLSETS = String(process.env.AG_MCP_TOOLSETS || 'all').trim().toLowerCase();
const ACTIVE_TOOLSETS = RAW_TOOLSETS === '' || RAW_TOOLSETS === 'all'
  ? null
  : new Set(RAW_TOOLSETS.split(',').map((s) => s.trim()).filter(Boolean));
const READ_ONLY_MODE = String(process.env.AG_MCP_READ_ONLY || '').toLowerCase() === 'true';
const COMPACT_PROFILE = String(process.env.AG_MCP_PROFILE || 'full').trim().toLowerCase() === 'compact';

function isToolEnabled(name) {
  if (name === 'discover_tools' || name === 'invoke_tool') return true;
  if (READ_ONLY_MODE && !READ_ONLY_TOOLS.has(name)) return false;
  if (!ACTIVE_TOOLSETS) return true;
  return ACTIVE_TOOLSETS.has(getToolToolset(name));
}

const COMPACT_CORE_NAMES = new Set([
  'ping_bridge', 'get_all_windows_status', 'get_conversation', 'send_message', 'delegate_task', 'get_usage'
]);

const META_TOOLS = [
  {
    name: 'discover_tools',
    description: 'Search all 100+ Antigravity Link MCP tools by keyword or category (core, models, diffs, lsp, conversations, ide, brain, settings) and return their names & input schemas.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, category: { type: 'string' } } },
    annotations: READ_ONLY_ANN
  },
  {
    name: 'invoke_tool',
    description: 'Dynamically invoke any Antigravity Link MCP tool discovered via discover_tools.',
    inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, arguments: { type: 'object' } } },
    annotations: WRITE_ANN
  }
];

const ALL_ENRICHED_TOOLS = TOOLS
  .filter((t) => isToolEnabled(t.name))
  .map((t) => ({
    ...t,
    annotations: getToolAnnotations(t.name),
    ...(OUTPUT_SCHEMAS[t.name] ? { outputSchema: OUTPUT_SCHEMAS[t.name] } : {})
  }));

const ENRICHED_TOOLS = COMPACT_PROFILE
  ? [...META_TOOLS, ...ALL_ENRICHED_TOOLS.filter((t) => COMPACT_CORE_NAMES.has(t.name))]
  : ALL_ENRICHED_TOOLS;

// ── Tool handlers ───────────────────────────────────────────────────────────

async function callTool(name, input = {}, progressToken = null, signal = null) {
  // Interactive MCP elicitation confirmation for destructive tools when confirm is not already true
  if (DESTRUCTIVE_TOOLS.has(name) && !input.confirm && clientSupportsElicitation) {
    const elicit = await requestElicitation(`Confirm destructive action "${name}"?`, `Allow ${name}`);
    if (elicit?.action !== 'accept' || elicit?.content?.confirm !== true) {
      return { ok: false, cancelledByUser: true, action: elicit?.action || 'decline' };
    }
    input = { ...input, confirm: true };
  }

  switch (name) {
    case 'ping_bridge': {
      const [ping, instances, meta] = await Promise.all([
        api('/ping'),
        api('/instances').catch(() => ({ instances: [] })),
        api('/debug/snapshot-meta').catch(() => null)
      ]);
      const activeInst = (instances.instances || []).find((i) => i.id === instances.activeTargetId) || null;
      return {
        ok: true,
        bridgeUrl: BASE_URL,
        ping: ping.raw || ping,
        activeTarget: activeInst ? { id: activeInst.id, title: activeInst.title, port: activeInst.port } : null,
        instanceCount: (instances.instances || []).length,
        isGenerating: Boolean(meta?.isGenerating),
        model: meta?.controlsMeta?.model?.text || null,
        usableSnapshot: Boolean(meta?.usable)
      };
    }

    case 'get_instances':
      return api('/instances');

    case 'switch_instance': {
      let targetId = input.targetId;
      if (!targetId && input.title) {
        const list = await api('/instances');
        const q = String(input.title).toLowerCase();
        const found = (list.instances || []).find((i) => String(i.title || '').toLowerCase().includes(q));
        if (!found) throw new Error(`No Antigravity window matching "${input.title}". Available: ${(list.instances || []).map((i) => i.title).join(', ')}`);
        targetId = found.id;
      }
      if (!targetId) throw new Error('Either "targetId" or "title" is required');
      return api('/instance', 'POST', { targetId });
    }

    case 'get_all_windows_status':
      return api('/windows/status', 'GET', null, 30000);

    case 'get_conversation': {
      const snap = await api(withTargetQuery('/snapshot', input.target));
      const limit = typeof input.limit === 'number' ? input.limit : 10;
      return parseConversation(snap, limit);
    }

    case 'get_full_transcript': {
      const params = new URLSearchParams();
      if (input.brainId) params.set('brainId', String(input.brainId));
      if (typeof input.offset === 'number') params.set('offset', String(input.offset));
      if (typeof input.limit === 'number') params.set('limit', String(input.limit));
      const qs = params.toString() ? `?${params.toString()}` : '';
      return api(`/transcript${qs}`);
    }

    case 'send_message': {
      if (!input.message) throw new Error('"message" is required');
      const sendRes = await api('/send', 'POST', {
        message: input.message,
        ...(input.target ? { target: input.target } : {})
      });
      if (input.waitForResponse) {
        await new Promise((r) => setTimeout(r, 800));
        const waitRes = await waitForIdle(input.timeoutSeconds || 120, 1500, false, input.target || '', progressToken, signal);
        return { send: sendRes, response: waitRes };
      }
      return sendRes;
    }

    case 'wait_for_completion':
      return waitForIdle(input.timeoutSeconds || 120, 1500, false, input.target || '', progressToken, signal);

    case 'delegate_task': {
      if (!input.message) throw new Error('"message" is required');
      const t = input.target || '';
      let chosenModel = input.model || '';
      let quotaGuard = null;

      // Quota guardrail check (R3-T4.3)
      if (typeof input.minQuotaPercent === 'number' && input.minQuotaPercent > 0) {
        const usage = parseUsageResponse(await api(withTargetQuery('/usage', t)).catch(() => ({})));
        const isClaude = /claude|opus|sonnet/i.test(chosenModel);
        const bucket = isClaude ? usage.claudeAndGpt : usage.gemini;
        const fiveH = bucket?.fiveHourLeft ? parseInt(bucket.fiveHourLeft, 10) : 100;
        const weekly = bucket?.weeklyLeft ? parseInt(bucket.weeklyLeft, 10) : 100;
        const lowest = Math.min(fiveH, weekly);
        if (lowest < input.minQuotaPercent) {
          if (input.fallbackModel) {
            quotaGuard = { triggered: true, lowestPercent: lowest, switchedTo: input.fallbackModel };
            chosenModel = input.fallbackModel;
          } else {
            return { ok: false, skipped: true, reason: 'quota_below_threshold', lowestPercent: lowest, minQuotaPercent: input.minQuotaPercent, usage };
          }
        }
      }

      if (input.newConversation) {
        await api('/conversations/new', 'POST', t ? { target: t } : {});
        await new Promise((r) => setTimeout(r, 400));
      }
      let modelResult = null;
      if (chosenModel) {
        modelResult = await api('/model', 'POST', {
          model: chosenModel,
          ...(input.reasoningLevel ? { reasoningLevel: input.reasoningLevel } : {}),
          ...(t ? { target: t } : {})
        });
      }
      const sendRes = await api('/send', 'POST', { message: input.message, ...(t ? { target: t } : {}) });
      await new Promise((r) => setTimeout(r, 800));
      const maxWait = typeof input.maxDurationSeconds === 'number'
        ? Math.min(input.timeoutSeconds || input.maxDurationSeconds, input.maxDurationSeconds)
        : (input.timeoutSeconds || 120);
      const waitRes = await waitForIdle(maxWait, 1500, true, t, progressToken, signal, input._onStatusUpdate || null);
      if (waitRes.timedOut && typeof input.maxDurationSeconds === 'number') {
        await api('/interrupt', 'POST', t ? { target: t } : {}).catch(() => {});
      }
      let acceptedChanges = null;
      if (input.autoAcceptChanges && waitRes.completed && (!waitRes.pendingActions || waitRes.pendingActions.length === 0)) {
        acceptedChanges = await api('/changes/accept', 'POST', t ? { target: t } : {}).catch((e) => ({ ok: false, error: e.message }));
      }
      return {
        target: t || 'active',
        ...(quotaGuard ? { quotaGuard } : {}),
        modelSwitch: modelResult,
        send: sendRes,
        ...waitRes,
        ...(acceptedChanges ? { acceptedChanges } : {})
      };
    }

    case 'start_task': {
      if (!input.message) throw new Error('"message" is required');
      const taskId = `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const controller = new AbortController();
      const rec = {
        taskId,
        target: input.target || 'active',
        status: 'running',
        phase: 'starting',
        backgroundStatus: null,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        message: String(input.message).slice(0, 120),
        controller,
        result: null,
        error: null
      };
      asyncTasks.set(taskId, rec);
      // Launch in background without blocking MCP response
      const taskInput = {
        ...input,
        _onStatusUpdate: ({ phase, backgroundStatus }) => {
          rec.phase = phase || rec.phase;
          rec.backgroundStatus = backgroundStatus || null;
          rec.updatedAt = new Date().toISOString();
        }
      };
      callTool('delegate_task', taskInput, null, controller.signal)
        .then((res) => {
          rec.updatedAt = new Date().toISOString();
          rec.result = res;
          if (controller.signal.aborted) { rec.status = 'cancelled'; rec.phase = 'cancelled'; }
          else if (res?.blockedOnPrompt) { rec.status = 'blocked_on_prompt'; rec.phase = 'blocked_on_prompt'; }
          else if (res?.completed) { rec.status = 'completed'; rec.phase = 'completed'; rec.backgroundStatus = null; }
          else { rec.status = 'failed'; rec.phase = res?.timedOut ? 'timed_out' : 'failed'; }
        })
        .catch((err) => {
          rec.updatedAt = new Date().toISOString();
          rec.status = controller.signal.aborted ? 'cancelled' : 'failed';
          rec.phase = rec.status;
          rec.error = String(err?.message || err);
        });
      return { ok: true, taskId, status: 'running', phase: 'starting', target: rec.target };
    }

    case 'poll_task': {
      const rec = asyncTasks.get(String(input.taskId || ''));
      if (!rec) throw new Error(`Task not found: ${input.taskId}`);
      const elapsedMs = Date.now() - Date.parse(rec.startedAt);
      return {
        taskId: rec.taskId,
        target: rec.target,
        status: rec.status,
        phase: rec.phase,
        backgroundStatus: rec.backgroundStatus,
        startedAt: rec.startedAt,
        updatedAt: rec.updatedAt,
        elapsedMs,
        result: rec.result,
        error: rec.error
      };
    }

    case 'cancel_task': {
      const rec = asyncTasks.get(String(input.taskId || ''));
      if (!rec) throw new Error(`Task not found: ${input.taskId}`);
      rec.controller.abort();
      rec.status = 'cancelled';
      rec.updatedAt = new Date().toISOString();
      await api('/interrupt', 'POST', rec.target !== 'active' ? { target: rec.target } : {}).catch(() => {});
      return { ok: true, taskId: rec.taskId, status: 'cancelled' };
    }

    case 'list_tasks':
      return {
        ok: true,
        count: asyncTasks.size,
        tasks: Array.from(asyncTasks.values()).map((r) => ({
          taskId: r.taskId,
          target: r.target,
          status: r.status,
          startedAt: r.startedAt,
          updatedAt: r.updatedAt,
          message: r.message
        }))
      };

    case 'broadcast_message': {
      if (!input.message) throw new Error('"message" is required');
      let targets = Array.isArray(input.targets) && input.targets.length > 0 ? input.targets : null;
      if (!targets) {
        const inst = await api('/instances');
        targets = (inst.instances || []).map((i) => i.id);
      }
      const settled = await Promise.allSettled(targets.map(async (t) => {
        const sendRes = await api('/send', 'POST', { message: input.message, target: t });
        if (input.waitForResponse) {
          await new Promise((r) => setTimeout(r, 800));
          const resp = await waitForIdle(input.timeoutSeconds || 120, 1500, false, t, progressToken);
          return { target: t, ok: true, send: sendRes, response: resp };
        }
        return { target: t, ok: true, send: sendRes };
      }));
      return {
        ok: true,
        count: settled.length,
        results: settled.map((s, idx) => s.status === 'fulfilled' ? s.value : { target: targets[idx], ok: false, error: String(s.reason?.message || s.reason) })
      };
    }

    case 'stop_generation':
      return api('/stop', 'POST');

    case 'interrupt_agent':
      return api('/interrupt', 'POST', input.target ? { target: input.target } : {});

    case 'get_pending_prompts':
      return api(withTargetQuery('/prompts', input.target));

    case 'respond_to_prompt': {
      if (!input.choice) throw new Error('"choice" is required');
      const snap = await api(withTargetQuery('/snapshot', input.target)).catch(() => null);
      let selector = undefined;
      if (snap) {
        const actions = extractPendingActions(snap.html || '');
        const lower = String(input.choice).trim().toLowerCase();
        const hit = actions.find((a) => a.text.toLowerCase() === lower)
          || actions.find((a) => a.text.toLowerCase().includes(lower));
        if (hit?.selector) selector = hit.selector;
      }
      const clickRes = await api('/click', 'POST', {
        text: String(input.choice).trim(),
        tag: 'button',
        ...(selector ? { selector } : {}),
        ...(input.target ? { target: input.target } : {})
      });
      await new Promise((r) => setTimeout(r, 400));
      return { clicked: input.choice, selector: selector || null, result: clickRes };
    }

    case 'expand_step':
      return api('/steps/expand', 'POST', {
        ...(typeof input.index === 'number' ? { index: input.index } : {}),
        ...(input.matchText ? { matchText: input.matchText } : {}),
        ...(input.target ? { target: input.target } : {})
      });

    case 'rate_response':
      if (!input.rating) throw new Error('"rating" is required');
      return api('/rate', 'POST', {
        rating: input.rating,
        ...(typeof input.turnIndex === 'number' ? { turnIndex: input.turnIndex } : {}),
        ...(input.target ? { target: input.target } : {})
      });

    case 'click_element': {
      const body = {};
      if (input.selector) body.selector = input.selector;
      if (input.text) body.text = input.text;
      if (input.tag) body.tag = input.tag;
      if (input.x !== undefined) body.x = input.x;
      if (input.y !== undefined) body.y = input.y;
      if (input.target) body.target = input.target;
      return api('/click', 'POST', body);
    }

    case 'get_changed_files':
      return api(withTargetQuery('/changes', input.target));

    case 'accept_all_changes':
      return api('/changes/accept', 'POST', input.target ? { target: input.target } : {});

    case 'reject_all_changes':
      return api('/changes/reject', 'POST', input.target ? { target: input.target } : {});

    case 'accept_file_changes':
      return api('/changes/accept-file', 'POST', input.filePath ? { filePath: input.filePath } : {});

    case 'reject_file_changes':
      return api('/changes/reject-file', 'POST', input.filePath ? { filePath: input.filePath } : {});

    case 'accept_hunk':
      return api('/changes/accept-hunk', 'POST', input.filePath ? { filePath: input.filePath } : {});

    case 'reject_hunk':
      return api('/changes/reject-hunk', 'POST', input.filePath ? { filePath: input.filePath } : {});

    case 'undo_diff':
      return api('/changes/undo', 'POST', {});

    case 'redo_diff':
      return api('/changes/redo', 'POST', {});

    case 'get_branch':
      return api(withTargetQuery('/git/branch', input.target));

    case 'switch_branch':
      if (!input.branch) throw new Error('"branch" is required');
      return api('/git/branch', 'POST', { branch: input.branch, ...(input.target ? { target: input.target } : {}) });

    case 'switch_project':
      if (!input.project) throw new Error('"project" is required');
      return api('/project', 'POST', { project: input.project, ...(input.target ? { target: input.target } : {}) });

    case 'generate_commit_message':
      return api('/git/commit-message', 'POST', {});

    case 'revert_to_turn':
      return api('/conversation/revert', 'POST', {
        confirm: Boolean(input.confirm),
        ...(typeof input.turnIndex === 'number' ? { turnIndex: input.turnIndex } : {}),
        ...(input.target ? { target: input.target } : {})
      });

    case 'list_models':
      return api(withTargetQuery('/models', input.target));

    case 'get_model_reasoning_levels': {
      if (!input.model) throw new Error('"model" is required');
      const ep = withTargetQuery(`/models/levels?model=${encodeURIComponent(input.model)}`, input.target);
      return api(ep);
    }

    case 'set_model':
      if (!input.model) throw new Error('"model" is required');
      return api('/model', 'POST', {
        model: input.model,
        ...(input.reasoningLevel ? { reasoningLevel: input.reasoningLevel } : {}),
        ...(input.target ? { target: input.target } : {})
      });

    case 'get_usage':
      return parseUsageResponse(await api(withTargetQuery('/usage', input.target)));

    case 'list_conversations':
      return api(withTargetQuery('/conversations', input.target));

    case 'new_conversation':
      return api('/conversations/new', 'POST', input.target ? { target: input.target } : {});

    case 'switch_conversation':
      if (!input.title) throw new Error('"title" is required');
      return api('/conversations/switch', 'POST', { title: input.title, ...(input.target ? { target: input.target } : {}) });

    case 'search_conversations':
      if (!input.query) throw new Error('"query" is required');
      return api('/conversations/search', 'POST', { query: input.query, ...(input.target ? { target: input.target } : {}) });

    case 'archive_conversation':
      if (!input.title) throw new Error('"title" is required');
      return api('/conversations/archive', 'POST', { title: input.title, ...(input.target ? { target: input.target } : {}) });

    case 'pin_conversation':
      if (!input.title) throw new Error('"title" is required');
      return api('/conversations/pin', 'POST', { title: input.title, ...(input.target ? { target: input.target } : {}) });

    case 'delete_conversation':
      if (!input.title) throw new Error('"title" is required');
      return api('/conversations/delete', 'POST', { title: input.title, confirm: Boolean(input.confirm), ...(input.target ? { target: input.target } : {}) });

    case 'load_older_messages':
      return api('/conversations/load-older', 'POST', input.target ? { target: input.target } : {});

    case 'navigate_conversation':
      return api('/conversations/navigate', 'POST', { direction: input.direction });

    case 'reset_conversation_state':
      return api('/conversations/reset', 'POST', { confirm: Boolean(input.confirm) });

    case 'upload_file': {
      if (!input.filePath) throw new Error('"filePath" is required');
      const absPath = path.resolve(String(input.filePath));
      if (!fs.existsSync(absPath)) throw new Error(`File not found: ${absPath}`);
      const content = fs.readFileSync(absPath).toString('base64');
      return api('/upload', 'POST', { name: path.basename(absPath), content }, 30000);
    }

    case 'add_file_to_chat':
      if (!input.filePath) throw new Error('"filePath" is required');
      return api('/context/file', 'POST', { filePath: input.filePath });

    case 'add_code_snippet':
      if (!input.filePath || typeof input.startLine !== 'number') throw new Error('"filePath" and "startLine" are required');
      return api('/context/snippet', 'POST', {
        filePath: input.filePath,
        startLine: input.startLine,
        ...(typeof input.endLine === 'number' ? { endLine: input.endLine } : {}),
        ...(input.comment ? { comment: input.comment } : {})
      });

    case 'add_terminal_output':
      return api('/context/terminal', 'POST', {});

    case 'open_file_in_ide':
      if (!input.filePath) throw new Error('"filePath" is required');
      return api('/editor/open', 'POST', {
        filePath: input.filePath,
        ...(typeof input.line === 'number' ? { line: input.line } : {}),
        ...(typeof input.column === 'number' ? { column: input.column } : {})
      });

    case 'take_screenshot': {
      const params = new URLSearchParams();
      if (input.fullPage) params.set('fullPage', 'true');
      if (input.region) params.set('region', String(input.region));
      if (input.target) params.set('target', String(input.target));
      const qs = params.toString() ? `?${params.toString()}` : '';
      const shot = await api(`/screenshot${qs}`, 'GET', null, 30000);
      if (!shot?.ok || !shot?.data) throw new Error(shot?.error || 'Screenshot capture failed');
      return {
        __mcpContent: [
          { type: 'image', data: shot.data, mimeType: shot.mimeType || 'image/png' },
          { type: 'text', text: JSON.stringify({ region: shot.region || 'window', width: shot.width || null, height: shot.height || null, target: shot.target || null }) }
        ]
      };
    }

    case 'list_browser_previews':
      return api('/browser/targets');

    case 'get_browser_preview': {
      const params = new URLSearchParams();
      if (input.targetId) params.set('targetId', String(input.targetId));
      if (input.includeScreenshot) params.set('includeScreenshot', 'true');
      const qs = params.toString() ? `?${params.toString()}` : '';
      const info = await api(`/browser/preview${qs}`, 'GET', null, 30000);
      if (input.includeScreenshot && info?.screenshot?.ok && info?.screenshot?.data) {
        const { screenshot, ...rest } = info;
        return {
          __mcpContent: [
            { type: 'image', data: screenshot.data, mimeType: screenshot.mimeType || 'image/png' },
            { type: 'text', text: JSON.stringify(rest, null, 2) }
          ]
        };
      }
      return info;
    }

    case 'get_snapshot': {
      const snap = await api(withTargetQuery('/snapshot', input.target));
      const out = {
        isGenerating: Boolean(snap?.isGenerating),
        controlsMeta: snap?.controlsMeta || null,
        surfaceSignals: snap?.surfaceSignals || null,
        htmlLength: String(snap?.html || '').length,
        cssLength: String(snap?.css || '').length
      };
      if (input.includeHtml) out.html = snap.html;
      if (input.includeCss) out.css = snap.css;
      return out;
    }

    case 'get_ide_diagnostics': {
      const params = new URLSearchParams();
      if (input.severity) params.set('severity', String(input.severity));
      if (input.file) params.set('file', String(input.file));
      const qs = params.toString() ? `?${params.toString()}` : '';
      return api(`/ide/diagnostics${qs}`);
    }

    case 'get_open_editors':
      return api('/ide/editors');

    case 'list_terminals':
      return api('/ide/terminals');

    case 'send_terminal_command':
      if (!input.text) throw new Error('"text" is required');
      return api('/ide/terminals/send', 'POST', {
        text: input.text,
        ...(input.name ? { name: input.name } : {}),
        ...(input.execute !== undefined ? { execute: Boolean(input.execute) } : {})
      });

    case 'read_terminal_output': {
      const params = new URLSearchParams();
      if (input.name) params.set('name', String(input.name));
      if (typeof input.lines === 'number') params.set('lines', String(input.lines));
      if (input.rawAnsi) params.set('rawAnsi', 'true');
      const qs = params.toString() ? `?${params.toString()}` : '';
      return api(`/ide/terminals/output${qs}`);
    }

    case 'get_ide_logs': {
      const qs = typeof input.lines === 'number' ? `?lines=${input.lines}` : '';
      return api(`/ide/logs${qs}`);
    }

    case 'list_artifacts': {
      const qs = input.brainId ? `?brainId=${encodeURIComponent(input.brainId)}` : '';
      return api(`/artifacts${qs}`);
    }

    case 'read_artifact': {
      if (!input.name) throw new Error('"name" is required');
      const qs = input.brainId ? `?brainId=${encodeURIComponent(input.brainId)}` : '';
      return api(`/artifacts/${encodeURIComponent(input.name)}${qs}`);
    }

    case 'search_artifacts':
      if (!input.query) throw new Error('"query" is required');
      return api('/artifacts/search', 'POST', {
        query: input.query,
        ...(typeof input.maxBrains === 'number' ? { maxBrains: input.maxBrains } : {})
      });

    case 'write_scratch_file':
      if (!input.filename || typeof input.content !== 'string') throw new Error('"filename" and "content" are required');
      return api('/artifacts/scratch', 'POST', {
        filename: input.filename,
        content: input.content,
        ...(input.brainId ? { brainId: input.brainId } : {})
      });

    case 'list_brain_media': {
      const qs = input.brainId ? `?brainId=${encodeURIComponent(input.brainId)}` : '';
      return api(`/artifacts/media${qs}`);
    }

    case 'read_brain_image': {
      if (!input.name) throw new Error('"name" is required');
      const qs = input.brainId ? `?brainId=${encodeURIComponent(input.brainId)}` : '';
      const img = await api(`/artifacts/media/${encodeURIComponent(input.name)}${qs}`);
      if (!img?.ok || !img?.data) throw new Error(img?.error || 'Failed to read brain image');
      return { __mcpContent: [{ type: 'image', data: img.data, mimeType: img.mimeType || 'image/png' }] };
    }

    case 'get_task':
      return api('/task');

    case 'get_walkthrough':
      return api('/walkthrough');

    case 'get_plan':
      return api('/plan');

    case 'get_antigravity_settings':
      return api('/ide/settings');

    case 'update_antigravity_setting':
      if (!input.key) throw new Error('"key" is required');
      return api('/ide/settings', 'POST', { key: input.key, value: input.value });

    case 'list_customizations':
      return api('/customizations');

    // Phase 2 (Round 3): LSP & Git Diff
    case 'find_symbol':
      if (!input.query) throw new Error('"query" is required');
      return api(`/lsp/symbols?query=${encodeURIComponent(input.query)}`);

    case 'get_document_outline':
      if (!input.filePath) throw new Error('"filePath" is required');
      return api(`/lsp/outline?filePath=${encodeURIComponent(input.filePath)}`);

    case 'go_to_definition':
      if (!input.filePath || typeof input.line !== 'number') throw new Error('"filePath" and "line" are required');
      return api(`/lsp/definition?filePath=${encodeURIComponent(input.filePath)}&line=${input.line}&col=${input.col || 1}`);

    case 'find_references':
      if (!input.filePath || typeof input.line !== 'number') throw new Error('"filePath" and "line" are required');
      return api(`/lsp/references?filePath=${encodeURIComponent(input.filePath)}&line=${input.line}&col=${input.col || 1}&includeDeclaration=${input.includeDeclaration !== false}`);

    case 'get_hover_docs':
      if (!input.filePath || typeof input.line !== 'number') throw new Error('"filePath" and "line" are required');
      return api(`/lsp/hover?filePath=${encodeURIComponent(input.filePath)}&line=${input.line}&col=${input.col || 1}`);

    case 'rename_symbol':
      if (!input.filePath || typeof input.line !== 'number' || !input.newName) throw new Error('"filePath", "line", and "newName" are required');
      return api('/lsp/rename', 'POST', { filePath: input.filePath, line: input.line, col: input.col || 1, newName: input.newName, apply: Boolean(input.apply) });

    case 'get_file_diff': {
      const params = new URLSearchParams();
      if (input.filePath) params.set('filePath', String(input.filePath));
      if (input.staged) params.set('staged', 'true');
      const qs = params.toString() ? `?${params.toString()}` : '';
      return api(`/git/diff${qs}`);
    }

    // Phase 4 (Round 3): Handoffs, Audit & Telemetry
    case 'save_handoff':
      if (!input.summary) throw new Error('"summary" is required');
      return api('/handoffs', 'POST', input);

    case 'load_handoff':
      if (!input.id) throw new Error('"id" is required');
      return api(`/handoffs/${encodeURIComponent(input.id)}`);

    case 'list_handoffs':
      return api('/handoffs');

    case 'get_telemetry':
      return {
        ok: true,
        ...telemetry,
        avgLatencyMs: telemetry.totalCalls > 0 ? Math.round(telemetry.totalDurationMs / telemetry.totalCalls) : 0,
        activeAsyncTasks: Array.from(asyncTasks.values()).filter((t) => t.status === 'running').length
      };

    case 'get_audit_log': {
      const qs = typeof input.limit === 'number' ? `?limit=${input.limit}` : '';
      return api(`/audit${qs}`);
    }

    // Phase 5 (Round 3): Debug Adapter & VS Code Tasks
    case 'get_debug_state':
      return api('/ide/debug');

    case 'debug_evaluate':
      if (!input.expression) throw new Error('"expression" is required');
      return api('/ide/debug/evaluate', 'POST', { expression: input.expression, ...(typeof input.frameId === 'number' ? { frameId: input.frameId } : {}) });

    case 'list_vscode_tasks':
      return api('/ide/tasks');

    case 'run_vscode_task':
      if (!input.name) throw new Error('"name" is required');
      return api('/ide/tasks/run', 'POST', { name: input.name });

    // Round 4: Meta-Tools, PQC Crypto Status, Scoped Tokens, Git Ops, Workspace Search & Browser Traces
    case 'discover_tools': {
      const q = String(input.query || '').trim().toLowerCase();
      const cat = String(input.category || '').trim().toLowerCase();
      const matched = ALL_ENRICHED_TOOLS.filter((t) => {
        if (cat && getToolToolset(t.name) !== cat) return false;
        if (q && !t.name.toLowerCase().includes(q) && !t.description.toLowerCase().includes(q)) return false;
        return true;
      });
      return {
        ok: true,
        totalAvailable: ALL_ENRICHED_TOOLS.length,
        count: matched.length,
        tools: matched.slice(0, 25).map((t) => ({ name: t.name, toolset: getToolToolset(t.name), description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }))
      };
    }

    case 'invoke_tool': {
      if (!input.name) throw new Error('"name" is required');
      if (input.name === 'invoke_tool') throw new Error('Recursive invoke_tool is not allowed');
      if (!isToolEnabled(input.name)) throw new Error(`Tool "${input.name}" is disabled by current policy/toolset.`);
      return callTool(input.name, input.arguments || {}, progressToken, signal);
    }

    case 'get_crypto_status':
      return api('/security/crypto-status');

    case 'issue_scoped_token':
      return api('/pqc/token', 'POST', input);

    case 'git_status':
      return api('/git/status');

    case 'git_log': {
      const qs = typeof input.maxEntries === 'number' ? `?maxEntries=${input.maxEntries}` : '';
      return api(`/git/log${qs}`);
    }

    case 'git_stage_files':
      if (!Array.isArray(input.files) || input.files.length === 0) throw new Error('"files" array is required');
      return api('/git/stage', 'POST', { files: input.files });

    case 'git_unstage_files':
      if (!Array.isArray(input.files) || input.files.length === 0) throw new Error('"files" array is required');
      return api('/git/unstage', 'POST', { files: input.files });

    case 'git_commit':
      if (!input.message) throw new Error('"message" is required');
      return api('/git/commit', 'POST', { message: input.message, confirm: Boolean(input.confirm) });

    case 'find_files': {
      const params = new URLSearchParams();
      if (input.glob) params.set('glob', String(input.glob));
      if (input.exclude) params.set('exclude', String(input.exclude));
      if (typeof input.maxResults === 'number') params.set('maxResults', String(input.maxResults));
      const qs = params.toString() ? `?${params.toString()}` : '';
      return api(`/workspace/files${qs}`);
    }

    case 'search_workspace_text':
      if (!input.query) throw new Error('"query" is required');
      return api('/workspace/search', 'POST', {
        query: input.query,
        ...(input.glob ? { glob: input.glob } : {}),
        ...(input.isRegex ? { isRegex: true } : {}),
        ...(typeof input.maxMatches === 'number' ? { maxMatches: input.maxMatches } : {})
      });

    case 'get_browser_console': {
      const params = new URLSearchParams();
      if (input.targetId) params.set('targetId', String(input.targetId));
      if (input.errorsOnly) params.set('errorsOnly', 'true');
      const qs = params.toString() ? `?${params.toString()}` : '';
      return api(`/browser/console${qs}`);
    }

    case 'get_browser_network': {
      const params = new URLSearchParams();
      if (input.targetId) params.set('targetId', String(input.targetId));
      if (input.errorsOnly !== undefined) params.set('errorsOnly', String(Boolean(input.errorsOnly)));
      const qs = params.toString() ? `?${params.toString()}` : '';
      return api(`/browser/network${qs}`);
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ── MCP JSON-RPC handler ────────────────────────────────────────────────────

let negotiatedProtocolVersion = '2024-11-05';

async function handleRequest(msg) {
  const id = msg.id ?? null;

  // Handle client responses to server-initiated requests (e.g. elicitation/create)
  if (!msg.method && msg.id !== undefined && pendingClientRequests.has(msg.id)) {
    const resolver = pendingClientRequests.get(msg.id);
    pendingClientRequests.delete(msg.id);
    resolver(msg);
    return null;
  }

  // Handle client cancellation notifications (R3-T3.1)
  if (msg.method === 'notifications/cancelled') {
    const reqId = msg.params?.requestId;
    const ctrl = inFlightRequests.get(reqId);
    if (ctrl) ctrl.abort();
    return null;
  }

  if (msg.method && msg.method.startsWith('notifications/')) {
    return null;
  }

  try {
    // Support per-request _meta.protocolVersion (MCP 2026-07-28 stateless mode)
    if (msg.params?._meta?.protocolVersion) {
      negotiatedProtocolVersion = String(msg.params._meta.protocolVersion);
    }

    if (msg.method === 'server/discover') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersions: ['2026-07-28', '2025-06-18', '2025-03-26', '2024-11-05'],
          serverInfo: { name: 'antigravity-link', version: SERVER_VERSION },
          capabilities: {
            tools: {},
            resources: { subscribe: true, listChanged: false },
            prompts: { listChanged: false },
            logging: {}
          },
          profile: COMPACT_PROFILE ? 'compact' : 'full',
          readOnlyMode: READ_ONLY_MODE,
          toolCount: ENRICHED_TOOLS.length,
          totalTools: ALL_ENRICHED_TOOLS.length,
          pqTlsGroups: PQ_TLS_GROUPS
        }
      };
    }

    if (msg.method === 'initialize') {
      negotiatedProtocolVersion = msg.params?.protocolVersion || '2024-11-05';
      clientSupportsElicitation = Boolean(msg.params?.capabilities?.elicitation);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedProtocolVersion,
          capabilities: {
            tools: {},
            resources: { subscribe: true, listChanged: false },
            prompts: { listChanged: false },
            logging: {}
          },
          serverInfo: { name: 'antigravity-link', version: SERVER_VERSION }
        }
      };
    }

    if (msg.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (msg.method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: STATIC_RESOURCES } };
    }

    if (msg.method === 'resources/templates/list') {
      return { jsonrpc: '2.0', id, result: { resourceTemplates: RESOURCE_TEMPLATES } };
    }

    if (msg.method === 'resources/read') {
      const uri = msg.params?.uri;
      if (!uri) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing resource uri' } };
      const result = await readResource(uri);
      return { jsonrpc: '2.0', id, result };
    }

    if (msg.method === 'resources/subscribe') {
      const uri = msg.params?.uri;
      if (!uri) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing resource uri' } };
      subscribedUris.add(uri);
      ensureBridgeWs();
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (msg.method === 'resources/unsubscribe') {
      const uri = msg.params?.uri;
      if (uri) subscribedUris.delete(uri);
      if (subscribedUris.size === 0) closeBridgeWs();
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (msg.method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: PROMPTS } };
    }

    if (msg.method === 'prompts/get') {
      const name = msg.params?.name;
      if (!name) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing prompt name' } };
      const result = getPrompt(name, msg.params?.arguments || {});
      return { jsonrpc: '2.0', id, result };
    }

    if (msg.method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: ENRICHED_TOOLS } };
    }

    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const input = msg.params?.arguments || {};
      const progressToken = msg.params?._meta?.progressToken ?? null;
      if (!isToolEnabled(name)) {
        const reason = READ_ONLY_MODE && !READ_ONLY_TOOLS.has(name)
          ? `Tool "${name}" is blocked because AG_MCP_READ_ONLY=true.`
          : `Tool "${name}" is disabled by AG_MCP_TOOLSETS=${RAW_TOOLSETS} (requires toolset "${getToolToolset(name)}").`;
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: reason }], isError: true }
        };
      }
      const controller = new AbortController();
      if (id !== null) inFlightRequests.set(id, controller);
      const t0 = Date.now();
      try {
        const result = await callTool(name, input, progressToken, controller.signal);
        recordAudit(name, input.target, true, Date.now() - t0);
        if (result && Array.isArray(result.__mcpContent)) {
          return { jsonrpc: '2.0', id, result: { content: result.__mcpContent } };
        }
        const includeStructured = negotiatedProtocolVersion >= '2025-06-18' && result && typeof result === 'object' && !Array.isArray(result);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            ...(includeStructured ? { structuredContent: result } : {})
          }
        };
      } catch (toolErr) {
        const errMsg = String(toolErr.message || toolErr);
        recordAudit(name, input.target, false, Date.now() - t0, errMsg);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: errMsg }],
            isError: true
          }
        };
      } finally {
        if (id !== null) inFlightRequests.delete(id);
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${msg.method}` }
    };
  } catch (e) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: String(e.message || e) }
    };
  }
}

// ── Stdio transport ─────────────────────────────────────────────────────────

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    emit({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const resp = await handleRequest(msg);
  if (resp !== null) emit(resp);
});
