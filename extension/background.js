/**
 * DSH Browser Control — MV3 service worker.
 *
 * Maintains one outbound WebSocket to the local bridge (bridge/server.mjs),
 * receives JSON commands, executes them through chrome.tabs and the Chrome
 * DevTools Protocol (chrome.debugger), and replies with JSON results.
 *
 * Wire protocol (text frames, one JSON object each):
 *   ext -> bridge: {type:'hello', client, version, browser}
 *                  {type:'pong', t}                     (reply to {type:'ping'})
 *                  {type:'result', id, ok, result|error}
 *   bridge -> ext: {type:'ping', t}
 *                  {type:'command', id, command, params}
 */
'use strict';

const EXT_VERSION = chrome.runtime.getManifest().version;
/**
 * Wire protocol revision, independent of the app version: bumped only when the
 * frame contract changes (a command renamed, a payload reshaped). The bridge
 * compares it on `hello` so a version mismatch shows up as a line in the status
 * page instead of as "some commands mysteriously fail".
 */
const PROTOCOL_VERSION = 1;
const HEARTBEAT_MS = 20_000;
const MAX_BACKOFF_MS = 30_000;
const DEFAULT_PORT = 9777;
const DEFAULT_TOKEN = 'dsh-local';

/** Stored config shape (version 2): {port, token, autoConnect}. */
const DEFAULT_CONFIG = Object.freeze({
	port: DEFAULT_PORT,
	token: DEFAULT_TOKEN,
	autoConnect: true,
});

let cfg = { ...DEFAULT_CONFIG };
let ws = null;
let wsState = 'idle'; // idle | connecting | open
let backoffAttempt = 0;
let reconnectTimer = null;
let heartbeatTimer = null;
let helloInfo = null;
let lastError = null;
/** True after the user clicks 断开连接 in the popup; blocks auto-reconnect
 *  until they click 立即连接 again. Reset on browser restart. */
let manualDisconnect = false;

/**
 * Stable browser-profile identity (v1.8.0).
 *
 * Every profile gets its own id on first start, stored in `chrome.storage.local`.
 * The id must survive browser restarts and extension reloads — that is the whole
 * point: it is the routing key the bridge uses to tell two profiles apart, so
 * re-minting one on every start would silently merge them.
 *
 * The label is what the user types in the popup ("work", "personal"). It is a
 * convenience for humans and models, never the key: renaming must not change
 * routing, so the id stays.
 *
 * No new permission is needed — `storage` was already declared. Identity is for
 * routing, not a security boundary; if storage is unreadable we degrade to an
 * in-memory id rather than refusing to connect.
 */
const INSTANCE_STORAGE_KEY = 'instance';
let instance = null;
/** In-flight identity load, so two concurrent callers cannot mint two ids. */
let instanceLoading = null;

/** `crypto.randomUUID` when available, else a timestamp+random fallback. */
function freshInstanceId() {
	try { return crypto.randomUUID(); } catch { /* fall through */ }
	const rand = () => Math.random().toString(16).slice(2, 10);
	return `${Date.now().toString(16)}-${rand()}-${rand()}`;
}

/**
 * Load (or mint once and persist) this profile's identity. Memoised: the id is
 * written at most once per profile, and concurrent callers share one load.
 */
async function loadInstance() {
	if (instance !== null) return instance;
	if (instanceLoading !== null) return instanceLoading;
	instanceLoading = (async () => {
		let stored = null;
		try {
			const got = await chrome.storage.local.get([INSTANCE_STORAGE_KEY]);
			stored = got && got[INSTANCE_STORAGE_KEY] ? got[INSTANCE_STORAGE_KEY] : null;
		} catch { /* 存储读不出来就退化成内存身份，连接照旧 */ }
		const label = stored && typeof stored.label === 'string' ? stored.label.trim() : '';
		const existingId = stored && typeof stored.id === 'string' && stored.id.trim().length > 0 ? stored.id.trim() : null;
		if (existingId !== null) {
			instance = { id: existingId, label };
			return instance;
		}
		const minted = { id: freshInstanceId(), label };
		try { await chrome.storage.local.set({ [INSTANCE_STORAGE_KEY]: minted }); } catch { /* 内存 id 照用 */ }
		instance = minted;
		return instance;
	})().finally(() => { instanceLoading = null; });
	return instanceLoading;
}

/** Rename this profile. The id deliberately does not change. */
async function setInstanceLabel(raw) {
	const label = typeof raw === 'string' ? raw.trim().slice(0, 60) : '';
	const current = await loadInstance();
	instance = { id: current.id, label };
	try { await chrome.storage.local.set({ [INSTANCE_STORAGE_KEY]: instance }); } catch { /* 内存里已经改好 */ }
	return instance;
}

/** Tab ids we hold a persistent debugger attachment on. Detach only on
 *  explicit disconnect, tab close, or DevTools stealing the tab. */
const attachedTabs = new Set();

/**
 * Snapshot generation per tab (v1.8.2). Map<tabId, number>.
 *
 * Why: refs are page state written as a DOM attribute, and every new snapshot clears
 * them all and renumbers from e1. So a ref handed out by snapshot #1 silently starts
 * meaning a *different element* the moment snapshot #2 runs — a click by a stale ref
 * lands somewhere the caller never looked at. Stamping the generation into the
 * attribute value (`g2:e3`) makes a stale ref fail to resolve instead, and lets the
 * service worker turn that into "that ref belongs to snapshot #1, current is #2".
 *
 * Plain `data-dsh-ref="e3"` (what a plugin older than 1.8.2 sends) is still accepted
 * and resolved against the *current* generation, so upgrading the extension alone
 * never breaks an older plugin.
 */
const refGenerations = new Map();

/** Next generation for a tab; the first snapshot on a tab is #1. */
function nextRefGeneration(tabId) {
	const generation = (refGenerations.get(tabId) ?? 0) + 1;
	refGenerations.set(tabId, generation);
	return generation;
}

/** Per-tab ring buffer of CDP `Runtime.consoleAPICalled` entries since attach.
 *  Map<tabId, Array<entry>>. Entries are capped at 500 per tab; older entries
 *  shift off. A new attach bumps the tab's generation so stale entries queued
 *  before re-attach are not surfaced as if they were current. */
const consoleLog = new Map();
/** Bumped on every re-attach so entries recorded against an old generation are
 *  dropped. Map<tabId, number>. */
const tabBufferGenerations = new Map();
/** Per-tab in-flight network entries keyed by `Network.requestId`; merged
 *  across `requestWillBeSent` / `responseReceived` / `loadingFinished` /
 *  `loadingFailed`. Map<tabId, Map<requestId, entry>>. */
const networkLog = new Map();

/**
 * Native dialog (alert/confirm/prompt) auto-answer policy. 'accept' answers
 * every dialog as OK (prompt uses defaultText), 'dismiss' cancels, 'manual'
 * leaves dialogs open. A command can pass params.dialogPolicy to override for
 * that call's duration; the default is accept so automation never deadlocks.
 */
let dialogPolicy = 'accept';

/**
 * Chrome raises the window the moment a `beforeunload` dialog opens — the
 * debugger answers it within milliseconds, so the user never sees the dialog,
 * only Chrome jumping to the front mid-task (real report, #25). The agent has
 * already decided to leave the page (that's why it navigates or closes the
 * tab), so when the dialog policy auto-answers, drop the page's own
 * `window.onbeforeunload` / `window.onunload` first. Best effort: a detached
 * debugger or a busy renderer must not turn a close/navigate into a failure.
 * This cannot remove `addEventListener('beforeunload', …)` listeners; such
 * pages may still raise the window once (documented).
 */
async function clearBeforeUnload(tabId, budgetMs = 1000) {
	if (dialogPolicy === 'manual' || budgetMs <= 0) return;
	try {
		// Bounded: a stuck renderer makes Runtime.evaluate hang forever, and the
		// action itself must still happen (best effort, never a new hostage).
		await withBudget(withCDP(tabId, (send) => send('Runtime.evaluate', {
			expression: 'window.onbeforeunload = null; window.onunload = null; true',
			awaitPromise: false, returnByValue: true, userGesture: true,
		})), budgetMs, undefined);
	} catch { /* the action itself reports its failure downstream */ }
}

/** Dialogs answered since attach, surfaced in results for verification. */
const dialogLog = [];

/* ------------------------------------------------------------------ config */

async function loadConfig() {
	const stored = await chrome.storage.local.get(Object.keys(DEFAULT_CONFIG));
	// v1→v2 migration: convert old serverUrl to port.
	if (stored.serverUrl && stored.port === undefined) {
		try {
			stored.port = new URL(stored.serverUrl).port ? Number(new URL(stored.serverUrl).port) : DEFAULT_PORT;
		} catch { stored.port = DEFAULT_PORT; }
		delete stored.serverUrl;
	}
	cfg = { ...DEFAULT_CONFIG, ...stored };
}

chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local') return;
	for (const [key, change] of Object.entries(changes)) {
		if (key in DEFAULT_CONFIG) cfg[key] = change.newValue;
	}
});

/* ------------------------------------------------------------ ws lifecycle */

function setBadge(text, color) {
	try {
		chrome.action.setBadgeBackgroundColor({ color });
		chrome.action.setBadgeText({ text });
	} catch (err) {
		console.warn('[dsh-bridge] badge unavailable:', err.message);
	}
}

function setState(state) {
	wsState = state;
	// While the local lock is on it owns the badge: "connected but frozen" must
	// not look like a healthy green ON.
	if (hardLocked) { setBadge('LOCK', '#dc2626'); return; }
	if (state === 'open') setBadge('ON', '#16a34a');
	else if (state === 'connecting') setBadge('…', '#d97706');
	else setBadge('OFF', '#6b7280');
}

function send(obj) {
	if (!ws || ws.readyState !== WebSocket.OPEN) return false;
	ws.send(JSON.stringify(obj));
	return true;
}

function scheduleReconnect() {
	if (manualDisconnect || !cfg.autoConnect) return;
	const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** backoffAttempt);
	backoffAttempt += 1;
	clearTimeout(reconnectTimer);
	reconnectTimer = setTimeout(connect, delay);
}

function connect() {
	if (wsState === 'open' || wsState === 'connecting') return;
	clearTimeout(reconnectTimer);
	if (manualDisconnect || !cfg.autoConnect) return;

	let url;
	try {
		url = new URL(`ws://127.0.0.1:${cfg.port}/ws`);
	} catch (err) {
		lastError = `端口无法解析: ${err.message}`;
		setState('idle');
		return;
	}
	url.searchParams.set('token', cfg.token);

	setState('connecting');
	let sock;
	try {
		sock = new WebSocket(url.toString());
	} catch (err) {
		lastError = err.message;
		setState('idle');
		scheduleReconnect();
		return;
	}
	ws = sock;

	sock.onopen = () => {
		if (sock !== ws) return;
		backoffAttempt = 0;
		lastError = null;
		setState('open');
		startHeartbeat();
		// fire-and-forget: `send` is a no-op once the socket is gone, and a failure to
		// announce must never leave an unhandled rejection in the service worker.
		sendHello().catch((err) => { lastError = String((err && err.message) || err); });
	};
	sock.onmessage = (ev) => {
		if (sock !== ws || typeof ev.data !== 'string') return;
		let msg;
		try { msg = JSON.parse(ev.data); } catch { return; }
		handleBridgeMessage(msg);
	};
	sock.onclose = () => {
		if (sock !== ws) return;
		stopHeartbeat();
		ws = null;
		setState('idle');
		scheduleReconnect();
	};
	sock.onerror = () => { /* onclose always follows */ };
}

function disconnectNow() {
	clearTimeout(reconnectTimer);
	stopHeartbeat();
	if (ws) {
		const sock = ws;
		ws = null;
		sock.onclose = null;
		try { sock.close(); } catch { /* ignore */ }
	}
	detachAll();
	setState('idle');
}

function startHeartbeat() {
	stopHeartbeat();
	heartbeatTimer = setInterval(() => send({ type: 'ping', t: Date.now() }), HEARTBEAT_MS);
}

function stopHeartbeat() {
	if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

async function sendHello() {
	const ua = navigator.userAgent;
	const name = /Edg\//.test(ua) ? 'edge' : /Chrome\//.test(ua) ? 'chrome' : 'chromium';
	const versionMatch = ua.match(/(?:Edg|Chrome)\/([\d.]+)/);
	helloInfo = { name, version: versionMatch ? versionMatch[1] : 'unknown', ua };
	// Wait for identity before announcing: a hello without it would put this browser
	// into the bridge's anonymous `legacy` slot, where a second profile would replace
	// it instead of coexisting. Identity has to be in the FIRST frame.
	const who = await loadInstance();
	// 能力清单（v1.7.2）：把命令面原样报给桥，插件据此做能力对账——
	// 缺什么、要不要重装扩展，由系统说话而不是让调用撞上 unknown command 再猜。
	// 老插件不认识这个字段会直接忽略；本字段缺失时插件按版本静态映射兜底。
	// 实例身份（v1.8.0）：老插件同样忽略；新插件按 id 建连接表。
	send({
		type: 'hello', client: 'dsh-browser-extension', version: EXT_VERSION, protocol: PROTOCOL_VERSION,
		browser: helloInfo, capabilities: Object.keys(COMMANDS),
		instance: { id: who.id, label: who.label },
	});
}

/* Alarm keeps the SW alive for reconnect even without user events. */
try { chrome.alarms.create('keepalive', { periodInMinutes: 0.5 }); }
catch { chrome.alarms.create('keepalive', { periodInMinutes: 1 }); }
chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name !== 'keepalive') return;
	if (wsState === 'idle') connect();
	else send({ type: 'ping', t: Date.now() });
});

/* ------------------------------------------------------------- local lock */

/**
 * Local hard lock ("panic switch"): while on, every command from the bridge is
 * refused before it reaches a handler, and the WebSocket stays connected — so a
 * caller sees "reachable but frozen" instead of a dead link it might retry.
 *
 * Only the popup can toggle it, and that is structural rather than a promise:
 * the bridge speaks over the WebSocket, while this gate is set through a
 * `chrome.runtime` message, which only an extension page can post (the manifest
 * declares no `externally_connectable`). Nothing on the bridge side unlocks it.
 *
 * The flag is persisted in chrome.storage.local because MV3 evicts the service
 * worker after ~30s idle: an in-memory flag would silently lapse between two
 * commands, which is the one failure mode a panic switch cannot have.
 */
const HARD_LOCK_KEY = 'hardLock';
/** 拒绝文案的两种来源：真的是用户锁的，还是锁状态读不出来、按冻结处理。 */
const HARD_LOCK_REASON_MARKER = 'browser-locked-by-user:';
const HARD_LOCK_UNREADABLE_MARKER = 'browser-lock-unreadable:';
let hardLocked = false;
let hardLockLoaded = false;
let hardLockReason = 'user';
/** Bumped by every popup toggle, so an in-flight storage read cannot overwrite it. */
let hardLockGeneration = 0;
/** Shared in-flight read; concurrent commands await the same one. */
let hardLockSync = null;

/** Read the persisted flag once per worker lifetime. */
async function syncHardLock() {
	if (hardLockLoaded) return;
	// Two commands can arrive at once (the bridge dispatches without awaiting), so
	// they must share ONE read instead of each reading and each assigning.
	if (hardLockSync !== null) return hardLockSync;
	const generationAtStart = hardLockGeneration;
	hardLockSync = (async () => {
		try {
			const stored = await chrome.storage.local.get([HARD_LOCK_KEY]);
			// The read is a snapshot of the value *at read time*. If the user toggled the
			// lock in the popup while it was in flight, their decision is newer than this
			// answer and must win. Without this check the stale value overwrites it and the
			// panic switch silently flips — and failing open is the only way this feature
			// can fail that matters.
			if (generationAtStart !== hardLockGeneration) return;
			hardLocked = stored[HARD_LOCK_KEY] === true;
			hardLockReason = 'user';
			hardLockLoaded = true;
		} catch (err) {
			if (generationAtStart !== hardLockGeneration) return;
			// 读不到锁的状态时按「锁着」处理。panic switch 唯一的失败方式就是「以为锁着
			// 其实没锁」，而 fail-open 恰好是那种失败；这里宁可让模型多做一次询问。
			// 不置 hardLockLoaded：下一条命令再读一次，存储恢复后自愈。
			// 用户仍然能解：弹窗那条通道走的是内存里的 setHardLock，不依赖这次读。
			hardLocked = true;
			hardLockReason = 'unreadable';
			lastError = `读取本地锁失败，已按「锁定」处理：${err.message}`;
		} finally {
			hardLockSync = null;
		}
		// A worker that came back after eviction has not painted the badge yet; do it
		// now so "locked" is visible before the first command rather than after it.
		if (hardLocked) setState(wsState);
	})();
	return hardLockSync;
}

/** Persist and apply the lock; called only from the popup message handler. */
async function setHardLock(locked) {
	// Bump first: any read that is still in flight belongs to an older decision and
	// will discard its own answer when it lands.
	hardLockGeneration += 1;
	hardLocked = Boolean(locked);
	hardLockLoaded = true;
	hardLockReason = 'user';
	await chrome.storage.local.set({ [HARD_LOCK_KEY]: hardLocked });
	setState(wsState);
	return hardLocked;
}

/**
 * Refusal text the agent actually reads; it must say who can undo this.
 *
 * 前缀是给插件侧 `classify()` 认的线协议（`src/errors.ts` 里有一份同样的字面量，
 * `verify/verify_errors.mjs` 对账两边），所以文案怎么改都不能动前缀。
 */
function hardLockRefusal(command) {
	if (hardLockReason === 'unreadable') {
		return `${HARD_LOCK_UNREADABLE_MARKER} 扩展读不出本地锁的状态（chrome.storage.local 失败），已按「冻结」处理：命令 ${command} 被拦下，没有向浏览器发出任何操作。`
			+ `这不是用户按了锁定，请如实告诉用户原因；下一次调用会重新读一次锁状态，存储恢复后自动放行，所以现在重试是安全的，但不要循环重试。`;
	}
	return `${HARD_LOCK_REASON_MARKER} 本机扩展已被用户锁定：命令 ${command} 被拦下，没有向浏览器发出任何操作。`
		+ `解锁只能由用户在浏览器工具栏的扩展弹窗里点「已锁定」完成；在那之前请先与用户确认，不要重试。`;
}

/* ------------------------------------------------ cookies（roadmap 第 3 条） */

/**
 * Cookie 读/设/删（`cookies.get` / `cookies.set` / `cookies.remove`）：复制登录态、
 * 清理站点状态、跨标签共享会话。走 CDP `Network.*`，不加任何新权限。
 *
 * cookie 的值就是凭据（session token 也在里面），所以 `get` 会把值**完整**放进
 * 模型可见文本——这条工具的定义就是「把凭据交给调用方」，Security 须知里写明。
 * 拆成三条命令而不是一条带 action：写/读分类与只读闸门都按命令名判，
 * 三条各自有名字，对账台才盯得住（browser_hold 的教训）。
 */

/** CDP 回来的 cookie 归一成稳定形状；`expires: -1` 表示会话 cookie。 */
function cookiesNormalize(c) {
	return {
		name: String(c.name ?? ''),
		value: String(c.value ?? ''),
		domain: String(c.domain ?? ''),
		path: String(c.path ?? '/'),
		expires: typeof c.expires === 'number' && Number.isFinite(c.expires) ? c.expires : -1,
		size: Number(c.size ?? 0),
		httpOnly: c.httpOnly === true,
		secure: c.secure === true,
		...(c.sameSite ? { sameSite: String(c.sameSite) } : {}),
	};
}

/** set/remove 共用的锚点校验：Chrome 需要知道这颗 cookie 属于哪里。 */
function cookiesAnchorOf(params) {
	const url = typeof params.url === 'string' && params.url.length > 0 ? params.url : undefined;
	const domain = typeof params.domain === 'string' && params.domain.length > 0 ? params.domain : undefined;
	if (!url && !domain) {
		throw new Error('cookie 需要锚点：传 url（Chrome 从它取 origin/secure 等）或 domain；两者都传时以 Chrome 的匹配规则为准。');
	}
	return { url, domain };
}

async function cmdCookiesGet(params) {
	const tab = await resolveTab(params.tabId);
	const domain = typeof params.domain === 'string' && params.domain.length > 0 ? params.domain.toLowerCase() : null;
	return withCDP(tab.id, async (send) => {
		await send('Network.enable').catch(() => {});
		const res = await send('Network.getCookies', { urls: [tab.url] })
			.catch((e) => { throw new Error(`Network.getCookies failed: ${e.message}`); });
		const all = Array.isArray(res && res.cookies) ? res.cookies : [];
		const cookies = (domain ? all.filter((c) => String(c.domain || '').toLowerCase().includes(domain)) : all)
			.map(cookiesNormalize)
			.sort((a, b) => a.name.localeCompare(b.name) || a.domain.localeCompare(b.domain));
		return { tabId: tab.id, url: tab.url, count: cookies.length, total: all.length, cookies };
	});
}

