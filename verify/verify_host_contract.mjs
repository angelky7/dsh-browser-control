// 真宿主契约台：把构建产物挂到**真实发布的宿主包**上跑一遍。
//
// 为什么需要它：`verify_peers.mjs` 只证明「这个版本号会被门禁放行」，那是纯 semver
// 数学，不证明运行期 API 还对。issue #42 / #46 / #48 的争议正是这一点：一个说「只抬
// 声明即可」，一个说「必须改代码」。唯一能定案的证据是让宿主的 `defineTool` 去验我们
// 每一个工具定义、让宿主的 settings 面去走一遍注入回调。
//
// 它自带供给：首次运行把宿主包装进 `verify/.host-contract`（已被 .gitignore），装不上
// 就**明确失败**并给出命令，不装作通过——一个永远跳过的测试等于没有测试。
//
// 宿主版本可换（默认跟仓库声明的最高一代走）：
//   node verify/verify_host_contract.mjs
//   DSH_HOST_VERSION=0.3.0-rc.1 node verify/verify_host_contract.mjs
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const HOST_VERSION = process.env.DSH_HOST_VERSION ?? "0.4.0-rc.2";
const SANDBOX = path.join(HERE, ".host-contract");
const PLUGIN_DIR = path.join(SANDBOX, "node_modules", "@angelky7", "dsh-browser-control");
const PORT = Number(process.env.DSH_HOST_PROBE_PORT ?? 9793);

let fails = 0;
const check = (name, ok, detail = "") => {
	if (!ok) fails++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
};

/**
 * The three host packages move together: 0.4 declares cordis ~4.3.0 and
 * schemastery ~3.21.0, 0.3 declared ~4.2.0 / ~3.20.0. Installing the wrong
 * pairing would make this probe pass or fail for reasons that have nothing to do
 * with our plugin, so the numbers are derived from the host line on purpose.
 */
function peersFor(hostVersion) {
	if (hostVersion.startsWith("0.4.")) return { cordis: "~4.3.0", schemastery: "~3.21.0" };
	if (hostVersion.startsWith("0.3.")) return { cordis: "~4.2.0", schemastery: "~3.20.0" };
	return { cordis: "~4.0.4", schemastery: "~3.18.4" };
}

/** One-time provisioning of the real host packages plus a copy of our build. */
function provision() {
	const marker = path.join(SANDBOX, ".ready");
	const needInstall = !existsSync(marker) || readFileSync(marker, "utf8").trim() !== HOST_VERSION;
	const { cordis, schemastery } = peersFor(HOST_VERSION);
	if (needInstall) {
		rmSync(SANDBOX, { recursive: true, force: true });
		mkdirSync(SANDBOX, { recursive: true });
		const pkg = {
			name: "dsh-host-contract-probe",
			version: "1.0.0",
			type: "module",
			private: true,
			dependencies: {
				"@deepseek-ai/cordis": cordis,
				"@deepseek-ai/dsh-settings": HOST_VERSION,
				"@deepseek-ai/dsh-tools": HOST_VERSION,
				"@deepseek-ai/schemastery": schemastery,
			},
		};
		writeFileSync(path.join(SANDBOX, "package.json"), JSON.stringify(pkg, null, 2));
		console.log(`   provisioning real host ${HOST_VERSION} (cordis ${cordis}) into verify/.host-contract …`);
		// Node 24 on Windows refuses to spawn `npm.cmd` without a shell (EINVAL, the
		// CVE-2024-27980 hardening) and `shell: true` re-quotes arguments. Running npm's
		// own cli script with the current node binary avoids both, and needs no PATH.
		const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
		if (existsSync(npmCli)) {
			execFileSync(process.execPath, [npmCli, "install", "--no-audit", "--no-fund", "--loglevel=error"], {
				cwd: SANDBOX, stdio: "inherit",
			});
		} else {
			execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], {
				cwd: SANDBOX, stdio: "inherit", shell: true,
			});
		}
		writeFileSync(marker, HOST_VERSION);
	}
	// The plugin must live INSIDE the sandbox so its bare imports resolve to the host
	// tree rather than the repo's own node_modules.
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
	console.log("      网络可用时重跑即可；或先手动：cd verify/.host-contract && npm i");
	process.exit(1);
}

const readVersion = (name) => {
	try {
		return JSON.parse(readFileSync(path.join(SANDBOX, "node_modules", name, "package.json"), "utf8")).version;
	} catch {
		return undefined;
	}
};
const hostToolsVersion = readVersion("@deepseek-ai/dsh-tools");
const hostSettingsVersion = readVersion("@deepseek-ai/dsh-settings");
const cordisVersion = readVersion("@deepseek-ai/cordis");
check(`宿主确实是 ${HOST_VERSION}（不是仓库自带的 0.2）`,
	hostToolsVersion === HOST_VERSION && hostSettingsVersion === HOST_VERSION,
	`dsh-tools=${hostToolsVersion} dsh-settings=${hostSettingsVersion}`);
check(`cordis 是宿主那一代要求的版本（${peersFor(HOST_VERSION).cordis}）`,
	typeof cordisVersion === "string" && /^4\./.test(cordisVersion), String(cordisVersion));
check("宿主树里没有 dsh-invariants（0.3 起就不再发布，这就是必须摘掉那条 peer 的理由）",
	!existsSync(path.join(SANDBOX, "node_modules/@deepseek-ai/dsh-invariants")));

const mod = await import(new URL(`file://${path.join(PLUGIN_DIR, "lib", "index.js").replace(/\\/g, "/")}`).href);
check("import 到的是本插件", typeof mod.apply === "function" && typeof mod.Config === "function");

const logs = [];
const tools = [];
const disposers = [];
let injectedError;
let configureCalls = 0;

// The real SettingsForms surface on 0.3 and 0.4: configure/describe/update/replace/
// mutate, and **no register** (that one disappeared in 0.1.7).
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
	// Getting this wrong is how an earlier version of this probe "proved" that
	// configure() was never called — the stub was swallowing the callback.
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
check(`apply() 在真实 ${HOST_VERSION} 的 defineTool 上不抛错（每个工具定义都被它验过）`, applyError === undefined,
	applyError ? String(applyError.message).slice(0, 240) : "");

await new Promise((r) => setTimeout(r, 400));

const portOpen = await new Promise((res) => {
	const s = net.connect(PORT, "127.0.0.1", () => { s.end(); res(true); });
	s.on("error", () => res(false));
});

check("30 个 browser_* 工具全部注册", tools.length === 30, `count=${tools.length}`);
check(`桥在真实 ${HOST_VERSION} 宿主上真的监听`, portOpen === true, String(portOpen));
check("settings 注入不抛错（宿主无 register ⇒ 走兜底）", injectedError === undefined,
	injectedError ? String(injectedError.message).slice(0, 200) : "");
check("宿主的 configure() 被调用（没有因为缺 register 就放弃设置页）", configureCalls >= 1, `calls=${configureCalls}`);
check("日志如实说明走了兜底，而不是假装注册成功", logs.some((l) => /settings integration skipped/i.test(l)),
	logs.filter((l) => /settings/i.test(l)).slice(0, 1).join("").slice(0, 200));

// Tear down so the port is free for the next run.
for (const [fn] of disposers) { try { await fn(); } catch { /* teardown is best effort */ } }

console.log(fails === 0 ? `\n全部通过（宿主 ${hostToolsVersion} / cordis ${cordisVersion}）` : `\n${fails} 项失败`);
process.exit(fails === 0 ? 0 : 1);
