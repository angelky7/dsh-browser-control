// CDP 预算台（v1.8.11）：重型抓取不许套用交互命令的死线。
//
// 要拦的是什么：**v1.8.4 给每一次 CDP 调用加了 10s 截止时间，当时是对的，
// 但它顺手把「慢但合法」的抓取命令也一起砍了。**
//
// 事实：`Page.printToPDF` / `Page.captureScreenshot`（fullPage）/
// `Page.captureSnapshot`（MHTML）/ `Accessibility.getFullAXTree` 的耗时**随页面规模
// 增长**。一张长报告打 PDF、一个超长页面截全图，十几秒很正常，桥那边给的默认上限本来
// 就是 60s。v1.8.4 之后它们变成 10s 必死，错误还是 `cdp_timeout`——「页面没应答」，
// 可页面其实在老老实实干活。
//
// v1.8.4 的截止时间本身必须留着（它修的是「被弹窗冻住的渲染器把命令拖成桥超时」），
// 所以这一版不是删掉它，而是**给重型抓取单独一档**：
//
//   交互命令（evaluate / click / input / find）  10s   —— 页面不理就立刻报
//   重型抓取（pdf / screenshot / archive / AX）   45s   —— 允许慢，但仍低于桥的 60s
//
// 45 < 60 是刻意的：必须让**本扩展先报错**，否则调用方看到的是桥的
// `command_timeout`（effectState=unknown），那句话说明不了任何原因。
//
// A/B/C 三段并发跑（各自独立 boot，互不共享端口），因为它们的断言互不依赖。
import { readFileSync } from "node:fs";
import { bootBackground } from "./ext_harness.mjs";

const CANDIDATE = process.argv[2];
/** 假页面「干这么久活才回话」。比交互死线高 1.5s，够大以免边界抖动。 */
const SLOW_MS = Number(process.env.SLOW_MS ?? 11_500);
const INTERACTION_BUDGET = 10_000;
const BRIDGE_CEILING = 60_000;

