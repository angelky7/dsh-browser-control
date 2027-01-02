# 更新日志

## v1.8.11 (2027-01-02)

**扩展要更新一次：v1.8.8 → v1.8.11。** 插件同时更新。

这一版是 **v1.8.4 的回归修复**。那次我给每一次 CDP 调用加了 10s 死线，修对了「被弹窗冻住的
渲染器把命令拖成桥超时」，但**顺手把合法但慢的重型抓取也砍了**。

- **问题**：`Page.printToPDF`、全页 `Page.captureScreenshot`、
  `Page.captureSnapshot`（MHTML）、`Accessibility.getFullAXTree` 的耗时
  **随页面规模增长**。一张长报告打 PDF、一个超长页面截全图，十几秒是正常的，桥那边的默认上限
  本来就是 60s。v1.8.4 之后它们变成 10s 必死，而且错误是 `cdp_timeout`——「页面没应答」，
  可页面其实在老老实实干活。这个错**比原来的更糟**：它会让人以为页面卡死了。
- **实测**（假 CDP 让三种抓取各干 ~11.5s）：修复前 **全部在 10006ms 报 `cdp_timeout`**；
  修复后全部成功。
- **修法：分档，不是删掉死线**。v1.8.4 的保护必须留着，所以按 **CDP 方法**分成两档：

  ```
  交互命令（evaluate / click / input / find）  10s   —— 页面不理就立刻报
  重型抓取（pdf / screenshot / archive / AX）   45s   —— 允许慢，但仍低于桥的 60s
  ```

  45s **严格低于**桥的 60s 是刻意的：必须让**本扩展先报错**。否则调用方看到的是桥的
  `command_timeout`（effectState=unknown），那句话说明不了任何原因。
- **按方法分档，不按命令**：`Page.captureScreenshot` 来自 `screenshot`、
  `Page.captureSnapshot` 来自 `archive`、`Accessibility.getFullAXTree` 来自 `snapshot mode:"ax"`——
  真正慢的是**那次调用**，不是命令名。按方法归类意味着：将来任何序列化整页的命令都自动继承正确预算，
  也没有任何调用点能忘记传（`dbgSend` 的默认值就是 `debugTimeoutFor(method)`）。
- **台子** `verify/verify_cdp_budget.mjs`（**15 项**）：三种慢抓取各跑一次（并发，
  互不依赖）、冻住页面时交互命令仍在 ~10s 报错、抓取档结构约束（存在 / 低于桥上限 / 宽于交互档 /
  按方法归类 / 无调用点绕过）。**四个变异各被抓住**：取消抓取档 → 3 项红；抓取档越过桥上限 → 1 项红；
  放宽交互死线 → 2 项红；漏掉全页截图 → 2 项红。
- **台子自身修了两处**：① 第一版把 detail 写成「没找到 …」挂在 PASS 后面，输出自相矛盾，改成一律报
  **实际值**；② 反向断言「无调用点硬塞死线」把**函数定义本身**当成了调用点（4 参形状一样），误报一次，已排除定义行。
- `npm run verify`：**2117 项** exit 0（v1.8.10 是 2100 项）。
- **仍未做**：**事件按 sessionId 过滤**（跨源 iframe `Target.attachToTarget` 的前置）。
## v1.8.10 (2027-01-02)

**扩展不用更新**（仍是 v1.8.8）。这一版是 **v1.8.9 的修复**——我把同类问题只修了一半。

- **v1.8.9 错在哪**：它把 `dsh-tools` / `dsh-settings` 的上限抬到 `<0.5.0-0`，于是**宿主门禁**那一侧对 0.4 全绿。但那只是这个 peer 范围的两个读者之一；**包管理器**那一侧（semver 默认语义）对 `0.4.0-rc.2` 仍判 **false**，实测 `npm install` 直接抛 `ERESOLVE`——「声明上写着支持，装的时候装不上」。
- **机制**：semver 对预发布版本的规则是——只有当范围里存在**同一 `[major,minor,patch]` 元组**、且本身带预发布后缀的比较器时，该预发布版本才可能匹配。`>=0.1.0-rc.1 <0.5.0-0` 的上界元组是 `0.5.0`、下界是 `0.1.0`，中间那些 `0.4.0-rc.x` 一个都匹配不上。本仓库顶部注释早就写了「同一个范围有两个读者」，而 v1.8.9 只盯着门禁那一个。
- **修法**：把实测过的每一代**按元组分别写出来**，同时保留每条线的上界以兜住未来的稳定版：

  ```
  0.1.2-rc.1 || 0.1.7-rc.2 || >=0.2.0-rc.2 <0.3.0-0 || 0.2.1-alpha.2
    || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0
  ```

  实测：**8 代已验宿主在两个读者下全过**（0.1.2-rc.1 / 0.1.7-rc.2 / 0.2.0-rc.2 / 0.2.1-alpha.2 / 0.3.0-rc.1 / 0.3.0-rc.5 / 0.4.0-rc.1 / 0.4.0-rc.2），且未来稳定版 0.2.1 / 0.3.0 / 0.4.1 / 0.4.9 仍被接受——抬高上限不是一次性补丁。
- **测试盲区一起补掉**：`verify/verify_peers.mjs` 原来只断言「宿主门禁」一侧，这正是 v1.8.9 能带着缺陷发出去的原因。现在**每代宿主同时断言两个读者**（门禁 `includePrerelease:true` 与默认语义），并额外断言未来稳定版不被排除；`SUPPORTED_HOSTS` 从 6 代补到 8 代（补上真实发布过的 0.3.0-rc.5 与 0.4.0-rc.1）。
- **pnpm 与 npm 都实测过**：`dsh plugin` 底层用 pnpm，它本来就能装 v1.8.9（peer 冲突只是警告）；但**默认语义被判 false 仍是缺陷**——任何严格解析器（npm 默认行为）都会拒绝。所以修的是声明本身，不是绕过某个包管理器。
- `npm run verify`：**2100 项** exit 0（v1.8.9 是 2070 项）。
- **仍未做**：**事件按 sessionId 过滤**（跨源 iframe `Target.attachToTarget` 的前置）。
## v1.8.9 (2027-01-02)

**扩展不用更新**（扩展仍是 v1.8.8）。这一版只改插件声明 + 把真宿主契约台改成跟最新一代走。

修 **dsh 0.4.x 上插件整行被跳过**（与 v1.8.7 修的 #42 同一类，但换了一代）：

- **症状**：DSH 升到 `0.4.0-rc.1` / `0.4.0-rc.2` 后，profile 启动把本 bundle 判为 `incompatible-version` 整行跳过——9777 无人监听、`browser_*` 一个都不出现，与「没装」完全一样。
- **根因（用宿主自己那句 semver 证的）**：宿主门禁是 `semver.satisfies(hostVersion, peerRange, { includePrerelease: true })`。实测本插件旧声明：
  - `0.3.0-rc.1` → ACCEPTED
  - `0.4.0-rc.1` / `0.4.0-rc.2` → **REJECTED**（`dsh-tools` 与 `dsh-settings` 都不满足）
  - 且 `@deepseek-ai/cordis` 4.3.0 不满足旧范围 `~4.0.4 || ~4.2.0`
- **改动（只有声明，`src/` 与 `lib/` 一行未动）**：
  - `dsh-tools` / `dsh-settings`：上限 `<0.4.0-0` → **`<0.5.0-0`**。精确支 `0.2.0-rc.2` 保留作解析器锚点：`maxSatisfying` 仍落在 0.2 这代，不会自动跳到 0.3/0.4 的 rc。
  - `@deepseek-ai/cordis`：`~4.0.4 || ~4.2.0` → **`~4.0.4 || ~4.2.0 || ~4.3.0`**。依据不是猜的：我把 `dsh-tools` / `dsh-settings` / `dsh-system-prompt` 的 **0.4.0-rc.2 真实包体 `npm pack` 下来读 `package.json`**，三个的 peer 都是 `~4.3.0`。
- **代码是否需要动？仍然是「不用」**，但这次不是靠读散文，而是靠**真宿主实跑**：`verify/verify_host_contract.mjs` 装真 0.4.0-rc.2 宿主（cordis 4.3.0 / schemastery 3.21.0），把构建产物放进去——`apply()` 不抛错、**30 个工具全部通过 0.4 的 `defineTool` 校验**、桥真的监听、`settings` 走兜底且 `configure()` 被调用。10 项全过。
- **真宿主契约台改造**：`verify/verify_host_03.mjs` → **`verify/verify_host_contract.mjs`**，默认宿主 `0.4.0-rc.2`（`DSH_HOST_VERSION` 可换，0.3 一代也还能跑），`cordis`/`schemastery` 按宿主代自动配对——配错依赖会让探针因为与插件无关的原因变红或变绿。脚本名从 `verify:host03` 改为 **`verify:host`**。
- 顺带修了探针自身一个 Windows 缺陷：Node 24 拒绝无 shell 地 spawn `npm.cmd`（EINVAL，CVE-2024-27980 的加固），而 `shell: true` 又会让参数重新拼接。改成直接用当前 node 跑 npm 自己的 `npm-cli.js`，两条都绕开，也不依赖 PATH。
- `npm run verify`：**2070 项** exit 0（v1.8.8 是 2066 项）；`npm run verify:host`：**10 项** exit 0（真 0.4.0-rc.2）。
- **仍未做**：**事件按 sessionId 过滤**（跨源 iframe `Target.attachToTarget` 的前置）。另外插件市场目录仍挂在旧包名 `@caob23/dsh-browser-control`（冻在 1.0.19），那两个报告单独处理。

## v1.8.8 (2026-12-21)

**扩展要更新一次：v1.8.5 → v1.8.8。** 插件同时更新。修 issue #39。

- **问题**：`browser_navigate` 落到一个 **401** 页面时报告「加载成功」。回执里有最终 URL、`title`、`pendingUrl`、`readyState`、`siteUnreachable`，但**没有 HTTP 状态**——于是「正常 200」和「服务端 401 的错误文档」在调用方看来一模一样。截图、读取都对着错误页做，而且一切看起来正常。报告者给的复现很具体：本地服务首次请求下发 cookie、单次导航天然落到 401。
- **修法**：落点探针从「只取 `location.href`」改成**一次求值同时取回 `href` 与主文档的 HTTP 状态**（Navigation Timing 的 `responseStatus`，Chrome 109+；它是页面状态，既不需要 Network 域，也不多发一次 CDP）。回执新增 `httpStatus`。
- **关键约束：不知道就不许编**。`file:` / `about:` / 部分 bfcache 情形下 `responseStatus` 为 0，此时**省略该字段**，绝不默认成 200——编一个 200 正是这个 bug 的镜像。探针因预算被跳过或超时时同样省略，命令照常成功。老扩展不回这个字段也照常工作。
- **render**：`>= 400` 时文案改成「landed on … — but the server answered HTTP 401, so this is an error document, not the page content」，不再说「now shows」；2xx 仍按「已显示」叙述，只补一个 `(HTTP 200)`。
- **没有做「401 自动重试一次」**（报告者的第 2 个期望）。那会把「真的需要用户介入的 401」也重放一遍，语义上更危险；把状态如实交回调用方、由它决定是否重试，更安全。这一点我在 issue 里说明了，留有反对空间。
- **台子**：新增 `verify/verify_nav_status.mjs`（9 项，扩展侧，假 CDP 控制 `responseStatus`）；`verify_nav_report.mjs` 增加 6 项（插件侧：声明、带出、render 警告、状态 0 不编造、老扩展兼容）。**四个变异各被抓住**：不回状态 → 3 项红；**编造 200 → 3 项红**；插件不带出 → 4 项红；render 不警告 → 1 项红。
- `npm run verify`：**2066 项** exit 0（v1.8.7 是 2047 项）。
- 仍未做：**事件按 sessionId 过滤**（跨源 iframe 的前置）。

## v1.8.7 (2026-12-21)

**扩展不用更新**（扩展仍是 v1.8.5）。这一版只改插件声明，外加一条真宿主契约台。

修 issue #42 / #40 / #41：**插件在 dsh 0.3.x 上整行被跳过**。

- **症状**：`dsh 0.3.0-rc.1` 启动时输出 `disabling profile plugin browser-bridge: incompatible-version`，9777 无人监听、`browser_*` 一个都不出现——表现与「没装」相同，排查成本极高。有三位用户都撞上了。
- **根因**：宿主的兼容门禁拿**宿主版本号**去 `semver.satisfies(runtimeVersion, peerRange, { includePrerelease: true })`。我们的 peer 上限还停在 `<0.3.0-0`，于是 0.3.0-rc.1 被判不兼容。
- **修法**：
  - `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-settings`：`0.2.0-rc.2 || >=0.1.0-rc.1 <0.3.0-0` → **`<0.4.0-0`**。精确支 `0.2.0-rc.2` 保留：它是包管理器的锚点，`maxSatisfying` 仍把解析器按在 0.2 这代，不会自动跳到 0.3 的半成品。
  - `@deepseek-ai/cordis`：`~4.0.4` → **`~4.0.4 || ~4.2.0`**。实测 0.3.0-rc.1 的三个包 peer 都是 `~4.2.0`，声明应当如实。
  - **摘掉 `@deepseek-ai/dsh-invariants`**（peer + devDependency + `./invariant` 子导出 + `src/invariant.ts`）。这个包在 0.3 这一代**根本不再发布**（npm 上最新只到 `0.1.7-rc.1`，next 是 `0.2.0-rc.2`；0.3.0-rc.1 的 45 个宿主包里也没有它）。继续声明一条装不上的 peer，只会让解析器去捞一个 0.2 时代的孤儿包。原 companion 的 `install` 是**空函数**（本插件没有需要校验的持久化不变量），所以摘掉零行为损失。
- **代码是否要改？两个 PR 说法相反，这里给实测答案**：主入口**不用改**——`defineTool` 仍在、`ctx.tools.register(tool)` 仍是单参、`settings.configure({auto}, owner)` 签名未变，而 `settings.register` 在 0.1.7+ 就已消失、插件早有 `typeof register !== 'function'` 兜底。改动只在**声明**。但「不用改代码」不等于「不用改声明」：那条 peer 与 `./invariant` 必须动，否则门禁与解析器都不对。
- **新增 `verify/verify_host_03.mjs`（真宿主契约台）**：首次运行把**真实发布的 0.3.0-rc.1** 宿主包装进 `verify/.host03`（gitignore），再把构建产物放进去，用 0.3 的 `defineTool` 逐个校验我们的 **30 个工具**、确认桥真的监听、确认 `settings` 走兜底且 `configure()` 被调用。这是唯一能判定「运行期 API 还对」的证据——semver 门禁只是数学。CI 的 build 作业加了一步跑它；**故意不放进默认 `verify` 链**，那条链要保证离线可跑。
- 顺带修一处**测试台自身的缺陷**：假 `ctx.effect` 以前只把回调存起来、从不执行，而真 cordis 是**立即执行** effect 体并保存返回的 disposer。第一版 0.3 探针因此「证明」了 `configure()` 从未被调用——是假件的错，不是插件的错。
- **v1.8.6 发布到 npm 后又立刻撤换成 1.8.7，原因说来不体面但必须记**：删掉 `src/invariant.ts` 之后，`lib/types/invariant.js`（上一轮 `tsc` 的产物）还留在磁盘上，而 `tsdown.config.ts` 的第二个入口读的正是 `lib/types/invariant.js` —— 于是它把已删除的 companion **重新打包**成了一个 `lib/invariant.js`。`tsc` 不会清理旧产物，光删源码不够。修法：删掉 tsdown 的那个入口 + 删掉残留产物。**并加了一条回归断言**（`verify_peers` 5b）：那两个文件不得存在、`exports` 不得再有 `./invariant`、`files` 不得再列它——否则这种「幽灵复活」还能再发生一次而不被任何测试发现。
- `npm run verify`：**2047 项** exit 0（v1.8.5 是 2046 项）。真宿主契约台另有 10 项，单独跑 `npm run verify:host03`。
- 未动：**事件按 sessionId 过滤**（跨源 iframe 的前置），以及 issue #39 的 `navigate` HTTP 状态上报——下一个版本单独做。

## v1.8.5 (2026-12-03)

**扩展要更新一次：v1.8.4 → v1.8.5。** 插件同时更新（插件侧代码无行为变化）。

v1.8.4 合入 main 之后 **CI 红了**——红在我自己 v1.8.3 写的代码里，而且是个真问题，不是台子挑剔。

- **问题**：`wait` 的两条终止路径撞在一起。被冻住的渲染器每 1s 一个分片，`unresponsive >= 2` 在 ~2000ms 触发；而「预算用尽」也在 2000ms 检查。`timeoutMs: 1000` 时到底报哪一句，取决于第二个分片与预算检查谁先落地——差 1ms。本地报 `wait timeout after 1000ms`，CI 报 `did not answer 2 times`。**同一输入、两种解释**，这就是不确定性，而它对模型是可观察的（同一操作会得到两条不同的建议）。
- **修法**：预算检查放到分片计数**之前**。预算真的用尽时，那本来就是更准确的说法——调用方给的时间确实到了。现在 `timeoutMs ≥ 2 个分片` 一律报 timeout，确定性。
- **台子** `verify/verify_wait_determinism.mjs`（4 项）：拿一串贴着临界值的 `timeoutMs`（1000 / 1001 / 1005 / 1010 / 1050 / 1100 / 1500 / 1900 / 1950 / 1990 / 1999 / 2000 / 2001）反复打，13/13 一致报 timeout；同时断言**另一条诊断仍然可达**——预算远大于分片时（30s）仍报「页面不答」并给出 `browser_dialog` 建议。这条很关键：只测「现在统一了」会把「`did not answer` 变成死代码」当成修复，而那是把一个有用的诊断悄悄删掉。
- `npm run verify`：**2046 项** exit 0（v1.8.4 是 2042 项）。
- **仍未做**：**事件按 sessionId 过滤**（跨源 iframe 的前置）。

## v1.8.4 (2026-12-03)

**扩展要更新一次：v1.8.3 → v1.8.4。** 插件同时更新（插件侧代码无行为变化）。

补上 v1.8.3「仍未做」的第 1 条：分片保护当时只加在 `wait` 上，其余命令仍会被冻住的渲染器拖成桥超时。

