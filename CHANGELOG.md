# Changelog

## 1.1.5

### Streaming Binary File Uploads & Disk-Space Guard
- **Uncapped zero-copy mobile file uploads (`POST /upload`)**: Replaced client-side `FileReader.readAsDataURL()` base64 encoding and the 50 MB hard cap in `public/index.html` with raw `application/octet-stream` `File` streaming (`X-File-Name`, `X-Target-Selector`), eliminating +33% base64 payload bloat, mobile RAM spikes, and Node request timeouts (`req.setTimeout(0)`) for large files over LAN Wi-Fi.
- **Target drive free-space validation (`507 Insufficient Storage`)**: Added `fs.statfsSync` preflight checks (with a 64 MB disk safety reserve), automatic partial-file cleanup on aborted/failed streams, `ENOSPC` → HTTP `507` error mapping, and raised the legacy JSON base64 upload limit (`256 MB`) for backward compatibility with MCP `upload_file` and external API clients.

## 1.1.4

### Mobile Model & Reasoning Picker + Layout Fix
- **Native mobile model & reasoning-level picker**: Replaced the legacy DOM-click popup scraper on the mobile model chip with `GET /models` → `GET /models/levels` → `POST /model`, adding a 44 px thumb-friendly effort-level picker (`Low`, `Medium`, `High`, `Extra High`) and updating the model chip only after the server confirms the switch succeeded (with toast feedback on success/error).
- **Hardened `setModel()` (mobile + MCP)**: Uses full pointer/mouse click dispatch, opens Base-UI effort submenus cleanly even when `reasoningLevel` is omitted, and verifies `after` reflects the requested model instead of silently returning `ok: true` when a switch fails to apply.
- **Fixed squished user-message bubble on narrow viewports**: Neutralized `@container/user-message` `container-type: inline-size` collapse and `can-hover:@max-[660px]/user-message:flex-col-reverse` action stacking so short user messages (e.g., `"Please continue"`) never collapse to 1 character per line or stack action buttons vertically.

## 1.1.3

### MCP Reliability Fixes
- **Fixed `set_model` with `reasoningLevel` (`reasoning_level_not_found` / empty `availableLevels`)**: Removed the premature `targetRow.click()` that closed Base-UI's effort submenu before reading levels, replaced fixed 300 ms sleeps with DOM polling (`waitForCondition` + `ArrowRight` fallback) in both `setModel` and `getModelReasoningLevels`, prioritized exact level matching (so `"High"` cannot accidentally match `"Extra High"`), and added a graceful fallback to the model's default effort level if the submenu fails to open.
- **Fixed premature `completed` status in `poll_task` / `wait_for_completion` / `delegate_task`**: Added detection for Antigravity's active background task/timer banner (`.shimmer-text-content`, e.g., `"Waiting for 30m timer, 1 task running"`), required 3 consecutive idle polls (~4.5 s) with stable text before declaring completion, enabled `requireStart` with a 15 s startup grace window on `delegate_task`, and exposed live `phase` + `backgroundStatus` fields in `poll_task` and `get_conversation`.

## 1.1.2

