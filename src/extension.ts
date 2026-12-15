import * as vscode from 'vscode';
import { AntigravityServer } from './server/index';
import { getActiveCascadeIdFromLs } from './services/ls-discovery';
import { IdeBridgeCallbacks } from './types';
import qrcode from 'qrcode';
import os from 'os';
import path from 'path';

let server: AntigravityServer | null = null;
let outputChannel: vscode.OutputChannel;
let statusBarItem: vscode.StatusBarItem;

// Global Context
let globalContext: vscode.ExtensionContext;

// Per-terminal output ring buffer (populated via VS Code Shell Integration API)
const MAX_TERM_BUFFER_BYTES = 64 * 1024;
const terminalBuffers = new WeakMap<vscode.Terminal, string>();
const stripAnsi = (s: string) => s.replace(/\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*\x07/g, '');

function appendTerminalOutput(term: vscode.Terminal, chunk: string) {
    const prev = terminalBuffers.get(term) || '';
    let next = prev + chunk;
    if (next.length > MAX_TERM_BUFFER_BYTES) {
        next = next.slice(-MAX_TERM_BUFFER_BYTES);
    }
    terminalBuffers.set(term, next);
}

export async function activate(context: vscode.ExtensionContext) {
    globalContext = context;
    outputChannel = vscode.window.createOutputChannel("Antigravity Link");
    outputChannel.appendLine("🚀 Antigravity Link: Activating...");

    // Capture integrated terminal command output via VS Code Shell Integration API (1.93+)
    try {
        const winAny = vscode.window as any;
        if (typeof winAny.onDidStartTerminalShellExecution === 'function') {
            context.subscriptions.push(
                winAny.onDidStartTerminalShellExecution(async (e: any) => {
                    try {
                        const term: vscode.Terminal = e.terminal;
                        const cmdLine = e.execution?.commandLine?.value;
                        if (cmdLine) appendTerminalOutput(term, `\n$ ${cmdLine}\n`);
                        const stream = e.execution?.read?.();
                        if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
                            for await (const data of stream) {
                                appendTerminalOutput(term, String(data));
                            }
                        }
                    } catch { /* best-effort stream capture */ }
                })
            );
        }
        context.subscriptions.push(
            vscode.window.onDidCloseTerminal((t) => { terminalBuffers.delete(t); })
        );
    } catch { /* shell integration optional */ }

    // Status Bar Item
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.command = "antigravity-link.showQR";
    context.subscriptions.push(statusBarItem);

    // Register Commands
    context.subscriptions.push(
        vscode.commands.registerCommand('antigravity-link.start', async () => {
            await startServer(context);
        }),
        vscode.commands.registerCommand('antigravity-link.stop', async () => {
            await stopServer();
        }),
        vscode.commands.registerCommand('antigravity-link.showQR', async () => {
            await showQR();
        }),
        vscode.commands.registerCommand('antigravity-link.rotateToken', async () => {
            if (!server) {
                vscode.window.showWarningMessage('Antigravity Link server is not running.');
                return;
            }
            const newTok = server.rotateToken();
            outputChannel.appendLine(`🔑 Auth token rotated. New URL: ${server.secureUrl || server.localUrl}`);
            vscode.window.showInformationMessage('Antigravity Link token rotated. Re-scan QR code on mobile.');
            if (newTok) await showQR();
        }),
        vscode.commands.registerCommand('antigravity-link.selectNetworkInterface', async () => {
            const interfaces = os.networkInterfaces();
            const candidates: { label: string; addr: string }[] = [];
            for (const [name, addrs] of Object.entries(interfaces)) {
                for (const addr of addrs || []) {
                    if (!addr.internal && addr.family === 'IPv4') {
                        candidates.push({ label: `${name} — ${addr.address}`, addr: addr.address });
                    }
                }
            }
            if (candidates.length === 0) {
                vscode.window.showWarningMessage('No external IPv4 interfaces found.');
                return;
            }
            const pick = await vscode.window.showQuickPick(candidates.map(c => ({ label: c.addr, description: c.label })), {
                placeHolder: 'Select the network interface to advertise in the QR code'
            });
            if (pick) {
                await vscode.workspace.getConfiguration('antigravityLink').update('preferredHost', pick.label, vscode.ConfigurationTarget.Global);
                vscode.window.showInformationMessage(`Network interface set to ${pick.label}. Restart the server to apply.`);
            }
        })
    );

    // Check Auto-Start (Legacy feature)
    const config = vscode.workspace.getConfiguration('antigravityLink');
    if (config.get('autoStart', false)) {
        await startServer(context);
    } else {
        updateStatusBar(false);
    }
}