async function cmdCookiesSet(params) {
	const tab = await resolveTab(params.tabId);
	const name = typeof params.name === 'string' && params.name.length > 0 ? params.name : '';
	if (!name) throw new Error('params.name is required');
	if (params.value === undefined) throw new Error('params.value is required（清空请传空字符串，不是省略）');
	const value = String(params.value);
	const { url, domain } = cookiesAnchorOf(params);
	const path = typeof params.path === 'string' && params.path.length > 0 ? params.path : undefined;
	const sameSite = typeof params.sameSite === 'string' ? params.sameSite : undefined;
	if (sameSite !== undefined && !['Strict', 'Lax', 'None'].includes(sameSite)) {
		throw new Error(`invalid sameSite "${sameSite}". Use one of: Strict, Lax, None`);
	}
	const expiresNumber = Number(params.expires);
	const expires = Number.isFinite(expiresNumber) && expiresNumber > 0 ? Math.floor(expiresNumber) : undefined;
	return withCDP(tab.id, async (send) => {
		await send('Network.enable').catch(() => {});
		const res = await send('Network.setCookie', {
			name, value,
			...(url ? { url } : {}),
			...(domain ? { domain } : {}),
			...(path ? { path } : {}),
			secure: params.secure === true,
			httpOnly: params.httpOnly === true,
			...(sameSite ? { sameSite } : {}),
			...(expires !== undefined ? { expires } : {}),
		}).catch((e) => { throw new Error(`Network.setCookie failed: ${e.message}`); });
		if (!res || res.success !== true) {
			throw new Error(`cookie "${name}" 被浏览器拒绝。常见原因：Secure cookie 配了非 https 的 url/domain；domain 与页面不同源；SameSite=None 但没开 secure。`);
		}
		return {
			tabId: tab.id, set: true,
			cookie: { name, path: path ?? '/', ...(domain ? { domain } : {}), ...(url ? { url } : {}), ...(expires !== undefined ? { expires } : {}) },
		};
	});
}

async function cmdCookiesRemove(params) {
	const tab = await resolveTab(params.tabId);
	const name = typeof params.name === 'string' && params.name.length > 0 ? params.name : '';
	if (!name) throw new Error('params.name is required');
	const { url, domain } = cookiesAnchorOf(params);
	const path = typeof params.path === 'string' && params.path.length > 0 ? params.path : undefined;
	return withCDP(tab.id, async (send) => {
		await send('Network.enable').catch(() => {});
		await send('Network.deleteCookies', {
			name,
			...(url ? { url } : {}),
			...(domain ? { domain } : {}),
			...(path ? { path } : {}),
		}).catch((e) => { throw new Error(`Network.deleteCookies failed: ${e.message}`); });
		// CDP 的 deleteCookies 不回执删没删到：按同一片可见范围复查一次，如实报 remaining。
		const checkedUrl = url ?? tab.url;
		const res = await send('Network.getCookies', { urls: [checkedUrl] }).catch(() => null);
		const visible = res && Array.isArray(res.cookies) ? res.cookies : null;
		const left = visible ? visible.filter((c) => c.name === name) : null;
		return {
			tabId: tab.id, removed: true, checkedUrl,
			// visible===null = 复查失败，如实说「没查成」而不是假装删干净了
			...(left ? { remaining: left.length, ...(left.length ? { left: left.map((c) => String(c.domain)) } : {}) } : { remainingChecked: false }),
		};
	});
}

/* --------------------------------------------------- 接管浮层（hold，软层） */

/**
 * 软层：在某个标签页上加一层可撤销的浮层，告诉用户「模型正在这一页操作」，并挡住误触。
 *
 * 定位（维护者在 #17 里明确过）：它是**告知 + 防误触**，不是安全边界 —— 桥的 token 模型
 * 读得到也改得动，所以任何长在插件侧/扩展侧的开关都只是策略。真正的硬停是弹窗里的本地锁。
 * 因此这里只做三件事：告诉用户、挡住误触、把「用户按了中止」如实回报给模型（模型可以
 * 通过 `hold action=off` 解除，这一步等于确认继续）。
 *
 * 状态放 **`chrome.storage.session`、按 tabId 记**：活过 service worker 回收（内存标志
 * 30 秒就丢，那正是浮层会「以为挡着、其实没挡」的失败方式），不落盘，浏览器关掉即清。
 * 页面里另留一份只读的 `window.__dshHold` 供读取「谁撤的、什么时候撤的」，它不参与决策。
 *
 * 覆盖不到的场合（严格 CSP、全屏、跨源 iframe、PDF 阅读器、错误页）是事实，所以
 * `covered: false` + `reason` 会被**如实报回去**，而不是只在文档里认怂。
 */
const HOLD_HOST_ID = '__dsh_hold_overlay__'
/** 浮层宿主的稳定标记：读取路径靠它把整棵子树排除掉（见 content / find / snapshot）。 */
const HOLD_MARKER_ATTR = 'data-dsh-hold'
/** storage.session 里的键：{ [tabId]: { at, note, aborted, covered, reason } }。 */
const HOLD_STATE_KEY = 'holdByTab'
/** 标题由扩展写死；调用方只能提供正文（否则模型能写一句系统口吻的话冒充提示）。 */
const HOLD_FIXED_TITLE = 'DSH Browser Control'
/** 正文上限：模型给的话头再长也不会把卡片撑爆；换行压平成空格。 */
const HOLD_NOTE_MAX = 400
/** 中止态下直接拒绝的扩展命令（与 #17 里列的那四条一致）。 */
const HOLD_BLOCKED_COMMANDS = new Set(['click', 'input', 'press', 'nav', 'tabs.back', 'tabs.forward', 'cdp'])
/** 拒绝文案前缀：与 src/errors.ts 里的同名常量对账（verify_errors 会检查两边一致）。 */
const HOLD_ABORTED_MARKER = 'browser-hold-aborted:'

/** 内存副本；`null` = 还没读。 */
let holdByTab = null
let holdStateLoaded = false

/** Lazily read the per-tab overlay state (once per worker lifetime). */
async function syncHoldState() {
	if (holdStateLoaded && holdByTab !== null) return holdByTab
	try {
		const stored = await chrome.storage.session.get([HOLD_STATE_KEY])
		const raw = stored && stored[HOLD_STATE_KEY]
		holdByTab = raw && typeof raw === 'object' ? raw : {}
	} catch (err) {
		// 读不到按「没有浮层」处理：它是软层，不拿它当边界；状态面会把这件事说出来。
		holdByTab = {}
		lastError = `读取浮层状态失败（按无浮层处理）：${err.message}`
	}
	holdStateLoaded = true
	return holdByTab
}

/** Persist one tab's entry (or delete it when `entry === null`). */
async function persistHoldEntry(tabId, entry) {
	await syncHoldState()
	if (entry === null) delete holdByTab[tabId]
	else holdByTab[tabId] = entry
	try {
		await chrome.storage.session.set({ [HOLD_STATE_KEY]: holdByTab })
	} catch (err) {
		lastError = `写入浮层状态失败：${err.message}`
	}
	return entry
}

/** 正文归一：压平换行、限长（给用户看的，也是模型传进来的那一句）。 */
function holdNoteOf(params) {
	const raw = typeof params?.note === 'string' ? params.note : ''
	const flat = raw.replace(/\s+/g, ' ').trim()
	return flat.length > HOLD_NOTE_MAX ? `${clipText(flat, HOLD_NOTE_MAX)}…` : clipText(flat, HOLD_NOTE_MAX)
}

/**
 * 页面侧：装浮层。**自包含**（会被 toString() 后送到页面里执行），不引用扩展作用域的
 * 任何东西 —— 标题与正文都从 payload 进来，正文只走 textContent。
 */
function pageHoldInject(payload) {
	const ID = '__dsh_hold_overlay__'
	const MARK = 'data-dsh-hold'
	try {
		const prev = document.getElementById(ID)
		if (prev && prev.parentNode) prev.parentNode.removeChild(prev)
		const host = document.createElement('div')
		host.id = ID
		host.setAttribute(MARK, '1')
		const root = host.attachShadow({ mode: 'open' })
		root.innerHTML = [
			'<style>',
			':host { all: initial; }',
			'.wrap { position: fixed; inset: 0; z-index: 2147483647; background: rgba(15,17,21,.42);',
			'  display: flex; align-items: center; justify-content: center;',
			'  font: 13px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }',
			'.card { min-width: 280px; max-width: 460px; padding: 16px 18px; border-radius: 14px;',
			'  background: rgba(32,34,40,.94); color: #f2f3f5; box-shadow: 0 12px 40px rgba(0,0,0,.35); }',
			'.title { font-size: 12px; font-weight: 600; letter-spacing: .02em; opacity: .8; }',
			'.note { margin-top: 8px; white-space: pre-wrap; word-break: break-word; }',
			'.hint { margin-top: 10px; font-size: 12px; opacity: .62; }',
			'.row { margin-top: 12px; }',
			'button { font: inherit; padding: 5px 12px; border-radius: 999px; cursor: pointer;',
			'  border: 1px solid rgba(255,255,255,.22); background: rgba(255,255,255,.08); color: inherit; }',
			'button:disabled { opacity: .6; cursor: default; }',
			'button:focus-visible { outline: 2px solid #7aa7ff; outline-offset: 2px; }',
			'</style>',
			'<div class="wrap">',
			'  <div class="card" role="dialog" aria-modal="true">',
			'    <div class="title"></div>',
			'    <div class="note"></div>',
			'    <div class="hint">双击这一页任意处即可关掉（键盘：连按两下 Esc，或按住 Esc）。关掉之后模型可以继续操作这一页。</div>',
			'    <div class="row"><button type="button" class="abort">中止模型操作</button></div>',
			'  </div>',
			'</div>',
		].join('')
		root.querySelector('.title').textContent = String(payload && payload.title ? payload.title : '')
		root.querySelector('.note').textContent = String(payload && payload.note ? payload.note : '')
		const wrap = root.querySelector('.wrap')
		const abortBtn = root.querySelector('.abort')
		const state = { at: Date.now(), note: String(payload && payload.note ? payload.note : ''), aborted: false, dismissedBy: null, closedAt: null }
		window.__dshHold = state
		const kill = (by) => {
			state.dismissedBy = by
			state.closedAt = Date.now()
			window.__dshHold = state
			if (host.parentNode) host.parentNode.removeChild(host)
		}
		// 双击任意处接管（500ms 内两下；点按钮不算）
		let lastClick = 0
		wrap.addEventListener('click', (e) => {
			if (e.target === abortBtn || (abortBtn.contains && abortBtn.contains(e.target))) return
			const now = Date.now()
			if (now - lastClick <= 500) { lastClick = 0; kill('user'); return }
			lastClick = now
		}, true)
		// Esc：800ms 内连按两下，或按住 600ms（单次 Esc 在网页里太常见，不能当接管）
		let escLastUp = 0
		let escLongPress = 0
		let escDown = false
		wrap.addEventListener('keydown', (e) => {
			if (e.key !== 'Escape') return
			e.preventDefault()
			if (escDown) return
			escDown = true
			escLongPress = setTimeout(() => { escLongPress = 0; escDown = false; kill('user') }, 600)
		}, true)
		wrap.addEventListener('keyup', (e) => {
			if (e.key !== 'Escape') return
			e.preventDefault()
			escDown = false
			if (escLongPress) { clearTimeout(escLongPress); escLongPress = 0 }
			const now = Date.now()
			if (now - escLastUp <= 800) { escLastUp = 0; kill('user'); return }
			escLastUp = now
		}, true)
		// 中止：两段确认（点一次变「再点一次确认」，3 秒不点还原）
		let armedAt = 0
		abortBtn.addEventListener('click', () => {
			const now = Date.now()
			if (armedAt !== 0 && now - armedAt <= 3000) {
				state.aborted = true
				window.__dshHold = state
				abortBtn.textContent = '已中止（模型操作已被拦）'
				abortBtn.disabled = true
				return
			}
			armedAt = now
			abortBtn.textContent = '再点一次确认中止'
			setTimeout(() => {
				if (armedAt !== 0 && Date.now() - armedAt >= 3000) {
					armedAt = 0
					abortBtn.textContent = '中止模型操作'
				}
			}, 3200)
		})
		// 先挂进文档，再抢焦点：不在文档里的按钮 focus() 是空操作（真机踩过）。
		document.documentElement.appendChild(host)
		const connected = host.isConnected !== false
		try { abortBtn.focus({ preventScroll: true }) } catch (err) { /* 页面不允许聚焦就算了 */ }
		return { covered: connected }
	} catch (err) {
		return { covered: false, reason: `inject-failed: ${String((err && err.message) || err)}` }
	}
}

/** 页面侧：撤掉浮层（模型 `hold action=off` 用；用户双击/按 Esc 由页面自己撤）。 */
function pageHoldRemove(by) {
	const host = document.getElementById('__dsh_hold_overlay__')
	if (host && host.parentNode) host.parentNode.removeChild(host)
	const prev = window.__dshHold || null
	const state = {
		at: prev ? prev.at : Date.now(), note: prev ? prev.note : '',
		aborted: false, dismissedBy: by || 'agent', closedAt: Date.now(),
	}
	window.__dshHold = state
	return { active: false, dismissedBy: state.dismissedBy }
}

/** 页面侧：读浮层现状（DOM 是否存在为准，别信内存）。 */
function pageHoldStatus() {
	const host = document.getElementById('__dsh_hold_overlay__')
	const st = window.__dshHold || null
	return {
		active: !!host,
		aborted: !!(st && st.aborted),
		dismissedBy: st ? st.dismissedBy : null,
		at: st ? st.at : null,
		closedAt: st ? st.closedAt : null,
		note: st ? st.note : '',
	}
}

/**
 * 页面侧判定：这个元素是不是我们自己那层浮层里的东西（含宿主本身）。
 *
 * 单独抽成函数、并在读取路径里以 `(${pageIsHoldNode.toString()})(el)` 的形式注入，
 * 是为了让它能被台子**直接执行**（`verify_hold` 拿假元素两向各跑一次），而不是只能
 * 断言"表达式里出现了某个字符串"。
 */
function pageIsHoldNode(el) {
	try {
		return !!(el && el.closest && el.closest('[data-dsh-hold]'))
	} catch (err) {
		return false
	}
}

/**
 * 页面侧：把浮层那棵子树摘掉之后的 `outerHTML`。
 * 宿主挂在 `<html>` 下，直接 `documentElement.outerHTML` 会把模型自己的提示带进
 * 「页面内容」里（模型随后可能把那句话当成页面文字去点）。克隆一份再摘，不动真页面。
 */
function pageHtmlWithoutHold() {
	try {
		const clone = document.documentElement.cloneNode(true)
		const mine = clone.querySelector ? clone.querySelector('[data-dsh-hold]') : null
		if (mine && mine.remove) mine.remove()
		return clone.outerHTML
	} catch (err) {
		return document.documentElement.outerHTML
	}
}

/**
 * UTF-16-safe clip（issue #26）：页面文本按码元切会留下半个代理对，JSON.stringify
 * 把它写成裸 `\ud83d`，模型的 JSON 解析器会拒收**整个请求体**，且坏字符随会话历史
 * 每轮重放。切点落在高位代理项上时退一格；toWellFormed 兜底页面自带的坏字符。
 *
 * 这个函数也在**页面里**跑（快照/点击/查找的注入表达式），所以像 pageIsHoldNode
 * 一样以源码形式注入（CLIP_FN_SOURCE），不要引用闭包变量。
 */
function pageClipWellFormed(text, maxChars) {
	const s = String(text === undefined || text === null ? '' : text);
	const safe = typeof s.toWellFormed === 'function' ? s.toWellFormed() : s;
	if (safe.length <= maxChars) return safe;
	let end = maxChars;
	const unit = safe.charCodeAt(end - 1);
	if (unit >= 0xd800 && unit <= 0xdbff) end -= 1;
	return safe.slice(0, Math.max(0, end));
}
/** 注入页面表达式的源码形式：`const clip = ${CLIP_FN_SOURCE};` */
const CLIP_FN_SOURCE = `(${pageClipWellFormed.toString()})`;
/** Service-worker 侧同名入口（浮层正文、网络日志 postData 等）。 */
function clipText(text, maxChars) {
	return pageClipWellFormed(text, maxChars);
}

/** 在页面里跑一段自包含函数，返回它的返回值。 */
async function holdEval(tab, fn, arg) {
	return withCDP(tab.id, (send) => send('Runtime.evaluate', {
		expression: `(${fn.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})`,
		awaitPromise: false, returnByValue: true, userGesture: true,
	}).then((res) => {
		if (res.exceptionDetails) throw new Error(`page exception: ${res.exceptionDetails.text}`)
		return res.result ? res.result.value : undefined
	}))
}

/** 哪些页面盖不住：扩展自己都读不到页面时，先说清楚，不要假装盖住了。 */
function holdSupportOf(tab) {
	const url = String(tab.url || '')
	if (url.startsWith('chrome-error:') || url.startsWith('edge-error:')) return 'error-page'
	if (url.startsWith('chrome:') || url.startsWith('edge:')) return 'browser-page'
	if (url.startsWith('devtools:')) return 'devtools'
	return null
}

/**
 * `hold on|off|status`：接管浮层的唯一入口（一条命令，参数区分动作）。
 *
 * `on` 会往页面里插一个宿主元素 ⇒ 它**改页面 DOM**，所以在只读档里必须被拒
 * （`src/policy.ts` 里显式登记，理由写在那个集合旁边）。
 */
async function cmdHold(params) {
	const action = String(params?.action ?? 'status')
	if (!['on', 'off', 'status'].includes(action)) throw new Error(`invalid hold action: ${action} (use on|off|status)`)
	const tab = await resolveTab(params?.tabId)
	const stored = (await syncHoldState())[tab.id] || null
	if (action === 'status') {
		const page = await holdEval(tab, pageHoldStatus).catch(() => null)
		return {
			tabId: tab.id,
			action,
			active: page ? page.active === true : false,
			covered: page !== null,
			...(page === null ? { reason: 'probe-failed' } : {}),
			aborted: page ? page.aborted === true : !!(stored && stored.aborted),
			dismissedBy: page ? page.dismissedBy : null,
			stored: stored ? { at: stored.at ?? null, aborted: stored.aborted === true, covered: stored.covered === true } : null,
			recentDialogs: dialogLog.slice(-1),
			support: holdSupportOf(tab),
		}
	}
	if (action === 'off') {
		await holdEval(tab, pageHoldRemove, 'agent').catch(() => {})
		await persistHoldEntry(tab.id, null)
		return { tabId: tab.id, action, active: false, covered: true }
	}
	const unsupported = holdSupportOf(tab)
	if (unsupported !== null) {
		const reason = unsupported
		await persistHoldEntry(tab.id, { at: Date.now(), note: holdNoteOf(params), aborted: false, covered: false, reason })
		return { tabId: tab.id, action, active: false, covered: false, reason }
	}
	const note = holdNoteOf(params)
	// 中止只有 `off` 能解（= 用户确认继续）。如果 `on` 能静默清掉中止，模型就有一条
	// 不用问用户、也不必说「继续」的旁路：被拦一次 → 再调一次 on → 照常点。
	const live = await holdEval(tab, pageHoldStatus).catch(() => null)
	if (live && live.active === true && live.aborted === true) {
		throw new Error(`${HOLD_ABORTED_MARKER} 用户已在浮层上按下「中止操作」，不能再挂一层去覆盖它：命令 hold 被拦下，没有向页面注入任何东西。`
			+ `请先与用户确认；用户同意继续后调用 browser_hold action=off（这一步等于确认继续），之后才能重新 on。不要重试本命令。`)
	}
	const injected = await holdEval(tab, pageHoldInject, { title: HOLD_FIXED_TITLE, note }).catch((err) => ({
		covered: false, reason: `inject-failed: ${String((err && err.message) || err)}`,
	}))
	const covered = injected ? injected.covered !== false : false
	const reason = covered ? undefined : (injected && injected.reason) || 'unknown'
	await persistHoldEntry(tab.id, { at: Date.now(), note, aborted: false, covered, ...(reason ? { reason } : {}) })
	return { tabId: tab.id, action, active: covered, covered, note, ...(reason ? { reason } : {}) }
}

/**
 * 中止态下的拒绝：命令一条都不发出去。
 *
 * 只在**存下来的状态说中止**、且页面上的浮层还在时才拦 —— 页面一导航浮层就没了，
 * 那时把存储里那条顺手清掉（如实报「覆盖层已消失」，不许假装还挡着）。
 */
