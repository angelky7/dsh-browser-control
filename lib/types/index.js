/**
 * Browser-bridge plugin: one local WebSocket endpoint the DSH Browser Control
 * extension connects to, plus the model-facing `browser_*` tools that drive
 * it. The Settings-managed `enabled` flag starts and stops the listener live
 * through dsh-settings' change hook — no reload needed.
 *
 * Settings integration is feature-detected, never assumed. The plugin bypasses the
 * higher-level `installSettingsSection` helper (importing it on a build that does not
 * export it crashes the plugin at module load) and calls the lower-level
 * `sctx.settings.register` only when the host actually has it — dsh-settings up to
 * 0.1.2-rc.1. 0.1.7-rc.2 and 0.2.x export `SettingsForms` with no `register`, so there
 * the bridge converges from the profile config alone and the host projects this
 * plugin's own `Config` schema into the settings page.
 *
 * Tools stay mounted whenever the plugin does; calling one while the bridge
 * is disabled or the extension is offline fails with a message naming the
 * fix, so the model can tell the user what to do instead of hanging.
 * @module @deepseek-ai/dsh-browser-bridge
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { defineTool as defineHostTool } from '@deepseek-ai/dsh-tools';
import { BridgeServer, cleanupArtifacts } from "./server.js";
import { BridgeError, classify } from "./errors.js";
import { policyRefusal } from "./policy.js";
import { AUDIT_MAX_ENTRIES, AuditLog, summarizeAuditParams } from "./audit.js";
import { Journal, readJournal } from "./journal.js";
import { SessionRegistry } from "./sessions.js";
import { sliceWellFormed, toWellFormed } from "./text.js";
/**
 * `instance` — which connected browser a call is aimed at (v1.8.0).
 *
 * Shared verbatim by every tool that drives a browser so the wording cannot drift
 * between them. Local tools (cleanup / audit / journal / sessions) deliberately do
 * NOT carry it: they touch this machine's files and memory, not any browser.
 *
 * Fail-closed, and the description says so: several browsers attached and no
 * `instance` is an error with zero dispatch, never a guess about which account a
 * click was meant for.
 */
const INSTANCE_PARAM = {
    type: 'string',
    description: 'Which connected browser to drive. Omit it while only one browser is attached. With several attached it is required: pass the label the user set in the extension popup, the full instance id, or a unique id prefix (browser_info lists them without touching any browser). It is never guessed — several browsers and no instance fails as instance_required with nothing sent.',
};
/** Navigation wait ceiling (same as browser_wait); the bridge gets this plus BRIDGE_MARGIN_MS. */
const NAV_MAX_MS = 120_000;
/**
 * Same tier table as the extension's NAV_TIERS (extension/background.js). Both
 * literals must stay in lockstep — verify_nav_waituntil.mjs extracts the
 * extension's by regex and asserts the two agree (cross-side literals are wire
 * protocol: a value only one side knows is a lie on the other).
 */
const NAV_TIERS = { none: 0, commit: 4_000, domcontentloaded: 4_000, load: 15_000 };
/**
 * Commands whose params carry no meaningful single tab: link probes, tab
 * management, window management and the global dialog policy. Everything else
 * defaults to the calling session's working tab when tabId is omitted
 * (v1.7.6 isolation). New tab-scoped commands need no registration here —
 * they inherit the default, which is the safe direction.
 */
const NO_TAB_DEFAULT_COMMANDS = new Set([
    'ping', 'browser.info',
    'tabs.list', 'tabs.open', 'tabs.group', 'tabs.ungroup',
    'windows.list', 'windows.open', 'windows.update', 'windows.close', 'windows.moveTab',
    'dialog',
]);
/**
 * Extra time handed to the bridge on top of the navigation budget. Without it a
 * caller-requested budget longer than the bridge default (60s) would be beaten by
 * the bridge, and the model would get `command_timeout` (effect unknown) instead
 * of a navigation timeout (nothing was touched) - two very different next steps.
 */
const BRIDGE_MARGIN_MS = 2_000;
/**
 * 每个工具体都跑在调用方 agent 的会话上下文里（exec.agent.id）。控制器用它
 * 解析「这个会话的工作标签页」。没有 agent 身份的调用（HTTP 面、测试、老宿主）
 * store 是 undefined，行为与以前完全一致。
 */
const TOOL_SESSION = new AsyncLocalStorage();
/**
 * 包一层宿主的 defineTool：注册处全部走这里，工具体自动带上会话上下文。
 * 这是 v1.7.6 多 session 隔离能集中实现、而不用改二十多处 execute 的原因。
 */
function defineTool(options) {
    // The body is typed through ToolRunContext and cast at both boundaries: letting
    // TS deep-compare the generic option shape through a spread blows its recursion
    // budget ("excessive stack depth comparing InferObject").
    const inner = options.execute;
    const execute = ((args, exec) => {
        const agent = exec.agent;
        const sessionId = typeof agent?.id === 'string' && agent.id.length > 0 ? agent.id : undefined;
        return TOOL_SESSION.run(sessionId, () => inner(args, exec)).catch((error) => {
            // 错误文本同样进入模型请求体：页面异常可能带孤立代理项（issue #26）。
            // 原地改 message 而不是包一层，保留 BridgeError 的 code/effectState。
            if (error instanceof Error)
                error.message = toWellFormed(error.message);
            throw error;
        });
    });
    // 模型可见文本的最后一道路障（issue #26）：任何 render 产出的 text 在交给宿主前
    // 都修成 well-formed。扩展侧旧版本还在用码元截断，这里必须兜住；否则半个 emoji
    // 会让整个请求体 400，且坏字符会随会话历史每轮重放。
    const rawRender = options.output?.render;
    const output = rawRender === undefined
        ? options.output
        : {
            ...options.output,
            render: (args, value) => rawRender(args, value).map((part) => (part.type === 'text' && typeof part.text === 'string' ? { ...part, text: toWellFormed(part.text) } : part)),
        };
    // Call the host helper through a non-generic point: re-instantiating its
    // recursive InferObject types from inside a generic wrapper is what TS chokes on.
    const hostDefine = defineHostTool;
    return hostDefine({ ...options, execute, output });
}
// Re-exported so the policy tables stay testable from the published bundle
// (verify/verify_policy.mjs reconciles them against the extension's COMMANDS).
export { LOCAL_DESTRUCTIVE_COMMANDS, PAGE_MUTATING_COMMANDS, READ_ONLY_ALLOWED, SCRIPT_COMMANDS, policyRefusal } from "./policy.js";
/** Cordis plugin name used by loader diagnostics. */
export const name = 'browser-bridge';
/** The tool registry this plugin contributes `browser_*` tools to. */
export const inject = ['tools', 'systemPrompt'];
/** Settings namespace carrying the bridge switch and endpoint options. */
export const BROWSER_BRIDGE_SETTINGS_NAMESPACE = 'browser-bridge';
export const Config = z.object({
    enabled: z.boolean().default(true),
    port: z.number().step(1).min(1024).max(65_535).default(9777),
    token: z.string().default('dsh-local'),
    shotsDir: z.string().default('dsh-browser-shots'),
    // 审计账本落盘目录（v1.7.5 会话恢复）。默认放用户主目录，跟 dsh 的启动目录无关。
    stateDir: z.string().default(path.join(homedir(), '.dsh-browser-control')),
    readOnly: z.boolean().default(false),
    allowScript: z.boolean().default(true),
    allowUpload: z.boolean().default(false),
    uploadDir: z.string().default(''),
});
const SNAPSHOT_REF_SELECTOR_PATTERN = /^e\d+$/;
/** One `browser_read` window, in characters of page text. Longer pages are paged
 *  with `offset`, so no single call can put a whole site into the transcript. */
const READ_WINDOW_MAX_CHARS = 20_000;
/**
 * Extension command surface, as deltas over the 1.0.0 baseline. Used when a
 * connected extension predates the capability handshake (no `capabilities` in
 * its hello frame): the plugin maps its reported version to the commands that
 * version is guaranteed to have.
 *
 * Every entry is an EXTENSION version, not a plugin version — they are
 * independent (plugin 1.1.0 still shipped extension 1.0.19), and reading this
 * table against plugin numbers is how the pre-1.7.2 table ended up claiming five
 * commands could not exist. A command missing from this table is assumed to be
 * baseline (present since 1.0.0); a version newer than every entry is assumed to
 * have everything (forward compatible — an extension never removes commands).
 *
 * Keep this list append-only and sorted by `since`: verify/verify_surface.mjs
 * cross-checks it against real `extension/manifest.json` history.
 */
const EXTENSION_COMMANDS_BY_VERSION = [
    // 1.0.0 is the real baseline (16 commands). Everything below is a
    // delta against it — the pre-1.7.2 table only declared the 1.5+ additions and
    // treated these seven groups as baseline, so an extension older than the
    // command was let through to a raw "unknown command".
    { since: '1.0.2', commands: ['wait', 'dialog'] },
    { since: '1.0.7', commands: ['console.log', 'network.log', 'network.clear', 'pdf', 'emulate'] },
    { since: '1.0.10', commands: ['tabs.group', 'tabs.ungroup'] },
    { since: '1.0.17', commands: ['tabs.closeMany'] },
    { since: '1.0.19', commands: ['hold'] },
    { since: '1.2.0', commands: ['cookies.get', 'cookies.set', 'cookies.remove'] },
    { since: '1.5.0', commands: ['archive'] },
    { since: '1.6.0', commands: ['windows.list', 'windows.open', 'windows.update', 'windows.close', 'windows.moveTab'] },
    { since: '1.7.0', commands: ['tabs.back', 'tabs.forward'] },
    { since: '1.7.1', commands: ['metrics'] },
    { since: '1.7.2', commands: ['cdp'] },
];
/** Compare two `x.y.z` version strings numerically; unparseable input sorts lowest. */
function compareVersions(a, b) {
    const parse = (v) => (/^(\d+)\.(\d+)\.(\d+)/.exec(v.trim()) ?? []).slice(1).map(Number);
    const [pa, pb] = [parse(a), parse(b)];
    if (pa.length === 0 || pb.length === 0)
        return pa.length === pb.length ? 0 : (pa.length === 0 ? -1 : 1);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0))
            return (pa[i] ?? 0) - (pb[i] ?? 0);
    }
    return 0;
}
/**
 * The plugin updated, the extension did not: the invariant is that this combo is
 * never WORSE than the matched pair from the extension's era — existing tools
 * behave identically, and tools that need commands the old extension lacks fail
 * with an actionable upgrade pointer instead of a raw "unknown command".
 */
function extensionOutdatedError(have, command, since) {
    const message = 'extension-outdated: the connected browser extension'
        + (have === undefined ? '' : ` (v${have})`)
        + ` does not have the "${command}" command this action needs (added in extension v${since}).`
        + EXTENSION_UPDATE_HINT;
    const error = new Error(message);
    error.code = 'extension_outdated';
    return error;
}
/** Shared one-time reinstall pointer for both command- and feature-level gaps. */
const EXTENSION_UPDATE_HINT = ' One-time fix: download DSH-Browser-Control.zip from https://github.com/angelky7/dsh-browser-control/releases/latest, unzip, then chrome://extensions → Developer mode → replace the loaded folder (remove the old one first).'
    + ' That update makes the extension compatible with all future plugin updates — CDP-level features ship plugin-side from v1.7.2 on.';
/**
 * Real input events (click, type-mode input, press) take ~5s each on a tab that
 * has never been the active one: without a compositing surface Chromium makes
 * every `Input.dispatch*Event` wait for one, and a click dispatches three. The
 * bridge ceiling is 60s, so this never fails — it just feels like a hang, with
 * nothing in the result to say why. Measured on Windows/Edge: 5024ms and 5033ms
 * for two never-activated tabs, 9ms and 15ms for tabs that had been active once.
 * Commands that do not dispatch input (evaluate, scroll, press-free reads) stay
 * in the 4–6ms range on the same tabs, which is what makes the symptom so
 * confusing.
 */
const SLOW_INPUT_MS = 1_000;
/** Commands that push real input events into the renderer (and can hit the surface wait). */
const INPUT_DISPATCHING_COMMANDS = new Set(['click', 'input', 'press']);
/**
 * The upgrade/diagnosis hint for an input command that took suspiciously long.
 * Returns undefined for everything else, including a fast input command.
 */
function slowInputWarning(command, params, elapsedMs) {
    if (elapsedMs < SLOW_INPUT_MS)
        return undefined;
    if (!INPUT_DISPATCHING_COMMANDS.has(command))
        return undefined;
    // input: 'fill' sets the value through JS and never dispatches keys, so a slow
    // fill is a different (page-side) problem and this hint would mislead.
    if (command === 'input' && params.mode !== 'type')
        return undefined;
    const perEvent = command === 'click' ? 'of its three mouse events' : 'key event';
    return `slow_input: this took ${elapsedMs}ms. A tab that has never been the active one has no compositing surface, and Chromium makes each ${perEvent} wait for one (~5s per event); commands that do not dispatch input stay in the single-digit-millisecond range on the same tab. Nothing failed and nothing was lost — if this keeps happening, activate the tab once first (browser_tabs action:"activate"), and later input on it is instant.`;
}
/**
 * Same contract as {@link extensionOutdatedError}, for capabilities that are
 * parameters rather than new commands (frame-aware selectors, v1.7.5). There is
 * no capability token to check, so the reported extension version is the gate.
 */
function extensionOutdatedFeature(have, feature, since) {
    const message = 'extension-outdated: the connected browser extension'
        + (have === undefined ? '' : ` (v${have})`)
        + ` does not support ${feature} (added in extension v${since}).`
        + EXTENSION_UPDATE_HINT;
    const error = new Error(message);
    error.code = 'extension_outdated';
    return error;
}
/**
 * Owns zero or one live {@link BridgeServer} and restarts it whenever the
 * resolved settings change. Reconciles serialize through a promise chain so a
 * burst of settings commits cannot interleave stop/start pairs.
 */