async function startServer(context: vscode.ExtensionContext) {
    if (server) {
        vscode.window.showInformationMessage("Antigravity Link server is already running.");
        return;
    }

    const config = vscode.workspace.getConfiguration('antigravityLink');
    const port = config.get<number>('port', 3000);
    const useHttps = config.get<boolean>('useHttps', true);
    const preferredHost = config.get<string>('preferredHost', '').trim();
    const ephemeralToken = config.get<boolean>('ephemeralToken', false);
    const bindAddress = config.get<string>('bindAddress', '0.0.0.0').trim();
    const tlsMinVersion = config.get<string>('tlsMinVersion', 'TLSv1.3').trim();
    const requirePqc = config.get<boolean>('requirePqc', false);
    const strictWorkbenchOnly = config.get<boolean>('strictWorkbenchOnly', true);
    const includeFallbackTargets = config.get<boolean>('includeFallbackTargets', false);
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    process.env.AG_STRICT_WORKBENCH_ONLY = strictWorkbenchOnly ? 'true' : 'false';
    process.env.AG_INCLUDE_FALLBACK_TARGETS = includeFallbackTargets ? 'true' : 'false';

    // Create primary send function using VS Code commands (more reliable than CDP DOM injection)
    const primarySendFn = async (message: string): Promise<boolean> => {
        try {
            // Try sendTextToChat first, then sendPromptToAgentPanel as secondary
            await vscode.commands.executeCommand('antigravity.sendTextToChat', message);
            return true;
        } catch {
            try {
                await vscode.commands.executeCommand('antigravity.sendPromptToAgentPanel', message);
                return true;
            } catch {
                return false;
            }
        }
    };

    // Resolve the active cascade ID. Try the VS Code getDiagnostics command first
    // (fastest — returns googleAgentId which maps to cascadeId), then fall back to
    // querying the LS RPC directly via GetAllCascadeTrajectories.
    const getActiveCascadeIdFn = async (): Promise<string> => {
        try {
            const raw = await vscode.commands.executeCommand<string>('antigravity.getDiagnostics');
            if (raw && typeof raw === 'string') {
                const diag = JSON.parse(raw);
                const id: string = diag?.recentTrajectories?.[0]?.googleAgentId ?? '';
                if (id) return id;
            }
        } catch { /* fall through */ }
        return getActiveCascadeIdFromLs();
    };

    const ALLOWED_AG_SETTINGS = new Set([
        'autoAcceptOnChat',
        'autoOpenFiles',
        'enableInlineDiff',
        'enableComments',
        'defaultGroupByNone',
        'hideWelcomePrefix'
    ]);

    const ideBridge: IdeBridgeCallbacks = {
        runCommand: async (command: string, ...args: any[]): Promise<boolean> => {
            try {
                await vscode.commands.executeCommand(command, ...args);
                return true;
            } catch {
                return false;
            }
        },
        openFile: async (filePath: string, line?: number, column?: number): Promise<boolean> => {
            try {
                const uri = vscode.Uri.file(filePath);
                const doc = await vscode.workspace.openTextDocument(uri);
                const editor = await vscode.window.showTextDocument(doc, { preview: false });
                if (typeof line === 'number' && line >= 1) {
                    const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0, (column || 1) - 1));
                    editor.selection = new vscode.Selection(pos, pos);
                    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
                }
                return true;
            } catch {
                return false;
            }
        },
        addFileToChat: async (filePath: string): Promise<boolean> => {
            try {
                const uri = vscode.Uri.file(filePath);
                await vscode.commands.executeCommand('antigravity.addFileToChat', uri);
                return true;
            } catch {
                return false;
            }
        },
        addCodeSnippet: async (filePath: string, startLine: number, endLine: number, comment?: string): Promise<boolean> => {
            try {
                const uri = vscode.Uri.file(filePath);
                const doc = await vscode.workspace.openTextDocument(uri);
                const editor = await vscode.window.showTextDocument(doc, { preview: false });
                const sLine = Math.max(0, Math.min(startLine - 1, doc.lineCount - 1));
                const eLine = Math.max(sLine, Math.min((endLine || startLine) - 1, doc.lineCount - 1));
                const range = new vscode.Range(sLine, 0, eLine, doc.lineAt(eLine).text.length);
                editor.selection = new vscode.Selection(range.start, range.end);
                editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
                const cmd = comment ? 'antigravity.createComment' : 'antigravity.insertSnippet';
                await vscode.commands.executeCommand(cmd);
                return true;
            } catch {
                return false;
            }
        },
        getDiagnostics: async (severity = 'all', fileFilter = ''): Promise<any> => {
            const sevNames = ['error', 'warning', 'information', 'hint'];
            const all = vscode.languages.getDiagnostics();
            const wantedSev = String(severity || 'all').toLowerCase();
            const filterLower = String(fileFilter || '').toLowerCase();
            let totalErrors = 0;
            let totalWarnings = 0;
            const files: any[] = [];
            for (const [uri, diags] of all) {
                if (!diags || diags.length === 0) continue;
                const fsPath = uri.fsPath;
                if (filterLower && !fsPath.toLowerCase().includes(filterLower)) continue;
                const mapped = diags
                    .filter(d => {
                        const name = sevNames[d.severity] || 'info';
                        if (d.severity === vscode.DiagnosticSeverity.Error) totalErrors++;
                        if (d.severity === vscode.DiagnosticSeverity.Warning) totalWarnings++;
                        if (wantedSev === 'all') return true;
                        if (wantedSev === 'error') return name === 'error';
                        if (wantedSev === 'warning') return name === 'error' || name === 'warning';
                        return name === wantedSev;
                    })
                    .slice(0, 50)
                    .map(d => ({
                        line: d.range.start.line + 1,
                        col: d.range.start.character + 1,
                        severity: sevNames[d.severity] || 'info',
                        source: d.source || '',
                        code: typeof d.code === 'object' ? String(d.code.value) : (d.code !== undefined ? String(d.code) : ''),
                        message: d.message
                    }));
                if (mapped.length > 0) files.push({ path: fsPath, diagnostics: mapped });
            }
            return { ok: true, totalErrors, totalWarnings, fileCount: files.length, files: files.slice(0, 40) };
        },
        getOpenEditors: async (): Promise<any> => {
            const active = vscode.window.activeTextEditor;
            const tabs: any[] = [];
            for (const group of vscode.window.tabGroups.all) {
                for (const tab of group.tabs) {
                    const input: any = tab.input;
                    const uri = input?.uri?.fsPath || input?.modified?.fsPath || null;
                    tabs.push({
                        label: tab.label,
                        path: uri,
                        isActive: tab.isActive,
                        isDirty: tab.isDirty,
                        viewColumn: group.viewColumn
                    });
                }
            }
            return {
                ok: true,
                activeEditor: active ? {
                    path: active.document.uri.fsPath,
                    languageId: active.document.languageId,
                    line: active.selection.active.line + 1,
                    col: active.selection.active.character + 1,
                    isDirty: active.document.isDirty
                } : null,
                tabs
            };
        },
        listTerminals: async (): Promise<any> => {
            const active = vscode.window.activeTerminal;
            return {
                ok: true,
                terminals: vscode.window.terminals.map((t, idx) => ({
                    index: idx,
                    name: t.name,
                    isActive: t === active
                }))
            };
        },
        sendTerminalCommand: async (text: string, name?: string, execute = true): Promise<any> => {
            const DANGEROUS_PATTERNS = [
                /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(?:\s|$|\*)/i,
                /\bmkfs(?:\.[a-z0-9]+)?\b/i,
                /\bdd\s+if=/i,
                /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/
            ];
            if (DANGEROUS_PATTERNS.some(p => p.test(text))) {
                return { ok: false, error: 'Command blocked by terminal safety denylist' };
            }
            const lower = String(name || '').toLowerCase();
            const target = lower
                ? vscode.window.terminals.find(t => t.name.toLowerCase().includes(lower))
                : (vscode.window.activeTerminal || vscode.window.terminals[0]);
            const term = target || vscode.window.createTerminal(name || 'Antigravity Link');
            term.show(true);
            term.sendText(text, execute);
            return { ok: true, terminal: term.name, executed: execute };
        },
        readTerminalOutput: async (name?: string, lines = 100, rawAnsi = false): Promise<any> => {
            const lower = String(name || '').toLowerCase();
            const term = lower
                ? vscode.window.terminals.find(t => t.name.toLowerCase().includes(lower))
                : (vscode.window.activeTerminal || vscode.window.terminals[0]);
            if (!term) return { ok: false, reason: 'no_terminal_found', terminals: [] };
            const raw = terminalBuffers.get(term) || '';
            const cleaned = rawAnsi ? raw : stripAnsi(raw);
            const maxLines = Math.min(500, Math.max(1, lines || 100));
            const outLines = cleaned.split(/\r?\n/).slice(-maxLines);
            return {
                ok: true,
                terminal: term.name,
                hasBufferedOutput: raw.length > 0,
                lines: outLines.length,
                output: outLines.join('\n')
            };
        },
        getSettings: async (): Promise<Record<string, unknown>> => {
            const agCfg = vscode.workspace.getConfiguration('antigravity');
            const out: Record<string, unknown> = {};
            for (const key of ALLOWED_AG_SETTINGS) {
                out[key] = agCfg.get(key);
            }
            return out;
        },
        updateSetting: async (key: string, value: unknown): Promise<{ ok: boolean; error?: string }> => {
            if (!ALLOWED_AG_SETTINGS.has(key)) {
                return { ok: false, error: `Setting not allowed: ${key}. Allowed: ${Array.from(ALLOWED_AG_SETTINGS).join(', ')}` };
            }
            try {
                await vscode.workspace.getConfiguration('antigravity').update(key, value, vscode.ConfigurationTarget.Global);
                return { ok: true };
            } catch (e) {
                return { ok: false, error: (e as Error).message };
            }
        },
        // ── Phase 2: VS Code LSP Code Intelligence & Unified Git Diff ────────
        findSymbols: async (query: string): Promise<any> => {
            const syms = await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', query) || [];
            const kindNames = vscode.SymbolKind;
            return {
                ok: true,
                query,
                count: Math.min(syms.length, 100),
                symbols: syms.slice(0, 100).map(s => ({
                    name: s.name,
                    kind: kindNames[s.kind] || String(s.kind),
                    containerName: s.containerName || '',
                    path: s.location.uri.fsPath,
                    line: s.location.range.start.line + 1,
                    col: s.location.range.start.character + 1
                }))
            };
        },
        getDocumentOutline: async (filePath: string): Promise<any> => {
            const uri = vscode.Uri.file(filePath);
            await vscode.workspace.openTextDocument(uri);
            const raw = await vscode.commands.executeCommand<any[]>('vscode.executeDocumentSymbolProvider', uri) || [];
            const kindNames = vscode.SymbolKind;
            const mapSym = (s: any): any => ({
                name: s.name,
                detail: s.detail || '',
                kind: kindNames[s.kind] || String(s.kind),
                startLine: (s.range?.start?.line ?? s.location?.range?.start?.line ?? 0) + 1,
                endLine: (s.range?.end?.line ?? s.location?.range?.end?.line ?? 0) + 1,
                ...(Array.isArray(s.children) && s.children.length > 0 ? { children: s.children.map(mapSym) } : {})
            });
            return { ok: true, filePath, count: raw.length, symbols: raw.map(mapSym) };
        },
        goToDefinition: async (filePath: string, line: number, col: number): Promise<any> => {
            const uri = vscode.Uri.file(filePath);
            await vscode.workspace.openTextDocument(uri);
            const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0, col - 1));
            const defs = await vscode.commands.executeCommand<any[]>('vscode.executeDefinitionProvider', uri, pos) || [];
            const out: any[] = [];
            for (const d of defs.slice(0, 20)) {
                const targetUri: vscode.Uri = d.targetUri || d.uri;
                const range: vscode.Range = d.targetSelectionRange || d.targetRange || d.range;
                let preview = '';
                try {
                    const doc = await vscode.workspace.openTextDocument(targetUri);
                    preview = doc.lineAt(range.start.line).text.trim().slice(0, 200);
                } catch { /* ignore */ }
                out.push({ path: targetUri.fsPath, line: range.start.line + 1, col: range.start.character + 1, preview });
            }
            return { ok: true, count: out.length, definitions: out };
        },
        findReferences: async (filePath: string, line: number, col: number, includeDeclaration = true): Promise<any> => {
            const uri = vscode.Uri.file(filePath);
            await vscode.workspace.openTextDocument(uri);
            const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0, col - 1));
            const refs = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeReferenceProvider', uri, pos) || [];
            const out: any[] = [];
            for (const loc of refs.slice(0, 150)) {
                if (!includeDeclaration && loc.uri.fsPath === filePath && loc.range.start.line + 1 === line) continue;
                let preview = '';
                try {
                    const doc = await vscode.workspace.openTextDocument(loc.uri);
                    preview = doc.lineAt(loc.range.start.line).text.trim().slice(0, 200);
                } catch { /* ignore */ }
                out.push({ path: loc.uri.fsPath, line: loc.range.start.line + 1, col: loc.range.start.character + 1, preview });
            }
            return { ok: true, count: out.length, total: refs.length, references: out };
        },
        getHoverDocs: async (filePath: string, line: number, col: number): Promise<any> => {
            const uri = vscode.Uri.file(filePath);
            await vscode.workspace.openTextDocument(uri);
            const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0, col - 1));
            const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', uri, pos) || [];
            const blocks = hovers.flatMap(h => h.contents.map(c => typeof c === 'string' ? c : (c as any).value || '')).filter(Boolean);
            return { ok: true, count: blocks.length, markdown: blocks.join('\n\n---\n\n') };
        },
        renameSymbol: async (filePath: string, line: number, col: number, newName: string, apply = false): Promise<any> => {
            const uri = vscode.Uri.file(filePath);
            await vscode.workspace.openTextDocument(uri);
            const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0, col - 1));
            const wsEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>('vscode.executeDocumentRenameProvider', uri, pos, newName);
            if (!wsEdit) return { ok: false, reason: 'rename_not_available' };
            const entries = wsEdit.entries().map(([u, edits]) => ({
                path: u.fsPath,
                editCount: edits.length,
                edits: edits.slice(0, 30).map(e => ({
                    startLine: e.range.start.line + 1,
                    endLine: e.range.end.line + 1,
                    newText: e.newText
                }))
            }));
            let applied = false;
            if (apply) {
                applied = await vscode.workspace.applyEdit(wsEdit);
            }
            return { ok: true, applied, fileCount: entries.length, files: entries };
        },
        getFileDiff: async (filePath?: string, staged = false): Promise<any> => {
            try {
                const gitExt = vscode.extensions.getExtension('vscode.git');
                if (!gitExt) return { ok: false, reason: 'vscode_git_extension_not_found' };
                const gitApi = gitExt.isActive ? gitExt.exports.getAPI(1) : (await gitExt.activate()).getAPI(1);
                const repo = gitApi?.repositories?.[0];
                if (!repo) return { ok: false, reason: 'no_git_repository_found' };
                const rawDiff: string = staged
                    ? await repo.diffIndexWithHEAD(filePath || undefined)
                    : await repo.diffWithHEAD(filePath || undefined);
                const MAX_DIFF = 100 * 1024;
                const truncated = rawDiff.length > MAX_DIFF;
                return {
                    ok: true,
                    branch: repo.state?.HEAD?.name || null,
                    staged,
                    filePath: filePath || null,
                    truncated,
                    diff: truncated ? rawDiff.slice(0, MAX_DIFF) + '\n... (truncated at 100KB)' : rawDiff
                };
            } catch (e) {
                return { ok: false, error: (e as Error).message };
            }
        },
        // ── Phase 5: Debug Adapter & VS Code Tasks ───────────────────────────
        getDebugState: async (): Promise<any> => {
            const session = vscode.debug.activeDebugSession;
            const breakpoints = vscode.debug.breakpoints.map((bp: any) => ({
                id: bp.id,
                enabled: bp.enabled,
                path: bp.location?.uri?.fsPath || null,
                line: bp.location ? bp.location.range.start.line + 1 : null,
                condition: bp.condition || null
            }));
            let stackFrames: any[] = [];
            if (session) {
                try {
                    const threads = await session.customRequest('threads');
                    const tid = threads?.threads?.[0]?.id;
                    if (tid !== undefined) {
                        const st = await session.customRequest('stackTrace', { threadId: tid, startFrame: 0, levels: 20 });
                        stackFrames = (st?.stackFrames || []).map((f: any) => ({
                            id: f.id, name: f.name, path: f.source?.path || null, line: f.line, col: f.column
                        }));
                    }
                } catch { /* session may not be paused */ }
            }
            return {
                ok: true,
                activeSession: session ? { id: session.id, name: session.name, type: session.type } : null,
                stackFrames,
                breakpoints
            };
        },
        debugEvaluate: async (expression: string, frameId?: number): Promise<any> => {
            const session = vscode.debug.activeDebugSession;
            if (!session) return { ok: false, reason: 'no_active_debug_session' };
            try {
                const res = await session.customRequest('evaluate', { expression, frameId, context: 'watch' });
                return { ok: true, result: res?.result, type: res?.type || null };
            } catch (e) {
                return { ok: false, error: (e as Error).message };
            }
        },
        listVscodeTasks: async (): Promise<any> => {
            const tasks = await vscode.tasks.fetchTasks();
            return {
                ok: true,
                count: tasks.length,
                tasks: tasks.slice(0, 100).map(t => ({
                    name: t.name,
                    source: t.source,
                    group: t.group?.id || null,
                    detail: t.detail || ''
                }))
            };
        },
        runVscodeTask: async (name: string): Promise<any> => {
            const tasks = await vscode.tasks.fetchTasks();
            const q = name.trim().toLowerCase();
            const match = tasks.find(t => t.name.toLowerCase() === q) || tasks.find(t => t.name.toLowerCase().includes(q));
            if (!match) return { ok: false, reason: 'task_not_found', requested: name };
            await vscode.tasks.executeTask(match);
            return { ok: true, name: match.name, source: match.source };
        },
        // ── Round 4 Phase 2: Full Git Ops & IDE-Indexed Workspace Search ─────
        gitStatus: async (): Promise<any> => {
            try {
                const gitExt = vscode.extensions.getExtension('vscode.git');
                if (!gitExt) return { ok: false, reason: 'vscode_git_extension_not_found' };
                const gitApi = gitExt.isActive ? gitExt.exports.getAPI(1) : (await gitExt.activate()).getAPI(1);
                const repo = gitApi?.repositories?.[0];
                if (!repo) return { ok: false, reason: 'no_git_repository_found' };
                const mapChange = (c: any) => ({ path: c.uri?.fsPath || '', status: c.status });
                return {
                    ok: true,
                    branch: repo.state?.HEAD?.name || null,
                    commit: repo.state?.HEAD?.commit || null,
                    ahead: repo.state?.HEAD?.ahead || 0,
                    behind: repo.state?.HEAD?.behind || 0,
                    staged: (repo.state?.indexChanges || []).map(mapChange),
                    workingTree: (repo.state?.workingTreeChanges || []).map(mapChange),
                    mergeChanges: (repo.state?.mergeChanges || []).map(mapChange)
                };
            } catch (e) {
                return { ok: false, error: (e as Error).message };
            }
        },
        gitLog: async (maxEntries = 20): Promise<any> => {
            try {
                const gitExt = vscode.extensions.getExtension('vscode.git');
                if (!gitExt) return { ok: false, reason: 'vscode_git_extension_not_found' };
                const gitApi = gitExt.isActive ? gitExt.exports.getAPI(1) : (await gitExt.activate()).getAPI(1);
                const repo = gitApi?.repositories?.[0];
                if (!repo) return { ok: false, reason: 'no_git_repository_found' };
                const entries = await repo.log({ maxEntries: Math.min(100, Math.max(1, maxEntries || 20)) });
                return {
                    ok: true,
                    count: entries.length,
                    commits: entries.map((c: any) => ({
                        hash: c.hash,
                        message: c.message,
                        author: c.authorName || '',
                        date: c.authorDate ? new Date(c.authorDate).toISOString() : null
                    }))
                };
            } catch (e) {
                return { ok: false, error: (e as Error).message };
            }
        },
        gitStageFiles: async (files: string[]): Promise<any> => {
            try {
                const gitExt = vscode.extensions.getExtension('vscode.git');
                if (!gitExt) return { ok: false, reason: 'vscode_git_extension_not_found' };
                const gitApi = gitExt.isActive ? gitExt.exports.getAPI(1) : (await gitExt.activate()).getAPI(1);
                const repo = gitApi?.repositories?.[0];
                if (!repo) return { ok: false, reason: 'no_git_repository_found' };
                await repo.add(files);
                return { ok: true, staged: files };
            } catch (e) {
                return { ok: false, error: (e as Error).message };
            }
        },
        gitUnstageFiles: async (files: string[]): Promise<any> => {
            try {
                const gitExt = vscode.extensions.getExtension('vscode.git');
                if (!gitExt) return { ok: false, reason: 'vscode_git_extension_not_found' };
                const gitApi = gitExt.isActive ? gitExt.exports.getAPI(1) : (await gitExt.activate()).getAPI(1);
                const repo = gitApi?.repositories?.[0];
                if (!repo) return { ok: false, reason: 'no_git_repository_found' };
                if (typeof repo.revert === 'function') await repo.revert(files);
                return { ok: true, unstaged: files };
            } catch (e) {
                return { ok: false, error: (e as Error).message };
            }
        },
        gitCommit: async (message: string): Promise<any> => {
            try {
                const gitExt = vscode.extensions.getExtension('vscode.git');
                if (!gitExt) return { ok: false, reason: 'vscode_git_extension_not_found' };
                const gitApi = gitExt.isActive ? gitExt.exports.getAPI(1) : (await gitExt.activate()).getAPI(1);
                const repo = gitApi?.repositories?.[0];
                if (!repo) return { ok: false, reason: 'no_git_repository_found' };
                await repo.commit(message);
                return { ok: true, message };
            } catch (e) {
                return { ok: false, error: (e as Error).message };
            }
        },
        findFiles: async (glob: string, exclude = '**/node_modules/**', maxResults = 100): Promise<any> => {
            const uris = await vscode.workspace.findFiles(glob || '**/*', exclude || '**/node_modules/**', Math.min(500, Math.max(1, maxResults || 100)));
            return { ok: true, count: uris.length, files: uris.map(u => u.fsPath) };
        },
        searchWorkspaceText: async (query: string, glob = '**/*', isRegex = false, maxMatches = 100): Promise<any> => {
            const uris = await vscode.workspace.findFiles(glob || '**/*', '{**/node_modules/**,**/.git/**,**/out/**,**/*.vsix}', 400);
            const matcher = isRegex ? new RegExp(query, 'i') : null;
            const qLower = query.toLowerCase();
            const matches: any[] = [];
            const cap = Math.min(300, Math.max(1, maxMatches || 100));
            for (const uri of uris) {
                if (matches.length >= cap) break;
                try {
                    const bytes = await vscode.workspace.fs.readFile(uri);
                    if (bytes.byteLength > 512 * 1024) continue; // skip large binaries
                    const text = Buffer.from(bytes).toString('utf8');
                    if (text.includes('\0')) continue;
                    const lines = text.split(/\r?\n/);
                    for (let i = 0; i < lines.length; i++) {
                        const hit = matcher ? matcher.test(lines[i]) : lines[i].toLowerCase().includes(qLower);
                        if (hit) {
                            matches.push({ path: uri.fsPath, line: i + 1, preview: lines[i].trim().slice(0, 220) });
                            if (matches.length >= cap) break;
                        }
                    }
                } catch { /* skip unreadable */ }
            }
            return { ok: true, query, count: matches.length, matches };
        }
    };

    // Start the server (secrets stored in globalStorageUri + OS Keychain via context.secrets)
    const storageDir = context.globalStorageUri?.fsPath;
    let keychainToken: string | undefined;
    if (!ephemeralToken) {
        try { keychainToken = await context.secrets.get('antigravityLink.authToken'); } catch { /* ignore */ }
    }
    const themeSymbolsDir = vscode.env.appRoot
        ? path.join(vscode.env.appRoot, 'extensions', 'theme-symbols', 'src')
        : undefined;
    const newServer = new AntigravityServer(
        port,
        context.extensionPath,
        workspaceRoot,
        useHttps,
        preferredHost,
        primarySendFn,
        getActiveCascadeIdFn,
        ideBridge,
        { storageDir, ephemeralToken, bindAddress, initialToken: keychainToken, tlsMinVersion, requirePqc, themeSymbolsDir }
    );
    if (!ephemeralToken && newServer.token) {
        Promise.resolve(context.secrets.store('antigravityLink.authToken', newServer.token)).catch(() => {});
    }

    try {
        const urls = await newServer.start();
        server = newServer; // Only assign global server AFTER it has successfully started and has URLs

        console.log(`[Extension] Server started: ${urls.localUrl}`);
        console.log(`[Extension] Secure URL: ${urls.secureUrl}`);

        outputChannel.appendLine(`✅ Server running!`);
        outputChannel.appendLine(`   Local:  ${urls.localUrl}`);
        outputChannel.appendLine(`   Secure: ${urls.secureUrl}`);

        // Store URLs for QR generation
        context.workspaceState.update('ag_urls', urls);

        updateStatusBar(true, port);

        // Auto-open QR code
        await showQR();
    } catch (e) {
        server = null;
        outputChannel.appendLine(`❌ Failed to start server: ${e}`);
        vscode.window.showErrorMessage(`Antigravity Link failed to start: ${e}`);
        updateStatusBar(false);
    }
}