async function holdRefusalFor(command, params) {
	if (!HOLD_BLOCKED_COMMANDS.has(command)) return null
	let tab
	try { tab = await resolveTab(params?.tabId) } catch { return null }
	const entry = (await syncHoldState())[tab.id] || null
	if (!entry) return null
	// 「谁按了中止」只发生在页面里（用户点浮层上的按钮，没有任何命令经过桥），所以
	// 页面现场是**唯一**可信来源；存储里那条只用来判断「这个标签页有没有浮层」。
	// 这也是为什么每拦一次都要探一次：省下这次探测，就等于让中止在 30 秒后自己失效。
	const page = await holdEval(tab, pageHoldStatus).catch(() => null)
	if (page === null) return null
	if (page.active !== true) { await persistHoldEntry(tab.id, null); return null }
	if (page.aborted !== true) return null
	return `${HOLD_ABORTED_MARKER} 用户已在页面的接管浮层上按下「中止操作」：命令 ${command} 被拦下，没有向浏览器发出任何操作。`
		+ `请先与用户确认；用户同意继续后调用 browser_hold action=off 解除这一状态（这一步等于确认继续）。不要重试，也不要换一个工具绕过去。`
}

/* ------------------------------------------------------------- dispatching */

function handleBridgeMessage(msg) {
	if (msg.type === 'ping') { send({ type: 'pong', t: msg.t }); return; }
	if (msg.type === 'command' && typeof msg.id === 'string') {
		runCommand(msg.command, msg.params ?? {})
			.then((result) => send({ type: 'result', id: msg.id, ok: true, result }))
			.catch((err) => send({ type: 'result', id: msg.id, ok: false, error: String((err && err.message) || err) }));
	}
}

async function runCommand(command, params) {
	await syncHardLock();
	if (hardLocked) throw new Error(hardLockRefusal(command));
	const handler = COMMANDS[command];
	if (!handler) throw new Error(`unknown command: ${command}`);
	// 接管浮层上的「中止操作」：只拦写页面那四条，且只在页面上的浮层还在时拦
	//（页面一导航浮层就没了，那时把存储里那条清掉并放行，不许假装还挡着）。
	const held = await holdRefusalFor(command, params);
	if (held !== null) throw new Error(held);
	return handler(await withFreshRefs(command, params));
}

/** Selector-bearing fields per command; only these are ever rewritten. */
const REF_SELECTOR_FIELDS = {
	click: ['selector'], input: ['selector'], find: ['selector'], wait: ['selector'], upload: ['selector'],
	drag: ['from', 'to'],
};

const GEN_REF_SELECTOR = /^\[data-dsh-ref="g(\d+):(e\d+)"\]$/i;
const PLAIN_REF_SELECTOR = /^\[data-dsh-ref="(e\d+)"\]$/i;

/**
 * Resolve ref selectors against the current snapshot generation (v1.8.2).
 *
 * Two jobs, both about the fact that a ref is page state that every snapshot renumbers:
 *
 *  - a ref carrying an **older** generation is refused here, before anything is sent,
 *    with an error that says which snapshot it came from. Silent wrong-element clicks
 *    are the failure this exists to prevent, so it must not fall through to the page
 *    and come back as a vague "element not found".
 *  - a **bare** `e3` (a plugin older than 1.8.2) is rewritten to the current
 *    generation, which is exactly the old meaning. Upgrading the extension alone
 *    therefore never breaks an older plugin.
 *
 * Only runs when a ref-shaped selector is actually present, so the common CSS path
 * pays nothing (no extra tab resolution).
 */