- **问题**：`policy:"manual"` 是**故意**让原生弹窗留在页面上的（用户可能想自己读一遍）。代价是渲染进程停住，`Runtime.evaluate` 的 Promise **永不 settle**——而 `dbgSend` 当时没有任何截止时间。于是**任何**一条命令都会一路等到桥那边的 60s 兜底超时，报出来的话术是「桥超时」，与「扩展掉线」长得一模一样，排查成本极高。
- **修法一：每次 CDP 调用自带截止时间**（`DBG_TIMEOUT_MS` = 10s）。重页面单次调用绰绰有余，又远低于桥的 60s。`cmdWait` 仍用它自己更紧的 1s 分片，不依赖这个值。
- **修法二：把真正的原因说出来**。扩展现在记住哪些标签页有**未应答**的弹窗（`Page.javascriptDialogOpening` + manual），超时时直接点名「弹窗挡住了渲染器」并给出下一步（`browser_dialog policy:"accept"`）。`Page.javascriptDialogClosed`（用户在浏览器里自己关掉）会把这条账清掉，不会一直冤枉该标签页。
- **修法三：切 policy 就是释放手段**。`browser_dialog` 改回 `accept`/`dismiss` 时，会真的对每个阻塞标签页发 `Page.handleJavaScriptDialog`，不用靠刷新页面把渲染器要回来；回执新增 `blockedTabs`。
- **关键的不变式**：超时**绝不**走 `withCDP` 的 `cdp_detached` 重放路径。重放一条已经部分生效的命令会让副作用发生两次（`cmdClick` 会点两下，`mode:"type"` 会重复输入）——所以超时用的是独立的 `cdp_timeout` 错误码，并有一条断言专门钉住「超时后没有重新 attach」。
- **台子** `verify/verify_cdp_timeout.mjs`（**11 项**）。假件的关键细节：**被冻住的渲染器仍然会应答 domain enable**，卡住的只有页面求值；第一版台子连 `Page.enable` 一起挂住，每条命令先等两次 10s 超时，台子自己就先挂了。
- **五个变异各被抓住**：去掉截止时间 → **6 项**红；超时伪装成 `cdp_detached` → **6 项**红；超时不点名弹窗 → **2 项**红；切 policy 不释放弹窗 → **2 项**红；关闭事件不清账 → **1 项**红。
- `npm run verify`：**2042 项** exit 0（v1.8.3 是 2029 项）。
- **仍未做**：**事件按 sessionId 过滤**（跨源 iframe `Target.attachToTarget` 的前置）。这是扩展侧清单上的最后一条。

## v1.8.3 (2026-12-03)

**扩展要更新一次：v1.8.2 → v1.8.3。** 插件同时更新（插件侧代码无行为变化）。

这一版修的是「**冻结只对手上还没开始的命令有效**」——v1.8.1/v1.8.2 一直挂在「仍未做」里的那条「在途复查」。

- **问题**：`browser_wait` 在 service worker 里跑一个最长 **2 分钟**的轮询循环（每步一次 `Runtime.evaluate` + 50ms）。用户在这期间点「锁定」，那条 wait **一直跑完**，最后照常返回 `{waited}`——模型接着往下操作。用户以为按下去一切停了，其实没有。台子实测：冻结之后求值次数从 4 继续涨到 23，直到 8s 超时才结束。
- **修法一：在途复查**。轮询每一圈都重新看一次 `hardLocked`，冻结即抛 `hardLockRefusal('wait')`——沿用同一条线协议前缀，所以插件那边照旧归到 `locked_by_user` / `not_started`。实测冻结后 **249ms** 结束，且此后再无求值。
- **修法二：卡死的页面不许把命令钉住**。原生弹窗在 `policy:"manual"` 下会把渲染进程停住，`Runtime.evaluate` **永不返回**——原来的 wait 会卡死在这个 await 上，连「锁没锁」都没机会再问，只能等桥的 60s 超时。现在每次求值与一个 1s 分片赛跑：分片赢了就当作「页面没应答」，连续两次就带着**可操作的错误**退出（提示大概率有弹窗挡着、用 `browser_dialog policy:"accept"` 处理），既守住超时预算，也让冻结检查能继续跑。
- **台子** `verify/verify_inflight.mjs`（9 项）：冻结打断在途 wait / 不再发求值 / 卡死页面在自身上限附近收敛 / 卡死+冻结时冻结优先。**两个变异**（去掉在途复查、去掉分片）**各让 4 项转红**。台子自身从不 `await` 被测 promise——被测代码可能就是永不 settle 的那一个，直接等会把台子一起挂掉（第一版就这么挂过）。
- `npm run verify`：**2029 项** exit 0（v1.8.2 是 2018 项）。
- **仍未做**：① 其它命令（`click` / `type` / `find` / `snapshot`）仍会 `await` 一个被弹窗挡住的渲染器直到桥超时——分片保护目前只加在 wait 上，因为这些命令单步很短、加分片要先想清楚「部分输入已经打进去」的语义；② **事件按 sessionId 过滤**（跨源 iframe 的前置）。

## v1.8.2 (2026-12-02)

**扩展要更新一次：v1.8.1 → v1.8.2。** 插件同时更新（`1.8.1 → 1.8.2`）。

这一版做的是「ref 代次」——v1.8.1 里明确记账、当时没敢仓促动的那一条。

- **问题**：ref 是页面状态（一个 DOM 属性），而**每一次快照都会清空并重新编号**。所以快照 #1 发出去的 `e3`，在快照 #2 跑完之后**静默地**指向了另一个元素——一次按旧 ref 的点击就落在调用方从没看过的位置上。多会话/多 agent 盯着同一个标签页时，这不需要谁犯错，只要有人多取了一次快照。
- **修法（扩展）**：代次写进属性值本身——`data-dsh-ref="g2:e3"`。属性是页面状态，代次跟着它走，不会出现「属性还在、编号却已经被别人改过」的错位。快照回执新增 `generation`。
- **修法（插件）**：记住**本会话**在这个 (浏览器, 标签页) 上看到的代次，`browser_click` / `browser_type` 传 `ref` 时把它带进选择器。过期代次由扩展在**发出任何命令之前**拒绝，错误写明「这个 ref 属于快照 #1，当前是 #2，请重新 `browser_snapshot`」——比 `element not found` 可操作得多。
- **兼容（重要）**：模型可见的 ref **仍然是 `e3`**，没有变成 `g2:e3`；老插件（1.8.2 之前）发的裸 `data-dsh-ref="e3"` 由扩展**按当前代次**解释，所以**只升级扩展不会打断老插件**。没有会话身份（HTTP 面）同样走裸 ref，维持旧语义。
- **台子** `verify/verify_ref_generation.mjs`（20 项）：A 段用真实扩展代码 + 迷你 DOM 验属性上的代次、过期拒绝、裸 ref 归一、未快照标签页不编造代次；B 段用真插件 + 假扩展验回执字段、`ref → g<N>:e` 的选择器、跨会话隔离、CSS 不掺代次、closed schema。**三个变异**（不拒过期 ref / 属性退回裸 ref / 插件忽略代次）分别让 **3 / 4 / 1** 项转红。
- `npm run verify`：**2018 项** exit 0（v1.8.1 是 1995 项）。
- **仍未做**（承 v1.8.1 的清单，去掉本次的 ref 代次）：**在途复查**（长命令跑起来后不复查锁/浮层中止）、**dialog 拦锁**（原生弹窗拦住页面线程时硬锁对已在途的命令无效）、**事件按 sessionId 过滤**（做跨源 iframe 的前置）。

## v1.8.1 (2026-11-27)

**扩展要更新一次：v1.8.0 → v1.8.1。** 插件同时更新（`1.8.0 → 1.8.1`，插件侧代码无行为变化）。

这一版只做一件事：**并发下的静默错误**。桥把每条命令直接 `runCommand(...)` 扔给扩展、**不排队**（`handleBridgeMessage` 不 await），所以「先来的还在读盘，后来的已经改完」是真的会发生。

- **本地硬锁（panic switch）会 fail-open（修了）**：`syncHardLock()` 读 `chrome.storage.local` 时**不设防**——用户在弹窗点「锁定」的那一刻如果正好有命令在读盘，读回来的旧值（上锁之前的值）会把它覆盖掉：内存里 `hardLocked` 翻回 `false`、徽标从红色 `LOCK` 变回绿色 `OFF`、下一条命令直接放行。**而这个功能唯一的失败方式就是「以为锁着其实没锁」**。现在用代次护栏：每次弹窗切换都递增代次，在途读取落地时若代次已变就丢弃自己的答案。反向同样成立（解锁不会被旧值翻回去）。
- **并发命令只读一次盘（修了）**：两条命令同时到会各自发起一次读、各自赋值，结论可能一半一半。现在共享同一个在途读取。
- **快照按标签页串行（修了）**：快照 = 「清空所有 ref，再按新编号盖一遍」，两条并发就会交错成 A 清、B 清、A 盖 e1、B 把 e1 盖到**另一个元素**上——页面于是同时存在两个 `data-dsh-ref="e1"`，点 ref 变成看 `querySelector` 先返回哪个，纯粹的时序造成的点错地方。现在每标签页一条链，清空+盖号是原子的；一次失败不会把这条链卡死，链尾会自己回收。
- **台子** `verify/verify_concurrency.mjs`（18 项）：硬锁三条（上锁竞态 / 解锁竞态 / 读不出锁时的共享读盘与 fail-closed）+ 快照四条（串行、两次都成功、失败不 wedge、链表收尾）。**两个变异各被抓住**：去掉硬锁代次护栏 → **6 项转红**（徽标 LOCK→OFF、命令放行），去掉快照串行 → **1 项转红**（最大并发 2）。
- `npm run verify`：**1995 项** exit 0（v1.8.0 是 1973 项）。
- **仍未做，如实记在这里**（原先 v1.7.9 写的是「留在 v1.8.0 那一次扩展更新里」，但 v1.8.0 只带了实例身份，没有带上它们——那句是错的，这一版把它改对）：
  - **ref 代次**：快照被后来的快照取代后，调用方手里的旧 `e3` 仍会**静默**解析到重新编号后的另一个元素。修法是让 ref 带代次（`g<N>:e3`）并让插件记住本会话每个标签页的代次，过期 ref 变成「明确报错」而不是「点错地方」。这是一个会改变 ref 语义的改动，需要同批更新文档与全部 ref 相关台子，单独一版做。
  - **在途复查**：长命令（`wait` 等）跑起来之后不再复查锁/浮层中止状态。
  - **dialog 拦锁**：原生弹窗拦住页面线程时，硬锁对「已经在途」的那条命令不起作用。
  - **事件按 sessionId 过滤**：CDP 事件目前不区分 session——只有做跨源 iframe（`Target.attachToTarget`）时才必须先补上。

## v1.8.0 (2026-11-26)

**扩展要更新一次：v1.7.5 → v1.8.0**（新增实例身份）。插件同时更新。修 issue #22：同一个会话里同时驱动多个 Chrome profile，按实例路由命令。

这一版的判据只有一条：**命令落到哪个浏览器**。两个 profile 各登录一个账号时，猜错一次就是把点击、输入甚至删除操作打在另一个登录态上——所以这里的核心契约是 fail-closed，宁可报错也不猜。

- **实例身份**：扩展首次启动生成一个 id 落 `chrome.storage.local`，浏览器重启、扩展重载都不换；hello 帧带 `instance: {id, label}`。label 在弹窗「高级 → 实例名称」里填，**改名不换 id、也不重连**（同一个 socket 上重报一次 hello）。零新权限（`storage` 本来就有）。存储读不出来时退化成内存 id 继续连接——身份只用于路由，不是安全边界。
- **桥的连接表**：从「一个槽、后连替换先连」改成 `links` + `keyed` 两张表。**同一 id 重连只替换它自己**，另一台浏览器不受影响。无身份的旧扩展进 `legacy` 单槽，**保留**替换语义（两个匿名浏览器无法区分，静默复用会让「这条点击落在哪」无法回答），并可与新实例并存、用 `instance:"legacy"` 点名。
- **26 个浏览器工具都带 `instance`**：接受 label（大小写不敏感）、完整 id、或唯一 id 前缀；优先级是 路由键 → 完整 id → label → 前缀，**任一档命中多个就报错**。4 个本地工具（cleanup / audit / journal / sessions）不带——它们只动本机。
- **fail-closed**：多实例在线而没给 `instance` ⇒ `instance_required`（HTTP 409），**零派发**；歧义或对不上 ⇒ `instance_not_found`（HTTP 404）并列出候选。单实例时行为与 v1.7.15 逐字一致。
- **`tabId` 是实例内的**：多实例时带 tabId 的命令也要带 instance；桥绝不跨实例猜 tabId 属于谁。会话工作页也因此升级成 **`(instance, tabId)` 对**——A 上的 tab 42 不会被注入到 B 的调用里（v1.7.6 的单值记录在这里会串号）。
- **掉线隔离**：某个实例断开只失败**它自己**的在途命令，其它实例照常返回。能力闸门 `extension_outdated` 改读**目标实例**的 hello，而不是「最后连上的那个」。
- **观测面**：`/api/status` 增 `instances[]`（状态页也能看到清单）。**单实例时**旧字段 `hello` / `connectedAt` / `extensionProtocol` 照旧填，多实例时留空——两个不同的 hello 争不了一个字段。`browser_info` 多实例且没指定时**只返回清单、不碰任何浏览器**；指定时回执里多一个 `instance`，直接回答「我连的是哪个 profile」（两个 profile 版本相同时以前报的一模一样）。
- **审计**：条目带 `instance` 字段，`browser_audit` 可按它过滤（过滤日志，不联系浏览器）；render 里写成 `tab 7 on work`。
- **台子** `verify/verify_multi_instance.mjs`（66 项）：并存与三种路由、同 id 重连只换自己、fail-closed 与零派发、label/前缀歧义、legacy 单槽与并存、在途命令的掉线隔离、HTTP 409/404/200、`/api/status` 两种形状、会话 `(instance, tabId)`、审计维度，外加静态对账（26 个工具都带并传下去 / 4 个本地工具不带 / instance 从不写进 params）。**两个变异**（多实例不再 fail-closed、连接表退回单槽）分别让 **7 项 / 32 项**当场转红。
- `npm run verify`：**1973 项**，exit 0（v1.7.15 是 1905 项）。
- **兼容**：协议版本仍是 1（新增的是 hello 的可选字段，老桥忽略）；新插件 + 老扩展 = legacy 单槽，行为与 1.7.x 一致；老插件 + 新扩展 = 老桥忽略 `instance`，照旧单实例。多实例并行需要两边都新。

## v1.7.15 (2026-11-23)

**纯插件发版**（扩展仍是 1.7.5，**不用重装**；扩展侧只有注释与实现对齐）。修 #30 与 #31 两个 PR。

- **版本闸门补全（老扩展不再被放进未知命令）**：扩展命令面从 1.0.0 的 16 条长到 1.7.2 的 40 条，但插件的 `EXTENSION_COMMANDS_BY_VERSION` 只登记了 1.5.0 之后的五组，把中间 **14 条**当成「基线命令」放行。缺 `capabilities` 握手的老扩展（1.7.2 之前）用这些工具时会绕过闸门，把扩展根本不认识的命令直接发下去，得到的是 `unknown command: xxx` 这种既不说清原因、也不告诉你怎么修的错误。现在映射表补齐到 11 组、覆盖全部 24 条非基线命令；相应调用点加闸门后共 **25 处**，在**发命令之前**就报 `extension-outdated`，写明缺哪条命令、哪一版加进来的、去哪儿更新。零倒退：1.0.0 基线命令一条闸门都没加，老扩展仍按原样工作。
- **台子**：新增 `verify/verify_gate_coverage.mjs`——用 40 个 git tag 物化真实历史 `extension/background.js` + `manifest.json`，建「命令 → 首次出现的扩展版本」真值表，反查映射表既不漏也不吹（把映射表还原成旧的 5 条会当场红，点名 14 条漏登记）。`verify_compat_matrix.mjs` 的兼容档位从 6 档扩到 **12 档**（v1.0.0 ~ v1.7.2）——原最低档 v1.2.0 已经包含全部 6 条曾漏网命令，失败路径一条都测不到。
- **慢输入自证（`slow_input` 告警）**：`click` / `type(mode:"type")` / `press` 在一个**从未激活过**的标签页上每个输入事件都要等约 5s 的合成表面，一次点击三个事件、约 15s。桥的上限是 60s，所以它**不超时也不报错**，结果里没有任何字段解释为什么慢——模型会去 reload（丢掉真实状态）或者再点一次（在已生效的页面上多点一下）。现在 `execute()` 量真实耗时，超过 1000ms 的这三条命令在结果里附 `durationMs` 与 `warning`，说清原因并指向 `browser_tabs action:"activate"`。`input` 的 `fill` 模式不派发按键，因此不报；其余命令结果形状不变。
- **三处过时注释修正**：`cmdClick` / `cmdInput` / `cmdPress` 里的注释还写着「先把标签激活，坐标才有意义」，而 v1.7.11（#25 不抢前台）已经删掉了激活动作。注释与实现相反，是这个缺陷能长期潜伏的原因之一。
- **台子**：新增 `verify/verify_slow_input.mjs`（22 项：慢的会自证、快的会闭嘴、`fill` 模式不报、严格 schema 的工具形状不变）。

## v1.7.14 (2026-11-15)

**扩展更新一次：v1.7.5**（需要重装）。修 issue #29：同源 iframe 里的点击/输入/查找/快照。

- `browser_click` / `browser_type` / `browser_find` 新增 `frameSelector`，也可以把路径写进 selector：`"iframe#shell >>> textarea"`（可嵌套）。没有 frame 语法时行为与旧版逐字一致——只查顶层文档，不改变既有选择结果。
- `browser_snapshot` 自动走进所有**可读的同源 iframe**：ref 编号在整个帧树唯一、属性写在元素自己的文档上，拿 ref 去 click/type 不需要再指定 frame；回执行尾标 `(in iframe#shell)`，跨源帧数量如实写 `crossOriginFrames`。
- 帧内元素的 rect 与鼠标坐标换算到顶层视口（iframe 偏移 / 边框 / 缩放）；命中复核逐层进入 `contentDocument`，顶层 `elementFromPoint` 只看到 iframe 不算被遮挡；自己的接管浮层挡住 iframe 时仍能旁路并标 `bypassedOwnOverlay`。
- 跨源 iframe 报 `cross-origin iframe: <src> — only same-origin frames can be reached`，不做「静默退回顶层」这种会点错元素的降级；跨源要 Target session，属于 cdp v2。
- **`browser_type {mode:"type"}` 第一次暴露到工具面**（扩展命令早就支持，插件从没传过）：先聚焦帧内元素，再逐字符发可信 keyDown/keyUp——hterm/xterm 这类只认真实按键的终端用这个；它们的 `value` 可能一直为空（按键被组件消费），不能拿回执的 value 判断没输入。
- 旧的 1.7.4 及更早扩展收到 frame 调用时，插件在**发命令前**报 `extension-outdated` 并指向 v1.7.5；普通调用零影响（零倒退铁律）。
- 台子：`verify/verify_frames.mjs` 23 项——自建最小 DOM 让注入表达式真的执行，覆盖帧树遍历、坐标换算、逐帧命中、ref 跨文档解析、浮层旁路、跨源错误与插件版本闸门；5 个变异（忽略 frame 段 / 跳过坐标换算 / ref 只查顶层 / 命中只查顶层 / 摘掉闸门）各被抓。`npm run verify` **1405 项** exit 0。

