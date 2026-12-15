import assert from 'assert';
import { spawn } from 'child_process';
import * as path from 'path';

function runMcpRequests(requests: Record<string, unknown>[], extraEnv: Record<string, string> = {}): Promise<any[]> {
    return new Promise((resolve, reject) => {
        const script = path.join(__dirname, '../../mcp-server.mjs');
        const child = spawn(process.execPath, [script], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...extraEnv },
            stdio: ['pipe', 'pipe', 'pipe']
        });

        const expected = requests.filter(r => r.id !== undefined).length;
        const responses: any[] = [];
        let buf = '';
        let stderr = '';

        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`MCP test timed out (${responses.length}/${expected}). stderr: ${stderr}`));
        }, 8000);

        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.stdout.on('data', (d) => {
            buf += d.toString();
            let nl: number;
            while ((nl = buf.indexOf('\n')) !== -1) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                responses.push(JSON.parse(line));
                if (responses.length >= expected) {
                    clearTimeout(timer);
                    child.kill();
                    resolve(responses);
                }
            }
        });

        for (const req of requests) {
            child.stdin.write(JSON.stringify(req) + '\n');
        }
    });
}

describe('MCP Server Protocol (mcp-server.mjs)', () => {
    it('supports initialize, ping, resources, prompts, and 68 unique tools', async () => {
        const res = await runMcpRequests([
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mocha', version: '1.0' } } },
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            { jsonrpc: '2.0', id: 2, method: 'ping' },
            { jsonrpc: '2.0', id: 3, method: 'resources/list' },
            { jsonrpc: '2.0', id: 4, method: 'resources/templates/list' },
            { jsonrpc: '2.0', id: 5, method: 'prompts/list' },
            { jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'delegate-and-review', arguments: { task: 'Fix unit tests' } } },
            { jsonrpc: '2.0', id: 7, method: 'tools/list' },
            { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'nonexistent_tool', arguments: {} } },
            { jsonrpc: '2.0', id: 9, method: 'unknown/method' }
        ]);

        const byId = new Map(res.map(r => [r.id, r]));

        // initialize
        const init = byId.get(1);
        assert.strictEqual(init.result.protocolVersion, '2025-03-26');
        assert.ok(init.result.capabilities.tools);
        assert.ok(init.result.capabilities.resources);
        assert.ok(init.result.capabilities.prompts);
        assert.ok(init.result.capabilities.logging);

        // ping
        assert.deepStrictEqual(byId.get(2).result, {});

        // resources & templates
        assert.strictEqual(byId.get(3).result.resources.length, 4);
        assert.strictEqual(byId.get(4).result.resourceTemplates.length, 3);

        // prompts
        assert.strictEqual(byId.get(5).result.prompts.length, 4);
        const pGet = byId.get(6).result;
        assert.strictEqual(pGet.messages.length, 1);
        assert.ok(pGet.messages[0].content.text.includes('Fix unit tests'));

        // tools
        const tools = byId.get(7).result.tools;
        assert.ok(tools.length >= 70, `Expected >=70 tools, got ${tools.length}`);
        const names = new Set(tools.map((t: any) => t.name));
        assert.strictEqual(names.size, tools.length, 'Tool names must be unique');
        for (const t of tools) {
            assert.ok(t.annotations, `Missing annotations on tool: ${t.name}`);
            assert.strictEqual(typeof t.annotations.readOnlyHint, 'boolean', `readOnlyHint missing on ${t.name}`);
            assert.strictEqual(typeof t.annotations.destructiveHint, 'boolean', `destructiveHint missing on ${t.name}`);
        }
        for (const required of [
            'ping_bridge', 'get_all_windows_status', 'get_full_transcript', 'delegate_task',
            'broadcast_message', 'get_changed_files', 'accept_file_changes', 'take_screenshot',
            'get_ide_diagnostics', 'get_model_reasoning_levels', 'list_customizations',
            'read_terminal_output', 'list_browser_previews', 'get_browser_preview'
        ]) {
            assert.ok(names.has(required), `Missing expected tool: ${required}`);
        }
        const pingTool = tools.find((t: any) => t.name === 'ping_bridge');
        assert.strictEqual(pingTool.annotations.readOnlyHint, true);
        assert.ok(pingTool.outputSchema, 'ping_bridge should expose outputSchema');
        const delTool = tools.find((t: any) => t.name === 'delete_conversation');
        assert.strictEqual(delTool.annotations.destructiveHint, true);

        // resources.subscribe capability
        assert.strictEqual(init.result.capabilities.resources.subscribe, true);

        // unknown tool returns isError: true
        assert.strictEqual(byId.get(8).result.isError, true);

        // unknown JSON-RPC method returns -32601
        assert.strictEqual(byId.get(9).error.code, -32601);
    });

    it('filters exposed tools when AG_MCP_TOOLSETS=core is set and blocks disabled tools', async () => {
        const res = await runMcpRequests([
            { jsonrpc: '2.0', id: 1, method: 'tools/list' },
            { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'delete_conversation', arguments: { title: 'x', confirm: true } } },
            { jsonrpc: '2.0', id: 3, method: 'resources/subscribe', params: { uri: 'antigravity://conversation/active' } },
            { jsonrpc: '2.0', id: 4, method: 'resources/unsubscribe', params: { uri: 'antigravity://conversation/active' } }
        ], { AG_MCP_TOOLSETS: 'core' });

        const byId = new Map(res.map(r => [r.id, r]));
        const tools = byId.get(1).result.tools;
        assert.strictEqual(tools.length, 16, `Expected 16 core tools, got ${tools.length}`);
        assert.strictEqual(byId.get(2).result.isError, true);
        assert.ok(byId.get(2).result.content[0].text.includes('AG_MCP_TOOLSETS'));
        assert.deepStrictEqual(byId.get(3).result, {});
        assert.deepStrictEqual(byId.get(4).result, {});
    });

    it('enforces AG_MCP_READ_ONLY=true and returns structuredContent on 2025-06-18', async () => {
        const res = await runMcpRequests([
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mocha', version: '1.0' } } },
            { jsonrpc: '2.0', id: 2, method: 'tools/list' },
            { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'send_message', arguments: { message: 'blocked' } } },
            { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_telemetry', arguments: {} } }
        ], { AG_MCP_READ_ONLY: 'true' });

        const byId = new Map(res.map(r => [r.id, r]));
        const tools = byId.get(2).result.tools;
        assert.ok(tools.length > 30, `Expected >30 read-only tools, got ${tools.length}`);
        for (const t of tools) {
            assert.strictEqual(t.annotations.readOnlyHint, true, `Non-read-only tool leaked: ${t.name}`);
        }
        assert.strictEqual(byId.get(3).result.isError, true);
        assert.ok(byId.get(3).result.content[0].text.includes('AG_MCP_READ_ONLY'));

        const telem = byId.get(4).result;
        assert.ok(telem.structuredContent, 'Expected structuredContent on protocolVersion 2025-06-18');
        assert.strictEqual(telem.structuredContent.ok, true);
    });

    it('supports AG_MCP_PROFILE=compact (8 tools + discover_tools/invoke_tool) and stateless server/discover', async () => {
        const res = await runMcpRequests([
            { jsonrpc: '2.0', id: 1, method: 'server/discover' },
            { jsonrpc: '2.0', id: 2, method: 'tools/list' },
            { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'discover_tools', arguments: { query: 'crypto' } } },
            { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'invoke_tool', arguments: { name: 'get_telemetry', arguments: {} } } }
        ], { AG_MCP_PROFILE: 'compact' });

        const byId = new Map(res.map(r => [r.id, r]));
        const disc = byId.get(1).result;
        assert.ok(disc.protocolVersions.includes('2026-07-28'));
        assert.strictEqual(disc.profile, 'compact');
        assert.strictEqual(disc.toolCount, 8);
        assert.ok(disc.totalTools >= 100, `Expected >=100 total tools, got ${disc.totalTools}`);

        const tools = byId.get(2).result.tools;
        assert.strictEqual(tools.length, 8);

        const found = JSON.parse(byId.get(3).result.content[0].text);
        assert.ok(found.tools.some((t: any) => t.name === 'get_crypto_status'));

        const invoked = JSON.parse(byId.get(4).result.content[0].text);
        assert.strictEqual(invoked.ok, true);
    });
});