async function withFreshRefs(command, params) {
	const fields = REF_SELECTOR_FIELDS[command];
	if (fields === undefined || params === null || typeof params !== 'object') return params;
	const hasRef = fields.some((field) => {
		const value = field === 'from' || field === 'to' ? params[field] && params[field].selector : params[field];
		return typeof value === 'string' && /\[data-dsh-ref=/.test(value);
	});
	if (!hasRef) return params;
	const tab = await resolveTab(params.tabId);
	const current = refGenerations.get(tab.id);
	const rewrite = (selector) => {
		const s = String(selector);
		const generated = GEN_REF_SELECTOR.exec(s);
		if (generated) {
			if (current === undefined) return s; // nothing snapshotted on this tab: let the page answer
			const requested = Number(generated[1]);
			if (requested === current) return s;
			throw new Error(
				`stale ref: ${generated[2]} belongs to snapshot #${requested} on tab ${tab.id}, but the current snapshot is #${current} — `
				+ 'a later snapshot reassigned the ref numbers (another agent may have taken one). Re-run browser_snapshot and use the new refs; nothing was sent.',
			);
		}
		const plain = PLAIN_REF_SELECTOR.exec(s);
		if (plain && current !== undefined) return `[data-dsh-ref="g${current}:${plain[1]}"]`;
		return s;
	};
	const out = { ...params };
	for (const field of fields) {
		if (field === 'from' || field === 'to') {
			const target = out[field];
			if (target && typeof target === 'object' && typeof target.selector === 'string' && /\[data-dsh-ref=/.test(target.selector)) {
				out[field] = { ...target, selector: rewrite(target.selector) };
			}
		} else if (typeof out[field] === 'string' && /\[data-dsh-ref=/.test(out[field])) {
			out[field] = rewrite(out[field]);
		}
	}
	return out;
}

/* ------------------------------------------------------------ tab helpers */

async function resolveTab(tabId) {
	if (tabId !== undefined && tabId !== null) {
		const tab = await chrome.tabs.get(tabId);
		return tab;
	}
	const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
	if (focused) return focused;
	const all = await chrome.tabs.query({});
	if (all.length > 0) return all[0];
	throw new Error('no tab available');
}

/**
 * Wait until the navigation that is about to start has actually settled, and
 * say whether it did.
 *
 * Two mistakes this avoids, both of which let `nav` / `tabs.open` report a
 * settled page that was not there:
 *   - arming the listener AFTER `tabs.update` / `tabs.create` races the
 *     document swap: the tab still answers `status:'complete'` for the PREVIOUS
 *     document (a brand-new tab answers `complete` for about:blank), so a single
 *     `chrome.tabs.get` resolves the wait instantly against the old page;
 *   - a timeout that resolves silently is indistinguishable from success.
 * So: poll, insist on having seen the new document load (`status:'loading'`),
 * and report the outcome — `false` means the budget ran out while the new
 * document was still not in place.
 */
/** 比较目的地与真正落到的地址：忽略 hash 片段与末尾斜杠这类同文档差异。 */
function landsAt(tabUrl, expectedUrl) {
	if (typeof expectedUrl !== 'string' || expectedUrl.length === 0) return true;
	const norm = (u) => String(u ?? '').replace(/#.*$/, '').replace(/\/$/, '');
	return norm(tabUrl) === norm(expectedUrl);
}

/** 等待口径分档：显式 `timeoutMs` 永远优先；`load` 档保持旧默认 15s，轻档 4s，none 0。 */
const NAV_TIERS = { none: 0, commit: 4_000, domcontentloaded: 4_000, load: 15_000 };

function navTierOf(params) {
	if (params.wait === false) return 'none'; // 旧开关，语义并进 none
	const tier = params.waitUntil === undefined ? 'load' : String(params.waitUntil);
	if (!(tier in NAV_TIERS)) {
		throw new Error(`params.waitUntil must be one of none, commit, domcontentloaded, load — got "${tier}"`);
	}
	return tier;
}

function navBudgetOf(params, tier) {
	if (tier === 'none') return 0;
	if (params.timeoutMs !== undefined) {
		return Math.min(120_000, Math.max(100, Number(params.timeoutMs) || 0)) || NAV_TIERS[tier];
	}
	return NAV_TIERS[tier];
}

/** 每个标签页在等的到达等待器；唯一的 chrome.debugger.onEvent 监听器把 CDP 事件分发到这里。 */
const arrivalWaiters = new Map();

function dispatchArrival(tabId, kind, url) {
	const set = arrivalWaiters.get(tabId);
	if (set === undefined) return;
	for (const waiter of [...set]) waiter(kind, url);
}

/**
 * 「新文档到达」的共用等待器——nav 与 tabs.open 共用这一份，别在两个命令里各写一套。
 *
 * 事件是权威来源：`Page.frameNavigated`（主框架）才是「提交」的可靠判据。**不能拿
 * 「地址变了」当判据**——同站往返（www.bing.com → cn.bing.com → 回到原地址）会让
 * 「变了」永远为假，只能干等满预算；事件没有这个盲区。dcl/load 事件不带 URL，必须
 * 发生在已认领的 commit 之后才算数，否则旧文档迟到的 load 会被当成新文档完成
 * （PR #12 修过的那个竞态在 CDP 层的样子）。`startedFlag` 在**发起导航**那一刻才置真：
 * tabs.open 先把标签生在 about:blank、attach 完再发起真导航，出生那次提交发生在
 * 置真之前，冒领不了。
 *
 * 轮询兜底只兜事件看不见的两件事：压根不会提交的导航（链接变下载、目标被拒——什么
 * 事件都不会来，宽限 1.2s 后拿真正落到的 URL 与目的地比一次，不许 0ms 伪装成功），
 * 和本来就停在目的地的同文档空转（hash 目标走 navigatedWithinDocument 事件，以
 * sameDocument 到达；完全无变化的则靠 landsAt 收尾，见 verify_nav_landing 的来历）。
 */
function waitForArrival(tabId, tier, timeoutMs, expectedUrl, startedFlag) {
	const started = Date.now();
	if (tier === 'none') return Promise.resolve(true);
	return new Promise((resolve) => {
		let done = false;
		let committed = false;
		let sawLoading = false;
		const waiter = (kind, url) => {
			if (done) return;
			if (kind === 'commit') {
				if (!startedFlag.value) return; // 发起导航之前的提交不是这次导航的
				// about:blank 是 tabs.open 两步创建的出生落位——它迟到的提交冒领不了
				// 这次导航（除非目的地本来就是 about:blank）。真实 Chrome 在被顶掉的
				// 导航上通常不发提交事件，但「通常」不是判据。
				if (url === 'about:blank' && !landsAt(url, expectedUrl)) return;
				committed = true;
				if (tier === 'commit') finish(true);
				return;
			}
			if (kind === 'sameDocument') {
				// hash 跳转：请求的地址已经在文档栏里了，任何档位都算到达
				if (startedFlag.value) finish(true);
				return;
			}
			if (!committed) return; // dcl/load 不带 URL，旧文档的迟到事件不算数
			if (tier === 'domcontentloaded' && kind === 'domcontentloaded') finish(true);
			else if (tier === 'load' && kind === 'load') finish(true);
		};
		const finish = (ok) => {
			if (done) return;
			done = true;
			const set = arrivalWaiters.get(tabId);
			if (set !== undefined) {
				set.delete(waiter);
				if (set.size === 0) arrivalWaiters.delete(tabId);
			}
			resolve(ok);
		};
		let set = arrivalWaiters.get(tabId);
		if (set === undefined) { set = new Set(); arrivalWaiters.set(tabId, set); }
		set.add(waiter);
		const tick = async () => {
			if (done) return;
			const tab = await chrome.tabs.get(tabId).catch(() => null);
			if (tab) {
				if (tab.status === 'loading') sawLoading = true;
				else if (tab.status === 'complete' && startedFlag.value && !committed && !sawLoading) {
					if (Date.now() - started > 1200) return finish(landsAt(tab.url, expectedUrl));
				}
			}
			if (Date.now() - started >= timeoutMs) return finish(false);
			setTimeout(tick, 200);
		};
		void tick();
	});
}

/**
 * Await `promise`, but never longer than `ms`; resolve `fallback` on timeout or
 * rejection. CDP does not answer `Runtime.evaluate` while a navigation is stuck
 * before commit, so the post-navigation probes must not be able to outlive the
 * caller's budget (measured: an unbounded probe left `nav` unanswered for >40 s
 * while its own wait budget was 15 s).
 */
function withBudget(promise, ms, fallback) {
	return Promise.race([
		promise.catch(() => fallback),
		new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
	]);
}

/**
 * Post-wait probes share the command's own deadline (issue #21): the wait may
 * have consumed the whole budget, and the two probes used to add up to 4s
 * (error page: 6s) on top — past the bridge's `budget + 2s` margin, so the
 * caller got command_timeout/effectState=unknown instead of the loadPending
 * receipt that was ready. Returns 0 when there is no time left: skip the probe
 * (a missing readyState is honest; a misleading timeout is not).
 */
function probeBudget(deadline, cap = 2000) {
	const remaining = deadline - Date.now();
	return remaining <= 0 ? 0 : Math.min(cap, remaining);
}

/** 回执里的 `document.readyState`。探针与其它导航后探针一样带预算：提交前卡死的
 *  导航会让 CDP 闭嘴，不设上限的 await 会活过命令自己的超时。探测失败就不带这个
 *  字段——宁可少说也不猜。预算为 0（等待已用完命令死线）时直接跳过，不发 CDP。 */
async function probeReadyState(tabId, budgetMs = 2000) {
	if (budgetMs <= 0) return undefined;
	const value = await withBudget(withCDP(tabId, (send) => send('Runtime.evaluate', {
		expression: 'document.readyState', awaitPromise: false, returnByValue: true, userGesture: true,
	}).then((r) => String(r.result?.value ?? ''))), budgetMs, '');
	return value === '' ? undefined : value;
}

/** Refuse real input on a minimized window (0×0 viewport) — and nothing else.
 *  This path NEVER focuses or activates anything: CDP input reaches a background
 *  tab just as well as a foreground one, and silently raising the window on
 *  every click/keystroke interrupts the user mid-task (#25). A minimized window
 *  keeps its 0x0 viewport where real input cannot land — report that and let the
 *  agent restore it explicitly with browser_windows (focused:true restores
 *  without un-maximizing; state:'normal' would also un-maximize). */
async function assertWindowNotMinimized(tabId) {
	let win;
	try {
		const tab = await chrome.tabs.get(tabId);
		win = await chrome.windows.get(tab.windowId);
	} catch {
		return; // tab or window is closing; the command reports it downstream
	}
	if (win.state === 'minimized') {
		const err = new Error('browser window is minimized — real keyboard/mouse input cannot reach a 0x0 viewport. Restore it first: browser_windows action:"update" with windowId and focused:true (restores without un-maximizing), or ask the user.');
		err.code = 'window_minimized';
		throw err;
	}
}

/* ---------------------------------------------------------- debugger (CDP) — persistent attachment */

/**
 * Ensure a persistent debugger attachment on `tabId`. Attaches once on first
 * CDP call and holds the attachment until explicit detach or tab close.
 * The Chrome "is being controlled" banner stays visible until detach.
 */
async function ensureAttached(tabId) {
	if (attachedTabs.has(tabId)) return;
	await new Promise((resolve, reject) => {
		chrome.debugger.attach({ tabId }, '1.3', () => {
			const err = chrome.runtime.lastError;
			if (!err) { attachedTabs.add(tabId); resolve(); return; }
			if (/already attached/i.test(err.message)) {
				attachedTabs.add(tabId);
				resolve();
				return;
			}
			reject(new Error(`debugger attach failed: ${err.message} (DevTools 打开着这个页面? 先关掉)`));
		});
	});
	// Enable the domains whose events we consume (dialogs, navigation results,
	// console + network capture for the browser_console_log / browser_network_log tools).
	await dbgSend(tabId, 'Page.enable').catch(() => {});
	await dbgSend(tabId, 'Runtime.enable').catch(() => {});
	await dbgSend(tabId, 'Network.enable').catch(() => {});
	// Bump the per-attached-tab generation so in-flight network entries queued
	// against an old attachment are not surfaced as if they were current.
	tabBufferGenerations.set(tabId, (tabBufferGenerations.get(tabId) ?? 0) + 1);
}

/* Native dialog auto-answer: fires whenever the page opens alert/confirm/
 * prompt/beforeunload while a debugger is attached. Without an answer the
 * page's main thread stays blocked forever. */
chrome.debugger.onEvent.addListener((source, method, params) => {
	const tabId = source?.tabId;
	if (tabId === undefined) return;
	// 导航到达事件（#19 ②）：只有主框架的提交才算「这次导航的到达」，iframe 的提交
	// 与本次导航无关。等待器自己再按档位与 startedFlag 过滤，这里只做分发。
	if (method === 'Page.frameNavigated') {
		if (params.frame?.parentId === undefined) dispatchArrival(tabId, 'commit', params.frame?.url);
		return;
	}
	if (method === 'Page.navigatedWithinDocument') { dispatchArrival(tabId, 'sameDocument', params.url); return; }
	if (method === 'Page.domContentEventFired') { dispatchArrival(tabId, 'domcontentloaded'); return; }
	if (method === 'Page.loadEventFired') { dispatchArrival(tabId, 'load'); return; }
	if (method === 'Page.javascriptDialogOpening') {
		const entry = {
			tabId, type: params.type, message: params.message,
			defaultPrompt: params.defaultPrompt, answeredAs: dialogPolicy, t: Date.now(),
		};
		dialogLog.push(entry);
		if (dialogLog.length > 50) dialogLog.shift();
		if (dialogPolicy === 'manual') {
			// Left open on purpose: remember that this tab's renderer is now frozen, so the
			// next command can name the real cause instead of timing out mysteriously.
			openDialogs.add(tabId);
			return;
		}
		openDialogs.delete(tabId);
		chrome.debugger.sendCommand(
			{ tabId },
			'Page.handleJavaScriptDialog',
			{ accept: dialogPolicy === 'accept', promptText: params.defaultPrompt },
			() => void chrome.runtime.lastError,
		);
		return;
	}
	if (method === 'Page.javascriptDialogClosed') {
		// The user answered it in the browser (or the page navigated away). Forgetting
		// this would keep blaming a dialog for every later timeout on the tab.
		openDialogs.delete(tabId);
		return;
	}
	if (method === 'Runtime.consoleAPICalled') {
		// Skip the noisy "log-type:verbose / "time-start" pseudo entries.
		const level = (params.type || 'log').toLowerCase();
		if (level === 'verbose' || level === 'timeStart' || level === 'timeEnd') return;
		const text = (params.args || []).map(arg => arg.value !== undefined ? String(arg.value) : (arg.description || arg.type || '')).join(' ');
		let location;
		if (params.stackTrace && params.stackTrace.callFrames && params.stackTrace.callFrames[0]) {
			const f = params.stackTrace.callFrames[0];
			location = `${f.url || '<inline>'}:${f.lineNumber}`;
		}
		const entry = { tabId, level, text, t: params.timestamp ? Math.round(params.timestamp * 1000) : Date.now() };
		if (location) entry.location = location;
		const buf = consoleLog.get(tabId) || [];
		buf.push(entry);
		if (buf.length > 500) buf.shift();
		consoleLog.set(tabId, buf);
		return;
	}
	if (method === 'Network.requestWillBeSent') {
		// requestId from CDP; one per request. Key under the tab; the body is
		// capped at 64KB to keep the buffer from blowing up on large POSTs.
		const POST_LIMIT = 64 * 1024;
		const post = params.request.postData;
		const entry = {
			tabId,
			requestId: params.requestId,
			method: params.request.method,
			url: params.request.url,
			headers: params.request.headers,
			resourceType: params.type,
			postData: typeof post === 'string' && post.length > POST_LIMIT ? clipText(post, POST_LIMIT) + '…(truncated)' : typeof post === 'string' ? clipText(post, POST_LIMIT) : post,
			initiator: params.initiator && params.initiator.url,
			wallTime: params.wallTime,
		};
		let tabMap = networkLog.get(tabId);
		if (!tabMap) { tabMap = new Map(); networkLog.set(tabId, tabMap); }
		tabMap.set(params.requestId, entry);
		trimNetworkMap(tabMap);
		return;
	}
	if (method === 'Network.responseReceived') {
		const tabMap = networkLog.get(tabId);
		if (!tabMap) return;
		const entry = tabMap.get(params.requestId);
		if (!entry) return;
		entry.status = params.response.status;
		entry.statusText = params.response.statusText;
		entry.mimeType = params.response.mimeType;
		entry.responseHeaders = params.response.headers;
		return;
	}
	if (method === 'Network.loadingFinished') {
		const tabMap = networkLog.get(tabId);
		if (!tabMap) return;
		const entry = tabMap.get(params.requestId);
		if (!entry) return;
		entry.encodedDataLength = params.encodedDataLength;
		entry.finished = true;
		return;
	}
	if (method === 'Network.loadingFailed') {
		const tabMap = networkLog.get(tabId);
		if (!tabMap) return;
		const entry = tabMap.get(params.requestId);
		if (!entry) return;
		entry.failed = true;
		entry.errorText = params.errorText;
		entry.canceled = params.canceled;
		return;
	}
});

/** Cap a per-tab request map at 500 entries (LRU-by-insertion-order). */
function trimNetworkMap(tabMap) {
	if (tabMap.size <= 500) return;
	const overflow = tabMap.size - 500;
	const keys = tabMap.keys();
	for (let i = 0; i < overflow; i++) tabMap.delete(keys.next().value);
}

/** Drop every per-tab attachment artifact WITHOUT issuing a chrome.debugger
 *  call — safe to run from inside onDetach, where detaching again would be
 *  redundant. Deleting an unknown tabId is a no-op. */
function clearAttachment(tabId) {
	attachedTabs.delete(tabId);
	consoleLog.delete(tabId);
	networkLog.delete(tabId);
	tabBufferGenerations.delete(tabId);
}

function detachTab(tabId) {
	clearAttachment(tabId);
	chrome.debugger.detach({ tabId }, () => void chrome.runtime.lastError);
}

function detachAll() {
	for (const tabId of [...attachedTabs]) detachTab(tabId);
}

/* Clean up when a tab is closed (detaches automatically, but remove from set). */
chrome.tabs.onRemoved.addListener((tabId) => {
	clearAttachment(tabId);
});

/* Invalidate the attachment cache whenever the debugger detaches, for ANY
 * reason. The cache is the only thing standing between an unexpected detach
 * (DevTools opened on the tab, a chrome-extension:// page, a navigation race)
 * and a clean re-attach: ensureAttached() returns early on a cache hit, so a
 * stale entry makes every later command fail with "Debugger is not attached"
 * forever. tabs.onRemoved also calls clearAttachment, so tab closures are
 * covered twice — harmless, the operation is idempotent. */
chrome.debugger.onDetach.addListener((source) => {
	const tabId = source?.tabId;
	if (tabId === undefined) return;
	clearAttachment(tabId);
});

/* Chrome reports a lost CDP session with one of these wordings. The cache can
 * still say "attached" when the detach event was missed (service-worker
 * restart, a race with DevTools), so dbgSend treats them as a cache-invalidating
 * signal and lets withCDP transparently re-attach once.
 *
 * "Cannot access a chrome-extension:// URL" is deliberately NOT in this list.
 * It belongs to the ATTACH path, not the send path: the observed form on a real
 * machine is "debugger attach failed: Cannot access a chrome-extension:// URL of
 * different extension", raised by chrome.debugger.attach() for a sibling
 * extension's page. chrome.debugger.sendCommand() has not been seen to produce
 * it, and a restricted target refuses attach permanently rather than
 * transiently, so treating it as a lost session would only buy one doomed
 * re-attach before the same error surfaced anyway. */
const DETACHED_RE = /not attached|Detached while handling|Inspected target navigated or closed/i;

/**
 * Per-CDP-call deadline (v1.8.4).
 *
 * Most commands are single-shot reads or a short burst of input, so this only has to
 * be long enough for a heavy page to answer one call — far below the bridge's 60s
 * ceiling, which is what used to surface instead. `cmdWait` sets its own much tighter
 * per-attempt slice, so it does not depend on this value.
 */
const DBG_TIMEOUT_MS = 10_000;

/**
 * Deadline for a single heavy capture call (v1.8.11).
 *
 * v1.8.4 gave every CDP call a 10s deadline so a dialog-frozen renderer could not
 * drag a command into the bridge's 60s ceiling. That is right for interaction — a
 * page that will not answer an evaluate is stuck — but wrong for captures:
 * `Page.printToPDF`, a fullPage `Page.captureScreenshot` and
 * `Page.captureSnapshot` serialise the whole document, so their cost grows with
 * page size. Measured against a stubbed chrome.* on this repo: with the 10s
 * deadline all three reported `cdp_timeout` at 10006ms while the page was healthy
 * and merely slow.
 *
 * 45s deliberately stays under the bridge's 60s ceiling: this extension must be
 * the one to fail first, otherwise the caller sees the bridge's `command_timeout`
 * (effectState=unknown), which explains nothing about what went wrong.
 */
const DBG_CAPTURE_TIMEOUT_MS = 45_000;

/**
 * CDP methods whose cost grows with page size (v1.8.11).
 *
 * Deliberately method-keyed rather than command-keyed: `Page.captureScreenshot`
 * is reached from `screenshot`, `Page.captureSnapshot` from `archive`, and
 * `Accessibility.getFullAXTree` from `snapshot mode:"ax"` — but the thing that is
 * actually slow is the CDP call, not the command name. Keying on the method means
 * a future command that serialises a document inherits the right budget for free,
 * and no call site can forget to pass it.
 */
const CAPTURE_METHODS = new Set([
	'Page.printToPDF',
	'Page.captureScreenshot',
	'Page.captureSnapshot',
	'Accessibility.getFullAXTree',
]);

/** Default deadline for one CDP call: captures get the wide budget, the rest the tight one. */
function debugTimeoutFor(method) {
	return CAPTURE_METHODS.has(String(method)) ? DBG_CAPTURE_TIMEOUT_MS : DBG_TIMEOUT_MS;
}

/**
 * Tabs whose renderer currently has an **unanswered** native dialog (v1.8.4).
 * `policy:"manual"` deliberately leaves the dialog open, which freezes the renderer:
 * every subsequent `Runtime.evaluate` just queues. Knowing this lets a command fail
 * with the actual cause instead of a generic timeout.
 */
const openDialogs = new Set();

function dbgSend(tabId, method, params, timeoutMs = debugTimeoutFor(method)) {
	return new Promise((resolve, reject) => {
		let settled = false;
		// A renderer blocked by a native dialog never answers `Runtime.evaluate`, and
		// without this deadline the command hung until the bridge's own 60s ceiling —
		// reported as an opaque bridge timeout, indistinguishable from a dead link.
		//
		// The timer deliberately does NOT go through the detach path: a timeout must
		// never trigger withCDP's replay, because replaying a partially-applied command
		// fires its side effects twice (see the note on withCDP).
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			// Name the likely cause when we know it. A frozen renderer has exactly one
			// common cause here, and "answer the dialog" is actionable where "timed out"
			// is not.
			const blocked = openDialogs.has(tabId);
			const error = new Error(blocked
				? `${method} did not answer within ${timeoutMs}ms — an unanswered native dialog is blocking this tab's renderer (dialog policy "manual"). Run browser_dialog policy:"accept" (or "dismiss") to release it, then retry.`
				: `${method} did not answer within ${timeoutMs}ms`);
			error.code = 'cdp_timeout';
			reject(error);
		}, timeoutMs);
		chrome.debugger.sendCommand({ tabId }, method, params ?? {}, (res) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const err = chrome.runtime.lastError;
			if (!err) { resolve(res); return; }
			if (DETACHED_RE.test(err.message)) {
				// The cached entry is lying; drop it so the retry re-attaches.
				clearAttachment(tabId);
				const stale = new Error(`${method} failed: ${err.message}`);
				stale.code = 'cdp_detached';
				reject(stale);
				return;
			}
			reject(new Error(`${method} failed: ${err.message}`));
		});
	});
}

/** Persistent CDP: attaches (if not already) and holds. A command whose session
 *  was lost mid-flight re-attaches ONCE and replays — turning the old "detached
 *  means this tab is dead forever" behavior into a single transparent retry.
 *  A second failure propagates to the caller.
 *
 *  The replay is deliberately narrow: it happens ONLY when the first CDP call of
 *  the closure is the one that failed. Every later call means side effects have
 *  already landed on the page, so re-running the closure would fire them twice.
 *  That is not hypothetical — measured against a stubbed chrome.* on this repo,
 *  cmdClick's closure is evaluate(geometry) -> mouseMoved -> mousePressed ->
 *  mouseReleased, and replaying it after a detach on mouseReleased dispatched 6
 *  mouse events instead of 3, i.e. a second click reaching the page. cmdInput's
 *  mode:'type' is worse: each character is its own insertText, so a replay
 *  re-types part of the string. Single-shot read commands (browser_read,
 *  browser_snapshot) are idempotent and unaffected either way.
 *
 *  When the failure is NOT the first call the error is re-thrown untouched, and
 *  the caller re-issues the whole command. Semantically that is a NEW command,
 *  not a replay, which is the correct thing to ask of whoever wanted it. */
async function withCDP(tabId, fn) {
	let sends = 0;
	const call = (method, params) => { sends++; return dbgSend(tabId, method, params); };
	await ensureAttached(tabId);
	const started = sends;
	try {
		return await fn(call);
	} catch (error) {
		if (error?.code !== 'cdp_detached' || sends > started + 1) throw error;
		await ensureAttached(tabId);
		return fn(call);
	}
}

/* ------------------------------------------------------- command handlers */

async function cmdPing() {
	return { pong: true, t: Date.now(), version: EXT_VERSION };
}

/**
 * Return the recorded `Runtime.consoleAPICalled` entries for a tab. Filters
 * apply client-side so the model only sees the rows it asked for. `clear`
 * empties the buffer on the same call so the next call starts fresh; useful
 * for "give me the warnings that appeared after I clicked submit" without
 * earlier noise. `limit` defaults to 100, capped at 500.
 */
async function cmdConsoleLog(params) {
	const tab = await resolveTab(params.tabId);
	const limit = Math.min(500, Math.max(1, Number(params.limit) || 100));
	const levels = Array.isArray(params.levels) && params.levels.length > 0
		? new Set(params.levels.map((l) => String(l).toLowerCase()))
		: null;
	const pattern = typeof params.pattern === 'string' && params.pattern.length > 0
		? new RegExp(params.pattern, 'i')
		: null;
	const buf = consoleLog.get(tab.id) || [];
	const filtered = buf.filter((e) => {
		if (levels && !levels.has(e.level)) return false;
		if (pattern && !pattern.test(e.text || '')) return false;
		return true;
	});
	const tail = filtered.slice(-limit);
	if (params.clear === true) consoleLog.set(tab.id, []);
	return { tabId: tab.id, count: tail.length, total: filtered.length, entries: tail };
}

/**
 * Return merged request/response entries captured by `Network.*` events.
 * `includeStatic: true` surfaces images / fonts / stylesheets / scripts that
 * are filtered by default (they dominate the buffer in a typical page load).
 * `methodPattern` / `urlPattern` / `status` filter client-side.
 */
async function cmdNetworkLog(params) {
	const tab = await resolveTab(params.tabId);
	const tabMap = networkLog.get(tab.id);
	const all = tabMap ? [...tabMap.values()] : [];
	const includeStatic = params.includeStatic === true;
	const methodPattern = typeof params.methodPattern === 'string' && params.methodPattern.length > 0
		? new RegExp(params.methodPattern, 'i')
		: null;
	const urlPattern = typeof params.urlPattern === 'string' && params.urlPattern.length > 0
		? new RegExp(params.urlPattern, 'i')
		: null;
	const statusFilter = typeof params.status === 'string' && params.status.length > 0 ? params.status : null;
	const staticTypes = new Set(['Image', 'Font', 'Stylesheet', 'Script', 'Favicon', 'Manifest']);
	const filtered = all.filter((e) => {
		if (!includeStatic && staticTypes.has(e.resourceType)) return false;
		if (methodPattern && !methodPattern.test(e.method || '')) return false;
		if (urlPattern && !urlPattern.test(e.url || '')) return false;
		if (statusFilter) {
			if (e.failed) {
				if (!/^f/i.test(statusFilter)) return false;
			} else if (e.status === undefined) {
				if (!/^p/i.test(statusFilter)) return false; // pending
			} else if (statusFilter === '2xx' && (e.status < 200 || e.status >= 300)) return false;
			else if (statusFilter === '3xx' && (e.status < 300 || e.status >= 400)) return false;
			else if (statusFilter === '4xx' && (e.status < 400 || e.status >= 500)) return false;
			else if (statusFilter === '5xx' && (e.status < 500 || e.status >= 600)) return false;
		}
		return true;
	});
	filtered.sort((a, b) => (a.wallTime || 0) - (b.wallTime || 0));
	const limit = Math.min(1000, Math.max(1, Number(params.limit) || 200));
	const out = filtered.slice(-limit).map((e) => {
		const { requestId: _id, tabId: _t, ...rest } = e;
		return rest;
	});
	if (params.clear === true) networkLog.set(tab.id, new Map());
	return { tabId: tab.id, count: out.length, total: filtered.length, requests: out };
}

async function cmdNetworkClear(params) {
	const tab = await resolveTab(params.tabId);
	networkLog.set(tab.id, new Map());
	return { tabId: tab.id, cleared: true };
}

/**
 * `Page.printToPDF` returns base64-encoded PDF. The extension's MV3 SW cannot
 * write to absolute paths on the host; the bridge decodes the base64 to a
 * `path` the caller supplies (or to `<shotsDir>/<tabId>-<t>.pdf` when no path
 * is given). The result echoes the saved path + size so callers can hand it
 * off to a reader tool.
 */
async function cmdPdf(params) {
	const tab = await resolveTab(params.tabId);
	return withCDP(tab.id, async (send) => {
		const cdpParams = {
			printBackground: params.printBackground !== false,
			landscape: params.landscape === true,
			...(typeof params.paperWidth === 'number' ? { paperWidth: params.paperWidth } : {}),
			...(typeof params.paperHeight === 'number' ? { paperHeight: params.paperHeight } : {}),
			...(typeof params.scale === 'number' ? { scale: params.scale } : {}),
			...(params.pageRanges ? { pageRanges: String(params.pageRanges) } : {}),
		};
		const res = await send('Page.printToPDF', cdpParams);
		if (!res || !res.data) throw new Error('Page.printToPDF returned no data');
		return { tabId: tab.id, base64: res.data };
	});
}

/**
 * Page.captureSnapshot(MHTML) returns the whole document — text, images,
 * styles — inline as one multipart string. Like pdf/screenshot the MV3 SW
 * cannot write host files; hand the raw MHTML to the bridge, which saves it
 * under shotsDir (or an absolute `path`). An archive is a snapshot, not a
 * live page: scripts inside it do not run when it is opened later.
 */
async function cmdArchive(params) {
	const tab = await resolveTab(params.tabId);
	return withCDP(tab.id, async (send) => {
		const res = await send('Page.captureSnapshot', { format: 'mhtml' });
		if (!res || !res.data) throw new Error('Page.captureSnapshot returned no data');
		return { tabId: tab.id, mhtml: res.data };
	});
}

/**
 * Apply `Emulation.setDeviceMetricsOverride` + `setUserAgentOverride` +
 * `setTouchEmulationEnabled` to switch how the page renders. Presets cover
 * the common shapes (desktop / iphone / ipad / pixel); a custom object
 * overrides any field. Restoring back to desktop is `device:"reset"` so
 * the agent can clean up after itself.
 */
/**
 * 弱网/CPU 节流（v1.7.1）。数值是这一版自己定的（对齐 DevTools/Lighthouse 的
 * 数量级，不冒充它们——那两个的数值随 Chrome 版本漂），写进工具描述让模型知道
 * 自己在测什么。吞吐单位是 CDP 的字节/秒。节流挂在 debugger 会话上：detach 即失效。
 */
const NETWORK_PRESETS = {
	slow3g: { latency: 400, downloadThroughput: 51_200, uploadThroughput: 51_200 },
	fast3g: { latency: 150, downloadThroughput: 204_800, uploadThroughput: 96_000 },
	offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
};

async function cmdEmulate(params) {
	const tab = await resolveTab(params.tabId);
	const preset = params.device && params.device !== 'reset' ? PRESETS[String(params.device).toLowerCase()] : null;
	if (params.device && params.device !== 'reset' && !preset && typeof params.device === 'string') {
		throw new Error(`unknown device preset "${params.device}". Use one of: ${Object.keys(PRESETS).join(', ')}, reset, or pass width/height fields directly.`);
	}
	let network;
	if (params.network !== undefined) {
		const name = String(params.network);
		if (name === 'reset') network = { name: 'reset' };
		else if (!NETWORK_PRESETS[name]) {
			throw new Error(`unknown network preset "${params.network}". Use one of: ${Object.keys(NETWORK_PRESETS).join(', ')}, reset.`);
		} else network = { name, ...NETWORK_PRESETS[name] };
	}
	let cpuRate;
	if (params.cpuThrottlingRate !== undefined) {
		cpuRate = Number(params.cpuThrottlingRate);
		if (!Number.isFinite(cpuRate) || cpuRate < 1 || cpuRate > 20) {
			throw new Error(`params.cpuThrottlingRate must be a number between 1 (no throttle) and 20 — got ${JSON.stringify(params.cpuThrottlingRate)}`);
		}
	}
	const width = Number(params.width ?? (preset && preset.width) ?? 0);
	const height = Number(params.height ?? (preset && preset.height) ?? 0);
	const deviceScaleFactor = Number(params.deviceScaleFactor ?? (preset && preset.deviceScaleFactor) ?? 1);
	const isMobile = params.isMobile ?? (preset && preset.isMobile) ?? false;
	const hasTouch = params.hasTouch ?? (preset && preset.hasTouch) ?? false;
	const userAgent = params.userAgent || (preset && preset.userAgent) || undefined;
	return withCDP(tab.id, async (send) => {
		if (params.device === 'reset') {
			await send('Emulation.clearDeviceMetricsOverride').catch(() => {});
			await send('Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {});
			await send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
			// reset 是「全部还原」，不只设备形状：网络与 CPU 节流也一起清，
			// 否则模型以为恢复了真实环境，页面其实还在慢速网上爬。
			await send('Network.emulateNetworkConditions', {
				offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
			}).catch(() => {});
			await send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
			return { tabId: tab.id, reset: true, network: 'reset', cpuThrottlingRate: 1 };
		}
		if (network) {
			// 网络域要 enable 才收 emulateNetworkConditions（网络日志的 enable 是同
			// 一个域，重复 enable 无害）。
			await send('Network.enable').catch(() => {});
			const applied = network.name === 'reset'
				? { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }
				: {
					offline: Boolean(network.offline),
					latency: network.latency,
					downloadThroughput: network.downloadThroughput,
					uploadThroughput: network.uploadThroughput,
				};
			await send('Network.emulateNetworkConditions', applied)
				.catch((e) => { throw new Error(`Network.emulateNetworkConditions failed: ${e.message}`); });
		}
		if (cpuRate !== undefined) {
			await send('Emulation.setCPUThrottlingRate', { rate: cpuRate })
				.catch((e) => { throw new Error(`Emulation.setCPUThrottlingRate failed: ${e.message}`); });
		}
		if (width > 0 && height > 0) {
			await send('Emulation.setDeviceMetricsOverride', {
				width, height, deviceScaleFactor, mobile: isMobile,
			}).catch((e) => { throw new Error(`setDeviceMetricsOverride failed: ${e.message}`); });
		}
		if (userAgent) {
			await send('Emulation.setUserAgentOverride', { userAgent }).catch(() => {});
		}
		await send('Emulation.setTouchEmulationEnabled', { enabled: hasTouch }).catch(() => {});
		return {
			tabId: tab.id,
			width, height, deviceScaleFactor, isMobile, hasTouch,
			userAgent: userAgent || null,
			// 回执报**这次生效**的节流：模型只看这句话，看不见 params。
			...(network ? {
				network: network.name,
				latency: network.name === 'reset' ? 0 : network.latency,
				downloadThroughput: network.name === 'reset' ? -1 : network.downloadThroughput,
				uploadThroughput: network.name === 'reset' ? -1 : network.uploadThroughput,
			} : {}),
			...(cpuRate !== undefined ? { cpuThrottlingRate: cpuRate } : {}),
		};
	});
}

const PRESETS = {
	desktop: { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false, userAgent: '' },
	'mobile-iphone-13': { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1' },
	'mobile-pixel-7': { width: 412, height: 915, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Mobile Safari/537.36' },
	'tablet-ipad': { width: 768, height: 1024, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1' },
};

/**
 * CDP 透传（v1.7.2，扩展驱动层定型）：把 `{method, params}` 原样发给该标签页
 * 已附着的调试会话、原样返回结果。这是**内部原语**——不注册成模型工具；之后
 * 拖拽/画面流/iframe/mock 等路线图项全部由插件基于它实现，扩展不再因 CDP 类
 * 功能发版。它的原始能力不大于已有的 `eval`（页面内任意 JS），闸门照旧：
 * 写命令、不进只读白名单、接管中止态与硬锁都在入口拦。诚实口径：透传返回
 * CDP 原始载荷，回执整形是插件侧的职责。
 */
async function cmdCdp(params) {
	if (!params.method || typeof params.method !== 'string') throw new Error('params.method is required');
	if (!/^[A-Z][A-Za-z]+\.[A-Za-z]+$/.test(params.method)) throw new Error(`params.method must look like "Domain.method" — got ${JSON.stringify(params.method)}`);
	const tab = await resolveTab(params.tabId);
	return withCDP(tab.id, (send) => send(params.method, params.params ?? {}));
}

async function cmdBrowserInfo() {
	return { client: 'dsh-browser-extension', version: EXT_VERSION, browser: helloInfo };
}

/**
 * 性能指标（v1.7.1）：页面有多重、脚本跑了多久，数字说话。只读——重试只是
 * 再读一遍计数器，没有额外损害。指标名是 CDP 固定的那批，插件 schema 按名字
 * 封口，所以这里**只透传已知名字**：CDP 将来新增的指标不会打穿封闭 schema。
 */
const METRIC_NAMES = ['Timestamp', 'Documents', 'Frames', 'JSEventListeners', 'Nodes', 'LayoutCount', 'RecalcStyleCount', 'LayoutDuration', 'RecalcStyleDuration', 'ScriptDuration', 'TaskDuration', 'JSHeapUsedSize', 'JSHeapTotalSize'];

async function cmdMetrics(params) {
	const tab = await resolveTab(params.tabId);
	return withCDP(tab.id, async (send) => {
		await send('Performance.enable').catch(() => {});
		const res = await send('Performance.getMetrics')
			.catch((e) => { throw new Error(`Performance.getMetrics failed: ${e.message}`); });
		// 与 pdf/archive 同一条诚实线：没有数据要说出来，不回一个空对象装成功。
		if (!res || !Array.isArray(res.metrics)) throw new Error('Performance.getMetrics returned no metrics');
		const metrics = {};
		for (const m of res.metrics) {
			if (m && typeof m.name === 'string' && METRIC_NAMES.includes(m.name)) {
				const value = Number(m.value);
				if (Number.isFinite(value)) metrics[m.name] = value;
			}
		}
		return { tabId: tab.id, metrics };
	});
}

async function cmdTabsList() {
	const tabs = await chrome.tabs.query({});
	// Compact shape (id/url/active/title only): the bridge serializes this
	// straight into a tool result and wide shapes were truncating mid-JSON.
	return {
		count: tabs.length,
		activeTabId: tabs.find((t) => t.active)?.id,
		tabs: tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active })),
	};
}

/* ------------------------------------------------------ agent tab grouping */

/**
 * Tabs the agent opens get collected into one labelled, coloured group per
 * window, so a human can see at a glance which tabs a machine is driving and
 * sweep them away afterwards. Grouping straight after `tabs.create` races
 * Chrome's own tab bookkeeping, hence the short backoff.
 */
const AGENT_GROUP_TITLE = 'DSH';
const AGENT_GROUP_COLOR = 'blue';
const GROUP_RETRY_DELAYS_MS = [50, 150, 400];

/** windowId -> groupId, rebuilt from the title after a service-worker restart. */
const agentGroupsByWindow = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tabGroupsAvailable() {
	return typeof chrome.tabGroups?.update === 'function' && typeof chrome.tabs?.group === 'function';
}

async function findAgentGroup(windowId) {
	const cached = agentGroupsByWindow.get(windowId);
	if (cached !== undefined) {
		// A cached id goes stale when the user ungroups it or closes its last tab.
		const live = await chrome.tabGroups.get(cached).catch(() => null);
		if (live !== null) return cached;
		agentGroupsByWindow.delete(windowId);
	}
	const titled = await chrome.tabGroups.query({ title: AGENT_GROUP_TITLE, windowId }).catch(() => []);
	const found = titled[0]?.id;
	if (found !== undefined) agentGroupsByWindow.set(windowId, found);
	return found;
}

/** Put one tab in the window's agent group, creating the group if needed. */
async function addToAgentGroup(tabId) {
	if (!tabGroupsAvailable()) {
		return { grouped: false, reason: 'tabGroups API 不可用（需 Chrome ≥ 89 且已授予 tabGroups 权限）' };
	}
	let lastError = 'unknown';
	for (let attempt = 0; attempt <= GROUP_RETRY_DELAYS_MS.length; attempt += 1) {
		const tab = await chrome.tabs.get(tabId).catch(() => null);
		if (tab === null || tab.windowId === undefined) return { grouped: false, reason: '标签页已不存在' };
		try {
			const existing = await findAgentGroup(tab.windowId);
			if (existing !== undefined) {
				await chrome.tabs.group({ tabIds: [tabId], groupId: existing });
				return { grouped: true, groupId: existing, created: false };
			}
			const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
			await chrome.tabGroups.update(groupId, { title: AGENT_GROUP_TITLE, color: AGENT_GROUP_COLOR });
			agentGroupsByWindow.set(tab.windowId, groupId);
			return { grouped: true, groupId, created: true };
		} catch (error) {
			lastError = error?.message ?? String(error);
			agentGroupsByWindow.delete(tab.windowId);
			const wait = GROUP_RETRY_DELAYS_MS[attempt];
			if (wait === undefined) break;
			await sleep(wait);
		}
	}
	return { grouped: false, reason: lastError };
}

/** Release every agent group (one window, or all) back to plain tabs. */
async function dissolveAgentGroups(windowId) {
	if (!tabGroupsAvailable()) return { ungrouped: 0, groups: 0, reason: 'tabGroups API 不可用' };
	const wanted = windowId === undefined
		? { title: AGENT_GROUP_TITLE }
		: { title: AGENT_GROUP_TITLE, windowId: Number(windowId) };
	const groups = await chrome.tabGroups.query(wanted).catch(() => []);
	let ungrouped = 0;
	for (const group of groups) {
		const tabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
		const ids = tabs.map((t) => t.id).filter((id) => id !== undefined);
		if (ids.length === 0) continue;
		try {
			await chrome.tabs.ungroup(ids);
			ungrouped += ids.length;
		} catch { /* 用户可能已经手动拆开了 */ }
	}
	agentGroupsByWindow.clear();
	return { ungrouped, groups: groups.length };
}

/* ---------------------------------------------------------- windows —— 窗口控制 */

/** 窗口回执的公共形状：几何字段只在 Chrome 真的给了数值时才带上。 */
function windowReceipt(w) {
	if (!w) return undefined;
	return {
		id: w.id, focused: !!w.focused, type: w.type, incognito: !!w.incognito,
		state: w.state, alwaysOnTop: !!w.alwaysOnTop,
		...(typeof w.left === 'number' ? { left: w.left, top: w.top, width: w.width, height: w.height } : {}),
	};
}

async function cmdWindowsList() {
	const wins = await chrome.windows.getAll({ populate: false });
	const tabs = await chrome.tabs.query({});
	const byWin = new Map();
	for (const t of tabs) {
		if (t.windowId === undefined) continue;
		if (!byWin.has(t.windowId)) byWin.set(t.windowId, []);
		byWin.get(t.windowId).push(t.id);
	}
	return {
		windows: wins.map((w) => ({
			...windowReceipt(w),
			tabIds: byWin.get(w.id) ?? [],
			tabCount: byWin.get(w.id)?.length ?? 0,
		})),
	};
}

const WINDOW_STATES = new Set(['normal', 'minimized', 'maximized', 'fullscreen']);

function windowStateOf(params) {
	if (params.state === undefined) return undefined;
	if (!WINDOW_STATES.has(params.state)) {
		throw new Error(`params.state must be one of normal, minimized, maximized, fullscreen — got "${params.state}"`);
	}
	return params.state;
}

async function cmdWindowsOpen(params) {
	const createProps = {};
	if (typeof params.url === 'string' && params.url.length > 0) createProps.url = params.url;
	else if (Array.isArray(params.url)) {
		const urls = params.url.map(String).filter((u) => u.length > 0);
		if (urls.length > 0) createProps.url = urls;
	}
	for (const k of ['left', 'top', 'width', 'height']) {
		if (typeof params[k] === 'number') createProps[k] = Math.round(params[k]);
	}
	if (params.focused !== undefined) createProps.focused = Boolean(params.focused);
	const state = windowStateOf(params);
	if (state !== undefined) createProps.state = state;
	// 未给扩展开隐身权限时 Chrome 自己会拒——错误原样上报，不假装开了普通窗
	if (params.incognito === true) createProps.incognito = true;
	const win = await chrome.windows.create(createProps);
	const tabs = await chrome.tabs.query({ windowId: win.id });
	return { ...windowReceipt(win), tabIds: tabs.map((t) => t.id), tabCount: tabs.length };
}

async function cmdWindowsUpdate(params) {
	if (params.windowId === undefined) throw new Error('params.windowId is required');
	const props = {};
	const state = windowStateOf(params);
	if (state !== undefined) props.state = state;
	for (const k of ['left', 'top', 'width', 'height']) {
		if (typeof params[k] === 'number') props[k] = Math.round(params[k]);
	}
	if (params.focused !== undefined) props.focused = Boolean(params.focused);
	if (params.alwaysOnTop !== undefined) props.alwaysOnTop = Boolean(params.alwaysOnTop);
	if (params.drawAttention === true) props.drawAttention = true;
	if (Object.keys(props).length === 0) {
		throw new Error('nothing to update: pass state, left/top/width/height, focused, alwaysOnTop or drawAttention');
	}
	const win = await chrome.windows.update(Number(params.windowId), props);
	// 回执带的是 Chrome 给出的**实际**结果——超界几何会被钳到屏幕，请求值不是回执。
	return windowReceipt(win);
}

async function cmdWindowsClose(params) {
	if (params.windowId === undefined) throw new Error('params.windowId is required');
	const winId = Number(params.windowId);
	// tabs.closeMany 同一条诚实线：关之前问一次在不在，关之后再问一次真的没了。
	// windows.remove 对不存在的窗口是抛错——把「已经没了」拆成幂等成功，重试才安全。
	try { await chrome.windows.get(winId); }
	catch { return { windowId: winId, closed: false, alreadyGone: true }; }
	try {
		await chrome.windows.remove(winId);
	} catch (error) {
		throw new Error(`windows.remove failed: ${failureText(error)}`);
	}
	let gone = false;
	try { await chrome.windows.get(winId); } catch { gone = true; }
	if (!gone) throw new Error(`windows.remove resolved but window ${winId} still exists`);
	return { windowId: winId, closed: true, alreadyGone: false };
}

async function cmdWindowsMoveTab(params) {
	if (params.windowId === undefined) throw new Error('params.windowId is required');
	const raw = Array.isArray(params.tabIds) ? params.tabIds : (params.tabId !== undefined ? [params.tabId] : []);
	const ids = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
	if (ids.length === 0) throw new Error('params.tabId or params.tabIds must name at least one tab');
	const winId = Number(params.windowId);
	// 预检查目标窗口：把「窗口没了」说清楚，而不是丢一句裸的 move failed
	try { await chrome.windows.get(winId); }
	catch { throw new Error(`no window with id ${winId}`); }
	const moveProps = { windowId: winId };
	if (params.index !== undefined) moveProps.index = Math.max(0, Math.round(Number(params.index) || 0));
	const moved = [];
	const failed = [];
	for (const id of ids) {
		try {
			const tab = await chrome.tabs.move(id, moveProps);
			moved.push({ tabId: id, windowId: tab.windowId, index: tab.index });
		} catch (error) {
			failed.push({ tabId: id, error: failureText(error) });
		}
	}
	return { windowId: winId, moved, failed };
}

async function cmdTabGroup(params) {
	if (params?.tabId === undefined) throw new Error('params.tabId is required');
	const result = await addToAgentGroup(Number(params.tabId));
	if (result.grouped !== true) throw new Error(`group failed: ${result.reason}`);
	return { tabId: Number(params.tabId), ...result };
}

async function cmdTabUngroup(params) {
	return dissolveAgentGroups(params?.windowId);
}

async function cmdTabsOpen(params) {
	if (!params.url) throw new Error('params.url is required');
	const tier = navTierOf(params);
	const budget = navBudgetOf(params, tier);
	// 两步创建：先把标签生在 about:blank、attach 完、布好等待器，再发起真正的导航。
	// 直接 create(url) 的话新标签立刻开始加载，快页会在 attach 完成前就提交——
	// commit 事件没了，事件驱动在 tabs.open 上就瞎了。出生那次提交发生在 startedFlag
	// 置真之前，也冒领不了。
	const created = await chrome.tabs.create({
		url: 'about:blank',
		active: params.active !== undefined ? Boolean(params.active) : true,
	});
	const started = Date.now();
	// Post-wait work must finish inside the caller's budget (issue #21).
	const deadline = started + budget;
	const startedFlag = { value: false };
	let settling = Promise.resolve(true);
	if (tier !== 'none') {
		await ensureAttached(created.id);
		settling = waitForArrival(created.id, tier, budget, params.url, startedFlag);
	}
	const updating = chrome.tabs.update(created.id, { url: params.url });
	startedFlag.value = true;
	await updating;
	const settled = await settling;
	const waitedMs = Date.now() - started;
	const fresh = await chrome.tabs.get(created.id).catch(() => null);
	// A pending navigation is not visible in `url` (a tab that has not committed
	// anything yet reports an empty url); `pendingUrl` is where it is heading.
	const pendingUrl = fresh?.pendingUrl && fresh.pendingUrl !== fresh.url ? fresh.pendingUrl : undefined;
	const readyState = tier === 'none' ? undefined : await probeReadyState(created.id, probeBudget(deadline));
	// 归组失败不该让「打开标签」这件事失败，只把结果带回去。
	const group = params.group === false ? { grouped: false, reason: 'group:false' } : await addToAgentGroup(created.id);
	return {
		tabId: created.id,
		url: fresh?.url,
		title: fresh?.title,
		...(pendingUrl === undefined ? {} : { pendingUrl }),
		...(settled === true ? {} : { loadPending: true }),
		waitUntil: tier,
		waitedMs,
		...(readyState === undefined ? {} : { readyState }),
		...group,
	};
}

/** 这个 id 现在还在不在。关闭前先问一次，是为了不让「已经没了」把整批连坐。 */
async function tabStillThere(tabId) {
	try {
		await chrome.tabs.get(tabId);
		return true;
	} catch {
		return false;
	}
}

/**
 * 一句给人/模型看的失败文案。跨 realm 抛来的 Error（`instanceof Error` 为假，
 * 例如从注入上下文或 chrome API 代理里冒出来的）也要认出它的 `message`，
 * 否则文案会变成 `Error: <原因>` 这种带前缀的二手货。
 */
function failureText(error) {
	if (error instanceof Error) return error.message;
	if (error !== null && typeof error === 'object' && 'message' in error) return String(error.message);
	return String(error);
}

/**
 * 关闭一个或多个标签页，并把**每个 id** 的去向报清楚。
 *
 * 为什么不允许「第一个失败就抛出」：关标签是有副作用的写操作，前面的 id 可能
 * 已经真的关掉了。只回一句错误，模型会以为什么都没发生，然后重放整批；而
 * `effectState` 那套（errors.ts）对写操作的底线正是「不许把已发生的副作用藏起来」。
 * 所以这里收齐 `closed` / `alreadyGone` / `failed`，并且**不猜**：调用
 * `chrome.tabs.remove` 之后逐个复查，还在的才算 failed。
 *
 * `alreadyGone` 是幂等成功，不是错误 —— 这样重试是安全的。
 */
async function cmdTabsCloseMany(params) {
	const raw = Array.isArray(params.tabIds) ? params.tabIds : [];
	const ids = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
	if (ids.length === 0) throw new Error('params.tabIds must be a non-empty array of tab ids');
	const present = [];
	const alreadyGone = [];
	for (const id of ids) (await tabStillThere(id)) ? present.push(id) : alreadyGone.push(id);
	let report = null;
	if (present.length > 0) {
		try {
			// 一次调用、数组形态：一批标签在链路上是一条命令、一份超时预算。
			for (const id of present) await clearBeforeUnload(id);
			await chrome.tabs.remove(present);
		} catch (error) {
			report = failureText(error);
		}
	}
	const closed = [];
	const failed = [];
	for (const id of present) {
		if (await tabStillThere(id)) failed.push({ tabId: id, error: report ?? 'tabs.remove resolved but the tab is still open' });
		else closed.push(id);
	}
	return { requested: ids.length, closed, alreadyGone, failed };
}

async function cmdTabsClose(params) {
	if (params.tabId === undefined) throw new Error('params.tabId is required');
	return cmdTabsCloseMany({ tabIds: [Number(params.tabId)] });
}

async function cmdTabsActivate(params) {
	if (params.tabId === undefined) throw new Error('params.tabId is required');
	await chrome.tabs.update(Number(params.tabId), { active: true });
	return { activated: Number(params.tabId) };
}

/**
 * Read where `Page.getNavigationHistory` says the neighboring history entry goes.
 * Three outcomes, deliberately distinct:
 *   - a URL string: we know the destination, arrival can be judged against it;
 *   - `null`: the history read succeeded and says there IS no entry that way —
 *     fire nothing and say so, instead of waiting a grace period for nothing;
 *   - `undefined`: the read failed (CDP busy / detached) — degrade to
 *     "any commit counts" rather than pretending to know the destination.
 */
async function historyNeighborUrl(tabId, direction) {
	try {
		const hist = await withCDP(tabId, (send) => send('Page.getNavigationHistory'));
		const idx = Number(hist?.currentIndex);
		const entries = Array.isArray(hist?.entries) ? hist.entries : [];
		const next = direction === 'back' ? idx - 1 : idx + 1;
		if (!Number.isInteger(idx) || next < 0 || next >= entries.length) return null;
		const url = entries[next]?.url;
		return typeof url === 'string' && url.length > 0 ? url : null;
	} catch {
		return undefined;
	}
}

/**
 * History navigation (tabs.back / tabs.forward). Same arrival machinery as
 * `nav` — `Page.frameNavigated` is the commit judge, hash-only history jumps
 * arrive via `navigatedWithinDocument`, and bfcache restores that skip visible
 * loading are still caught by the landsAt grace check because the destination
 * URL comes from the history read, not from guesswork.
 *
 * Retrying a timeout can jump TWO entries (the first back already landed) —
 * this is a write command in errors.ts, same family as `nav`.
 */
async function cmdTabsHistory(params, direction) {
	const tab = await resolveTab(params.tabId);
	const tier = navTierOf(params);
	const budget = navBudgetOf(params, tier);
	const started = Date.now();
	const urlBefore = tab.url;
	if (tier === 'none') {
		if (direction === 'back') await chrome.tabs.goBack(tab.id);
		else await chrome.tabs.goForward(tab.id);
		const fresh = await chrome.tabs.get(tab.id).catch(() => null);
		const pendingUrl = fresh?.pendingUrl && fresh.pendingUrl !== fresh?.url ? fresh.pendingUrl : undefined;
		return {
			tabId: tab.id, action: direction,
			url: fresh?.url ?? urlBefore,
			title: fresh?.title,
			...(pendingUrl === undefined ? {} : { pendingUrl }),
			waitUntil: tier, waitedMs: Date.now() - started,
		};
	}
	await ensureAttached(tab.id);
	const targetUrl = await historyNeighborUrl(tab.id, direction);
	if (targetUrl === null) {
		return {
			tabId: tab.id, action: direction,
			url: urlBefore, title: tab.title,
			unchanged: true, reason: `no history entry to go ${direction} to (already at the ${direction === 'back' ? 'oldest' : 'newest'} entry)`,
			waitUntil: tier, waitedMs: Date.now() - started,
		};
	}
	const startedFlag = { value: false };
	const settling = waitForArrival(tab.id, tier, budget, targetUrl ?? '', startedFlag);
	await clearBeforeUnload(tab.id, probeBudget(started + budget, 1000));
	if (direction === 'back') await chrome.tabs.goBack(tab.id);
	else await chrome.tabs.goForward(tab.id);
	startedFlag.value = true;
	const settled = await settling;
	const waitedMs = Date.now() - started;
	const fresh = await chrome.tabs.get(tab.id).catch(() => null);
	const pendingUrl = fresh?.pendingUrl && fresh.pendingUrl !== fresh?.url ? fresh.pendingUrl : undefined;
	return {
		tabId: tab.id, action: direction,
		url: fresh?.url ?? urlBefore,
		title: fresh?.title,
		...(targetUrl !== undefined ? { targetUrl } : {}),
		...(targetUrl === undefined ? { historyUnknown: true } : {}),
		...(pendingUrl === undefined ? {} : { pendingUrl }),
		// 没等到到达不许装成功；「什么都没发生」（历史边界、读不到历史时的原地不动）
		// 也不是 pending——unchanged 把这两种「没动」和「还在路上」分开。
		...(settled !== true ? { loadPending: true } : {}),
		waitUntil: tier, waitedMs,
	};
}

async function cmdTabsBack(params) {
	return cmdTabsHistory(params, 'back');
}

async function cmdTabsForward(params) {
	return cmdTabsHistory(params, 'forward');
}

async function cmdNav(params) {
	if (!params.url) throw new Error('params.url is required');
	const tab = await resolveTab(params.tabId);
	const tier = navTierOf(params);
	const budget = navBudgetOf(params, tier);
	const started = Date.now();
	// Post-wait probes share this deadline (issue #21): wait + probes must fit
	// inside the bridge's budget + 2s margin, or the caller sees a timeout
	// instead of the loadPending receipt.
	const deadline = started + budget;
	// Arm the waiter BEFORE triggering the navigation — the order decides the
	// answer. 事件驱动依赖 debugger 附着：ensureAttached 先落位（Page.enable 在里面
	// 已经开了），frameNavigated 才到得了。startedFlag 在**发起**导航那一刻置真，
	// 之前的提交（不存在，但防御性留闸）冒领不了。
	const startedFlag = { value: false };
	let settling = Promise.resolve(true);
	if (tier !== 'none') {
		await ensureAttached(tab.id);
		settling = waitForArrival(tab.id, tier, budget, params.url, startedFlag);
		// `waitUntil:'none'` promises zero debugger attach, so the beforeunload
		// hook is only cleared on tiers that already attach (#25). The clear gets
		// what's left of the command deadline so a stuck renderer cannot extend it.
		await clearBeforeUnload(tab.id, probeBudget(deadline, 1000));
	}
	const updating = chrome.tabs.update(tab.id, { url: params.url });
	startedFlag.value = true;
	await updating;
	const settled = await settling;
	const waitedMs = Date.now() - started;
	const fresh = await chrome.tabs.get(tab.id).catch(() => null);
	// waitUntil:'none' = 发起后立刻回报，不做任何到达判定（连错误页探针都不跑——
	// 此刻评估的还是旧文档，跑了只会撒谎）；要不要等内容由调用方用 browser_wait 接管。
	if (tier === 'none') {
		const pendingUrl = fresh?.pendingUrl && fresh.pendingUrl !== fresh?.url ? fresh.pendingUrl : undefined;
		return {
			tabId: tab.id,
			url: fresh?.url ?? params.url,
			title: fresh?.title,
			...(pendingUrl === undefined ? {} : { pendingUrl }),
			waitUntil: tier,
			waitedMs,
		};
	}
	// Chrome lands dead navigations on an internal error page, but tabs.get()
	// keeps reporting the ORIGINAL url — only in-page location.href reveals
	// chrome-error://. Probe it so callers can react structurally. Both probes
	// are budgeted: CDP stays silent while a navigation is stuck before commit,
	// and an unbounded await there outlives the command's own timeout.
	const landedBudget = probeBudget(deadline);
	// One round trip for both facts (issue #39). The URL alone cannot tell a caller the
	// difference between "the site answered 200" and "the server answered 401 and the
	// viewer is an error document" — both settle normally and both report a URL. The
	// main document's HTTP status lives in Navigation Timing (`responseStatus`, Chrome
	// 109+), which is page state, so it needs no extra request and no Network domain.
	const landedInfo = landedBudget <= 0 ? null : await withBudget(withCDP(tab.id, (send) => send('Runtime.evaluate', {
		expression: `(() => {
			const nav = performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
			const status = nav && typeof nav.responseStatus === 'number' ? nav.responseStatus : 0;
			return { href: location.href, status };
		})()`,
		awaitPromise: false, returnByValue: true, userGesture: true,
	}).then((r) => r.result?.value ?? null)), landedBudget, null);
	const landedUrl = typeof landedInfo?.href === 'string' ? landedInfo.href : '';
	// 0 means "this document did not report one" (file:, about:, some cached/bfcache
	// cases). Absent is honest; a fabricated 200 would be the bug we are fixing.
	const httpStatus = Number.isInteger(landedInfo?.status) && landedInfo.status > 0 ? landedInfo.status : undefined;
	let siteUnreachable;
	if (/^chrome-error:/.test(landedUrl)) {
		const errBudget = probeBudget(deadline);
		const errText = errBudget <= 0 ? '' : await withBudget(withCDP(tab.id, (send) => send('Runtime.evaluate', {
			expression: `(() => { const clip = ${CLIP_FN_SOURCE}; return document.body ? clip(document.body.innerText, 4000) : ""; })()`,
			awaitPromise: false, returnByValue: true, userGesture: true,
		}).then((r) => String(r.result?.value ?? ''))), errBudget, '');
		// Error-page copy is localized (zh-CN shows 无法找到 … 的 DNS 地址,
		// en-US shows ERR_NAME_NOT_RESOLVED); match either plus any bare DNS
		// mention such as DNS_PROBE_STARTED.
		const dns = /ERR_NAME_NOT_RESOLVED|ERR_DNS_TIMED_OUT|\bDNS\b|无法找到.{0,40}(DNS|服务器)/i.test(errText)
			|| /ERR_NAME_NOT_RESOLVED|dns/i.test(fresh?.title ?? '');
		siteUnreachable = { reason: dns ? 'dns' : 'unreachable' };
	}
	// While a navigation is pending, `url` is still the OLD document (or empty for
	// a tab that has not committed anything yet) and the destination only exists
	// in `pendingUrl` — report it so "still going to X" is visible.
	const pendingUrl = fresh?.pendingUrl && fresh.pendingUrl !== fresh?.url ? fresh.pendingUrl : undefined;
	const readyState = await probeReadyState(tab.id, probeBudget(deadline));
	return {
		tabId: tab.id,
		url: siteUnreachable ? params.url : (fresh?.url ?? params.url),
		title: siteUnreachable ? undefined : fresh?.title,
		...(pendingUrl === undefined ? {} : { pendingUrl }),
		...(siteUnreachable ? { siteUnreachable } : {}),
		// A timed-out wait must never read as "the page is there": loadPending
		// says the new document was still not in place when the budget ran out.
		...(siteUnreachable === undefined && settled !== true ? { loadPending: true } : {}),
		// The main document's HTTP status, when the page can tell us (issue #39).
		...(httpStatus === undefined ? {} : { httpStatus }),
		waitUntil: tier,
		waitedMs,
		...(readyState === undefined ? {} : { readyState }),
	};
}

async function cmdEval(params) {
	if (typeof params.expression !== 'string' || params.expression.length === 0) {
		throw new Error('params.expression is required');
	}
	const tab = await resolveTab(params.tabId);
	// Frame targeting: params.frameSelector (CSS selector of an <iframe>) runs
	// the expression inside that frame via contentDocument (same-origin).
	// Cross-origin frames need a separate debugger target — reported clearly.
	let expression = params.expression;
	if (Array.isArray(params.argNames) && Array.isArray(params.args)
		&& params.argNames.length === params.args.length && params.argNames.length > 0) {
		const argValues = params.args.map((a) => JSON.stringify(a)).join(', ');
		expression = `((${params.argNames.join(', ')}) => { ${params.expression} })(${argValues})`;
	}
	if (params.frameSelector) {
		const inner = expression.startsWith('(') ? expression : `(() => { ${expression} })()`;
		// Rebind document/window to the frame by passing them as parameters of
		// the wrapping arrow — parameter shadowing, no TDZ hazard. A `const
		// document = doc` declaration in the same scope would throw
		// "Cannot access 'document' before initialization" at the host lookup
		// above it.
		expression = `(() => {
			const host = document.querySelector(${JSON.stringify(String(params.frameSelector))});
			if (!host || !(host instanceof HTMLIFrameElement)) throw new Error('iframe not found: ${String(params.frameSelector).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}');
			if (!host.contentDocument) throw new Error('cross-origin iframe: same-origin only supported, use a frame-specific tool');
			const doc = host.contentDocument, win = host.contentWindow;
			return ((document, window) => ${inner})(doc, win);
		})()`;
	}
	// params.timeoutMs races the evaluation: a hung awaitPromise (looping
	// promise, blocked page) must fail at the caller's budget instead of
	// riding the bridge-wide 60s default.
	const evalTimeoutMs = Math.min(120_000, Math.max(100, Number(params.timeoutMs) || 0)) || null;
	const raceTimeout = (ms) => new Promise((_, reject) => setTimeout(() => {
		const err = new Error(`eval timeout after ${ms}ms`);
		err.code = 'eval_timeout';
		reject(err);
	}, ms));
	const evaluate = withCDP(tab.id, async (send) => {
		// Evaluate WITHOUT returnByValue first: the RemoteObject's type/subtype
		// metadata tells us honestly what came back. Newer Chrome serializes
		// un-serializable objects to `{}` under returnByValue:true, which would
		// masquerade as a legitimate empty object.
		return send('Runtime.evaluate', {
			expression,
			awaitPromise: params.awaitPromise !== false,
			returnByValue: false,
			userGesture: true,
		}).then(async (res) => {
			if (res.exceptionDetails) {
				const d = res.exceptionDetails;
				const desc = String(d.exception?.description ?? d.text);
				if (CONTEXT_DESTROYED_RE.test(desc)) {
					const err = new Error('context_destroyed: page navigated while evaluate was pending');
					err.code = 'context_destroyed';
					throw err;
				}
				throw new Error(`page exception: ${desc}`);
			}
			const ro = res.result;
			// Primitives carry their value inline; nothing more to transfer.
			const isPrimitiveLike = ro.type === 'number' || ro.type === 'string' || ro.type === 'boolean'
				|| ro.type === 'bigint' || ro.type === 'undefined' || ro.subtype === 'null';
			if (isPrimitiveLike || !ro.objectId) return ro;
			// Objects known un-serializable by value get an honest report instead
			// of a silent {} (DOM nodes, functions, proxies, symbols, Map/Set…).
			const NOT_BY_VALUE = new Set(['node', 'function', 'proxy', 'symbol', 'map', 'set',
				'weakmap', 'weakset', 'iterator', 'generator']);
			if (NOT_BY_VALUE.has(ro.subtype ?? '') || ro.type === 'function' || ro.type === 'symbol') return ro;
			// Transfer by value without re-executing the expression:
			// callFunctionOn(identity) on the existing objectId.
			const ser = await send('Runtime.callFunctionOn', {
				objectId: ro.objectId,
				functionDeclaration: 'function () { return this; }',
				returnByValue: true,
			});
			if (ser.exceptionDetails) return ro;
			return { ...ro, value: ser.result.value };
		}).catch((err) => {
			// Protocol-level variant: Chrome rejects the whole sendCommand with
			// -32000 "Inspected target navigated or closed" when the target dies
			// mid-call; surface it under the same structural code.
			if (err instanceof Error && CONTEXT_DESTROYED_RE.test(err.message)) {
				const wrapped = new Error('context_destroyed: page navigated while evaluate was pending');
				wrapped.code = 'context_destroyed';
				throw wrapped;
			}
			throw err;
		});
	});
	const value = evalTimeoutMs
		? await Promise.race([evaluate, raceTimeout(evalTimeoutMs)])
		: await evaluate;
	// Serialize what we honestly got. `value` here is a RemoteObject; a
	// missing `.value` on a non-primitive means transfer was impossible.
	let out;
	if (value.value !== undefined) {
		out = value.value;
	} else if (value.type === 'undefined') {
		out = null;
	} else if (value.subtype === 'node') {
		out = `[dom:${value.className ?? 'Node'} — wrap in JSON.stringify() or read specific properties]`;
	} else {
		out = `[${value.type}${value.subtype ? `:${value.subtype}` : ''}: not serializable — wrap the expression in JSON.stringify()]`;
	}
	return { tabId: tab.id, value: out, valueType: value.type };
}

async function cmdContent(params) {
	const mode = params.mode === 'html' ? 'html' : 'text';
	const tab = await resolveTab(params.tabId);
	// html 模式要把浮层那棵子树摘掉：宿主挂在 <html> 下，outerHTML 会把模型自己的提示
	// 带进「页面内容」里（模型随后可能把这句话当成页面文字去点）。`data-dsh-hold` 是
	// 稳定标记，克隆一份再摘，不动真页面。
	const inner = mode === 'html'
		? `(${pageHtmlWithoutHold.toString()})()`
		: '(document.body && (document.body.innerText || document.body.textContent)) || ""';
	const payload = await withCDP(tab.id, (send) =>
		send('Runtime.evaluate', {
			expression: `JSON.stringify({title: document.title, url: location.href, readyState: document.readyState, content: ${inner}})`,
			awaitPromise: false, returnByValue: true, userGesture: true,
		}).then((res) => {
			if (res.exceptionDetails) throw new Error(`page exception: ${res.exceptionDetails.text}`);
			return JSON.parse(res.result.value);
		}));
	return { tabId: tab.id, mode, ...payload };
}

async function cmdFind(params) {
	if (!params.selector) throw new Error('params.selector is required');
	const limit = Math.max(1, Math.min(50, Number(params.limit) || 10));
	const tab = await resolveTab(params.tabId);
	const frameSelector = typeof params.frameSelector === 'string' ? params.frameSelector : '';
	const payload = await withCDP(tab.id, (send) => send('Runtime.evaluate', {
		expression: `(() => {
			const H = (${pageFrameHelpers.toString()})();
			const clip = ${CLIP_FN_SOURCE};
			const spec = H.parseSpec(${JSON.stringify(String(params.selector))}, ${JSON.stringify(frameSelector)});
			if (!spec.target) return JSON.stringify({ __frameError: { error: 'target_not_found', detail: ${JSON.stringify(String(params.selector))} } });
			let doc = document;
			let path = [];
			if (spec.segs.length > 0) {
				const frame = H.resolveFrameDoc(document, spec.segs, 0, []);
				if (frame.error) return JSON.stringify({ __frameError: frame });
				doc = frame.doc;
				path = frame.path;
			}
			const els = [...doc.querySelectorAll(spec.target)]
				.filter((el) => !(${pageIsHoldNode.toString()})(el));
			const frame = path.length > 0 ? path.join(' >>> ') : undefined;
			return JSON.stringify({
				count: els.length,
				...(frame === undefined ? {} : { frame }),
				items: els.slice(0, ${limit}).map((el) => {
					const r = H.topRect(el);
					return {
						tag: el.tagName.toLowerCase(), id: el.id || undefined,
						class: clip(String(el.className || ''), 120) || undefined,
						text: clip((el.textContent || '').trim().replace(/\\s+/g, ' '), 160) || undefined,
						href: el.hasAttribute && el.hasAttribute('href') ? el.getAttribute('href') : undefined,
						rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) },
						...(frame === undefined ? {} : { frame }),
					};
				}),
			});
		})()`,
		awaitPromise: false, returnByValue: true, userGesture: true,
	}).then((res) => {
		if (res.exceptionDetails) throw new Error(res.exceptionDetails.text);
		const parsed = JSON.parse(res.result.value);
		if (parsed.__frameError) throwFrameError(parsed.__frameError);
		return parsed;
	}));
	return { tabId: tab.id, selector: params.selector, ...payload };
}

async function cmdClick(params) {
	if (!params.selector) throw new Error('params.selector is required');
	const tab = await resolveTab(params.tabId);
	const frameSelector = typeof params.frameSelector === 'string' ? params.frameSelector : '';
	// CDP input goes to this tab's own renderer, so the tab does NOT need to be
	// frontmost and we never steal focus (v1.7.11 dropped the activation this
	// comment used to describe). The one hard requirement is a real viewport:
	// a minimized window reports 0x0 and the events would land on nothing.
	// Cost note: a tab that has never been the active one has no compositing
	// surface yet, and Chromium then makes each dispatched mouse event wait for
	// one (~5s per event, so ~15s for a click). That is why the plugin annotates
	// a slow click with a slow_input warning instead of pretending it was fast.
	await assertWindowNotMinimized(tab.id);
	return withCDP(tab.id, async (send) => {
		const hit = await send('Runtime.evaluate', {
			expression: `(() => {
				const H = (${pageFrameHelpers.toString()})();
				const clip = ${CLIP_FN_SOURCE};
				const found = H.resolveTarget(${JSON.stringify(String(params.selector))}, ${JSON.stringify(frameSelector)});
				if (found.error) return { __frameError: found };
				const el = found.el;
				H.scrollIntoViewDeep(el);
				const r = H.topRect(el);
				// elementFromPoint cannot see through a frame, so verification walks
				// the same-origin frame chain document by document and reports the
				// document that actually owns the hit point.
				const x = Math.round(r.x + r.w / 2), y = Math.round(r.y + r.h / 2);
				let deep = H.deepHit(x, y, el);
				const owns = (d) => !!d && !!d.hit && (d.hit === el || (el.contains && el.contains(d.hit)));
				let isTop = owns(deep) && !deep.blocked;
				// 盖住命中的如果是我们自己的接管浮层，那不是「页面挡住了目标」——它存在的
				// 意义是不让**人**误触，不该把模型自己的点击吃掉（否则浮层一挂，click 就全废，
				// 而且同一坐标连点两下会被浮层当成双击、以用户的名义把浮层关掉）。
				// 做法：临时让宿主对指针透明、重测一次命中点，派发完再恢复（见下面的 finally）。
				let bypassedOwnOverlay = false;
				if (deep.blocked && deep.blocked.closest) {
					const ownOverlay = deep.blocked.closest('[data-dsh-hold]');
					if (ownOverlay) {
						ownOverlay.style.pointerEvents = 'none';
						bypassedOwnOverlay = true;
						deep = H.deepHit(x, y, el);
						isTop = owns(deep) && !deep.blocked;
					}
				}
				const hitEl = deep.blocked || deep.hit;
				return { x, y, tag: el.tagName.toLowerCase(), text: clip((el.textContent || '').trim(), 120),
					hitTag: hitEl ? hitEl.tagName.toLowerCase() : null, isTop, bypassedOwnOverlay,
					frame: H.framePathOf(el) || undefined };
			})()`,
			awaitPromise: false, returnByValue: true, userGesture: true,
		}).then((res) => {
			if (res.exceptionDetails) throw new Error(res.exceptionDetails.text);
			return res.result.value;
		});
		if (!hit) throw new Error(`element not found: ${params.selector}`);
		if (hit.__frameError) throwFrameError(hit.__frameError);
		const clickCount = params.doubleClick ? 2 : 1;
		try {
			await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hit.x, y: hit.y });
			await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: hit.x, y: hit.y, button: 'left', clickCount });
			await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hit.x, y: hit.y, button: 'left', clickCount });
		} finally {
			if (hit.bypassedOwnOverlay) {
				// 点击可能触发导航：上下文没了就算了，浮层本来就随页面消失。
				await send('Runtime.evaluate', {
					expression: `(() => { const h = document.querySelector('[data-dsh-hold]'); if (h) h.style.pointerEvents = ''; })()`,
					awaitPromise: false, returnByValue: true,
				}).catch(() => {});
			}
		}
		return {
			tabId: tab.id,
			clicked: {
				x: hit.x, y: hit.y, tag: hit.tag, text: hit.text,
				...(hit.frame === undefined ? {} : { frame: hit.frame }),
			},
			hitVerified: hit.isTop,
			...(hit.isTop ? {} : { hitInstead: hit.hitTag }),
			...(hit.bypassedOwnOverlay ? { bypassedOwnOverlay: true } : {}),
			dialogsAnswered: dialogLog.filter((d) => d.tabId === tab.id && Date.now() - d.t < 5000).length,
		};
	});
}

