import { WebSocket } from 'ws';

export interface CDPContext {
    id: number;
    name: string;
    origin: string;
}

export interface CDPConnection {
    id: string;
    ws: WebSocket;
    call: (method: string, params: Record<string, unknown>, sessionId?: string) => Promise<any>;
    contexts: CDPContext[];
    title?: string;
    url?: string;
}

export interface CDPTarget {
    description: string;
    devtoolsFrontendUrl: string;
    id: string;
    title: string;
    type: string;
    url: string;
    webSocketDebuggerUrl: string;
}

export interface CDPInfo {
    id: string;
    port: number;
    url: string;
    title: string;
}

export interface CDPResult {
    id: number;
    result?: {
        value?: any;
    };
    error?: {
        message: string;
    };
}

export interface InjectResult {
    ok: boolean;
    method?: string;
    reason?: string;
    target?: string;
}

export interface Snapshot {
    html: string;
    controlsHtml?: string;
    controlsMeta?: {
        scope?: string;
        mode?: { text?: string; selector?: string } | null;
        model?: { text?: string; selector?: string } | null;
        stop?: { selector?: string } | null;
        task?: { text?: string; selector?: string } | null;
        walkthrough?: { text?: string; selector?: string } | null;
    };
    /** True when the AI is actively generating a response. */
    isGenerating?: boolean;
    surfaceSignals?: {
        hasCascade?: boolean;
        hasComposer?: boolean;
        hasMessages?: boolean;
        hasCommandPalette?: boolean;
        hasQuickPick?: boolean;
        locationHref?: string;
    };
    css: string;
    backgroundColor: string;
    color: string;
    fontFamily: string;
    themeClass: string;
    themeAttr: string;
    colorScheme: string;
    bodyBg: string;
    bodyColor: string;
    rootStyle?: string;
    error?: unknown;
}

export interface ClickResult {
    success: boolean;
    method?: string;
    target?: string;
    error?: string;
    reason?: string;
}

export interface IdeBridgeCallbacks {
    runCommand: (command: string, ...args: any[]) => Promise<boolean>;
    openFile: (filePath: string, line?: number, column?: number) => Promise<boolean>;
    addFileToChat: (filePath: string) => Promise<boolean>;
    addCodeSnippet: (filePath: string, startLine: number, endLine: number, comment?: string) => Promise<boolean>;
    getDiagnostics: (severity?: string, fileFilter?: string) => Promise<any>;
    getOpenEditors: () => Promise<any>;
    listTerminals: () => Promise<any>;
    sendTerminalCommand: (text: string, name?: string, execute?: boolean) => Promise<any>;
    readTerminalOutput: (name?: string, lines?: number, rawAnsi?: boolean) => Promise<any>;
    getSettings: () => Promise<Record<string, unknown>>;
    updateSetting: (key: string, value: unknown) => Promise<{ ok: boolean; error?: string }>;
    // Phase 2: LSP & Git Diff
    findSymbols?: (query: string) => Promise<any>;
    getDocumentOutline?: (filePath: string) => Promise<any>;
    goToDefinition?: (filePath: string, line: number, col: number) => Promise<any>;
    findReferences?: (filePath: string, line: number, col: number, includeDeclaration?: boolean) => Promise<any>;
    getHoverDocs?: (filePath: string, line: number, col: number) => Promise<any>;
    renameSymbol?: (filePath: string, line: number, col: number, newName: string, apply?: boolean) => Promise<any>;
    getFileDiff?: (filePath?: string, staged?: boolean) => Promise<any>;
    // Phase 5: Debug Adapter & VS Code Tasks
    getDebugState?: () => Promise<any>;
    debugEvaluate?: (expression: string, frameId?: number) => Promise<any>;
    listVscodeTasks?: () => Promise<any>;
    runVscodeTask?: (name: string) => Promise<any>;
    // Round 4 Phase 2: Full Git Ops & Workspace Search
    gitStatus?: () => Promise<any>;
    gitLog?: (maxEntries?: number) => Promise<any>;
    gitStageFiles?: (files: string[]) => Promise<any>;
    gitUnstageFiles?: (files: string[]) => Promise<any>;
    gitCommit?: (message: string) => Promise<any>;
    findFiles?: (glob: string, exclude?: string, maxResults?: number) => Promise<any>;
    searchWorkspaceText?: (query: string, glob?: string, isRegex?: boolean, maxMatches?: number) => Promise<any>;
}
