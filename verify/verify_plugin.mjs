// 用最小假 cordis 上下文跑真实的 apply()，验证：
//  1) 按仓库 cordis.patch.yml 挂载后，桥接是否真的监听（#4）
//  2) settings 服务是 0.1.2 那种有 register 的，还是 0.1.7/0.2 那种只有 SettingsForms 的（#8）
//  3) 工具是否全部注册成功（v1.0.7 的 4 个新工具在不在）
// 用法: node verify/verify_plugin.mjs [legacy|new]
import net from "node:net";
import { readFile } from "node:fs/promises";
import { Config, apply } from "../lib/index.js";

const MODE = process.argv[2] ?? "legacy";
const PORT = 9777;

const logs = [];
const tools = [];
const disposers = [];
let injectedError;
let legacyScope;
let configureCall;
let configureDisposed = false;

const settingsService = MODE === "legacy"
  ? {
      // dsh-settings 0.1.2-rc.1：register(ns, schema, { base, validate }) -> scope{ get, watch }
      register(ns, schema, options) {
        let value = schema(options?.base ?? {});
        const watchers = [];
        const scope = {
          get: () => value,
          watch: (cb) => void watchers.push(cb),
          set: (next) => { value = next; watchers.forEach((w) => w()); },
        };
        legacyScope = scope;
        return scope;
      },
    }
  : MODE === "conflict"
    ? {
        // register 存在但抛错（命名空间冲突等），也必须走兜底
        register() { throw new Error("Settings namespace already registered: browser-bridge"); },
      }
    : {
        // dsh-settings 0.1.7-rc.2 / 0.2.x / 0.3.0-rc.1 实测导出面：SettingsForms
        // configure(presentation, owner = this.ctx.fiber) 依赖 this（默认参数读 this.ctx.fiber）
        // 且 0.3.0-rc.1 读 owner.ctx.fiber，必须在 settingsService 上作为方法调用并传入 ctx.fiber。
        ctx: { fiber: { state: 2, uid: 99 } },
        configure(presentation, owner = this.ctx.fiber) {
          const fiber = owner.ctx ? owner.ctx.fiber : owner;
          configureCall = { receiverOk: this === settingsService, presentation, owner, fiber };
          return () => { configureDisposed = true; };
        },
        describe: () => [],
        update: async () => {},
        replace: async () => {},
        mutate: async () => {},
      };

const ctx = {
  logger: { info: (l) => logs.push(String(l)), warn: () => {}, error: () => {}, debug: () => {} },
  fiber: null,
  effect: (fn, msg) => {
    const disposer = fn();
    if (typeof disposer === "function") disposers.push([disposer, msg]);
  },
  inject: (deps, cb) => {
    if (!deps.includes("settings")) return;
    try { cb({ settings: settingsService, logger: ctx.logger, effect: ctx.effect }); }
    catch (error) { injectedError = error; }
  },
  tools: { register: (def) => tools.push(def?.name ?? "?") },
  systemPrompt: { section: () => {} },
};
ctx.fiber = { state: 2, uid: 1, ctx };

const patch = await readFile(new URL("../cordis.patch.yml", import.meta.url), "utf8");
const config = Config({ stateDir: (process.env.TEMP || '/tmp') + '/dsh-verify-state', enabled: /enabled:\s*true/.test(patch), port: PORT, token: "dsh-local" });

console.log(`mode=${MODE}  config.enabled=${config.enabled}  port=${config.port}`);
try {
  apply(ctx, config);
} catch (error) {
  console.log("apply() 直接抛错:", error.message);
}

await new Promise((r) => setTimeout(r, 300));

const portOpen = await new Promise((res) => {
  const s = net.connect(PORT, "127.0.0.1", () => { s.end(); res(true); });
  s.on("error", () => res(false));
});

console.log("settings 注入回调是否抛错:", injectedError ? `是 -> ${injectedError.constructor.name}: ${injectedError.message}` : "否");
console.log("9777 是否在监听:", portOpen);
console.log("注册的工具数:", tools.length);
console.log("工具清单:", tools.sort().join(", "));
console.log("桥接日志:", logs.slice(0, 4).join(" | "));

let fails = 0;
if (injectedError) fails++;
if (!portOpen) fails++;
if (tools.length === 0) fails++;

if (MODE === "new") {
  const cfgOk = Boolean(
    configureCall
    && configureCall.receiverOk === true
    && configureCall.presentation?.auto === true
    && configureCall.fiber === ctx.fiber
    && !logs.some((l) => /settings presentation skipped/.test(l)),
  );
  console.log("dsh-settings 0.3.x configure 绑定与 owner 传递:", cfgOk ? "通过" : `失败 -> ${JSON.stringify(configureCall)} | logs=${logs.join(" | ")}`);
  if (!cfgOk) fails++;
}

// 回归：老宿主上「设置改动 -> 桥接实时收敛」这条链不能被我改坏
if (MODE === "legacy" && legacyScope) {
  legacyScope.set(Config({ stateDir: (process.env.TEMP || '/tmp') + '/dsh-verify-state', enabled: false, port: PORT, token: "dsh-local" }));
  await new Promise((r) => setTimeout(r, 400));
  const stillOpen = await new Promise((res) => {
    const s = net.connect(PORT, "127.0.0.1", () => { s.end(); res(true); });
    s.on("error", () => res(false));
  });
  console.log("回归：把 enabled 改成 false 后端口应关闭 ->", stillOpen ? "仍监听（错）" : "已关闭（对）");
  if (stillOpen) fails++;
  legacyScope.set(Config({ stateDir: (process.env.TEMP || '/tmp') + '/dsh-verify-state', enabled: true, port: PORT, token: "dsh-local" }));
  await new Promise((r) => setTimeout(r, 400));
  const reopened = await new Promise((res) => {
    const s = net.connect(PORT, "127.0.0.1", () => { s.end(); res(true); });
    s.on("error", () => res(false));
  });
  console.log("回归：改回 true 后端口应重开 ->", reopened ? "已监听（对）" : "未监听（错）");
  if (!reopened) fails++;
}

for (const [fn] of disposers) { try { await fn(); } catch {} }
if (MODE === "new" && !configureDisposed) {
  console.log("dsh-settings configure disposer 未在 teardown 执行");
  fails++;
}
await new Promise((r) => setTimeout(r, 200));
process.exit(fails ? 1 : 0);
