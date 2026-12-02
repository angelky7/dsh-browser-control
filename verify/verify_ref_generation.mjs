// ref 代次台（v1.8.2）。
//
// 要拦的是什么：**ref 是页面状态，而每一次快照都会清空并重新编号**。所以
// 快照 #1 发给调用方的 `e3`，在快照 #2 跑完之后**静默地**指向了另一个元素——一次
// 按旧 ref 的点击就落到调用方从没看过的位置上。v1.8.1 之前这没有任何护栏。
//
// 这一版把它变成可判定的：
//   · 扩展把代次写进属性值（`g2:e3`），属性是页面状态，代次跟着它走；
//   · 插件记住本会话在这个标签页上看到的代次，点击/输入时把它带上；
//   · 过期代次 ⇒ **在发出任何命令之前**报错，说清「这个 ref 属于快照 #1，现在是 #2」；
//   · 老插件（不带代次的裸 `e3`）按**当前**代次解释——升级扩展不会打断老插件。
//
// 本台子分两段：A 段跑真实扩展代码 + 迷你 DOM（证明属性上的代次、过期拒绝、裸 ref 归一），
// B 段跑真插件 + 假扩展（证明 ref → 带代次选择器，以及快照回执带 refGeneration）。
import { runInContext, createContext } from "node:vm";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bootBackground } from "./ext_harness.mjs";
import { Config, apply } from "../lib/index.js";

const CANDIDATE = process.argv[2];
let fails = 0;
const check = (name, ok, detail = "") => {
	if (!ok) fails++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};
const errOf = (p) => p.then(() => null, (e) => String(e?.message ?? e));

/* ------------------------------------------------------------------ mini DOM */
// 只覆盖快照/查找那条路用到的选择器形状：tag、[attr]、[attr="v"]，逗号分隔取并集。
function matches(el, selector) {
	return String(selector).split(",").map((s) => s.trim()).filter(Boolean).some((one) => {
		let rest = one;
		const attrs = [...rest.matchAll(/\[([^\]=\s]+)(?:="([^"]*)")?\]/g)];
		for (const m of attrs) {
			const [, name, value] = m;
			if (!(name in el.attrs)) return false;
			if (value !== undefined && String(el.attrs[name]) !== value) return false;
			rest = rest.replace(m[0], "");
		}
		const tag = rest.trim().toLowerCase();
		return tag === "" || el.tagName.toLowerCase() === tag;
	});
}

class FakeElement {
	constructor(tag, attrs = {}, rect = { left: 0, top: 0, width: 10, height: 10 }) {
		this.tagName = tag.toUpperCase();
		this.attrs = { ...attrs };
		this.rect = rect;
		this.textContent = attrs.text ?? "";
		this.value = attrs.value ?? "";
		this.id = attrs.id ?? "";
		this.ownerDocument = null;
	}
	getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null; }
	hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); }
	setAttribute(name, value) { this.attrs[name] = String(value); }
	removeAttribute(name) { delete this.attrs[name]; }
	getBoundingClientRect() { return { ...this.rect }; }
}