## v1.7.13 (2026-11-15)

**扩展更新一次：v1.7.4**（需要重装；插件侧无行为变化）。修 issue #28：`press` / `type` 的标点键值。

- 根因：单字符直接用 `charCode` 当 `windowsVirtualKeyCode`。标点的 charCode 恰好是另一个虚拟键：`.` 46=Delete、`-` 45=Insert、`,` 44=PrintScreen、`'` 39=ArrowRight；`:` / `?` 这类还需要 Shift。hterm/xterm 按 keyCode 工作，于是 `wc -l server.log` 会变成 `wclserverlog` 甚至删字。
- 修法：建真实标点表（Period / Comma / Minus / Quote / Slash / Semicolon / Equal / BracketLeft / Backquote / 以及 Shifted 版本），`cmdPress` 与 `browser_type` 的 type 模式共用 `charKeyInfo()`；keyDown/keyUp 都带 `key` / `code` / `keyCode` / Shift。大写字母也补上 Shift。
- 台子：`verify_press_events` 新增 8 个标点 + `'A'` + 一条含 `-`、`.`、空格的 type 命令；变异（改回 charCode）当场红。
- `npm run verify` **1382 项** exit 0；兼容矩阵继续全绿。

## v1.7.12 (2026-11-15)

**纯插件发版**（扩展仍是 1.7.3）。修 issue #27：**prompt section 重名不再拖垮整条激活链**。

- 根因：我们和 `dsh-builtin-browser` 都注册全局 `tool:browser`，宿主抛 `prompt section ... already registered`，整个 `browser-bridge` 条目变成 failed——**29/30 个工具一个都没注册**，但 WS 桥和扩展其实都正常，`/api/status` 看起来全绿，极难排查。
- 修法：section 改名为 `tool:browser-control`；同时把注册包进 try/catch——提示词段落是锦上添花，重名/宿主差异只写一条 `prompt section skipped — …` 的 warning，**工具照常注册**。
- 新台 `verify_prompt_collision.mjs`（6 项）：模拟 section 抛 already-registered，断言 apply 不抛、30 个工具全在、warning 可诊断；正常路径确认名字是自己的。`npm run verify` 1363 → **1369 项** exit 0。

## v1.7.11 (2026-11-09)

**扩展更新一次：v1.7.3**——这是自 v1.7.2 起第一次动扩展，需要重装一次（解压覆盖后点「重新加载」）。焦点、导航探针、emoji 截断三件扩展侧修复都在这一版；之后常规功能更新继续只更插件。插件侧新增第 30 个工具 `browser_upload`。

- **`browser_upload`（#24，纯插件）**：把本机文件设到页面的 `input[type=file]`，走 CDP `DOM.setFileInputFiles`，不弹原生选择器。**默认关闭**：必须配 `allowUpload: true` + `uploadDir`（绝对目录）；只允许该目录内的文件，`..` 穿越与指向目录外的符号链接按 realpath 拒绝；单次最多 20 个；只读档与老扩展（无 cdp）零命令。回执带每个文件的真实字节数。
- **导航后置探针共享命令死线（#21，扩展侧）**：`location.href` / 错误页正文 / `readyState` 不再各自加 2s；等待耗尽预算时直接跳过探针，`nav` 卡死场景从 4823ms 降到 821ms，`tabs.open` 从 2817ms 降到 807ms，且仍如实报 `loadPending`。
- **不抢前台（#25，扩展侧）**：`click` / `type(mode:"type")` / `press` 不再 focus 窗口或 activate 标签页；`tabs.close` / `closeMany` / `nav` / `back` / `forward` 在非 `manual` 策略下先清 `window.onbeforeunload` / `onunload`（有上限，卡死页面不会挂住动作）。`tabs.open` 默认仍前台（显式 `active:false` 才后台），`waitUntil:"none"` 仍零 debugger 附着。
- **扩展侧 UTF-16 截断（#26 余项）**：find/click/DOM 快照/AX 快照的页面截断与浮层正文、网络日志 `postData`、错误页正文都改用 `pageClipWellFormed`，不再产生半个 emoji。
- **验证**：`npm run verify` **1363 项** exit 0；新增/扩展 `verify_upload`、`verify_nav_headroom`、`verify_silent`；本轮所有修复都做了变异测试（路径白名单 / allowUpload / readOnly / 探针死线 / 焦点 / 清钩子等），各被不相交断言抓住。
- **兼容**：命令面不变（upload 走已有的 cdp 通道）；插件 x + 扩展 x-n 矩阵继续全绿；插件 1.7.11 配扩展 1.7.2 仍可用，只是没有焦点/探针/截断三项扩展侧修复。

## v1.7.10 (2026-11-09)

**会话级修复（issue #26）：页面文本截断不再切出半个 emoji。** 半个 emoji（孤立 UTF-16 代理项）经 `JSON.stringify` 变成裸 `\ud83d`，模型的 JSON 解析器会拒收**整个请求体**，坏字符随会话历史每轮重放，`/compact` 也救不回。这一版把插件侧的热修发出来——**装过 v1.7.2 扩展的用户只升级插件即可，不用重装扩展**。

- **插件侧**：所有截断走 `sliceWellFormed()`（切点落在高位代理项时退一格）；`defineTool` 包装层对**每条 render 文本与错误文本**做 `toWellFormed()` 兜底（U+FFFD），因此旧扩展回传的孤立代理项也进不了请求体；`browser_read` 的窗口切片同样修好；`omittedChars` 按实际展示长度报（退掉的半个代理对算进省略，可见 + 省略 = 总长）。`browser_evaluate` 的 4000 边界即使正好切在 emoji 中间也不会再毒化会话。
- **扩展侧（已进 main，随下一次扩展更新发布）**：7 处页面文本截断（find 的 class/text、click 回执、DOM 快照 name/value、AX 快照 name/value）与 SW 侧浮层正文/网络日志 postData/错误页正文改用注入的 `pageClipWellFormed`；测试包曾以 manifest `1.7.2.1` 验证，**不是本次必须重装的版本**。
- **验证**：新增 `verify_text_safety.mjs`（20 项，含从真实 `background.js` 抽出 helper 执行、4000 边界报数对账）；`npm run verify` 1295 → **1312 项** exit 0。三处变异（plain slice / 摘掉 render 兜底 / 扩展 helper 改回 slice）各被不相交断言抓住。
- **AI 验收**：扩展 1.7.2.1 + 插件 1.7.10，按验收单跑完环境/截断/审计脱敏/wait(fn)/拖拽/快照分页/核心工具，全部 PASS，全程无 `INVALID_REQUEST`/400/会话中断；`SUPERSECRET123` 在 audit/journal 中均为 `[redacted:N chars]`。

## v1.7.9 (2026-11-09)

**这一版也没有动 `extension/`——纯插件发版**（扩展仍是 v1.7.2）。把评审清单里**插件侧剩下的四条**补齐：审计真脱敏、journal 降级可见、矩阵探针收紧、真扩展输出→schema→render 全链。

- **审计真脱敏**：以前只有输入值/cookie 值/令牌键打码与表达式截断——URL 的查询值（`?token=…&code=…`）和错误文本里的 URL 会以明文进内存账本与 `journal.jsonl`。现在保留 scheme/host/path 与参数名，查询值一律 `[redacted:N chars]`；SPA 路由片段（`#/inbox`）保留，含 `=` 或 token 字样的片段整体打码；**错误文本入账前走同一遍**。脱敏在 `AuditLog.record` 的单一入口完成，内存与磁盘同一份。
- **journal 降级可见**：`Journal.open` 失败以前只写一行日志，纯内存运行和正常落盘在工具面上长得一样。`browser_audit` / `browser_journal` 现在回执带 `journal: {enabled, error?}`，render 末尾追加 `Journal write: disabled — … this run is memory-only`。坏 `stateDir` 的台子同时验两个工具与两处 render。
- **矩阵 `expect:any` 收紧为 `answered`**：只认「真成功」或扩展回话的功能性失败 `[command_failed]`；unknown-command / extension-outdated / 断链 / 离线 / 策略拦截 / 超时 / 插件侧裸异常一律不算「管道通」。能稳定成功的探针（find/press/cookies/dialog/hold/windows/screenshot/pdf/archive）升级为 `expect:'ok'`。
- **真扩展输出→schema→render 全链**：每个成功探针的**实际扩展产出**现在直接喂给工具自己的 `output.schema`（宿主 `validateJsonSchemaValue`）与 `render`——不再只靠 render 契约台里手写的回包。为此假件补了 `Page.captureScreenshot`/`printToPDF`/`captureSnapshot` 的默认载荷；否则截图会抛裸 TypeError、PDF/存档只有功能性失败。这条链第一跑就抓出 `browser_scroll` 的假件回 `null`、输出过不了自己的 object schema（真页面回滚动状态对象），假件语义已补。
- `npm run verify` 1134 → **1295 项** exit 0。三处变异（脱敏函数直通 / `journalStatus` 恒报 enabled / 摘掉假件截图载荷）各被不相交断言抓住。
- **仍未动**：扩展侧 5 条（硬锁竞态/在途复查/dialog 拦锁、ref 代次+快照串行、事件按 sessionId 过滤）当时计划并入 v1.8.0 那一次扩展更新。**实际没有并入**（v1.8.0 只带了多实例身份）——硬锁竞态与快照串行已在 v1.8.1 修掉，ref 代次与另两条仍开着，见 v1.8.1 的「仍未做」清单。

## v1.7.8 (2026-11-09)

**这一版也没有动 `extension/`——纯插件发版**（扩展仍是 v1.7.2）。外部代码评审交来一份缺陷清单，这一版把其中**插件侧确定性的 6 类问题**全部修掉，并补上评审点名的测试缺口。

- **审计整本丢失（修复）**：`recordAudit` 里写成 `this.journal?.append(this.audit.record(input))`——journal 没开（默认就是关的）时可选链把 `audit.record` 一起短路，`browser_audit` 永远是空账本。改成先记账、再落盘。新台子用「stateDir 指向一个文件」逼 journal 打开失败来钉住它。
- **`wait(fn)` 双绕过（修复）**：`browser_wait` 的 `fn` 参数在页面里执行任意 JS，但只读白名单和脚本开关都按命令名判，于是它同时从两道门缝里漏过去。闸门改成**按调用判**：`wait({fn})` 与 `eval` 同档（`allowScript:false` 拒、`readOnly:true` 也拒），`wait(selector)` / `wait(text)` 仍是只读。失败分类同样按写调用对待：超时/取消报 `effectState=unknown`（谓词可能已经跑过）。
- **取消误报（修复）**：取消监听器只可能在 `socket.write` 之后触发（注册到写出之间是同步的），所以 after-send 的取消对写命令报 `cancelled/unknown` 而不是 `not_started`；函数开头那条「cancelled before send」检查保持 `not_started`。hint 同时覆盖两种状态。
- **拖拽三处（修复）**：①省略 `tabId` 时 drag 自己解析活动页，绕过了 v1.7.6 的会话隔离——改为先问本会话的工作标签页；②目标端点的 `scrollIntoView` 会把源滚走，现在派发前按当前几何**重测两端**，不在同一视口就拒绝（不盲发过期/越界坐标）；③`mousePressed` 之后任何失败都尽力补发一次 `mouseReleased`（独立信号），页面不会停在「左键按住」。
- **桥接边界（修复）**：WS 分片消息改为**按字节累积、FIN 时一次解码**（旧实现逐片 `toString('utf8')`，跨片的多字节 UTF-8 会碎）；被顶掉的旧连接不能再影响新连接（旧连接迟到的 close 帧过去会关掉新连接）；HTTP 非对象 body（`null` / 数组）回 400，而不是在事件回调里抛未捕获的 TypeError。
- **HTTP 命令面纳入策略与审计（行为变更）**：`/api/command` 过去直接调 `BridgeServer.execute`，绕开只读档/脚本开关，也不进审计账。现在由插件控制器执行：策略拒绝回 **403 `blocked_by_policy`**（零副作用），每条 HTTP 命令同样进 `browser_audit` / `browser_journal`。只读档下用 curl 发写命令会开始收到 403——这是修复，不是回归。
- **测试台加固**：新增 `verify_server_hardening.mjs`（11 项，手工 RFC6455 帧驱动）；兼容矩阵补上从来没有探针的 `browser_dialog`，并用恒假谓词钉住「假件不许把 wait 一律演成 true」；`verify_cdp_retry` 的 S5 过去判 `nth===1`，但焐热阶段已经消费掉第 1 次，故障从未注入——现在真的注入并要求恰好重试 2 次后成功。假件的 wait 条件改为在小 vm 里**真求值**（默认空文档）。
- `npm run verify` 1093 → **1134 项** exit 0。三处变异（恢复可选链短路 / 摘掉 wait(fn) 判定 / 逐片解码）各被不相交断言抓住并当场转红。

## v1.7.7 (2026-11-04)

**这一版也没有动 `extension/`——纯插件发版**（扩展仍是 v1.7.2）。`browser_snapshot` 支持**分页**——大页面元素多，一条快照塞不进模型预算，现在可以翻页而不是被整段截断。

- **分页在插件侧**：扩展的快照命令一直没有 offset 参数，但回执里一直带 `total`——插件每次向扩展要最大窗口（200 条），再按 `offset`/`limit` 切片。`limit` 默认 120、上限 200；`offset` 负数归零，越过窗口给空页并点名 offset。
- **页头说清位置**：「items 121–170 of 300 on the page … next page: offset 170」；页面比扩展窗口大时如实写「this extension returns at most 200-item windows — use browser_find/browser_read to reach the rest」，**不假装能翻到底**；窗口耗尽时不再给 `nextOffset`（避免模型原地打转）。
- **回执新增** `offset` / `total` / `returned` / `nextOffset` / `hasMore`；更老的扩展不报 `total` 时省略该字段、页头写「N available」，不编造页总数。ref 是**本次调用**的编号，翻页拿到的 ref 直接可用。
- **台子 `verify_snapshot_page.mjs`（16 项）**：默认页 / 中间页 / 窗口尾页 / 越界空页 / clamp / total 缺失退化 / AX 透传；render 的区间、下一页与窗口上限文案。render 契约里 200 条的截断断言同步改成「默认页分页、显式 200 才截断」。
- `npm run verify` 1075 → **1093 项** exit 0；三处变异（吞 offset / 下一页 offset 算错 / 吞 total）各被不相交断言抓住。

## v1.7.6 (2026-11-04)

**这一版也没有动 `extension/`——纯插件发版**（扩展仍是 v1.7.2）。第 29 条工具：**`browser_sessions` 多 session 隔离**——多个 dsh 会话共用一个浏览器时，各自的工作标签页不再互相抢。

- **会话身份**：取自宿主注入的工具执行上下文 `exec.agent.id`。实现上把宿主的 `defineTool` 包了一层（AsyncLocalStorage），28 处注册零改动全部自动带上会话上下文；**没有 agent 身份的调用（HTTP 面、老宿主、测试）完全维持旧行为**。
- **默认解析**：省略 `tabId` 的页面/标签类命令默认落到**本会话的工作标签页**——先在 `tabs.list` 里核验它还开着再注入；显式 tabId 永远优先。`tabs.list`/`tabs.open`/窗口类/弹窗策略这类结构性命令不参与注入（新命令默认继承隔离，安全方向）。
- **回退与收养**：工作标签页被关掉 ⇒ 忘掉、退回活动页，绝不因陈旧 id 让原本能用的调用失败；命令结果带 `tabId`（nav / screenshot / tabs.open …）⇒ 自动记为新工作页。
- **边界**：建议性隔离，不是所有权锁——跨会话看同一页显式传 tabId 即可；硬性归属（borrow/return + 用户仲裁）留给扩展侧那一版。
- **`browser_sessions`**：list 列会话/工作页/调用数（最近活跃在前，render 标「你」）；release 释放自己的工作页。纯本地 ⇒ 只读档可用。
- **台子 `verify_sessions.mjs`（20 项）**：两个 agent 的默认解析互不串、无身份不注入、tabs.open 收养、工作页被关掉后的回退与改记、tabs.list 不注入、release 后回归活动页、非法 action、只读档。`npm run verify` 1046 → **1075 项** exit 0；三处变异（摘注入 / 不核验陈旧页 / 摘收养）各被不相交断言抓住。
- 顺手修了 verify_surface 的 4000 字符扫描窗口：工具表加到 29 行后末尾两行被挤出窗口造成假红，改成扫到下一个二级标题为止。

## v1.7.5 (2026-11-04)

**这一版也没有动 `extension/`——纯插件发版**（扩展仍是 v1.7.2）。第 28 条工具：**`browser_journal` 会话恢复**——dsh 重启后还查得到上一个会话做过什么。

- **审计账本落盘**：每条命令同时进内存（`browser_audit`，本次运行）与磁盘（`<stateDir>/journal.jsonl`，跨运行）。一条命令一行 JSON，带 `run` 编号（本次插件启动时刻）——重启后按 run 分组看「上次在哪个标签页干了什么」。写盘是排队异步追加，**写失败不阻塞命令**，只告警一次。
- **存哪**：新增配置项 `stateDir`，默认 `~/.dsh-browser-control`（与 dsh 启动目录无关），可在 profile 的 browser-bridge 配置里改。上限 **1000 行**，启动时裁掉最旧的（运行中纯追加）；坏行读到就跳过，一本账不会因一行烂掉全废。
- **隐私**：写盘的是与审计同一份**脱敏后**摘要（输入值/cookie 值打码、令牌类键打码、表达式截断）——明文输入永远不落盘。
- **离线可查**：`browser_journal` 是纯本地磁盘读，扩展离线/只读档都能用——重启后先问它，再决定要不要重连浏览器。按 tabId / 命令子串过滤，limit 1–500。
- **台子 `verify_journal.mjs`（21 项）**：单元（追加/读回/坏行跳过/启动裁剪 1000 行/run 编号/三种过滤）+ **跨重启恢复**（实例 A 跑命令后销毁，同 stateDir 起实例 B：journal 读回 A 的条目且 run 分组正确，audit 只报 B 自己）+ 扩展离线可读 + 失败命令也落盘 + 只读档可查 + stateDir 默认主目录。**所有 22 处测试台配置加了临时 stateDir**——不然跑一次 verify 会往用户真实账本里写测试数据。
- `npm run verify` 1015 → **1046 项** exit 0；三处变异（启动裁剪留错端 / 写盘丢 run 字段 / render 丢 run 分组头）各被不相交断言抓住。