### Mobile UI & Icon Rendering
- **Cross-platform file-type icons on mobile (Fixes #9, #10)**: Added an authenticated, path-traversal-safe `GET /theme-symbols/*` route serving `.svg` icons directly from `${vscode.env.appRoot}/extensions/theme-symbols/src/` (no bundled third-party assets, works across macOS, Linux, and Windows) and rewrote both Antigravity 2.x (`/symbols-icons/*.svg`) and 1.x (`/extensions/theme-symbols/src/*.svg`) icon URLs in `sanitizeSnapshotHtml` and `sanitizeSnapshotCss`. Thanks to `@jacobchoinyc` for reporting and diagnosing the issue.

## 1.1.1

### Packaging & Documentation
- **npm README rendering fix**: Excludes translated `README.*.md` files during `publish-npm.yml` so npmjs.com always renders the canonical English `README.md` instead of the last alphabetically sorted translation (`README.zh-TW.md`).
- **Automated OIDC Trusted Publishing**: Added GitHub Actions OIDC release pipelines for both Open VSX (`publish-openvsx.yml`) and npm (`publish-npm.yml` with Sigstore provenance) plus CI (`ci.yml`).

## 1.1.0

### Security Hardening & Post-Quantum Hybrid Cryptography
- **Eliminated static/shared token risk**: Auth tokens are now 256-bit (`crypto.randomBytes(32)`), persisted in VS Code's OS Keychain (`context.secrets`) and `context.globalStorageUri` with `0600` permissions (never inside the extension install directory or `.vsix`), with a new `Antigravity Link: Rotate Auth Token` command, `antigravityLink.ephemeralToken`, and `antigravityLink.bindAddress` (`127.0.0.1` local-only option).
- **Auth middleware hardening**: Closed wildcard `.json`/`.png`/`/sys` auth bypasses with an exact public bootstrap allowlist, added constant-time `crypto.timingSafeEqual` token comparison, per-IP failed-auth `429` rate limiting, cross-origin `403` guard on mutating routes, and `scripts/verify-vsix.mjs` secret-leak packaging verification.
- **Post-Quantum hybrid cryptography (`@noble/post-quantum`)**: Added hybrid **Ed25519 + ML-DSA-65** (NIST FIPS 204) identity signing and scoped tokens (`agpqc1.*` with `403 insufficient_scope` challenges), hybrid **X25519 + ML-KEM-768** (NIST FIPS 203) key exchange + HKDF-SHA-256 + **AES-256-GCM** replay-protected session envelopes, PQ TLS 1.3 (`X25519MLKEM768` `ecdhCurve`, `antigravityLink.tlsMinVersion`, `antigravityLink.requirePqc`), and `/pqc/public-key`, `/pqc/handshake`, `/pqc/token`, and `/security/crypto-status` endpoints.

### Mobile-First UI/UX & Antigravity IDE 2.10.0 Compatibility
- **44×44px thumb-friendly action buttons**: Enlarged response toolbar icons (`Copy`, `Thumbs Up`, `Thumbs Down`, user message actions) from 24–28px to 44×44px with 20px icons and 10px spacing, and styled Yes/No, Allow/Reject, and radio/option prompts as 44px-tall mobile pills.
- **Fast `O(1)` exact click targeting (`data-ag-cid`)**: `CAPTURE_SCRIPT` stamps 1-to-1 `data-ag-cid` attributes on interactive elements before cloning so mobile taps hit the exact live DOM element without shifted `:nth-of-type()` indices or slow full-DOM scans. `POST /click` triggers dual snapshot refreshes (120ms + 600ms), and tapped buttons show immediate `.ag-btn-pending` optimistic feedback.
- **Double-send & double-tap elimination**: Polls up to 300ms for Lexical paste commits and Send-button enablement in `injectMessage()`, adds IME composition (`e.isComposing`) and 500ms cooldown guards in the mobile client, and fixes Shadow DOM click bubbling in `forwardSnapshotClick`.
- **Antigravity 2.10.0 mirror polish**: Propagates `document.body.className` (`dark dark-theme theme-dark`) into Shadow DOM, strips desktop-only chrome, removes double horizontal padding on `autoscroll-viewport`, upgrades `#nativeStatusBar` to a horizontally scrollable chip rail, and switches the app shell to `100dvh` with a pill composer.

### MCP Server Expansion & `2026-07-28` Spec Parity (9 → 101 Tools)
- **Fixed self-signed HTTPS & zero-config token discovery**: Replaced Node `fetch` with native `http`/`https` (with PQ TLS 1.3 `ecdhCurve` negotiation) and automatic token discovery from `globalStorage` when `AG_BRIDGE_TOKEN` is unset.
- **Full MCP Protocol Primitives**: Added **4 static Resources**, **3 Resource Templates**, **4 reusable Prompts**, **`notifications/progress`**, **`notifications/cancelled`**, WebSocket **`resources/subscribe`** push updates, **Streamable HTTP `/mcp`**, **`structuredContent` + `outputSchema`**, MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), **`elicitation/create`** (form & URL modes), OAuth 2.1 Protected Resource Metadata (`/.well-known/oauth-protected-resource`), and stateless **`server/discover`**.
- **Context-Window & Safety Controls**: Added `AG_MCP_PROFILE=compact` (8 tools: `discover_tools`, `invoke_tool` + 6 core tools), `AG_MCP_TOOLSETS` filtering across 9 toolsets (`core`, `models`, `diffs`, `lsp`, `conversations`, `ide`, `brain`, `settings`, `pqc`), `AG_MCP_READ_ONLY=true`, and append-only `mcp-audit.jsonl` logging.
- **101 MCP Tools across 9 categories**:
  - *Orchestration, Async Tasks & Multi-Window*: `ping_bridge`, `get_all_windows_status`, `get_conversation`, `get_full_transcript`, `delegate_task`, `start_task`, `poll_task`, `cancel_task`, `list_tasks`, `broadcast_message`, `wait_for_completion`, `interrupt_agent`, `get_pending_prompts`, `respond_to_prompt`, `expand_step`, `rate_response`, plus per-call `target` routing.
  - *Models, Reasoning & Usage*: `list_models`, `get_model_reasoning_levels`, `set_model`, `get_usage`.
  - *Code Review, Diffs & `vscode.git` (zero `child_process`)*: `get_changed_files`, `get_file_diff`, `accept_all_changes`, `reject_all_changes`, `accept_file_changes`, `reject_file_changes`, `accept_hunk`, `reject_hunk`, `undo_diff`, `redo_diff`, `get_branch`, `switch_branch`, `generate_commit_message`, `git_status`, `git_log`, `git_stage_files`, `git_unstage_files`, `git_commit`, `revert_to_turn`.
  - *LSP & Workspace Search*: `find_symbol`, `get_document_outline`, `go_to_definition`, `find_references`, `get_hover_docs`, `rename_symbol`, `find_files`, `search_workspace_text`.
  - *IDE, Screenshots, Browser Preview, Debug & Tasks*: `take_screenshot` (OOPIF-safe parent `workbench.html` capture + `window`/`chat`/`editor` clipping), `list_browser_previews`, `get_browser_preview`, `get_browser_console`, `get_browser_network`, `read_terminal_output` (VS Code Shell Integration ring buffer), `get_debug_state`, `debug_evaluate`, `list_vscode_tasks`, `run_vscode_task`, `get_ide_diagnostics`, `get_open_editors`, `list_terminals`, `send_terminal_command`, `get_ide_logs`, `switch_project`.
  - *Brain, Handoffs, Telemetry & PQC*: `list_artifacts`, `read_artifact`, `search_artifacts`, `write_scratch_file`, `list_brain_media`, `read_brain_image`, `save_handoff`, `load_handoff`, `list_handoffs`, `get_telemetry`, `get_audit_log`, `get_crypto_status`, `issue_scoped_token`, `get_antigravity_settings`, `update_antigravity_setting`, `list_customizations`.