class FakeDoc {
	constructor(title, url) {
		this.title = title;
		this.url = url;
		this.documentElement = {};
		this.defaultView = null;
		this._elements = [];
	}
	register(el) { this._elements.push(el); el.ownerDocument = this; return el; }
	querySelectorAll(selector) { return this._elements.filter((el) => matches(el, selector)); }
	querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

/** 让 Runtime.evaluate 在迷你 DOM 里真的执行扩展注入的表达式。 */
function wirePage(model, doc) {
	const sandbox = { Math, String, Number, Object, Array, JSON, Boolean, isNaN, parseInt, parseFloat, document: doc, location: { href: doc.url }, console, setTimeout };
	sandbox.window = sandbox;
	const context = createContext(sandbox);
	model.dbg.results["Runtime.evaluate"] = (params) => {
		try {
			const value = runInContext(String(params?.expression ?? ""), context, { filename: "page.js" });
			return { result: { value: value === undefined ? null : JSON.parse(JSON.stringify(value)) } };
		} catch (error) {
			return { exceptionDetails: { text: String(error?.message ?? error) } };
		}
	};
}

function buildDoc() {
	const doc = new FakeDoc("Refs", "https://refs.test/");
	const a = doc.register(new FakeElement("a", { href: "/a", text: "Alpha" }, { left: 0, top: 0, width: 40, height: 12 }));
	const b = doc.register(new FakeElement("button", { text: "Beta" }, { left: 0, top: 20, width: 40, height: 12 }));
	const c = doc.register(new FakeElement("button", { text: "Gamma" }, { left: 0, top: 40, width: 40, height: 12 }));
	return { doc, a, b, c };
}

/* ============================== A 段：真实扩展代码 ============================== */
{
	const { model, ctx, sandbox } = await bootBackground(CANDIDATE ? { backgroundPath: CANDIDATE } : {});
	const tabId = model.addTab(1, "https://refs.test/");
	const page = buildDoc();
	wirePage(model, page.doc);

	// --- 第一次快照：代次 1，属性带代次，回执里的 ref 仍是裸的 ---
	const snap1 = await ctx.cmdSnapshot({ tabId });
	check("A 快照 #1：回执带 generation=1", snap1?.generation === 1, JSON.stringify(snap1?.generation));
	check("A 快照 #1：模型可见的 ref 仍是裸 e1/e2（不暴露代次）",
		Array.isArray(snap1?.items) && snap1.items.length === 3 && snap1.items[0].ref === "e1" && snap1.items[2].ref === "e3",
		JSON.stringify(snap1?.items?.map((i) => i.ref)));
	check("A 快照 #1：DOM 属性写成 g1:e1 / g1:e2 / g1:e3",
		page.a.getAttribute("data-dsh-ref") === "g1:e1"
		&& page.b.getAttribute("data-dsh-ref") === "g1:e2"
		&& page.c.getAttribute("data-dsh-ref") === "g1:e3",
		[page.a, page.b, page.c].map((el) => el.getAttribute("data-dsh-ref")).join(","));

	// --- 第二次快照：代次 2，旧属性全被清掉 ---
	const snap2 = await ctx.cmdSnapshot({ tabId });
	check("A 快照 #2：代次递增到 2", snap2?.generation === 2, JSON.stringify(snap2?.generation));
	check("A 快照 #2：属性全部换成 g2:*（旧的 g1:* 已被清掉）",
		page.a.getAttribute("data-dsh-ref") === "g2:e1" && page.b.getAttribute("data-dsh-ref") === "g2:e2",
		[page.a, page.b].map((el) => el.getAttribute("data-dsh-ref")).join(","));

	// --- 过期 ref：必须在发出命令之前拒绝，并说清是哪一次快照 ---
	const stale = await errOf(ctx.runCommand("find", { tabId, selector: '[data-dsh-ref="g1:e1"]' }));
	check("A 过期 ref：被拒绝（不是 element not found）",
		stale !== null && /stale ref/.test(stale), String(stale).slice(0, 120));
	check("A 过期 ref：错误说清「来自快照 #1、当前是 #2」",
		stale !== null && /snapshot #1/.test(stale) && /current snapshot is #2/.test(stale), String(stale).slice(0, 200));
	check("A 过期 ref：错误里给出下一步（重新快照）",
		stale !== null && /browser_snapshot/.test(stale), String(stale).slice(0, 200));

	// --- 当前代次：照常工作 ---
	const fresh = await ctx.runCommand("find", { tabId, selector: '[data-dsh-ref="g2:e2"]' }).catch((e) => ({ error: String(e?.message ?? e) }));
	check("A 当前代次 ref：正常解析到 Beta", fresh?.count === 1 && fresh?.items?.[0]?.tag === "button",
		JSON.stringify({ count: fresh?.count, tag: fresh?.items?.[0]?.tag, error: fresh?.error }));

	// --- 老插件发裸 ref：按当前代次解释，照常工作（升级扩展不打断老插件） ---
	const plain = await ctx.runCommand("find", { tabId, selector: '[data-dsh-ref="e3"]' }).catch((e) => ({ error: String(e?.message ?? e) }));
	check("A 裸 ref（老插件）：归一化到当前代次后仍能解析",
		plain?.count === 1, JSON.stringify({ count: plain?.count, error: plain?.error }));

	// --- 一个从没快照过的标签页：裸 ref 原样下传，页面如实回答「没有匹配」 ---
	const tab2 = model.addTab(2, "https://refs2.test/");
	const page2 = buildDoc();
	wirePage(model, page2.doc);
	const noSnap = await ctx.runCommand("find", { tabId: tab2, selector: '[data-dsh-ref="e1"]' })
		.catch((e) => ({ error: String(e?.message ?? e) }));
	check("A 没有快照的标签页：裸 ref 不被编造代次（如实 0 个匹配，而不是凭空命中）",
		noSnap?.error === undefined && noSnap?.count === 0,
		JSON.stringify({ count: noSnap?.count, error: noSnap?.error }));

	// --- 清理：代次按标签页记账，且随快照递增 ---
	check("A 代次记账：tab 1 上的代次已推进到 2",
		runInContext(`refGenerations.get(${tabId})`, sandbox) === 2,
		String(runInContext(`refGenerations.get(${tabId})`, sandbox)));
	check("A 代次记账：只给真正快照过的标签页开条目（没快照的那个不在表里）",
		runInContext(`refGenerations.has(${tab2})`, sandbox) === false,
		String(runInContext("refGenerations.size", sandbox)));
}

/* ============================== B 段：真实插件 ============================== */
{
	const STATE = await mkdtemp(path.join(tmpdir(), "dsh-refgen-"));
	const PORT = 9817;
	const TOKEN = "ref-generation-test";
	const tools = [];
	const config = Config({ stateDir: STATE, enabled: true, port: PORT, token: TOKEN, shotsDir: path.join(STATE, "shots") });
	const settingsService = { register(_ns, schema, options) { const value = schema(options?.base ?? config); return { get: () => value, watch: () => {}, set: () => {} }; } };
	const pctx = {
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
		fiber: { state: 2, uid: 1 },
		effect: () => {},
		inject: (deps, cb) => { if (deps.includes("settings")) cb({ settings: settingsService, logger: pctx.logger }); },
		tools: { register: (def) => tools.push(def) },
		systemPrompt: { section: () => {} },
	};
	apply(pctx, config);
	await new Promise((r) => setTimeout(r, 400));

	const received = [];
	const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${TOKEN}`);
	await new Promise((resolve) => {
		ws.onopen = () => {
			ws.send(JSON.stringify({
				type: "hello", client: "fake", version: "1.8.2", protocol: 1,
				browser: { name: "fake", version: "1", ua: "" },
				capabilities: ["snapshot", "click", "input", "find", "browser.info", "tabs.list"],
			}));
			resolve();
		};
		ws.onmessage = (ev) => {
			const msg = JSON.parse(ev.data);
			if (msg.type !== "command") return;
			received.push({ command: msg.command, params: msg.params ?? {} });
			const result = msg.command === "snapshot"
				? { tabId: 7, title: "T", url: "https://t.test/", total: 3, generation: 7, items: [{ ref: "e1", tag: "a" }, { ref: "e2", tag: "button" }] }
				: { tabId: 7, clicked: true, count: 1, items: [{ tag: "button" }] };
			ws.send(JSON.stringify({ type: "result", id: msg.id, ok: true, result }));
		};
		setTimeout(resolve, 400);
	});
	await new Promise((r) => setTimeout(r, 150));

	const tool = (n) => tools.find((t) => t.name === n);
	const run = (name, args, agentId) => tool(name).execute(args, { signal: new AbortController().signal, ...(agentId === undefined ? {} : { agent: { id: agentId } }) })
		.then((r) => ({ ok: true, value: r }), (e) => ({ ok: false, error: String(e?.message ?? e) }));
	const last = () => received[received.length - 1];

	// 快照回执带 refGeneration，且 generation 不会被塞进发给扩展的 params
	const snap = await run("browser_snapshot", { tabId: 7 }, "s1");
	check("B 快照：回执带 refGeneration=7", snap.ok && snap.value?.refGeneration === 7, JSON.stringify(snap.value?.refGeneration));
	check("B 快照：发给扩展的 params 里没有 generation（它是回执字段，不是入参）",
		last().params.generation === undefined, JSON.stringify(last().params));

	// 同一个会话按 ref 点击：选择器必须带上代次
	await run("browser_click", { tabId: 7, ref: "e2" }, "s1");
	check("B 点击：ref e2 被翻成 [data-dsh-ref=\"g7:e2\"]",
		last().params.selector === '[data-dsh-ref="g7:e2"]', String(last().params.selector));

	// 另一个会话没快照过：不该凭空用别人的代次
	await run("browser_click", { tabId: 7, ref: "e2" }, "s2");
	check("B 另一个会话：没有自己的快照时不带代次（扩展按当前代次解释）",
		last().params.selector === '[data-dsh-ref="e2"]', String(last().params.selector));

	// 没有 agent 身份（HTTP 面）：同样走裸 ref
	await run("browser_click", { tabId: 7, ref: "e2" });
	check("B 无会话身份：裸 ref（老行为）", last().params.selector === '[data-dsh-ref="e2"]', String(last().params.selector));

	// CSS 选择器完全不受影响
	await run("browser_click", { tabId: 7, selector: ".submit" }, "s1");
	check("B CSS 选择器：原样传递，不掺代次", last().params.selector === ".submit", String(last().params.selector));

	// 输出 schema 认这个新字段（closed schema，漏了会被宿主判违规）
	const { validateJsonSchemaValue } = await import("@deepseek-ai/dsh-tools");
	const violations = validateJsonSchemaValue(tool("browser_snapshot").output.schema, snap.value, "value");
	check("B 快照回执过自己的 closed schema（refGeneration 已声明）", violations.length === 0, violations.join(" | "));

	ws.close();
}

console.log(fails === 0 ? "全部通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);