class BridgeController {
    log;
    server;
    serverKey = '';
    lastError;
    chain = Promise.resolve();
    current;
    journal;
    journalKey = '';
    journalError;
    /** 操作审计账本（内存环形缓冲，200 条；命令层记录，见 audit.ts 顶部注释）。 */
    audit = new AuditLog();
    /** 多 session 隔离：每个 dsh 会话的工作标签页（见 sessions.ts）。 */
    sessions = new SessionRegistry();
    /**
     * Snapshot generation per (session, browser, tab), v1.8.2.
     *
     * A ref means nothing without the snapshot it came from: the extension renumbers
     * every `browser_snapshot`, so `e3` from snapshot #1 is a different element after
     * snapshot #2. The plugin remembers which generation *this* session last saw on
     * that tab and passes it along, so a stale ref is refused by the extension rather
     * than silently clicking whatever now answers to `e3`.
     *
     * Keyed by `sessionId \0 instanceKey \0 tabId`, plus a per-(session, instance)
     * "last one" entry for calls that omit tabId.
     */
    refGenerations = new Map();
    refGenerationKey(sessionId, instance, tabId) {
        return `${sessionId}\u0000${instance ?? ''}\u0000${tabId ?? ''}`;
    }
    noteRefGeneration(sessionId, instance, tabId, generation) {
        this.refGenerations.set(this.refGenerationKey(sessionId, instance, tabId), generation);
        // Remember the most recent snapshot per (session, instance) so a later call that
        // omits tabId can still name a generation.
        this.refGenerations.set(this.refGenerationKey(sessionId, instance, undefined), generation);
    }
    refGeneration(sessionId, instance, tabId) {
        if (sessionId === undefined)
            return undefined;
        const exact = this.refGenerations.get(this.refGenerationKey(sessionId, instance, tabId));
        if (exact !== undefined)
            return exact;
        if (tabId === undefined)
            return this.refGenerations.get(this.refGenerationKey(sessionId, instance, undefined));
        return this.refGenerations.get(this.refGenerationKey(sessionId, instance, undefined));
    }
    constructor(log) {
        this.log = log;
    }
    /** Resolved directory screenshots land in; defined once any config arrived. */
    get shotsDir() {
        return this.current === undefined ? undefined : path.resolve(this.current.shotsDir);
    }
    /** 审计账本落盘目录；配置到达之前是 undefined。 */
    get stateDir() {
        return this.current === undefined ? undefined : path.resolve(this.current.stateDir);
    }
    /**
     * Whether THIS run is persisting the journal, and why not. `browser_audit` /
     * `browser_journal` surface this: a memory-only run used to be visible only in
     * one log line, so a missing journal looked like "nothing happened".
     */
    get journalStatus() {
        if (this.journal !== undefined)
            return { enabled: true };
        return this.journalError === undefined ? { enabled: false } : { enabled: false, error: this.journalError };
    }
    /**
     * Record one audit entry in memory and, when the journal is open, on disk.
     * Journal appends are queued and never block the command path.
     */
    recordAudit(input) {
        // 先记账再落盘：`this.journal?.append(this.audit.record(input))` 会让可选链
        // 短路掉 audit.record —— journal 没开（默认就是关的）时内存审计整本丢失。
        const entry = this.audit.record(input);
        this.journal?.append(entry);
    }
    /**
     * Current policy flags. Tools that compose several commands (browser_drag
     * runs `cdp`/`eval`) read this to refuse with a tool-level message; the
     * per-command gate in execute() stays as the enforcement backstop.
     */
    get policy() {
        return {
            readOnly: this.current?.readOnly === true,
            allowScript: this.current?.allowScript !== false,
            allowUpload: this.current?.allowUpload === true,
        };
    }
    /** Absolute upload root, or undefined when not configured. */
    get uploadRoot() {
        const dir = this.current?.uploadDir;
        return dir !== undefined && dir.trim().length > 0 ? path.resolve(dir) : undefined;
    }
    /** Version the connected extension reported in its hello frame, if any. */
    extensionVersion(instance) {
        return this.server?.peekInstance(instance)?.version;
    }
    /** Every attached browser, in connection order; empty when none. Pure read. */
    instances() {
        return this.server?.status.instances ?? [];
    }
    /**
     * The one browser a call is aimed at, or undefined when that cannot be decided.
     * Non-throwing on purpose: `browser_info` needs the answer to *label* its report,
     * and routing still fails closed in the bridge.
     */
    peekInstance(instance) {
        return this.server?.peekInstance(instance);
    }
    /**
     * Whether the extension a call is aimed at implements `command`. Exact when that
     * browser's hello carries a capabilities list (v1.7.2+); otherwise derived from the
     * reported version via the surface-delta map.
     *
     * v1.8.0: this reads the **target** browser's hello, not "whichever connected
     * last". Judging the wrong instance is how one profile's stale extension ends up
     * blocking a command that the browser you asked for handles fine.
     *
     * Cannot say ⇒ true in three cases — no browser at all, several browsers with no
     * `instance`, or a query that matches none. Those must not become a capability
     * complaint: the honest failure there is `extension_offline` or
     * `instance_required`, and both are more actionable than "your extension is old".
     */
    hasExtensionCommand(command, instance) {
        const target = this.server?.peekInstance(instance);
        if (target === undefined)
            return true;
        if (target.capabilities !== undefined)
            return target.capabilities.includes(command);
        const version = target.version;
        if (version === undefined || version === 'unknown')
            return true;
        const entry = EXTENSION_COMMANDS_BY_VERSION.find((e) => e.commands.includes(command));
        if (entry === undefined)
            return true;
        return compareVersions(version, entry.since) >= 0;
    }
    /**
     * Pre-flight capability gate: throw the actionable upgrade error before the
     * command is sent, so an old extension answers with a what-to-do, never with
     * a bare "unknown command" the model cannot act on.
     */
    requireExtensionCommand(command, since, instance) {
        if (this.hasExtensionCommand(command, instance))
            return;
        // 预检拒绝也要上账：这是「升级插件后模型发现功能不可用」的最常见现场。
        this.recordAudit({
            command,
            ...(instance === undefined ? {} : { instance }),
            params: '',
            ok: false,
            code: 'extension_outdated',
            effectState: 'not_started',
            error: `connected extension v${this.extensionVersion(instance) ?? '?'} lacks ${command} (added in ${since})`,
            durationMs: 0,
        });
        throw extensionOutdatedError(this.extensionVersion(instance), command, since);
    }
    /**
     * Frame-aware selectors are parameter-level (v1.7.5), so there is no new
     * command to probe. Gate them on the reported extension version: an old
     * extension would ignore `frameSelector` and report "element not found",
     * which reads like a page problem instead of an upgrade.
     */
    requireFrameSupport(instance) {
        const version = this.extensionVersion(instance);
        if (version === undefined || version === 'unknown' || compareVersions(version, '1.7.5') >= 0)
            return;
        this.recordAudit({
            command: 'frames',
            ...(instance === undefined ? {} : { instance }),
            params: '',
            ok: false,
            code: 'extension_outdated',
            effectState: 'not_started',
            error: `connected extension v${version} lacks same-origin frame selectors (added in 1.7.5)`,
            durationMs: 0,
        });
        throw extensionOutdatedFeature(version, 'same-origin frame selectors', '1.7.5');
    }
    /**
     * Converge the live server onto `config`. With `throwOnError`, an initial
     * start failure rejects (fail-loud activation); later changes record the
     * failure instead, so a bad port cannot tear down an otherwise running session.
     * @param config - the freshly resolved settings snapshot.
     * @param options - set `throwOnError` only for the activation-time call.
     * @returns a promise settling once the convergence attempt finished.
     */
    reconcile(config, options = {}) {
        this.current = config;
        const run = this.chain.then(() => this.reconcileNow(config));
        this.chain = run.catch(() => { });
        if (options.throwOnError === true) {
            return run.catch((error) => {
                throw error instanceof Error ? error : new Error(String(error));
            });
        }
        return Promise.resolve();
    }
    async reconcileNow(config) {
        const shotsDir = path.resolve(config.shotsDir);
        const stateDir = path.resolve(config.stateDir);
        if (stateDir !== this.journalKey) {
            const previousJournal = this.journal;
            this.journal = undefined;
            this.journalKey = stateDir;
            await previousJournal?.close();
            try {
                this.journal = await Journal.open(stateDir, this.log);
                this.journalError = undefined;
            }
            catch (error) {
                // 账本打不开不是让桥起不来的理由：降级为纯内存审计。
                // 降级状态必须能被调用方看见（audit/journal 工具的回执），不能只写一行日志。
                this.journalError = errorMessage(error);
                this.log(`journal: disabled — ${this.journalError}`);
            }
        }
        const key = config.enabled ? `${config.port}|${config.token}|${shotsDir}` : '';
        if (key === this.serverKey)
            return;
        const previous = this.server;
        this.server = undefined;
        this.serverKey = '';
        await previous?.stop();
        if (!config.enabled) {
            this.lastError = undefined;
            return;
        }
        const server = new BridgeServer({
            port: config.port,
            token: config.token,
            shotsDir,
            log: this.log,
            // HTTP /api/command 与工具走同一条闸门与账本：裸 server.execute() 会绕开
            // 只读档/allowScript，而且不在审计里留下痕迹（默认 token 还是公开的那一个）。
            // v1.8.0：`options.instance` 必须一起传下去，否则 HTTP 面在多实例下会退化成
            // 「按单实例路由」——那条路径上没有 instance_required，等于绕开了 fail-closed。
            httpCommand: (command, params, options) => this.execute(command, params, new AbortController().signal, options.timeoutMs, options.instance),
        });
        try {
            await server.start();
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.lastError = `桥接启动失败（端口 ${config.port}）: ${message}`;
            this.log(this.lastError);
            throw error instanceof Error ? error : new Error(message);
        }
        this.server = server;
        this.serverKey = key;
        this.lastError = undefined;
    }
    /**
     * Run one extension command over the live link.
     * @param command - extension command name (`nav`, `click`, …).
     * @param params - wire params passed through to the extension.
     * @param signal - tool-execution cancellation propagated to the pending command.
     * @param timeoutMs - per-command bridge ceiling; omit for the default. Commands
     *   that wait inside the page (browser_wait) must pass a value larger than their
     *   own page-level timeout, otherwise the bridge aborts first and the caller
     *   cannot tell a slow page from a dead link.
     * @returns the extension's result payload verbatim.
     */
    async execute(command, params, signal, timeoutMs, instance) {
        const started = Date.now();
        const sessionId = TOOL_SESSION.getStore();
        const resolved = sessionId === undefined ? params : await this.isolateParams(command, params, sessionId, signal, instance);
        const summary = summarizeAuditParams(command, resolved);
        const tabId = typeof resolved.tabId === 'number' ? resolved.tabId : undefined;
        const instanceField = instance === undefined ? {} : { instance };
        try {
            this.policyGate(command, resolved);
            if ((command === 'click' || command === 'input' || command === 'find') && usesFrameTarget(resolved)) {
                this.requireFrameSupport(instance);
            }
            const server = this.server;
            if (server === undefined) {
                throw classify(command, new Error(this.lastError ?? '浏览器控制未启用 —— 在 profile 的 cordis.patch.yml 里给 browser-bridge 配 enabled: true（dsh 0.1.7+ 的宿主也会在设置 → 插件 自动列出本插件开关；0.1.2 及更早的宿主没有这张卡片，只能改配置文件）'));
            }
            // `instance` is routing, not payload: it goes into the bridge options and
            // never into `params`, so the extension sees exactly the same shape as 1.7.x.
            const options = {
                signal,
                ...(timeoutMs === undefined ? {} : { timeoutMs }),
                ...instanceField,
            };
            const result = await server.execute(command, resolved, options);
            if (sessionId !== undefined)
                this.noteSession(sessionId, resolved, result, instance);
            const elapsedMs = Date.now() - started;
            this.recordAudit({ command, tabId, ...instanceField, params: summary, ok: true, durationMs: elapsedMs });
            // A silent 5s input command is the one shape where the audit log is the
            // only place the number exists — the tool call just looks slow. Surface it
            // in the result itself. Only input-dispatching commands are annotated, so
            // the strict-schema tools (navigate/read/snapshot/…) keep their exact
            // result shape and validateJsonSchemaValue keeps passing.
            const warning = slowInputWarning(command, resolved, elapsedMs);
            if (warning === undefined)
                return result;
            if (result === null || typeof result !== 'object' || Array.isArray(result))
                return result;
            return { ...result, durationMs: elapsedMs, warning };
        }
        catch (error) {
            if (sessionId !== undefined)
                this.sessions.touch(sessionId);
            const code = error.code;
            const effectState = error.effectState;
            this.recordAudit({
                command,
                tabId,
                ...instanceField,
                params: summary,
                ok: false,
                code: typeof code === 'string' ? code : undefined,
                effectState: typeof effectState === 'string' ? effectState : undefined,
                error: errorMessage(error),
                durationMs: Date.now() - started,
            });
            throw error;
        }
    }
    /**
     * The calling session's working tab, after the same liveness probe isolateParams
     * uses. Tools that compose several commands (browser_drag) need the id *before*
     * issuing anything, so they must not fall back to the browser's active tab on
     * their own — that would silently bypass session isolation.
     */
    async sessionTab(signal, instance) {
        const sessionId = TOOL_SESSION.getStore();
        if (sessionId === undefined)
            return undefined;
        return await this.liveRecordedTab(sessionId, signal, instance);
    }
    /**
     * Recorded working tab if it is still open; a gone tab is forgotten here.
     *
     * v1.8.0: a working tab is stored under the **same instance key the caller used**
     * (undefined when it was omitted), and it is only reused under that same key.
     * `tabId` is instance-local, so a tab 5 recorded against browser A must never be
     * applied to browser B — reusing it on a coincidence is exactly the cross-account
     * mistake multi-instance exists to prevent.
     */
    async liveRecordedTab(sessionId, signal, instance) {
        const recorded = this.sessions.workingTab(sessionId);
        if (recorded === undefined)
            return undefined;
        if (recorded.instance !== instance)
            return undefined;
        const server = this.server;
        if (server !== undefined) {
            try {
                const listing = await server.execute('tabs.list', {}, instance === undefined ? { signal } : { signal, instance });
                const live = Array.isArray(listing?.tabs) && listing.tabs.some((tab) => tab?.id === recorded.tabId);
                if (!live) {
                    this.sessions.release(sessionId);
                    return undefined;
                }
            }
            catch { /* 列不出来就按旧行为走活动标签页 */ }
        }
        return recorded.tabId;
    }
    async isolateParams(command, params, sessionId, signal, instance) {
        if (typeof params.tabId === 'number' || NO_TAB_DEFAULT_COMMANDS.has(command))
            return params;
        const recorded = await this.liveRecordedTab(sessionId, signal, instance);
        if (recorded === undefined)
            return params;
        return { ...params, tabId: recorded };
    }
    /** Record the call and adopt the tab it actually touched (params or result). */
    noteSession(sessionId, params, result, instance) {
        this.sessions.touch(sessionId);
        const adopt = (tabId) => {
            this.sessions.adopt(sessionId, instance === undefined ? { tabId } : { instance, tabId });
        };
        if (typeof params.tabId === 'number')
            adopt(params.tabId);
        const resultTab = result?.tabId;
        if (typeof resultTab === 'number')
            adopt(resultTab);
    }
    /**
     * Refuse a command the local policy forbids, before anything is sent or deleted.
     *
     * The gate sits above the link and above the filesystem, not inside either: a
     * refused command must not leave a side effect behind. Reading `current` on every
     * call is what makes a settings edit take effect live.
     * @param command - extension command name, or a `LOCAL_DESTRUCTIVE_COMMANDS` name.
     * @param params - the command's params: action-bearing commands (`hold`) need them so a
     *   read-only action (`status`) is not judged by the command name alone.
     */
    policyGate(command, params) {
        const refusal = policyRefusal(command, {
            readOnly: this.current?.readOnly === true,
            allowScript: this.current?.allowScript !== false,
        }, params);
        if (refusal !== undefined)
            throw new BridgeError(command, 'blocked_by_policy', 'not_started', refusal);
    }
    /**
     * Delete generated artifacts using the currently resolved directories;
     * works while the bridge is stopped because it never touches the socket.
     * @returns counts and names of what was removed.
     */
    async cleanup() {
        const started = Date.now();
        try {
            // cleanup() 不经过 execute()，所以它必须自己站一次闸门：否则只读档下
            // 模型仍能用 browser_cleanup 删掉用户的整个截图目录。
            this.policyGate('cleanup');
            const dir = this.shotsDir;
            if (dir === undefined)
                throw classify('cleanup', new Error('browser-bridge is not configured yet —— 浏览器控制尚未加载配置，无法确定清理目录'));
            try {
                const result = await cleanupArtifacts({ shotsDir: dir });
                this.recordAudit({ command: 'cleanup', params: '{}', ok: true, durationMs: Date.now() - started });
                return result;
            }
            catch (error) {
                // 删除是逐条进行的，中途失败时前面的文件已经没了；不包一层分类，
                // 模型拿到的就是一句没有 code / effectState 的裸 fs 错误。
                throw classify('cleanup', error);
            }
        }
        catch (error) {
            const code = error.code;
            const effectState = error.effectState;
            this.recordAudit({
                command: 'cleanup',
                params: '{}',
                ok: false,
                code: typeof code === 'string' ? code : undefined,
                effectState: typeof effectState === 'string' ? effectState : undefined,
                error: errorMessage(error),
                durationMs: Date.now() - started,
            });
            throw error;
        }
    }
    /** Stop the listener; safe to call repeatedly and during teardown. */
    async stop() {
        const previous = this.server;
        this.server = undefined;
        this.serverKey = '';
        await (previous?.stop() ?? Promise.resolve());
        const journal = this.journal;
        this.journal = undefined;
        this.journalKey = '';
        await journal?.close();
    }
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
/**
 * Cap one rendered payload and *say* it was cut. The previous fixed slices
 * (200 / 300 / 400 / 600 / 1200 chars) cut JSON mid-token, so the model received
 * malformed JSON with no sign that anything was missing. Click/type/press/scroll
 * results are well under this cap, so they now arrive complete; bigger payloads
 * are cut at a character boundary and marked twice: once for a human reading the
 * card, once as a stable `[renderedTruncated …]` token an agent can parse to
 * decide whether to re-issue a narrower query.
 */
const MAX_RENDERED_CHARS = 4_000;
function clampRendered(text, maxChars = MAX_RENDERED_CHARS) {
    // 页面文本可能自带孤立代理项，也可能是上一次按码元切出来的；先修好再判断长度。
    const safe = toWellFormed(text);
    if (safe.length <= maxChars)
        return safe;
    const cut = sliceWellFormed(safe, maxChars);
    // 报数按**实际展示**的长度算：退掉的半个代理对算进 omitted，可见 + omitted = 总长。
    const omitted = safe.length - cut.length;
    return `${cut}\n… [renderedTruncated omittedChars=${omitted} limitChars=${maxChars}] narrow the query and call again to see the rest`;
}
/** Model-facing budget for one snapshot listing; `limit` narrows the listing. */
const SNAPSHOT_RENDER_MAX_CHARS = 8_000;
/** Model-facing budget for one console/network log listing. */
const LOG_RENDER_MAX_CHARS = 6_000;
/** Collapse one page-supplied field to a single line inside a rendered listing. */
function flattenOneLine(value, maxChars) {
    const flat = toWellFormed(value.replace(/\s+/g, ' ').trim());
    return flat.length <= maxChars ? flat : `${sliceWellFormed(flat, maxChars)}…`;
}
/** `HH:MM:SS` in UTC from an epoch-milliseconds stamp. */
function formatClock(epochMs) {
    return new Date(epochMs).toISOString().slice(11, 19);
}
function formatBytes(bytes) {
    if (bytes < 1024)
        return `${bytes} B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
/**
 * Reduce one captured network row to the fields this tool declares. The buffer
 * also carries request/response header maps and POST bodies; those stay out of
 * the value, because the value never reaches the model and the header dump is
 * what would blow the transcript.
 */
function networkRow(row) {
    const out = {
        method: typeof row.method === 'string' ? row.method : 'GET',
        url: flattenOneLine(typeof row.url === 'string' ? row.url : '', 200),
    };
    if (typeof row.resourceType === 'string')
        out.resourceType = row.resourceType;
    if (typeof row.status === 'number')
        out.status = row.status;
    if (typeof row.statusText === 'string' && row.statusText.length > 0)
        out.statusText = flattenOneLine(row.statusText, 60);
    if (typeof row.mimeType === 'string')
        out.mimeType = row.mimeType;
    if (typeof row.encodedDataLength === 'number')
        out.bytes = row.encodedDataLength;
    // CDP `wallTime` is a Timestamp in seconds, not milliseconds.
    if (typeof row.wallTime === 'number')
        out.time = formatClock(row.wallTime * 1000);
    if (row.finished === true)
        out.finished = true;
    if (row.failed === true)
        out.failed = true;
    if (row.canceled === true)
        out.canceled = true;
    if (typeof row.errorText === 'string' && row.errorText.length > 0)
        out.errorText = flattenOneLine(row.errorText, 120);
    return out;
}
/**
 * Resolve the element target a click/type tool received.
 * @param args - validated tool arguments carrying at most one targeting field.
 * @returns the CSS selector to send on the wire, refs translated to their attribute form.
 */
function targetSelector(args, refGeneration) {
    const hasSelector = typeof args.selector === 'string' && args.selector.length > 0;
    const hasRef = typeof args.ref === 'string' && args.ref.length > 0;
    if (hasSelector === hasRef) {
        throw new Error('provide exactly one of selector or ref (ref comes from browser_snapshot)');
    }
    if (hasRef) {
        const ref = args.ref;
        if (!SNAPSHOT_REF_SELECTOR_PATTERN.test(ref))
            throw new Error(`invalid ref: ${ref}`);
        // v1.8.2: carry the snapshot generation the model's ref came from. Every snapshot
        // renumbers refs, so `e3` alone would silently start meaning a different element
        // after any later snapshot (this session's, or another agent's on the same tab).
        // With the generation in the selector the extension can refuse a stale ref out
        // loud instead of clicking the wrong thing. No recorded generation (HTTP face,
        // no agent session) falls back to the bare form, which the extension resolves
        // against its current generation — the pre-1.8.2 meaning.
        return refGeneration === undefined ? `[data-dsh-ref="${ref}"]` : `[data-dsh-ref="g${refGeneration}:${ref}"]`;
    }
    return args.selector;
}
/** Whether a click/type/find call targets an element inside a same-origin frame. */
function usesFrameTarget(args) {
    return (typeof args.frameSelector === 'string' && args.frameSelector.length > 0)
        || (typeof args.selector === 'string' && args.selector.includes('>>>'));
}
function requireTabId(args, action) {
    if (typeof args.tabId !== 'number')
        throw new Error(`${action} requires tabId`);
    return args.tabId;
}
function requireWindowId(args, action) {
    if (typeof args.windowId !== 'number')
        throw new Error(`${action} requires windowId`);
    return args.windowId;
}
/**
 * Every tab the caller asked to close. `tabId` and `tabIds` are both accepted
 * (a batch call that repeats one id, or passes both, must not close it twice),
 * and the ids are deduplicated and normalised before they leave the host.
 */
function closeTabIds(args) {
    const asked = [
        ...(Array.isArray(args.tabIds) ? args.tabIds : []),
        ...(typeof args.tabId === 'number' ? [args.tabId] : []),
    ];
    const ids = [...new Set(asked.map(Number).filter(id => Number.isInteger(id) && id > 0))];
    if (ids.length === 0)
        throw new Error('close requires tabId or tabIds');
    return ids;
}
/** Actual pixel dimensions straight from the PNG's IHDR chunk (width/height are
 *  big-endian at offsets 16/20 after the 8-byte signature + 4-byte length + 4-byte
 *  type). The receipt should say how big the picture IS — fullPage captures are
 *  often 3-5 viewports tall and the model cannot tell from the byte count. */
function pngDimensions(buffer) {
    if (buffer.length < 24 || buffer.toString('latin1', 12, 16) !== 'IHDR')
        return {};
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}
/** Write one screenshot payload to the shots directory and return its durable location. */
async function saveScreenshot(controller, payload) {
    const dir = controller.shotsDir;
    if (dir === undefined)
        throw new Error('browser-bridge is not configured yet');
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const random = Math.random().toString(36).slice(2, 6);
    const file = path.join(dir, `${stamp}-${random}.${payload.format === 'jpeg' ? 'jpg' : 'png'}`);
    const buffer = Buffer.from(payload.base64, 'base64');
    await writeFile(file, buffer);
    const dims = payload.format === 'png' ? pngDimensions(buffer) : {};
    return {
        file,
        bytes: buffer.length,
        tabId: payload.tabId,
        title: payload.tabTitle,
        url: payload.tabUrl,
        ...dims,
        ...(payload.elementRect === undefined ? {} : { elementRect: payload.elementRect }),
    };
}
/** Write one PDF payload to `path` (absolute or relative to `controller.shotsDir`)
 *  and return the absolute path + size. Mirrors saveScreenshot's contract. */
async function savePdf(controller, payload, requestedPath) {
    const dir = controller.shotsDir;
    if (dir === undefined)
        throw new Error('browser-bridge is not configured yet');
    let file;
    if (requestedPath && path.isAbsolute(requestedPath)) {
        file = requestedPath;
        await mkdir(path.dirname(file), { recursive: true });
    }
    else {
        await mkdir(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const random = Math.random().toString(36).slice(2, 6);
        const name = requestedPath ? path.basename(requestedPath) : `${stamp}-${random}.pdf`;
        file = path.join(dir, name);
    }
    const buffer = Buffer.from(payload.base64, 'base64');
    await writeFile(file, buffer);
    return {
        file,
        bytes: buffer.length,
        tabId: payload.tabId,
        ...(payload.tabTitle === undefined ? {} : { title: payload.tabTitle }),
        ...(payload.tabUrl === undefined ? {} : { url: payload.tabUrl }),
    };
}
/** Write one MHTML archive payload to `path` (absolute or under `controller.shotsDir`).
 *  Mirrors savePdf's contract; MHTML is text, so it is written verbatim as UTF-8. */
async function saveMhtml(controller, payload, requestedPath) {
    const dir = controller.shotsDir;
    if (dir === undefined)
        throw new Error('browser-bridge is not configured yet');
    let file;
    if (requestedPath && path.isAbsolute(requestedPath)) {
        file = requestedPath;
        await mkdir(path.dirname(file), { recursive: true });
    }
    else {
        await mkdir(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const random = Math.random().toString(36).slice(2, 6);
        const name = requestedPath ? path.basename(requestedPath) : `${stamp}-${random}.mhtml`;
        file = path.join(dir, name);
    }
    const buffer = Buffer.from(payload.mhtml, 'utf8');
    await writeFile(file, buffer);
    return { file, bytes: buffer.length, tabId: payload.tabId };
}
/** Register every `browser_*` tool; each is a thin adapter over one extension command. */
function applyBrowserTools(ctx, controller) {
    // 提示词段落是锦上添花，注册失败（例如别的插件已经占了同一个全局名字）
    // 绝不能拖垮整条激活链——工具注册必须继续（issue #27）。名字也加了前缀，
    // 避免和 dsh-builtin-browser 的 `tool:browser` 撞车。
    try {
        ctx.systemPrompt.section({
            name: 'tool:browser-control',
            order: 112,
            text: 'The browser_* tools drive the user\'s real, logged-in browser through the DSH '
                + 'Browser Control extension; they act on the active tab unless a tabId is passed. '
                + 'Prefer browser_snapshot first on unfamiliar pages: it numbers interactive elements, '
                + 'and browser_click/browser_type accept the returned ref instead of guessing CSS selectors. '
                + 'browser_read extracts page text in a window (offset/limit) and reports how much text is '
                + 'left, browser_screenshot saves a PNG/JPEG and returns its file '
                + 'path (view it with an image tool). Calls fail with actionable copy while the bridge is '
                + 'disabled or no browser is connected. When a result is cut to bound token cost it is '
                + 'marked "[renderedTruncated omittedChars=N limitChars=L]" — re-issue a narrower query '
                + '(smaller limit, a pattern filter, or browser_read\'s offset) instead of assuming the '
                + 'page is shorter than it is.',
        });
    }
    catch (error) {
        ;
        ctx.logger?.warn?.(`browser-bridge: prompt section skipped — ${errorMessage(error)}`);
    }
    ctx.tools.register(defineTool({
        name: 'browser_navigate',
        description: 'Navigate a browser tab to a URL and wait for the page load to settle.',
        parameters: {
            instance: INSTANCE_PARAM,
            url: { type: 'string', required: true, description: 'Absolute URL to open in the tab.' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            waitUntil: { type: 'string', description: 'When the navigation counts as arrived: "load" (default) waits for the page load event (15s budget), "domcontentloaded" returns once the DOM is parsed (async components may still be mounting — follow with browser_wait if an element is missing), "commit" once the new document\'s address lands, "none" returns immediately with no arrival check at all.' },
            timeoutMs: { type: 'number', description: `How long to wait for the page load to settle: defaults to the waitUntil tier (load 15000, commit/domcontentloaded 4000), capped at ${NAV_MAX_MS}. An explicit value always wins over the tier.` },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    url: { type: 'string' },
                    title: { type: 'string' },
                    pendingUrl: { type: 'string' },
                    loadPending: { type: 'boolean' },
                    siteUnreachable: { type: 'boolean' },
                    waitUntil: { type: 'string' },
                    waitedMs: { type: 'number' },
                    readyState: { type: 'string' },
                    httpStatus: { type: 'number' },
                },
            },
            render: (_args, value) => {
                const label = [value.title, value.url].filter(part => typeof part === 'string' && part.length > 0).join(' — ');
                const shows = label.length > 0 ? label : '(untitled)';
                // Nothing was navigated to: say that instead of "now shows <the URL you asked for>".
                if (value.siteUnreachable === true) {
                    return [{ type: 'text', text: `Tab ${value.tabId} could not load ${String(value.url ?? '')} — the browser landed on its own error page (DNS failure or no connection), so browser_read/browser_snapshot return that error page, not the site.` }];
                }
                // The wait budget ran out before the new document settled: the tab may still
                // be showing the previous page, so do not call it loaded.
                if (value.loadPending === true) {
                    const to = typeof value.pendingUrl === 'string' && value.pendingUrl.length > 0 ? value.pendingUrl : 'the requested URL';
                    return [{ type: 'text', text: `Tab ${value.tabId} is still loading ${to} — the load had not settled when the wait budget ran out, so the tab may still be showing ${shows}. Re-check with browser_read before acting on it (or raise timeoutMs).` }];
                }
                if (typeof value.pendingUrl === 'string' && value.pendingUrl.length > 0) {
                    return [{ type: 'text', text: `Tab ${value.tabId} shows ${shows} and is navigating to ${value.pendingUrl}` }];
                }
                // Issue #39: a 401/403/500 page settles like any other and reports a URL, so
                // "now shows X" reads as success. Say what the server actually answered.
                if (typeof value.httpStatus === 'number' && value.httpStatus >= 400) {
                    return [{ type: 'text', text: `Tab ${value.tabId} landed on ${shows} — but the server answered HTTP ${value.httpStatus}, so this is an error document, not the page content. Its text may be an auth/error message; do not treat it as the site.` }];
                }
                const statusNote = typeof value.httpStatus === 'number' ? ` (HTTP ${value.httpStatus})` : '';
                return [{ type: 'text', text: `Tab ${value.tabId} now shows ${shows}${statusNote}` }];
            },
        },
        isConcurrencySafe: () => false,
        presentCall: args => ({ card: 'generic', title: `Open ${args.url}`, kind: 'other' }),
        async execute(args, exec) {
            const waitUntil = args.waitUntil === undefined ? 'load' : String(args.waitUntil);
            if (!(waitUntil in NAV_TIERS)) {
                throw new Error(`browser_navigate: waitUntil must be one of none, commit, domcontentloaded, load — got "${waitUntil}"`);
            }
            const params = { url: args.url, waitUntil };
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            // Explicit timeoutMs always wins over the tier; 'none' waits 0 and sends
            // no budget at all. The bridge gets budget+2s so the extension's own
            // "navigation did not arrive" always reports before the bridge's ceiling.
            let budgetMs = NAV_TIERS[waitUntil];
            if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) {
                budgetMs = Math.min(NAV_MAX_MS, Math.max(100, Math.trunc(args.timeoutMs)));
            }
            if (waitUntil !== 'none')
                params.timeoutMs = budgetMs;
            const raw = await controller.execute('nav', params, exec.signal, waitUntil === 'none' ? undefined : budgetMs + BRIDGE_MARGIN_MS, args.instance);
            // The declared schema is closed, so the fields describing a navigation that did
            // not arrive have to be carried over on purpose. The old shape check
            // (`siteUnreachable === true`) also missed the object the extension really
            // sends, so an unreachable target came back as a plain success.
            const out = { tabId: raw.tabId };
            if (typeof raw.url === 'string')
                out.url = raw.url;
            if (typeof raw.title === 'string')
                out.title = raw.title;
            if (typeof raw.pendingUrl === 'string')
                out.pendingUrl = raw.pendingUrl;
            if (raw.loadPending === true)
                out.loadPending = true;
            const unreachable = raw.siteUnreachable === true
                || (typeof raw.siteUnreachable === 'object' && raw.siteUnreachable !== null);
            if (unreachable)
                out.siteUnreachable = true;
            if (typeof raw.waitUntil === 'string')
                out.waitUntil = raw.waitUntil;
            if (typeof raw.waitedMs === 'number')
                out.waitedMs = raw.waitedMs;
            if (typeof raw.readyState === 'string' && raw.readyState.length > 0)
                out.readyState = raw.readyState;
            // Only carry a real, positive status: older extensions never send this field and
            // 0 means "the document did not report one", both of which must stay absent.
            if (typeof raw.httpStatus === 'number' && Number.isFinite(raw.httpStatus) && raw.httpStatus > 0) {
                out.httpStatus = Math.trunc(raw.httpStatus);
            }
            return out;
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_read',
        description: 'Read the current page: title, URL and the page text itself (or full HTML) in a window you control with offset/limit. The returned text is what you see — no separate fetch step is needed.',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            mode: { type: 'string', description: '"text" (default) for visible text, "html" for the whole document.' },
            offset: { type: 'number', description: `Character index the window starts at; default 0. Use the "call again with offset=" value the previous result reported.` },
            limit: { type: 'number', description: `Characters to return; default and cap ${READ_WINDOW_MAX_CHARS}.` },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    mode: { type: 'string', required: true },
                    title: { type: 'string', required: true },
                    url: { type: 'string', required: true },
                    content: { type: 'string', required: true },
                    truncated: { type: 'boolean', required: true },
                    offset: { type: 'number', required: true },
                    totalChars: { type: 'number', required: true },
                },
            },
            render: (_args, value) => {
                const end = value.offset + value.content.length;
                const head = `${value.title} (${value.url}) — ${value.mode} chars ${value.offset}-${end} of ${value.totalChars}`
                    + (value.truncated ? `; call again with offset=${end} to continue` : '');
                return [{ type: 'text', text: `${head}\n\n${value.content}` }];
            },
        },
        presentCall: () => ({ card: 'generic', title: 'Read browser page', kind: 'other' }),
        async execute(args, exec) {
            const mode = args.mode === 'html' ? 'html' : 'text';
            const offset = Math.max(0, Math.floor(Number(args.offset ?? 0)) || 0);
            const limit = Math.min(READ_WINDOW_MAX_CHARS, Math.max(1, Math.floor(Number(args.limit ?? READ_WINDOW_MAX_CHARS)) || READ_WINDOW_MAX_CHARS));
            const raw = await controller.execute('content', args.tabId === undefined ? { mode } : { mode, tabId: args.tabId }, exec.signal, undefined, args.instance);
            const full = raw.content ?? '';
            // 码元窗口可能切在代理对中间；修成 well-formed，长度不变（U+FFFD 也是一码元），
            // offset/truncated 的算术保持原语义。
            const content = toWellFormed(full.slice(offset, offset + limit));
            return {
                tabId: raw.tabId,
                mode,
                title: raw.title ?? '',
                url: raw.url ?? '',
                content,
                truncated: offset + content.length < full.length,
                offset,
                totalChars: full.length,
            };
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_snapshot',
        description: 'Inventory the page\'s interactive elements with stable refs; pass a ref to browser_click/browser_type afterwards. mode:"ax" numbers them by Chrome\'s accessibility tree (role + accessible name), which survives a DOM redesign; the default mode matches CSS selectors.',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            offset: { type: 'number', description: 'Skip this many items into the inventory (paging); default 0. Refs are valid for THIS call only — take the next page in the same breath if you need stable refs.' },
            limit: { type: 'number', description: 'Page size: max items returned by this call; defaults to 120. The extension supplies up to a 200-item window per call.' },
            mode: { type: 'string', description: '"ax" for the accessibility tree, "dom" (default) for the selector list. "ax" falls back to "dom" with axFallback set if the page gives no a11y tree.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    title: { type: 'string', required: true },
                    url: { type: 'string', required: true },
                    mode: { type: 'string' },
                    axFallback: { type: 'string' },
                    offset: { type: 'number', required: true },
                    total: { type: 'number' },
                    returned: { type: 'number' },
                    nextOffset: { type: 'number' },
                    hasMore: { type: 'boolean', required: true },
                    crossOriginFrames: { type: 'number' },
                    refGeneration: { type: 'number' },
                    items: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                ref: { type: 'string', required: true },
                                tag: { type: 'string', required: true },
                                role: { type: 'string' },
                                name: { type: 'string' },
                                href: { type: 'string' },
                                frame: { type: 'string' },
                            },
                        },
                    },
                },
            },
            render: (_args, value) => {
                const shown = value.items.length;
                const start = value.offset + 1;
                const end = value.offset + shown;
                const totalText = value.total === undefined ? `${value.returned ?? shown} available` : `${value.total} on the page`;
                const range = shown === 0 ? `no items at offset ${value.offset}` : `items ${start}–${end} of ${totalText}`;
                const capped = value.total !== undefined && value.returned !== undefined && value.total > value.returned
                    ? ` (this extension returns at most ${value.returned}-item windows — use browser_find/browser_read to reach the rest)`
                    : '';
                const next = value.nextOffset === undefined ? '' : `; next page: offset ${value.nextOffset}`;
                const frameNote = value.crossOriginFrames === undefined
                    ? ''
                    : `; ${value.crossOriginFrames} cross-origin frame(s) not readable (same-origin only)`;
                const head = `${range}${capped}${next}${frameNote}`
                    + ` (mode ${value.mode ?? 'dom'}); click or fill them by ref:`
                    + (value.axFallback === undefined ? '' : `\n(mode ax fell back to dom: ${value.axFallback})`);
                const lines = value.items.map(item => {
                    const name = item.name === undefined ? '' : ` "${flattenOneLine(item.name, 80)}"`;
                    const href = item.href === undefined ? '' : ` -> ${flattenOneLine(item.href, 100)}`;
                    const frame = item.frame === undefined ? '' : ` (in ${flattenOneLine(item.frame, 120)})`;
                    return `[${item.ref}] ${item.role ?? item.tag}${name}${href}${frame}`;
                });
                return [{ type: 'text', text: clampRendered([head, ...lines].join('\n'), SNAPSHOT_RENDER_MAX_CHARS) }];
            },
        },
        presentCall: () => ({ card: 'generic', title: 'Snapshot browser page', kind: 'other' }),
        async execute(args, exec) {
            const offset = Math.max(0, Math.trunc(typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0));
            const limit = Math.min(200, Math.max(1, typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 120));
            // Ask for the largest window the extension offers (200) and page in the
            // plugin: older surfaces never learned an offset parameter, and they do
            // report `total`, so paging stays plugin-side (v1.7.7).
            const params = { limit: 200 };
            if (typeof args.tabId === 'number')
                params.tabId = args.tabId;
            if (typeof args.mode === 'string')
                params.mode = args.mode;
            const raw = await controller.execute('snapshot', params, exec.signal, undefined, args.instance);
            // v1.8.2: remember which generation these refs belong to, so a later click/type
            // in THIS session can name it and the extension can refuse a superseded ref
            // instead of clicking whatever now answers to `e3`.
            const generation = typeof raw.generation === 'number' && Number.isFinite(raw.generation)
                ? Math.trunc(raw.generation)
                : undefined;
            const sessionId = TOOL_SESSION.getStore();
            if (generation !== undefined && sessionId !== undefined && typeof raw.tabId === 'number') {
                controller.noteRefGeneration(sessionId, args.instance, raw.tabId, generation);
            }
            // 版本错位必须说出来：v1.0.10 及更早的扩展没有 AX 快照（1.0.11 才加的），
            // 它会照单收下 mode:"ax" 然后回一份 DOM 结果，既不带 mode 也不带 axFallback
            // （本机实测：扩展 1.0.10，两次请求的响应完全一样）。那时模型只看到「(mode dom)」，
            // 读不出「我要的 ax 被旧扩展静默降级了」，会把标签名当成可访问名。
            // 按「请求的模式 vs 回报的模式」比对，不一致就自己写 axFallback——扩展不用改，老扩展立刻受益。
            const requestedAx = args.mode === 'ax';
            const gotAx = raw.mode === 'ax' || raw.ax !== undefined;
            const axFallback = typeof raw.axFallback === 'string' && raw.axFallback.length > 0
                ? raw.axFallback
                : (requestedAx && !gotAx
                    ? 'this extension ignored mode:"ax" and returned CSS-DOM matches (AX mode needs DSH Browser Control extension v1.0.11 or newer) — the names below are tag names, not accessible names'
                    : undefined);
            const window = Array.isArray(raw.items) ? raw.items : [];
            const returned = window.length;
            const reportedTotal = typeof raw.total === 'number' && Number.isFinite(raw.total) ? Math.trunc(raw.total) : undefined;
            const total = reportedTotal === undefined ? undefined : Math.max(returned, reportedTotal);
            const page = window.slice(offset, offset + limit);
            const hasMore = offset + page.length < returned;
            const crossOriginFrames = typeof raw.crossOriginFrames === 'number' && raw.crossOriginFrames > 0
                ? Math.trunc(raw.crossOriginFrames)
                : undefined;
            const receipt = {
                tabId: raw.tabId,
                title: raw.title ?? '',
                url: raw.url ?? '',
                ...(raw.mode === undefined ? {} : { mode: raw.mode }),
                ...(axFallback === undefined ? {} : { axFallback }),
                offset,
                ...(total === undefined ? {} : { total }),
                returned,
                hasMore,
                ...(crossOriginFrames === undefined ? {} : { crossOriginFrames }),
                ...(generation === undefined ? {} : { refGeneration: generation }),
                ...(hasMore ? { nextOffset: offset + page.length } : {}),
                items: page.map(item => ({
                    ref: item.ref,
                    tag: item.tag,
                    ...(item.role === undefined ? {} : { role: item.role }),
                    ...(item.name === undefined ? {} : { name: item.name }),
                    ...(item.href === undefined ? {} : { href: item.href }),
                    ...(item.frame === undefined ? {} : { frame: item.frame }),
                })),
            };
            return receipt;
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_click',
        description: 'Click a page element with real mouse events; target it by snapshot ref or CSS selector.',
        parameters: {
            instance: INSTANCE_PARAM,
            ref: { type: 'string', description: 'Element ref from browser_snapshot (e.g. "e3"); wins over selector.' },
            selector: { type: 'string', description: 'CSS selector; ignored when ref is given. Same-origin frames: either "iframe#shell >>> textarea" or pair this with frameSelector.' },
            frameSelector: { type: 'string', description: 'CSS selector of a same-origin iframe to resolve `selector` inside; chain nested frames with ">>>". Ignored when ref is given (refs already know their frame). Cross-origin frames are not supported.' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            doubleClick: { type: 'boolean', description: 'Send a double click instead.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: `Click ${args.ref ?? args.selector ?? ''}`, kind: 'other' }),
        async execute(args, exec) {
            const params = {
                selector: targetSelector(args, controller.refGeneration(TOOL_SESSION.getStore(), args.instance, args.tabId)),
            };
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            if (args.doubleClick !== undefined)
                params.doubleClick = args.doubleClick;
            if (args.ref === undefined && typeof args.frameSelector === 'string' && args.frameSelector.length > 0) {
                params.frameSelector = args.frameSelector;
            }
            return await controller.execute('click', params, exec.signal, undefined, args.instance);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_type',
        description: 'Fill an input/textarea/select/contentEditable (React-compatible events); optionally press Enter afterwards.',
        parameters: {
            instance: INSTANCE_PARAM,
            value: { type: 'string', required: true, description: 'Text to put into the element.' },
            ref: { type: 'string', description: 'Element ref from browser_snapshot; wins over selector.' },
            selector: { type: 'string', description: 'CSS selector; ignored when ref is given. Same-origin frames: either "iframe#shell >>> textarea" or pair this with frameSelector.' },
            frameSelector: { type: 'string', description: 'CSS selector of a same-origin iframe to resolve `selector` inside; chain nested frames with ">>>". Ignored when ref is given. Cross-origin frames are not supported.' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            submit: { type: 'boolean', description: 'Press Enter after filling.' },
            mode: { type: 'string', enum: ['fill', 'type'], description: '"fill" (default) sets the value directly and fires input/change — right for normal forms. "type" focuses the element and sends per-character trusted key events, which terminals (hterm/xterm) and keydown-only editors require; their value may stay empty because the widget consumes keys instead of storing text.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: `Type into ${args.ref ?? args.selector ?? 'element'}`, kind: 'other' }),
        async execute(args, exec) {
            const params = {
                selector: targetSelector(args, controller.refGeneration(TOOL_SESSION.getStore(), args.instance, args.tabId)),
                value: args.value,
            };
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            if (args.ref === undefined && typeof args.frameSelector === 'string' && args.frameSelector.length > 0) {
                params.frameSelector = args.frameSelector;
            }
            if (args.mode === 'type')
                params.mode = 'type';
            const filled = await controller.execute('input', params, exec.signal, undefined, args.instance);
            if (args.submit === true) {
                await controller.execute('press', args.tabId === undefined ? { key: 'Enter' } : { key: 'Enter', tabId: args.tabId }, exec.signal, undefined, args.instance);
            }
            return filled;
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_press',
        description: 'Send a real keyboard event to the page: a named key (Enter, Tab, Escape, ArrowDown…), a single character, or a combination such as "Ctrl+A" / "Shift+ArrowRight".',
        parameters: {
            instance: INSTANCE_PARAM,
            key: { type: 'string', required: true, description: 'Named key, a single character, or "Modifier+Key" (alt, ctrl/control, meta/command, shift). Unknown names now fail loudly instead of doing nothing.' },
            modifiers: { type: 'array', items: { type: 'string' }, description: 'Alternative to the "Ctrl+A" spelling: ["ctrl", "shift"]. Shift alone still lets the character be typed; ctrl/meta suppress insertion.' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: `Press ${args.key}`, kind: 'other' }),
        async execute(args, exec) {
            const params = { key: args.key };
            if (Array.isArray(args.modifiers))
                params.modifiers = args.modifiers;
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            return await controller.execute('press', params, exec.signal, undefined, args.instance);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_scroll',
        description: 'Scroll the page viewport by a delta and report the resulting position.',
        parameters: {
            instance: INSTANCE_PARAM,
            x: { type: 'number', description: 'Horizontal delta in pixels; defaults to 0.' },
            y: { type: 'number', description: 'Vertical delta in pixels; positive scrolls down.' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: () => ({ card: 'generic', title: 'Scroll browser page', kind: 'other' }),
        async execute(args, exec) {
            const params = { x: args.x ?? 0, y: args.y ?? 0 };
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            return await controller.execute('scroll', params, exec.signal, undefined, args.instance);
        },
    }));
    /** Page-side ceiling of `cmdWait`; the bridge budget adds slack on top. */
    const WAIT_MAX_MS = 120_000;
    ctx.tools.register(defineTool({
        name: 'browser_wait',
        description: 'Block until a selector appears, some text shows up in the body, or a page-side predicate turns true. Use it after navigation for SPA routes and lazy-rendered content, which browser_navigate does not wait for.',
        parameters: {
            instance: INSTANCE_PARAM,
            selector: { type: 'string', description: 'CSS selector that must exist in the document.' },
            text: { type: 'string', description: 'Literal substring that must appear in document.body.innerText.' },
            fn: { type: 'string', description: 'JS predicate evaluated in the page: an expression ("window.x === 3") or a function body ("() => !!document.querySelector(\'.row\')").' },
            timeoutMs: { type: 'number', description: `Give up after this many milliseconds; defaults to 15000, capped at ${WAIT_MAX_MS}.` },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: `Wait for ${args.selector ?? args.text ?? 'page condition'}`, kind: 'other' }),
        async execute(args, exec) {
            const given = ['selector', 'text', 'fn'].filter(k => args[k] !== undefined && String(args[k]).length > 0);
            if (given.length === 0)
                throw new Error('browser_wait needs exactly one of selector, text, fn — otherwise there is nothing to wait for');
            if (given.length > 1)
                throw new Error(`browser_wait takes one condition, got ${given.join(' + ')} — pick the one you actually mean`);
            const timeoutMs = Math.min(WAIT_MAX_MS, Math.max(100, Number(args.timeoutMs ?? 15_000)));
            const params = { [given[0]]: args[given[0]], timeoutMs };
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            // Slack so the page-side timeout always reports before the bridge gives up.
            controller.requireExtensionCommand('wait', '1.0.2');
            return await controller.execute('wait', params, exec.signal, timeoutMs + 10_000, args.instance);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_find',
        description: 'Describe the elements matching a CSS selector — count, tag, id, class, text, href and viewport rect. Read-only; use it to decide what to click and to verify the page state.',
        parameters: {
            instance: INSTANCE_PARAM,
            selector: { type: 'string', required: true, description: 'CSS selector to query. Same-origin frames: either "iframe#shell >>> textarea" or pair this with frameSelector.' },
            frameSelector: { type: 'string', description: 'CSS selector of a same-origin iframe to resolve `selector` inside; chain nested frames with ">>>". Cross-origin frames are not supported.' },
            limit: { type: 'number', description: 'Maximum items to describe; defaults to 10, capped at 50 (count is always the full total).' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: `Find ${args.selector}`, kind: 'other' }),
        async execute(args, exec) {
            const params = { selector: args.selector };
            if (args.limit !== undefined)
                params.limit = args.limit;
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            if (typeof args.frameSelector === 'string' && args.frameSelector.length > 0)
                params.frameSelector = args.frameSelector;
            return await controller.execute('find', params, exec.signal, undefined, args.instance);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_hold',
        description: 'Put a cancellable take-over overlay on a tab so the user can see that you are working on this page and cannot mis-click. The card title is fixed by the extension; your `note` is the body text only (≤400 chars, newlines flattened). The user double-clicks the page (or presses Escape twice, or holds Escape) to close it — you can keep working. Pressing the card\'s abort button blocks your click/input/press/nav on that tab until you call action="off" (which counts as confirming you continue). This is a soft layer, not a security boundary: the popup lock is the thing that actually freezes the browser. Returns `covered:false` with a `reason` when the page cannot be covered (browser pages, error pages, CSP-strict frames, PDF viewer, an open native dialog).',
        parameters: {
            instance: INSTANCE_PARAM,
            action: { type: 'string', enum: ['on', 'off', 'status'], required: true, description: '"on" shows the overlay, "off" removes it (and clears the abort state), "status" reports what is actually on the page.' },
            note: { type: 'string', description: 'on: body text — say what you are doing (e.g. "正在把「局域网」档改成放行"). The title cannot be set.' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: `Overlay ${args.action}`, kind: 'other' }),
        async execute(args, exec) {
            const action = String(args.action);
            if (!['on', 'off', 'status'].includes(action))
                throw new Error('browser_hold action must be on, off or status');
            const params = { action };
            if (args.action === 'on' && args.note !== undefined)
                params.note = args.note;
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            controller.requireExtensionCommand('hold', '1.0.19');
            return await controller.execute('hold', params, exec.signal, undefined, args.instance);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_cookies',
        description: 'Read, set or remove cookies of a tab (CDP Network.*, no new permission). Cookie values are credentials — a get returns them in full and they land in the model-visible text, so filter by domain and do not point this at a page whose cookies you do not actually need. set/remove need an anchor: url, or domain (with optional path).',
        parameters: {
            instance: INSTANCE_PARAM,
            action: { type: 'string', enum: ['get', 'set', 'remove'], required: true, description: '"get" lists cookies visible to the tab (domain filter optional); "set" writes one; "remove" deletes one and reports whether it is still visible afterwards.' },
            name: { type: 'string', description: 'set/remove: cookie name (required).' },
            value: { type: 'string', description: 'set: cookie value (required; pass an empty string to clear the content).' },
            domain: { type: 'string', description: 'get: only cookies whose domain contains this substring. set/remove: anchor — the cookie domain.' },
            url: { type: 'string', description: 'set/remove: alternative anchor — Chrome derives origin/secure defaults from it.' },
            path: { type: 'string', description: 'set/remove: cookie path.' },
            secure: { type: 'boolean', description: 'set: https-only cookie.' },
            httpOnly: { type: 'boolean', description: 'set: hide the cookie from page scripts.' },
            sameSite: { type: 'string', description: 'set: Strict | Lax | None.' },
            expires: { type: 'number', description: 'set: Unix seconds; omit for a session cookie.' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: `Cookies ${args.action}`, kind: 'other' }),
        async execute(args, exec) {
            // 三条命令各写一个字面量调用点：verify_surface 对账的是
            // `controller.execute('命令名')` 的字面量，动态拼名字会让
            // 「扩展实现了但 agent 拿不到」那条断言瞎掉。
            const command = args.action === 'get' ? 'cookies.get'
                : args.action === 'set' ? 'cookies.set'
                    : args.action === 'remove' ? 'cookies.remove'
                        : null;
            if (command === null)
                throw new Error('browser_cookies action must be get, set or remove');
            const params = {};
            if (args.name !== undefined)
                params.name = args.name;
            if (args.value !== undefined)
                params.value = args.value;
            if (args.domain !== undefined)
                params.domain = args.domain;
            if (args.url !== undefined)
                params.url = args.url;
            if (args.path !== undefined)
                params.path = args.path;
            if (args.secure !== undefined)
                params.secure = args.secure;
            if (args.httpOnly !== undefined)
                params.httpOnly = args.httpOnly;
            if (args.sameSite !== undefined)
                params.sameSite = args.sameSite;
            if (args.expires !== undefined)
                params.expires = args.expires;
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            // The gates follow the same literal rule: one `requireExtensionCommand` per
            // call point, spelled out, so verify_surface can reconcile them textually.
            if (command === 'cookies.get') {
                controller.requireExtensionCommand('cookies.get', '1.2.0');
                return await controller.execute('cookies.get', params, exec.signal, undefined, args.instance);
            }
            if (command === 'cookies.set') {
                controller.requireExtensionCommand('cookies.set', '1.2.0');
                return await controller.execute('cookies.set', params, exec.signal, undefined, args.instance);
            }
            controller.requireExtensionCommand('cookies.remove', '1.2.0');
            return await controller.execute('cookies.remove', params, exec.signal, undefined, args.instance);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_dialog',
        description: 'Read or change how native alert/confirm/prompt dialogs are answered (accept, dismiss, or manual), and get the recent dialog log so you can prove one appeared.',
        parameters: {
            instance: INSTANCE_PARAM,
            policy: { type: 'string', enum: ['accept', 'dismiss', 'manual'], description: 'Set this policy; omit to only read the current one.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: args.policy ? `Dialog policy → ${args.policy}` : 'Read dialog policy', kind: 'other' }),
        async execute(args, exec) {
            const params = {};
            if (args.policy !== undefined)
                params.policy = args.policy;
            controller.requireExtensionCommand('dialog', '1.0.2');
            return await controller.execute('dialog', params, exec.signal, undefined, args.instance);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_info',
        description: 'Report which browsers are actually attached and which extension build each one runs. With more than one browser and no `instance`, this lists them WITHOUT touching any of them — use it to find the right target. Pass `instance` to get that browser\'s own report. Run it first when behaviour looks wrong: a stale extension or the wrong profile explains most of it.',
        parameters: {
            instance: INSTANCE_PARAM,
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: () => ({ card: 'generic', title: 'Browser identity', kind: 'other' }),
        async execute(args, exec) {
            const attached = controller.instances();
            // Several browsers and no target: answer the question that was actually
            // asked. Dispatching here would pick one arbitrarily — the exact guess the
            // rest of this version refuses to make.
            if (args.instance === undefined && attached.length > 1) {
                return {
                    instances: attached,
                    count: attached.length,
                    hint: 'More than one browser is attached. Pass instance (label, full id or unique id prefix) to the other browser_* tools; without it they fail as instance_required and send nothing.',
                };
            }
            const result = await controller.execute('browser.info', {}, exec.signal, undefined, args.instance);
            // Name the browser this report came from. Before v1.8.0 two profiles on the
            // same Chrome build produced byte-identical output, which made "which one am
            // I on?" unanswerable during troubleshooting.
            const target = controller.peekInstance(args.instance);
            if (target === undefined)
                return result;
            return {
                ...result,
                instance: {
                    key: target.key,
                    legacy: target.legacy,
                    ...(target.id === undefined ? {} : { id: target.id }),
                    ...(target.label === undefined ? {} : { label: target.label }),
                },
            };
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_tabs',
        description: 'List tabs, or open/close/activate/group/ungroup, or go back/forward in the tab\'s history. `close` takes one tab (`tabId`) or several (`tabIds`); the result accounts for every id, so a retry is safe.',
        parameters: {
            instance: INSTANCE_PARAM,
            action: { type: 'string', required: true, description: 'One of: list, open, close, activate, group, ungroup, back, forward.' },
            url: { type: 'string', description: 'URL for the open action.' },
            tabId: { type: 'number', description: 'Target tab for close/activate/group/back/forward; defaults to the active tab for back/forward.' },
            tabIds: { type: 'array', items: { type: 'number' }, description: 'For close: every tab to close in one call. The result reports each id (closed / alreadyGone / failed) instead of stopping at the first failure.' },
            active: { type: 'boolean', description: 'Whether a newly opened tab becomes active; defaults to true.' },
            group: { type: 'boolean', description: 'For open: put the new tab in the DSH tab group. Defaults to true; pass false to keep it loose.' },
            waitUntil: { type: 'string', description: 'For open/back/forward: when the navigation counts as arrived — same tiers as browser_navigate (load default / domcontentloaded / commit / none). back/forward report unchanged:true + a reason when the tab is already at the oldest/newest history entry.' },
            timeoutMs: { type: 'number', description: 'For open/back/forward: wait budget, overriding the waitUntil tier (load 15000, commit/domcontentloaded 4000).' },
            windowId: { type: 'number', description: 'For ungroup: only dissolve that window’s DSH group; omit to clear every window.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: `Browser tabs: ${args.action}`, kind: 'other' }),
        async execute(args, exec) {
            switch (args.action) {
                case 'list':
                    return await controller.execute('tabs.list', {}, exec.signal, undefined, args.instance);
                case 'open': {
                    if (typeof args.url !== 'string' || args.url.length === 0)
                        throw new Error('open requires url');
                    const waitUntil = args.waitUntil === undefined ? 'load' : String(args.waitUntil);
                    if (!(waitUntil in NAV_TIERS)) {
                        throw new Error(`browser_tabs open: waitUntil must be one of none, commit, domcontentloaded, load — got "${waitUntil}"`);
                    }
                    const params = { url: args.url, waitUntil };
                    if (args.active !== undefined)
                        params.active = args.active;
                    if (args.group !== undefined)
                        params.group = args.group;
                    if (waitUntil === 'none') {
                        return await controller.execute('tabs.open', params, exec.signal, undefined, args.instance);
                    }
                    let budgetMs = NAV_TIERS[waitUntil];
                    if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) {
                        budgetMs = Math.min(NAV_MAX_MS, Math.max(100, Math.trunc(args.timeoutMs)));
                    }
                    params.timeoutMs = budgetMs;
                    return await controller.execute('tabs.open', params, exec.signal, budgetMs + BRIDGE_MARGIN_MS, args.instance);
                }
                case 'close': {
                    const ids = closeTabIds(args);
                    // One id keeps the single-tab command; several go out as ONE command
                    // (`tabs.closeMany`) instead of N round-trips that can die in between.
                    if (ids.length === 1)
                        return await controller.execute('tabs.close', { tabId: ids[0] }, exec.signal, undefined, args.instance);
                    controller.requireExtensionCommand('tabs.closeMany', '1.0.17');
                    return await controller.execute('tabs.closeMany', { tabIds: ids }, exec.signal, undefined, args.instance);
                }
                case 'activate':
                    return await controller.execute('tabs.activate', { tabId: requireTabId(args, 'activate') }, exec.signal, undefined, args.instance);
                case 'back':
                case 'forward': {
                    // Same wait-shape as open: tier default load, explicit budget, bridge
                    // margin so the reply can outlive the tier without the bridge timing out.
                    // 两条各写一个字面量调用点（surface 台对账 execute 字面量，拼名字会瞎）。
                    const waitUntil = args.waitUntil === undefined ? 'load' : String(args.waitUntil);
                    if (!(waitUntil in NAV_TIERS)) {
                        throw new Error(`browser_tabs ${args.action}: waitUntil must be one of none, commit, domcontentloaded, load — got "${waitUntil}"`);
                    }
                    const params = { waitUntil };
                    if (args.tabId !== undefined)
                        params.tabId = args.tabId;
                    let budgetMs = NAV_TIERS[waitUntil];
                    if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) {
                        budgetMs = Math.min(NAV_MAX_MS, Math.max(100, Math.trunc(args.timeoutMs)));
                    }
                    params.timeoutMs = budgetMs;
                    if (args.action === 'back') {
                        controller.requireExtensionCommand('tabs.back', '1.7.0');
                        return await controller.execute('tabs.back', params, exec.signal, budgetMs + BRIDGE_MARGIN_MS, args.instance);
                    }
                    controller.requireExtensionCommand('tabs.forward', '1.7.0');
                    return await controller.execute('tabs.forward', params, exec.signal, budgetMs + BRIDGE_MARGIN_MS, args.instance);
                }
                case 'group':
                    controller.requireExtensionCommand('tabs.group', '1.0.10');
                    return await controller.execute('tabs.group', { tabId: requireTabId(args, 'group') }, exec.signal, undefined, args.instance);
                case 'ungroup': {
                    const params = {};
                    if (typeof args.windowId === 'number')
                        params.windowId = args.windowId;
                    controller.requireExtensionCommand('tabs.ungroup', '1.0.10');
                    return await controller.execute('tabs.ungroup', params, exec.signal, undefined, args.instance);
                }
                default:
                    throw new Error(`unknown tabs action: ${String(args.action)} (use list|open|close|activate|group|ungroup)`);
            }
        },
    }));
    // Window control is an explicit, opt-in surface: no other tool ever touches
    // window geometry or state (the input path only focuses), so everything the
    // model does to the user's windows is visible as a browser_windows call.
    ctx.tools.register(defineTool({
        name: 'browser_windows',
        description: 'Inspect and control browser windows: list windows with geometry and state, open a new window (optionally positioned/sized), update state (minimize / maximize / fullscreen / focus) or geometry, close a whole window (all its tabs go too), or move tabs between windows. Geometry and state changes happen only through this tool. open is the only non-idempotent action: if it times out, run action:"list" first — the window may already exist.',
        parameters: {
            instance: INSTANCE_PARAM,
            action: { type: 'string', required: true, description: 'One of: list, open, update, close, moveTab.' },
            windowId: { type: 'number', description: 'Target window for update/close/moveTab.' },
            url: { type: 'string', description: 'For open: a URL or an array of URLs (one tab each); defaults to about:blank.' },
            state: { type: 'string', description: 'For open/update: normal | minimized | maximized | fullscreen.' },
            left: { type: 'number', description: 'For open/update: window left edge in screen pixels.' },
            top: { type: 'number', description: 'For open/update: window top edge in screen pixels.' },
            width: { type: 'number', description: 'For open/update: window width in screen pixels.' },
            height: { type: 'number', description: 'For open/update: window height in screen pixels.' },
            focused: { type: 'boolean', description: 'For open/update: focus the window. focused:true on a minimized window restores it WITHOUT un-maximizing (state:"normal" would un-maximize).' },
            alwaysOnTop: { type: 'boolean', description: 'For update: keep the window above others.' },
            drawAttention: { type: 'boolean', description: 'For update: flash the taskbar entry to get the user\'s attention without stealing focus.' },
            incognito: { type: 'boolean', description: 'For open: open in incognito. Fails honestly when the extension is not allowed in incognito.' },
            tabId: { type: 'number', description: 'For moveTab: one tab to move.' },
            tabIds: { type: 'array', items: { type: 'number' }, description: 'For moveTab: several tabs to move in order; each is reported individually.' },
            index: { type: 'number', description: 'For moveTab: target position in the destination window; omit for the end.' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: clampRendered(JSON.stringify(value)) }],
        },
        presentCall: args => ({ card: 'generic', title: `Browser windows: ${args.action}`, kind: 'other' }),
        async execute(args, exec) {
            switch (args.action) {
                case 'list':
                    controller.requireExtensionCommand('windows.list', '1.6.0');
                    return await controller.execute('windows.list', {}, exec.signal, undefined, args.instance);
                case 'open': {
                    const params = {};
                    if (args.url !== undefined)
                        params.url = args.url;
                    if (args.state !== undefined)
                        params.state = args.state;
                    if (args.incognito === true)
                        params.incognito = true;
                    for (const k of ['left', 'top', 'width', 'height']) {
                        if (typeof args[k] === 'number')
                            params[k] = args[k];
                    }
                    if (args.focused !== undefined)
                        params.focused = args.focused;
                    controller.requireExtensionCommand('windows.open', '1.6.0');
                    return await controller.execute('windows.open', params, exec.signal, undefined, args.instance);
                }
                case 'update': {
                    const params = { windowId: requireWindowId(args, 'update') };
                    if (args.state !== undefined)
                        params.state = args.state;
                    for (const k of ['left', 'top', 'width', 'height']) {
                        if (typeof args[k] === 'number')
                            params[k] = args[k];
                    }
                    if (args.focused !== undefined)
                        params.focused = args.focused;
                    if (args.alwaysOnTop !== undefined)
                        params.alwaysOnTop = args.alwaysOnTop;
                    if (args.drawAttention === true)
                        params.drawAttention = true;
                    controller.requireExtensionCommand('windows.update', '1.6.0');
                    return await controller.execute('windows.update', params, exec.signal, undefined, args.instance);
                }
                case 'close':
                    controller.requireExtensionCommand('windows.close', '1.6.0');
                    return await controller.execute('windows.close', { windowId: requireWindowId(args, 'close') }, exec.signal, undefined, args.instance);
                case 'moveTab': {
                    if (args.tabId === undefined && args.tabIds === undefined)
                        throw new Error('moveTab requires tabId or tabIds');
                    const params = { windowId: requireWindowId(args, 'moveTab') };
                    if (args.tabId !== undefined)
                        params.tabId = args.tabId;
                    if (args.tabIds !== undefined)
                        params.tabIds = args.tabIds;
                    if (args.index !== undefined)
                        params.index = args.index;
                    controller.requireExtensionCommand('windows.moveTab', '1.6.0');
                    return await controller.execute('windows.moveTab', params, exec.signal, undefined, args.instance);
                }
                default:
                    throw new Error(`unknown windows action: ${String(args.action)} (use list|open|update|close|moveTab)`);
            }
        },
    }));
    /** Page-side ceiling of the eval race in the extension; the bridge budget adds slack on top. */
    const EVAL_MAX_MS = 120_000;
    ctx.tools.register(defineTool({
        name: 'browser_evaluate',
        description: 'Run JavaScript in the page and get the JSON result back as a string. Prefer read-only inspection.',
        parameters: {
            instance: INSTANCE_PARAM,
            expression: { type: 'string', required: true, description: 'JavaScript expression or statement sequence; awaited like a promise body.' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            timeoutMs: { type: 'number', description: `Give up after this many milliseconds; defaults to 60000, capped at ${EVAL_MAX_MS}.` },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    json: { type: 'string', required: true },
                },
            },
            render: (_args, value) => [{ type: 'text', text: clampRendered(value.json) }],
        },
        presentCall: () => ({ card: 'generic', title: 'Evaluate in page', kind: 'other' }),
        async execute(args, exec) {
            const params = { expression: args.expression };
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            // The extension races the evaluation at this budget; give the bridge 2s of
            // slack so the page-side timeout reports first. Omitted → send nothing and
            // let the bridge default (60s) govern, exactly as before the knob existed.
            let bridgeCeiling;
            if (typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)) {
                const evalBudget = Math.min(EVAL_MAX_MS, Math.max(100, Math.trunc(args.timeoutMs)));
                params.timeoutMs = evalBudget;
                bridgeCeiling = evalBudget + 2_000;
            }
            const raw = await controller.execute('eval', params, exec.signal, bridgeCeiling, args.instance);
            let json;
            try {
                json = JSON.stringify(raw.value) ?? String(raw.value);
            }
            catch {
                json = String(raw.value);
            }
            return { tabId: raw.tabId, json };
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_screenshot',
        description: 'Capture the tab as PNG/JPEG, save it under the configured shots directory, and return the absolute file path plus the image\'s real pixel size. fullPage captures the whole scrollable page in one shot (sticky/fixed headers may repeat); selector captures one element.',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            fullPage: { type: 'boolean', description: 'Capture the entire scrollable page instead of just the viewport. The receipt\'s width/height show the real size.' },
            selector: { type: 'string', description: 'CSS selector: capture just that element (scrolled into view); the receipt carries its rect.' },
            format: { type: 'string', description: '"png" (default) or "jpeg".' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    file: { type: 'string', required: true },
                    bytes: { type: 'number', required: true },
                    tabId: { type: 'number', required: true },
                    title: { type: 'string' },
                    url: { type: 'string' },
                    width: { type: 'number' },
                    height: { type: 'number' },
                    elementRect: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            x: { type: 'number', required: true },
                            y: { type: 'number', required: true },
                            w: { type: 'number', required: true },
                            h: { type: 'number', required: true },
                        },
                    },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: `Saved ${value.file} (${value.bytes} bytes${value.width !== undefined && value.height !== undefined ? `, ${value.width}×${value.height}` : ''}${value.elementRect !== undefined ? `, element at ${value.elementRect.x},${value.elementRect.y} size ${value.elementRect.w}×${value.elementRect.h}` : ''})`,
                }],
        },
        presentCall: () => ({ card: 'generic', title: 'Browser screenshot', kind: 'other' }),
        async execute(args, exec) {
            const format = args.format === 'jpeg' ? 'jpeg' : 'png';
            const params = { format };
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            if (args.fullPage !== undefined)
                params.fullPage = args.fullPage;
            if (args.selector !== undefined)
                params.selector = args.selector;
            const payload = await controller.execute('screenshot', params, exec.signal, undefined, args.instance);
            return saveScreenshot(controller, payload);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_cleanup',
        description: 'Delete generated screenshots and agent scratch files (__-prefixed temp scripts/artifacts) from their top-level directories.',
        parameters: {},
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    shotsRemoved: { type: 'number', required: true },
                    scratchRemoved: { type: 'array', required: true, items: { type: 'string' } },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: `Cleaned ${value.shotsRemoved} screenshot(s) and ${value.scratchRemoved.length} scratch file(s)`,
                }],
        },
        presentCall: () => ({ card: 'generic', title: 'Clean up browser artifacts', kind: 'other' }),
        async execute() {
            const result = await controller.cleanup();
            return { shotsRemoved: result.shotsRemoved, scratchRemoved: Array.from(result.scratchRemoved) };
        },
    }));
    // v1.0.7: console + network capture, PDF export, device emulation.
    ctx.tools.register(defineTool({
        name: 'browser_console_log',
        description: 'Read the captured `console.log/info/warn/error` entries for a tab, with the entry text itself. Set `clear:true` to also empty the buffer so the next call shows only entries recorded after this one. Useful for "what did the page log after I clicked submit".',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            levels: { type: 'array', items: { type: 'string' }, description: 'Filter to one or more of: log, info, warn, error, debug.' },
            pattern: { type: 'string', description: 'Regex (case-insensitive) matched against the formatted text.' },
            limit: { type: 'number', description: 'Maximum entries to return; default 100, capped at 500.' },
            clear: { type: 'boolean', description: 'Empty the buffer after reading.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    count: { type: 'number', required: true },
                    total: { type: 'number', required: true },
                    entries: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                level: { type: 'string', required: true },
                                text: { type: 'string', required: true },
                                time: { type: 'string' },
                                location: { type: 'string' },
                            },
                        },
                    },
                },
            },
            render: (_args, value) => {
                const head = `Tab ${value.tabId}: ${value.count} of ${value.total} console entries`
                    + ` (times UTC)${value.count < value.total ? ` — showing the newest ${value.count}; raise limit to see more` : ''}:`;
                const lines = value.entries.map((entry, index) => `${index + 1}. [${entry.time ?? '?'}] ${entry.level}${entry.location === undefined ? '' : ` @${entry.location}`} — ${entry.text}`);
                return [{ type: 'text', text: clampRendered([head, ...lines].join('\n'), LOG_RENDER_MAX_CHARS) }];
            },
        },
        presentCall: () => ({ card: 'generic', title: 'Read browser console', kind: 'other' }),
        async execute(args, exec) {
            const params = {};
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            if (Array.isArray(args.levels))
                params.levels = args.levels;
            if (typeof args.pattern === 'string')
                params.pattern = args.pattern;
            if (typeof args.limit === 'number')
                params.limit = args.limit;
            if (args.clear === true)
                params.clear = true;
            controller.requireExtensionCommand('console.log', '1.0.7');
            const raw = await controller.execute('console.log', params, exec.signal, undefined, args.instance);
            return {
                tabId: raw.tabId,
                count: raw.count,
                total: raw.total,
                entries: (raw.entries ?? []).map(entry => ({
                    level: entry.level ?? 'log',
                    text: flattenOneLine(entry.text ?? '', 400),
                    ...(entry.t === undefined ? {} : { time: formatClock(entry.t) }),
                    ...(entry.location === undefined ? {} : { location: entry.location }),
                })),
            };
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_network_log',
        description: 'Read captured HTTP request/response pairs for a tab. `includeStatic:true` adds images / fonts / stylesheets / scripts (filtered by default — they dominate the buffer). `methodPattern` / `urlPattern` / `status` filter server-side results; `clear:true` empties the buffer.',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            includeStatic: { type: 'boolean', description: 'Include images / fonts / stylesheets / scripts. Default false.' },
            methodPattern: { type: 'string', description: 'Regex (case-insensitive) matched against the HTTP method.' },
            urlPattern: { type: 'string', description: 'Regex (case-insensitive) matched against the URL.' },
            status: { type: 'string', description: 'One of: 2xx, 3xx, 4xx, 5xx, failed, pending.' },
            limit: { type: 'number', description: 'Maximum entries to return; default 200, capped at 1000.' },
            clear: { type: 'boolean', description: 'Empty the buffer after reading.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    count: { type: 'number', required: true },
                    total: { type: 'number', required: true },
                    requests: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                method: { type: 'string', required: true },
                                url: { type: 'string', required: true },
                                resourceType: { type: 'string' },
                                status: { type: 'number' },
                                statusText: { type: 'string' },
                                mimeType: { type: 'string' },
                                bytes: { type: 'number' },
                                time: { type: 'string' },
                                finished: { type: 'boolean' },
                                failed: { type: 'boolean' },
                                canceled: { type: 'boolean' },
                                errorText: { type: 'string' },
                            },
                        },
                    },
                },
            },
            render: (_args, value) => {
                const head = `Tab ${value.tabId}: ${value.count} of ${value.total} network requests`
                    + ` (times UTC)${value.count < value.total ? ` — showing the newest ${value.count}; raise limit or filter by urlPattern/status` : ''}:`;
                const lines = value.requests.map((row, index) => {
                    const outcome = row.failed === true
                        ? `FAILED ${row.errorText ?? ''}`.trim()
                        : row.status === undefined ? 'PENDING' : `${row.status} ${row.statusText ?? ''}`.trim();
                    const size = row.bytes === undefined ? '' : ` ${formatBytes(row.bytes)}`;
                    const type = row.resourceType === undefined ? '' : ` ${row.resourceType}`;
                    return `${index + 1}. [${row.time ?? '?'}] ${row.method} ${outcome}${type}${size} ${row.url}`;
                });
                return [{ type: 'text', text: clampRendered([head, ...lines].join('\n'), LOG_RENDER_MAX_CHARS) }];
            },
        },
        presentCall: () => ({ card: 'generic', title: 'Read browser network log', kind: 'other' }),
        async execute(args, exec) {
            const params = {};
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            if (args.includeStatic === true)
                params.includeStatic = true;
            if (typeof args.methodPattern === 'string')
                params.methodPattern = args.methodPattern;
            if (typeof args.urlPattern === 'string')
                params.urlPattern = args.urlPattern;
            if (typeof args.status === 'string')
                params.status = args.status;
            if (typeof args.limit === 'number')
                params.limit = args.limit;
            if (args.clear === true)
                params.clear = true;
            controller.requireExtensionCommand('network.log', '1.0.7');
            const raw = await controller.execute('network.log', params, exec.signal, undefined, args.instance);
            return {
                tabId: raw.tabId,
                count: raw.count,
                total: raw.total,
                requests: (raw.requests ?? []).map(row => networkRow(row)),
            };
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_network_clear',
        description: 'Empty the per-tab network capture buffer without returning the rows.',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    cleared: { type: 'boolean', required: true },
                },
            },
            render: (_args, value) => [{ type: 'text', text: `Tab ${value.tabId}: network log cleared` }],
        },
        presentCall: () => ({ card: 'generic', title: 'Clear browser network log', kind: 'other' }),
        async execute(args, exec) {
            const params = {};
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            controller.requireExtensionCommand('network.clear', '1.0.7');
            return await controller.execute('network.clear', params, exec.signal, undefined, args.instance);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_pdf',
        description: 'Export the current page to a PDF. `path` may be absolute (saved there) or omitted (saved under the configured shotsDir). Returns the absolute path + size; the PDF preserves text (selectable, searchable) and print-media CSS.',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            path: { type: 'string', description: 'Absolute path. Omit to save under the configured shotsDir with a timestamped name.' },
            landscape: { type: 'boolean', description: 'Use landscape orientation.' },
            printBackground: { type: 'boolean', description: 'Render CSS backgrounds. Default true.' },
            paperWidth: { type: 'number', description: 'Paper width in inches.' },
            paperHeight: { type: 'number', description: 'Paper height in inches.' },
            scale: { type: 'number', description: 'Page scale (0.1–2.0).' },
            pageRanges: { type: 'string', description: 'Sub-range, e.g. "1-3" or "1,4-6".' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    file: { type: 'string', required: true },
                    bytes: { type: 'number', required: true },
                    tabId: { type: 'number', required: true },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: `PDF written to ${value.file} (${(value.bytes / 1024).toFixed(1)} KB)`,
                }],
        },
        presentCall: args => ({ card: 'generic', title: `Save PDF${args.path ? ' → ' + args.path : ''}`, kind: 'other' }),
        async execute(args, exec) {
            const params = {};
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            if (args.landscape === true)
                params.landscape = true;
            if (args.printBackground === false)
                params.printBackground = false;
            if (typeof args.paperWidth === 'number')
                params.paperWidth = args.paperWidth;
            if (typeof args.paperHeight === 'number')
                params.paperHeight = args.paperHeight;
            if (typeof args.scale === 'number')
                params.scale = args.scale;
            if (typeof args.pageRanges === 'string')
                params.pageRanges = args.pageRanges;
            controller.requireExtensionCommand('pdf', '1.0.7');
            const payload = await controller.execute('pdf', params, exec.signal, undefined, args.instance);
            return await savePdf(controller, payload, typeof args.path === 'string' ? args.path : undefined);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_archive',
        description: 'Save the whole page as a single-file MHTML archive (text, images and styles inline; no network needed to reopen it). Returns the absolute path. The archive is a snapshot of when it was taken — scripts inside do not run and later page changes are not reflected; read it back with file tools or grep it like text.',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            path: { type: 'string', description: 'Absolute path. Omit to save under the configured shotsDir with a timestamped .mhtml name.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    file: { type: 'string', required: true },
                    bytes: { type: 'number', required: true },
                    tabId: { type: 'number', required: true },
                },
            },
            render: (_args, value) => [{
                    type: 'text',
                    text: `MHTML archive written to ${value.file} (${(value.bytes / 1024).toFixed(1)} KB)`,
                }],
        },
        presentCall: args => ({ card: 'generic', title: `Save page archive${args.path ? ' → ' + args.path : ''}`, kind: 'other' }),
        async execute(args, exec) {
            const params = {};
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            controller.requireExtensionCommand('archive', '1.5.0');
            const payload = await controller.execute('archive', params, exec.signal, undefined, args.instance);
            return await saveMhtml(controller, payload, typeof args.path === 'string' ? args.path : undefined);
        },
    }));
    ctx.tools.register(defineTool({
        name: 'browser_emulate',
        description: 'Switch the tab into a device viewport (mobile / tablet / desktop) for responsive-UI testing, and throttle the network or CPU to test slow conditions. `device:"reset"` restores the user\'s actual viewport and clears all throttling. `network` presets (this tool\'s own numbers): slow3g = 400ms RTT + ~50KB/s both ways, fast3g = 150ms + ~200KB/s down / ~94KB/s up, offline, reset to clear. `cpuThrottlingRate` multiplies CPU cost (1 = off, up to 20). Throttling lives in the debugger session — it is gone when the extension detaches, and device:"reset" clears it too. Custom `width`/`height`/`deviceScaleFactor`/`isMobile`/`hasTouch` override any preset field.',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            device: { type: 'string', description: 'Preset: desktop | mobile-iphone-13 | mobile-pixel-7 | tablet-ipad | reset. Or pass custom width/height below.' },
            network: { type: 'string', description: 'slow3g | fast3g | offline | reset. The receipt reports the applied latency/throughput in bytes per second.' },
            cpuThrottlingRate: { type: 'number', description: 'CPU slowdown multiplier: 1 = none (default), 4 = mid-range phone, up to 20.' },
            width: { type: 'number', description: 'Custom viewport width in CSS px.' },
            height: { type: 'number', description: 'Custom viewport height in CSS px.' },
            deviceScaleFactor: { type: 'number', description: 'Custom DPR (1 = standard, 2 = retina, 3 = super-retina).' },
            isMobile: { type: 'boolean', description: 'Pass as mobile to the page (affects responsive meta).' },
            hasTouch: { type: 'boolean', description: 'Enable touch event dispatch.' },
            userAgent: { type: 'string', description: 'Custom User-Agent string. Empty string clears.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    reset: { type: 'boolean' },
                    width: { type: 'number' },
                    height: { type: 'number' },
                    deviceScaleFactor: { type: 'number' },
                    isMobile: { type: 'boolean' },
                    hasTouch: { type: 'boolean' },
                    userAgent: { type: 'string' },
                    network: { type: 'string' },
                    latency: { type: 'number' },
                    downloadThroughput: { type: 'number' },
                    uploadThroughput: { type: 'number' },
                    cpuThrottlingRate: { type: 'number' },
                },
            },
            render: (_args, value) => {
                if (value.reset)
                    return [{ type: 'text', text: `Tab ${value.tabId}: emulation reset to default (network unthrottled, CPU rate 1)` }];
                // 覆盖生效的是哪个 UA / 哪档节流必须写出来：模型只看这句，看不见 value 里的字段。
                const ua = value.userAgent === undefined ? '' : ` UA="${flattenOneLine(value.userAgent, 80)}"`;
                const net = value.network === undefined ? '' : ` network=${value.network}(${value.latency}ms↓${value.downloadThroughput}B/s↑${value.uploadThroughput}B/s)`;
                const cpu = value.cpuThrottlingRate === undefined ? '' : ` cpu×${value.cpuThrottlingRate}`;
                return [{
                        type: 'text',
                        text: `Tab ${value.tabId}: ${value.width || '?'}×${value.height || '?'} DPR=${value.deviceScaleFactor ?? '?'} mobile=${value.isMobile ?? false} touch=${value.hasTouch ?? false}${ua}${net}${cpu}`,
                    }];
            },
        },
        presentCall: args => ({ card: 'generic', title: `Emulate${args.device ? ' ' + args.device : ''}${args.network ? ' ' + args.network : ''}${args.cpuThrottlingRate ? ' cpu×' + args.cpuThrottlingRate : ''}`, kind: 'other' }),
        async execute(args, exec) {
            const params = {};
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            if (typeof args.device === 'string')
                params.device = args.device;
            if (typeof args.network === 'string')
                params.network = args.network;
            if (typeof args.cpuThrottlingRate === 'number')
                params.cpuThrottlingRate = args.cpuThrottlingRate;
            if (typeof args.width === 'number')
                params.width = args.width;
            if (typeof args.height === 'number')
                params.height = args.height;
            if (typeof args.deviceScaleFactor === 'number')
                params.deviceScaleFactor = args.deviceScaleFactor;
            if (typeof args.isMobile === 'boolean')
                params.isMobile = args.isMobile;
            if (typeof args.hasTouch === 'boolean')
                params.hasTouch = args.hasTouch;
            if (typeof args.userAgent === 'string')
                params.userAgent = args.userAgent;
            controller.requireExtensionCommand('emulate', '1.0.7');
            const raw = await controller.execute('emulate', params, exec.signal, undefined, args.instance);
            // 扩展在无覆盖时回的是显式 `userAgent: null`（background.js:719），而宿主的
            // 校验器对 null **会下钻判类型**（只跳过 undefined）。原样透传时
            // `device:"desktop"` 或自定义宽高的每次调用都会抛 ToolOutputError。
            return {
                tabId: raw.tabId,
                ...(raw.reset === true ? { reset: true } : {}),
                ...(typeof raw.width === 'number' ? { width: raw.width } : {}),
                ...(typeof raw.height === 'number' ? { height: raw.height } : {}),
                ...(typeof raw.deviceScaleFactor === 'number' ? { deviceScaleFactor: raw.deviceScaleFactor } : {}),
                ...(typeof raw.isMobile === 'boolean' ? { isMobile: raw.isMobile } : {}),
                ...(typeof raw.hasTouch === 'boolean' ? { hasTouch: raw.hasTouch } : {}),
                ...(typeof raw.userAgent === 'string' && raw.userAgent.length > 0 ? { userAgent: raw.userAgent } : {}),
                ...(typeof raw.network === 'string' ? { network: raw.network } : {}),
                ...(typeof raw.latency === 'number' ? { latency: raw.latency } : {}),
                ...(typeof raw.downloadThroughput === 'number' ? { downloadThroughput: raw.downloadThroughput } : {}),
                ...(typeof raw.uploadThroughput === 'number' ? { uploadThroughput: raw.uploadThroughput } : {}),
                ...(typeof raw.cpuThrottlingRate === 'number' ? { cpuThrottlingRate: raw.cpuThrottlingRate } : {}),
            };
        },
    }));
    // Performance metrics: a pure read of CDP counters — whitelisted under
    // readOnly, no effect on the page, and the numbers ARE the content.
    ctx.tools.register(defineTool({
        name: 'browser_metrics',
        description: 'Read the tab\'s performance counters (Performance.getMetrics): DOM node count, JS heap usage, layout/style recalc counts, script/task durations. Use it to back "this page is heavy" with numbers, before and after an action. Read-only.',
        parameters: {
            instance: INSTANCE_PARAM,
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    metrics: {
                        type: 'object',
                        required: true,
                        additionalProperties: false,
                        properties: {
                            Timestamp: { type: 'number' },
                            Documents: { type: 'number' },
                            Frames: { type: 'number' },
                            JSEventListeners: { type: 'number' },
                            Nodes: { type: 'number' },
                            LayoutCount: { type: 'number' },
                            RecalcStyleCount: { type: 'number' },
                            LayoutDuration: { type: 'number' },
                            RecalcStyleDuration: { type: 'number' },
                            ScriptDuration: { type: 'number' },
                            TaskDuration: { type: 'number' },
                            JSHeapUsedSize: { type: 'number' },
                            JSHeapTotalSize: { type: 'number' },
                        },
                    },
                },
            },
            render: (_args, value) => {
                const m = (value.metrics ?? {});
                // 数字本身就是产出：关键几项原样进模型可见文本，heap 顺手换算成 MB。
                const parts = [];
                if (m.Nodes !== undefined)
                    parts.push(`nodes=${m.Nodes}`);
                if (m.JSHeapUsedSize !== undefined) {
                    const total = m.JSHeapTotalSize !== undefined ? `/${(m.JSHeapTotalSize / 1_048_576).toFixed(1)}MB` : '';
                    parts.push(`heap=${(m.JSHeapUsedSize / 1_048_576).toFixed(1)}${total}`);
                }
                if (m.LayoutCount !== undefined)
                    parts.push(`layouts=${m.LayoutCount}`);
                if (m.ScriptDuration !== undefined)
                    parts.push(`script=${Number(m.ScriptDuration).toFixed(2)}s`);
                if (m.TaskDuration !== undefined)
                    parts.push(`tasks=${Number(m.TaskDuration).toFixed(2)}s`);
                return [{ type: 'text', text: `Tab ${value.tabId}: ${parts.join(' ') || JSON.stringify(value.metrics)}` }];
            },
        },
        presentCall: () => ({ card: 'generic', title: 'Browser metrics', kind: 'other' }),
        async execute(args, exec) {
            const params = {};
            if (args.tabId !== undefined)
                params.tabId = args.tabId;
            controller.requireExtensionCommand('metrics', '1.7.1');
            return await controller.execute('metrics', params, exec.signal, undefined, args.instance);
        },
    }));
    registerDragTool(ctx, controller);
    registerUploadTool(ctx, controller);
    registerAuditTool(ctx, controller);
    registerJournalTool(ctx, controller);
    registerSessionsTool(ctx, controller);
}
/* ------------------- browser_drag: composed plugin-side over the cdp channel ------------------- */
/** One CDP round-trip over the embedded `cdp` passthrough (extension v1.7.2+). */
async function cdpCall(ctrl, tabId, method, params, signal, instance) {
    // v1.8.0: the CDP channel is per-browser too. Without threading `instance` here a
    // drag on profile B would have its mouse events dispatched on profile A's tab that
    // happens to share the id — the exact cross-account accident this version prevents.
    return await ctrl.execute('cdp', { method, params, tabId }, signal, undefined, instance);
}
function dragTargetArgs(selector, x, y, side) {
    const hasSel = typeof selector === 'string' && selector.length > 0;
    const hasX = typeof x === 'number' && Number.isFinite(x);
    const hasY = typeof y === 'number' && Number.isFinite(y);
    if (hasSel && (hasX || hasY))
        throw new Error(`${side}: give either "${side}" (CSS selector) or "${side}X"/"${side}Y" coordinates, not both`);
    if (!hasSel && !(hasX && hasY))
        throw new Error(`${side}: needs a CSS selector ("${side}") or both "${side}X" and "${side}Y" coordinates`);
    if (hasSel)
        return { selector };
    return { x, y };
}
/**
 * Resolve a drag endpoint. Selector endpoints become viewport coordinates via
 * the CDP DOM domain — no page JavaScript, so mouse mode also works with
 * `allowScript: false`. Top document only; cross-origin iframes are a later
 * iteration.
 */
async function resolveDragPoint(ctrl, tabId, target, signal, instance) {
    if (target.selector === undefined)
        return { x: target.x, y: target.y };
    const selector = target.selector;
    const doc = await cdpCall(ctrl, tabId, 'DOM.getDocument', { depth: 0 }, signal, instance);
    const rootId = doc?.root?.nodeId;
    if (typeof rootId !== 'number')
        throw new Error('DOM.getDocument returned no root node');
    const found = await cdpCall(ctrl, tabId, 'DOM.querySelector', { nodeId: rootId, selector }, signal, instance);
    const nodeId = found?.nodeId ?? 0;
    if (nodeId === 0)
        throw new Error(`no element matches selector ${JSON.stringify(selector)} (top document only)`);
    await cdpCall(ctrl, tabId, 'DOM.scrollIntoViewIfNeeded', { nodeId }, signal, instance);
    return await measureDragNode(ctrl, tabId, nodeId, selector, signal);
}
/**
 * Read a node's **current** viewport geometry without scrolling. Needed after the
 * *other* endpoint's scrollIntoViewIfNeeded: that scroll can move the first
 * endpoint (and this one), so coordinates measured before it are stale. DOM
 * geometry is viewport-relative; dispatching the old numbers would drag from
 * wherever the element used to be.
 */
async function measureDragNode(ctrl, tabId, nodeId, label, signal, instance) {
    let box;
    try {
        box = await cdpCall(ctrl, tabId, 'DOM.getBoxModel', { nodeId }, signal, instance);
    }
    catch (error) {
        throw new Error(`cannot measure ${JSON.stringify(label)} — hidden, zero-size or detached? (${error instanceof Error ? error.message : String(error)})`);
    }
    const q = box?.model?.content;
    if (!Array.isArray(q) || q.length < 8)
        throw new Error(`DOM.getBoxModel returned no quad for ${JSON.stringify(label)}`);
    const x = (q[0] + q[2] + q[4] + q[6]) / 4;
    const y = (q[1] + q[3] + q[5] + q[7]) / 4;
    const width = typeof box?.model?.width === 'number' ? box.model.width : Math.hypot(q[2] - q[0], q[3] - q[1]);
    const height = typeof box?.model?.height === 'number' ? box.model.height : Math.hypot(q[4] - q[2], q[5] - q[3]);
    return { selector: label, x, y, width, height, nodeId };
}
/** CSS viewport size via Page.getLayoutMetrics (no page JS, works with allowScript off). */
async function viewportSize(ctrl, tabId, signal, instance) {
    try {
        const metrics = await cdpCall(ctrl, tabId, 'Page.getLayoutMetrics', {}, signal, instance);
        const viewport = metrics?.cssVisualViewport ?? metrics?.cssLayoutViewport;
        const width = Number(viewport?.clientWidth);
        const height = Number(viewport?.clientHeight);
        if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)
            return { width, height };
    }
    catch { /* 量不出视口就跳过边界检查，不让一条查询失败挡掉拖拽本身 */ }
    return undefined;
}
/** Whether the source declares the native HTML5 `draggable` attribute. */
async function sourceIsDraggable(ctrl, tabId, nodeId, signal, instance) {
    const attrs = await cdpCall(ctrl, tabId, 'DOM.getAttributes', { nodeId }, signal, instance);
    const list = Array.isArray(attrs?.attributes) ? attrs.attributes.map(String) : [];
    const at = list.indexOf('draggable');
    return at >= 0 && list[at + 1] === 'true';
}
/**
 * Synthesize a native-order HTML5 drag in the page: dragstart on the source,
 * dragenter/dragover on the target, drop only when dragover was prevented
 * (the browser's own rule), dragend on the source, all sharing one DataTransfer.
 * Untrusted events — pages that gate on `event.isTrusted` will ignore them,
 * which the tool description states instead of pretending otherwise.
 */
function html5DragExpression(fromSelector, to) {
    const toExpr = to.selector !== undefined
        ? `document.querySelector(${JSON.stringify(to.selector)})`
        : `document.elementFromPoint(${to.x}, ${to.y})`;
    return `(() => {
  const src = document.querySelector(${JSON.stringify(fromSelector)});
  if (!src) return { error: 'no element matches from selector ' + ${JSON.stringify(fromSelector)} };
  const dst = ${toExpr};
  if (!dst) return { error: 'target element not found' };
  const dt = new DataTransfer();
  const log = [];
  const sr = src.getBoundingClientRect();
  const dr = dst.getBoundingClientRect();
  const sx = sr.left + sr.width / 2, sy = sr.top + sr.height / 2;
  const tx = dr.left + dr.width / 2, ty = dr.top + dr.height / 2;
  const fire = (type, target, cx, cy) => {
    const ev = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: cx, clientY: cy });
    target.dispatchEvent(ev);
    log.push({ type, defaultPrevented: ev.defaultPrevented });
    return ev.defaultPrevented;
  };
  const startCancelled = fire('dragstart', src, sx, sy);
  let dragenterDefaultPrevented = false, overPrevented = false, dropFired = false, dropPrevented = false;
  if (!startCancelled) {
    dragenterDefaultPrevented = fire('dragenter', dst, tx, ty);
    overPrevented = fire('dragover', dst, tx, ty);
    if (overPrevented) {
      dropFired = true;
      dropPrevented = fire('drop', dst, tx, ty);
    }
  }
  fire('dragend', src, sx, sy);
  return { startCancelled, dragenterDefaultPrevented, overPrevented, dropFired, dropPrevented, events: log.length, log };
})()`;
}
function roundDragPoint(p) {
    const out = {
        x: Math.round(p.x * 100) / 100,
        y: Math.round(p.y * 100) / 100,
    };
    if (p.selector !== undefined)
        out.selector = p.selector;
    if (p.width !== undefined)
        out.width = Math.round(p.width * 100) / 100;
    if (p.height !== undefined)
        out.height = Math.round(p.height * 100) / 100;
    return out;
}
/* ------------------- browser_upload: opt-in, directory-confined file inputs ------------------- */
const UPLOAD_MAX_FILES = 20;
/**
 * Resolve one requested path and prove it stays inside `root`.
 *
 * `realpath` is what makes the check meaningful: a symlink inside the allowed
 * directory that points at `~/.ssh` must be refused. The path sent to Chrome is
 * the normalized absolute path (not the realpath) — validation already proved
 * where it lands, and Chrome handles ordinary absolute paths best on Windows.
 */
async function resolveUploadFile(root, requested) {
    if (!path.isAbsolute(requested)) {
        throw new Error(`browser_upload: "${requested}" is not an absolute path (paths are read on the machine running Chrome)`);
    }
    const real = await realpath(requested).catch(() => undefined);
    if (real === undefined)
        throw new Error(`browser_upload: "${requested}" does not exist on this machine`);
    const info = await stat(real).catch(() => undefined);
    if (info === undefined || !info.isFile())
        throw new Error(`browser_upload: "${requested}" is not a regular file`);
    const rootReal = await realpath(root).catch(() => undefined);
    if (rootReal === undefined) {
        throw new Error(`browser_upload: uploadDir "${root}" does not exist — create it or fix the config; no command was sent`);
    }
    const rel = path.relative(rootReal, real);
    const inside = rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
    // Windows 路径大小写不敏感：同一目录换个大小写不能算「越界」。
    const relCi = process.platform === 'win32' ? path.relative(rootReal.toLowerCase(), real.toLowerCase()) : rel;
    const insideCi = relCi.length > 0 && !relCi.startsWith('..') && !path.isAbsolute(relCi);
    if (!inside && !insideCi) {
        throw new Error(`browser_upload: "${requested}" is outside uploadDir — only files under the configured uploadDir may be attached (symlinks are resolved); no command was sent`);
    }
    return { path: path.resolve(requested), bytes: info.size };
}
function registerUploadTool(ctx, controller) {
    ctx.tools.register(defineTool({
        name: 'browser_upload',
        description: 'Attach local files to a page\'s file input (input[type=file]) through CDP, so no native picker opens. **Off by default**: the user must set allowUpload: true and uploadDir (an absolute directory) in the browser-bridge config; only files inside uploadDir are accepted (symlinks are resolved). Use browser_find first to identify the input, then verify with browser_read / browser_evaluate that the page accepted the files. Needs extension v1.7.2+ (cdp channel).',
        parameters: {
            instance: INSTANCE_PARAM,
            selector: { type: 'string', required: true, description: 'CSS selector of the file input (top document).' },
            files: { type: 'array', items: { type: 'string' }, required: true, description: 'Absolute paths on the machine running Chrome; every file must be inside uploadDir.' },
            tabId: { type: 'number', description: 'Target tab; defaults to the calling session\'s working tab, else the active tab.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    selector: { type: 'string', required: true },
                    files: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                path: { type: 'string', required: true },
                                bytes: { type: 'number', required: true },
                            },
                        },
                    },
                    totalBytes: { type: 'number', required: true },
                },
            },
            render: (_args, value) => {
                const v = value;
                return [{ type: 'text', text: `Tab ${v.tabId}: set ${v.files.length} file(s) (${v.totalBytes} bytes) on ${v.selector} — ${v.files.map((f) => f.path).join(', ')}. Verify the page accepted them with browser_read / browser_evaluate.` }];
            },
        },
        presentCall: args => ({ card: 'generic', title: `Upload ${Array.isArray(args.files) ? args.files.length : 0} file(s) to ${args.selector}`, kind: 'other' }),
        async execute(args, exec) {
            if (controller.policy.readOnly) {
                throw new Error('browser_upload changes page state and read-only mode is on — turn readOnly off in the browser-bridge config to upload; no command was sent');
            }
            if (!controller.policy.allowUpload) {
                throw new Error('browser_upload is disabled: set allowUpload: true and uploadDir: "<absolute directory>" in the browser-bridge config first. It is the only tool that can hand local file contents to a page, so it is opt-in. No command was sent.');
            }
            const root = controller.uploadRoot;
            if (root === undefined) {
                throw new Error('browser_upload needs uploadDir (an absolute directory) in the browser-bridge config; no command was sent');
            }
            const requested = Array.isArray(args.files) ? args.files.map((file) => String(file)) : [];
            if (requested.length === 0)
                throw new Error('browser_upload: files must contain at least one absolute path');
            if (requested.length > UPLOAD_MAX_FILES)
                throw new Error(`browser_upload: at most ${UPLOAD_MAX_FILES} files per call`);
            const resolved = [];
            for (const file of requested)
                resolved.push(await resolveUploadFile(root, file));
            controller.requireExtensionCommand('cdp', '1.7.2');
            let tabId = args.tabId;
            if (tabId === undefined)
                tabId = await controller.sessionTab(exec.signal, args.instance);
            if (tabId === undefined) {
                const listing = await controller.execute('tabs.list', {}, exec.signal, undefined, args.instance);
                if (typeof listing?.activeTabId !== 'number')
                    throw new Error('browser_upload: no active tab to target — pass tabId explicitly');
                tabId = listing.activeTabId;
            }
            const doc = await cdpCall(controller, tabId, 'DOM.getDocument', { depth: 0 }, exec.signal, args.instance);
            const rootId = doc?.root?.nodeId;
            if (typeof rootId !== 'number')
                throw new Error('browser_upload: DOM.getDocument returned no root node for this tab');
            const found = await cdpCall(controller, tabId, 'DOM.querySelector', { nodeId: rootId, selector: args.selector }, exec.signal, args.instance);
            const nodeId = found?.nodeId ?? 0;
            if (nodeId === 0) {
                throw new Error(`browser_upload: nothing matches ${JSON.stringify(args.selector)} in the target document — check the selector with browser_find first`);
            }
            await cdpCall(controller, tabId, 'DOM.setFileInputFiles', { files: resolved.map((file) => file.path), nodeId }, exec.signal, args.instance);
            return {
                tabId,
                selector: args.selector,
                files: resolved,
                totalBytes: resolved.reduce((sum, file) => sum + file.bytes, 0),
            };
        },
    }));
}
function registerDragTool(ctx, controller) {
    ctx.tools.register(defineTool({
        name: 'browser_drag',
        description: 'Drag a page element or point onto another with real input. mode "mouse" sends trusted press→moves→release input via CDP (canvas, sliders, sortable widgets); mode "html5" synthesizes dragstart/dragover/drop in the page for [draggable] elements and needs page scripting; "auto" (default) picks html5 only when the source declares draggable="true". Endpoints are CSS selectors (top document) or fromX/fromY + toX/toY viewport coordinates. Needs browser extension v1.7.2+ (embedded cdp channel).',
        parameters: {
            instance: INSTANCE_PARAM,
            from: { type: 'string', description: 'CSS selector of the drag source; use fromX/fromY instead for raw coordinates.' },
            to: { type: 'string', description: 'CSS selector of the drop target; use toX/toY instead for raw coordinates.' },
            fromX: { type: 'number', description: 'Viewport x of the drag start point (with fromY).' },
            fromY: { type: 'number', description: 'Viewport y of the drag start point (with fromX).' },
            toX: { type: 'number', description: 'Viewport x of the drop point (with toY).' },
            toY: { type: 'number', description: 'Viewport y of the drop point (with toX).' },
            tabId: { type: 'number', description: 'Target tab; defaults to the active tab.' },
            mode: { type: 'string', description: '"auto" (default), "mouse" or "html5" — see the tool description.' },
            steps: { type: 'number', description: 'Intermediate mouse moves in mouse mode, 1–50 (default 12).' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    tabId: { type: 'number', required: true },
                    mode: { type: 'string', required: true },
                    from: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            selector: { type: 'string' },
                            x: { type: 'number' },
                            y: { type: 'number' },
                            width: { type: 'number' },
                            height: { type: 'number' },
                        },
                    },
                    to: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            selector: { type: 'string' },
                            x: { type: 'number' },
                            y: { type: 'number' },
                            width: { type: 'number' },
                            height: { type: 'number' },
                        },
                    },
                    steps: { type: 'number' },
                    dispatched: { type: 'number' },
                    startCancelled: { type: 'boolean' },
                    dragenterDefaultPrevented: { type: 'boolean' },
                    overPrevented: { type: 'boolean' },
                    dropFired: { type: 'boolean' },
                    dropPrevented: { type: 'boolean' },
                    events: { type: 'number' },
                    elapsedMs: { type: 'number', required: true },
                },
            },
            render: (_args, value) => {
                const v = value;
                const d = (p) => p?.selector !== undefined ? p.selector : `(${p?.x ?? '?'},${p?.y ?? '?'})`;
                if (v.mode === 'mouse') {
                    return [{ type: 'text', text: `Tab ${v.tabId}: dragged ${d(v.from)} → ${d(v.to)} with mouse input (${v.steps} steps, ${v.dispatched} dispatches, ${v.elapsedMs}ms)` }];
                }
                const verdict = v.startCancelled === true
                    ? 'dragstart was cancelled by the page — nothing dropped'
                    : v.overPrevented === true
                        ? (v.dropPrevented === true ? 'drop fired and was handled' : 'drop fired but no drop handler ran')
                        : 'target did not accept the drop (no dragover preventDefault)';
                return [{ type: 'text', text: `Tab ${v.tabId}: dragged ${d(v.from)} → ${d(v.to)} with html5 events (${v.events} events, ${v.elapsedMs}ms) — ${verdict}` }];
            },
        },
        presentCall: args => ({
            card: 'generic',
            title: `Drag ${args.from ?? `(${args.fromX},${args.fromY})`} → ${args.to ?? `(${args.toX},${args.toY})`}`,
            kind: 'other',
        }),
        async execute(args, exec) {
            const mode = args.mode === undefined ? 'auto' : args.mode;
            if (mode !== 'auto' && mode !== 'mouse' && mode !== 'html5')
                throw new Error(`mode must be "auto", "mouse" or "html5" — got ${JSON.stringify(mode)}`);
            const from = dragTargetArgs(args.from, args.fromX, args.fromY, 'from');
            const to = dragTargetArgs(args.to, args.toX, args.toY, 'to');
            controller.requireExtensionCommand('cdp', '1.7.2');
            if (controller.policy.readOnly)
                throw new Error('browser_drag changes page state and read-only mode is on — turn readOnly off in the browser-bridge config to drag');
            let tabId = args.tabId;
            if (tabId === undefined)
                tabId = await controller.sessionTab(exec.signal, args.instance);
            if (tabId === undefined) {
                const listing = await controller.execute('tabs.list', {}, exec.signal, undefined, args.instance);
                if (typeof listing?.activeTabId !== 'number')
                    throw new Error('could not resolve the active tab — pass tabId explicitly');
                tabId = listing.activeTabId;
            }
            const started = Date.now();
            let resolvedMode = mode === 'auto' ? 'mouse' : mode;
            let source;
            if (mode !== 'html5')
                source = await resolveDragPoint(controller, tabId, from, exec.signal, args.instance);
            if (mode === 'auto' && source?.nodeId !== undefined && await sourceIsDraggable(controller, tabId, source.nodeId, exec.signal, args.instance)) {
                resolvedMode = 'html5';
            }
            if (resolvedMode === 'mouse') {
                const target = await resolveDragPoint(controller, tabId, to, exec.signal, args.instance);
                // 目标端点的 scrollIntoViewIfNeeded 会把页面滚走，源端点先前的视口坐标就失效了；
                // 两端都是选择器时按当前几何重测一次（getBoxModel 不滚动，不会再次互相干扰）。
                // 若滚完后两端不在同一视口里，宁可拒绝，也不盲发一组越界坐标去拖错东西。
                let sourcePoint = source;
                let targetPoint = target;
                if (source?.nodeId !== undefined && target.nodeId !== undefined) {
                    sourcePoint = await measureDragNode(controller, tabId, source.nodeId, String(from.selector), exec.signal);
                    targetPoint = await measureDragNode(controller, tabId, target.nodeId, String(to.selector), exec.signal);
                }
                const viewport = await viewportSize(controller, tabId, exec.signal, args.instance);
                if (viewport !== undefined) {
                    const describe = (p) => `${p.selector !== undefined ? JSON.stringify(p.selector) : 'point'} at (${Math.round(p.x)},${Math.round(p.y)})`;
                    const outside = (p) => p.x < 0 || p.y < 0 || p.x > viewport.width || p.y > viewport.height;
                    if (outside(sourcePoint) || outside(targetPoint)) {
                        throw new Error(`drag endpoints are not both visible in the viewport (${describe(sourcePoint)} → ${describe(targetPoint)}, viewport ${Math.round(viewport.width)}×${Math.round(viewport.height)}) — scroll so both fit, then retry; mode:"html5" takes selectors and needs no viewport coordinates`);
                    }
                }
                const steps = Math.min(50, Math.max(1, Math.trunc(typeof args.steps === 'number' ? args.steps : 12)));
                const sx = sourcePoint.x, sy = sourcePoint.y, tx = targetPoint.x, ty = targetPoint.y;
                const dispatch = async (params) => {
                    await cdpCall(controller, tabId, 'Input.dispatchMouseEvent', params, exec.signal, args.instance);
                };
                // 按住之后任何一步失败（取消、超时、CDP 报错）都必须尽力抬起：否则页面会
                // 停在「鼠标左键按着」的状态，用户下一次点击会被当成拖拽的延续。
                let pressedAt;
                try {
                    await dispatch({ type: 'mouseMoved', x: sx, y: sy, button: 'none', buttons: 0 });
                    await dispatch({ type: 'mousePressed', x: sx, y: sy, button: 'left', buttons: 1, clickCount: 1 });
                    pressedAt = { x: sx, y: sy };
                    for (let i = 1; i <= steps; i++) {
                        const f = i / steps;
                        await dispatch({ type: 'mouseMoved', x: sx + (tx - sx) * f, y: sy + (ty - sy) * f, button: 'left', buttons: 1 });
                        pressedAt = { x: sx + (tx - sx) * f, y: sy + (ty - sy) * f };
                    }
                    await dispatch({ type: 'mouseReleased', x: tx, y: ty, button: 'left', buttons: 0, clickCount: 1 });
                    pressedAt = undefined;
                    await dispatch({ type: 'mouseMoved', x: tx, y: ty, button: 'none', buttons: 0 });
                }
                catch (error) {
                    if (pressedAt !== undefined) {
                        // 独立信号：调用方的 signal 可能已经 abort，清扫仍要发出去。
                        try {
                            await cdpCall(controller, tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pressedAt.x, y: pressedAt.y, button: 'left', buttons: 0, clickCount: 1 }, new AbortController().signal, args.instance);
                        }
                        catch { /* 清扫失败不能盖掉原始错误 */ }
                    }
                    throw error;
                }
                const receipt = {
                    tabId,
                    mode: 'mouse',
                    from: roundDragPoint(sourcePoint),
                    to: roundDragPoint(targetPoint),
                    steps,
                    dispatched: steps + 4,
                    elapsedMs: Date.now() - started,
                };
                return receipt;
            }
            if (from.selector === undefined)
                throw new Error('html5 mode needs a CSS selector for "from" (a point has no draggable element)');
            if (!controller.policy.allowScript)
                throw new Error('html5 drag synthesizes DOM events and needs page scripting — allowScript is off; use mode:"mouse" or re-enable the script switch');
            const raw = await controller.execute('eval', { expression: html5DragExpression(from.selector, to), tabId }, exec.signal, undefined, args.instance);
            const outcome = raw?.value;
            if (outcome === undefined || typeof outcome !== 'object')
                throw new Error('html5 drag expression returned no outcome — page may have navigated mid-drag');
            if (typeof outcome.error === 'string')
                throw new Error(outcome.error);
            const receipt = {
                tabId: typeof raw?.tabId === 'number' ? raw.tabId : tabId,
                mode: 'html5',
                from: from.selector !== undefined ? { selector: from.selector } : roundDragPoint(from),
                to: to.selector !== undefined ? { selector: to.selector } : { x: to.x, y: to.y },
                startCancelled: outcome.startCancelled === true,
                dragenterDefaultPrevented: outcome.dragenterDefaultPrevented === true,
                overPrevented: outcome.overPrevented === true,
                dropFired: outcome.dropFired === true,
                dropPrevented: outcome.dropPrevented === true,
                events: typeof outcome.events === 'number' ? outcome.events : 0,
                elapsedMs: Date.now() - started,
            };
            return receipt;
        },
    }));
}
function journalWarning(status) {
    return status.enabled
        ? ''
        : `\nJournal write: disabled${status.error === undefined ? '' : ` — ${status.error}`} — this run is memory-only; entries are not being written to disk.`;
}
function registerAuditTool(ctx, controller) {
    ctx.tools.register(defineTool({
        name: 'browser_audit',
        description: 'Read this plugin session\'s in-memory audit trail: every command sent to the browser extension (and every policy/gate refusal), with redacted params, outcome code and duration. Newest last; capped at 200 entries and wiped when dsh restarts. Values typed into pages and cookie values are redacted; URL query values and URLs inside error text are redacted; eval expressions are truncated. The `journal` field says whether this run is also being written to disk (enabled:false + error = memory-only). Plugin-local read — works in read-only mode.',
        parameters: {
            command: { type: 'string', description: 'Only entries whose command contains this substring (e.g. "nav", "cookies", "tabs").' },
            tabId: { type: 'number', description: 'Only entries that carried this tabId.' },
            instance: { type: 'string', description: 'Only entries sent to this browser (instance id or label, case-insensitive). This filters the LOG — it is not routing, so no browser is contacted.' },
            sinceSeq: { type: 'number', description: 'Only entries with seq greater than this (paging).' },
            limit: { type: 'number', description: `Max entries to return (newest last), 1–${AUDIT_MAX_ENTRIES}; default 50.` },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    total: { type: 'number', required: true },
                    shown: { type: 'number', required: true },
                    journal: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            enabled: { type: 'boolean', required: true },
                            error: { type: 'string' },
                        },
                    },
                    entries: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                seq: { type: 'number', required: true },
                                t: { type: 'number', required: true },
                                command: { type: 'string', required: true },
                                tabId: { type: 'number' },
                                instance: { type: 'string' },
                                params: { type: 'string', required: true },
                                ok: { type: 'boolean', required: true },
                                code: { type: 'string' },
                                effectState: { type: 'string' },
                                error: { type: 'string' },
                                durationMs: { type: 'number', required: true },
                            },
                        },
                    },
                },
            },
            render: (_args, value) => {
                const v = value;
                const warn = v.journal === undefined ? '' : journalWarning(v.journal);
                if (v.entries.length === 0) {
                    return [{ type: 'text', text: `Audit: ${v.total} entries, none match — the trail starts when a command is executed.${warn}` }];
                }
                const lines = v.entries.map((e) => {
                    const where = e.instance === undefined ? '' : ` on ${e.instance}`;
                    const tab = e.tabId === undefined ? where : ` tab ${e.tabId}${where}`;
                    const outcome = e.ok ? 'ok' : `FAIL ${e.code ?? 'error'}${e.effectState ? `/${e.effectState}` : ''}`;
                    const err = e.ok || e.error === undefined ? '' : ` — ${e.error}`;
                    return `#${e.seq} ${formatClock(e.t)} ${e.command}${tab} ${outcome} ${e.durationMs}ms ${e.params}${err}`;
                });
                return [{ type: 'text', text: clampRendered(`Audit: ${v.total} entries (showing ${v.shown})\n${lines.join('\n')}${warn}`) }];
            },
        },
        presentCall: () => ({ card: 'generic', title: 'Browser audit', kind: 'other' }),
        async execute(args) {
            const entries = controller.audit.list({
                tabId: args.tabId,
                command: args.command,
                instance: args.instance,
                sinceSeq: args.sinceSeq,
                limit: args.limit,
            });
            return { total: controller.audit.size(), shown: entries.length, entries, journal: controller.journalStatus };
        },
    }));
}
function registerJournalTool(ctx, controller) {
    ctx.tools.register(defineTool({
        name: 'browser_journal',
        description: 'Read the persistent command journal across dsh restarts: every command from previous runs of this plugin (written to <stateDir>/journal.jsonl, last 1000 entries), grouped by run. Same redaction as browser_audit. The `journal` field says whether the CURRENT run is writing (enabled:false + error = this run is memory-only; what you see is from earlier runs). Plugin-local disk read — works with the extension offline and in read-only mode, so it is the way to recover "what was I doing" after a restart.',
        parameters: {
            command: { type: 'string', description: 'Only entries whose command contains this substring.' },
            tabId: { type: 'number', description: 'Only entries that carried this tabId.' },
            limit: { type: 'number', description: 'Max entries to return (newest last), 1–500; default 50.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    total: { type: 'number', required: true },
                    shown: { type: 'number', required: true },
                    runs: { type: 'number', required: true },
                    journal: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            enabled: { type: 'boolean', required: true },
                            error: { type: 'string' },
                        },
                    },
                    entries: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                run: { type: 'string', required: true },
                                seq: { type: 'number', required: true },
                                t: { type: 'number', required: true },
                                command: { type: 'string', required: true },
                                tabId: { type: 'number' },
                                instance: { type: 'string' },
                                params: { type: 'string', required: true },
                                ok: { type: 'boolean', required: true },
                                code: { type: 'string' },
                                effectState: { type: 'string' },
                                error: { type: 'string' },
                                durationMs: { type: 'number', required: true },
                            },
                        },
                    },
                },
            },
            render: (_args, value) => {
                const v = value;
                const warn = v.journal === undefined ? '' : journalWarning(v.journal);
                if (v.entries.length === 0) {
                    return [{ type: 'text', text: `Journal: ${v.total} entries on disk, none match — nothing recorded across runs yet.${warn}` }];
                }
                const lines = [];
                let run = '';
                for (const e of v.entries) {
                    if (e.run !== run) {
                        run = e.run;
                        lines.push(`── run ${run}`);
                    }
                    const where = e.instance === undefined ? '' : ` on ${e.instance}`;
                    const tab = e.tabId === undefined ? where : ` tab ${e.tabId}${where}`;
                    const outcome = e.ok ? 'ok' : `FAIL ${e.code ?? 'error'}`;
                    lines.push(`#${e.seq} ${formatClock(e.t)} ${e.command}${tab} ${outcome} ${e.durationMs}ms ${e.params}`);
                }
                return [{ type: 'text', text: clampRendered(`Journal: ${v.total} entries in ${v.runs} run(s) (showing ${v.shown})\n${lines.join('\n')}${warn}`) }];
            },
        },
        presentCall: () => ({ card: 'generic', title: 'Browser journal', kind: 'other' }),
        async execute(args) {
            const dir = controller.stateDir;
            if (dir === undefined)
                throw new Error('browser-bridge is not configured yet — the journal has no stateDir to read');
            const { total, entries } = await readJournal(dir, { command: args.command, tabId: args.tabId, limit: args.limit });
            return { total, shown: entries.length, runs: new Set(entries.map((e) => e.run)).size, entries, journal: controller.journalStatus };
        },
    }));
}
function registerSessionsTool(ctx, controller) {
    ctx.tools.register(defineTool({
        name: 'browser_sessions',
        description: 'List the dsh agent sessions sharing this browser and each one\'s working tab, or release your own working tab ("release"). Isolation: when a browser tool omits tabId, it defaults to THIS session\'s working tab (verified live against the extension) instead of the browser\'s active tab — concurrent sessions stop fighting over whatever tab is active. Explicit tabId always wins. Plugin-local; works read-only.',
        parameters: {
            action: { type: 'string', description: '"list" (default) or "release" (forget your working tab).' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    current: { type: 'string' },
                    sessions: {
                        type: 'array',
                        required: true,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                sessionId: { type: 'string', required: true },
                                workingTabId: { type: 'number' },
                                workingInstance: { type: 'string' },
                                lastActiveAt: { type: 'number', required: true },
                                calls: { type: 'number', required: true },
                            },
                        },
                    },
                    releasedTabId: { type: 'number' },
                    releasedInstance: { type: 'string' },
                },
            },
            render: (_args, value) => {
                const v = value;
                const short = (id) => (id.length <= 18 ? id : `${sliceWellFormed(id, 16)}…`);
                if (v.releasedTabId !== undefined) {
                    const where = v.releasedInstance === undefined ? '' : ` on ${v.releasedInstance}`;
                    return [{ type: 'text', text: `Sessions: released your working tab ${v.releasedTabId}${where} — later calls without tabId follow that browser's active tab again.` }];
                }
                if (v.sessions.length === 0) {
                    return [{ type: 'text', text: 'Sessions: 0 — no agent-scoped tool calls yet (calls without an agent identity keep the old active-tab behaviour).' }];
                }
                const lines = v.sessions.map((s) => {
                    const me = s.sessionId === v.current ? '* ' : '  ';
                    const where = s.workingInstance === undefined ? '' : ` on ${s.workingInstance}`;
                    const tab = s.workingTabId === undefined ? 'no working tab' : `tab ${s.workingTabId}${where}`;
                    return `${me}${short(s.sessionId)} — ${tab}, ${s.calls} calls, last ${formatClock(s.lastActiveAt)}`;
                });
                return [{ type: 'text', text: clampRendered(`Sessions: ${v.sessions.length}${v.current === undefined ? '' : ` (you: ${short(v.current)})`}\n${lines.join('\n')}`) }];
            },
        },
        presentCall: args => ({ card: 'generic', title: args.action === 'release' ? 'Release session tab' : 'Browser sessions', kind: 'other' }),
        async execute(args) {
            const current = TOOL_SESSION.getStore();
            // The registry keeps a (instance?, tabId) pair; the tool's closed schema
            // spells the two halves out as `workingTabId` / `workingInstance`, so this
            // is the one place the nesting is flattened. An omitted instance stays
            // absent rather than becoming "", which would read as a browser named "".
            const flatten = (info) => {
                const out = {
                    sessionId: info.sessionId,
                    lastActiveAt: info.lastActiveAt,
                    calls: info.calls,
                };
                if (info.workingTab !== undefined) {
                    out.workingTabId = info.workingTab.tabId;
                    if (info.workingTab.instance !== undefined)
                        out.workingInstance = info.workingTab.instance;
                }
                return out;
            };
            if (args.action === 'release') {
                const sessions = controller.sessions.list().map(flatten);
                if (current === undefined)
                    return { sessions };
                const released = controller.sessions.release(current);
                const payload = { current, sessions };
                if (released !== undefined) {
                    payload.releasedTabId = released.tabId;
                    if (released.instance !== undefined)
                        payload.releasedInstance = released.instance;
                }
                return payload;
            }
            if (args.action !== undefined && args.action !== 'list')
                throw new Error(`action must be "list" or "release" — got ${JSON.stringify(args.action)}`);
            const payload = { sessions: controller.sessions.list().map(flatten) };
            if (current !== undefined)
                payload.current = current;
            return payload;
        },
    }));
}
/** Cordis plugin entry: wire the settings-driven lifecycle plus the model-facing tools. */
export function apply(ctx, config) {
    const resolved = config;
    if (resolved.enabled && resolved.token.trim().length === 0) {
        throw new Error('browser-bridge: token must be a non-empty string when enabled');
    }
    const controller = new BridgeController(line => ctx.logger.info(line));
    let current = () => resolved;
    // Settings wiring, feature-detected. `sctx.settings.register` exists on
    // dsh-settings up to 0.1.2-rc.1; 0.1.7-rc.2 and 0.2.x export `SettingsForms`
    // instead, whose surface is configure/describe/update/replace/mutate — calling
    // `register` there throws a TypeError in the middle of this callback and used to
    // skip the reconcile/watch below (issue #8).
    ctx.inject(['settings'], (sctx) => {
        const settings = sctx.settings;
        /** Converge without a namespace: the profile config stays authoritative. */
        const withoutNamespace = (why) => {
            current = () => resolved;
            ctx.logger.info(`browser-bridge: settings integration skipped (${why})`);
            // A failed start is recorded on the controller so every tool call reports it,
            // instead of throwing out of a callback the host never awaits.
            void controller.reconcile(current());
        };
        const register = settings.register;
        if (typeof register !== 'function') {
            // dsh-settings 0.1.7+ / 0.2.x: the host projects this plugin's own `Config`
            // schema into an auto settings page, and editing that page re-applies the
            // entry, so the `config` handed to apply() is already the live value.
            const configure = settings.configure;
            if (typeof configure === 'function') {
                try {
                    ctx.effect(() => configure({ auto: true }), 'browser-bridge: settings presentation');
                }
                catch (error) {
                    ctx.logger.info(`browser-bridge: settings presentation skipped: ${errorMessage(error)}`);
                }
            }
            withoutNamespace('no settings.register on this dsh-settings build');
            return;
        }
        let scope;
        try {
            scope = register(BROWSER_BRIDGE_SETTINGS_NAMESPACE, Config, {
                base: config,
                validate: (value) => {
                    if (value.enabled && (value.token ?? '').trim().length === 0) {
                        throw new Error('browser-bridge: token must be a non-empty string when enabled');
                    }
                },
            });
        }
        catch (error) {
            ctx.logger.info(`browser-bridge: settings namespace failed: ${errorMessage(error)}`);
            withoutNamespace('register threw');
            return;
        }
        current = () => scope.get();
        ctx.effect(() => () => {
            // Mirror `isUnloading` from dsh-settings (private): the fiber's own
            // unload path runs the disposer too, and there re-applying the
            // composition entry and firing `onChange` would re-register routes
            // against a fiber whose resources are being released.
            if (ctx.fiber.state === 4 /* FiberState.DISPOSED */ || ctx.fiber.state === 5 /* FiberState.UNLOADING */)
                return;
            current = () => resolved;
            void controller.reconcile(current());
        }, 'browser-bridge: settings cleanup');
        void controller.reconcile(current());
        scope.watch(() => {
            if (ctx.fiber.state === 4 /* FiberState.DISPOSED */ || ctx.fiber.state === 5 /* FiberState.UNLOADING */)
                return;
            void controller.reconcile(current());
        });
    });
    // Activation converges loudly so a bad port fails the plugin at load;
    // later settings commits degrade to recorded errors instead.
    controller.reconcile(resolved, { throwOnError: resolved.enabled }).catch((error) => {
        throw new Error(`browser-bridge: ${errorMessage(error)}`);
    });
    applyBrowserTools(ctx, controller);
    ctx.effect(() => () => {
        void controller.stop();
    }, 'browser-bridge: server lifecycle');
}