- **Tests**: Expanded Mocha test suite to 43+ unit and protocol tests (`auth.test.ts`, `pqc.test.ts`, `mcpProtocol.test.ts`, `injectMessage.test.ts`, `isGeneratingTracker.test.ts`, `scriptValidity.test.ts`).

## 1.0.21

### Antigravity IDE 2.0 Compatibility & Bug Fixes

- **OOPIF `extensionView` target discovery**: Discovers and prioritizes Antigravity IDE 2.0's nested `extensionView=true` / `hostVariant=antigravity` iframe target alongside classic `workbench.html`.
- **Chat mirroring & theme rendering**: Captures `[data-testid="conversation-view"]` cleanly (excluding titlebar/sidebar), fixes `hasVisibleChatSurface()` so titlebar buttons no longer trigger Rescue Mode, forwards inline `--vscode-*` CSS custom properties (`rootStyle`) into the mobile shadow DOM, and skips no-op `innerHTML` re-renders on unchanged polls.
- **Reliable Lexical message sending**: Uses `ClipboardEvent('paste')` insertion into Lexical (with `execCommand` and `beforeinput` fallbacks), prefers CDP injection when connected, and adds client `isSendingMessage` + server `sendInFlight` / 2.5 s deduplication guards.
- **Base-UI model picker**: Prefers `data-testid` over volatile React/Base-UI IDs in `toSelector()`, fixes `clickElement()` event order (`pointerdown` → `mousedown` → `pointerup` → `mouseup` → `el.click()`), force-broadcasts snapshots after `/click`, skips hidden sidebar dialogs, and dismisses the PC menu when the mobile sheet is closed.
- **Stop button stability**: Adds `isGenerating` to `updateControls()`'s signature, broadcasts fresh snapshots on state flips, and relies strictly on the ground-truth cancel button DOM state so ticking relative timestamps (`"3m ago"` → `"4m ago"`) no longer cause phantom stop-button cycling.
- **Command approval dialogs ("Allow" / "Reject")**: Preserves the approval banner slot above `#antigravity.agentSidePanelInputBox` inside `[data-testid="agent-input-box"]`, strips `#mirrorContent` from forwarded selectors, removes mismatched mobile `(x, y)` coordinates from `/click`, and prioritizes button text matching so approval dialogs are visible and clickable from mobile.
- **Artifact endpoints**: `/task` and `/walkthrough` now fall back to plain `task.md` and `walkthrough.md` in addition to `.resolved` files.