async function cmdInput(params) {
	if (!params.selector) throw new Error('params.selector is required');
	if (params.value === undefined) throw new Error('params.value is required');
	const tab = await resolveTab(params.tabId);
	// 'type' mode drives the real keyboard pipeline (Input.insertText per
	// keystroke) so stateful components (React-controlled, search bars with
	// internal suggestion state) observe every character. 'fill' (default)
	// sets the value directly — fast, but bypasses component keystroke logic.
	const mode = params.mode === 'type' ? 'type' : 'fill';
	// type mode dispatches real key events, which go to this tab's renderer
	// through CDP and therefore work on a background tab without activating it
	// (the focus call below is a DOM focus, not an OS window focus). Only a
	// minimized window (0x0 viewport) is refused outright.
	if (mode === 'type') await assertWindowNotMinimized(tab.id);

	// Locate + focus + clear in one evaluate, shared by both modes.
	const frameSelector = typeof params.frameSelector === 'string' ? params.frameSelector : '';
	const located = await withCDP(tab.id, (send) => send('Runtime.evaluate', {
		expression: `(() => {
			const H = (${pageFrameHelpers.toString()})();
			const found = H.resolveTarget(${JSON.stringify(String(params.selector))}, ${JSON.stringify(frameSelector)});
			if (found.error) return { __frameError: found };
			const el = found.el;
			H.scrollIntoViewDeep(el);
			el.focus();
			const win = el.ownerDocument && el.ownerDocument.defaultView;
			const isInput = !!(win && win.HTMLInputElement && el instanceof win.HTMLInputElement);
			const isTextArea = !!(win && win.HTMLTextAreaElement && el instanceof win.HTMLTextAreaElement);
			const isSelect = !!(win && win.HTMLSelectElement && el instanceof win.HTMLSelectElement);
			let tag = el.tagName.toLowerCase();
			if (isInput || isTextArea) {
				const proto = isTextArea ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
				Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
				el.dispatchEvent(new (win.Event)('input', { bubbles: true }));
				tag = tag + '[' + (el.getAttribute('type') || 'text') + ']';
			} else if (el.isContentEditable) {
				el.textContent = '';
				el.dispatchEvent(new (win.InputEvent)('input', { bubbles: true }));
			} else if (isSelect) {
				tag = 'select';
			}
			return { tag, frame: H.framePathOf(el) || undefined };
		})()`,
		awaitPromise: false, returnByValue: true, userGesture: true,
	}).then((res) => {
		if (res.exceptionDetails) throw new Error(res.exceptionDetails.text);
		return res.result.value;
	}));
	if (!located) throw new Error(`element not found: ${params.selector}`);
	if (located.__frameError) throwFrameError(located.__frameError);

	if (mode === 'fill') {
		const result = await withCDP(tab.id, (send) => send('Runtime.evaluate', {
			expression: `(() => {
				const H = (${pageFrameHelpers.toString()})();
				const found = H.resolveTarget(${JSON.stringify(String(params.selector))}, ${JSON.stringify(frameSelector)});
				if (found.error) return { __frameError: found };
				const el = found.el;
				const value = ${JSON.stringify(String(params.value))};
				const win = el.ownerDocument && el.ownerDocument.defaultView;
				const isInput = !!(win && win.HTMLInputElement && el instanceof win.HTMLInputElement);
				const isTextArea = !!(win && win.HTMLTextAreaElement && el instanceof win.HTMLTextAreaElement);
				const isSelect = !!(win && win.HTMLSelectElement && el instanceof win.HTMLSelectElement);
				if (isInput || isTextArea) {
					const proto = isTextArea ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
					Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
					el.dispatchEvent(new (win.Event)('input', { bubbles: true }));
					el.dispatchEvent(new (win.Event)('change', { bubbles: true }));
				} else if (el.isContentEditable) {
					el.textContent = value;
					el.dispatchEvent(new (win.InputEvent)('input', { bubbles: true }));
				} else if (isSelect) {
					el.value = value;
					el.dispatchEvent(new (win.Event)('change', { bubbles: true }));
				} else {
					el.textContent = value;
					el.dispatchEvent(new (win.Event)('input', { bubbles: true }));
					el.dispatchEvent(new (win.Event)('change', { bubbles: true }));
				}
				return { tag: el.tagName.toLowerCase(), value: String(el.value ?? el.textContent ?? ''), frame: H.framePathOf(el) || undefined };
			})()`,
			awaitPromise: false, returnByValue: true, userGesture: true,
		}).then((res) => {
			if (res.exceptionDetails) throw new Error(res.exceptionDetails.text);
			return res.result.value;
		}));
		if (result && result.__frameError) throwFrameError(result.__frameError);
		return { tabId: tab.id, mode, filled: result };
	}

	// 'type' mode: per-character real key events. dispatchKeyEvent with the
	// text field performs a full keyDown→char→keyUp; insertText would skip
	// per-key keydown handlers, so we use rawKeyDown+char for letters and
	// dispatchKeyEvent(text=…) for everything else.
	const text = String(params.value);
	return withCDP(tab.id, async (send) => {
		for (const ch of text) {
			if (ch === '\n') {
				await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', windowsVirtualKeyCode: 13, code: 'Enter', text: '\r' });
				await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', windowsVirtualKeyCode: 13, code: 'Enter' });
				continue;
			}
			// Non-ASCII (CJK, emoji) cannot travel through keyEvent text — the
			// protocol mangles them to '?'. Route them through insertText which
			// performs a real composition-style insertion; ASCII keeps full
			// keyDown/char/keyUp so per-key handlers still fire.
			const info = ch.charCodeAt(0) > 127 || ch.codePointAt(0) > 0xFFFF ? undefined : charKeyInfo(ch);
			if (info === undefined) {
				await send('Input.insertText', { text: ch });
				continue;
			}
			await send('Input.dispatchKeyEvent', {
				type: 'keyDown', key: info.key, code: info.code, text: ch, unmodifiedText: ch,
				windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode, modifiers: info.modifiers,
			});
			// NOTE: no separate 'char' event — Chrome inserts the character from
			// keyDown's text field; an explicit char event duplicates the input.
			await send('Input.dispatchKeyEvent', {
				type: 'keyUp', key: info.key, code: info.code,
				windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode, modifiers: info.modifiers,
			});
		}
		// Read back what actually landed in the element.
		const readBack = await send('Runtime.evaluate', {
			expression: `(() => {
				const H = (${pageFrameHelpers.toString()})();
				const found = H.resolveTarget(${JSON.stringify(String(params.selector))}, ${JSON.stringify(frameSelector)});
				if (found.error) return { __frameError: found };
				const el = found.el;
				return { tag: el.tagName.toLowerCase(), value: String(el.value ?? el.textContent ?? ''), frame: H.framePathOf(el) || undefined };
			})()`,
			awaitPromise: false, returnByValue: true, userGesture: true,
		}).then((res) => res.result.value);
		if (readBack && readBack.__frameError) throwFrameError(readBack.__frameError);
		return { tabId: tab.id, mode, filled: readBack };
	});
}

