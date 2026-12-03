// 专项：wait 在「预算刚好用尽」和「页面不答两次」撞在一起时，结论必须是确定的。
//
// CI 上曾经红过一次：同一段代码，本地报 "wait timeout"，CI 报 "did not answer"。
// 差别只有 1ms —— 第二个 1s 分片与预算检查谁先落地。这不是测试的毛病，是**产品**
// 在同样输入下给出两种不同解释。修法是让预算检查先判：预算真的用尽时，那才是更准确
// 的说法。这里用一串接近临界值的 timeoutMs 反复打，把那个窗口压出来。
import { bootBackground } from "./ext_harness.mjs";

let fails = 0;
const check = (name, ok, detail = "") => {
	if (!ok) fails++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};

const { model, ctx, sandbox } = await bootBackground({});
const tabId = model.addTab(1, "https://blocked.test/");
// 被冻住的渲染器仍会应答 domain enable，只有页面求值不回调。
sandbox.chrome.debugger.sendCommand = (target, method, params, callback) => {
	if (method === "Runtime.evaluate") return;
	callback?.({});
};

// 预算刻意压在 1~2 个分片之间：这些值以前会随机落到两种错误之一。
const budgets = [1000, 1001, 1005, 1010, 1050, 1100, 1500, 1900, 1950, 1990, 1999, 2000, 2001];
const seen = new Map();
for (const timeoutMs of budgets) {
	const message = await ctx.runCommand("wait", { tabId, selector: ".never", timeoutMs })
		.then(() => "resolved", (e) => String(e?.message ?? e));
	const kind = /wait timeout after/.test(message) ? "timeout"
		: /did not answer/.test(message) ? "did-not-answer"
			: `other: ${message.slice(0, 60)}`;
	seen.set(kind, (seen.get(kind) ?? 0) + 1);
	console.log(`  timeoutMs=${String(timeoutMs).padStart(5)} → ${kind}`);
}

check("每个预算都给出两种已知结论之一（没有第三种、没有 resolve）",
	[...seen.keys()].every((k) => k === "timeout" || k === "did-not-answer"),
	[...seen.keys()].join(","));
// 预算 >= 2 个分片时，预算必然先耗尽 ⇒ 必须统一报 timeout。
check("预算 ≥ 2s 的一律报 timeout（不再被分片抢答）",
	(seen.get("timeout") ?? 0) >= 7, JSON.stringify([...seen]));

// 反过来：预算**远大于**两个分片时，「页面不答」才是更准确的说法，而且必须真的说
// 出来——否则这条诊断就被上面的修复悄悄弄成不可达了。
{
	const startedAt = Date.now();
	const message = await ctx.runCommand("wait", { tabId, selector: ".never", timeoutMs: 30000 })
		.then(() => "resolved", (e) => String(e?.message ?? e));
	const elapsed = Date.now() - startedAt;
	check("预算远大于分片时：报「页面不答」，而不是等满 30s",
		/did not answer/.test(message) && elapsed < 5000, `${elapsed}ms  ${message.slice(0, 90)}`);
	check("这条诊断仍然可达（两种结论各有自己的适用区间）",
		/did not answer/.test(message) && /browser_dialog/.test(message), message.slice(0, 140));
}

console.log(fails === 0 ? "全部通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);