## v1.7.4 (2026-11-04)

**这一版也没有动 `extension/`——纯插件发版**（扩展仍是 v1.7.2）。第 27 条工具：**`browser_audit` 操作审计**——「刚才谁动了这个页面」从这一版起有账可查。

- **命令层账本**：每条经 `controller.execute()` 的命令都上账——成功、失败（带 `code`/`effectState`）、被只读档拒绝（`blocked_by_policy`）、被旧扩展闸门预检拒绝（`extension_outdated`）全都在；`browser_cleanup` 这类不走 `execute()` 的本地命令自己记账。模型看不到的内部重试与 browser_drag 一次拖拽打出的 N 次 cdp 往返也如实记，不美化。
- **脱敏**：`input` 的 value（往页面里打的字，可能是密码）与 `cookies.set` 的 value 一律 `[redacted:N chars]`；token/authorization/password/secret/apikey/cookie 类键打码；eval 表达式只留前 120 字符；单条摘要限 300 字符。审计回答的是「做了什么」，不是「内容是什么」。
- **边界与查询**：内存环形缓冲 **200 条**、dsh 重启即清（持久化留给「会话恢复」那一版）；seq 不回收——分页时中间缺号本身就是「被挤掉了」的机器可读信号。`browser_audit` 按 tabId / 命令子串 / sinceSeq 过滤，limit 1–200（默认 50，取最新）；纯本地读 ⇒ 只读档下照常可用；它不给自己上账。
- **台子 `verify_audit.mjs`（30 项）**：账本单元（脱敏/截断/环形缓冲 200 条 seq 不回收/过滤）+ 真实链路（成功·失败·本地 cleanup 按序上账、失败条目带 code/effectState、渲染里明文不出现）+ 策略（只读档拒绝也上账、只读档下审计照常可查、旧扩展预检拒绝记 extension_outdated）。render 契约 +browser_audit 行；兼容矩阵探针 28 → 29（审计是插件本地工具，所有历史面都可用）。
- `npm run verify` 975 → **1015 项** exit 0；四处变异（吞 input 脱敏 / 失败记成成功 / 环形缓冲挤错端 / 预检拒绝错记命令名）各被不相交断言抓住。

## v1.7.3 (2026-11-04)

**这一版没有动 `extension/`——纯插件发版**（扩展仍是 v1.7.2，装过的不用重装）。这是「扩展一次交付、接口预埋」之后的第一个特性：全部经预埋的 `cdp` 通道驱动，正好实战验证这条路线。

- **新工具 `browser_drag`（第 26 条）**：from/to 用 CSS 选择器（仅顶层文档）或视口坐标。**mouse 模式**发真实输入：悬停源中心 → 左键按下（buttons=1）→ N 步线性插值移动（全程按住）→ 靶中心抬起 → 落定移动——滑杆/画布/SortableJS 这类指针事件组件用它。**html5 模式**在页面里按浏览器顺序合成 dragstart → dragenter/dragover → drop → dragend（共用一个 DataTransfer）：**drop 只在 dragover 被 preventDefault 时派发**，dragstart 被页面取消就整场不拖，回执分别报 `startCancelled`/`overPrevented`/`dropFired`/`dropPrevented`——合成事件是 untrusted，页面检查 isTrusted 会忽略，这一条写进了工具描述，不装成功。**auto**（默认）按源元素的 `draggable="true"` 属性选模式，检测走 CDP `DOM.getAttributes`，不执行页面 JS。
- **端点解析零页面 JS**：选择器端点先 `DOM.scrollIntoViewIfNeeded` 再 `DOM.getBoxModel` 取中心——所以 `allowScript:false` 下 mouse 模式照常可用；html5 模式需要页面脚本，工具级拒绝并指向「改用 mouse」。只读档工具级拒绝并点名开关；`requireExtensionCommand('cdp','1.7.2')` 预检让老扩展拿到 extension-outdated + 重装指引，绝不裸 unknown command。
- **台子 `verify_drag.mjs`（39 项）**：真 background.js + 真桥 + 假 chrome，cdp 通道把 `Input.dispatchMouseEvent` 序列逐条送到，断言事件顺序/坐标插值/按钮标志（少一个 `buttons:1` 页面就不认为在拖）；html5 合成函数**在另一个 vm 里真的被执行**（假 DOM + 假 DragEvent/DataTransfer），按浏览器规则断言「dragover 不接受就没有 drop」「dragstart 被取消就整场不拖」；另测坐标端点零 DOM 查询、六种错误文案、只读档/allowScript 拒绝、旧扩展指引。
- **兼容矩阵扩到 6 个面**（新增 v1.7.2 面——第一次实测 capabilities 精确握手路径；老面继续实测版本映射兜底）：探针 27 → 28，150 → **186 项**；render 契约新增 browser_drag 行（4 项）。`npm run verify` 896 → **975 项** exit 0。

## v1.7.2 (2026-11-04)

**这一版改了 `extension/`（新增 `cdp` 命令 + hello 带 capabilities）——扩展必须重装；这也是最后一次「功能更新要求重装」**：从这一版起握手让插件知道扩展有什么，CDP 层的新能力（路线图上的拖拽 / mock / iframe / screencast……）此后全部只更插件。同时把用户定的铁律钉成机器可查的台子：**dsh 插件 x + 扩展 x-n ≥ dsh 插件 x-n + 扩展 x-n**，逐条功能比，从此不许倒退。

- **capabilities 握手**：扩展的 hello 帧现在带 `capabilities`（`COMMANDS` 键列表，v1.7.2+）。插件优先按这份清单精确判断「这条命令扩展有没有」；老扩展的 hello 不带这个字段 ⇒ 退回**版本映射**（`EXTENSION_COMMANDS_BY_VERSION`，1.5.0 起的逐版命令增量）从报上来的版本推算。不在表里的命令按基线假定在场、比所有条目都新的版本假定什么都有——扩展从不删命令，乐观方向是安全的。
- **`extension_outdated` 结构化错误**：插件比扩展新时不再让老扩展报裸 `unknown command`——9 条闸门（`requireExtensionCommand`）在发送前拦下，错误带版本现状、缺的命令、引入版本与一条**可执行的**重装指引（releases/latest → 解压 → chrome://extensions 替换旧目录），`code=extension_outdated`。升级插件对旧扩展从此是纯增益。
- **兼容矩阵台 `verify_compat_matrix.mjs`（150 项）**：从 git 标签物化**真实的历史扩展代码**（v1.2.0 / 1.5.0 / 1.6.0 / 1.7.0 / 1.7.1 五个面，不是模拟），当前插件对每面跑 27 个探针逐格验收：当年就有的工具**照常工作（≥ 当年组合）**；比扩展新的必须报带指引的 extension-outdated；错误里绝不允许 `unknown command` 冒充契约性失败；反向 **append-only**（历史命令面 ⊆ 当前命令面，扩展升级对旧插件同样纯增益）。老 hello 无 capabilities ⇒ 版本映射兜底这条路径第一次有了实测。铁律从此机器可查，不靠自觉。
- **`cdp` 透传命令（扩展内部原语，不进模型工具面）**：任意 `Domain.method` 直达 CDP——「以后只更插件」的机械基础：插件侧新功能经这条预埋通道驱动扩展里已有的 CDP 会话，不用改扩展代码。登记三处（COMMANDS / WRITE_COMMANDS / surface 的 INTERNAL_OK）+ 闸门 '1.7.2'。模型工具面维持 **25 条**不变。
- **对账升级**：`verify_surface` 新增两条（每条闸门都有版本映射兜底 / 映射里的命令都真实存在于扩展命令面）；`verify_extension_e2e` 新增两条（当前扩展 hello 的 capabilities 被桥原样收下 / capabilities 在场 ⇒ 闸门按能力放行、不走映射）。`npm run verify` 742 → **896 项 exit 0**；四处变异（吞 1.7.0 映射条目 / 吞 capabilities 解析 / 摘掉 windows.list 闸门 / 破坏重装指引 URL）各被不相交断言抓住——第一处被两个台同时抓住（对账台 + 矩阵 6 行）。

## v1.7.1 (2026-11-04)

**这一版改了 `extension/`（新增 `metrics` 命令 + `emulate` 节流参数）——扩展必须重装**；插件也要更新到 1.7.1。两个零新权限的测速基本功（从这一版起版本号在 patch 位递增）。

- **新工具 `browser_metrics`：性能计数器**（`Performance.getMetrics`，只读，进只读白名单）。DOM 节点数、JS 堆（回执换算成 MB）、布局/样式重算次数、脚本/任务耗时——「这页面很重」从此有数字说话，动作前后各读一次就能对比。指标名是 CDP 固定那批，扩展**只透传已知名字**（CDP 将来新增指标不会打穿封闭 schema），回空如实报错，不拿空对象装成功。工具面 24 → **25 条**。
- **`browser_emulate` 新增弱网 / CPU 限速**：`network` 预设 slow3g（400ms RTT，双向 ~50KB/s）/ fast3g（150ms，~200KB/s 下 / ~94KB/s 上）/ offline / reset；`cpuThrottlingRate` 1–20（1 = 不限，4 ≈ 中端手机）。**数值是本工具自己定的**（对齐 DevTools/Lighthouse 数量级，不冒充其同名预设——那两个随 Chrome 版本漂），写进工具描述。`Network.emulateNetworkConditions` + `Emulation.setCPUThrottlingRate`，零新权限。
- **回执与 render 写明生效数值**（latency / 吞吐 / 倍率）——模型只看那句话，看不见 params；节流挂在 debugger 会话上（detach 即失效）也写进了描述。**`device:"reset"` 是「全部还原」**：连网络与 CPU 节流一起清——只清设备形状的话，模型以为回到了真实环境，页面其实还在慢速网上爬。
- 分类：`metrics` 纯读（重试只是再读一遍计数器）⇒ 进只读白名单 + classifiedRead；节流让 emulate 改页面加载行为 ⇒ emulate 维持写命令，只读档照拒。三处登记对账全过。
- 台子 `verify_metrics_throttle.mjs`（26 项）：CDP 参数**逐字对上**（-1 = CDP 的「不节流」）、预设超界报错并列合法值、reset 清节流、只过节流不动设备形状、插件侧字面量分发与 render 数字。render 契约 +2 形状（节流回执 / metrics）。`npm run verify` 707 → **742 项 exit 0**；三处变异（吞指标名过滤 / 改 slow3g 数值 / 漂移 metrics 分发字面量）各被不相交断言抓住。

## v1.7.0 (2026-11-04)

**这一版改了 `extension/`（新增 `tabs.back` / `tabs.forward` 命令）——扩展必须重装**；插件也要更新到 1.7.0。两个零新权限的基本功：历史导航与「看得见的截图」。

- **`browser_tabs` 新增 `back` / `forward`**：目的地从 `Page.getNavigationHistory` **读**出来，不猜——到达判据与 navigate 完全同一套（`frameNavigated` 是提交判据、dcl/load 要在认领之后才算、hash 跳转走 `navigatedWithinDocument`、1.2s 宽限期比落点；bfcache 恢复就算不发事件，宽限期拿落点与读出来的目的地比对也接得住）。回执带 `targetUrl`（这次去的是哪条历史）与 `waitUntil`/`waitedMs`。
- **三种「没动」分得清楚，不装成功**：历史尽头**当场**回 `unchanged:true` + 原因（什么都不发射，不浪费 1.2s）；历史读不到（CDP 被占）退化成「任何提交都算」并如实标 `historyUnknown:true`；预算耗尽报 `loadPending:true`。`waitUntil:"none"` 与 navigate 同义（发起后立即回报）。
- **分类**：back/forward 重试会**多跳一条历史**（第一次其实已经落地）⇒ 写命令（与 nav 同族），超时报 `effectState=unknown`；只读档拒；接管浮层中止态同样拦（进 `HOLD_BLOCKED_COMMANDS`）。
- **截图回执带真实像素尺寸**（v1.7.0 起）：从 PNG 的 IHDR 解出宽高写进回执与模型可见文本——fullPage 一张能有三五个视口高，光看字节数分不出来。`fullPage` 参数其实早就端到端支持，这一版补的是「看得见」。**`selector`（只截一个元素）这版才暴露**：扩展侧一直支持、工具面却从没传过——又一条「实现了但拿不到」的漂移，rect 四舍五入进回执与 render。
- **对账**：`verify_errors` 三处登记（COMMANDS / WRITE_COMMANDS / 分类台）全部就位；`verify_surface` 的字面量分发对账要求 back/forward 各写一个字面量调用点（模板拼名字是防的那类缺陷，差点又写出来）。台子 `verify_history_nav.mjs` 18 项（扩展侧行为 + 插件侧分发 + 截图尺寸 + 分类）；render 契约新增 tabs.back / tabs.forward / selector 截图三个形状。`npm run verify` 670 → **707 项 exit 0**；三处变异（吞历史边界预读 / 吞 PNG 尺寸解析 / 漂移 back 分发字面量）各被不相交断言抓住（第一处一杀三）。
- **顺手修了一个测试台竞态**：`verify_extension_e2e` 的 waitConnected 只等「WS 连上」，协议字段要等 hello 帧解析完——机器一忙就会在两者之间采样出 `extension=0` 的假红（full-chain 实测翻过一次车）。现在连协议一起等。

## v1.6.0 (2026-11-04)

**这一版改了 `extension/`（新增 5 条 `windows.*` 命令）——扩展必须重装**；插件也要更新到 1.6.0。

- **新工具 `browser_windows`：窗口控制**（list / open / update / close / moveTab），零新权限——
  `chrome.windows` 本来就在扩展能力面里。此前 agent 只能被动地问「窗口在哪儿」，现在可以自己
  开窗、摆位置、最小化/最大化/全屏、整窗关掉、把标签挪到另一扇窗。窗口计数：README 工具表
  23 → **24 行**，`npm run verify` 643 → **670 项 exit 0**。
- **窗口的几何与状态只经这一个工具改**；打字/点击那条输入路径只聚焦（focus），永不顺手改窗口。
  最小化的窗口收不到真实键鼠输入（视口 0×0）：输入前会报 `window_minimized` 错误并**指出恢复
  办法**（`browser_windows` action:"update" + `focused:true`——恢复聚焦且**不解除最大化**；用
  `state:"normal"` 会把最大化的窗口拉回普通尺寸，这不是你想要的）。
- **诚实回执**：`update` 的回执报 Chrome **钳制后**的实际几何，不是请求值复读——把窗口放到
  屏幕外的坐标不会骗你成功。`open` 是唯一非幂等动作：超时后先 `action:"list"`，窗口可能已经
  开出来了（工具描述里写明，模型照做）。`close` 关之前问一次在不在（`alreadyGone` 是幂等
  成功，重试安全）、关之后再问一次真的没了——`windows.remove` 假成功也会被抓出来报错。
  `moveTab` 逐个标签报 `moved` / `failed`，一个失败不拖死同批。
- 分类按既定判据：`list` 进只读白名单；`open` 进写命令表（超时后副作用状态未知）；`update` /
  `close` / `moveTab` 幂等（重设同一几何、关已关的窗、挪到同一位置都是空操作）按「重试会不会
  造成额外损害」算读——但它们改浏览器状态，只读档照拒，`readOnly: true` 仍拦得住。`verify_errors`
  的「每条命令都登记过写/读」对账把漏登记的 `windows.list` 当场抓住——这张台又干了一次活。
- 台子 `verify_windows.mjs`（24 项）：扩展侧行为（含 `preMinimized` 恢复语义、`windows.remove`
  假成功、幽灵窗口）、插件侧**五个 action 的字面量分发顺序**、分类对账三面都对上。三处变异
  （吞掉 close 复查 / 吞掉 state 校验 / 漂移 moveTab 分发字面量）各被不相交断言抓住；render
  契约铺到 **24 条工具**（update 回执的实际几何必须进模型可见文本）。

## v1.5.0 (2026-11-04)

**这一版改了 `extension/`（新增 `archive` 命令）——扩展必须重装**；插件也要更新到 1.5.0。

- **新工具 `browser_archive`：整页存成单文件 MHTML**（roadmap 第 1 层「整页存档」，零新权限）。
  `Page.captureSnapshot(MHTML)`，正文/图片/样式全内联——**可当文本 grep 的离线证据**（截图不可
  搜索、PDF 不可还原，MHTML 两个都是），也适合「改动前先把页面状态存下来」。与 pdf/screenshot
  同一家族契约：扩展回原始载荷、插件写 `.mhtml`（`path` 可指定绝对路径，否则落 shotsDir），
  回执带路径与真实字节数。
- **它是快照，不是活页**：内嵌脚本不会运行、存档之后的页面变化不反映——工具描述与 BEHAVIOR.md
  都写明，模型不会把「重新打开的存档」误当线上状态。
- 分类按既定判据：与 screenshot/pdf 同类算读（超时重试最坏多写一份独立新文件，没有东西被破坏）；
  但写本地文件 ⇒ 不进只读白名单，`readOnly: true` 拒。`verify_errors` 的「每条命令都登记过写/读」
  对账在第一跑就抓住了漏登记——这张台存在的意义。
- 台子 `verify_archive.mjs`（14 项：扩展侧按真 CDP 形状逐字透传、回空如实报错、插件侧逐字节落盘、
  bytes 真实、绝对 path 被尊重、只读档拒）；render 契约铺到 **23 条工具**；README/README.en 工具表
  顺手修正了漂移的计数（表 23 行、注册 23，旧文案写 21）。`npm run verify` 624 → **643 项 exit 0**；
  三处变异（吞空数据 / 写坏字节 / 谎报大小）各被不相交断言抓住。

## v1.4.0 (2026-11-03)

**这一版改了 `extension/`（导航等待换成事件驱动，`tabs.open` 改两步创建）——扩展必须重装**；插件也要更新到 1.4.0。

- **`browser_navigate` / `browser_tabs open` 增加四档 `waitUntil`（#19 ②，issue #19 关闭）。**
  `load`（默认，等整页 load，预算 15s）、`domcontentloaded`（DOM 解析完即回，4s——异步组件
  可能还没挂上，缺元素时接 `browser_wait`）、`commit`（新文档地址落地即回，4s）、`none`
  （不等待不判定，立即返回，附 `pendingUrl`）。显式 `timeoutMs` 永远优先（钳制 [100,120000]）。
  默认保持 `load`——现有调用行为不变，要快由调用方换档。