const KEY_CODES = {
	Enter: [13, 'Enter'], Tab: [9, 'Tab'], Escape: [27, 'Escape'],
	Backspace: [8, 'Backspace'], Delete: [46, 'Delete'], Space: [32, 'Space'],
	ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'],
	ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
	Home: [36, 'Home'], End: [35, 'End'],
	PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'],
};
/**
 * 单字符的真实按键身份（issue #28）。不能拿 charCode 当 keyCode：`'.'` 的
 * charCode 46 在 Windows 虚拟键里是 Delete，`'-'` 45 是 Insert，`','` 44 是
 * PrintScreen。hterm/xterm 这类按 keyCode 工作的组件会把命令变成别的键。
 * 表项：[windowsVirtualKeyCode, code, modifiers]；带 Shift 的符号用基础键 + shift 位。
 */
const PUNCTUATION_KEYS = {
	' ': [32, 'Space'],
	'-': [189, 'Minus'], '=': [187, 'Equal'], '[': [219, 'BracketLeft'], ']': [221, 'BracketRight'],
	'\\': [220, 'Backslash'], ';': [186, 'Semicolon'], "'": [222, 'Quote'], ',': [188, 'Comma'],
	'.': [190, 'Period'], '/': [191, 'Slash'], '`': [192, 'Backquote'],
	'_': [189, 'Minus', 8], '+': [187, 'Equal', 8], '{': [219, 'BracketLeft', 8], '}': [221, 'BracketRight', 8],
	'|': [220, 'Backslash', 8], ':': [186, 'Semicolon', 8], '"': [222, 'Quote', 8], '<': [188, 'Comma', 8],
	'>': [190, 'Period', 8], '?': [191, 'Slash', 8], '~': [192, 'Backquote', 8],
	'!': [49, 'Digit1', 8], '@': [50, 'Digit2', 8], '#': [51, 'Digit3', 8], '$': [52, 'Digit4', 8],
	'%': [53, 'Digit5', 8], '^': [54, 'Digit6', 8], '&': [55, 'Digit7', 8], '*': [56, 'Digit8', 8],
	'(': [57, 'Digit9', 8], ')': [48, 'Digit0', 8],
};