## 1.0.20

### Security

- **Removed `child_process` dependency.** Shell-based Language Server discovery (`Get-CimInstance`/`ps`/`netstat`) has been replaced with reliance on the VS Code `antigravity.getDiagnostics` command (already the primary cascade-ID source) and the CDP DOM-click stop fallback. The `exec`/`child_process` import is gone entirely, eliminating the process-execution attack surface. The `cancelCascadeInvocation` RPC path remains intact and can be re-enabled if an LsConnection is supplied externally in the future.

## 1.0.19

### Security

- **Debug endpoints now require authentication.** `/debug/*` routes were previously accessible on the LAN without a token, exposing snapshot HTML, cascade IDs, Language Server connection details, and button inventories. They now require the same Bearer token as the REST API.
- **Localhost guard on all Language Server RPC calls.** `lsPost`, `cancelCascadeInvocation`, and `probePort` now assert the destination URL starts with `https?://127.0.0.1:` before connecting. Requests to any other host are rejected.
- **Hardened PID shell interpolation.** `findConnectPort` validates `pid` as a positive integer below 10,000,000 and converts it to an explicit base-10 string before interpolation into the `netstat`/`ss` shell command, eliminating any theoretical injection surface.
- **README network claim updated.** The "no network access outside your LAN" statement now explicitly lists the three local destinations (LAN HTTPS server, CDP on `localhost:9000`, LS RPC on `127.0.0.1`) so the claim is precise and verifiable by static analysis.
- **`rejectUnauthorized: false` documented.** All three LS RPC call sites now have an inline comment explaining that cert validation is intentionally skipped because the destination is always `127.0.0.1`.

## 1.0.18

### Bug Fixes

- **Silent send failure**: Mobile send now shows a toast on server error (HTTP 5xx) and keeps the typed message in the input so the user can retry. Previously the input was cleared with no indication the message was lost.
- **Message injection fallback**: `injectMessage` now tries the main-world CDP context as a fallback when no sub-contexts were captured during startup, preventing silent send failure when context detection times out.
- **Stop button blind spot**: The post-click cooldown that suppresses false `isGenerating` blips now checks whether generation was already active when the click happened. If it was, the stop button stays visible regardless of the cooldown — only new generation starts are suppressed. Cooldown reduced from 10 s to 5 s.
- **CDP target self-filter**: `discoverInstances` now exactly excludes `"Antigravity Link QR"` as a standalone target title, preventing the extension from connecting to its own QR panel if it ever appears as a separate page target.
- **`(server as any).token`**: Removed unnecessary type cast; `AntigravityServer.token` is a public getter and needs no cast.
- **Stale `#cascade` editor selector**: `injectMessage` now tries `#conversation` first, then `#cascade`, `#chat`, `#thread`, then the generic selector — consistent with the container rename fixes in 1.0.17.

## 1.0.17

### Antigravity IDE 2.0 Compatibility

- Broadened chat-container detection to handle renamed containers in Antigravity IDE 2.0. Added `#thread`, `#messages`, `#history`, `#session` to the candidate selector list alongside `#cascade`/`#conversation`.
- Added content-based container fallback: finds the closest common ancestor of the first message element and the composer, so the correct container is identified even when its ID is unknown.
- Updated `cascadeChild` composer-removal selector, `isSnapshotUsable` regex, and the CDP probe to recognise all new container names.
- Broadened `CHAT_SURFACE_SELECTOR` in the mobile client to match new container IDs.

### Blank Page Fix

- Fixed a bug where opening the mobile UI returned a blank page when the active workspace contained a `public/` folder (e.g. a React or Next.js project) without an `index.html`. The extension now only prefers the workspace `public/` directory if it contains `index.html`; otherwise it falls back to the extension's own bundled UI.

## 1.0.16

### Mirror Rendering
- Extended icon-chip dark-background rule to `div`-wrapped tooltip icons (e.g. merge, export) in AI response action rows.
- Excluded truncated text buttons ("Show N more", section headers) from icon-chip sizing via `:not(.truncate)` guard.
- `text-muted-foreground` text now renders at full foreground contrast in the mobile mirror.
- File path attachment chips styled as legible dark pills; white 1×1 GIF placeholder image suppressed.
- User message text no longer clipped to 10 vh; action bar (timestamp, copy, undo) stacks below text in a column layout instead of floating beside it, eliminating the narrow-last-line gap on long messages.
- `text-secondary-foreground` spans in collapsible section headers no longer collapse to 1-character-wide columns.

