import { CDPConnection, Snapshot, InjectResult, ClickResult } from '../types';
import { convertVsCodeIcons } from '../utils';
import util from 'util';

// Runs in the MAIN world (no contextId) to detect generation state from the outer frame,
// since the snapshot capture runs in a sub-frame that lacks the input box.
const GENERATION_PROBE_SCRIPT = `(() => {
    try {
        // Ground-truth selector confirmed from ag_bridge poke.mjs (2026-03-28):
        // Antigravity's cancel button always has data-tooltip-id="input-send-button-cancel-tooltip"
        // and is only visible (offsetParent !== null) while generation is active.
        const cancelBtn = document.querySelector('[data-tooltip-id="input-send-button-cancel-tooltip"]');
        const isGenerating = !!(cancelBtn && cancelBtn.offsetParent !== null);
        const shimmerEls = Array.from(document.querySelectorAll('.animate-shimmer-text .shimmer-text-content, .shimmer-text-content'));
        let backgroundStatus = null;
        for (let i = shimmerEls.length - 1; i >= 0; i--) {
            const el = shimmerEls[i];
            if (!el || el.offsetParent === null) continue;
            const t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
            if (t && /\\b(?:tasks?\\s+running|waiting\\s+for\\b|running\\s+command|in\\s+progress|working\\b|timer\\b)/i.test(t)) {
                backgroundStatus = t;
                break;
            }
        }
        return {
            isGenerating,
            hasActiveBackgroundTasks: !!backgroundStatus,
            backgroundStatus,
            cancelBtnFound: !!cancelBtn,
            cancelBtnVisible: isGenerating,
            cancelBtnAria: cancelBtn ? (cancelBtn.getAttribute('aria-label') || '') : null
        };
    } catch(e) {
        return { error: String(e), isGenerating: false };
    }
})()`;

// Scripts
const CAPTURE_SCRIPT = `(() => {
    try {
        const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
        const commandPalettePattern = /(developer:\\s|reload window|recently used|other commands|command palette|show qr code|start server|stop server|end demo mode)/i;
        const modePattern = /^(fast|planning|agent|ask|chat|code|edit|execution|execute|writing)(?:\\s+mode)?$/i;
        const modelPattern = /\\b(gemini|claude|gpt(?:-[\\w.]+)?|sonnet|haiku|flash|pro|opus|llama|deepseek|model)\\b/i;
        const esc = (s) => {
            try {
                return (window.CSS && CSS.escape) ? CSS.escape(String(s)) : String(s).replace(/["\\\\]/g, '\\\\$&');
            } catch {
                return String(s);
            }
        };

        const toSelector = (el) => {
            if (!el || !el.tagName) return '';
            const testId = el.getAttribute && el.getAttribute('data-testid');
            if (testId) return el.tagName.toLowerCase() + '[data-testid="' + esc(testId) + '"]';
            if (el.id && !/^(base-ui-|:r)/.test(el.id)) return '#' + esc(el.id);
            const aria = el.getAttribute && el.getAttribute('aria-label');
            if (aria) return el.tagName.toLowerCase() + '[aria-label="' + esc(aria) + '"]';
            if (el.id) return '#' + esc(el.id);
            const parts = [];
            let cur = el;
            let depth = 0;
            while (cur && cur.nodeType === Node.ELEMENT_NODE && depth < 6) {
                let seg = cur.tagName.toLowerCase();
                if (cur.id) {
                    seg += '#' + esc(cur.id);
                    parts.unshift(seg);
                    break;
                }
                let nth = 1;
                let sib = cur;
                while ((sib = sib.previousElementSibling)) {
                    if (sib.tagName === cur.tagName) nth += 1;
                }
                seg += ':nth-of-type(' + nth + ')';
                parts.unshift(seg);
                cur = cur.parentElement;
                depth += 1;
            }
            return parts.join(' > ');
        };

        const collectControls = (root) => {
            const controlsRoot = root || document.body;
            const allButtons = Array.from(controlsRoot.querySelectorAll('button, [role="button"]'));
            const filtered = allButtons
                .map((el) => ({
                    el,
                    text: normalizeText(el.innerText || el.textContent || '')
                }))
                .filter((item) =>
                    item.text &&
                    item.text.length <= 96 &&
                    !commandPalettePattern.test(item.text)
                );

            const mode = filtered.find((item) =>
                modePattern.test(item.text) && !modelPattern.test(item.text)
            ) || null;

            const modelTriggerEl = controlsRoot.querySelector('button[data-testid="model-selector-trigger"]') ||
                document.querySelector('button[data-testid="model-selector-trigger"]');
            const modelTriggerText = modelTriggerEl ? normalizeText(modelTriggerEl.innerText || modelTriggerEl.textContent || '') : '';
            const model = (modelTriggerEl && modelTriggerText)
                ? { el: modelTriggerEl, text: modelTriggerText }
                : (filtered.find((item) =>
                    item !== mode && modelPattern.test(item.text)
                ) || null);

            // Stop/Task/Walkthrough are searched in document.body, not just the cascade,
            // because they may live in a toolbar or composer outside the cascade element.
            const allBodyButtons = Array.from(document.body.querySelectorAll('button, [role="button"]'));

            // Ground-truth selector confirmed from ag_bridge poke.mjs (2026-03-28):
            // The cancel button always has data-tooltip-id="input-send-button-cancel-tooltip"
            // and is only visible (offsetParent !== null) while generation is active.
            const stopEl = document.querySelector('[data-tooltip-id="input-send-button-cancel-tooltip"]') || null;
            const isGenerating = !!(stopEl && stopEl.offsetParent !== null);

            // Detect Task / Walkthrough buttons by visible text or aria-label.
            // Also query [role="tab"] and <a> in case they're rendered as non-button elements.
            const allBodyClickable = Array.from(document.body.querySelectorAll(
                'button, [role="button"], [role="tab"], a[href]'
            ));

            const taskPat = /^tasks?$/i;
            const taskEl = allBodyClickable.find((el) => {
                const text = normalizeText(el.innerText || el.textContent || '');
                const aria = normalizeText(el.getAttribute('aria-label') || '');
                return taskPat.test(text) || taskPat.test(aria);
            }) || null;

            const walkthroughPat = /^walkthrough$/i;
            const walkthroughEl = allBodyClickable.find((el) => {
                const text = normalizeText(el.innerText || el.textContent || '');
                const aria = normalizeText(el.getAttribute('aria-label') || '');
                return walkthroughPat.test(text) || walkthroughPat.test(aria);
            }) || null;

            return {
                scope: /^(cascade|conversation|chat|thread|messages|history|session)$/i.test(String(controlsRoot.id || ''))
                    ? String(controlsRoot.id || '').toLowerCase()
                    : (controlsRoot === document.body ? 'document' : (controlsRoot.id || controlsRoot.tagName || 'unknown').toLowerCase()),
                mode: mode ? { text: mode.text, selector: toSelector(mode.el) } : null,
                model: model ? { text: model.text, selector: toSelector(model.el) } : null,
                stop: stopEl ? { selector: toSelector(stopEl) } : null,
                task: taskEl ? { text: normalizeText(taskEl.innerText || taskEl.textContent || 'Task'), selector: toSelector(taskEl) } : null,
                walkthrough: walkthroughEl ? { text: normalizeText(walkthroughEl.innerText || walkthroughEl.textContent || 'Walkthrough'), selector: toSelector(walkthroughEl) } : null,
                isGenerating
            };
        };

        const candidateSelectors = [
            '#cascade',
            '#conversation',
            '#chat',
            '#thread',
            '#messages',
            '#history',
            '#session',
            '[data-testid="conversation-view"]',
            '[data-testid="cascade-root"]',
            '[data-testid="conversation-root"]',
            '[data-testid="chat-root"]',
            '[data-testid="thread-root"]',
            '[data-testid*="chat" i]',
            '[data-testid*="conversation" i]',
            '[data-testid*="thread" i]',
            '[data-testid="aux-pane-split"] > div:first-child',
            '[data-testid="aux-pane-split"]',
            'main [id^="cascade"]',
            'main [id*="cascade"]',
            'main [id^="conversation"]',
            'main [id*="conversation"]',
            'main [id^="chat"]',
            'main [id*="chat"]',
            'main [id*="thread"]',
            'main [id*="message"]'
        ];

        const candidates = [];
        for (const sel of candidateSelectors) {
            try {
                for (const el of Array.from(document.querySelectorAll(sel))) {
                    if (!el || !el.tagName) continue;
                    candidates.push(el);
                }
            } catch { }
        }

        // Content-based fallback: find the closest common ancestor of the first
        // message element and the composer. This works regardless of container ID.
        try {
            const firstMsg = document.querySelector('[data-message-id], article[role="article"], [data-testid*="message" i]');
            const composer = document.querySelector('[data-lexical-editor="true"][contenteditable="true"], [contenteditable="true"][role="textbox"], [contenteditable="true"][role="combobox"]');
            if (firstMsg && composer) {
                let el = firstMsg.parentElement;
                while (el && el !== document.body && el !== document.documentElement) {
                    if (el.contains(composer)) { candidates.push(el); break; }
                    el = el.parentElement;
                }
            }
        } catch { }

        const uniqueCandidates = Array.from(new Set(candidates));
        const ranked = uniqueCandidates
            .map((el) => {
                const id = (el.id || '').toLowerCase();
                const testId = (el.getAttribute && el.getAttribute('data-testid') || '').toLowerCase();
                const parentTestId = (el.parentElement && el.parentElement.getAttribute && el.parentElement.getAttribute('data-testid') || '').toLowerCase();
                const className = String(el.className || '').toLowerCase();
                const text = normalizeText(el.textContent || '');
                const hasComposer = !!el.querySelector('[data-lexical-editor="true"][contenteditable="true"], [contenteditable="true"][role="textbox"], [contenteditable="true"][role="combobox"], textarea');
                const hasMessageLike = !!el.querySelector('[data-message-id], [data-testid*="message" i], [class*="message"], article, [role="article"]');
                let score = 0;
                if (testId === 'conversation-view') score += 64;
                if (id === 'cascade') score += 60;
                if (id === 'conversation') score += 60;
                if (id === 'chat') score += 56;
                if (id === 'thread') score += 54;
                if (id === 'messages') score += 50;
                if (id === 'history') score += 46;
                if (id === 'session') score += 44;
                if (parentTestId === 'aux-pane-split') score += 42;
                if (testId === 'aux-pane-split') score += 38;
                if (id.includes('cascade')) score += 20;
                if (id.includes('conversation')) score += 20;
                if (id.includes('chat')) score += 12;
                if (id.includes('thread')) score += 12;
                if (id.includes('message')) score += 10;
                if (className.includes('cascade')) score += 8;
                if (className.includes('conversation')) score += 8;
                if (className.includes('chat')) score += 6;
                if (className.includes('thread')) score += 6;
                if (hasComposer) score += 20;
                if (hasMessageLike) score += 14;
                if (text.length > 1200) score += 8;
                if (text.length > 400) score += 4;
                if (className.includes('titlebar')) score -= 50;
                if (className.includes('quick-input') || className.includes('command')) score -= 25;
                return { el, score };
            })
            .sort((a, b) => b.score - a.score);

        const cascade = ranked.length > 0 && ranked[0].score > 0 ? ranked[0].el : null;
        const controlsRoot = cascade || document.body;
        const fullBodyHtml = document.body.outerHTML;

        const surfaceSignals = {
            hasCascade: !!cascade,
            hasComposer: !!controlsRoot.querySelector('[data-lexical-editor="true"][contenteditable="true"], [contenteditable="true"][role="textbox"], [contenteditable="true"][role="combobox"], textarea'),
            hasMessages: !!controlsRoot.querySelector('[data-message-id], [data-testid*="message" i], [class*="message"], article, [role="article"]'),
            hasCommandPalette: !!document.querySelector('.quick-input-widget, [id*="quickInput" i], [aria-label*="Type a command" i]'),
            hasQuickPick: !!document.querySelector('.quick-input-widget, [class*="quick-input" i], [class*="quickpick" i]'),
            locationHref: String(location.href || '')
        };

        let cleanHtml = fullBodyHtml;
        if (cascade) {
            // Stamp exact 1-to-1 click IDs on interactive elements before cloning so
            // mobile taps hit the exact live DOM element in O(1) without fragile :nth-of-type shifts.
            const interactiveEls = cascade.querySelectorAll('button, [role="button"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="checkbox"], a[href]');
            for (let idx = 0; idx < interactiveEls.length; idx++) {
                interactiveEls[idx].setAttribute('data-ag-cid', 'c' + idx);
            }
            const clone = cascade.cloneNode(true);
            const composer = clone.querySelector('[data-lexical-editor="true"][contenteditable="true"], [contenteditable="true"][role="textbox"], [contenteditable="true"][role="combobox"]');
            if (composer) {
                // Remove ONLY the text composer (#antigravity.agentSidePanelInputBox or form/composer)
                // so sibling approval/permission cards ("Allow", "Reject", "Run") inside
                // [data-testid="agent-input-box"] stay visible and clickable on mobile.
                const removableByClass =
                    composer.closest('#antigravity\\\\.agentSidePanelInputBox') ||
                    composer.closest('form, [class*="composer"], [id*="input" i], [id*="composer"]') ||
                    composer.closest('[data-testid="agent-input-box"]');
                // Only use the cascade>child fallback if the cascade has multiple direct children.
                // With a single child, that child contains both messages AND the composer — removing
                // it would wipe all message content from the snapshot.
                const cascadeChild = composer.closest(
                    'div[id^="cascade"] > div, div[id^="conversation"] > div, div[id^="chat"] > div, div[id^="thread"] > div, div[id^="messages"] > div, div[id^="history"] > div, div[id^="session"] > div'
                );
                const cascadeChildSafe = cascadeChild &&
                    cascadeChild.parentElement &&
                    cascadeChild.parentElement.children.length > 1 ? cascadeChild : null;
                const removable = removableByClass || cascadeChildSafe;
                if (removable && removable !== clone) removable.remove();
            }
            // Strip desktop-only chrome that clutters mobile mirrors
            clone.querySelectorAll('[data-testid="conversation-navigator"], [data-testid="overlay-scrollbar"]').forEach((el) => {
                if (el !== clone) el.remove();
            });
            cleanHtml = clone.outerHTML;
        }

        let allCSS = '';
        for (const sheet of document.styleSheets) {
            try {
                for (const rule of sheet.cssRules) {
                    allCSS += rule.cssText + '\\n';
                }
            } catch (e) { }
        }
        
        const rootStyles = window.getComputedStyle(document.documentElement);
        const bodyStyles = window.getComputedStyle(document.body);

        const controls = collectControls(cascade || document.body);
        return {
            html: cleanHtml,
            controlsHtml: fullBodyHtml,
            controlsMeta: controls,
            isGenerating: controls.isGenerating ?? false,
            surfaceSignals,
            css: allCSS,
            backgroundColor: bodyStyles.backgroundColor,
            color: bodyStyles.color,
            fontFamily: bodyStyles.fontFamily,
            themeClass: [document.documentElement.className, document.body.className].filter(Boolean).join(' '),
            themeAttr: document.documentElement.getAttribute('data-theme') || '',
            colorScheme: rootStyles.colorScheme || 'dark',
            bodyBg: bodyStyles.backgroundColor,
            bodyColor: bodyStyles.color,
            rootStyle: document.documentElement.getAttribute('style') || ''
        };
    } catch (e) {
        const err = (() => {
            try {
                const anyErr = e && typeof e === 'object' ? e : {};
                return {
                    name: anyErr && anyErr.name ? String(anyErr.name) : undefined,
                    message: anyErr && anyErr.message ? String(anyErr.message) : undefined,
                    stack: anyErr && anyErr.stack ? String(anyErr.stack) : undefined,
                    toString: String(e)
                };
            } catch {
                return { toString: 'error serializing error' };
            }
        })();
        return { error: err };
    }
})()`;