/** 一个可打印 ASCII 字符的按键身份；不认识的返回 undefined（type 模式退回 insertText）。 */
function charKeyInfo(ch) {
	if (/^[a-z]$/i.test(ch)) {
		const upper = ch.toUpperCase();
		return { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0), modifiers: /^[A-Z]$/.test(ch) ? 8 : 0 };
	}
	if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), modifiers: 0 };
	const entry = PUNCTUATION_KEYS[ch];
	if (entry !== undefined) return { key: ch, code: entry[1], keyCode: entry[0], modifiers: entry[2] ?? 0 };
	return undefined;
}
const MODIFIER_BITS = { alt: 1, ctrl: 2, control: 2, meta: 4, command: 4, shift: 8 };

/** 把 "Ctrl+A" 这类组合串拆成真正的按键 + 修饰键集合。 */
function parseKeySpec(key, rawModifiers) {
	const mods = new Set((Array.isArray(rawModifiers) ? rawModifiers : []).map((m) => String(m).toLowerCase()));
	// 只有长度 > 1 且含 '+' 才当组合串：`+` 与 `=` 这类键本身就是单字符。
	const parts = key.length > 1 && key.includes('+') ? key.split('+') : [key];
	const finalKey = parts.pop();
	for (const part of parts) {
		const name = part.trim().toLowerCase();
		if (!(name in MODIFIER_BITS)) {
			throw new Error(`unknown modifier "${part.trim()}" in key "${key}". Valid: alt, ctrl/control, meta/command, shift — or pass modifiers: ["ctrl"] together with key: "a".`);
		}
		mods.add(name);
	}
	return { key: finalKey, modifiers: [...mods] };
}

async function cmdPress(params) {
	const raw = String(params.key ?? '');
	if (raw.length === 0) throw new Error('params.key is required');
	const tab = await resolveTab(params.tabId);
	const { key, modifiers: modifierNames } = parseKeySpec(raw, params.modifiers);
	// Key events travel to this tab's renderer over CDP, so a background tab
	// receives them fine — no activation, no focus steal (v1.7.11 removed it).
	// A minimized window (0x0 viewport) is the only state we refuse.
	await assertWindowNotMinimized(tab.id);
	let keyCode, code, autoShift = 0;
	if (KEY_CODES[key]) { [keyCode, code] = KEY_CODES[key]; }
	else if (key.length === 1) {
		const info = charKeyInfo(key);
		if (info !== undefined) { keyCode = info.keyCode; code = info.code; autoShift = info.modifiers; }
	}
	if (keyCode === undefined) {
		// 以前这里不报错，照样把 undefined 的 keyCode/code 发出去：Chrome 什么都不做，
		// 调用方却收到 `{key:"…", pressed:true}`——静默失败比失败本身更糟。
		throw new Error(`unknown key "${raw}". Use one of ${Object.keys(KEY_CODES).join(', ')}, a single character, or a combination like "Ctrl+A" / "Shift+ArrowRight".`);
	}
	const text = params.text !== undefined
		? String(params.text)
		: key === 'Enter' ? '\r' // '\r' makes keyDown perform implicit form submission
		: key.length === 1 && !modifierNames.some((m) => m in MODIFIER_BITS && m !== 'shift') ? key : undefined;
	let modifiers = autoShift;
	for (const m of modifierNames) modifiers |= MODIFIER_BITS[String(m).toLowerCase()] ?? 0;
	return withCDP(tab.id, async (send) => {
		// NOTE: no separate 'char' event — Chrome inserts the character from
		// keyDown's text field; an explicit char event duplicates the input
		// (double characters, and Enter submitted the form twice). Same rule
		// `cmdInput`'s type mode already follows; see issue #14.
		await send('Input.dispatchKeyEvent', {
			type: 'keyDown', key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, code, text, unmodifiedText: text, modifiers,
		});
		await send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, code, modifiers });
		return { tabId: tab.id, key, pressed: true, ...(modifiers ? { modifiers } : {}) };
	});
}

async function cmdScreenshot(params) {
	const tab = await resolveTab(params.tabId);
	const format = params.format === 'jpeg' ? 'jpeg' : 'png';
	const res = await withCDP(tab.id, async (send) => {
		// Element capture: resolve the selector to a CSS-pixel rect, then pass
		// it as clip. Page.captureScreenshot's clip is in CSS pixels and it
		// handles DPR internally (unlike raw base64 math).
		if (params.selector) {
			const rect = await send('Runtime.evaluate', {
				expression: `(() => {
					const el = document.querySelector(${JSON.stringify(String(params.selector))});
					if (!el) return null;
					el.scrollIntoView({ block: 'center', inline: 'center' });
					const r = el.getBoundingClientRect();
					return { x: r.left, y: r.top, width: r.width, height: r.height };
				})()`,
				awaitPromise: false, returnByValue: true, userGesture: true,
			}).then((r) => {
				if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
				return r.result.value;
			});
			if (!rect) throw new Error(`element not found: ${params.selector}`);
			return send('Page.captureScreenshot', {
				format,
				quality: format === 'jpeg' ? Math.min(100, Math.max(1, Number(params.quality) || 80)) : undefined,
				clip: { ...rect, scale: 1 },
			}).then((shot) => ({ shot, elementRect: rect }));
		}
		const shot = await send('Page.captureScreenshot', {
			format,
			quality: format === 'jpeg' ? Math.min(100, Math.max(1, Number(params.quality) || 80)) : undefined,
			captureBeyondViewport: Boolean(params.fullPage),
		});
		return { shot };
	});
	return {
		tabId: tab.id,
		format,
		base64: res.shot.data,
		tabTitle: tab.title,
		tabUrl: tab.url,
		...(res.elementRect ? {
			elementRect: {
				x: Math.round(res.elementRect.x), y: Math.round(res.elementRect.y),
				w: Math.round(res.elementRect.width), h: Math.round(res.elementRect.height),
			},
		} : {}),
	};
}

async function cmdScroll(params) {
	const tab = await resolveTab(params.tabId);
	const dx = Number.isFinite(Number(params.x)) ? Number(params.x) : 0;
	const dy = Number.isFinite(Number(params.y)) ? Number(params.y) : 0;
	return withCDP(tab.id, (send) => send('Runtime.evaluate', {
		expression: `(() => {
			window.scrollBy({ left: ${JSON.stringify(dx)}, top: ${JSON.stringify(dy)}, behavior: 'instant' });
			return { tabId: ${tab.id}, scrollX: window.scrollX, scrollY: window.scrollY,
				pageHeight: document.documentElement.scrollHeight, viewportHeight: window.innerHeight };
		})()`,
		awaitPromise: false, returnByValue: true, userGesture: true,
	}).then((res) => res.result.value));
}

/** All CDP message variants that mean "the page went away mid-evaluation". */
const CONTEXT_DESTROYED_RE = /Execution context was destroyed|Cannot find default execution context|Inspected target navigated or closed/i;

const SNAPSHOT_SELECTOR = 'a[href], button, input, select, textarea, [role="button"], [role="link"], '
	+ '[role="tab"], [role="checkbox"], [role="radio"], [contenteditable="true"], [onclick]';

/**
 * Page-side helpers for same-origin frames, stringified into every expression
 * that may touch an iframe. Frame access is deliberately limited to documents
 * the page itself can read: a cross-origin `contentDocument` is null (and
 * `contentWindow.document` throws), so those come back as a structured
 * `frame_cross_origin` instead of a silent miss. They need the newer Target
 * session plumbing (cdp v2), not another selector.
 *
 * `>>>` chains frame selectors: `iframe#shell >>> iframe.editor >>> textarea`
 * walks each `contentDocument` in turn. A ref from a snapshot is stamped with
 * `data-dsh-ref` inside whichever document holds the element, so ref lookups
 * search all readable documents top-down; refs stay globally unique because
 * snapshots number them across the whole frame tree.
 */
function pageFrameHelpers() {
	const MAX_DEPTH = 8;
	const docOf = (frameEl) => {
		try {
			const doc = frameEl.contentDocument || (frameEl.contentWindow && frameEl.contentWindow.document) || null;
			return doc && doc.documentElement ? doc : null;
		} catch {
			return null;
		}
	};
	const frameLabel = (frameEl) => {
		const tag = frameEl.tagName ? frameEl.tagName.toLowerCase() : 'iframe';
		if (frameEl.id) return tag + '#' + frameEl.id;
		const name = frameEl.getAttribute ? frameEl.getAttribute('name') : '';
		if (name) return tag + '[name="' + name + '"]';
		const src = frameEl.getAttribute ? frameEl.getAttribute('src') : '';
		if (src) return tag + '[src="' + String(src).slice(0, 80) + '"]';
		return tag;
	};
	const framesIn = (doc) => Array.from(doc.querySelectorAll('iframe, frame'));
	const walkDocs = (doc) => {
		const docs = [];
		let crossOrigin = 0;
		const visit = (current, path, depth) => {
			docs.push({ doc: current, path });
			if (depth >= MAX_DEPTH) return;
			for (const frameEl of framesIn(current)) {
				const inner = docOf(frameEl);
				if (!inner) { crossOrigin += 1; continue; }
				visit(inner, path.concat(frameLabel(frameEl)), depth + 1);
			}
		};
		visit(doc, [], 0);
		return { docs, crossOrigin };
	};
	const findInFrames = (doc, selector, depth) => {
		const hit = doc.querySelector(selector);
		if (hit) return { el: hit, path: [] };
		if (depth >= MAX_DEPTH) return null;
		for (const frameEl of framesIn(doc)) {
			const inner = docOf(frameEl);
			if (!inner) continue;
			const found = findInFrames(inner, selector, depth + 1);
			if (found) return { el: found.el, path: [frameLabel(frameEl)].concat(found.path) };
		}
		return null;
	};
	const resolveFrameDoc = (doc, segments, index, path) => {
		if (index >= segments.length) return { doc, path };
		const frameEl = doc.querySelector(segments[index]);
		if (!frameEl) return { error: 'frame_not_found', detail: segments[index], path: path.join(' >>> ') };
		const inner = docOf(frameEl);
		if (!inner) {
			const src = frameEl.getAttribute ? frameEl.getAttribute('src') : '';
			return { error: 'frame_cross_origin', detail: String(src || segments[index]), path: path.concat(segments[index]).join(' >>> ') };
		}
		return resolveFrameDoc(inner, segments, index + 1, path.concat(segments[index]));
	};
	const parseSpec = (selector, frameSelector) => {
		let target = String(selector);
		let segs = [];
		if (target.includes('>>>')) {
			const parts = target.split('>>>').map((s) => s.trim()).filter(Boolean);
			target = parts.pop() || '';
			segs = parts;
		} else if (frameSelector) {
			segs = String(frameSelector).split('>>>').map((s) => s.trim()).filter(Boolean);
		}
		return { target, segs };
	};
	const resolveTarget = (selector, frameSelector) => {
		const { target, segs } = parseSpec(selector, frameSelector);
		if (!target) return { error: 'target_not_found', detail: String(selector) };
		if (segs.length > 0) {
			const frame = resolveFrameDoc(document, segs, 0, []);
			if (frame.error) return frame;
			const el = frame.doc.querySelector(target);
			return el
				? { el, doc: frame.doc, path: segs }
				: { error: 'target_not_found', detail: target, path: segs.join(' >>> ') };
		}
		if (/^\[data-dsh-ref="[^"]+"\]$/.test(target)) {
			const found = findInFrames(document, target, 0);
			if (found) return { el: found.el, doc: found.el.ownerDocument, path: found.path };
		}
		const el = document.querySelector(target);
		return el ? { el, doc: document, path: [] } : { error: 'target_not_found', detail: target };
	};
	const framePathOf = (el) => {
		const path = [];
		let win = el.ownerDocument && el.ownerDocument.defaultView;
		while (win && win.frameElement) {
			path.unshift(frameLabel(win.frameElement));
			win = win.frameElement.ownerDocument && win.frameElement.ownerDocument.defaultView;
		}
		return path.join(' >>> ');
	};
	const scrollIntoViewDeep = (el) => {
		if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
		let win = el.ownerDocument && el.ownerDocument.defaultView;
		while (win && win.frameElement) {
			const frameEl = win.frameElement;
			if (frameEl.scrollIntoView) frameEl.scrollIntoView({ block: 'center', inline: 'center' });
			win = frameEl.ownerDocument && frameEl.ownerDocument.defaultView;
		}
	};
	/** Element rect in top-level viewport coordinates, applying iframe offsets and CSS scale. */
	const topRect = (el) => {
		const rect = el.getBoundingClientRect();
		let x = rect.left, y = rect.top, w = rect.width, h = rect.height;
		let win = el.ownerDocument && el.ownerDocument.defaultView;
		while (win && win.frameElement) {
			const frameEl = win.frameElement;
			const fr = frameEl.getBoundingClientRect();
			const sx = frameEl.clientWidth ? fr.width / frameEl.clientWidth : 1;
			const sy = frameEl.clientHeight ? fr.height / frameEl.clientHeight : 1;
			x = fr.left + (x + frameEl.clientLeft) * sx;
			y = fr.top + (y + frameEl.clientTop) * sy;
			w *= sx;
			h *= sy;
			win = frameEl.ownerDocument && frameEl.ownerDocument.defaultView;
		}
		return { x, y, w, h };
	};
	/**
	 * Walk the frame chain at a top-level point. Top-level `elementFromPoint`
	 * stops at the iframe element, so each document has to be asked separately;
	 * `blocked` is set only when something other than the target's ancestor
	 * chain owns the hit point.
	 */
	const deepHit = (x, y, el) => {
		const chain = [];
		let win = el.ownerDocument && el.ownerDocument.defaultView;
		while (win && win.frameElement) {
			chain.unshift(win.frameElement);
			win = win.frameElement.ownerDocument && win.frameElement.ownerDocument.defaultView;
		}
		let doc = document;
		let curX = x, curY = y;
		for (const frameEl of chain) {
			const hit = doc.elementFromPoint ? doc.elementFromPoint(curX, curY) : null;
			if (!hit) return { hit: null, blocked: null };
			if (!(hit === frameEl || (frameEl.contains && frameEl.contains(hit)))) {
				return { hit, blocked: hit };
			}
			const fr = frameEl.getBoundingClientRect();
			const sx = frameEl.clientWidth ? fr.width / frameEl.clientWidth : 1;
			const sy = frameEl.clientHeight ? fr.height / frameEl.clientHeight : 1;
			curX = (curX - fr.left) / sx - frameEl.clientLeft;
			curY = (curY - fr.top) / sy - frameEl.clientTop;
			doc = docOf(frameEl);
			if (!doc) return { hit: null, blocked: null };
		}
		const hit = doc.elementFromPoint ? doc.elementFromPoint(curX, curY) : null;
		const blocked = hit && !(hit === el || (el.contains && el.contains(hit))) ? hit : null;
		return { hit, blocked };
	};
	return { docOf, frameLabel, framesIn, walkDocs, findInFrames, parseSpec, resolveFrameDoc, resolveTarget, framePathOf, scrollIntoViewDeep, topRect, deepHit };
}

/** Throw the page-side `{error, detail, path}` shape as an actionable SW error. */
function throwFrameError(error) {
	if (error.error === 'frame_cross_origin') {
		throw new Error(`cross-origin iframe: ${error.detail} — only same-origin frames can be reached (nested path: ${error.path})`);
	}
	if (error.error === 'frame_not_found') {
		throw new Error(`frame not found: ${error.detail}${error.path ? ` (after ${error.path})` : ''}`);
	}
	throw new Error(`element not found: ${error.detail}${error.path ? ` (in ${error.path})` : ''}`);
}