- **「到达」换成事件判定，零新权限**：`Page.frameNavigated`（仅主框架）= 提交，
  `Page.domContentEventFired` / `Page.loadEventFired` = 后续时点。**「地址变了」不能当判据**——
  同站往返（www.bing.com → cn.bing.com → 回原地址）会让它永远为假；事件没有这个盲区
  （台内对照：事件桩 93ms 通过 vs 判「变了」干等满预算）。
- **nav 与 tabs.open 共用同一份到达等待器**：dcl/load 事件必须发生在已认领的 commit 之后
  （旧文档迟到的 load 不是新文档完成——PR #12 竞态在 CDP 层的样子，变异可抓）；tabs.open
  两步创建（about:blank 落位 → attach → 发真导航），快页的 commit 事件不再在 attach 前
  丢失；about:blank 迟到的出生提交同样冒领不了。等待期 debugger 附着（「正受控制」横幅），
  `none` 档不附着。
- 轮询兜底保留给事件看不见的两件事：压根不会提交的导航（1.2s 宽限 + landsAt，不许 0ms
  伪装成功）、已停在目的地的同文档跳转；**导航到已开着的地址仍算成功**（nav_landing 台
  五案原样全过）。旧开关 `wait:false` 并进 `none`。
- 回执 `waitUntil` / `waitedMs` / `readyState` 进 output schema 并如实透传（readyState
  探测失败就不带，不猜）。
- 新台 `verify_nav_waituntil.mjs`（33 项：同站重定向事件桩、预算分档、显式优先、none 零附着、
  dcl 不等 load、两个「冒领」守卫、轮询兜底回归、两步创建、桥余量 6s、两侧 NAV_TIERS 字面量
  对账）。`npm run verify` 591 → **624 项 exit 0**；四组变异（committed 闸 / about:blank
  守卫 / 档位表 / 桥余量）各被不相交断言抓住。扩展台 ext_harness 升级：CDP 事件按 attach
  门控分发、新导航顶替在飞剧本、about:blank 安静出生、hang 剧本、readyState 探针。

## v1.3.0 (2026-11-03)

**这一版只改 `src/`＋`lib/` 与文档，`extension/` 代码无改动——已装 1.2.0 扩展的用户不必重装，插件更新即可。**

- **`browser_navigate` 暴露 `timeoutMs`（#19 第 ① 条，PR #20）。** 超时文案里的「raise timeoutMs」
  过去是空头承诺：参数表里没有这个键。现在默认 15000、下限 100、上限 120000，显式值下传扩展的
  导航等待；桥的命令超时 = 预算 + 2s，保证「导航超时（没动过页面，`effectState=not_started`）」
  先于「桥超时（结果未知）」发生。`tabs.open` 的等待预算仍在扩展侧固定 15000。感谢 @long-arm-ape。
- **`browser_evaluate` 同款暴露 `timeoutMs`（复审 PR #20 时的发现）。** 扩展侧 eval 竞速早已存在
  （挂在 `params.timeoutMs` 上），但工具参数表从来没有这个键——HTTP 面能传、模型面传不了，等于
  死代码，BEHAVIOR.md「evaluate 默认 60000」对工具面同样是空头承诺。现在默认不传（桥 60s 兜底，
  行为不变），显式值钳到 [100, 120000] 下传，桥侧余量 +2s。
- 新台 `verify_nav_timeout.mjs`（16 项）：参数表、下传、钳制、桥余量两面对账；变异测试
  （删桥余量第 4 参 / 删 `params.timeoutMs`）都被各自的断言抓住。`npm run verify` 575 → **591 项 exit 0**。

## v1.2.0 (2026-10-30)

**这一版改了 `extension/`（新增 cookie 三条命令），扩展必须重装**；插件也要更新到 1.2.0。

- **新增 `browser_cookies`（roadmap 1.1.0 第 3 条：读/设/删 cookie，零新权限）。** 扩展侧三条命令
  `cookies.get` / `cookies.set` / `cookies.remove`（拆三条而不是一条带 `action`，因为写/读分类与只读闸门
  都按命令名判，对账台才盯得住），走 CDP `Network.*`。`get` 只回这一页可见域的 cookie、值**原样**进
  模型可见文本（cookie 值 = 凭据，这条工具的定义就是「把凭据交给调用方」，SECURITY.md 已写明）；
  `set` 需要 `url` 或 `domain` 锚点、`sameSite` 只收 Strict/Lax/None、浏览器拒绝（`success:false`）时
  如实报错并给常见原因；`remove` 之后按同一片可见范围**复查**，`remaining` 如实报（CDP 的
  deleteCookies 不回执删没删到，不复查就是装），复查失败报 `remainingChecked:false`。
  - 分类按既定判据：`cookies.set` / `cookies.remove` 幂等（重设同一颗、重复删同一颗，结果不变）⇒
    effectState 算只读；但它们**改浏览器状态** ⇒ 只读档拒。`cookies.get` 进只读白名单。
  - 新台 `verify_cookies.mjs`（20 项）：假件按**真 CDP 响应形状**回（`Network.getCookies` 的 cookies
    在顶层，不是 Runtime.evaluate 那种 `{result:{value}}` 信封），断言 CDP 参数逐字段透传、锚点缺失
    零 CDP 派发、浏览器拒绝不假成功、同名多颗只删锚点匹配的那颗、复查失败不假报删干净。
    `verify_render_contract` 铺到 22 条工具（cookie 的名字与值都必须出现在模型可见文本里），
    `verify_policy` 补「get 放行 / set、remove 拒」的成对断言。`npm run verify` 548 → **575 项 exit 0**。
  - 文档：README/README.en 工具表、llms.txt（信任边界加「cookie 值是凭据」）、BEHAVIOR.md 契约表、
    SECURITY.md 中英各一条。
## v1.1.0 (2026-10-24) — npm 包名改用新账号 scope

**破坏性变更：包名 `@caob23/dsh-browser-control` → `@angelky7/dsh-browser-control`。** GitHub 账号已由 `caob23` 改名为 `angelky7`，npm 上的用户名无法修改，因此新建同名组织 `angelky7` 承接 scope。

- 安装命令：`dsh plugin --profile web add @angelky7/dsh-browser-control`
- 中间试过去掉 scope 的 `dsh-browser-control`、`dsh-browser-bridge` 等名字，均已被他人占用，最终回到带 scope 的方案
- 旧包 `@caob23/dsh-browser-control` 在 npm 上保留但已 deprecate，安装时会给出去向提示
- 老用户升级：`dsh plugin --profile web remove @caob23/dsh-browser-control`，再装新包
- `cordis.patch.yml` 的 `name` 同步改为 `@angelky7/dsh-browser-control`；profile 覆盖层里手写过 `name: '@caob23/dsh-browser-control'` 的配置需一并更新（宿主合并按 `id` 认，只写 `id` 的不受影响）
- 仓库、徽章、Release 链接与文档里的 GitHub 地址同步改为 `github.com/angelky7/...`

## v1.0.19 (2026-10-20)

**这一版改了 `extension/`（新增接管浮层 `hold`）与 `src/`（`browser_hold`），扩展必须重装**；插件也要更新到 1.0.19。

**这一版改了 `extension/`（新增接管浮层 `hold`）与 `src/`＋`lib/`（新工具、写操作分类、只读档登记），扩展与插件都要更新。**

- **新增接管浮层（`browser_hold` / 扩展命令 `hold`）。** 给某个标签页加一层可撤销的提示层：页面变暗、
  中间一张卡片写明模型在做什么，用户双击任意处（或连按两下 Esc、按住 Esc ≈0.6 秒）就能关掉。
  定位是**告知 + 防误触的软层**，不是安全边界 —— 桥的 token 模型读得到也改得动，真正能冻住浏览器的
  是 v1.0.18 的弹窗硬锁。
  - 卡片标题由扩展写死，调用方只能提供正文（`note`，压平换行、截到 400 字符），模型伪造不了系统口吻的提示。
  - 状态放 `chrome.storage.session`、按 `tabId` 记：活过 service worker 回收，不落盘，浏览器关掉即清。
    页面里另留一份只读的 `__dshHold` 供状态查询，不参与决策。
  - 卡片上的「中止模型操作」两段确认；中止后 `click` / `input` / `press` / `nav` 在 `runCommand` 入口
    被拒（零 CDP 派发），模型要恢复得先与用户确认再调 `browser_hold action=off`。
  - 页面导航会把浮层带走：此时命令放行、存储里那条顺手清掉、`status` 如实报 `active:false`。
  - 盖不住时**如实回报**：`covered:false` + `reason`（错误页 / 浏览器内部页 / 注入失败），不再只在文档里
    认怂。已知盖不住：严格 CSP、全屏、跨源 iframe、PDF 阅读器、原生弹窗。
  - 观察面不被污染：`content`（含 html 模式）/ `find` / `snapshot` 三条读取路径都排除带 `data-dsh-hold`
    的子树，防止模型把自己那句提示当成页面内容。
- **`hold` 进写操作分类表**（`src/errors.ts` 的 `WRITE_COMMANDS`）：超时/在途掉线报 `unknown`，
  不许说「没动到页面，重试安全」；中止态的前缀 `browser-hold-aborted:` 由 `classify()` 认成
  `held_by_user` / `not_started`，与硬锁同一套线协议，`verify_errors` 对账两侧字面量。
- **只读档显式登记 `hold`**（`src/policy.ts` 的 `PAGE_MUTATING_COMMANDS`）：它往页面里插宿主元素 =
  改页面 DOM，拒因专门写清这一点，并说明浮层不是安全边界。闸门只看命令名，所以 `action=status` 同样被拒
  （`docs/BEHAVIOR.md` 写明）。
- **新增 `verify/verify_hold.mjs`（44 项）**：真 `background.js` + 假 `chrome.tabs/debugger/storage`，
  断言标题不可伪造、正文压平限长、状态落 session 不落 local、**真·service worker 重启后仍记得「中止着」**、
  四条写命令零动作派发、导航后自动解除、`hold off` 恢复、错误页 `covered:false`、观察面两向排除。
  为此给 `verify/ext_harness.mjs` 加了独立的 `chrome.storage.session` 落点（`sessionStorage` 选项）。
- **其余三张对账台各补一条**：`verify_surface`（README/README.en 工具表 + llms.txt 工具数 20→21）、
  `verify_policy`（`hold` 的只读拒因；`on`/`off` 被拒、`status` 放行）、`verify_errors`（浮层中止前缀对账）、
  `verify_render_contract`（`covered:false` 那条载荷必须进模型可见文本）。
- **合并后复审抓到的四处：**
  ① **模型自己的点击被自己的浮层吃掉**：浮层是全屏、z-index 最大的，`click` 按坐标派发会先命中它，
  页面什么都没发生，结果只说 `hitVerified:false`，而且同一坐标连点两下会被浮层当成「双击」、以用户
  的名义关掉。现在命中到自己那层时临时 `pointer-events:none`、重测、派发完恢复，结果带
  `bypassedOwnOverlay:true`。台子用一台真跑定位表达式的假 DOM 测，不是断言假件返回值。
  ② **AX 快照把浮层自己也编进去了**：卡片上的「中止模型操作」是标准 button，会进 AX 树、占一个 ref，
  模型读到的快照里就有自己挂的提示语。现在 stamping 函数遇到 `[data-dsh-hold]` 子树直接跳过：不占 ref、
  不计入 `total`（`ax.ownOverlay` 单独计数），`verify_snapshot_ax` 两向断言。
  ③ **`hold on` 会把「中止」静默清掉**：模型被拦一次之后只要再 `on` 一次就绕过去了，不用问用户。
  现在中止期间 `hold on` 被拒（带同一个 `browser-hold-aborted:` 前缀），只有 `off`（= 确认继续）能解。
  ④ **只读档把 `hold status` 也拒了**：status 只读（session 条目 + 探页面那层还在不在），不是写操作。
  闸门改为按**动作**判（`policyRefusal(command, flags, params)`），`on`/`off` 仍拒、`status` 放行。

## v1.0.18 (2026-10-20)

**这一版改了 `extension/`（弹窗「锁定」+ 锁的拒绝形状），扩展必须重装**；插件侧 `lib/` 也重新构建过，两边都要更新。

**这一版同时改了 `extension/`（要重装扩展）与 `src/`＋`lib/`（已重新构建并一起提交）。**

- **新增本地硬锁（panic switch）：扩展弹窗里一个「锁定」按钮，单击即冻结模型的全部浏览器操作。**
  动机是个结构性缺口，不是新功能：桥的唯一实际边界是回环 + token，而 token 明写在 profile 的
  `cordis.patch.yml` 里——模型读得到、改得动，也能重启桥。也就是说「模型自己把浏览器控制关掉」在当前
  架构里是可行的。把冻结放进浏览器扩展、并且只留人工通道（弹窗里的 `chrome.runtime` 消息），才是模型
  够不到的那一层。
  - 冻结期间**连接保持**（心跳照发），命令在 `runCommand` 入口被拦下，任何 handler 都不执行 ⇒ 零 CDP
    派发、零标签页改动；徽标从绿色 `ON` 换成红色 `LOCK`，不会继续假装健康。
  - 拒绝文案点名被拦的命令，并写明解锁只能由用户在工具栏弹窗里点「已锁定」完成、不要重试。
  - 锁只能从弹窗解：`lockSet` 不在 `COMMANDS` 表里，桥侧塞同名命令帧只会被当普通命令拦下；
    畸形消息 fail-closed（只有显式 `locked: false` 才解锁）。
  - 状态落 `chrome.storage.local.hardLock`：MV3 会回收 service worker，内存标志丢了就等于没上锁，
    所以这里用落盘 + 每次唤醒重读。
  - 协议不动：`PROTOCOL_VERSION` 仍是 1。
- **新增 `verify/verify_hard_lock.mjs`（26 项）与假 Chrome 台子的两处补强。** 断言：默认不锁、
  `COMMANDS` 全部 26 条逐条被拦且零 CDP 派发、拒绝文案三要素、桥侧塞 `lockSet` 命令帧解不开、
  **真·service worker 重启后仍锁着**、畸形消息不解锁、解锁后恢复执行，另核弹窗结构（按钮在
  「断开连接」与「状态页」之间、单击切换）。台子能对未修版本判红（同一批断言红 **16** 项）。
  为此把 `verify/ext_harness.mjs` 的假 `chrome.storage.local` 改成**真落盘并广播 `onChanged`**
  （以前 `set` 是空实现，"活过重启"根本无法测），并把 `chrome.action` 的徽标调用记录下来、
  加了 `chrome.runtime.onMessage` 的派发器（`model.sendRuntimeMessage`）。
- **新增两个本机策略闸门：`readOnly`（只读档）与 `allowScript`（是否允许执行任意页面脚本）。**
  动机：默认配置对模型是「什么都能做」，而用户想要「只能看、不能点」时没有开关；更麻烦的是，
  单靠「只让读工具可用」并不够——`browser_evaluate` 能在页面里跑任意 JS，等于把点击、输入、
  改页面全都绕过去，所以它必须是独立的一项。
  - 闸门只有一个位置：`BridgeController.execute()`，在命令**发给扩展之前**。被拒的命令零副作用，
    错误码新增 `blocked_by_policy`（`effectState=not_started`），文案写明改哪个字段、并劝退原地重试。
  - 只读白名单是「读页面 + 读扩展缓冲」的 11 条，其余**默认拒绝**：扩展以后新增命令不会自动放行。
  - 默认值保持老行为（`readOnly: false`、`allowScript: true`）；两项都进 `Config` schema，宿主 0.1.7+
    的设置页会自动列出。
  - 与 `WRITE_COMMANDS`（`effectState` 用的写/读分类）**是两张故意不同的表**：那张判「重试会不会多造成
    一次副作用」，所以 `tabs.group` / `tabs.ungroup` 算只读；这张判「会不会改变页面或浏览器状态」，
    所以它们不算只读。理由写在 `src/policy.ts` 顶部，避免以后被「顺手合并」。
- **新增 `verify/verify_policy.mjs`（29 项）**：用假 cordis 上下文跑真 `apply()`，7 个写工具在只读档下
  全部 `blocked_by_policy`、4 个读工具照常走到链路（报 `extension_offline`，正是「闸门放行」的证据），
  单独关脚本只拦 `browser_evaluate`、两个都限制时拒因取更具体的那个，另有扩展 `COMMANDS` **26 条逐条对账**
  （每条要么在白名单、要么被拒；白名单不许留下改名后的幽灵条目）。
- `lib/` 由本版重新构建，与 `src/` 一致（重新构建后 `git diff` 为空）。
- **合并后我自己复审抓到四处，两条 fix 提交补上：**
  ① `browser_cleanup` **完全绕过了只读档**——它走 `controller.cleanup()`、不经过 `execute()`，
  开了 `readOnly: true` 之后模型仍能一条命令删掉整个截图目录；② `cleanup` 从没进过写/读分类表，
  而它是逐条 `rm` 的，半路失败（Windows 上被占用的截图 EPERM）时前面已经删掉了，模型拿到的却是
  没有 code 的裸错误 + 默认含义「没动过，重试安全」；③ 硬锁**读不出 storage 时按「没锁」继续**，
  而且一次瞬时失败后不再重试——panic switch 唯一不能有的失败方式；④ 只有 `runCommand` 会触发重读，
  所以 service worker 刚唤醒到第一条命令之间图标显示的是绿色 `ON`。
- **锁的拒绝进了错误契约**（第 ③/④ 条同批）：结果帧只有一个 `error` 字符串，所以扩展在文本最前面写
  `browser-locked-by-user:` / `browser-lock-unreadable:` 前缀，`classify()` 认它 ⇒
  `code=locked_by_user` / `lock_unreadable`、`effectState=not_started`（写操作也是，因为拦在 handler
  之前），标记本身从给模型的那句话里剥掉。以前它被报成 `command_failed` + 写操作 `unknown` +
  hint「通常是选择器没命中」，那两句都指向错误的下一步。两种来源的文案分开：读不出锁状态时不说
  「已被用户锁定」，`bridgeStatus` 多带 `lockReason`，弹窗按它显示。
- 台子数：385 → 411（硬锁 26）→ 440（策略 29）→ 451（cleanup 过闸门 + classify 对账 11 项）→
  **478 项 exit 0**（锁的 fail-closed / 开机即 LOCK / 端到端错误形状 13 + 7 项）。四条 fix 逐条做过
  变异测试：改回 fail-open → 4 项红（其中一条报 `no tab available`，证明命令真的执行了）；去掉
  `init()` 里的预读 → 3 项红（徽标变 OFF）；扩展侧前缀改名 → 对账红；`classify` 去掉锁分支 → 5 项红。