async function stopServer() {
    if (!server) {
        vscode.window.showInformationMessage("Antigravity Link server is not running.");
        return;
    }

    try {
        server.stop();
        server = null;
        outputChannel.appendLine("🛑 Server stopped.");
        vscode.window.showInformationMessage("Antigravity Link server stopped.");
        updateStatusBar(false);
    } catch (e) {
        vscode.window.showErrorMessage(`Failed to stop server: ${e}`);
    }
}

async function showQR() {
    if (!server) {
        const selection = await vscode.window.showWarningMessage("Server is not running.", "Start Server");
        if (selection === "Start Server") {
            await startServer(globalContext);
        }
        return;
    }

    try {
        const secureUrl = server.secureUrl;
        const localUrl = server.localUrl;
        const token = server.token || '';

        console.log(`[Extension] showQR: secureUrl="${secureUrl}", localUrl="${localUrl}"`);
        outputChannel.appendLine(`[Extension] Generating QR for: ${secureUrl || localUrl}`);

        const displayUrl = secureUrl || localUrl;
        if (!displayUrl || displayUrl === 'https://:' || displayUrl === 'http://:') {
            vscode.window.showErrorMessage("No valid server URL available for QR generation. Please wait or restart the server.");
            return;
        }

        // Generate QR Data URL
        const qrDataUrl = await qrcode.toDataURL(displayUrl);

        // Create Webview Panel
        const panel = vscode.window.createWebviewPanel(
            'antigravityLinkQR',
            'Antigravity Link QR',
            vscode.ViewColumn.One,
            {}
        );

        panel.webview.html = `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body { display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; background: #1a1a1a; color: white; font-family: sans-serif; }
                    h1 { font-size: 1.5rem; margin-bottom: 20px; }
                    img { background: white; padding: 10px; border-radius: 8px; }
                    p { margin-top: 20px; opacity: 0.8; }
                    .url { font-family: monospace; background: #333; padding: 4px 8px; border-radius: 4px; }
                </style>
            </head>
            <body>
                <h1>📱 Scan to Connect</h1>
                <img src="${qrDataUrl}" width="300" height="300" />
                <p>Connect your mobile device to control Antigravity.</p>
                <p>URL: <span class="url">${displayUrl}</span></p>
                <p>Token: <span class="url">${token}</span></p>
            </body>
            </html>
        `;

    } catch (e) {
        vscode.window.showErrorMessage(`Failed to generate QR: ${e}`);
    }
}

function updateStatusBar(running: boolean, port?: number) {
    if (running) {
        statusBarItem.text = `$(broadcast) Link: ${port}`;
        statusBarItem.tooltip = "Antigravity Link Server Running - Click to Show QR";
        statusBarItem.command = "antigravity-link.showQR";
        statusBarItem.show();
    } else {
        statusBarItem.text = `$(broadcast) Link: Off`;
        statusBarItem.tooltip = "Antigravity Link Server Stopped - Click to Start";
        statusBarItem.command = "antigravity-link.start";
        statusBarItem.show();
    }
}

export function deactivate() {
    if (server) {
        server.stop();
    }
}
