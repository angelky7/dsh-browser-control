// 在途命令与冻结的台子（v1.8.3）。
//
// 要拦的是什么：**panic switch 只对手上还没开始的命令有效**。
//
// `browser_wait` 在 service worker 里跑一个最长 2 分钟的轮询循环，每一步都只是
// `Runtime.evaluate` + 50ms；用户在这期间点「锁定」，那条 wait 会**一直跑完**再正常
// 返回 `{waited}`——模型接着就往下操作。用户以为按下去一切停了，其实没有。
//
// 更糟的一种：页面被原生弹窗拦住（policy `manual`）时，`Runtime.evaluate` **永不返回**。
// wait 于是卡在一个 await 上，连「锁着没锁」都没机会再问一次，只能等桥那边 60s 超时。
//
// 本台子钉死三件事：
//   A) 冻结之后，正在跑的 wait 必须**很快**失败并说明是用户冻结，而不是跑满超时；
//   B) 卡死的页面不许把 wait 钉住——它必须仍在超时预算内给出结论；
//   C) 冻结之后不许再往页面里发求值（真的停下了，而不是「反正结果都会抛」）。
//
// 注意台子自己不能挂：被测命令**可能就是永不 settle** 的那一个，所以这里从不直接
// `await` 它，一律 `Promise.race` 一个上界。
import { bootBackground } from "./ext_harness.mjs";

const CANDIDATE = process.argv[2];
let fails = 0;
const check = (name, ok, detail = "") => {
	if (!ok) fails++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot() {
	const opts = CANDIDATE ? { backgroundPath: CANDIDATE } : {};
	const { model, ctx } = await bootBackground(opts);
	const tabId = model.addTab(1, "https://inflight.test/");
	let evaluateCalls = 0;
	let evaluateMode = "never-true"; // never-true | hang
	model.dbg.results["Runtime.evaluate"] = async () => {
		evaluateCalls += 1;
		if (evaluateMode === "hang") return new Promise(() => {}); // 页面被弹窗拦住
		return { result: { value: false } };
	};
	return { model, ctx, tabId, calls: () => evaluateCalls, setMode: (m) => { evaluateMode = m; } };
}

/**
 * 给一个可能永不 settle 的 promise 一个上界，并**始终返回它现在的结局**。
 * 绝不 `await` 原 promise，否则台子会跟着被测代码一起挂。
 */
function observe(promise) {
	const state = { outcome: "pending", message: undefined, settledAt: undefined };
	const mark = () => { state.settledAt = Date.now(); };
	promise.then(
		() => { state.outcome = "resolved"; mark(); },
		(error) => { state.outcome = "rejected"; state.message = String(error?.message ?? error); mark(); },
	);
	state.elapsed = () => (state.settledAt === undefined ? Infinity : state.settledAt - state.startedAt);
	state.startedAt = Date.now();
	return state;
}

/* A —— 冻结之后，正在跑的 wait 必须很快失败（修之前是跑满超时） */
{
	const { model, ctx, tabId, calls } = await boot();
	const startedAt = Date.now();
	const state = observe(ctx.runCommand("wait", { tabId, selector: ".never", timeoutMs: 8000 }));
	await sleep(200);
	const callsAtFreeze = calls();
	check("A 前置：wait 已经发过若干次求值（确实在轮询）", callsAtFreeze > 0, String(callsAtFreeze));
	await model.sendRuntimeMessage({ type: "lockSet", locked: true });
	await sleep(1200);
	check("A 冻结后：正在跑的 wait **很快**结束（不是等满 8s 超时）",
		state.outcome !== "pending" && state.elapsed() < 1500, `${state.outcome} 在 ${state.elapsed()}ms 结束（墙钟 ${Date.now() - startedAt}ms）`);
	check("A 冻结后：失败原因说的是「用户锁定」，不是「wait 超时」",
		state.outcome === "rejected" && /锁定|locked/i.test(state.message) && !/wait timeout/i.test(state.message),
		String(state.message).slice(0, 120));
	const after = calls();
	check("A 冻结后：不再往页面里发求值（真的停了）", after === callsAtFreeze, `${callsAtFreeze} -> ${after}`);
}

/* B —— 页面被拦住（evaluate 永不返回）时，wait 不许被钉住 */
{
	const { model, ctx, tabId, calls, setMode } = await boot();
	setMode("hang");
	const startedAt = Date.now();
	const state = observe(ctx.runCommand("wait", { tabId, selector: ".never", timeoutMs: 1000 }));
	await sleep(3000);
	check("B 页面卡死：wait 在自身上限（1s）附近就给出结论（不是永远挂着）",
		state.outcome !== "pending" && state.elapsed() < 2500, `${state.outcome} 在 ${state.elapsed()}ms 结束`);
	check("B 页面卡死：结论是失败（超时/卡住），不是假装等到了",
		state.outcome === "rejected" && /timeout|超时|blocked|卡/i.test(String(state.message)), String(state.message).slice(0, 140));
	check("B 页面卡死：没有 50ms 一次地堆求值请求", calls() <= 3, String(calls()));
}

/* C —— 页面卡死且用户冻结：冻结要能把它打断（A 与 B 的合体） */
{
	const { model, ctx, tabId, setMode } = await boot();
	setMode("hang");
	const startedAt = Date.now();
	const state = observe(ctx.runCommand("wait", { tabId, selector: ".never", timeoutMs: 30000 }));
	await sleep(250);
	await model.sendRuntimeMessage({ type: "lockSet", locked: true });
	await sleep(2500);
	check("C 卡死 + 冻结：命令在冻结后很快结束，而不是等满 30s",
		state.outcome !== "pending" && state.elapsed() < 3000, `${state.outcome} 在 ${state.elapsed()}ms 结束（冻结发生在 ~250ms）`);
	check("C 卡死 + 冻结：原因是用户锁定（优先于卡死）",
		state.outcome === "rejected" && /锁定|locked/i.test(String(state.message)), String(state.message).slice(0, 140));
}

console.log(fails === 0 ? "全部通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);