## v1.0.17 (2026-10-12)

- **`tabs.closeMany` 登记为写操作，并给写/读分类表加一条与扩展 `COMMANDS` 表的对账。** 合并 PR #11 后扩展多了这条批量关闭命令，而 `effectState` 是按命令名判写/读的：漏登记会让批量关闭超时时报「`not_started`：这次调用没有动到页面，重试安全」，实际可能已经关掉了一半标签——同一类不诚实，这次出现在我刚合并进来的代码上。护栏要求 26 条命令每条要么在写清单里、要么显式登记为读/幂等并写理由；对护栏本身做过变异测试（临时摘掉登记 → 两条断言点名该命令变红）。`npm run verify` 381 → **385 项 exit 0**。
- **关于 1.0.16：它只在 npm 上存在，没打 tag、没建 Release、没被任何地方推荐安装。** 原因是发布过程中（npm publish 之后、建 Release 之前）合并 PR #11 的分类缺口被发现，而 npm 的版本不可改写。做法是把 1.0.16 与本次修正合并成**一次公告**（本版），并对 `1.0.16` 下 npm 弃用提示指向本版，避免有人按确切版本号装到那个半修好的版本。

## v1.0.16 (2026-10-12)

**这一版改了 `extension/`，扩展必须重装**（插件侧也要更新到新版本号）。

- **修掉 issue #14（wangyuncai2024 报）：`browser_press` 每按一个字符插入两次，`Enter` 把表单提交两次。** `cmdPress` 在 `keyDown` 已经带 `text`（Chrome 据此就已插字符）的情况下，**又补发了一个独立的 `char` 事件**。同一个仓库里这个坑早在 `cmdInput` 的 `type` 模式修过，注释就写着「an explicit char event duplicates the input」，CHANGELOG v1.0.2 也记了一笔——只有 `cmdPress` 没跟上，从 v0.2.0（`be6c302`）留到 v1.0.15。`browser_type` 的 `submit:true` 走同一条通道，所以提交类操作会做两遍。修法取报告方的方案 B（删掉 `char` 分支，与 `cmdInput` 一致）；他给的方案 A（`keyDown`→`rawKeyDown` 保留 `char`）实测等价，但会让仓库里存在两种写法。
- **顺带修掉报告方在同一函数里指出的两件事**：① 组合键现在真能用——`browser_press` 接受 `"Ctrl+A"` / `"Shift+ArrowRight"` 这种写法，也接受 `modifiers:["ctrl"]`（以前扩展层支持 `modifiers` 但工具层没暴露，`"Shift+ArrowRight"` 只会静默无效）；② **认不出的键名改成抛错**，不再带着 `undefined` 的 keyCode/code 照样派发、然后回一句 `pressed:true` 让调用方以为成功了。
- **新增 `verify/verify_press_events.mjs`（19 项）：第一次按「派发次数」测键盘。** 单字符 / `Enter` / 数字键 / `type` 模式逐字符各断言「插入型事件恰好一个、不得有 `char` 事件」，外加组合键解析、未知键名零派发、`shift` 与 `ctrl` 的插入语义。台子支持传入另一份 `background.js` 来跑：对**修复前**的版本，同一批断言红 12 项（报出 `keyDown,char,keyUp`），所以它不是跟着新代码写的空断言。
- 报告方关于「为什么测试没拦住」的判断是对的：`verify/` 以前对 `browser_press` 只断言模型可见文本（`verify_render_contract.mjs` 里那一条），**整个仓库没有任何一条真实按键事件计数**。这条缺口现在补上了。
- **合并 PR #11（long-arm-ape）：`browser_tabs close` 支持一次关一批，且每个 id 都有交代。** 第二版按评审要求改到位了：一批只发**一条命令**（扩展侧新增 `tabs.closeMany` → 一次 `chrome.tabs.remove([ids])`），不再 N 次往返中间掉线；结果统一成 `{requested, closed, alreadyGone, failed:[{tabId,error}]}`，**单数与批量同一个形状**。以前 `for (id of ids) await tabs.close(id)` 第一个失败就抛出，会把已经真的关掉的标签藏起来，模型于是以为什么都没发生、重放整批——这跟 `effectState` 契约直接冲突，也是当时没合的原因。`alreadyGone`（早就没了）算幂等成功、重试安全；并且**不猜**：`remove` 之后逐个复查，「还在」的才进 `failed`，被拒但其实已关掉的会如实进 `closed`。
- 附带一个他们顺手挖出来的**我自己的**对账缺陷：`verify_surface.mjs` 里那条命令名正则 `[a-z_.]+` 会把 `tabs.closeMany` 截成 `tabs.close`（大小写敏感 → 新命令名进不了对账），已放宽。
- `npm run verify` 从 331 项 → 350 项（键盘台）→ **381 项，exit 0**（PR #11 自带 31 项：扩展侧 7 组场景 + 宿主侧 5 条）。合并后 ubuntu 与 windows-latest 两个 job 在 `54d6aee` 上都 success。

## v1.0.15 (2026-10-12)

**第一次把真实宿主和真实浏览器接进验证链。** 用本机已安装的 dsh（`@deepseek-ai/dsh` 全家 `0.2.0-rc.2`，从 `app.asar` 里读出来的）在**隔离 `DSH_HOME`** 里创建 profile、装上 1.0.14、让 `--dump-config` 组装，再让真实 Chrome 扩展连上桥，把只读工具跑在真实代码路径上：

- 组装结果：`- id: browser-bridge / name: '@caob23/dsh-browser-control' / config: {enabled: true, port: 9777, token: dsh-local}` —— issue #4 那条「装上即监听」第一次在真宿主里被证实，而不是靠假上下文推断。
- 顺手回答了一条含糊的 profile 配置：只写 `- id: browser-bridge` + `disabled: true`（不带 `name`）**就足以关掉本插件**，宿主的合并是按 `id` 认的。这一点以前只能猜，现在用 `--patch` 在隔离 profile 里实测过。
- 真实 Chrome 153 + 扩展 1.0.10 下 9 条只读工具全过（`browser_read` 交出 1341 字符真实正文、`browser_snapshot` 交出 14 条带 ref 的清单、输出 schema 零违规）。**这也证明 1.0.12 那两个修复在真实链路上确实生效**——以前只有假扩展的证据。

**真实链路立刻挖出一个假台子永远发现不了的缺陷：旧扩展静默忽略 `mode:"ax"`。** 扩展 1.0.10（早于 1.0.11 的 AX 快照）收到 `mode:"ax"` 时不报错、回一份 DOM 结果，且**既不带 `mode` 也不带 `axFallback`**，模型于是以为拿到的是可访问名，其实那是标签名。修法是插件侧比对「请求的模式 vs 回报的模式」，不一致就自己写 `axFallback`（写明「以下是标签名，AX 需要扩展 v1.0.11+」）——**扩展不用升级也立刻受益**。同时补了三种形状的断言：静默降级 / 真走了 AX 不许凭空报降级 / 扩展自带降级原因时以它为准。

`npm run verify` 327 → **331 项断言，exit 0**。

## v1.0.14 (2026-10-12)

- **`browser_emulate` 只要不覆盖 UA 就必然失败（v1.0.7 起）。** 扩展在无覆盖时回的是**显式** `userAgent: null`（`extension/background.js:719` `userAgent: userAgent || null`，而 `desktop` 预设的 UA 就是空串），我们这边 `output.schema` 声明的是 `userAgent: {type:'string'}`。宿主 `checkValue` 只对 `undefined` 放行、**对 null 下钻判类型**，于是 `device:"desktop"` 与任何「只给宽高、不给 UA」的调用都抛 `ToolOutputError`。用宿主校验器直接实测：旧行为 `["\"value.userAgent\" must be a string"]`，归一化后 `[]`。改法是插件侧把 null 与空串一并剥掉（**扩展不用改**），UA 真的被覆盖时则把 `UA="…"` 写进给模型的那句话（以前 UA 只待在进不了模型的 `value` 里）。
- 审计台补了这类缺陷的**通用护栏**：封闭 schema 的 11 条工具，其 `value` 里出现任何 null 直接判失败（`hasNull` 递归检查），另加 `desktop` 预设 / 自定义宽高 / 带 UA / `reset` 四种形状各一条。`verify_render_contract.mjs` 110 → 126 项，`npm run verify` 311 → **327 项，exit 0**。
- **CI 加了 `windows-latest` 一道门**（这个插件的实际宿主平台是 Windows，以前 CI 只有 ubuntu）：安装 → 类型检查 → 重新构建 → 「产物必须与源码同步」→ publint → 327 项实测台，首跑十步全 success。配套补了 `.gitattributes` 把仓库锁成 LF——不换行的话那道同步门在 Windows runner 上必然假红（本机 `core.autocrlf=true` 长期刷的「LF will be replaced by CRLF」是同一个根因；加完 `git status` 只有一个新文件，说明索引里本来就是 LF）。

## v1.0.13 (2026-10-12)

- **错误契约补上最后一环：`effectState` 与 `hint` 现在写进 `message` 本身。** 宿主把异常渲染成模型可见内容时只取一句 `Error: ${message}`（`@deepseek-ai/dsh-tools` `lib/index.js:3616-3623`），`code` / `effectState` / `hint` 只进 `error.info` 与 HTTP 面——也就是说 v1.0.9 设计「不许盲目重试」这个信号时，接收方（模型）其实一个字都没收到，只能凭 `Error: browser command timed out after 800ms: click` 猜该不该重试。现在失败文案长这样：
  `[command_timeout] browser command timed out after 800ms: click — effectState=unknown：动作可能已经落到页面上，先用只读工具看当前状态，再决定要不要重做，不要直接重试。下一步：扩展超时未回应：先别重试…`
  HTTP 面不受影响：新增 `detail` 字段承载原始描述，`toJSON().error` 仍是它，`hint` 不会重复出现。
- `verify/verify_render_contract.mjs` 从 9 条工具扩到**全部 20 条**：新增一张「扩展真实载荷 → 宿主 `validateJsonSchemaValue` → 模型可见文本必须含指定片段」的地面真相表（截图 / PDF / `browser_cleanup` 走临时 `shotsDir`，不污染仓库）。**这一轮没有再挖出新缺陷**——剩下 11 条本来就合格；价值在于这条线从「抽查 9 条」变成「一条都漏不掉」：以后谁再写一句摘要式 render、或封闭 schema 少声明一个字段，CI 当场红，而不是等 12 个版本。
- `npm run verify` 从 242 项涨到 **311 项断言，exit 0**。本节改了 `src/`（失败文案），所以要装到 1.0.13 才生效；**`extension/` 仍无改动**（manifest 只是版本戳），已经在 1.0.12 扩展上的人不用重装。

## v1.0.12 (2026-10-12)

这一批只动 `src/`+`lib/`（插件侧），**`extension/` 的代码一个字没改**（`manifest.json` 只有版本戳跟着走）—— 已经装好的扩展不用重装也能配合新插件，协议仍是 `protocol: 1`。

- **修掉一个自 v1.0.0 就存在的功能缺陷：数据型工具的 render 把数据本身丢掉了。** 宿主的规则是「模型可见内容 = `output.render(args, value)` 的返回值」（`@deepseek-ai/dsh-tools` `lib/index.js:3548-3551`），`value` 是 execution-local、"deliberately omitted from durable events"（`lib/types/index.d.ts:415`），`presentationMeta` 只喂 UI。而这几条工具的 render 一直只交出一句统计：
  - `browser_read` → `Title (url) — 4321 chars`：页面正文一个字符都没给过模型；
  - `browser_snapshot` → `12 interactive elements …; click or fill them by ref.`：**一个 ref 都没给**，而系统提示词写的正是「先快照、再按 ref 点击」；
  - `browser_console_log` / `browser_network_log` → 只有 `20 of 140 entries` 这样的计数。
  现在正文/条目/ref 全在模型可见文本里。`browser_read` 改成窗口读取（`offset`/`limit`，默认与上限 20 000 字符，`value` 加 `offset`/`totalChars`，头部直接写「call again with offset=N」）；顺带把我评审 PR #9 时担心的「一次灌 120 000 字符」消掉——旧上限只作用在模型看不见的 `value` 上。快照按 `[e13] button "Save" -> /path` 逐条列，8 000 字符预算，AX 回退原因也一并写出来。
- **修掉一个必然失败：两条日志工具只要有条目就抛 `ToolOutputError`。** 它们的 `items` 声明是 `{type:'object', additionalProperties:false, properties:{}}`，而宿主 `checkValue`（`lib/index.js:468-470`）对 `additionalProperties:false` 是**逐键判违规**——`properties` 为空就是任何键都违规。用宿主自己的 `valueSchemaSpecToJsonSchema` 实测编译后该 items 原样保留，所以 `count>=1` 的每一次调用都会失败；没被发现是因为空日志恰好是常测到的那条路径，它反而是合法的。改法：按扩展真实回传的字段声明行形状，`execute` 归一化（时间统一 UTC 秒、长文本压一行），`headers`/`responseHeaders`/`postData` 不再进结果（它们到不了模型，只会放大载荷）。与 PR #12 修的 `siteUnreachable` 是同一类缺陷，只是藏在数组项里。
- **补掉 PR #10 漏掉的三处定长硬切片**：`browser_wait` / `browser_find` / `browser_dialog` 还在 `JSON.stringify(value).slice(0, 200|600|1200)`，也就是仍会把 JSON 从 token 中间切断。现在与其余工具同走 `clampRendered`。
- **截断信号改成机器可读**（我在 PR #10 评审里答应自己补的那步）：超预算时在切片**之后**追加 `… [renderedTruncated omittedChars=N limitChars=L] narrow the query and call again to see the rest`，数字实测对齐（12 000 字符载荷 → `omittedChars=8036`）。标记一定活着，因为它在切片之后拼上。
- 新增 `verify/verify_render_contract.mjs`（51 项）：真实 `BridgeServer` + 假扩展 + **宿主自己的** `validateJsonSchemaValue`，把每条工具的真实返回值同时喂给它的 schema 和它的 render，逐条问「过不过」与「模型看到的文本里有没有这次调用真正要的数据」。这一层以前**没有任何测试覆盖**，所以两类缺陷分别活了 **12 个**（v1.0.0–v1.0.11，`browser_read` / `browser_snapshot`）与 **5 个**（v1.0.7–v1.0.11，两条日志）已发布版本。`npm run verify` 从 191 项涨到 **242 项，exit 0**。
- CI：`文档里的 release 下载链接不得为死链` 改为带 `secrets.GITHUB_TOKEN` 并重试三次（run#15 那次红是匿名配额 60 次/小时被 runner 共用出口 IP 限到 403、`curl -f` exit 22，不是死链）；三次都拉不到时明确报「审计没有执行」而不是放绿。run#16（`bedf15e`）10 步全 success。

## v1.0.11 (2026-10-12)

- **合并 PR #10（long-arm-ape）：模型可见内容不再被定长切片砍掉。** `render()` 的返回值就是模型看到的全部内容（宿主注释：`ToolResult.content` = “final model-facing content”，而完整 `value` “deliberately omitted from durable events”），此前 `JSON.stringify(value).slice(0, 300/400)` 交给模型的是一段**在 token 中间断掉、语法都不完整的 JSON**，而且没有任何提示。现在统一走 `clampRendered`（上限 4000，超了明确说「还剩 N 字符被截，缩小查询再看」）。
  还欠一步（我在评审里提了，不阻塞合并）：截断信号目前只在文案里，应该再给一个机器可读字段（如 `renderedTruncated` / `renderedOmittedChars`），让 agent 能程序化决定要不要换个更窄的查询 —— 这本来就是我们待办清单里「结果截断要显式回报」那条。
- **合并 PR #12（long-arm-ape）：导航没到位不再报成功。** 三个实测确认的缺陷一起修掉：① waiter 挂在 `tabs.update` 之后 → 旧文档还停在 `status:'complete'` 就被当成新文档完成（本机复现：0ms 返回、`url` 是旧页面）；② `location.href` 探针无界等待（导航未 commit 时 CDP 不答话）→ 实测挂死 >8s，而命令自己的预算只有 15s，现在两个探针都有预算；③ `browser_navigate` 的 `output.schema` 是封闭的却没声明 `siteUnreachable`，而扩展发的是对象 `{reason}` —— 拿宿主自己的 `validateJsonSchemaValue` 实测得到 `"value.siteUnreachable" is not a declared property (additionalProperties: false)`，也就是**已发布的 1.0.10 里，导航到不可达站点时模型收到的是一条输出校验错误，而不是「站点不可达」**。
- 补掉 #12 留的最后一个口子：它「1.2 秒内没看到 `loading` 就认 `complete`」，而「导航压根没发生」（链接变成下载、目标被 Chrome 拒载）也长这样——实测合并前那版等满 1243ms 仍把旧文档 URL 当成功返回。现在宽限期后比对**落到的 URL vs 要去的那个**（忽略 hash 片段与末尾斜杠），不等就报 `loadPending`；同时两个不误报的方向都保住了：导航到已经开着的同一个地址仍算成功，真重定向因能看到 `loading` 走不到这个分支。新增 `verify/verify_nav_landing.mjs`（10 项）钉住这四条。
- **合并 PR #7（BeiWay1145）：DevTools 抢走 CDP 会话后能重连了。** `onDetach` 无条件失效缓存 + `clearAttachment`，重放限定「闭包第一次 send 就失败」。合并前对当前 main 复测：会话被抢走后 attach `1 → 2` 并成功（我们这版此后每条命令都失败）、一次 click 仍然只派发 2 个 `Input.dispatchMouseEvent`（不重复点击）、永久失败 2 次封顶。合并时把 `verify_cdp_retry.mjs` 的 `FIXED_ON_MAIN` 翻成 `true`，S1 从此要求「必须重连」。
- 合并流程记录：他们的分支带着旧 `lib/` 和我们已删的 `engines`，冲突按「保留我们的 + 追加他们的」解决，`lib/` 一律 `npm run build` 重新生成；`verify_nav_report.mjs` 从 9779 挪到 9781（9779 已被扩展端到端台占用）。