let fails = 0;
const check = (name, ok, detail = "") => {
	if (!ok) fails++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 起一份扩展。`slow` 里的方法会拖 SLOW_MS 才回调（模拟大页面上的重型抓取）；
 * `hangEvaluate` 让页面求值永不回调（模拟被原生弹窗冻住的渲染器）。
 */
async function boot({ slow = [], hangEvaluate = false } = {}) {
	const opts = CANDIDATE ? { backgroundPath: CANDIDATE } : {};
	const { model, ctx, sandbox } = await bootBackground(opts);
	const tabId = model.addTab(1, "https://heavy.test/");
	sandbox.chrome.debugger.sendCommand = (target, method, params, callback) => {
		// 被冻住的渲染器仍然会应答 domain enable，卡住的只有页面求值本身。
		if (hangEvaluate && method === "Runtime.evaluate") return;
		const answer = method === "Runtime.evaluate" ? { result: { value: "ok" } }
			: method === "Page.printToPDF" ? { data: "JVBERi0xLjQK" }
				: method === "Page.captureScreenshot" ? { data: "iVBORw0KGgo=" }
					: method === "Page.captureSnapshot" ? { data: "From: <Saved by Blink>" }
						: {};
		if (slow.includes(method)) { setTimeout(() => callback?.(answer), SLOW_MS); return; }
		callback?.(answer);
	};
	return { model, ctx, sandbox, tabId };
}

/** 观察一个可能永不 settle 的 promise；绝不直接 await 它。 */
function observe(promise) {
	const state = { outcome: "pending", message: undefined, code: undefined, startedAt: Date.now(), settledAt: undefined };
	const mark = () => { state.settledAt = Date.now(); };
	promise.then(
		() => { state.outcome = "resolved"; mark(); },
		(error) => { state.outcome = "rejected"; state.message = String(error?.message ?? error); state.code = error?.code; mark(); },
	);
	state.elapsed = () => (state.settledAt === undefined ? Infinity : state.settledAt - state.startedAt);
	return state;
}

/* ---------- A/B/C 并发：三种重型抓取都必须允许慢 ---------------------- */
{
	const [pdfEnv, shotEnv, archiveEnv] = await Promise.all([
		boot({ slow: ["Page.printToPDF"] }),
		boot({ slow: ["Page.captureScreenshot"] }),
		boot({ slow: ["Page.captureSnapshot"] }),
	]);

	const pdf = observe(pdfEnv.ctx.runCommand("pdf", { tabId: pdfEnv.tabId }));
	const shot = observe(shotEnv.ctx.runCommand("screenshot", { tabId: shotEnv.tabId, fullPage: true }));
	const archive = observe(archiveEnv.ctx.runCommand("archive", { tabId: archiveEnv.tabId }));

	await sleep(SLOW_MS + 2_500);

	const label = (s) => `${s.outcome} 在 ${s.elapsed()}ms${s.code ? ` code=${s.code}` : ""}`;
	check(`A 慢 PDF（页面干了 ~${SLOW_MS}ms）：命令成功，不被 ${INTERACTION_BUDGET}ms 死线砍掉`,
		pdf.outcome === "resolved", label(pdf));
	check(`B 慢全页截图（~${SLOW_MS}ms）：命令成功`, shot.outcome === "resolved", label(shot));
	check(`C 慢 MHTML 存档（~${SLOW_MS}ms）：命令成功`, archive.outcome === "resolved", label(archive));
}

/* ---------- D 反过来：放宽抓取，交互死线必须留着 ---------------------- */
{
	const { ctx, tabId } = await boot({ hangEvaluate: true });
	const state = observe(ctx.runCommand("content", { tabId }));
	await sleep(INTERACTION_BUDGET + 2_000);
	check(`D 页面冻住时，交互命令仍在 ~${INTERACTION_BUDGET}ms 就报错（v1.8.4 的保护没有被削弱）`,
		state.outcome === "rejected" && state.elapsed() < INTERACTION_BUDGET + 1_500,
		`${state.outcome} 在 ${state.elapsed()}ms`);
	check("D 错误码仍是 cdp_timeout（桥侧据此归类）", state.code === "cdp_timeout", String(state.code));
}

/* ---------- E 结构性约束：抓取死线存在且夹在两个上界之间 --------------- */
{
	const src = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
	const found = /const\s+DBG_CAPTURE_TIMEOUT_MS\s*=\s*([\d_]+)/.exec(src);
	check("存在独立的抓取死线常量（不是一个魔法数字散落在各处）", found !== null,
		found ? "" : "没找到 DBG_CAPTURE_TIMEOUT_MS");
	const value = found === null ? 0 : Number(found[1].replace(/_/g, ""));
	check(`抓取死线低于桥的 ${BRIDGE_CEILING}ms 上限（永远让本扩展先报错，才说得清原因）`,
		value > 0 && value < BRIDGE_CEILING, `${value}ms`);
	check(`抓取死线明显宽于交互死线 ${INTERACTION_BUDGET}ms（否则这一版等于没改）`,
		value > INTERACTION_BUDGET * 2, `${value}ms`);
	// 重型抓取必须真的用上那一档。这里的实现刻意按 **CDP 方法**分档而不是按命令
	// 逐个传参：慢的是调用本身，不是命令名。按方法分档意味着将来任何序列化整页的
	// 命令都自动继承正确预算，也没有任何调用点能忘记传。
	//
	// detail 一律报**实际值**（通过时也是），而不是把失败原因挂在 PASS 后面——
	// 那样输出自相矛盾，读日志的人会以为有问题。
	const captureBlock = src.split("CAPTURE_METHODS")[1] ?? "";
	const declared = [...captureBlock.matchAll(/'([A-Za-z]+\.[A-Za-z]+)'/g)].map((m) => m[1]);
	check("抓取档按 CDP 方法归类（而不是让每个命令自己记得传）",
		/CAPTURE_METHODS\s*=\s*new Set\(/.test(src) && /function\s+debugTimeoutFor\s*\(\s*method/.test(src),
		`名单=${declared.join(", ") || "(空)"}`);
	for (const method of ["Page.printToPDF", "Page.captureScreenshot", "Page.captureSnapshot", "Accessibility.getFullAXTree"]) {
		check(`${method} 在抓取档名单里`, declared.includes(method), declared.includes(method) ? "" : `名单里只有 ${declared.join(", ") || "(空)"}`);
	}
	const dbgSig = (/function\s+dbgSend\(([^)]*)\)/.exec(src) ?? [])[1] ?? "(未找到)";
	check("dbgSend 的默认死线由 debugTimeoutFor 决定（单一入口，漏传也不会错）",
		/function\s+dbgSend\([^)]*=\s*debugTimeoutFor\(method\)/.test(src),
		`签名: dbgSend(${dbgSig})`);
	// 反向：不许有**调用点**自己硬塞死线把分档绕过去（那样这些调用会静默变回 10s）。
	// 必须排除函数定义本身 —— `function dbgSend(a, b, c, timeoutMs = debugTimeoutFor(method))`
	// 的 4 参形状与调用长得一样，正则会把定义当成违规（第一版就是这么误报的）。
	const explicit = [];
	for (const line of src.split(/\r?\n/)) {
		if (!line.includes("dbgSend(")) continue;
		if (/function\s+dbgSend\(/.test(line)) continue; // 定义，不是调用
		const m = /dbgSend\(([^)]*)\)/.exec(line);
		if (m === null) continue;
		// 粗分参数即可：这些调用点的参数里没有嵌套括号。
		const args = m[1].split(",").map((s) => s.trim());
		if (args.length >= 4 && args[3].length > 0) explicit.push(args[3]);
	}
	check("没有调用点硬塞死线绕过按方法分档", explicit.length === 0,
		explicit.length ? `硬塞的: ${explicit.join(" | ")}` : "所有调用点都用默认值");
}

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