/** DOM mode: stamp `data-dsh-ref` on everything matching the selector list, across same-origin frames. */
async function snapshotViaDom(send, tab, limit) {
	const generation = nextRefGeneration(tab.id);
	const payload = await send('Runtime.evaluate', {
		expression: `(() => {
			const H = (${pageFrameHelpers.toString()})();
			const ATTR = 'data-dsh-ref';
			const GEN = ${generation};
			const clip = ${CLIP_FN_SOURCE};
			const walked = H.walkDocs(document);
			for (const entry of walked.docs) {
				entry.doc.querySelectorAll('[' + ATTR + ']').forEach((el) => el.removeAttribute(ATTR));
			}
			const nodes = [];
			for (const entry of walked.docs) {
				for (const el of entry.doc.querySelectorAll(${JSON.stringify(SNAPSHOT_SELECTOR)})) {
					if ((${pageIsHoldNode.toString()})(el)) continue;
					nodes.push({ el, path: entry.path });
				}
			}
			const items = [];
			let n = 0;
			for (const node of nodes) {
				if (items.length >= ${limit}) break;
				const el = node.el;
				const r = el.getBoundingClientRect();
				if (r.width === 0 && r.height === 0) continue;
				const ref = 'e' + (++n);
				/* Attribute carries the generation; the payload keeps the bare ref, so what
				   the model sees is unchanged. */
				el.setAttribute(ATTR, 'g' + GEN + ':' + ref);
				const win = el.ownerDocument && el.ownerDocument.defaultView;
				const isField = !!(win && ((win.HTMLInputElement && el instanceof win.HTMLInputElement)
					|| (win.HTMLTextAreaElement && el instanceof win.HTMLTextAreaElement)));
				const isSelect = !!(win && win.HTMLSelectElement && el instanceof win.HTMLSelectElement);
				const tr = H.topRect(el);
				const frame = node.path.length > 0 ? node.path.join(' >>> ') : undefined;
				items.push({
					ref, tag: el.tagName.toLowerCase(),
					type: el.getAttribute('type') || undefined,
					role: el.getAttribute('role') || undefined,
					name: clip(el.getAttribute('aria-label') || el.getAttribute('placeholder')
						|| (el.textContent || '').trim().replace(/\\s+/g, ' '), 80) || undefined,
					value: isField || isSelect ? clip(String(el.value ?? ''), 60) : undefined,
					href: el.hasAttribute && el.hasAttribute('href') ? el.href : undefined,
					rect: { x: Math.round(tr.x), y: Math.round(tr.y), w: Math.round(tr.w), h: Math.round(tr.h) },
					...(frame === undefined ? {} : { frame }),
				});
			}
			return { tabId: ${tab.id}, title: document.title, url: location.href, total: nodes.length, generation: GEN, items,
				...(walked.crossOrigin > 0 ? { crossOriginFrames: walked.crossOrigin } : {}) };
		})()`,
		awaitPromise: false, returnByValue: true, userGesture: true,
	}).then((res) => {
		if (res.exceptionDetails) throw new Error(res.exceptionDetails.text);
		return res.result.value;
	});
	payload.limitedTo = limit;
	return payload;
}

/* --------------------------------------------------- snapshot: a11y (AX) mode */

/**
 * Roles an agent can actually act on. Chrome computes these (including the
 * accessible name, which is what makes this survive a DOM redesign), so the list
 * is deliberately an allow-list: internal nodes like `GenericContainer`,
 * `StaticText` and `InlineTextBox` would otherwise dominate the tree and eat the
 * whole `limit` budget on a text-heavy page.
 */
const AX_ACTIONABLE_ROLES = new Set([
	'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'menuitem',
	'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'checkbox', 'switch',
	'slider', 'spinbutton', 'tab', 'treeitem', 'gridcell', 'columnheader', 'rowheader',
]);

/**
 * Runs in the page: returns null for anything invisible (so no ref is consumed
 * and no attribute is left behind), otherwise stamps the ref and reports back
 * what the DOM node actually is. One round trip per kept element.
 */
const AX_STAMP_FN = 'function(ref){'
	+ 'var H = (' + pageFrameHelpers.toString() + ')();'
	+ 'var clip = ' + CLIP_FN_SOURCE + ';'
	+ 'var r = H.topRect(this);'
	+ 'if (r.w === 0 && r.h === 0) return null;'
	// 接管浮层自己也是「可操作」的（卡片上有个按钮），但它属于扩展、不属于页面：
	// 让它进快照，模型就会看到自己刚挂上去的那句话和一个「中止模型操作」按钮。
	+ 'var hold = this.closest ? this.closest("[data-dsh-hold]") : null;'
	+ 'if (hold) return { ownOverlay: true };'
	+ 'this.setAttribute("data-dsh-ref", ref);'
	+ 'return {'
	+ ' tag: this.tagName.toLowerCase(),'
	+ ' type: (this.type ? String(this.type) : undefined),'
	+ ' href: (this.href ? String(this.href) : undefined),'
	+ ' value: (this.value === undefined || this.value === null) ? undefined : clip(String(this.value), 60),'
	+ ' rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) },'
	+ ' frame: H.framePathOf(this) || undefined'
	+ '};'
	+ '}';

/**
 * AX mode: read Chrome's accessibility tree, then stamp the **same**
 * `data-dsh-ref` attribute onto the real DOM node behind each interesting a11y
 * node. That keeps the ref contract intact — `browser_click` / `browser_type`
 * still resolve `[data-dsh-ref="e7"]` — while the agent gets `role` + accessible
 * `name` instead of a guessed selector.
 */
async function snapshotViaAx(send, tab, limit) {
	await send('DOM.enable').catch(() => {});
	await send('Accessibility.enable').catch(() => {});
	const generation = nextRefGeneration(tab.id);
	// Clear refs from a previous snapshot first: a stale attribute would otherwise
	// let an old ref click whatever is on screen now. Same-origin frames are
	// stamped too, so they have to be cleared too.
	const pageInfo = await send('Runtime.evaluate', {
		expression: `(() => {
			const H = (${pageFrameHelpers.toString()})();
			const walked = H.walkDocs(document);
			for (const entry of walked.docs) {
				entry.doc.querySelectorAll("[data-dsh-ref]").forEach((el) => el.removeAttribute("data-dsh-ref"));
			}
			return { title: document.title, url: location.href, crossOriginFrames: walked.crossOrigin };
		})()`,
		returnByValue: true,
	}).then((r) => (r.result && r.result.value) || {}).catch(() => ({}));
	const tree = await send('Accessibility.getFullAXTree');
	const nodes = (tree && tree.nodes) || [];
	if (!Array.isArray(nodes)) throw new Error('Accessibility.getFullAXTree 没有返回 nodes');
	const candidates = nodes.filter((node) => node
		&& node.ignored !== true
		&& node.backendDOMNodeId !== undefined
		&& AX_ACTIONABLE_ROLES.has(String(node.role && node.role.value || '').toLowerCase()));
	const items = [];
	const skipped = { unresolved: 0, invisible: 0, ownOverlay: 0 };
	for (const node of candidates) {
		if (items.length >= limit) break;
		const ref = 'e' + (items.length + 1);
		let resolved = null;
		try {
			resolved = await send('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId });
		} catch {
			resolved = null;
		}
		const objectId = resolved && resolved.object && resolved.object.objectId;
		if (!objectId) { skipped.unresolved += 1; continue; }
		let call = null;
		try {
			call = await send('Runtime.callFunctionOn', {
				// The DOM attribute gets `g<gen>:e<n>`; the model-facing ref stays `e<n>`.
				objectId, functionDeclaration: AX_STAMP_FN, arguments: [{ value: 'g' + generation + ':' + ref }], returnByValue: true,
			});
		} catch {
			skipped.unresolved += 1;
			continue;
		}
		const geo = call && call.result ? call.result.value : null;
		if (call && call.exceptionDetails) { skipped.unresolved += 1; continue; }
		// null means invisible: the stamp function refused to write the attribute,
		// so this ref number is simply reused by the next candidate.
		// 我们自己的接管浮层：不是页面内容，跳过（也不占 ref 编号）。
		if (geo && geo.ownOverlay === true) { skipped.ownOverlay += 1; continue; }
		if (!geo) { skipped.invisible += 1; continue; }
		items.push({
			ref,
			tag: geo.tag,
			role: String(node.role && node.role.value || '').toLowerCase() || undefined,
			name: clipText(String(node.name && node.name.value || '').replace(/\s+/g, ' '), 80) || undefined,
			type: geo.type,
			href: geo.href,
			value: geo.value,
			rect: geo.rect,
			...(geo.frame === undefined ? {} : { frame: geo.frame }),
		});
	}
	return {
		tabId: tab.id,
		mode: 'ax',
		title: pageInfo.title,
		url: pageInfo.url,
		// total 是「页面上可操作的元素数」：我们自己的浮层不属于页面，别算进去。
		total: candidates.length - skipped.ownOverlay,
		ax: { nodes: nodes.length, candidates: candidates.length, ...skipped },
		items,
		generation,
		...(pageInfo.crossOriginFrames > 0 ? { crossOriginFrames: pageInfo.crossOriginFrames } : {}),
		limitedTo: limit,
	};
}

/**
 * Per-tab snapshot chain.
 *
 * Snapshot = "clear all refs, then stamp a freshly numbered set", and commands are
 * dispatched concurrently, so two snapshots on one tab would interleave those two
 * phases. The observable damage is duplicate `data-dsh-ref` values across elements,
 * which turns a ref click into a coin flip. Serialising per tab makes the pair atomic.
 *
 * Rejections are swallowed into the chain so one failed snapshot cannot wedge the tab
 * forever; the caller still gets the real rejection through the returned promise.
 */
const snapshotChains = new Map();

function withSnapshotLock(tabId, run) {
	const previous = snapshotChains.get(tabId) ?? Promise.resolve();
	const mine = previous.then(run, run);
	// `tail` never rejects, so a failed snapshot cannot wedge the tab's chain forever;
	// the caller still gets the real rejection through `mine`.
	const tail = mine.then(() => {}, () => {});
	snapshotChains.set(tabId, tail);
	void tail.then(() => {
		// Leave nothing behind once this was the last one, so closed tabs do not leak.
		if (snapshotChains.get(tabId) === tail) snapshotChains.delete(tabId);
	});
	return mine;
}

async function cmdSnapshot(params) {
	const tab = await resolveTab(params.tabId);
	const limit = Math.min(200, Math.max(1, Number(params.limit) || 120));
	const wantAx = String(params.mode ?? params.source ?? 'dom').toLowerCase() === 'ax';
	// Serialised per tab. A snapshot is "clear every ref, then stamp a fresh numbered set",
	// and the bridge dispatches commands without awaiting, so two of them can interleave:
	// A clears, B clears, then A stamps e1 and B stamps e1 on a *different* element. The
	// page is then left holding duplicate `data-dsh-ref="e1"` values, and clicking a ref
	// picks whichever one `querySelector` happens to return first — a wrong-element click
	// produced entirely by timing. This is the "快照串行" half of the deferred list; the
	// "ref 代次" half (making a ref from an older snapshot fail loudly instead of silently
	// resolving to a renumbered one) is still open, see CHANGELOG.
	return withSnapshotLock(tab.id, () => withCDP(tab.id, async (send) => {
		await send('Runtime.enable').catch(() => {});
		if (!wantAx) return snapshotViaDom(send, tab, limit);
		try {
			return await snapshotViaAx(send, tab, limit);
		} catch (error) {
			// A page (or an older Chrome) that will not give us an accessibility
			// tree must still produce a usable snapshot: fall back to the DOM
			// selectors and say out loud that we did.
			const payload = await snapshotViaDom(send, tab, limit);
			payload.mode = 'dom';
			payload.axFallback = String((error && error.message) || error);
			return payload;
		}
	}));
}

const COMMANDS = {
	ping: cmdPing, 'browser.info': cmdBrowserInfo,
	'tabs.list': cmdTabsList, 'tabs.open': cmdTabsOpen, 'tabs.close': cmdTabsClose, 'tabs.closeMany': cmdTabsCloseMany, 'tabs.activate': cmdTabsActivate,
	'tabs.back': cmdTabsBack, 'tabs.forward': cmdTabsForward,
	'tabs.group': cmdTabGroup, 'tabs.ungroup': cmdTabUngroup,
	nav: cmdNav, eval: cmdEval, content: cmdContent, find: cmdFind,
	click: cmdClick, input: cmdInput, press: cmdPress, scroll: cmdScroll,
	snapshot: cmdSnapshot, screenshot: cmdScreenshot,
	wait: cmdWait, dialog: cmdDialogPolicy,
	'console.log': cmdConsoleLog, 'network.log': cmdNetworkLog, 'network.clear': cmdNetworkClear,
	pdf: cmdPdf, emulate: cmdEmulate, archive: cmdArchive, metrics: cmdMetrics, cdp: cmdCdp,
	'windows.list': cmdWindowsList, 'windows.open': cmdWindowsOpen, 'windows.update': cmdWindowsUpdate,
	'windows.close': cmdWindowsClose, 'windows.moveTab': cmdWindowsMoveTab,
	'cookies.get': cmdCookiesGet, 'cookies.set': cmdCookiesSet, 'cookies.remove': cmdCookiesRemove,
	hold: cmdHold,
};

/**
 * Explicit wait primitive: poll until a selector appears, page text contains
 * a string, or a predicate function returns truthy. Polls inside the page via
 * requestAnimationFrame-ish loop (50ms interval) — no bridge round-trips.
 */
async function cmdWait(params) {
	const tab = await resolveTab(params.tabId);
	const timeoutMs = Math.min(120_000, Math.max(100, Number(params.timeoutMs) || 15_000));
	let condition;
	if (params.selector) {
		condition = `!!document.querySelector(${JSON.stringify(String(params.selector))})`;
	} else if (typeof params.text === 'string') {
		condition = `(document.body && document.body.innerText.includes(${JSON.stringify(params.text)}))`;
	} else if (typeof params.fn === 'string' && params.fn.length > 0) {
		// Accept both a predicate function ("() => x.ready") and a bare boolean
		// expression ("x.ready === true"): call function values, evaluate
		// everything else as-is.
		condition = `(() => { const f = (${params.fn}); return typeof f === 'function' ? Boolean(f()) : Boolean(f); })()`;
	} else {
		throw new Error('provide one of selector, text, or fn');
	}
	return withCDP(tab.id, async (send) => {
		const started = Date.now();
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
		// One evaluate must answer within this slice, otherwise the page is treated as
		// not answering (a native dialog with policy `manual` blocks the renderer, so
		// Runtime.evaluate simply never returns).
		const ATTEMPT_SLICE_MS = 1000;
		const BLOCKED = Symbol('blocked');
		let unresponsive = 0;
		for (;;) {
			// Re-checked every iteration (v1.8.3): a wait can run for two minutes, and the
			// panic switch is only credible if pressing it also stops what is already
			// running. Without this the wait kept polling and then returned `{waited}` as
			// if nothing had happened — the user froze the browser and it carried on.
			if (hardLocked) throw new Error(hardLockRefusal('wait'));
			const remaining = timeoutMs - (Date.now() - started);
			if (remaining <= 0) throw new Error(`wait timeout after ${timeoutMs}ms`);
			const res = await Promise.race([
				send('Runtime.evaluate', {
					expression: condition,
					awaitPromise: false, returnByValue: true, userGesture: true,
				}).catch(() => ({ result: { value: false } })),
				sleep(Math.min(ATTEMPT_SLICE_MS, remaining)).then(() => BLOCKED),
			]);
			if (res === BLOCKED) {
				// Never block on a renderer that is not answering: give up after two
				// unanswered slices instead of hanging until the bridge's own timeout, and
				// say why, because "wait hangs forever" is otherwise indistinguishable
				// from a slow page.
				unresponsive += 1;
				// Budget exhausted first is the MORE accurate report: the caller's own
				// timeout did elapse. Which of these two wins used to depend on a ~1ms race
				// between the second slice and the budget check, so the same call could
				// report either message (CI and a local run disagreed on exactly that).
				// Checking the budget first makes the outcome deterministic.
				if (Date.now() - started >= timeoutMs) throw new Error(`wait timeout after ${timeoutMs}ms`);
				if (unresponsive >= 2) {
					throw new Error(
						`wait: the page did not answer ${unresponsive} times (~${ATTEMPT_SLICE_MS}ms each) — a native dialog is probably blocking the renderer `
						+ '(policy "manual" keeps dialogs open). This wait touched nothing; answer the dialog (browser_dialog policy "accept"), then retry.',
					);
				}
				continue;
			}
			unresponsive = 0;
			if (res.exceptionDetails) throw new Error(`wait condition error: ${res.exceptionDetails.text}`);
			if (res.result.value === true) return { tabId: tab.id, waited: Date.now() - started };
			if (Date.now() - started >= timeoutMs) throw new Error(`wait timeout after ${timeoutMs}ms`);
			await sleep(50);
		}
	});
}

/**
 * Read or set the native-dialog auto-answer policy. Passing `policy`
 * ('accept' | 'dismiss' | 'manual') sets it; omitting it is a read. Always
 * returns {policy, recent} — the last 10 answered dialogs, so a caller can
 * verify one actually fired.
 */
async function cmdDialogPolicy(params) {
	if (params?.policy !== undefined) {
		const p = String(params.policy);
		if (!['accept', 'dismiss', 'manual'].includes(p)) throw new Error(`invalid dialog policy: ${p}`);
		dialogPolicy = p;
		// Switching policy is also how a stuck "manual" dialog gets released: answer
		// whatever is currently open on every tab we know is blocked, so the caller does
		// not have to reload the page to get its renderer back.
		if (p !== 'manual' && openDialogs.size > 0) {
			for (const tabId of [...openDialogs]) {
				await new Promise((resolve) => {
					chrome.debugger.sendCommand(
						{ tabId },
						'Page.handleJavaScriptDialog',
						{ accept: p === 'accept' },
						() => { void chrome.runtime.lastError; resolve(); },
					);
				});
				openDialogs.delete(tabId);
			}
		}
	}
	return { policy: dialogPolicy, recent: dialogLog.slice(-10), blockedTabs: [...openDialogs] };
}

/* ------------------------------------------------------------ popup link */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
	if (msg?.type === 'bridgeStatus') {
		// Identity is loaded by now (init awaits it); the await keeps the popup honest
		// on the very first open, when the service worker may still be starting.
		loadInstance().then((who) => {
			sendResponse({ state: wsState, cfg, helloInfo, lastError, locked: hardLocked, lockReason: hardLocked ? hardLockReason : 'none', instance: who });
		}).catch(() => {
			sendResponse({ state: wsState, cfg, helloInfo, lastError, locked: hardLocked, lockReason: hardLocked ? hardLockReason : 'none' });
		});
		return true;
	}
	if (msg?.type === 'instanceSetLabel') {
		// Rename is announced on the SAME socket: the id does not change, so the bridge
		// updates the label in place instead of treating it as a new browser.
		setInstanceLabel(msg.label)
			.then(async (who) => {
				await sendHello();
				sendResponse({ instance: who });
			})
			.catch((err) => sendResponse({ error: String((err && err.message) || err) }));
		return true;
	}
	if (msg?.type === 'lockSet') {
		// The lock is set from the popup only (see the local-lock section): this
		// channel cannot be reached by the bridge, so "unlock from the browser"
		// is enforced by where the code lives, not by who asks nicely.
		// Fail closed: only an explicit `locked: false` unlocks, so a malformed
		// message cannot quietly unfreeze the browser.
		setHardLock(msg.locked !== false)
			.then((locked) => sendResponse({ locked }))
			.catch((err) => sendResponse({ locked: hardLocked, error: String((err && err.message) || err) }));
		return true;
	}
	if (msg?.type === 'reconnect') {
		manualDisconnect = false;
		backoffAttempt = 0;
		disconnectNow();
		loadConfig().then(() => { connect(); sendResponse({ started: true }); });
		return true;
	}
	if (msg?.type === 'disconnect') {
		manualDisconnect = true;
		disconnectNow();
		sendResponse({ started: true });
		return false;
	}
	return false;
});

/* -------------------------------------------------------------- lifecycle */

async function init() {
	await loadConfig();
	// 身份先落盘再连：hello 必须第一帧就带 id，否则这个 profile 会落进桥的
	// legacy 单槽，第二个 profile 一上来就把它替换掉（多实例共存的前提）。
	await loadInstance();
	// 先把本地锁读出来再连：service worker 被回收后重新唤醒时，如果只有第一条命令
	// 才触发重读，那段时间图标上显示的是绿色 ON —— 用户以为锁着，桥那边却一切正常。
	await syncHardLock();
	connect();
}

chrome.runtime.onInstalled.addListener(() => init());
chrome.runtime.onStartup.addListener(() => init());
init();