### Stop Button Reliability
- Removed overly aggressive mirror-tap → `stopGeneration()` routing that fired during any mirror interaction while the AI was generating.
- Added 10-second post-click cooldown to suppress false `isGenerating` blips that occur when Antigravity briefly reveals its cancel button during copy/show-more actions.
- Fixed stop state getting stuck when a snapshot is rejected as unusable immediately after generation ends (server now clears `isGenerating` immediately instead of waiting for CDP reinit).

### Copy to Mobile Clipboard
- Tapping the copy icon in the mirror now writes the message text to the mobile clipboard using the Clipboard API with an `execCommand` fallback for browsers that block clipboard access on self-signed HTTPS.
- Shows a checkmark on the button for 1.5 s on success.

### Thumbs Up / Thumbs Down
- Selected rating state is now visible in the mirror via `[aria-pressed="true"]` CSS (blue tint).
- Optimistic `.ag-thumb-selected` class applied on click so the selection is visible immediately, before the next snapshot arrives.

### Input Box
- Pasted text no longer overflows the input box horizontally (`overflow-wrap: break-word` + `overflow-x: hidden`).

### File Upload
- Upload now attempts direct `input[type="file"]` injection first, removing the dependency on UI button text that Google periodically renames.
- Broadened fallback UI search covers renamed "Add context" labels (`attach`, `add file`, `upload context`) and renamed "Media" labels (`file`, `files`, `images`, `photo`, `document`); also searches `[role="menuitem"]` and `li` elements.

### Upload Feedback
- Replaced blocking `alert()` dialogs with a non-blocking toast pill that slides up and auto-dismisses (2.5 s on success, 4 s on error).
- Upload button shows a checkmark icon for 2 s on successful injection.

## 1.0.15

### Documentation

- Updated Quick Start launch commands for the Antigravity IDE rename: Windows command changed from the Start Menu `.lnk` shortcut (which does not forward CLI flags) to the direct `.exe` path `AppData\Local\Programs\Antigravity IDE\Antigravity IDE.exe`, macOS from `open -a Antigravity` to `open -a "Antigravity IDE"`, Linux from `antigravity` to `antigravity-ide`.
- Updated MCP server extension path from `~/.antigravity/extensions/` to `~/.antigravity-ide/extensions/` to match the new install location.

## 1.0.14

### Critical Bug Fixes (Google Chat Layout Change)

- Fixed snapshot capture failure caused by Google's chat container rename from `#cascade` to `#conversation`.
- Fixed empty HTML snapshots by adding a guard to the composer-removal logic; it now only removes the parent container if multiple children exist, preventing the entire conversation from being nuked in the new single-child DOM structure.
- Enabled case-insensitive matching for the input box ID (`antigravity.agentSidePanelInputBox`) to ensure it is reliably removed from snapshots without affecting other content.

## 1.0.13

### Stop Generation

- Added ground-truth cancel button detection using `[data-tooltip-id="input-send-button-cancel-tooltip"]` (confirmed from ag_bridge source), replacing unreliable aria/text heuristics that were clicking the wrong button.
- `/stop` endpoint now attempts the Language Server RPC (`CancelCascadeInvocation`) and always follows up with a direct DOM click, even if the RPC returns 200 — an empty `{}` response indicates a silent no-op when the cascade ID doesn't match.
- Stop attempts are self-documenting: every call writes `ag-stop-probe.json` with RPC result, cascade ID, and DOM click results for diagnostics.
- Generation state (`isGenerating`) now derived directly from cancel button visibility rather than hash-change heuristics.

### Mobile Stop UI

- Stop chip dims and becomes non-interactive while the stop request is in flight, giving immediate visual feedback.
- Send button transforms into a red stop button during generation and restores when generation ends.
- Mirror taps during generation are routed to `stopGeneration()` instead of being forwarded as raw CDP clicks (prevents accidental mic button activation).

### Mirror Fixes

- Undo buttons hidden in the mirror — they break command row layout on mobile and only open a modal in the IDE.
- Loading state now shows "Connected. Waiting for chat surface..." when the server is reachable but has no snapshot yet, instead of hanging indefinitely on "Initializing...".

### Bug Fixes

