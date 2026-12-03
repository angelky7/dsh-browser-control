// CDP 超时与弹窗归因的台子（v1.8.4）。
//
// 要拦的是什么：**一个被原生弹窗冻住的渲染器，能把任何一条命令拖成「桥超时」**。
//
// `policy:"manual"` 是故意让弹窗留在页面上的（用户可能想自己读一遍）。代价是渲染进程
// 停住，`Runtime.evaluate` 的 Promise **永不 settle**。v1.8.3 只在 `wait` 里加了分片，
// 其余 `withCDP` 调用点仍然直挺挺地 await 下去——最后是桥那边的 60s 兜底超时，而且报
// 出来的话术是「桥超时」，与「扩展掉线」长得一模一样，排查成本极高。
//
// 台子的关键：被冻住的渲染器**仍然会应答 domain enable**，卡住的只有页面求值。
// 所以假件只让 `Runtime.evaluate` 永不回调，其余照常应答——否则每条命令都要先等两次
// 10s 的 enable 超时，台子自己就先挂了（第一版就是这么挂的）。
//
// 本台子钉死：
//   A) 单次 CDP 调用有自身上限，不再等桥的 60s；
//   B) 已知该标签页有未应答弹窗时，超时要**说出真正的原因**并给出可操作下一步；
//   C) 超时**绝不**走 withCDP 的「重连重放」路径——重放会让副作用发生两次；
//   D) 切回 accept/dismiss 会把卡住的弹窗真的处理掉，并把该标签页从阻塞名单里去掉；
//   E) 弹窗被用户自己关掉（Chrome 发 Page.javascriptDialogClosed）后不再冤枉该标签页。
import { runInContext } from "node:vm";
import { bootBackground } from "./ext_harness.mjs";

const CANDIDATE = process.argv[2];
const TIMEOUT_MS = 10_000; // DBG_TIMEOUT_MS
const GRACE_MS = 600;
let fails = 0;
const check = (name, ok, detail = "") => {
	if (!ok) fails++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evalIn = (ctx, expr) => runInContext(expr, ctx);

/** 起一份扩展；「页面求值回不回答」由台子控制。 */
async function boot({ hangEvaluate = true } = {}) {
	const opts = CANDIDATE ? { backgroundPath: CANDIDATE } : {};
	const { model, ctx, sandbox } = await bootBackground(opts);
	const tabId = model.addTab(1, "https://blocked.test/");
	let hang = hangEvaluate;
	const sent = [];
	sandbox.chrome.debugger.sendCommand = (target, method, params, callback) => {
		sent.push({ tabId: target?.tabId, method, params });
		if (hang && method === "Runtime.evaluate") return; // 渲染器冻住：永不回调
		callback?.(method === "Runtime.evaluate" ? { result: { value: true } } : {});
	};
	return { model, ctx, sandbox, tabId, sent, setHang: (v) => { hang = v; } };
}

/** 观察一个可能永不 settle 的 promise；绝不直接 await 它。 */
function observe(promise) {
	const state = { outcome: "pending", message: undefined, code: undefined, startedAt: Date.now(), settledAt: undefined };
	const mark = () => { state.settledAt = Date.now(); };
	promise.then(
		() => { state.outcome = "resolved"; mark(); },
		(error) => {
			state.outcome = "rejected";
			state.message = String(error?.message ?? error);
			state.code = error?.code;
			mark();
		},
	);
	state.elapsed = () => (state.settledAt === undefined ? Infinity : state.settledAt - state.startedAt);
	return state;
}

/* A —— 单次 CDP 调用不再等桥的 60s */
{
	const { ctx, tabId } = await boot();
	const state = observe(ctx.runCommand("content", { tabId }));
	await sleep(TIMEOUT_MS + GRACE_MS);
	check("A 冻住的渲染器：命令在自身上限附近结束，而不是等桥的 60s",
		state.outcome !== "pending" && state.elapsed() < TIMEOUT_MS + 500,
		`${state.outcome} 在 ${state.elapsed()}ms 结束`);
	check("A 错误码是 cdp_timeout（桥侧据此归类，而不是当成掉线）",
		state.code === "cdp_timeout", String(state.code));
}

/* B —— 已知有未应答弹窗时，超时要说真正的原因 */
{
	const { ctx, tabId } = await boot();
	evalIn(ctx, `openDialogs.add(${tabId}); dialogPolicy = 'manual';`);
	const state = observe(ctx.runCommand("content", { tabId }));
	await sleep(TIMEOUT_MS + GRACE_MS);
	check("B 有未应答弹窗：错误里点名「弹窗挡住了渲染器」",
		state.outcome === "rejected" && /native dialog/i.test(String(state.message)),
		String(state.message).slice(0, 150));
	check("B 有未应答弹窗：给出可操作下一步（切 dialog policy）",
		state.outcome === "rejected" && /browser_dialog/.test(String(state.message)),
		String(state.message).slice(0, 220));
}

/* C —— 超时不许触发重连重放（否则副作用翻倍） */
{
	const { ctx, tabId, sent } = await boot();
	const state = observe(ctx.runCommand("content", { tabId }));
	await sleep(TIMEOUT_MS + GRACE_MS);
	const attaches = sent.filter((s) => s.method === "Page.enable").length;
	check("C 超时后没有重新 attach（没走 cdp_detached 的透明重试路径）",
		state.code === "cdp_timeout" && attaches === 1, `Page.enable 次数=${attaches}`);
}

/* D —— 切回 accept 会真的把卡住的弹窗处理掉 */
{
	const { ctx, tabId, sent } = await boot({ hangEvaluate: false });
	evalIn(ctx, `openDialogs.add(${tabId}); dialogPolicy = 'manual';`);
	const result = await ctx.cmdDialogPolicy({ policy: "accept" });
	const handled = sent.filter((s) => s.method === "Page.handleJavaScriptDialog");
	check("D 切 policy：真的发出了 handleJavaScriptDialog",
		handled.length === 1 && handled[0].params?.accept === true, JSON.stringify(handled));
	check("D 切 policy：该标签页从阻塞名单里去掉",
		Array.isArray(result.blockedTabs) && result.blockedTabs.length === 0, JSON.stringify(result.blockedTabs));
	check("D 切 policy：回执里 policy 已更新", result.policy === "accept", String(result.policy));
}

/* E —— 弹窗被用户自己关掉后，不再冤枉这个标签页 */
{
	const { model, ctx, tabId } = await boot({ hangEvaluate: false });
	evalIn(ctx, `openDialogs.add(${tabId});`);
	model.fireCDP(tabId, "Page.javascriptDialogClosed", { result: true, userInput: "" });
	await sleep(20);
	check("E 弹窗关闭事件后：该标签页不再被标记为阻塞",
		evalIn(ctx, `openDialogs.has(${tabId})`) === false, String(evalIn(ctx, "openDialogs.size")));
}

/* F —— 恢复后照常工作（超时不是把标签页永久废掉） */
{
	const { ctx, tabId, setHang } = await boot();
	const stuck = observe(ctx.runCommand("content", { tabId }));
	await sleep(TIMEOUT_MS + GRACE_MS);
	check("F 前置：先真的超时了一次", stuck.code === "cdp_timeout", String(stuck.code));
	setHang(false);
	const after = await ctx.runCommand("content", { tabId }).catch((e) => ({ error: String(e?.message ?? e) }));
	check("F 超时之后同一个标签页仍可用（没有留下坏死状态）",
		after?.error === undefined, JSON.stringify(after).slice(0, 120));
}

console.log(fails === 0 ? "全部通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);