// Service Methods

type SnapshotDebugContext = {
    id: number;
    exceptionDetails?: {
        text?: string;
        lineNumber?: number;
        columnNumber?: number;
        exception?: {
            type?: string;
            subtype?: string;
            description?: string;
            value?: string;
        };
    };
    result?: {
        type?: string;
        subtype?: string;
        description?: string;
        hasValue?: boolean;
        valueType?: string;
    };
    error?: string;
};

type SnapshotDebugResult = { snapshot?: Snapshot; errors: string[]; contexts: SnapshotDebugContext[] };

function stringifyValue(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try {
        const seen = new Set();
        return JSON.stringify(value, (_key, val) => {
            if (typeof val === 'object' && val !== null) {
                if (seen.has(val)) return '[Circular]';
                seen.add(val);
            }
            return val;
        });
    } catch {
        try {
            return util.inspect(value, { depth: 3, breakLength: 120 });
        } catch {
            return String(value);
        }
    }
}

function formatException(details: any): string {
    if (!details) return 'unknown exception';
    const text = stringifyValue(details.text || details.exception?.description || details.exception?.value);
    const line = typeof details.lineNumber === 'number' ? ` line ${details.lineNumber}` : '';
    const col = typeof details.columnNumber === 'number' ? ` col ${details.columnNumber}` : '';
    return `${text || 'exception'}${line}${col}`.trim();
}