- Fixed TypeScript type assertion (`as HTMLElement`) inside `CAPTURE_SCRIPT` — this was causing a JavaScript SyntaxError in every CDP context, silently preventing all snapshot capture.
- Fixed reference to undeclared `inputBox` variable inside `collectControls()` in `CAPTURE_SCRIPT` — caused a ReferenceError on every snapshot poll.
- Fixed command palette entries showing raw `%command.startServer%` NLS placeholders instead of readable titles.
- Fixed `.vscodeignore` to exclude `.claude/` agent worktrees, debug JSON files, and log files from the packaged extension.

### Developer Experience

- Added `npm run deploy` script: bundles and copies `out/extension.js` + `public/index.html` directly to the installed extension directory. Combined with "Developer: Reload Extension Host", this eliminates the vsix install/reload cycle during development.
- Added `.vscode/launch.json` for F5 Extension Development Host support.
- Added `src/test/scriptValidity.test.ts`: 5 tests that validate CDP-injected scripts parse as valid JavaScript and contain no TypeScript-only syntax, preventing recurrence of the above bugs.

## 1.0.12

### Mobile Rendering and Layout

- Fixed theme variable scoping in the mirror (`:root` remapped to `:host`) so `--vscode-*` colors/icons render correctly inside Shadow DOM.
- Fixed Tailwind border baseline ordering so `.border` styles are no longer suppressed.
- Fixed oversized reaction controls by constraining thumb/good-bad button containers after context switches.
- Fixed icon-only SVG button fallback behavior so valid Lucide buttons are not replaced by text labels.
- Improved mirror layout by collapsing VS Code full-viewport flex stacks that caused large blank areas on mobile.
- Added placeholder suppression for virtualized message skeleton rows that produced empty scroll gaps.
- Fixed horizontal overflow in the mobile mirror while preserving code-block horizontal scrolling.
- Updated chip-row layout to wrap cleanly on narrow screens.
- Improved auto-scroll targeting to follow real mirror content height instead of blank flex space.

### Mode/Model Control Reliability

- Fixed mode/model chip update timing by reusing the latest snapshot immediately after click-forward events.
- Ensured mode/model chip metadata updates even while the user is scrolling.
- Improved menu panel selection so semantic mode/model matches always win over generic fallback panels.

### New Chips and Content Sheets

- Added `Stop` chip integration (when available from controls metadata) to trigger IDE stop-generation actions.
- Added persistent `Task`, `Walkthrough`, and `Plan` chips in the dock.
- Added a reusable bottom content sheet with title/body/close controls for rendered text content.
- Added markdown rendering for headings, lists, emphasis, inline code, and horizontal rules.
- Added snapshot-based prose extraction for task/walkthrough fallback content.
- Broadened in-snapshot plan detection and added cached fallback behavior.
- Improved 404 diagnostics for task/walkthrough retrieval with searched brain-directory paths.

### Server and Data Endpoints

- Added brain-file discovery sorted by most-recently-modified UUID workspace directories.
- Added `GET /task` endpoint for `task.md.resolved`.
- Added `GET /walkthrough` endpoint for `walkthrough.md.resolved`.
- Added `GET /plan` endpoint with ordered fallback lookup across resolved and non-resolved plan filenames.

### Asset Conversion and Icon Path Fixes

- Fixed local asset path regex matching for multi-character Windows path segments to stop unresolved icon fetches.
- Added normalization for `/C:/...` style Windows paths from VS Code icon URLs before file lookup.

## 1.0.11

- Fix: Resolved `SyntaxError` in snapshot capture script affecting connection.
- Fix: Improved error handling and diagnostics for mobile bridge.
- Fix: Ensure correct discovery of Antigravity UI targets.

## 1.0.10

- Fix: Resilient DOM selectors for message injection (fixes broken chat in Google update).
- Fix: Hide legacy UI elements (Review Changes, Mic, etc.) in mobile client via post-processing.
- Improved diagnostic probing for future rapid fixes.


## 1.0.9

- Correct repository and issue URLs in `package.json` and `CHANGELOG.md`.

## 1.0.8

- Fix: Resolved `EROFS: read-only file system` error on macOS by moving SSL certificate storage to the extension directory.
- Closes [#1](https://github.com/cafeTechne/antigravity-link-extension/issues/1).


- Add README badges and repository links.
- Add contributing note and improve discoverability.

## 1.0.2

- Update README demo image links to public URLs.

## 1.0.1

- Clarify Windows Start Menu launch path and multi-session requirements.