- 新增 `browser_snapshot` 的 **AX 语义模式**（`docs/CAPABILITIES.md` 排第一的那项，零新增权限）：`mode:"ax"` 走 Chrome 的 `Accessibility.getFullAXTree`，元素的名字与角色由浏览器算（aria-label / `<label>` / `alt` / 可见文本的合成结果），比让 agent 猜 CSS 选择器抗改版。**ref 契约一点没变**：AX 节点经 `DOM.resolveNode` + `Runtime.callFunctionOn` 找到真实元素后，写的还是同一个 `data-dsh-ref`，所以 `browser_click` / `browser_type` 的 `ref` 用法完全照旧，DOM 模式也仍是默认。
- AX 模式的四条硬规则（都有实测台兜着）：只收「可操作角色」白名单，`GenericContainer`/`StaticText`/`InlineTextBox` 这些噪音角色一律滤掉（否则文字多的页面会把 `limit` 吃在文本节点上）；隐形元素不占 ref 号也不写属性；AX 报了 `backendDOMNodeId` 而 DOM 里已无该节点时计入 `ax.unresolved` 并跳过；取树**之前**先清掉上一轮的 `data-dsh-ref`，旧 ref 不会指向现在屏幕上的另一个元素。
- 降级不硬撑：AX 域拿不到（老 Chrome / 无障碍未就绪 / 页面拒绝）时自动回落 DOM 模式，结果里带 `mode:"dom"` 与 `axFallback:"<原因>"`，整条命令不失败，agent 也知道这次的名字不是来自 AX。
- 输出面：`browser_snapshot` 的结果项新增 `role`，顶层新增 `mode` / `axFallback`（都是可选字段，老调用方不受影响）。
- 新增 `verify/verify_snapshot_ax.mjs`（18 项，已串进 `npm run verify`，现在共 **169 项断言 exit 0**）：扩展传进页面里执行的那段 stamping 函数是真的被 `node:vm` 跑一遍（`this` 绑到假元素），所以能断言「`data-dsh-ref` 确实写到了元素上」而不是只信返回值。
- 测试台顺手补了两处会致假绿的坑：假 `getBoundingClientRect()` 必须同时给 `x/y/width/height` 和 `left/top/right/bottom`（页面函数读 `left/top`，缺了会得到 `NaN`，第一版就把尺寸悄悄测成了 `null`）；AX 节点与「真实存在的 DOM 元素」必须能分开设，否则构造不出「AX 报了节点但 DOM 已经没有了」这条真实路径。
- `verify/ext_harness.mjs` 的假 debugger 升级成会**演 CDP 结果**：`Runtime.evaluate` 按表达式回 title/url、`DOM.resolveNode` 按 `backendNodeId` 找 objectId、`Runtime.callFunctionOn` 执行页面函数、`Accessibility.getFullAXTree` 回登记的树，`model.dbg.results[method]` 可逐个覆盖，`model.dbg.log` 记录调用顺序（用来断言「先清 ref 再取树」）。


- 新增 `verify/verify_cdp_retry.mjs`（已串进 `npm run verify`）：把 PR #7 的两个面都变成护栏——**核心修复该做的事**（会话被 Chrome 抢走后要能恢复）和**它第一版犯的错**（重放整个闭包导致 `Input.dispatchMouseEvent` 从 2 次变 3 次、`mode:'type'` 重复输入）。跑法是真的加载 `extension/background.js`，配一台**有状态的假 `chrome.debugger`**：它自己维护 `attached` 集合，所以「扩展缓存还说附着着、Chrome 早就收回了」会如实表现为 `Debugger is not attached to the tab with id: N.`。六个场景 S1~S6，其中 S3 断言重试有界（≤2 次）、S4 断言非会话类错误一次都不许多打。
  - **同一条命令可以换代码跑**：`node verify/verify_cdp_retry.mjs <相对路径>` + `CDP_RETRY_FIXED=1`。实测两份文件都能全绿且**能区分**：仓库当前版 S1 =「失败：Debugger is not attached…attach 次数 1（不重连）」，把 PR #7 三方合并到当前 main 的预览文件（`git merge-file`，零冲突）则是「成功｜attach 次数 2」，S3 从 1 次尝试变 2 次仍然有界，S2 两边都只派发 2 个鼠标事件。合并 PR #7 时把 `CDP_RETRY_FIXED=1` 一起改进调用，S1 的断言方向随之翻正——不留永远绿的空断言。
  - 顺带修掉一个会让整类测试**假绿**的坑：`ext_harness.mjs` 里假 `chrome.runtime.lastError` 原来是静态 `undefined` 属性，而扩展全靠读它来判失败——所有错误都被吞掉，S2/S3/S4 当时全过但什么都没测到。改成 getter 之后才暴露出真实行为。
- 顺带核对过 PR #7 的现状（未合并，等用户决定）：作者已按评审把重放收紧成「闭包第一次 send 就失败才重放」（`sends > started + 1` 直接抛），base 是 `cffb884`（v1.0.9），与当前 main 的标签分组代码不冲突；合并要动 `extension/` → 需要重打扩展 zip 并重发 npm（即 1.0.11）。

- 发布流程纠正（中英 `CONTRIBUTING.md`）：检查表顺序改成 **先 `npm publish` → 确认镜像也同步到该版本、`dist-tags.latest` 跟上 → 再打 tag / 建 Release / 宣布**。v1.0.10 就是按老顺序先把 Release 发出去了，结果维护者自己在本机 `dsh plugin add` 立刻撞到 `ERR_PNPM_NO_MATCHING_VERSION`——宿主把依赖钉成确切版本号，而 pnpm 用的是用户配置的源（这台机器是 `registry.npmmirror.com`，当时官方源已有 1.0.10、镜像 `latest` 还停在 1.0.8）。
- 文档新增一类「看着像包坏了」的安装失败：README（中英）安装节 + `dsh-config/README.md` 都写清镜像滞后的判断方法与三条解法（这一次显式 `--registry=https://registry.npmjs.org/`；改用 Release 里的离线包 `add file:<解压目录>`；等镜像同步后重试原命令）。
- issue #13 的机制定位（仍未定案）：本机等价复现出的失败路径「目录/宿主钉版本 → 用户源还没这个版本 → `ERR_PNPM_NO_MATCHING_VERSION`」比之前怀疑的 peer 范围更能解释报告者的现象——而且 hub 的失败分类表里没有这个错误码的分支，会一路落到兜底标签给插件仓库提 issue。已在 #13 里向报告者说明并给出可试的绕法。

## v1.0.10 (2026-10-11)

- 修复 #13（插件市场装机失败）里**我们这一侧能负责的部分**。同一条 peer 范围有两个读法完全不同的消费者，v1.0.8 只满足了其中一个：
  - 宿主的兼容门禁 `@deepseek-ai/dsh-app-boot/lib/index.js:294-300`（实测读法，不是猜）：只检查名字是 `@deepseek-ai/dsh` 或 `@deepseek-ai/dsh-*` 的 peer，拿**宿主版本号**去做 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`；不通过就 `throw`（`:931`），整个插件 bundle 被跳过，得 `dsh plugin allow-version` 才救得回来。旧范围 `">=0.1.0-rc.1 <0.1.0 || >=0.1.0-rc.1 <0.3.0-0"` 在门禁这一关**全过**（0.1.2-rc.1 / 0.1.7-rc.2 / 0.2.0-rc.2 / 0.2.1-alpha.2 实测都 true），所以从宿主侧完全看不出问题。
  - 包管理器（pnpm / npm 默认语义，不带 `includePrerelease`）：semver 对预发布版的规则是「范围里必须有**同 `[major,minor,patch]` 元组**且也带预发布的比较符」，而 `@deepseek-ai/dsh-*` 全族没有任何稳定版，于是 `maxSatisfying` 只给得到 **0.1.0-rc.8**。实测凭据：`npm view "@deepseek-ai/dsh-settings@>=0.1.0-rc.1 <0.1.0 || >=0.1.0-rc.1 <0.3.0-0" version` 只吐 0.1.0-rc.*，`semver.maxSatisfying(全部已发布版本, 旧范围) = 0.1.0-rc.8`。本机后果有两处：仓库自己的 `pnpm-lock.yaml` 把 `dsh-settings`/`dsh-invariants` 钉在 0.1.0-rc.8，**历次 `npm run typecheck` 校的都是半年前的宿主 API**；pnpm 默认 `auto-install-peers=true`，干净目录里安装发布包会真拉一整棵 0.1.0 时代的依赖树（19 个包，含 `dsh-agent@0.1.0-*`、`dsh-llm@0.1.0-*`）。
  - 反过来**只钉精确版**（`"0.2.0-rc.2"`）会死在门禁那一关：实测 dsh 0.1.7-rc.2 与 0.2.1-alpha.2 宿主都被判不兼容、bundle 直接跳过。我们中途真的这么改过，是 `verify_peers.mjs` 把它拦下来的。
  - 最终写法 **`0.2.0-rc.2 || >=0.1.0-rc.1 <0.3.0-0`**：精确支给包管理器当锚点，宽支让宿主门禁放行。两关实测都过——干净目录 `pnpm add` 现在解析到 `dsh-settings@0.2.0-rc.2` / `dsh-tools@0.2.0-rc.2` / `cordis@4.0.4`（`pnpm why` 输出），门禁对四代宿主全 true。`@deepseek-ai/cordis` 不在门禁的名字筛选里、而且有稳定版，保持 `~4.0.4`；`@deepseek-ai/schemastery` 按官方插件的实测约定放回 `dependencies: ~3.18.4`。
- 兼容性不变：运行时仍然靠特性探测支持 dsh 0.1.x（`settings.register` 有没有、`configure` 在不在），见 `docs/BEHAVIOR.md` 与 v1.0.8 的 #8 条目；这次的宽支就是为了不把这份兼容从安装期削掉。
- #13 **尚未定案的部分**（如实记录）：旧范围并不会让 pnpm 直接报错——`maxSatisfying` 有解，本机安装已发布的 1.0.8 实测 `exit 0`，所以**不能断言它就是报告者那台机器上的失败原因**。报告标题与「Cause: plugin-side install failure」都是 dsh-plugin-hub `classifyFailure()` 的**默认兜底标签**（`src/client/logic/urls.ts:64,107`：任何没匹配上的失败一律按 repo/plugin-side 提 issue），宿主侧的 `LOG_KINDS` 分类表也没有能对上这条报告的分支；而且 `dsh plugin add` 用 `execution:'cli'` 继承 stdio，pnpm 自己的输出**不会**被 tee 进 `pnpm.log`，所以报告正文里那句 `dsh: plugin command failed` 已经是我们能拿到的全部信息。定案需要报告者的 `pnpm.log` 与他的 registry 配置。
- 更正一条本会话里先说错的结论：我曾判定「npm 上从来没有 1.0.9」。那是**读错了源**——这台机器 `npm config get registry` 是 `registry.npmmirror.com`，而它滞后（实测镜像文档只到 1.0.8，`dist-tags.latest=1.0.8`）。直接查官方源 `https://registry.npmjs.org/@caob23%2Fdsh-browser-control`：**1.0.9 确实存在，发布于 `2026-10-10T13:42:43Z`**（比 GitHub Release 晚 8 分钟），市场目录里的 `vr:"v1.0.9"` 与之一致，没有所谓「差一整代」。真正成立的问题是：**1.0.9 带的那条 peer 范围就是上面那条坏范围**（官方源文档实测 `@deepseek-ai/dsh-tools":">=0.1.0-rc.1 <0.1.0 || >=0.1.0-rc.1 <0.3.0-0`），所以报告者当时装到的 1.0.9 也带着它。教训写进 `verify/README.md`：**看 npm 事实必须显式 `--registry=https://registry.npmjs.org/` 或直接 curl 官方源**，本机默认源是只读镜像。
- 删掉 `package.json` 的 `engines.node`（原来是 `^22.19.0 || >=24.0.0`）。说清楚它**不是** #13 的原因：宿主门禁根本不读 engines（实测 `evaluatePluginCompatibility` 只看 `peerDependencies`），报告者的 Node v24.18.1 本来就满足原声明。删它的理由是——实测 `@deepseek-ai/dsh-persona` / `dsh-skill` / `dsh-tool-fs` / `cordis-plugin-timer` 一个都没声明 engines，Node 版本是宿主的事，而我们留着它等于在 `engine-strict` 的用户面前多摆一个会拒绝安装的自找开关。产物运行时也不需要它：桥是 `node:http` + 自己实现的 RFC 6455 帧解析（`src/ws.ts`）。
- 新增 `verify/verify_peers.mjs`（34 项，已串进 `npm run verify`）：直接用**宿主自己用的那个 semver** 把两关都跑一遍——①涉及预发布的范围必须有一条精确支当锚点②包管理器视角：本地装的版本要满足我们对外声明的范围③宿主门禁视角：`SUPPORTED_HOSTS` 四代宿主对每个 `@deepseek-ai/dsh-*` peer 都要判兼容④宿主包只能是 peer、不得同时是 dependency⑤`lib/` 产物里每个裸 import 都有声明（实测产物运行时只 import `@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-tools`）⑥`schemastery` 用 `~`⑦`engines` 必须不存在。把两种历史错误分别注入 `package.json` 实测：旧宽范围触发 6 项 FAIL，纯精确钉版触发 9 项 FAIL。
- 修 `src/index.ts` 的 `JsonValue`：它原来从 `@deepseek-ai/dsh-tools` 导入，而 0.2 已把这个类型挪到传递依赖 `@deepseek-ai/dsh-util-values` 里、不再从 `dsh-tools` 导出——**只有把 devDependencies 修到真实宿主版本之后，`tsc` 才第一次报出这个错**（`TS2614: Module '"@deepseek-ai/dsh-tools"' has no exported member 'JsonValue'`）。改成本地声明该类型，避免把插件绑死在某一代宿主上。

- 扩展：agent 新建的标签页现在自动收进**当前窗口**的 `DSH` 蓝色标签分组，用户扫一眼就能分辨哪些页面是机器开的、事后也能一把拆掉。新增 `tabs.group` / `tabs.ungroup` 两个扩展命令，并暴露成 `browser_tabs` 的 `group` / `ungroup` 动作（`ungroup` 可选 `windowId`，只拆本窗口；`open` 传 `group: false` 可跳过归组）。
- 归组的三个硬约束（都是实测出来的坑）：刚 `tabs.create` 立刻 `tabs.group` 会跟 Chrome 自己的标签簿记打架，所以按 50/150/400ms 退避、**最多 4 枪**封顶；`groupId` 只存内存，service worker 重启或用户手动拆组后按标题 `DSH` 反查重建，绝不往已失效的 id 上塞标签；**归组失败绝不让「打开标签」失败**，只在结果里附 `grouped:false` 与原因。`tabGroups` 接口不可用时整条路径静默降级。
- manifest 增加 `tabGroups` 权限（Chrome ≥ 89 的具名权限，不涉及网页内容读取）。**没有**顺手加 `host_permissions`——保持「扩展只在地址栏显示被调试提示、不预抓任意站点」这条边界，见 `docs/CAPABILITIES.md`。
- `browser_tabs` 工具面：`action` 增加 `group` / `ungroup`，参数增加 `group`（open 时是否归组）与 `windowId`（拆组范围）。
- `src/errors.ts`：把写操作判据讲明白——归组**不进** `WRITE_COMMANDS`。判据是「重试会不会造成额外损害」而不是「有没有动到浏览器」：重复归组是空操作，所以按重试安全处理；`tabs.open` 重试会多出标签页、`tabs.close` 可能关掉用户正在看的页面，才需要报 `unknown`。
- 新增 `verify/verify_extension_e2e.mjs`（已串进 `npm run verify`）：**端到端，只差一个真浏览器**。起真实 `BridgeServer`，在 node:vm 里加载真实 `extension/background.js`，用 Node 自带的 `WebSocket` 真的连 `ws://127.0.0.1:9779/ws`——以前 `verify_http.mjs`/`verify_errors.mjs` 用的是手写假 WS 客户端，只能证明「桥认识帧格式」，这条证明的是**扩展里那段真代码**连上之后，HTTP 命令面的 `tabs.open` / `tabs.group` / `tabs.list` / `tabs.ungroup` 真的落到 `COMMANDS` 表、结果原样回来（`grouped/groupId/created` 一个字段都没被桥改写）、扩展抛的错变成 502 + `command_failed` + `effectState`，以及 `hello` 带过来的 `protocol: 1` 被桥认下。归组这类新命令最容易死在「扩展实现了、桥不认识、插件调不到」的中间地带，现在这一段有人守。
- 假 Chrome 测试台从 `verify_tab_groups.mjs` 抽成共享模块 `verify/ext_harness.mjs`（两个脚本共用同一台内存浏览器），并记两个坑：建模过的命名空间必须再套一层 fallback Proxy，否则 `chrome.storage.onChanged` 这类没建模的成员在加载期就 `undefined` 炸；假 `storage.get` 不能把未配置的键返回 `undefined`
- 文档与测试台纠偏：`llms.txt` 里「16 个 `browser_*` 工具」改回实际的 20，并把这条数量核对并进 `verify_surface.mjs`（它此前只对账两份 README 的工具表，没管 llms.txt——同一类漂移的第三个藏身处）；`ext_harness.mjs` 不再自带写死的 `1.0.9-test` 版本号，改为读真的 `extension/manifest.json`，`verify_extension_e2e.mjs` 据此断言「扩展上报给桥的版本号确实来自 manifest」。，因为扩展是 `cfg = {...DEFAULT_CONFIG, ...stored}`，`{port: undefined}` 会把默认端口洗掉。

- 新增 `verify/verify_tab_groups.mjs`（已串进 `npm run verify`）：`node:vm` 里加载扩展真实的 service worker，配一台**有状态**的假 `chrome.tabs` / `chrome.tabGroups`，23 项断言覆盖建组、复用同组、退避重试（含「只多打一次」和「4 枪封顶」）、脏缓存重建、按标题找回、按窗口拆组、无权限降级，以及「manifest 确实声明了 `tabGroups`」和「没有多要 `host_permissions`」。**未在真实 Chrome 里重跑**——分组的视觉效果（颜色、标题、折叠）仍需实机确认。
- 文档：README（中英）新增「agent 开的标签长什么样」一节并更新工具表、可见性对比行与「已验证」；`docs/BEHAVIOR.md` 新增「agent 标签页归组」行为契约；`verify/README.md` 补上此前漏记的 `verify_surface` / `verify_errors` / `verify_protocol` 三行，并把已经过期的「16 个工具」改成实际断言内容。

## v1.0.9 (2026-10-10)

