// 真宿主契约台：把构建产物挂到**真实发布的 0.3.x 宿主包**上跑一遍（v1.8.6）。
//
// 为什么需要它：`verify_peers.mjs` 只证明「这个版本号会被门禁放行」，那是纯 semver
// 数学，不证明运行期 API 还对。issue #42 / PR #40 / PR #41 的争议正是这一点：
// 一个说「只抬声明即可」，一个说「必须改代码」。唯一能定案的证据是让 0.3 的
// `defineTool` 去验我们每一个工具定义、让 0.3 的 settings 面去走一遍注入回调。
//
// 它自带供给：首次运行把宿主包装进 `verify/.host03`（已被 .gitignore），装不上就
// **明确失败**并给出命令，不装作通过——一个永远跳过的测试等于没有测试。
//
// 单独跑：node verify/verify_host_03.mjs
// 换宿主：DSH_HOST_VERSION=0.3.1-rc.1 node verify/verify_host_03.mjs
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const HOST_VERSION = process.env.DSH_HOST_VERSION ?? "0.3.0-rc.1";
const SANDBOX = path.join(HERE, ".host03");
const PLUGIN_DIR = path.join(SANDBOX, "node_modules", "@angelky7", "dsh-browser-control");
const PORT = 9793;

let fails = 0;
const check = (name, ok, detail = "") => {
	if (!ok) fails++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};

/** One-time provisioning of the real host packages plus a copy of our build. */
function provision() {
	const marker = path.join(SANDBOX, ".ready");
	const needInstall = !existsSync(marker) || readFileSync(marker, "utf8").trim() !== HOST_VERSION;
	if (needInstall) {
		rmSync(SANDBOX, { recursive: true, force: true });
		mkdirSync(SANDBOX, { recursive: true });
		const pkg = {
			name: "dsh-host-contract-probe",
			version: "1.0.0",
			type: "module",
			private: true,
			dependencies: {
				"@deepseek-ai/cordis": "~4.2.0",
				"@deepseek-ai/dsh-settings": HOST_VERSION,
				"@deepseek-ai/dsh-tools": HOST_VERSION,
				"@deepseek-ai/schemastery": "~3.20.0",
			},
		};
		writeFileSync(path.join(SANDBOX, "package.json"), JSON.stringify(pkg, null, 2));
		console.log(`   provisioning real host ${HOST_VERSION} into verify/.host03 …`);
		execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], {
			cwd: SANDBOX, stdio: "inherit",
		});
		writeFileSync(marker, HOST_VERSION);
	}
	// The plugin must live INSIDE the sandbox so its bare imports resolve to the 0.3 tree
	// rather than the repo's own node_modules.
	rmSync(PLUGIN_DIR, { recursive: true, force: true });
	mkdirSync(PLUGIN_DIR, { recursive: true });
	copyFileSync(path.join(REPO, "package.json"), path.join(PLUGIN_DIR, "package.json"));
	copyFileSync(path.join(REPO, "cordis.patch.yml"), path.join(PLUGIN_DIR, "cordis.patch.yml"));
	cpSync(path.join(REPO, "lib"), path.join(PLUGIN_DIR, "lib"), { recursive: true });
}

try {
	provision();
} catch (error) {
	console.log(`FAIL  无法供给真实宿主 ${HOST_VERSION}：${String(error?.message ?? error).slice(0, 300)}`);
	console.log("      网络可用时重跑即可；或先手动：cd verify/.host03 && npm i");
	process.exit(1);
}

const hostToolsVersion = JSON.parse(readFileSync(path.join(SANDBOX, "node_modules/@deepseek-ai/dsh-tools/package.json"), "utf8")).version;
check(`宿主确实是 ${HOST_VERSION}（不是仓库自带的 0.2）`, hostToolsVersion === HOST_VERSION, hostToolsVersion);
check("0.3 宿主树里没有 dsh-invariants（这就是必须摘掉那条 peer 的理由）",
	!existsSync(path.join(SANDBOX, "node_modules/@deepseek-ai/dsh-invariants")));

const mod = await import(new URL(`file://${path.join(PLUGIN_DIR, "lib", "index.js").replace(/\\/g, "/")}`).href);
check("import 到的是本插件", typeof mod.apply === "function" && typeof mod.Config === "function");

const logs = [];
const tools = [];
const disposers = [];
let injectedError;
let configureCalls = 0;

// 0.3.0-rc.1 的 SettingsForms 真实面：有 configure，**没有 register**
const settingsService = {
	configure() { configureCalls += 1; return () => {}; },
	describe: () => [],
	update: async () => {},
	replace: async () => {},
	mutate: async () => {},
};

const ctx = {
	logger: { info: (l) => logs.push(String(l)), warn: () => {}, error: () => {}, debug: () => {} },
	fiber: { state: 2, uid: 1 },
	// Real cordis runs the effect body immediately and keeps the returned disposer.
	effect: (fn, msg) => {
		const disposer = fn();
		disposers.push([typeof disposer === "function" ? disposer : () => {}, msg]);
	},
	inject: (deps, cb) => {
		if (!deps.includes("settings")) return;
		try { cb({ settings: settingsService, logger: ctx.logger }); } catch (error) { injectedError = error; }
	},
	tools: { register: (def) => tools.push(def?.name ?? "?") },
	systemPrompt: { section: () => {} },
};

let applyError;
try {
	mod.apply(ctx, mod.Config({ stateDir: path.join(SANDBOX, "state"), enabled: true, port: PORT, token: "host03-probe" }));
} catch (error) {
	applyError = error;
}
check("apply() 在真实 0.3 的 defineTool 上不抛错（每个工具定义都被它验过）", applyError === undefined,
	applyError ? String(applyError.message).slice(0, 200) : "");

await new Promise((r) => setTimeout(r, 400));

const portOpen = await new Promise((res) => {
	const s = net.connect(PORT, "127.0.0.1", () => { s.end(); res(true); });
	s.on("error", () => res(false));
});

check("30 个 browser_* 工具全部注册", tools.length === 30, `count=${tools.length}`);
check("桥在真实 0.3 宿主上真的监听", portOpen === true, String(portOpen));
check("settings 注入不抛错（0.3 无 register ⇒ 走兜底）", injectedError === undefined,
	injectedError ? String(injectedError.message).slice(0, 160) : "");
check("0.3 的 configure() 被调用（没有因为缺 register 就放弃设置页）", configureCalls >= 1, `calls=${configureCalls}`);
check("日志如实说明走了兜底，而不是假装注册成功", logs.some((l) => /settings integration skipped/i.test(l)),
	logs.filter((l) => /settings/i.test(l)).slice(0, 1).join("").slice(0, 160));

console.log(fails === 0 ? `\n全部通过（宿主 ${hostToolsVersion}）` : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);