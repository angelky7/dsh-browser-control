// navigate 的 HTTP 状态台（v1.8.8，issue #39）。
//
// 报的是什么：**一个 401 页面和一次正常加载在回执上长得一模一样**——都「加载成功」、
// 都报一个 URL。调用方于是无法区分「拿到内容」和「拿到一张写着 authentication
// required 的错误页」。截图/阅读都对着错误页做，而且看起来一切正常。
//
// 修法是从 Navigation Timing 拿**主文档**的 `responseStatus`（Chrome 109+，页面状态，
// 不需要额外的 Network 域，也不多发一次请求），并如实带回 `httpStatus`。
// 关键约束：**不知道就不许编**。`file:`、`about:`、部分 bfcache 情形报 0，此时必须
// 省略该字段，而不是默认成 200——编一个 200 正是要修的那个 bug 的镜像。
import { bootBackground } from "./ext_harness.mjs";

const CANDIDATE = process.argv[2];
let fails = 0;
const check = (name, ok, detail = "") => {
	if (!ok) fails++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 起一份扩展，并让 CDP 的「落点探针」按台子给的值回答。
 * `landed` = { href, status } 或 null（模拟探针超时/不可用）。
 */
async function boot(landed) {
	const opts = CANDIDATE ? { backgroundPath: CANDIDATE } : {};
	const { model, ctx, sandbox } = await bootBackground(opts);
	const tabId = model.addTab(1, "https://start.test/");
	const sent = [];
	sandbox.chrome.debugger.sendCommand = (target, method, params, callback) => {
		sent.push({ method, params });
		if (method !== "Runtime.evaluate") { callback?.({}); return; }
		const expression = String(params?.expression ?? "");
		if (expression.includes("responseStatus")) {
			callback?.({ result: { value: landed } });
			return;
		}
		if (expression === "document.readyState") { callback?.({ result: { value: "complete" } }); return; }
		callback?.({ result: { value: "" } });
	};
	return { model, ctx, sandbox, tabId, sent };
}

const navTo = (ctx, tabId, url) => ctx.runCommand("nav", { tabId, url, waitUntil: "load", timeoutMs: 2000 });

/* 1 —— 401：状态必须如实带回 */
{
	const { ctx, tabId } = await boot({ href: "http://127.0.0.1:59203/", status: 401 });
	const result = await navTo(ctx, tabId, "http://127.0.0.1:59203/?token=abc");
	check("401 页面：回执带 httpStatus=401", result?.httpStatus === 401, JSON.stringify(result).slice(0, 200));
	check("401 页面：url 用的是页面真实落点（query 被浏览器规范化掉也没关系）",
		result?.url === "http://127.0.0.1:59203/" || result?.url === "http://127.0.0.1:59203/?token=abc",
		String(result?.url));
}

/* 2 —— 200：也如实带回（有信息就该给，不该只报错误） */
{
	const { ctx, tabId } = await boot({ href: "https://ok.test/", status: 200 });
	const result = await navTo(ctx, tabId, "https://ok.test/");
	check("200 页面：回执同样带 httpStatus=200", result?.httpStatus === 200, JSON.stringify(result).slice(0, 160));
}

/* 3 —— 500 / 403 也要报（别只白名单 401） */
{
	const { ctx, tabId } = await boot({ href: "https://boom.test/", status: 500 });
	const result = await navTo(ctx, tabId, "https://boom.test/");
	check("500 页面：httpStatus=500 如实带回", result?.httpStatus === 500, String(result?.httpStatus));
}

/* 4 —— 状态 0（file:/about:/部分 bfcache）：必须省略，不许编 200 */
{
	const { ctx, tabId } = await boot({ href: "file:///C:/tmp/x.html", status: 0 });
	const result = await navTo(ctx, tabId, "file:///C:/tmp/x.html");
	check("状态未知（0）：不出现 httpStatus 字段（绝不编造 200）",
		result !== undefined && !("httpStatus" in result), JSON.stringify(result).slice(0, 200));
}

/* 5 —— 探针拿不到（超时/被预算跳过）：同样省略，命令照常成功 */
{
	const { ctx, tabId } = await boot(null);
	const result = await navTo(ctx, tabId, "https://slow.test/");
	check("探针无结果：命令仍成功，但不带 httpStatus", result !== undefined && !("httpStatus" in result),
		JSON.stringify(result ?? null).slice(0, 200));
}

/* 6 —— 错误页（chrome-error://）仍是 siteUnreachable，且不掺 httpStatus */
{
	const { ctx, tabId } = await boot({ href: "chrome-error://chromewebdata/", status: 0 });
	const result = await navTo(ctx, tabId, "https://nowhere.invalid/");
	// 扩展发的是对象 `{reason}`（插件侧才归一成布尔）；这里断言扩展这一层如实报了「不可达」。
	check("错误页：仍判 siteUnreachable（原有语义没被这次改动破坏）",
		result?.siteUnreachable !== undefined
		&& (result.siteUnreachable === true || typeof result.siteUnreachable === "object"),
		JSON.stringify(result).slice(0, 200));
	check("错误页：不带 httpStatus", !("httpStatus" in (result ?? {})), JSON.stringify(result).slice(0, 160));
}

/* 7 —— 一次落点探针只发一次求值（别为了状态多打一轮 CDP） */
{
	const { ctx, tabId, sent } = await boot({ href: "https://one.test/", status: 200 });
	await navTo(ctx, tabId, "https://one.test/");
	const probes = sent.filter((s) => s.method === "Runtime.evaluate" && String(s.params?.expression ?? "").includes("responseStatus"));
	check("href 与 status 一次求值同时取回（没有为状态多发一次 CDP）", probes.length === 1, `探针次数=${probes.length}`);
}

await sleep(50);
console.log(fails === 0 ? "全部通过" : `${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);