async function captureSnapshotInternal(cdp: CDPConnection): Promise<SnapshotDebugResult> {
    const errors: string[] = [];
    const contexts: SnapshotDebugContext[] = [];

    for (const ctx of cdp.contexts) {
        const ctxDiag: SnapshotDebugContext = { id: ctx.id };
        try {
            const result = await cdp.call("Runtime.evaluate", {
                expression: CAPTURE_SCRIPT,
                returnByValue: true,
                contextId: ctx.id
            });

            const exceptionDetails = (result as any)?.exceptionDetails;
            if (exceptionDetails) {
                ctxDiag.exceptionDetails = {
                    text: exceptionDetails.text,
                    lineNumber: exceptionDetails.lineNumber,
                    columnNumber: exceptionDetails.columnNumber,
                    exception: exceptionDetails.exception ? {
                        type: exceptionDetails.exception.type,
                        subtype: exceptionDetails.exception.subtype,
                        description: exceptionDetails.exception.description,
                        value: stringifyValue(exceptionDetails.exception.value)
                    } : undefined
                };
                errors.push(`ctx ${ctx.id}: ${formatException(exceptionDetails)}`);
                continue;
            }

            if (result.result?.value) {
                const snapshot = result.result.value as Snapshot;
                if (snapshot.error) {
                    ctxDiag.error = stringifyValue(snapshot.error);
                    errors.push(`ctx ${ctx.id}: ${stringifyValue(snapshot.error)}`);
                    continue;
                }

                // Convert vscode-file:// icons to base64 in both HTML and CSS
                snapshot.html = convertVsCodeIcons(snapshot.html);
                snapshot.css = convertVsCodeIcons(snapshot.css);

                // Run generation probe in the MAIN world (no contextId) since the
                // snapshot frame is a sub-frame that doesn't have the input box.
                try {
                    const probeResult = await cdp.call("Runtime.evaluate", {
                        expression: GENERATION_PROBE_SCRIPT,
                        returnByValue: true
                    });
                    const probeVal = probeResult?.result?.value;
                    if (probeVal && !probeVal.error) {
                        (snapshot as any).isGenerating = probeVal.isGenerating ?? false;
                        (snapshot as any).hasActiveBackgroundTasks = Boolean(probeVal.hasActiveBackgroundTasks);
                        (snapshot as any).backgroundStatus = probeVal.backgroundStatus || null;
                    }
                } catch { /* generation probe is best-effort */ }

                return { snapshot, errors, contexts };
            }

            if (result.result) {
                const type = (result.result as any).type || 'unknown';
                const subtype = (result.result as any).subtype || '';
                const desc = (result.result as any).description || '';
                ctxDiag.result = {
                    type,
                    subtype,
                    description: desc,
                    hasValue: Object.prototype.hasOwnProperty.call(result.result, 'value'),
                    valueType: typeof (result.result as any).value
                };
                const meta = [type, subtype].filter(Boolean).join('/');
                errors.push(`ctx ${ctx.id}: empty result (${meta || 'n/a'}${desc ? ` - ${desc}` : ''})`);
            } else {
                errors.push(`ctx ${ctx.id}: empty result (no result object)`);
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : stringifyValue(err);
            ctxDiag.error = message;
            errors.push(`ctx ${ctx.id}: ${message}`);
        } finally {
            contexts.push(ctxDiag);
        }
    }

    // Fallback: try main world without contextId
    try {
        const result = await cdp.call("Runtime.evaluate", {
            expression: CAPTURE_SCRIPT,
            returnByValue: true
        });

        const exceptionDetails = (result as any)?.exceptionDetails;
        if (exceptionDetails) {
            errors.push(`default context: ${formatException(exceptionDetails)}`);
        } else if (result.result?.value) {
            const snapshot = result.result.value as Snapshot;
            if (!snapshot.error) {
                snapshot.html = convertVsCodeIcons(snapshot.html);
                snapshot.css = convertVsCodeIcons(snapshot.css);
                return { snapshot, errors, contexts };
            }
            errors.push(`default context: ${stringifyValue(snapshot.error)}`);
        } else {
            errors.push('default context: empty result');
        }
    } catch (err) {
        const message = err instanceof Error ? err.message : stringifyValue(err);
        errors.push(`default context: ${message}`);
    }

    return { errors, contexts };
}

export async function captureSnapshot(cdp: CDPConnection): Promise<Snapshot | null> {
    const { snapshot } = await captureSnapshotInternal(cdp);
    return snapshot ?? null;
}

export async function captureSnapshotDebug(cdp: CDPConnection): Promise<SnapshotDebugResult> {
    return captureSnapshotInternal(cdp);
}

export async function injectMessage(cdp: CDPConnection, text: string): Promise<InjectResult> {
    const safeText = JSON.stringify(text);

    const EXPRESSION = `(async () => {
        // Find visible editor - Broad discovery
        const editorSelectors = [
            '[data-testid="agent-input-box"] [data-lexical-editor="true"][contenteditable="true"]',
            '[data-testid="agent-input-box"] [contenteditable="true"]',
            '#conversation [data-lexical-editor="true"][contenteditable="true"]',
            '#cascade [data-lexical-editor="true"][contenteditable="true"]',
            '#chat [data-lexical-editor="true"][contenteditable="true"]',
            '#thread [data-lexical-editor="true"][contenteditable="true"]',
            '[data-lexical-editor="true"][contenteditable="true"]',
            '[contenteditable="true"][role="combobox"]',
            '[contenteditable="true"][role="textbox"]',
            'div.max-h-\\\\[300px\\\\].rounded.cursor-text'
        ];

        let editor = null;
        for (const sel of editorSelectors) {
            const el = [...document.querySelectorAll(sel)].filter(e => e.offsetParent !== null).at(-1);
            if (el) {
                editor = el;
                break;
            }
        }

        if (!editor) return { ok:false, reason:"editor_not_found" };

        const selectAllInEditor = () => {
            editor.focus();
            try {
                const range = document.createRange();
                range.selectNodeContents(editor);
                const sel = window.getSelection();
                if (sel) {
                    sel.removeAllRanges();
                    sel.addRange(range);
                }
            } catch {}
        };

        const readEditorText = () => (editor.innerText || editor.textContent || '').trim();
        const targetText = ${safeText};
        const expectedTrimmed = targetText.trim();

        // Clear any existing draft cleanly
        selectAllInEditor();
        if (readEditorText().length > 0) {
            try {
                editor.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "deleteContentBackward" }));
            } catch {}
            try { document.execCommand?.("delete", false, null); } catch {}
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            selectAllInEditor();
        }

        // Strategy 1 (Primary for Antigravity 2.0 / Lexical): ClipboardEvent('paste')
        // Works reliably even when the OOPIF iframe is unfocused and updates Lexical's internal EditorState.
        // Poll up to 300ms for Lexical to commit the text so we never fall through and double-insert.
        let inserted = false;
        try {
            const dt = new DataTransfer();
            dt.setData("text/plain", targetText);
            editor.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
            for (let i = 0; i < 6; i++) {
                await new Promise(r => setTimeout(r, 50));
                const cur = readEditorText();
                if (cur.length > 0 && (!expectedTrimmed || cur.includes(expectedTrimmed.slice(0, 40)))) {
                    inserted = true;
                    break;
                }
            }
        } catch {}

        // Strategy 2: execCommand('insertText')
        if (!inserted) {
            selectAllInEditor();
            try {
                document.execCommand?.("insertText", false, targetText);
                for (let i = 0; i < 4; i++) {
                    await new Promise(r => setTimeout(r, 40));
                    const cur = readEditorText();
                    if (cur.length > 0 && (!expectedTrimmed || cur.includes(expectedTrimmed.slice(0, 40)))) {
                        inserted = true;
                        break;
                    }
                }
            } catch {}
        }

        // Strategy 3: beforeinput / input events (do not pre-mutate textContent if Lexical handles beforeinput)
        if (!inserted) {
            selectAllInEditor();
            try {
                editor.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: targetText }));
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                const cur = readEditorText();
                if (cur.length > 0) inserted = true;
            } catch {}
        }

        if (!inserted) {
            editor.textContent = targetText;
            editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: targetText }));
        }

        // Submit Button Discovery — poll briefly for React/Lexical to enable the Send button
        // before clicking it once (never both click and press Enter).
        const submitSelectors = [
            'button[data-testid="send-button"]',
            'svg.lucide-arrow-right',
            'svg.lucide-arrow-up',
            'button[aria-label*="Send"]',
            'button[aria-label*="Submit"]'
        ];

        let submit = null;
        for (let attempt = 0; attempt < 6; attempt++) {
            for (const sel of submitSelectors) {
                const el = document.querySelector(sel)?.closest("button");
                if (el && !el.disabled && el.offsetParent !== null) {
                    submit = el;
                    break;
                }
            }
            if (submit) break;
            await new Promise(r => setTimeout(r, 50));
        }

        if (submit) {
            submit.click();
            return { ok:true, method:"click_submit" };
        }

        editor.dispatchEvent(new KeyboardEvent("keydown", { bubbles:true, cancelable:true, key:"Enter", code:"Enter", keyCode:13, which:13 }));
        editor.dispatchEvent(new KeyboardEvent("keyup", { bubbles:true, cancelable:true, key:"Enter", code:"Enter", keyCode:13, which:13 }));
        
        return { ok:true, method:"enter_keypress" };
    })()`;

    let lastResult: InjectResult = { ok: false, reason: "no_context" };

    for (const ctx of cdp.contexts) {
        try {
            const result = await cdp.call("Runtime.evaluate", {
                expression: EXPRESSION,
                returnByValue: true,
                awaitPromise: true,
                contextId: ctx.id
            });

            const injResult = result.result?.value as InjectResult | undefined;

            if (injResult) {
                if (injResult.ok) return injResult;
                lastResult = injResult;
            }
        } catch { }
    }

    // Fallback: main world (no contextId) — handles cases where no sub-contexts
    // were captured during the 1-second wait in connectCDP.
    try {
        const result = await cdp.call("Runtime.evaluate", {
            expression: EXPRESSION,
            returnByValue: true,
            awaitPromise: true
        });
        const injResult = result.result?.value as InjectResult | undefined;
        if (injResult?.ok) return injResult;
        if (injResult) lastResult = injResult;
    } catch { }

    return lastResult;
}

export async function clickElement(
    cdp: CDPConnection,
    text?: string,
    tag?: string,
    x?: number,
    y?: number,
    selector?: string
): Promise<ClickResult> {
    // Smart Click Script
    const CLICK_SCRIPT = `(() => {
        const textToFind = ${JSON.stringify(text || '')};
        const tagToFind = ${JSON.stringify(tag || '*')};
        const targetX = ${JSON.stringify(x)};
        const targetY = ${JSON.stringify(y)};
        const selectorToFind = ${JSON.stringify(selector || '')};
        
        function isVisible(el) {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
        }

        function clickElement(el) {
             const rect = el.getBoundingClientRect();
             const clickX = targetX || (rect.left + rect.width / 2);
             const clickY = targetY || (rect.top + rect.height / 2);

             const opts = {
                 bubbles: true,
                 cancelable: true,
                 view: window,
                 button: 0,
                 buttons: 1,
                 clientX: clickX,
                 clientY: clickY,
                 screenX: clickX,
                 screenY: clickY
             };

             // Proper browser event order (pointerdown -> mousedown -> pointerup -> mouseup -> native click)
             // so Base UI (@base-ui/react) and Radix triggers/menuitems open and select cleanly.
             try { el.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch(e) {}
             el.dispatchEvent(new MouseEvent('mousedown', opts));
             try { el.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 })); } catch(e) {}
             el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
             if (typeof el.click === 'function') {
                 el.click();
             } else {
                 el.dispatchEvent(new MouseEvent('click', { ...opts, buttons: 0 }));
             }
             
             if (['INPUT', 'TEXTAREA'].includes(el.tagName) || el.getAttribute('contenteditable') === 'true') {
                 el.focus();
             }
        }

        // Recursive search that enters Shadow DOM
        function findInTree(root, predicate) {
            if (!root) return null;
            
            // Try standard query selector first for speed if it's an element/doc
            if (root.querySelector && selectorToFind) {
                try {
                    const found = root.querySelector(selectorToFind);
                    if (found && isVisible(found)) return found;
                } catch(e) {}
            }

            const elements = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
            for (const el of elements) {
                if (predicate(el)) return el;
                if (el.shadowRoot) {
                    const found = findInTree(el.shadowRoot, predicate);
                    if (found) return found;
                }
            }
            return null;
        }

        // 0. Special action: dismiss any open popup/menu cleanly on the host IDE
        if (selectorToFind === '__dismiss_menu__') {
            const escOpts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
            (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', escOpts));
            document.dispatchEvent(new KeyboardEvent('keydown', escOpts));
            const openTrigger = document.querySelector('button[data-testid="model-selector-trigger"][aria-expanded="true"]');
            if (openTrigger) openTrigger.click();
            return { success: true, method: 'dismiss_menu', target: 'Escape' };
        }

        // 1. Selector (Highest Priority — O(1) direct querySelector fast-path)
        if (selectorToFind) {
            try {
                const direct = document.querySelector(selectorToFind);
                if (direct && isVisible(direct)) {
                    clickElement(direct);
                    return { success: true, method: 'selector_hit', target: selectorToFind };
                }
            } catch(e) {}
            // Only do deep Shadow-DOM walk if it's not a stale data-ag-cid stamp
            if (!selectorToFind.includes('data-ag-cid')) {
                const el = findInTree(document, (e) => {
                    try { return e.matches && e.matches(selectorToFind) && isVisible(e); } catch(err) { return false; }
                });
                if (el) {
                    clickElement(el);
                    return { success: true, method: 'selector_hit', target: selectorToFind };
                }
            }
        }

        // 2. Precise text match (Shadow-aware, preferring open menus/popups & interactive elements)
        if (textToFind && textToFind.length > 0) {
            const normText = (el) => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
            const openMenus = Array.from(document.querySelectorAll('[data-base-ui-portal] [role="menu"], [role="menu"][data-open], [role="listbox"][data-open], [data-base-ui-portal]'));
            let menuMatch = null;
            for (const menu of openMenus) {
                const items = Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], button, [role="button"]')).filter(isVisible);
                menuMatch = items.find((el) => normText(el) === textToFind)
                    || items.find((el) => normText(el).toLowerCase().startsWith(textToFind.toLowerCase()))
                    || items.find((el) => normText(el).toLowerCase().includes(textToFind.toLowerCase()));
                if (menuMatch) break;
            }
            if (menuMatch) {
                clickElement(menuMatch);
                return { success: true, method: 'menu_text_hit', target: textToFind };
            }

            // Prefer exact button / interactive element match (e.g. "Yes", "No", "Allow", "Reject", "Run")
            // using the last visible match so active/bottom-most prompts win over old turns.
            const interactiveCandidates = Array.from(document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="radio"], [role="checkbox"], a[href]')).filter(isVisible);
            const exactBtn = interactiveCandidates.filter((el) => normText(el) === textToFind).at(-1)
                || interactiveCandidates.filter((el) => normText(el).toLowerCase() === textToFind.toLowerCase()).at(-1);
            if (exactBtn) {
                clickElement(exactBtn);
                return { success: true, method: 'button_text_hit', target: textToFind };
            }

            const match = findInTree(document, (el) => {
                const tag = el.tagName.toLowerCase();
                const isCorrectTag = tagToFind === '*' || tag === tagToFind.toLowerCase();
                if (!isCorrectTag) return false;
                
                const text = normText(el);
                return text === textToFind && isVisible(el);
            }) || findInTree(document, (el) => {
                const tag = el.tagName.toLowerCase();
                const isCorrectTag = tagToFind === '*' || tag === tagToFind.toLowerCase();
                if (!isCorrectTag) return false;
                
                const text = normText(el);
                return text.includes(textToFind) && isVisible(el);
            });
            
            if (match) {
                let interactive = match;
                let parent = match.parentElement || (match.parentNode && match.parentNode.host ? match.parentNode.host : null);
                while (parent && parent !== document.body) {
                    const tag = parent.tagName.toLowerCase();
                    const role = parent.getAttribute ? parent.getAttribute('role') : '';
                    if (tag === 'button' || tag === 'a' || role === 'button' || role === 'menuitem' || role === 'menuitemradio' || role === 'option') {
                        interactive = parent;
                        break;
                    }
                    parent = parent.parentElement || (parent.parentNode && parent.parentNode.host ? parent.parentNode.host : null);
                }

                clickElement(interactive);
                return { success: true, method: 'text_hit', target: textToFind };
            }
        }

        // 3. Fallback: Coordinate-based interaction (only when selector and text did not match)
        if (typeof targetX === 'number' && typeof targetY === 'number') {
            const el = document.elementFromPoint(targetX, targetY);
            if (el) {
                let interactive = el;
                let parent = el.parentElement;
                while (parent && parent !== document.body) {
                    const tag = parent.tagName.toLowerCase();
                    if (tag === 'button' || tag === 'a' || parent.getAttribute('role') === 'button' || parent.onclick) {
                        interactive = parent;
                        break;
                    }
                    parent = parent.parentElement;
                }
                clickElement(interactive);
                return { success: true, method: 'coordinate_hit', target: interactive.tagName };
            }
        }

        return { success: false, error: 'No element found' };
    })()`;

    for (const ctx of cdp.contexts) {
        try {
            const result = await cdp.call("Runtime.evaluate", {
                expression: CLICK_SCRIPT,
                returnByValue: true,
                awaitPromise: true,
                contextId: ctx.id
            });

            const val = result.result?.value as ClickResult;
            if (val && val.success) {
                return val;
            }
        } catch (e) { }
    }

    // Fallback: main world (no contextId)
    try {
        const result = await cdp.call("Runtime.evaluate", {
            expression: CLICK_SCRIPT,
            returnByValue: true,
            awaitPromise: true
        });
        const val = result.result?.value as ClickResult;
        if (val && val.success) {
            return val;
        }
    } catch (e) { }

    return { success: false, reason: 'Could not find element' };
}

// Text patterns for "Add context"-style buttons (broadened to survive UI renames).
const ADD_CTX_PATTERNS = ['add context', 'add file', 'attach', 'upload context', 'context'];
// Text/aria patterns for the file/media sub-menu item.
const MEDIA_PATTERNS = ['media', 'file', 'files', 'image', 'images', 'photo', 'document', 'upload'];

export async function injectFile(cdp: CDPConnection, filePath: string, targetSelector?: string): Promise<InjectResult> {
    console.log(`[injectFile] Attempting injection for ${filePath} (selector: ${targetSelector || 'auto'})`);

    try {
        await cdp.call("Page.enable", {});
        await cdp.call("DOM.enable", {});
        await cdp.call("Page.setInterceptFileChooserDialog", { enabled: true });

        // Strategy 1: direct file-input injection — doesn't rely on UI button labels at all.
        // Try this first; it works when Antigravity pre-renders the input in the DOM.
        for (const ctx of cdp.contexts) {
            const direct = await tryDirectInputInjection(cdp, ctx.id, filePath, targetSelector);
            if (direct.ok) {
                console.log(`   [ctx:${ctx.id}] Direct injection succeeded`);
                return direct;
            }
        }

        // Strategy 2: UI interaction — find the attachment-opener button, click it,
        // then click the file/media sub-menu item, then inject into the revealed input.
        let targetCtxId: number | null = null;

        for (const ctx of cdp.contexts) {
            const res = await cdp.call("Runtime.evaluate", {
                expression: `(() => {
                    const patterns = ${JSON.stringify(ADD_CTX_PATTERNS)};
                    const el = Array.from(document.querySelectorAll('div, button, [role="button"]')).find(el => {
                        const text = (el.innerText || el.textContent || '').toLowerCase().trim();
                        const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                        const tip  = (el.getAttribute('data-tooltip-id') || el.getAttribute('data-testid') || '').toLowerCase();
                        return patterns.some(p => text.includes(p) || aria.includes(p) || tip.includes(p));
                    });
                    return !!el;
                })()`,
                contextId: ctx.id,
                returnByValue: true
            });
            if (res.result?.value) {
                targetCtxId = ctx.id;
                break;
            }
        }

        if (!targetCtxId) {
            console.log('   No attachment-opener button found in any context');
            return { ok: false, reason: 'ui_not_found' };
        }

        console.log(`   [ctx:${targetCtxId}] Found attachment-opener. Clicking...`);

        const clickResult = await cdp.call("Runtime.evaluate", {
            expression: `(async () => {
                try {
                    const addPatterns  = ${JSON.stringify(ADD_CTX_PATTERNS)};
                    const filePatterns = ${JSON.stringify(MEDIA_PATTERNS)};

                    const opener = Array.from(document.querySelectorAll('div, button, [role="button"]')).find(el => {
                        const text = (el.innerText || el.textContent || '').toLowerCase().trim();
                        const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                        const tip  = (el.getAttribute('data-tooltip-id') || el.getAttribute('data-testid') || '').toLowerCase();
                        return addPatterns.some(p => text.includes(p) || aria.includes(p) || tip.includes(p));
                    });
                    if (!opener) return 'no_opener';
                    opener.click();
                    await new Promise(r => setTimeout(r, 700));

                    // Find the visible file/media sub-menu item — prefer exact match first.
                    const candidates = Array.from(document.querySelectorAll(
                        'div, button, [role="button"], [role="menuitem"], [role="option"], li'
                    )).filter(el => el.offsetParent !== null);

                    const fileBtn = candidates.find(el => {
                        const text = (el.innerText || el.textContent || '').trim().toLowerCase();
                        const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                        return filePatterns.some(p => text === p || aria === p);
                    }) || candidates.find(el => {
                        const text = (el.innerText || el.textContent || '').trim().toLowerCase();
                        const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                        return filePatterns.some(p => text.includes(p) || aria.includes(p));
                    });

                    if (fileBtn) {
                        const label = (fileBtn.textContent || '').trim();
                        fileBtn.click();
                        return 'clicked:' + label;
                    }
                    return 'file_btn_not_found';
                } catch(e) { return 'error:' + e.toString(); }
            })()`,
            contextId: targetCtxId,
            awaitPromise: true
        });
        console.log(`   UI click result: ${clickResult.result?.value}`);

        // Retry loop: wait for the file input to appear after the menu animation.
        for (let attempt = 0; attempt < 6; attempt++) {
            const findInputRes = await cdp.call("Runtime.evaluate", {
                expression: `(() => {
                    const selector = ${JSON.stringify(targetSelector || '')};
                    let input = null;
                    if (selector) { try { input = document.querySelector(selector); } catch(e) {} }
                    if (!input) {
                        const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
                        input = inputs.find(i => i.offsetParent !== null) || inputs[0];
                    }
                    return input ? (input.dataset.agId = 'ag-' + Date.now()) : null;
                })()`,
                contextId: targetCtxId,
                returnByValue: true
            });

            const uid = findInputRes.result?.value;
            if (uid) {
                const ret = await cdp.call("Runtime.evaluate", {
                    expression: `document.querySelector('[data-ag-id="${uid}"]')`,
                    contextId: targetCtxId
                });
                if (ret.result?.objectId) {
                    const ok = await setFilesAndDispatch(cdp, ret.result.objectId, filePath);
                    if (ok) return { ok: true, method: 'ui_interaction_injection' };
                }
            }
            await new Promise(r => setTimeout(r, 300));
        }

        return { ok: false, reason: 'input_not_invokable' };

    } catch (e) {
        console.log('Injection failed:', (e as Error).message);
    }

    return { ok: false, reason: 'injection_error' };
}

async function setFilesAndDispatch(cdp: CDPConnection, objectId: string, filePath: string): Promise<boolean> {
    await cdp.call("DOM.setFileInputFiles", { files: [filePath], objectId });
    await cdp.call("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function() {
             const tracker = this._valueTracker;
             if (tracker) tracker.setValue('');
             this.dispatchEvent(new Event('input', { bubbles: true }));
             this.dispatchEvent(new Event('change', { bubbles: true }));
         }`
    });
    return true;
}

async function tryDirectInputInjection(
    cdp: CDPConnection,
    contextId: number,
    filePath: string,
    targetSelector?: string
): Promise<InjectResult> {
    try {
        const res = await cdp.call("Runtime.evaluate", {
            expression: `(() => {
                const selector = ${JSON.stringify(targetSelector || '')};
                let input = null;
                if (selector) {
                    try { input = document.querySelector(selector); } catch(e) {}
                }
                if (!input) {
                    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
                    // Prefer visible input but fall back to any
                    input = inputs.find(i => i.offsetParent !== null) || inputs[0];
                }
                return input ? (input.dataset.agId = 'ag-' + Date.now()) : null;
            })()`,
            contextId,
            returnByValue: true
        });

        const uid = res.result?.value;
        if (!uid) return { ok: false, reason: 'input_not_found' };

        const ret = await cdp.call("Runtime.evaluate", {
            expression: `document.querySelector('[data-ag-id="${uid}"]')`,
            contextId
        });

        if (ret.result && ret.result.objectId) {
            await setFilesAndDispatch(cdp, ret.result.objectId, filePath);
            return { ok: true, method: 'direct_input_injection' };
        }

        return { ok: false, reason: 'input_not_invokable' };
    } catch {
        return { ok: false, reason: 'input_not_invokable' };
    }
}

export async function probeVSCode(cdp: CDPConnection): Promise<any> {
    const PROBE_SCRIPT = `(async () => {
        const results = {
            vscode: typeof vscode !== 'undefined',
            ipcKeys: []
        };

        if (typeof vscode !== 'undefined' && vscode.ipcRenderer) {
            results.ipcKeys = Object.keys(vscode.ipcRenderer);
        }

        return results;
    })()`;

    const allProbes: any[] = [];
    for (const ctx of cdp.contexts) {
        try {
            const result = await cdp.call("Runtime.evaluate", {
                expression: PROBE_SCRIPT,
                returnByValue: true,
                awaitPromise: true,
                contextId: ctx.id
            });
            allProbes.push({ contextId: ctx.id, data: result.result?.value });
        } catch (e) {
            allProbes.push({ contextId: ctx.id, error: (e as Error).message });
        }
    }
    return { target: cdp.title, probes: allProbes };
}

export async function listModels(cdp: CDPConnection): Promise<any> {
    const SCRIPT = `(async () => {
        const trigger = document.querySelector('button[data-testid="model-selector-trigger"]');
        if (!trigger) return { ok: false, reason: 'model_selector_not_found' };
        const current = (trigger.innerText || trigger.textContent || '').replace(/\\s+/g, ' ').trim();
        const wasOpen = trigger.getAttribute('aria-expanded') === 'true';
        if (!wasOpen) {
            trigger.click();
            await new Promise(r => setTimeout(r, 250));
        }
        const rows = Array.from(document.querySelectorAll('[data-testid="model-selector-effort-group-row"], [data-base-ui-portal] [role="menuitem"]'));
        const seen = new Set();
        const models = [];
        for (const el of rows) {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
            if (!text || /view usage|upgrade to|google ai/i.test(text)) continue;
            const base = el.getAttribute('data-model-base') || text;
            if (seen.has(base)) continue;
            seen.add(base);
            models.push({
                name: base,
                label: text,
                hasReasoningLevels: el.getAttribute('aria-haspopup') === 'menu'
            });
        }
        if (!wasOpen) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
            if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
        }
        return { ok: true, current, models };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function setModel(cdp: CDPConnection, model: string, reasoningLevel?: string): Promise<any> {
    const safeModel = JSON.stringify(model);
    const safeLevel = JSON.stringify(reasoningLevel || '');
    const SCRIPT = `(async () => {
        const wantedModel = ${safeModel}.trim().toLowerCase();
        const wantedLevel = ${safeLevel}.trim().toLowerCase();
        const trigger = document.querySelector('button[data-testid="model-selector-trigger"]');
        if (!trigger) return { ok: false, reason: 'model_selector_not_found' };
        const before = (trigger.innerText || trigger.textContent || '').replace(/\\s+/g, ' ').trim();

        const dismiss = () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
            if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
        };

        const getVisibleMenus = () => Array.from(document.querySelectorAll('[data-base-ui-portal] [role="menu"]'))
            .filter(m => { const r = m.getBoundingClientRect(); return r.width > 0 && r.height > 0; });

        const waitForCondition = async (fn, timeoutMs = 1200, intervalMs = 50) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const val = fn();
                if (val) return val;
                await new Promise(r => setTimeout(r, intervalMs));
            }
            return fn();
        };

        if (trigger.getAttribute('aria-expanded') !== 'true') {
            trigger.click();
            await waitForCondition(() => {
                const r = Array.from(document.querySelectorAll('[data-testid="model-selector-effort-group-row"], [data-base-ui-portal] [role="menuitem"]'))
                    .filter(el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; });
                return r.length > 0 ? r : null;
            }, 1200, 50);
        }

        const rows = Array.from(document.querySelectorAll('[data-testid="model-selector-effort-group-row"], [data-base-ui-portal] [role="menuitem"]'))
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });

        const targetRow = rows.find(el => {
            const base = (el.getAttribute('data-model-base') || '').toLowerCase();
            return base && base === wantedModel;
        }) || rows.find(el => {
            const base = (el.getAttribute('data-model-base') || '').toLowerCase();
            const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
            return (base && base.includes(wantedModel)) || txt.includes(wantedModel);
        });

        if (!targetRow) {
            dismiss();
            return { ok: false, reason: 'model_not_found', requested: ${safeModel} };
        }

        const findSubmenuItems = () => {
            const menus = getVisibleMenus();
            if (menus.length < 2) return null;
            const items = Array.from(menus[menus.length - 1].querySelectorAll('[role="menuitem"], [role="menuitemradio"], button'))
                .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el !== targetRow; });
            return items.length > 0 ? items : null;
        };

        const openSubmenu = async (row) => {
            const rect = row.getBoundingClientRect();
            const opts = { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
            row.dispatchEvent(new PointerEvent('pointerenter', opts));
            row.dispatchEvent(new PointerEvent('pointermove', opts));
            row.dispatchEvent(new MouseEvent('mouseenter', opts));
            row.dispatchEvent(new MouseEvent('mouseover', opts));
            let items = await waitForCondition(findSubmenuItems, 500, 50);
            if (!items) {
                row.focus();
                row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true }));
                items = await waitForCondition(findSubmenuItems, 1000, 50);
            }
            return items;
        };

        const dispatchRealClick = (el) => {
            const r = el.getBoundingClientRect();
            const opts = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
            el.dispatchEvent(new PointerEvent('pointerdown', opts));
            el.dispatchEvent(new MouseEvent('mousedown', opts));
            el.dispatchEvent(new PointerEvent('pointerup', opts));
            el.dispatchEvent(new MouseEvent('mouseup', opts));
            el.click();
        };

        const matchesWantedModel = (label) => {
            const norm = String(label || '').replace(/\\s+/g, ' ').trim().toLowerCase();
            if (!norm) return false;
            if (norm.includes(wantedModel)) return true;
            // Also match when user/caller omits "gemini 4 " or similar prefix/suffix words
            const words = wantedModel.split(/\\s+/).filter(w => w.length > 1);
            return words.length > 0 && words.every(w => norm.includes(w));
        };

        // If a reasoning/effort level is requested and the row opens a submenu, hover / ArrowRight
        // (do NOT click targetRow first — clicking selects the default level and closes the menu!).
        if (wantedLevel && targetRow.getAttribute('aria-haspopup') === 'menu') {
            const visibleSub = await openSubmenu(targetRow);

            if (visibleSub && visibleSub.length > 0) {
                const levelEl = visibleSub.find(el => {
                    const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                    return txt === wantedLevel;
                }) || visibleSub.find(el => {
                    const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                    return txt.startsWith(wantedLevel + ' ') || txt.includes(wantedLevel);
                });

                if (levelEl) {
                    const selectedLevel = (levelEl.innerText || '').replace(/\\s+/g, ' ').trim();
                    dispatchRealClick(levelEl);
                    await new Promise(r => setTimeout(r, 250));
                    const after = (trigger.innerText || trigger.textContent || '').replace(/\\s+/g, ' ').trim();
                    return { ok: true, before, after, selectedLevel };
                }

                const availableLevels = visibleSub.map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
                dismiss();
                return { ok: false, reason: 'reasoning_level_not_found', requestedLevel: ${safeLevel}, availableLevels };
            }

            // Fallback: if the submenu failed to open, select the model at its default level instead of failing
            dispatchRealClick(targetRow);
            await new Promise(r => setTimeout(r, 250));
            const after = (trigger.innerText || trigger.textContent || '').replace(/\\s+/g, ' ').trim();
            if (!matchesWantedModel(after) && !matchesWantedModel(before)) {
                dismiss();
                return { ok: false, reason: 'model_switch_not_applied', before, after, requested: ${safeModel}, requestedLevel: ${safeLevel} };
            }
            return {
                ok: true,
                before,
                after,
                selectedLevel: null,
                requestedLevel: ${safeLevel},
                fallbackUsed: true,
                warning: 'Effort submenu did not open; selected model with default effort level.'
            };
        }

        // Direct model switch (no reasoningLevel specified):
        // If the row has an effort submenu, prefer opening it and clicking the active/Medium/first level
        // if a direct click doesn't commit the switch.
        let selectedLevel = null;
        if (targetRow.getAttribute('aria-haspopup') === 'menu') {
            const subItems = await openSubmenu(targetRow);
            if (subItems && subItems.length > 0) {
                const preferred = subItems.find(el => el.getAttribute('aria-checked') === 'true')
                    || subItems.find(el => /^medium\\b/i.test((el.innerText || '').trim()))
                    || subItems[0];
                if (preferred) {
                    selectedLevel = (preferred.innerText || '').replace(/\\s+/g, ' ').trim();
                    dispatchRealClick(preferred);
                    await new Promise(r => setTimeout(r, 250));
                }
            } else {
                dispatchRealClick(targetRow);
                await new Promise(r => setTimeout(r, 250));
            }
        } else {
            dispatchRealClick(targetRow);
            await new Promise(r => setTimeout(r, 250));
        }

        // If the menu is still open, pick the preferred item or dismiss cleanly
        if (trigger.getAttribute('aria-expanded') === 'true') {
            const menus = getVisibleMenus();
            if (menus.length > 1) {
                const subItems = Array.from(menus[menus.length - 1].querySelectorAll('[role="menuitem"], [role="menuitemradio"], button'))
                    .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
                const preferred = subItems.find(el => /^medium\\b/i.test((el.innerText || '').trim())) || subItems[0];
                if (preferred) {
                    selectedLevel = (preferred.innerText || '').replace(/\\s+/g, ' ').trim();
                    dispatchRealClick(preferred);
                    await new Promise(r => setTimeout(r, 250));
                }
            }
            if (trigger.getAttribute('aria-expanded') === 'true') dismiss();
        }

        const after = (trigger.innerText || trigger.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!matchesWantedModel(after) && !matchesWantedModel(before)) {
            return { ok: false, reason: 'model_switch_not_applied', before, after, requested: ${safeModel} };
        }
        return { ok: true, before, after, ...(selectedLevel ? { selectedLevel } : {}) };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function getUsage(cdp: CDPConnection): Promise<any> {
    const SCRIPT = `(async () => {
        const trigger = document.querySelector('button[data-testid="model-selector-trigger"]');
        if (!trigger) return { ok: false, reason: 'model_selector_not_found' };
        const dismiss = () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
            if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
        };

        if (trigger.getAttribute('aria-expanded') !== 'true') {
            trigger.click();
            await new Promise(r => setTimeout(r, 250));
        }

        const items = Array.from(document.querySelectorAll('[data-base-ui-portal] [role="menuitem"], [data-base-ui-portal] button'));
        const usageItem = items.find(el => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && /view usage/i.test(el.innerText || '');
        });
        if (!usageItem) {
            dismiss();
            return { ok: false, reason: 'usage_menu_not_found' };
        }

        const rect = usageItem.getBoundingClientRect();
        const opts = { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
        usageItem.dispatchEvent(new PointerEvent('pointerenter', opts));
        usageItem.dispatchEvent(new MouseEvent('mouseenter', opts));
        usageItem.click();
        await new Promise(r => setTimeout(r, 350));

        const menus = Array.from(document.querySelectorAll('[data-base-ui-portal] [role="menu"], [role="dialog"]'))
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        const usagePanel = menus.find(el => /weekly limit|5h limit/i.test(el.innerText || '')) || menus[menus.length - 1];
        const rawText = usagePanel ? (usagePanel.innerText || '').trim() : '';

        dismiss();
        return { ok: !!rawText, usage: rawText };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function listConversations(cdp: CDPConnection): Promise<any> {
    const SCRIPT = `(() => {
        const rows = Array.from(document.querySelectorAll('[data-testid="conversation-row-sidebar"]'));
        return {
            ok: true,
            conversations: rows.map((el, idx) => ({
                index: idx,
                title: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim(),
                active: el.getAttribute('aria-current') === 'page' || el.getAttribute('data-active') === 'true'
            }))
        };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true });
    return res?.result?.value || { ok: false, conversations: [] };
}

export async function newConversation(cdp: CDPConnection): Promise<any> {
    const SCRIPT = `(() => {
        const btn = document.querySelector('button[data-testid="extension-new-conversation"], a[data-testid="new-conversation-button"]');
        if (!btn) return { ok: false, reason: 'new_conversation_button_not_found' };
        btn.click();
        return { ok: true };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function switchConversation(cdp: CDPConnection, title: string): Promise<any> {
    const safeTitle = JSON.stringify(title);
    const SCRIPT = `(() => {
        const q = ${safeTitle}.trim().toLowerCase();
        const rows = Array.from(document.querySelectorAll('[data-testid="conversation-row-sidebar"]'));
        const match = rows.find(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase().includes(q));
        if (!match) return { ok: false, reason: 'conversation_not_found', requested: ${safeTitle} };
        match.click();
        return { ok: true, title: (match.innerText || match.textContent || '').replace(/\\s+/g, ' ').trim() };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function searchConversations(cdp: CDPConnection, query: string): Promise<any> {
    const safeQuery = JSON.stringify(query);
    const SCRIPT = `(async () => {
        const q = ${safeQuery}.trim();
        const searchBtn = document.querySelector('button[data-testid="sidebar-search-button"]');
        if (!searchBtn) {
            // Fallback: filter visible sidebar rows directly
            const rows = Array.from(document.querySelectorAll('[data-testid="conversation-row-sidebar"]'))
                .map(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim())
                .filter(t => t.toLowerCase().includes(q.toLowerCase()));
            return { ok: true, method: 'sidebar_filter', query: q, results: rows };
        }

        searchBtn.click();
        await new Promise(r => setTimeout(r, 250));

        const input = document.querySelector('input[type="search"], input[placeholder*="Search" i], [role="dialog"] input, [data-base-ui-portal] input');
        if (input) {
            input.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(input, q);
            else input.value = q;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            await new Promise(r => setTimeout(r, 350));
        }

        const dialog = document.querySelector('[role="dialog"], [data-base-ui-portal]');
        const items = dialog
            ? Array.from(dialog.querySelectorAll('[role="option"], [role="listitem"], [data-testid*="conversation"], button'))
                .filter(el => {
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                })
                .map(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim())
                .filter(t => t && t.length > 2 && !/^(close|clear|search)$/i.test(t))
            : [];

        // Dismiss search dialog cleanly
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
        const deduped = Array.from(new Set(items)).slice(0, 25);
        return { ok: true, method: 'search_dialog', query: q, results: deduped };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, results: [] };
}

export async function getPendingPrompts(cdp: CDPConnection): Promise<any> {
    const SCRIPT = `(() => {
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const visible = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
        };
        const actionPat = /^(yes|no|allow|reject|approve|deny|run|accept|continue|cancel|confirm|skip|always allow|allow once|accept all|reject all|proceed|submit|other)/i;
        const containers = Array.from(document.querySelectorAll('[data-testid="agent-input-box"], [role="dialog"], [role="alertdialog"], [role="radiogroup"]')).filter(visible);
        const prompts = [];
        for (const box of containers) {
            const btns = Array.from(box.querySelectorAll('button, [role="button"], [role="radio"], [role="option"]'))
                .filter(visible)
                .map(el => ({
                    text: norm(el.innerText || el.textContent || ''),
                    aria: norm(el.getAttribute('aria-label') || ''),
                    selector: el.getAttribute('data-ag-cid') ? '[data-ag-cid="' + el.getAttribute('data-ag-cid') + '"]' : null,
                    disabled: Boolean(el.disabled)
                }))
                .filter(b => b.text && b.text.length <= 80 && !b.disabled && (actionPat.test(b.text) || box.getAttribute('role') === 'radiogroup'));
            if (btns.length === 0) continue;
            const fullText = norm(box.innerText || box.textContent || '');
            const codeEl = box.querySelector('pre, code');
            prompts.push({
                promptType: box.getAttribute('role') === 'radiogroup' ? 'choice' : (btns.some(b => /allow|reject|run|approve/i.test(b.text)) ? 'approval' : 'question'),
                questionText: fullText.slice(0, 600),
                commandPreview: codeEl ? norm(codeEl.textContent || '').slice(0, 300) : null,
                options: btns
            });
        }
        return { ok: true, count: prompts.length, prompts };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true });
    return res?.result?.value || { ok: false, count: 0, prompts: [] };
}

export async function expandStep(cdp: CDPConnection, index?: number, matchText?: string): Promise<any> {
    const safeIdx = typeof index === 'number' ? index : -1;
    const safeMatch = JSON.stringify(matchText || '');
    const SCRIPT = `(async () => {
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const matchQ = ${safeMatch}.trim().toLowerCase();
        const btns = Array.from(document.querySelectorAll('button[data-testid="worked-for-collapsible"], button[data-testid="step-plan-chip"]'))
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        if (btns.length === 0) return { ok: false, reason: 'no_collapsible_steps_found' };
        let target = null;
        if (matchQ) {
            target = btns.filter(b => norm(b.innerText || '').toLowerCase().includes(matchQ)).at(-1) || null;
        } else if (${safeIdx} >= 0 && ${safeIdx} < btns.length) {
            target = btns[${safeIdx}];
        } else {
            target = btns.at(-1);
        }
        if (!target) return { ok: false, reason: 'step_not_found', totalSteps: btns.length };
        const label = norm(target.innerText || '');
        if (target.getAttribute('aria-expanded') === 'false') {
            target.click();
            await new Promise(r => setTimeout(r, 250));
        }
        const wrapper = target.closest('.relative') || target.parentElement;
        const details = wrapper ? norm(wrapper.innerText || '').slice(0, 4000) : label;
        return { ok: true, label, totalSteps: btns.length, expanded: target.getAttribute('aria-expanded') !== 'false', details };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function rateResponse(cdp: CDPConnection, rating: 'up' | 'down', turnIndex?: number): Promise<any> {
    const safeRating = JSON.stringify(rating);
    const safeIdx = typeof turnIndex === 'number' ? turnIndex : -1;
    const SCRIPT = `(() => {
        const toolbars = Array.from(document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]'));
        if (toolbars.length === 0) return { ok: false, reason: 'no_response_toolbars_found' };
        const bar = (${safeIdx} >= 0 && ${safeIdx} < toolbars.length) ? toolbars[${safeIdx}] : toolbars.at(-1);
        const pat = ${safeRating} === 'up' ? /good|thumb.*up|upvote|like/i : /bad|thumb.*down|downvote|dislike/i;
        const btn = Array.from(bar.querySelectorAll('button, [role="button"]')).find(b => {
            const aria = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-tooltip-id') || '');
            return pat.test(aria);
        });
        if (!btn) return { ok: false, reason: 'rating_button_not_found' };
        btn.click();
        return { ok: true, rating: ${safeRating}, aria: btn.getAttribute('aria-label') || '' };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function getChangedFiles(cdp: CDPConnection): Promise<any> {
    const SCRIPT = `(async () => {
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
        const cards = Array.from(document.querySelectorAll('[data-testid="changed-files-card"]'));
        if (cards.length === 0) return { ok: true, summary: null, files: [] };
        const card = cards.at(-1);
        const header = card.querySelector('[data-testid="changed-files-card-header"]');
        const summary = header ? norm(header.innerText || '') : '';
        const listBefore = Array.from(card.querySelectorAll('a, button[draggable="true"], [data-testid*="file"], li'))
            .filter(el => !header || !header.contains(el));
        let toggled = false;
        if (listBefore.length === 0 && header) {
            header.click();
            toggled = true;
            await new Promise(r => setTimeout(r, 250));
        }
        const rows = Array.from(card.querySelectorAll('a, button, [role="button"], li'))
            .filter(el => (!header || !header.contains(el)))
            .map(el => norm(el.innerText || ''))
            .filter(t => t && t.length > 1 && !/^(review|accept|reject|open)$/i.test(t));
        const files = Array.from(new Set(rows)).slice(0, 100);
        if (toggled && header) header.click();
        return { ok: true, summary, count: files.length, files };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, summary: null, files: [] };
}

export async function getBranch(cdp: CDPConnection): Promise<any> {
    const SCRIPT = `(() => {
        const label = document.querySelector('[data-testid="branch-pill-label"], button[data-testid="branch-pill-trigger"]');
        if (!label) return { ok: false, reason: 'branch_pill_not_found' };
        return { ok: true, branch: (label.innerText || label.textContent || '').replace(/\\s+/g, ' ').trim() };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function switchBranch(cdp: CDPConnection, branch: string): Promise<any> {
    const safeBranch = JSON.stringify(branch);
    const SCRIPT = `(async () => {
        const q = ${safeBranch}.trim().toLowerCase();
        const trigger = document.querySelector('button[data-testid="branch-pill-trigger"]');
        if (!trigger) return { ok: false, reason: 'branch_pill_not_found' };
        const before = (trigger.innerText || '').replace(/\\s+/g, ' ').trim();
        trigger.click();
        await new Promise(r => setTimeout(r, 250));
        const items = Array.from(document.querySelectorAll('[data-base-ui-portal] [role="menuitem"], [data-base-ui-portal] [role="option"], [data-base-ui-portal] button'))
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        const hit = items.find(el => (el.innerText || '').trim().toLowerCase() === q)
            || items.find(el => (el.innerText || '').trim().toLowerCase().includes(q));
        if (!hit) {
            const available = items.map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).slice(0, 20);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
            return { ok: false, reason: 'branch_not_found', requested: ${safeBranch}, available };
        }
        hit.click();
        await new Promise(r => setTimeout(r, 250));
        const after = (trigger.innerText || '').replace(/\\s+/g, ' ').trim();
        return { ok: true, before, after };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function switchProject(cdp: CDPConnection, project: string): Promise<any> {
    const safeProject = JSON.stringify(project);
    const SCRIPT = `(async () => {
        const q = ${safeProject}.trim().toLowerCase();
        const trigger = document.querySelector('button[data-testid="project-selector-trigger"]');
        if (!trigger) return { ok: false, reason: 'project_selector_not_found' };
        const before = (trigger.innerText || '').replace(/\\s+/g, ' ').trim();
        trigger.click();
        await new Promise(r => setTimeout(r, 250));
        const items = Array.from(document.querySelectorAll('[data-base-ui-portal] [role="menuitem"], [data-base-ui-portal] [role="option"], [data-base-ui-portal] button'))
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        const hit = items.find(el => (el.innerText || '').trim().toLowerCase() === q)
            || items.find(el => (el.innerText || '').trim().toLowerCase().includes(q));
        if (!hit) {
            const available = items.map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).slice(0, 20);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
            return { ok: false, reason: 'project_not_found', requested: ${safeProject}, available };
        }
        hit.click();
        await new Promise(r => setTimeout(r, 250));
        const after = (trigger.innerText || '').replace(/\\s+/g, ' ').trim();
        return { ok: true, before, after };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function revertToTurn(cdp: CDPConnection, turnIndex?: number): Promise<any> {
    const safeIdx = typeof turnIndex === 'number' ? turnIndex : -1;
    const SCRIPT = `(() => {
        const btns = Array.from(document.querySelectorAll('[data-testid="revert-button"]'));
        if (btns.length === 0) return { ok: false, reason: 'no_revert_buttons_found' };
        const btn = (${safeIdx} >= 0 && ${safeIdx} < btns.length) ? btns[${safeIdx}] : btns.at(-1);
        btn.click();
        return { ok: true, totalRevertButtons: btns.length };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function conversationRowAction(cdp: CDPConnection, title: string, action: 'archive' | 'pin' | 'delete'): Promise<any> {
    const safeTitle = JSON.stringify(title);
    const safeAction = JSON.stringify(action);
    const SCRIPT = `(async () => {
        const q = ${safeTitle}.trim().toLowerCase();
        const rows = Array.from(document.querySelectorAll('[data-testid="conversation-row-sidebar"]'));
        const row = rows.find(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase().includes(q));
        if (!row) return { ok: false, reason: 'conversation_not_found', requested: ${safeTitle} };
        const rowTitle = (row.innerText || '').replace(/\\s+/g, ' ').trim();
        if (${safeAction} === 'archive') {
            const btn = row.querySelector('button[data-testid="conversation-archive-button"]');
            if (!btn) return { ok: false, reason: 'archive_button_not_found' };
            btn.click();
            return { ok: true, action: 'archive', title: rowTitle };
        }
        if (${safeAction} === 'pin') {
            const btn = row.querySelector('button[data-testid="conversation-pin-button"]');
            if (!btn) return { ok: false, reason: 'pin_button_not_found' };
            btn.click();
            return { ok: true, action: 'pin', title: rowTitle };
        }
        // delete via kebab menu
        const kebab = row.querySelector('button[data-testid="conversation-kebab"]');
        if (!kebab) return { ok: false, reason: 'kebab_button_not_found' };
        kebab.click();
        await new Promise(r => setTimeout(r, 250));
        const delItem = Array.from(document.querySelectorAll('[data-base-ui-portal] [role="menuitem"], [data-base-ui-portal] button'))
            .find(el => /delete/i.test(el.innerText || ''));
        if (!delItem) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
            return { ok: false, reason: 'delete_menu_item_not_found' };
        }
        delItem.click();
        await new Promise(r => setTimeout(r, 250));
        const confirmBtn = Array.from(document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button'))
            .find(el => /delete|confirm/i.test(el.innerText || ''));
        if (confirmBtn) confirmBtn.click();
        return { ok: true, action: 'delete', title: rowTitle };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function loadOlderMessages(cdp: CDPConnection): Promise<any> {
    const SCRIPT = `(() => {
        const btn = document.querySelector('[data-testid="load-older-messages-button"]');
        if (!btn) return { ok: false, reason: 'no_older_messages_button' };
        btn.click();
        return { ok: true };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true });
    return res?.result?.value || { ok: false, reason: 'eval_failed' };
}

export async function captureScreenshot(
    cdp: CDPConnection,
    fullPage = false,
    region: 'window' | 'chat' | 'editor' = 'window'
): Promise<{ ok: boolean; mimeType?: string; data?: string; region?: string; width?: number; height?: number; error?: string }> {
    try {
        try { await cdp.call("Page.enable", {}); } catch { /* best-effort */ }
        let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;

        if (region === 'chat' || region === 'editor') {
            try {
                const selector = region === 'chat'
                    ? '#workbench\\\\.view\\\\.extension\\\\.antigravity-sidebar, [id*="antigravity-sidebar"], [id*="antigravity.panel"], .part.auxiliarybar, .part.sidebar'
                    : '.part.editor';
                const rectRes = await cdp.call("Runtime.evaluate", {
                    returnByValue: true,
                    expression: `(() => {
                        const candidates = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
                        const vis = candidates
                            .map(el => el.getBoundingClientRect())
                            .filter(r => r.width >= 120 && r.height >= 120)
                            .sort((a, b) => (b.width * b.height) - (a.width * a.height));
                        if (!vis.length) return null;
                        const r = vis[0];
                        return { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.round(r.width), height: Math.round(r.height) };
                    })()`
                });
                const r = rectRes?.result?.value;
                if (r && r.width > 0 && r.height > 0) {
                    clip = { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 };
                }
            } catch { /* fall back to full window */ }
        }

        const params: Record<string, unknown> = {
            format: "png",
            fromSurface: true
        };
        if (clip) params.clip = clip;
        else if (fullPage) params.captureBeyondViewport = true;

        const res = await cdp.call("Page.captureScreenshot", params);
        if (res && typeof res.data === 'string' && res.data.length > 0) {
            return {
                ok: true,
                mimeType: 'image/png',
                data: res.data,
                region: clip ? region : 'window',
                ...(clip ? { width: clip.width, height: clip.height } : {})
            };
        }
        return { ok: false, error: 'empty_screenshot' };
    } catch (e) {
        return { ok: false, error: (e as Error).message };
    }
}

export async function inspectBrowserPreview(cdp: CDPConnection, includeScreenshot = false): Promise<any> {
    const SCRIPT = `(() => {
        const errors = [];
        document.querySelectorAll('[role="alert"], .error, [data-nextjs-dialog], vite-error-overlay').forEach(el => {
            const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
            if (txt) errors.push(txt.slice(0, 300));
        });
        return {
            url: String(location.href || ''),
            title: String(document.title || ''),
            viewport: { width: window.innerWidth, height: window.innerHeight },
            textSample: String(document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 2000),
            errorBanners: errors.slice(0, 10)
        };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true });
    const info = res?.result?.value || { url: '', title: '', textSample: '', errorBanners: [] };
    let screenshot: { ok: boolean; mimeType?: string; data?: string } | null = null;
    if (includeScreenshot) {
        screenshot = await captureScreenshot(cdp, false, 'window');
    }
    return { ok: true, ...info, ...(screenshot ? { screenshot } : {}) };
}

export async function captureBrowserConsoleAndNetwork(
    cdp: CDPConnection,
    durationMs = 1200,
    errorsOnly = false
): Promise<{ ok: boolean; consoleEvents: any[]; networkEvents: any[] }> {
    const consoleEvents: any[] = [];
    const networkEvents: any[] = [];
    const handler = (raw: Buffer | string) => {
        try {
            const msg = JSON.parse(raw.toString());
            if (msg.method === 'Runtime.consoleAPICalled') {
                const level = msg.params?.type || 'log';
                if (errorsOnly && level !== 'error' && level !== 'warning') return;
                const text = (msg.params?.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ').slice(0, 400);
                consoleEvents.push({ ts: new Date().toISOString(), level, text });
            } else if (msg.method === 'Log.entryAdded') {
                const entry = msg.params?.entry || {};
                if (errorsOnly && entry.level !== 'error' && entry.level !== 'warning') return;
                consoleEvents.push({ ts: new Date().toISOString(), level: entry.level || 'info', source: entry.source || '', text: String(entry.text || '').slice(0, 400) });
            } else if (msg.method === 'Network.loadingFailed') {
                networkEvents.push({ ts: new Date().toISOString(), type: 'failed', requestId: msg.params?.requestId, errorText: msg.params?.errorText || '' });
            } else if (msg.method === 'Network.responseReceived') {
                const resp = msg.params?.response || {};
                const status = Number(resp.status || 0);
                if (errorsOnly && status < 400) return;
                networkEvents.push({ ts: new Date().toISOString(), type: 'response', status, url: String(resp.url || '').slice(0, 240), mimeType: resp.mimeType || '' });
            }
        } catch { /* ignore */ }
    };

    cdp.ws.on('message', handler);
    try {
        try { await cdp.call('Runtime.enable', {}); } catch { }
        try { await cdp.call('Log.enable', {}); } catch { }
        try { await cdp.call('Network.enable', {}); } catch { }
        await new Promise((r) => setTimeout(r, Math.min(5000, Math.max(200, durationMs))));
    } finally {
        cdp.ws.off('message', handler);
    }
    return { ok: true, consoleEvents: consoleEvents.slice(-100), networkEvents: networkEvents.slice(-100) };
}

export async function getModelReasoningLevels(cdp: CDPConnection, model: string): Promise<any> {
    const safeModel = JSON.stringify(model);
    const SCRIPT = `(async () => {
        const wanted = ${safeModel}.trim().toLowerCase();
        const trigger = document.querySelector('button[data-testid="model-selector-trigger"]');
        if (!trigger) return { ok: false, reason: 'model_selector_not_found' };
        const dismiss = () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
            if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
        };
        if (trigger.getAttribute('aria-expanded') !== 'true') {
            trigger.click();
            await new Promise(r => setTimeout(r, 250));
        }
        const rows = Array.from(document.querySelectorAll('[data-testid="model-selector-effort-group-row"], [data-base-ui-portal] [role="menuitem"]'))
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        const row = rows.find(el => (el.getAttribute('data-model-base') || '').toLowerCase() === wanted)
            || rows.find(el => ((el.getAttribute('data-model-base') || '') + ' ' + (el.innerText || '')).toLowerCase().includes(wanted));
        if (!row) {
            dismiss();
            return { ok: false, reason: 'model_not_found', requested: ${safeModel} };
        }
        const rect = row.getBoundingClientRect();
        const opts = { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
        row.dispatchEvent(new PointerEvent('pointerenter', opts));
        row.dispatchEvent(new PointerEvent('pointermove', opts));
        row.dispatchEvent(new MouseEvent('mouseenter', opts));
        row.dispatchEvent(new MouseEvent('mouseover', opts));
        const waitForSubmenu = async (timeoutMs = 800, intervalMs = 50) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const ms = Array.from(document.querySelectorAll('[data-base-ui-portal] [role="menu"]'))
                    .filter(m => { const r = m.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
                if (ms.length >= 2) {
                    const items = Array.from(ms[ms.length - 1].querySelectorAll('[role="menuitem"], [role="menuitemradio"], button'))
                        .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
                    if (items.length > 0) return items;
                }
                await new Promise(r => setTimeout(r, intervalMs));
            }
            return null;
        };
        let subItems = await waitForSubmenu(500, 50);
        if (!subItems) {
            row.focus();
            row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bubbles: true }));
            subItems = await waitForSubmenu(1000, 50);
        }
        const levels = subItems
            ? subItems.map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean)
            : [];
        dismiss();
        return { ok: true, model: row.getAttribute('data-model-base') || ${safeModel}, levels };
    })()`;
    const res = await cdp.call("Runtime.evaluate", { expression: SCRIPT, returnByValue: true, awaitPromise: true });
    return res?.result?.value || { ok: false, levels: [] };
}
