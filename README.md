
# Antigravity Link (VS Code Extension)

[![Open VSX Version](https://img.shields.io/open-vsx/v/cafetechne/antigravity-link-extension)](https://open-vsx.org/extension/cafetechne/antigravity-link-extension)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/cafetechne/antigravity-link-extension)](https://open-vsx.org/extension/cafetechne/antigravity-link-extension)
[![npm version](https://img.shields.io/npm/v/antigravity-link-extension)](https://www.npmjs.com/package/antigravity-link-extension)
[![npm downloads](https://img.shields.io/npm/dw/antigravity-link-extension)](https://www.npmjs.com/package/antigravity-link-extension)
[![GitHub Stars](https://img.shields.io/github/stars/cafeTechne/antigravity-link-extension)](https://github.com/cafeTechne/antigravity-link-extension/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Read this in your language:**
[日本語](README.ja.md) · [中文（简体）](README.zh-CN.md) · [中文（繁體）](README.zh-TW.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português](README.pt.md) · [Русский](README.ru.md) · [Italiano](README.it.md) · [Polski](README.pl.md) · [Türkçe](README.tr.md) · [Tiếng Việt](README.vi.md) · [Bahasa Indonesia](README.id.md) · [العربية](README.ar.md)

> **What's new in v1.1.0** — Antigravity IDE 2.10.0 mobile-first UI overhaul (44×44px thumb targets, `O(1)` `data-ag-cid` clicking, zero double-sends), **101-tool MCP server** with `2026-07-28` spec parity (`AG_MCP_PROFILE=compact`, Streamable HTTP `/mcp`, WebSocket subscriptions, LSP, `vscode.git`, browser console/network inspection), **P0 security hardening** (OS Keychain + `globalStorage` 256-bit tokens, rate limiting, token rotation), and **Post-Quantum hybrid cryptography** (ML-KEM-768 + X25519, ML-DSA-65 + Ed25519, PQ TLS 1.3). See [CHANGELOG](CHANGELOG.md).

---

## Contents

- [Demo](#demo)
- [What you get](#what-you-get)
- [Installation](#installation)
- [Prerequisites](#prerequisites)
- [Quick start](#quick-start)
- [Commands](#commands)
- [Settings](#settings)
- [For agent builders](#for-agent-builders)
- [How it works](#how-it-works-high-level)
- [Account safety](#account-safety)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [Internationalization and accessibility](#internationalization-and-accessibility)
- [Contributing](#contributing)
- [API reference](#api)
- [MCP server reference](#mcp-server)

---

You're running an Antigravity session and need to step away from your desk. The AI is mid-generation. You want to monitor it, redirect it, upload a file, or just read what it wrote from your phone, without coming back to your computer.

Antigravity Link makes that possible. Scan a QR code and your phone becomes a live mirror of the active chat: read responses as they stream, send messages, stop generation, upload files, dictate via voice, and switch between multiple Antigravity windows all from a mobile browser, on your local network.

For automation, the extension also exposes a local HTTP API and an MCP server so agents and external tools can drive Antigravity sessions programmatically.

## Demo

https://github.com/user-attachments/assets/43c7d029-a598-474f-949e-5da333c9a3f2

<details>
<summary>Screenshots</summary>

| | | |
| --- | --- | --- |
| ![Demo 1](https://raw.githubusercontent.com/cafeTechne/antigravity-link-extension/main/demo_photos/1769391120745-IMG_0857.png) | ![Demo 2](https://raw.githubusercontent.com/cafeTechne/antigravity-link-extension/main/demo_photos/1769391144709-IMG_0856.png) | ![Demo 3](https://raw.githubusercontent.com/cafeTechne/antigravity-link-extension/main/demo_photos/1769391155346-IMG_0855.png) |
| ![Demo 4](https://raw.githubusercontent.com/cafeTechne/antigravity-link-extension/main/demo_photos/1769391162186-IMG_0854.png) | ![Demo 5](https://raw.githubusercontent.com/cafeTechne/antigravity-link-extension/main/demo_photos/1769391172827-IMG_0853.png) | ![Demo 6](https://raw.githubusercontent.com/cafeTechne/antigravity-link-extension/main/demo_photos/1769391181215-IMG_0852.png) |
| ![Demo 7](https://raw.githubusercontent.com/cafeTechne/antigravity-link-extension/main/demo_photos/1769391189291-IMG_0851.png) | | |

</details>

## What you get

- Live mirror of the active Antigravity chat — read and interact from your phone.
- File upload into the active Antigravity chat.
- Voice-to-text input from mobile (HTTPS required for mic permissions).
- Stop generation from your phone with a dedicated stop chip.
- Active instance switching for multiple Antigravity windows.
- Local HTTP API for automation and integrations (see [API](#api)).
- MCP server for AI assistant integration (see [MCP server](#mcp-server)).
- Local-only server with token authentication.
- Interface available in 16 languages with automatic detection and RTL support.

## Installation

Install from the Antigravity extensions marketplace: search **Antigravity Link** or [install directly from Open VSX](https://open-vsx.org/extension/cafetechne/antigravity-link-extension).

## Prerequisites

- **Antigravity IDE** installed and running.
- **A phone and computer on the same Wi-Fi network.**
- **Antigravity launched with the remote debugging flag.** This is required for the extension to discover and connect to your session. See the launch command in Quick start below.

## Quick start

1) Start Antigravity with remote debugging enabled. This is required; sessions launched without this flag are not discoverable by the extension.

**Windows:**
```powershell
& "C:\Users\<username>\AppData\Local\Programs\Antigravity IDE\Antigravity IDE.exe" --remote-debugging-port=9000
```

**macOS:**
```bash
open -a "Antigravity IDE" --args --remote-debugging-port=9000
```

**Linux:**
```bash
antigravity-ide --remote-debugging-port=9000
```

> **Linux CLI setup (`antigravity-ide: command not found`):**
> - If you installed from the official Linux tarball, `antigravity-ide` isn't added to your `PATH` automatically. You can either run the binary directly from the extracted folder (`./antigravity-ide --remote-debugging-port=9000`) or use the community [`install-antigravity-ide.sh`](https://gist.github.com/mattezell/febc265a34f9f60058fa48d0f000364d/31b1d6985db619d8877080506b48b92d33e1d4f8) helper script (moves the extracted tarball to `~/Applications/antigravity-ide`, creates the `~/.local/bin/antigravity-ide` CLI symlink, adds a `.desktop` launcher, and configures the Ubuntu 24.04+ AppArmor user-namespace profile).
> - Make sure `~/.local/bin` is on your `PATH` (e.g. `export PATH="$HOME/.local/bin:$PATH"` in `~/.bashrc` or `~/.zshrc`).
> - If you installed via Snap (`antigravity-ide-snap`), you can launch with `snap run antigravity-ide-snap --remote-debugging-port=9000` (or `antigravity-ide --remote-debugging-port=9000` if aliased).

Multiple Antigravity sessions are supported, but every window must be launched with this command.

2) In VS Code, run:
`Antigravity Link: Start Server`

3) Then run:
`Antigravity Link: Show QR Code`

4) Scan the QR code with your phone. Your mobile UI is ready.

5) Your phone may warn that the connection is unsafe because the certificate is self-signed. This is expected for local HTTPS. Use your browser's "Advanced" or similar option to proceed (wording differs between Safari/Chrome/Firefox).

## Commands

| Command | Description |
| --- | --- |
| Antigravity Link: Start Server | Starts the local bridge server. |
| Antigravity Link: Stop Server | Stops the server. |
| Antigravity Link: Show QR Code | Displays the connection QR code. |
| Antigravity Link: Select Network Interface | Choose which network interface the QR URL advertises. |
| Antigravity Link: Rotate Auth Token | Immediately rotates the 256-bit bridge token and updates OS Keychain / storage. |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `antigravityLink.port` | `3000` | Port for the local bridge server. |
| `antigravityLink.autoStart` | `false` | Start the server on VS Code launch. |
| `antigravityLink.useHttps` | `true` | Serve over HTTPS for mic access. |
| `antigravityLink.preferredHost` | `""` | Optional LAN IPv4 to advertise in QR URL (example: `192.168.1.101`). |
| `antigravityLink.strictWorkbenchOnly` | `true` | Only bind to `workbench.html` CDP targets for stability. |
| `antigravityLink.includeFallbackTargets` | `false` | Allow jetski/launchpad fallback targets when strict mode is disabled. |
| `antigravityLink.ephemeralToken` | `false` | Generate a fresh 256-bit token on every server start instead of reusing a persistent token. |
| `antigravityLink.bindAddress` | `"0.0.0.0"` | Bind address (`0.0.0.0` for LAN mobile access, or `127.0.0.1` for local-only MCP usage). |
| `antigravityLink.tlsMinVersion` | `"TLSv1.3"` | Minimum TLS version (`TLSv1.3` or `TLSv1.2`) for the local HTTPS bridge. |
| `antigravityLink.requirePqc` | `false` | Require post-quantum hybrid (`X25519 + ML-KEM-768`) sessions or PQ TLS 1.3. |

## For agent builders

If you want to integrate quickly, use this sequence:

1) Start the extension server and copy the token from the QR URL (`?token=...`).
2) Use either MCP tools (`mcp-server.mjs`) or direct HTTP calls against `https://localhost:3000`.
3) Validate control flow with `/snapshot`, `/send`, and `/stop`.

OpenAPI example:

```bash
curl -k https://localhost:3000/snapshot \
  -H "Authorization: Bearer <token>"
```

MCP client configuration example:

```json
{
  "antigravity-link": {
    "command": "node",
    "args": ["<extension-dir>/mcp-server.mjs"],
    "env": {
      "AG_BRIDGE_URL": "https://localhost:3000",
      "AG_BRIDGE_TOKEN": "<token>"
    }
  }
}
```

Replace `<extension-dir>` with the path to the installed extension:
- **Windows:** `%USERPROFILE%\.antigravity-ide\extensions\cafetechne.antigravity-link-extension-1.1.0`
- **macOS/Linux:** `~/.antigravity-ide/extensions/cafetechne.antigravity-link-extension-1.1.0`

## How it works (high level)

- The extension starts a local server (HTTP or HTTPS).
- It discovers Antigravity targets via the Chrome DevTools Protocol (CDP).
- Your phone connects to the mobile UI and sends upload/command requests.
- The extension injects into the selected chat target and saves files to `uploads/`.

## Account safety

Antigravity Link has no known ban cases and is designed to stay that way.

The extension works by connecting to a debug port that Antigravity exposes on your own machine the same Chrome DevTools Protocol used by VS Code's built-in debugger and browser devtools. It reads your local UI and simulates keypresses and clicks, exactly as if you were sitting at your keyboard.

What this means in practice:
- **All network activity is local.** The extension communicates only with: your phone on the LAN via the HTTPS server it starts; Antigravity IDE's Chrome DevTools Protocol port on `localhost:9000`; and Antigravity's Language Server process on `127.0.0.1` for the stop-generation RPC. No data is sent to Google's servers or any external service beyond what Antigravity itself sends.
- **Nothing is injected into Antigravity's network traffic.** The extension reads your screen and types into your editor it does not intercept or modify API calls.
- **No Antigravity files are modified.** There are no patches, hooks, or binary modifications.
- **The server runs entirely on your machine.** Your prompts, chat history, and files never leave your local network unless you explicitly expose the server externally.
- **No data is sent to third-party services** by this extension.

The source code is MIT-licensed and fully auditable: https://github.com/cafeTechne/antigravity-link-extension

## Troubleshooting

- **No instances found**: Make sure every Antigravity window was launched with the `--remote-debugging-port` command shown above.
- **Can't connect from mobile**: Ensure your phone and computer are on the same network.
- **Uploads save but don't appear in chat**: Switch to the correct Active Instance in the mobile UI.
- **Stuck on "Initializing…"**: The server is reachable but the chat surface has not been captured yet. Wait a few seconds for the CDP connection to initialize.

## FAQ

**Does this work on iOS and Android?**
Yes. The mobile UI runs in any modern mobile browser Safari on iOS, Chrome on Android, and others all work.

**Does this work over cellular or VPN?**
Not by default: the server is LAN-only. For remote access you would need to expose it through a tunnel such as ngrok, wireguard, etc.. The token authentication and HTTPS remain in place regardless.

**Is the self-signed certificate warning safe to accept?**
Yes. The certificate is generated locally on your machine at server start. The warning appears because it is not issued by a public certificate authority, not because the connection is insecure.

**Can I use this for automation?**
Yes. The local HTTP API and MCP server are designed for exactly this. See the [API](#api) and [MCP server](#mcp-server) sections.

## Internationalization and accessibility

The mobile interface automatically detects your browser's language and renders in:

English · 日本語 · 中文（简体）· 中文（繁體）· 한국어 · Deutsch · Français · Español · Português · Русский · Italiano · Polski · Türkçe · Tiếng Việt · Bahasa Indonesia · العربية

Arabic is rendered right-to-left automatically. Language detection uses `navigator.language` with no configuration required.

The interface is built with semantic HTML, ARIA roles, `aria-live` regions for connection status, keyboard navigation, and screen-reader-compatible labels throughout.

## Contributing

Pull requests are welcome. Check the TODOs in the codebase or open a GitHub issue to discuss ideas before starting large changes.
See `CONTRIBUTING.md` for setup and PR notes.

---

## API

The extension exposes a local HTTP API at `https://localhost:3000` (or your configured port). All endpoints except `/ping` require an `Authorization: Bearer <token>` header. The token is the value after `?token=` in the QR code URL.

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/ping` | Health check — returns `pong`. No auth required. |
| GET | `/snapshot` | Current chat surface: HTML, CSS, mode/model, `isGenerating`. |
| GET | `/instances` | List active Antigravity windows. |
| POST | `/instance` | Switch active window. Body: `{ "targetId": "..." }` |
| POST | `/send` | Send a message. Body: `{ "message": "..." }` |
| POST | `/click` | Click a UI element. Body: `{ "selector"?, "text"?, "x"?, "y"? }` |
| POST | `/stop` | Stop AI generation. |
| POST | `/upload` | Upload a file (multipart/form-data, field name `file`). |
| GET | `/task` | Read the current task document. |
| GET | `/walkthrough` | Read the current walkthrough document. |
| GET | `/plan` | Read the current implementation plan. |

Full schema: [`openapi.yaml`](openapi.yaml)

## MCP server

Antigravity Link ships a full-featured MCP (Model Context Protocol) server (`mcp-server.mjs`) that lets **Claude Code** and other MCP clients inspect, drive, review diffs in, and orchestrate one or more Antigravity IDE sessions directly.

**Setup**

Add the following to your MCP client configuration (e.g. `~/.claude.json` or `claude_desktop_config.json`):

```json
{
  "antigravity-link": {
    "command": "node",
    "args": ["<extension-dir>/mcp-server.mjs"],
    "env": {
      "AG_BRIDGE_URL": "https://127.0.0.1:3000"
    }
  }
}
```

Or register directly with Claude Code CLI:

```bash
claude mcp add -s user antigravity-link -e AG_BRIDGE_URL=https://127.0.0.1:3000 -- node <extension-dir>/mcp-server.mjs
```

Replace `<extension-dir>` with the path to the installed extension:
- **Windows:** `%USERPROFILE%\.antigravity-ide\extensions\cafetechne.antigravity-link-extension-1.1.0`
- **macOS/Linux:** `~/.antigravity-ide/extensions/cafetechne.antigravity-link-extension-1.1.0`

> **Zero-config auth:** If `AG_BRIDGE_TOKEN` is omitted, `mcp-server.mjs` automatically reads the per-user 256-bit token from Antigravity Link's `globalStorage` directory (`0600` permissions, never bundled in the VSIX). You can still set `AG_BRIDGE_TOKEN` explicitly to override it. The extension server must be running before the MCP client connects.

**Capabilities**
- **101 Tools** across 9 toolsets (`core`, `models`, `diffs`, `lsp`, `conversations`, `ide`, `brain`, `settings`, `pqc`) — with per-call `target` routing so Claude Code can drive multiple Antigravity windows without hijacking your phone view.
- **Context & Safety Controls**:
  - `AG_MCP_PROFILE=compact` — exposes 8 tools (`discover_tools`, `invoke_tool` + 6 core tools) to minimize client context usage while keeping all 101 tools callable.
  - `AG_MCP_TOOLSETS=core,diffs,lsp` — filter exposed toolsets.
  - `AG_MCP_READ_ONLY=true` — restrict the MCP server to read-only tools.
- **Full MCP Spec Support**: **4 Static Resources + 3 Resource Templates**, **4 Reusable Prompts**, **`notifications/progress`** & **`notifications/cancelled`**, WebSocket **`resources/subscribe`** push notifications, **Streamable HTTP (`/mcp`)**, **`structuredContent` + `outputSchema`**, **`elicitation/create`**, OAuth 2.1 Protected Resource Metadata (`/.well-known/oauth-protected-resource`), and stateless **`server/discover`**.
- **Post-Quantum Hybrid Cryptography**: Supports PQ TLS 1.3 (`X25519MLKEM768`), hybrid **X25519 + ML-KEM-768** (FIPS 203) session handshakes with AES-256-GCM replay protection, and hybrid **Ed25519 + ML-DSA-65** (FIPS 204) scoped tokens (`agpqc1.*`).

**Tool categories**

| Category | Key Tools |
| --- | --- |
| **Core & Multi-Window** | `ping_bridge`, `get_instances`, `switch_instance`, `get_all_windows_status` |
| **Chat, Tasks & Orchestration** | `get_conversation`, `get_full_transcript`, `send_message`, `wait_for_completion`, `delegate_task`, `start_task`, `poll_task`, `cancel_task`, `list_tasks`, `broadcast_message`, `stop_generation`, `interrupt_agent` |
| **Prompts, Steps & UI** | `get_pending_prompts`, `respond_to_prompt`, `expand_step`, `rate_response`, `click_element` |
| **Models, Effort & Usage** | `list_models`, `get_model_reasoning_levels`, `set_model`, `get_usage` |
| **Diffs, Review & Git (`vscode.git`)** | `get_changed_files`, `get_file_diff`, `accept_all_changes`, `reject_all_changes`, `accept_file_changes`, `reject_file_changes`, `accept_hunk`, `reject_hunk`, `undo_diff`, `redo_diff`, `get_branch`, `switch_branch`, `generate_commit_message`, `git_status`, `git_log`, `git_stage_files`, `git_unstage_files`, `git_commit`, `revert_to_turn` |
| **LSP & Workspace Search** | `find_symbol`, `get_document_outline`, `go_to_definition`, `find_references`, `get_hover_docs`, `rename_symbol`, `find_files`, `search_workspace_text` |
| **Conversation Lifecycle** | `list_conversations`, `new_conversation`, `switch_conversation`, `search_conversations`, `archive_conversation`, `pin_conversation`, `delete_conversation`, `load_older_messages`, `navigate_conversation`, `reset_conversation_state` |
| **IDE, Browser, Debug & Shell** | `upload_file`, `add_file_to_chat`, `add_code_snippet`, `add_terminal_output`, `open_file_in_ide`, `take_screenshot`, `list_browser_previews`, `get_browser_preview`, `get_browser_console`, `get_browser_network`, `get_snapshot`, `get_ide_diagnostics`, `get_open_editors`, `list_terminals`, `send_terminal_command`, `read_terminal_output`, `get_ide_logs`, `switch_project`, `get_debug_state`, `debug_evaluate`, `list_vscode_tasks`, `run_vscode_task` |
| **Brain, Handoffs & Telemetry** | `list_artifacts`, `read_artifact`, `search_artifacts`, `write_scratch_file`, `list_brain_media`, `read_brain_image`, `get_task`, `get_walkthrough`, `get_plan`, `save_handoff`, `load_handoff`, `list_handoffs`, `get_telemetry`, `get_audit_log` |
| **Settings & PQC Security** | `get_antigravity_settings`, `update_antigravity_setting`, `list_customizations`, `get_crypto_status`, `issue_scoped_token` |

## Standalone vs workspace assets

This extension is self-contained. It ships its own `public/` assets and `uploads/` folder and does not require the parent `npm run dev` build.

If your *workspace* contains `public/` or `uploads/`, the extension will prefer those paths automatically. This makes it easy to customize the mobile UI or keep uploads in your project root, but it also means behavior can differ between workspaces.

---

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=cafeTechne/antigravity-link-extension&type=Date&theme=dark)](https://star-history.com/#cafeTechne/antigravity-link-extension&Date)

## Acknowledgments

Inspired by early community projects including:
- https://github.com/Mario4272/ag_bridge
- https://github.com/gherghett/Antigravity-Shit-Chat
- https://github.com/lukasz-wronski/Antigravity-Shit-Chat