- 新增 4 个工具，`browser_*` 从 16 个到 **20 个**：`browser_wait`（等元素/等文本/等页面条件，最长 120 秒）、`browser_find`（按选择器查元素，返回数量与视口矩形）、`browser_dialog`（读改原生弹窗应答策略并回最近弹窗记录）、`browser_info`（报告实际连上的浏览器与扩展版本）。四个都是**扩展里早就实现好、但一直没注册成工具**的能力，agent 之前调不到；`browser_wait` 尤其离谱——README 和 `docs/BEHAVIOR.md` 一直在宣传它，代码里根本没有。
- 新增 `controller.execute(..., timeoutMs)`：桥接侧的超时预算可以按命令单独给。`browser_wait` 用它把预算设成「页面等待上限 + 10 秒」，保证先由页面侧报「等不到」，而不是被桥接掐断——后者会让 agent 分不清"页面慢"和"链路死"。
- 新增 `verify/verify_surface.mjs`：四方对账（扩展 `COMMANDS` 表 ↔ 插件实际调用的命令 ↔ 两份 README 的工具表 ↔ 构建产物 `lib/index.js`），已串进 `npm run verify`。上面那四类漂移以后会在提交时暴露，而不是等用户提 issue。
- 修正 `extension/background.js` 里 `dialog` 命令的注释：它写着 `{action:'get'|'set'}`，实现看的其实是 `policy` 字段，按注释传参会静默无效。
- 新增协议版本握手：`hello` 帧现在带 `protocol`（与包版本号解耦，只在帧契约变化时递增）。桥记录双方版本并在 `/api/status` 与状态页暴露 `bridgeProtocol` / `extensionProtocol` / `protocolCompatible` / `protocolNote`；扩展比桥新 → 判不兼容并提示升级插件，扩展不声明或声明 0（v1.0.9 以前的老扩展）→ 按兼容处理，不为一个装饰性字段打断能正常工作的安装。这类"某些命令莫名失败"的成因（版本错位）以前只能靠猜，现在状态页一行就能看出来。
- 文档：README（中英）工具表补上 `browser_wait` / `browser_find` / `browser_dialog` / `browser_info`，以及此前漏列的 `browser_network_clear`。

## v1.0.8 (2026-10-10)

- 发布资产修了两处（自查）：v1.0.7 的 `dsh-browser-control-plugin-v1.0.7.zip` 和扩展包一样带 multipart 前言（实测头 4 字节 `2d2d2d2d`，不是 `PK\x03\x04`，资源管理器拒展开——#2 里「压缩包还是有问题」的另一半原因），并且**缺 `cordis.patch.yml`**，而 `package.json` 的 `dsh.bundle.patch` 正指向它，从这份离线包安装等于没挂载插件。本版两份资产都重新打包并附 `.sha256`。
- 兼容提示（**行为变更，升级前先看**）：`/api/command`、`/api/cleanup` 现在必须带 Token，任何脚本化调用都要改；`Access-Control-Allow-Origin: *` 全部移除。

- 修复 #5：文档不再承诺 npm bundle 一定有「设置 → 插件」卡片。README（中英）与 `dsh-config/README.md` 改为按宿主版本分述：dsh 0.1.7+/0.2.x（dsh-settings 0.1.7-rc.2 起）由宿主按插件自身 `Config` schema 自动投影出设置节，看得到也改得动；0.1.2 及更早没有客户端半区认领命名空间，卡片不渲染，配置只能走 profile 覆盖层。桥接未启用时工具报错的文案也不再指向可能不存在的设置入口（`src/index.ts`）。
- 新增 `verify/`：五个纯 node 实测台（配置解析、三种宿主形状的 `apply()`、HTTP 鉴权与升级来源、发布产物行为、README 资产死链），`npm run verify` 一条命令跑完，用法与副作用记在 `verify/README.md`。顺带纠正 README「已验证」里那条早已不存在的「单元测试 29/29」（`tests/` 在 v1.0.4 就删了），并把历史浏览器场景与本版实测分开标注。
- 文档：`llms.txt` 里的路径还停在 v1.0.2 的 `plugin/src/...` 布局、工具数写的 11，已改为当前 `src/` + `lib/` + `verify/` 结构与 16 个工具，并补上「Token 才是边界」一节。`CONTRIBUTING.md` / `docs/en/CONTRIBUTING.en.md` 整体重写（旧内容让贡献者去 clone deepseek-harness、复制并不存在的 `plugin/`、跑已被删除的 29 个 vitest 用例），换成 `npm run check` / `npm run verify` 的真实流程，并记下扩展 zip 必须是 `PK` 头 + 正斜杠条目（issue #2 的教训）与宿主 API 的版本坑。
- 扩展：`extension/popup.js` 未连接时的提示不再指向「dsh 设置 → 插件」（老宿主没这个入口）。**副作用**：仓库 `extension/` 与已发布的 v1.0.7 扩展资产不再逐字节一致，下次发布必须重新打一份扩展 zip。
- chore：`.gitignore` 增加 `dsh-browser-shots/`（实测台会在仓库根建它）。

- 修复 #3 / #6 第二步（鉴权，**行为变更**）：`/api/command`、`/api/cleanup` 现在要求 Token，形式与 WS 同一个凭据——`Authorization: Bearer <token>`、`X-Token: <token>` 或 `?token=<token>`，缺失或不对一律 401；比较改成常数时间（`timingSafeEqual`）。WebSocket 升级另加 `Host` 必须是回环地址（挡 DNS 重绑定，403）与 `Origin` 校验：拒绝任何网页来源，放行 `*-extension://` 与不发 Origin 的本机客户端。`/` 与 `/api/status` 保持免鉴权只读（状态页要用）。实测 19 项全过：无 token 的命令面从「200 且真的驱动扩展」变为 401，带 token 的 `nav` 仍然正常执行，`evil.example` Host 与 `https://evil.example` Origin 均 403，扩展来源与常规握手仍 101。
- 状态页：清理按钮改为索取 Token（只存 sessionStorage，不写盘），并新增「令牌强度」一行；Token 仍是默认的 `dsh-local` 或短于 16 字符时，桥接启动即在日志里告警。**这里刻意没有采纳报告者「拒绝启动」的建议**——那会让所有现存配对当场断连，改成告警 + 页面标红；要硬拒绝可以再说。
- 文档纠偏：`SECURITY.md` / `docs/en/SECURITY.en.md` 重写「安全边界 / 已知限制」，明确回环绑定不是隔离边界、Token 才是，同机任意知道 Token 的进程仍可驱动浏览器；并撤回 v1.0.6 里那句「`allowEval` 默认 false」——全仓库从未实现过该开关（grep 只在 CHANGELOG 出现），`eval` 一直可用。README 增加脚本直连 HTTP 的 Token 用法与 401 说明。

- 修复 #3 / #6 第一步（CORS）：HTTP 面不再出现任何 `Access-Control-Allow-Origin`。原先 `handleHttp()` 的 OPTIONS 预检与 `respondJson()`（所有 JSON 响应的公共出口）都回 `*`，等于把「本机任意网页可读走桥响应」变成默认。状态页与自身 `fetch` 同源、扩展只走 WebSocket，因此直接去掉通配而不是换成白名单。实测（起真实 `BridgeServer` + 假扩展客户端）：`/api/status`、`/api/command`、`OPTIONS` 三类响应头均无 ACAO/Allow-Methods，状态页 200 正常，且同一请求确实驱动扩展执行了 `nav`（证明这是真实可达面，不是空转）。

- 修复 #8：settings 接线改为特性探测。`sctx.settings.register` 只存在于 dsh-settings 0.1.2-rc.1 及更早（实测 `0.1.2-rc.1` 的 `lib/index.js:281` 有 `register`，`0.1.7-rc.2` 与 `0.2.0-rc.2` 只导出 `SettingsForms`，方法为 `configure/describe/update/replace/mutate`）。原代码在注入回调里直接调用它，新宿主上抛 `TypeError`，回调后半段的 `controller.reconcile()` 与 `scope.watch()` 一起被跳过。现在：没有 `register` 就走 profile 配置并把设置页交给宿主的自动投影（`configure({auto:true})`），`register` 抛错也有兜底，两条路径都保证桥接收敛。三种宿主形状实测（假 settings 服务）：legacy / register-throws / no-register 全部「回调不抛、9777 监听、16 个工具注册」，且 legacy 路径的实时开关回归仍成立（改 false 端口关闭、改回 true 重开）。
- 兼容：`package.json` 的 peer/devDependencies 上界从 `<0.2.0-0` 放宽到 `<0.3.0-0`。dsh 的 `latest` 已经是 `0.2.0-rc.2`，旧上界会让新宿主装插件时 peer 解析不到；实测 `@deepseek-ai/dsh-tools@0.2.0-rc.2` 的导出面与 0.1.0-rc.8 完全一致（含 `defineTool`），放宽无运行时风险。
- 修复（无人报告，自查发现）：`lib/` 构建产物落后于 `src/`。`0e0696c` 加完 v1.0.7 的 4 类新工具后没有重新打包，仓库里提交的 bundle 与 **npm 已发布的 `@caob23/dsh-browser-control@1.0.7` 都只注册 11 个 `browser_*` 工具**，而 README 工具表写的是 16 个——npm 安装的用户实际缺 `browser_console_log`、`browser_network_log`、`browser_network_clear`、`browser_pdf`、`browser_emulate`。已按 `src/` 重新构建，实测 `apply()` 注册满 16 个。
- 修复 #2 收尾：README（中英）的扩展下载链接指向 release 上真实存在的 `DSH-Browser-Control-v1.0.7.zip`。原链接 `DSH-Browser-Control-1.0.7.zip` 已不存在（实测 404），用户只能拿到那份带 multipart 前缀的坏资产（头 4 字节 `2d2d2d2d`，`PK` 在第 162 字节），资源管理器因此拒绝展开。现链接的包实测：头 `504b0304`、全正斜杠条目、CRC 全过、sha256 `1836b20ea9b5d85291606fde2b3a809d87f88c60edd27922cc9c92e243694ad7`，内容与仓库 `extension/` 逐字节一致。
- 修复 #4：`cordis.patch.yml` 里写死的 `enabled: false` 覆盖了 v1.0.6 的 schema 默认值 `true`，导致 `dsh plugin add` 装完后 9777 无人监听、扩展报 `ERR_CONNECTION_REFUSED`。包内 patch 改为 `enabled: true`，实测（`Config({enabled:false,…}) → false`、`Config({enabled:true,…}) → true`）确认显式值优先于默认值，即该字段就是根因。
- 文档：`README.md` / `README.en.md` / `SECURITY.md` / `docs/en/SECURITY.en.md` / `dsh-config/README.md` 里「默认关闭、设置页手动开启」的旧口径统一为「默认开启」；关开关的正确写法改为 profile 覆盖层按 `id` 覆盖 config（原文的 `~/.dsh/settings.yml` 与 `- merge:` 均非实际生效路径）。

## v1.0.7 (2026-09-04)

- 新增：`browser_console_log` — 抓取页面 console.log/info/warn/error/debug；可按 level + regex 过滤，可 `clear:true` 清空。CDP 域 `Runtime.enable` 已在 attach 时常驻，不再 lazy。
- 新增：`browser_network_log` — 抓取 HTTP 请求/响应完整生命周期（`requestWillBeSent` → `responseReceived` → `loadingFinished`/`loadingFailed`）。可按 methodPattern/urlPattern/status 过滤；`includeStatic:true` 包含图片/字体/样式/脚本（默认过滤掉）。`browser_network_clear` 单独清空。
- 新增：`browser_pdf` — 调用 `Page.printToPDF` 导出 PDF 到 `path`（绝对路径）或 shotsDir（默认）。可选 landscape / paperWidth / paperHeight / scale / pageRanges / printBackground。PDF 文字可选中可搜索，比 screenshot 更适合长文 article。
- 新增：`browser_emulate` — 切换视口到 `desktop` / `mobile-iphone-13` / `mobile-pixel-7` / `tablet-ipad` 预设，或自定义 width/height/deviceScaleFactor/isMobile/hasTouch/userAgent。`device:"reset"` 还原。
- 内部：extension/background.js 增强 `chrome.debugger.onEvent` 监听器同时处理 `Page.javascriptDialogOpening` + `Runtime.consoleAPICalled` + 4 个 `Network.*` 事件，按 `tabId` 隔离缓冲；attach 时常驻 `Runtime.enable` + `Network.enable`。
- 资源：每 tab console 缓冲上限 500 条，network 上限 500 条（LRU）；POST body 截断 64KB；请求过滤默认排除 `Image/Font/Stylesheet/Script/Favicon/Manifest`。
- 文档：README 工具清单加入 4 个新工具

## v1.0.6 (2026-09-03)

- 变更：`Config.enabled` schema 默认值从 `false` 改为 `true`，装上即默认启动桥接（issue #1 反馈：之前需要手动在 setting 文件加 `enabled: true` 才能用）
- 安全：`allowEval` 默认仍为 `false`，启用 eval 仍需显式配置 —— **此条有误，该开关从未实现过**，更正见 Unreleased
- 配套：CHANGELOG/README 同步更新启用行为说明

## v1.0.5 (2026-09-03)

- 修复：在新版 `@deepseek-ai/dsh-settings`（0.1.2-alpha.* 起）下插件加载失败（issue #1）
  - 原因：旧版源码对 dsh-settings 的 `installSettingsSection` 与 `settingsNamespace` 两个 helper 有静态 import；新版本里这两个 helper 已被改造成 `SettingsProvider.installSection` 方法 + 字符串字面量类型，对应能力保留但 helper 移除 → 旧插件 ESM 解析时找不到 export，整个插件加载 throw
  - 修复：绕开 helper，直接调底层 `sctx.settings.register(ns, schema, { base, validate })` API（该方法在 dsh-settings 所有发布版本上都存在），`BROWSER_BRIDGE_SETTINGS_NAMESPACE` 改为普通字符串字面量
  - 升级：`pnpm update @caob23/dsh-browser-control` 或重装 `@caob23/dsh-browser-control@^1.0.5`

## v1.0.4 (2026-08-23)

- 变更：许可证 MIT → **AGPL-3.0**。个人/学术/非商业免费；企业闭源商用需商业许可（联系：GitHub Issues 或 caob2333@outlook.com）
- 文档：SECURITY.md 允许非可利用问题直接提 Issue（中英双语）
- 文档：dsh-config/README.md 重写为配置项参考（patch 字段、默认值、用户层覆盖示例）
- 清理：移除 tests/、fixtures/ 与未使用的 icon-svg.ts；英文文档归档到 docs/en/
- 安装方式与 v1.0.3 一致：npm / GitHub / 本地 file: 三种来源

## v1.0.3 (2026-08-23)

- 新增：插件按 dsh Profile Bundle 规范打包，一条命令安装
  `dsh plugin --profile web add github:angelky7/dsh-browser-control#v1.0.3`
  （npm 发布后也可 `dsh plugin --profile web add @caob23/dsh-browser-control`）
- 变更：npm 包名从 in-tree 的 `@deepseek-ai/dsh-browser-bridge` 改为用户 scope 的 `@caob23/dsh-browser-control`
- 变更：插件源码上移到仓库根，独立于 harness 工作区构建（tsc + tsdown），构建产物 `lib/` 随仓库提交，GitHub 安装零编译
- 旧「复制进 harness 源码树」方式保留在 v1.0.2 tag；迁移时删除旧副本避免 browser-bridge id 重复挂载

## v1.0.2 (2026-08-23)

16 项验收意见修复，另加饱和回归中新发现并修复的 10 个缺陷。

弹窗与交互：

- 新增 `dialog` 命令：全局自动应答策略（accept / dismiss / manual）读取与切换，含最近 50 条弹窗日志
- MV3 service worker 常驻监听 `Page.javascriptDialogOpening`，alert/confirm/prompt/beforeunload 全类型自动应答，prompt 支持自定义应答文本
- 连续链式弹窗（一次点击多个 prompt）逐个依次应答
- 输入新增 `mode:'type'` 真实键盘通道：逐字符 keyDown/keyUp，回车映射 Enter；默认 fill 模式保持直写

键盘与焦点健壮性：

- 键盘/鼠标事件前自动聚焦目标窗口并激活标签页；**绝不修改窗口尺寸、位置或状态**（含最大化状态），最小化窗口返回结构化 `window_minimized` 错误而非擅自还原
- 非 ASCII 字符（中文/emoji）改走 `Input.insertText` 真实插入通道，不再被协议损坏成 `?`
- 移除多余的 char 事件，修复 ASCII 字符被插入两次
- Enter 事件携带 `text:'\r'`，表单隐式提交恢复正常

求值与序列化：

- 页面导航中断求值时返回结构化 `context_destroyed` 错误（覆盖 -32000 "Inspected target navigated or closed" 变体），不再挂满超时
- 序列化重写为两步架构：先取 RemoteObject 元数据分类，再经 `callFunctionOn` 按值转移；DOM 节点、函数、Map/Set 等不可转移值诚实报错，杜绝静默 `{}`（新版 Chrome returnByValue 行为变更）
- `eval` 支持 `timeoutMs` 竞速超时，慢 Promise 不再拖满桥接默认 60s
- `eval` 支持 `frameSelector` 同源 iframe 求值，document/window 经参数影子化重绑定（修复 TDZ 报错）；`argNames`+`args` 参数化注入

导航与等待：

- 死站点导航返回结构化 `siteUnreachable:{reason:dns|unreachable}`，经页面内 location.href 探测 chrome-error 页，中英文错误文案均可分类
- 新增 `wait` 命令：selector / text / fn 三种条件 50ms 轮询等待，fn 同时接受谓词函数与布尔表达式，timeoutMs 上限 120s

工具输出：

- `click` 返回命中校验（hitVerified）、点击坐标、元素信息及连带应答的弹窗数
- `screenshot` 支持 selector 元素裁剪截图并返回 elementRect
- `tabs.list` 精简为紧凑结构（id/url/title/active 等）
- snapshot 增加 total 计数与每项 type/value/rect 字段

## v1.0.1 (2026-08-23)

- 修复：已连接时圆点显示为绿色呼吸动画（此前因 CSS 类名错位误显示红色）
- 新增：弹窗一键「断开连接」；断开后不再自动重连，点「立即连接」恢复
- 文档：新增鲸鱼插画横幅，README / CONTRIBUTING / SECURITY 中英双语（中文默认）
- 文档：版本号和 License 徽章改为动态读取，徽章换成经典塑料风格

## v1.0.0 (2026-08-22)

- 扩展、弹窗、状态页统一鲸鱼图标
- 状态页内嵌 SVG logo
- 持久 debugger 附着（控制期间 Chrome 横幅稳定显示）
- 配置简化为端口模式（替代完整 URL）
- 状态页暗色卡片样式 + 连接信息展示

## v0.2.0 (2026-08-22)

- 持久 debugger 附着
- 桥接端口配置输入
- 状态页美化
- 29/29 单元测试通过

## v0.1.0 (2026-08-22)

- 首个发布版本
