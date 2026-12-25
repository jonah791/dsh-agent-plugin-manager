<!--
  DSH 插件生态公约声明（plugin-ecosystem-convention · 组合优先/声明清晰/兼容优先）
  purpose: 插件管理器：插件档案库（来源/版本/用途/工具/挂载状态/配置摘要）+ 生命周期管理（创建/挂载/启停/卸载/改配置）+ 第三方插件自动更新（检查/计划/执行/回滚/定时巡检）+ 重启闸门（preflight_check / daemon_restart）。
  inject: 'tools','loader','sessions'（host）；client 侧 inject = 'slots','remote'
  tools: plugin_list,tool_find,plugin_inspect,plugin_audit,plugin_spec_check,plugin_update_check,plugin_update_plan,plugin_update_apply,plugin_update_status,plugin_mcp_check,plugin_create,plugin_mount,plugin_unmount,plugin_purge,plugin_configure,preflight_check,daemon_restart（共 17 个）
  runtime: host + client（GUI 槽位已于 2026-09-13 撤除，界面迁至 dsh-panel 宿主的 plugin-manager 面板；本插件保留 $mount 与 typert remote）
  envDeps: pnpm CLI（挂载/卸载时 spawn install）、@deepseek-ai/dsh/lib/bin.js（试运行入口）、js-yaml、link 依赖 dsh-agent-preflight（预检本体）
  boundary: 能力边界 ≠ 沙箱——有权限的调用方仍能改任意 profile 文件；本插件只保证「改前必备份、失败即回滚、预检不过不重启」；不 kill/spawn web 进程（那属 watch 侧）
  compat: cordis ^4.0.1 / dsh-tools ^0.1.0-rc.6 / dsh-typert-protocol ^0.1.0-rc.6 / dsh-client-runtime,client-ui-settings,client-ui-slots,client-locale ^0.1.0-rc.6 / react ^18.2.0
-->
# dsh-agent-plugin-manager

<p align="center">
  <a href="https://github.com/jonah791/dsh-agent-plugin-manager"><img src="https://img.shields.io/badge/version-0.4.0-blue" alt="version"></a>
  <img src="https://img.shields.io/badge/License-PolyForm_Noncommercial_1.0.0-orange" alt="license">
  <img src="https://img.shields.io/badge/TypeScript-3178C6" alt="TypeScript">
  <img src="https://img.shields.io/badge/tests-209%20passed-brightgreen" alt="tests">
</p>

**一句话**：DSH 的**插件档案库 + 生命周期操作面**——把「有哪些插件、什么来源、挂到哪个 profile、装了什么工具、配置是什么」变成一条命令可查，把「创建 / 挂载 / 启停 / 卸载 / 改配置」做成**带备份与回滚的闭环**，并附带一道会**拒绝执行**的重启闸门。

**为什么值得用**：不用它，改一次插件组合是「手编 `cordis.patch.yml` → 手动 `pnpm install` → 试运行看会不会崩 → 崩了自己翻 `.bak`」；用了它，同一件事是一条 `plugin_mount`——**每一步都有备份，预检失败自动回滚全部已改文件且不写哨兵**（组合回不到坏状态，进程不会带着坏组合重启）。另一半价值在「认知」：**全部自研插件**（+ 官方 bundles + 第三方插件如 `dsh-agent-teams`），来源/版本/工具面/挂载状态（以运行时 loader 为权威，不吃陈旧快照）一条 `plugin_list` 全出来，而不是翻目录猜。第三件是 `daemon_restart` 的**进程级闸门**：本进程没调过 `preflight_check` 或最近一次预检没过，重启**直接被拒**——把「先预检再重启」从纪律变成机制。

## 能力

**工具面 17 个**（名称逐字来自 `src/index.ts` 的 `ctx.tools.register(defineTool({ name }))`；改工具面时**必须同步改这里与 `package.json` 的 description**——两处都是自述源，2026-10-30 实测它们各自漂移过：description 写着 9、README 写着 11 且其中两个工具根本不存在）：

| 工具 | 用途 |
|------|------|
| `plugin_list` | 列出全部插件档案（来源/版本/用途/工具/挂载状态/配置摘要）——按「自研 / 官方 / 非官方」分组；可按 `source`（`self`/`official`/`third-party`）/ `status`（`mounted`/`disabled`/`unmounted`）过滤 |
| `tool_find` | **工具发现**：从档案里按关键词找工具——答「我要做 X，该用哪个工具」。无 `query` ⇒ 全域概览（域 + 工具数）；有 `query` ⇒ 在**插件名 / 用途 / 工具名**三处匹配，命中工具名则只列命中的。**零手写映射**（只用档案真源，不维护「意图→域」对照表）；无命中时显式标注这是**有界搜索**——「没找到」**不等于**「能力不存在」 |
| `plugin_inspect` | 单个插件的深度档案（用途/工具/配置/挂载详情） |
| `plugin_audit` | **档案漂移审计**（只读）：比对「自述」与「档案事实」——自述工具数 ≠ 清单长度 / 声称有工具但清单为空 / 无用途描述 / 声明挂载但未构建 / 挂载零工具未声称。边界：看不见运行时真实工具面 |
| `plugin_spec_check` | **规范自检**（只读）：对 `self-plugins` 每个插件跑九项机械判据（ESM / 入口不指源码 / 宿主包不在 dependencies / bundle patch 存在 / 有测试 / README ≥200B / lib 存在 / lib 不旧于 src）。**输出里带未覆盖范围**——`DEFAULT_*` 调参、waterfall 是否调 `next()`、disposer 齐全、branded id、Host-Client 面分离、Model-visible ⟺ logged 六项不在覆盖内，「零命中」不代表合规 |
| `plugin_update_check` | 第三方插件上游更新检查（只读）：六档互不掩盖——有更新 / 已最新 / 不可比 / 无上游源 / 查询失败 / 已跳过。网络失败绝不读成「没更新」 |
| `plugin_update_plan` | **升级计划**（只读·只算·不改文件）：检查 + 逐条判「能不能自动升、升到哪个声明、为什么」+ 按当前策略哪些会真的被自动执行。分档：✓可自动（patch 且声明可安全改写）/ !需确认（minor·major·预发布）/ ✗手工（sha pin·tarball·link·无上游）/ ?不可比 / !查询失败 / =已最新 |
| `plugin_update_apply` | **执行升级**（一条命令跑完 §5.23）：改 profile 依赖 → `pnpm install` → **校验装上的版本** → 组合预检 → 失败自动回滚 → 成功后写哨兵重启。必须显式给 `only`（单个，允许 minor/major——那是人的决定）或 `all`（按策略，默认只升 patch）。**「install 成功」不是成功**：装上的版本 ≠ 目标、或预检 FAIL，都算失败并回滚 |
| `plugin_update_status` | 自动更新的**历史与策略读数**：上次巡检时间与分档计数、最近升级记录（含回滚结论）、当前策略（只报告/自动执行、白名单黑名单、间隔）、是否有升级在飞 |
| `plugin_mcp_check` | MCP 服务器专项体检（只读）：四档健康——`active` / `disabled-in-patch` / `denied-runtime`（配置启用但被兼容性预检静默停用）/ `unknown`；并标出浮动版本 |
| `plugin_create` | 创建新插件脚手架：在 self-plugins 生成 `package.json`/`tsconfig.json`/`src/index.ts`/`README.md`，随后可 `plugin_mount` 挂载 |
| `plugin_mount` | 挂载到 profile：写 link 依赖 + `pnpm install` + patch insert + 沙盒预检 + 哨兵重启（全自动闭环） |
| `plugin_unmount` | 卸载：patch 移除 + 依赖移除 + 预检 + 哨兵重启；**保留插件数据目录** |
| `plugin_purge` | **彻底退役**：先出影响面，再执行——插件目录**移入** `${DSH_HOME}/archive/plugin-purge/`（不物理删除，可回退）+ 留痕；语义注册表与文档引用**只报告不改**。**默认干跑** |
| `plugin_configure` | 更新插件配置（patch `config` **整体替换**）+ 预检 + 哨兵重启 |
| `preflight_check` | 执行组合试运行预检并落盘「本 web 进程内已调用过」记录；`mode=full`（完整试运行，约 20s）/ `quick`（约 8s）。**2026-10-19 起 PASS 也回逐项读数**：`逐项 N/M ok` + 每项 `✓/✗` 与明细（**红项排在前**，超长截断并标原长）——同一份 `checks` 同时落盘 `<DSH_HOME>/preflight-report.json`（两条路径都写） |
| `daemon_restart` | 重启 web 守护服务（预检 → kill+重启 → 唤醒 → 清哨兵）；`reason` 必填留痕；**前置门控见下** |

行为侧（无工具）：档案库每次查询**实时**扫描 `self-plugins/*`、各 profile 的 `cordis.patch.yml`、官方 bundles 目录，再用 `ctx.loader.entries()` 对齐挂载状态。

**client 面（现状须知）**：`src/client/` 仍做 `$mount`（15s 超时 ×8 次重试）与 typert remote（namespace `pluginManager`，方法 `list/inspect/start/stop/unmount/create`），但**会话头按钮已于 2026-09-13 撤除**（主人定调：GUI 只留一个入口）——插件管理界面现在是面板宿主 `dsh-panel` 里的一页（`panels/plugin-manager.ts`，id `plugin-manager`）。要恢复旧入口，在 `src/client/index.ts` 的 `apply` 里重新 register 槽位即可（恢复点注释保留）。

## 快速开始

**1) 装依赖**（自研插件家园 `self-plugins/`，在目标 profile 的 `package.json` 加 link 依赖）：

```jsonc
"dsh-agent-plugin-manager": "link:<工作区>/self-plugins/dsh-agent-plugin-manager"
```

> 本插件自身还有一个 link 依赖：`dsh-agent-preflight`（预检本体）。缺它时 `preflight()` 无法调用 ⇒ 生命周期操作会走「预检失败」分支 —— 先把它装好。

**2) 挂组合**（profile 的 `cordis.patch.yml`）：

```yaml
- insert:
    - id: agent-plugin-manager
      name: dsh-agent-plugin-manager
      config:
        dshHome: ${DSH_HOME}
        selfPluginsDir: <工作区>/self-plugins
        profilesDir: ${DSH_HOME}/profiles
        bin: <工作区>/deepseek-harness/apps/cli/lib/bin.js
        defaultWorkspace: <工作区>
```

（四项路径均可留空回退：`selfPluginsDir`/`profilesDir` 回退到 `${DSH_HOME}/` 下同名目录，`bin` 回退 `require.resolve('@deepseek-ai/dsh/lib/bin.js')`，`defaultWorkspace` 回退 `process.cwd()`。**显式配置更清晰**——回退值依赖进程 cwd，非 web profile 下未必是你想要的。）

**3) 30 秒验证**：调 `plugin_list` → 期望返回三条来源分组（自研/官方/非官方）且 `count` 与列表长度一致；再 `plugin_inspect dsh-agent-plugin-manager` → 期望 `ok: true`、`status` 与运行时 loader 一致、`version` 为 `0.4.0`。

> 只读面永不抛：单个坏插件（缺 `package.json`、目录不可读）会被逐目录 `try/catch` 跳过，不影响整体返回。

## 自动更新（2026-11-24）

**默认只报告**：每 `updateIntervalMinutes` 分钟（默认 360）巡检一次第三方插件上游，把分档计数写进 `plugin-update-state.json` 与事件日志——**不动手**。为什么默认关自动执行：升级会改 profile 依赖、重装、重启 web，这是主人的决策，不该由定时器替他做。

三种用法：

1. **看**：`plugin_update_plan`（不动任何文件）→ 逐条给出「✓可自动 / !需确认 / ✗手工」与目标声明。
2. **升单个**（人的决策已做）：`plugin_update_apply { only: "dsh-ops" }`——允许 minor/major；sha pin / tarball / link 形态仍拒绝（无法安全改写）。
3. **全自动**：profile patch 里配 `updateAutoApply: true`，**改配置走预检重启生效**（`preflight_check` → `daemon_restart`）。开启后定时巡检自己挑「patch 级且声明可安全改写」的项执行；`updateAllowMinor` / `updateAllowMajor` 才放开更高档位，`updateDenylist` 永远优先。

**一次升级的硬判据**（缺一条就算失败）：

| 判据 | 失败后果 |
|---|---|
| `pnpm install` 退出 0 | 回滚 package.json + lockfile 并重装回旧版 |
| **装上的版本 == 目标版本** | 同上（pnpm 的 `minimumReleaseAge` 会「成功装旧版」——此时 install 成功不等于升到了目标） |
| 新组合**完整试运行**预检 PASS | 同上（组合变了，现有实例健康 ≠ 新组合可加载） |
| 回滚本身成功 | 否则报 `rollback-failed` 并给出人工恢复材料路径（**磁盘可能半装，必须人工**） |

有在飞分身时拒绝执行（升级后的重启会斩断它们，且不可恢复）。**来源不可机械改写的形态一律交人工**：`github:o/r#<sha>` / tarball `#<sha>` / `link:` / `file:` / 浮动 `latest`——猜一个 pin 写进去等于静默改变安装来源。

## 配置

`Config` schema（`src/index.ts`，默认值逐字取自源码）：

| 项 | 默认 | 说明 |
|----|------|------|
| `dshHome` | `process.env.DSH_HOME ?? ''` | DSH 主目录——哨兵、事件日志、预检记录、失败报告的落点 |
| `selfPluginsDir` | `''` → `${dshHome}/self-plugins` | 自研插件根（档案库扫描源） |
| `profilesDir` | `''` → `${dshHome}/profiles` | profile 根（`cordis.patch.yml` + `package.json` 落点） |
| `bin` | `''` → `require.resolve('@deepseek-ai/dsh/lib/bin.js')` | 试运行预检入口 |
| `mainSessionId` | `''` | 哨兵里的唤醒目标；**留空 = 追踪最新活跃主体会话**（`delegationDepth === 0` 且最后事件时间最大者）——推荐留空 |
| `defaultWorkspace` | `''` → `process.cwd()` | 工作区（写入哨兵 + 闸门 workspace 比对） |
| `registryFile` | `''` | **死配置**：声明与默认值存在，全仓库无读取点（见「未支持项」） |
| `installTimeoutMs` | `600000` | `pnpm install` 超时（超时 → kill + 标 `[timeout]` + 回滚） |
| `updateIntervalMinutes` | `360` | 自动更新的定时巡检间隔（分钟）；`0` = 关定时器（工具仍可手动调用）。**定时巡检默认只报告，不动手** |
| `updateAutoApply` | `false` | 自动执行总开关。**默认关**：升级会改依赖 + 重装 + 重启 web，这是主人的决策，不该由定时器替他做。开启后仍只升策略放行的档位，失败自动回滚 |
| `updateAllowMinor` | `false` | 允许自动升 minor（默认只自动升 patch） |
| `updateAllowMajor` | `false` | 允许自动升 major（需与 `updateAllowMinor` 同时为 true） |
| `updateAllowlist` | `''` | 自动更新白名单（逗号分隔；空 = 不限） |
| `updateDenylist` | `''` | 自动更新黑名单（逗号分隔；**优先级最高**，名单内永不自动） |

## 落盘与自证（出问题时先看这里）

本插件有**四处落盘产物**，全部在 `${DSH_HOME}/` 下（或 profile 目录内）：

| 产物 | 写入时机 | 内容 |
|------|---------|------|
| `.plugin-manager-events.log` | 每次生命周期操作、每次重启 | 一行一事件：`[ISO 时刻] 消息`。并**行实例协调**的判据来源（动共享资产前先看它，AGENTS §5.14） |
| `.preflight-invoked.json` | 每次 `preflight_check` | `{ at, atMs, workspace, sessionId, pass, mode, caller{ sessionId, isMain, hasAgent, cwd } }`——`caller` 是**真实调用者**（来自 `exec.agent`），`sessionId` 是历史遗留字段（= 活跃会话，**不是**调用者，排查看 `caller`） |
| `.hot-reload-flag` | 每次操作成功 / `daemon_restart` | 哨兵：JSON `{ workspace, sessionId, note }`——写入即请求 watch 执行「预检 → kill+重启 → 唤醒 → 清哨兵」。**本插件只写哨兵，不自己 kill/拉起进程** |
| `preflight-fail-report.json` | **仅预检 FAIL 时** | 预检失败明细报告（`src/profile.ts`） |
| `plugin-update-state.json` | 每次巡检 / 每次升级后 | 自动更新状态：`{ v, lastCheckAt, lastCheck{counts, rows, coverage}, lastAutoAt, lastAutoSummary, history[] }`。**原子写**（temp + rename）；读到坏 JSON / 版本不符一律当空状态（不猜字段） |
| `<profileDir>/package.json.dsh-update-bak-<ts>`、`pnpm-lock.yaml.dsh-update-bak-<ts>` | 每次升级前 | 升级回滚材料。成功即删；失败保留（`rollback-failed` 时是人工恢复的唯一依据） |

另有两类**回滚副本**（`profile.ts`，每次写前必留）：`<profileDir>/cordis.patch.yml.bak-<ISO 时间戳>`、`<profileDir>/package.json.bak-<ISO 时间戳>`。

**事件日志的阶段枚举**（`grep` 可分辨「走到哪一拍」）：

| 事件行形态 | 含义 |
|-----------|------|
| `哨兵已写: <file> \| <note>` | 该次操作走到最后一拍（预检已过、哨兵已落） |
| `<挂载\|启动\|停用\|卸载\|配置更新> … 完成` | 主流程成功收尾 |
| `预检失败已回滚: <name>` / `启停预检失败已回滚` / `卸载预检失败已回滚` | **断在预检段**，文件已还原、未写哨兵 |
| `daemon_restart 门控证据：… 结论=放行/拒绝(原因) · 调用者比对：…` | 重启闸门的裁决证据行（谁按的按钮、为什么放行/拒绝） |
| `创建插件 <name> @ <dir>` | 脚手架生成 |

**一条命令答五问**：

```bash
tail -3 "${DSH_HOME}/.plugin-manager-events.log"      # ③④ 主证据（阶段 + 结果）
cat    "${DSH_HOME}/.preflight-invoked.json"          # ② 真实调用者  ③ 预检 pass/mode
ls -l  "${DSH_HOME}/.hot-reload-flag"                 # 是否已请求重启（在 = 已请求）
stat -c '%y' self-plugins/dsh-agent-plugin-manager/lib/index.js   # ① 本插件构建时刻
# ① 跑的是哪个构建 → 轨迹**无 build 字段**（缺口）；只能 lib/index.js 的 mtime vs web 进程启动时刻 对照
# ② 谁发起 / 调了什么 → `.preflight-invoked.json` 的 caller{cwd,isMain,hasAgent} + 事件行的操作名与插件名
# ③ 断在哪一段     → 事件行阶段枚举：有「哨兵已写」= 走完；只有「…已回滚」= 断在预检；什么都没有 = 断在更早（入参/插件不存在/profile 不存在）
# ④ 结果质量       → 该次操作的收尾行（`完成` / `已回滚` / `门控证据 … 结论=`）+ 预检的 `pass`
# ⑤ 耗时与预算     → **未落盘**（缺口）：事件行只有 ISO 时刻，无 durationMs；`installTimeoutMs=600000` 是配置预算、不是实测值
```

**行为级验证**（无需读文件）：`plugin_list` 能返回分组列表 ⇒ 档案库活着；`preflight_check {mode:'quick'}` 后 `.preflight-invoked.json` 的 `atMs` **前进** ⇒ 「我的调用真的落了盘」（改动前后各读一次，前进为准）。

隐私与容错：事件日志与证据行走 `appendLineSafe`（**吞错返回 bool，绝不抛**）——写盘失败不阻断挂载/启停/重启这类主流程。

## 生效判据与回退

**生效判据**（三选一，按可靠性排序）：

1. **行为级（最直接）**：本会话工具列表里 17 个工具齐（含 `tool_find`/`preflight_check`/`daemon_restart`/`plugin_update_apply`）；`plugin_inspect dsh-agent-plugin-manager` 返回 `status: mounted`、`version: 0.4.0`。
2. **证据级**：调 `preflight_check {mode:'quick'}` 前后各 `cat` 一次 `${DSH_HOME}/.preflight-invoked.json`，`atMs` **前进** ⇒ 当前进程在跑本插件（不是「文件里有过记录」）。
3. **进程级**：`self-plugins/dsh-agent-plugin-manager/lib/index.js` 的 mtime **≤** web 进程启动时刻，且 `src/` 不新于 `lib/`（源码改了没构建 = 跑的还是旧产物）。

> ⚠ **重新构建 ≠ 生效**：产物 mtime 新只证明「构建过」，**进程启动时间晚于产物 mtime 才算「在跑它」**（AGENTS §5.11 §6）。本插件自己就用这个口径：`hasUnverifiedBuilds()` 发现任一 `self-plugins/*/lib/index.js` **或 profile 的 `cordis.patch.yml` / `package.json`** 比本进程启动晚 → 强制**完整试运行**（约数十秒）；毫秒级返回 = 短路（走了「现有实例健康」），数十秒 = 真试运行。
> 📌 **2026-10-19 扩面（`agent-preset/invalid` 事故驱动）**：候选加入**组合面文件**——「只改 patch/preset 声明、不重建任何插件」的那种形状原先会走短路，**新 preset 行从未被试运行验证过**。刻意**不含** `cordis.yml`：它由启动过程自己物化写出（实测写入晚于进程启动）⇒ 纳入即恒假阳性。
> 📌 **试运行预设探针（同日新增）**：预检试运行实例（`DSH_PREFLIGHT_TRIAL=1`）里，本插件在 apply 后问一次 `agentPresets.list()`，把结果以一行 `[preflight-preset-probe] {json}` 打到 stdout，供 `dsh-agent-preflight` 的 `presets` 判据解析。**为什么**：预设激活失败**不影响 web 启动**，只在**新建会话**时抛 `agent-preset/invalid`——「能启动」≠「能建会话」。短路/quick 模式下 `preflight_check` 会把**本进程**的注册表诊断作为 `livePresetProbe` 传下去（来源标注「当前进程组合」）。
> ℹ️ 探针**首次真实运行**即抓出一处真缺陷：`worker-base` 预设四行缺必填 config ⇒ 该预设整体 broken（任何用它的新建会话必报 `agent-preset/invalid`）。已修；详见 `dsh-agent-preflight/docs/semantic.md` 验收 A18/A19。
>
> 另注意：`npm test` 脚本**不含构建步骤**，改完源码务必先 `npm run build`——`tests/*.test.mjs` 是从 `../lib/*.js` 导入的。
>
> 日志旁证（`dsh-agent-plugin-manager 就绪`、闸门证据行的 logger 副本）走宿主 logger，**不落盘**；持久证据只有上面那张表里的文件。

**回退**（三档）：

- **源码级**：`git -C self-plugins/dsh-agent-plugin-manager revert <commit>`（或 `git checkout -- src/` 丢弃未提交改动）→ `npm run build` → `preflight_check` → 重启；
- **组合级**：profile patch 给 `agent-plugin-manager` 行加 `disabled: true`（或删除该行）→ 该行工具全部消失、档案库不再可查（**注意**：`preflight_check`/`daemon_restart` 也随之消失，重启闸门失效——此时只剩纪律兜底）；
- **运行期**：单次操作**失败即已自动回滚**（patch + `package.json` 都还原自 `.bak-<ts>`，且**不写哨兵**），手工回退用最新的 `cordis.patch.yml.bak-*` + `package.json.bak-*` 覆盖回去。本插件自身**无持久业务状态**，事件日志/预检记录可随时删除，删掉不影响功能。

回退后用同一套判据复验（工具面数量 / `atMs` 是否仍前进 / `versions` 是否退回）。

## 测试

```bash
npm run build && npm test     # test = node --test "tests/*.test.mjs" "test/*.test.mjs"
```

**215 例离线测试，全部 pass**（实跑 2026-10-19：`# tests 215 / # pass 215 / # fail 0` —— 15 个 `tests/` 文件 **187** 例 + 2 个 `test/` 文件 **28** 例，逐文件复算与总数相等）。测试**从 `../lib/*.js` 导入**（与运行时同源），所以脚本本身不含 `tsc`——改源码后必须先 `npm run build`，否则跑的是旧产物（假绿陷阱）。

下表列**契约性代表文件**（逐文件例数以 `npm test` 实跑输出为准）：

| 文件 | 例数 | 覆盖 |
|------|------|------|
| `tests/ops-logic.test.mjs` | 43 | 纯决策逻辑：档案过滤、插件名校验、loader 快照映射、活跃会话挑选、列表渲染、脚手架生成（含空描述/无 `dsh-` 前缀的保守占位）、**工具发现**（匹配分档 · 空 query 概览 · 2 个尸体样本 · 渲染层截断且数据层保真）、**预检逐项读数**（`preflightCheckLines`：全绿必须逐项列出 · 先红后绿 · 截断标原长 · 空值显式披露 · 工具必须接同一份纯函数且 PASS 分支拼 note） |
| `test/preflight-gate.test.mjs` | 14 | **重启闸门**：`decidePreflightGate` 四条判据（未调用 / 预检未过 / 记录不可读 / 时间早于进程启动）+ 调用者提取与比对文案 |
| `test/registry.test.mjs` | 14 | 档案库：`parsePatchRows`（行解析）、`extractTools`、`isBuilt`、`patchInsert/patchSetDisabled/patchSetConfig/patchRemove` 行编辑、`packageAddLinkDep/packageRemoveDep`、`buildRegistry` 对账 |
| `tests/registry-deps.test.mjs` | 5 | **第三方盘点（§5.23）**：`classifyDependency` 七档（自研 link / 本地 link / 官方 / git pin / tarball / registry / `file:`）、`redactSpec` 脱敏（pin 保留）、`scanThirdParty` 夹具（git-pin 带 `dsh.profile.bundles` ⇒ `bundle=true` 且 `mounted`；registry 未安装 ⇒ `unmounted`、版本留空）、**尸体测试**（profiles 路径不存在 → 空列表不抛） |
| `tests/third-party-refusal.test.mjs` | 4 | **第三方生命周期拦截（§5.23）**：拒绝文案含名/pin/profile + 两条指路（改 pin、`dsh plugin add/remove`）+ §5.23 依据；`bundle=false` 时不编造 bundle 说明；五个动作（挂载/卸载/启动/停用/配置）动词各异 |
| `tests/event-log.test.mjs` | 4 | 事件日志薄壳：行格式、**尸体测试**（不可写路径 → 返回 `false` 且**不抛**） |

**其余文件**（2026-10-19 实测例数）：`mcp-check` 21 · `update-check` 16 · `scaffold-peer` 15 · `mcp-io` 14 · `update-io` 11 · `inflight-subagents` 10 · `inflight-session-dirs` 10 · `drift` 13 · `purge-logic` 8 · `redact-config` 7 · `patch-js-tag` 6 ⇒ 合计 131；上表 84 ⇒ **131 + 84 = 215** ✓

**无需网络、无需真实外部依赖**（`pnpm`、`dsh` bin、真实 profile 在测试中都不触碰；临时目录用 `mkdtempSync`）。

**未覆盖**（诚实声明）：挂载/卸载/启停/`daemon_restart` 的**端到端**路径（真改 profile → 真预检 → 真回滚 → 真写哨兵）没有自动化测试——那会触发真实重启；`registry.ts` 的官方 bundles 分支仍无夹具（**第三方四形态已覆盖**，见上表）。对应缺口见 [`docs/semantic.md`](docs/semantic.md) §10 U4/U6。

## 设计要点

- **不变量 I1 改前必备份**：每次 `cordis.patch.yml` / `package.json` 修改先落 `.bak-<ISO 时间戳>`；目录里没有对应 `.bak-*` 的写入即视为不合规。
- **不变量 I2 预检失败必回滚且不写哨兵**：`preflight().pass === false` → 还原**全部**已改文件并返回 `ok:false`，`triggerReload` 不得被调用。**组合永远回不到坏状态，进程也永远不会带着坏组合重启**——这是本插件最核心的约束。
- **不变量 I3 挂载状态以 loader 为权威**：`plugin_list` 的 `status` 与 `ctx.loader.entries()` 一致（`alignWithLoader`）；静态快照（`data/system-state.json`）只作补充。历史事故：陈旧快照把已归一的插件仍标 `mounted`。
- **不变量 I4 重启走进程级闸门**：`daemon_restart` 的判据是「**本 web 进程启动后**是否调用过 `preflight_check` 且最近一次 `pass === true`」——**不比对 sessionId**（设计如此，§5.11 §3）；`.preflight-invoked.json` 不可读/坏 JSON 时 **fail-closed 拒绝**。`sessionId` 字段是历史遗留，真实调用者记在 `caller`，门控**不用它**做判断，只作证据留痕。
- **不变量 I5 卸载保留数据**：`plugin_unmount` 只移除 patch 行与 link 依赖，**不删插件目录**。
- **第三方按「安装形态」枚举，不按某一种形态写死**（§5.23，2026-09-14 修）：第三方档认五种落点——`link:`（本地 clone）、`git pin`（`github:owner/repo#ref`）、codeload `tarball`、registry 版本号、`file:`；档案额外带 `bundle`（列在 profile 的 `dsh.profile.bundles` ⇒ **自述式挂载**，不由 patch 行挂）与 `spec`（含 pin，升级/回退唯一指纹，落盘前经 `redactSpec` 脱敏）。
  **历史缺陷**：原实现是 `if (!spec.startsWith('link:')) continue`——只认本地 clone 形态，于是 `github:…#commit` 这种依赖**整条被跳过**；主人新装的第三方插件在 `plugin_list --source third-party` 里查无此人（实测返回空）。教训：**盘点器跟着「包管理器形态」演化，而不是跟着某次实现的假设**。
- **第三方不走本工具的生命周期（§5.23）**：`plugin_mount` / `plugin_unmount` / `plugin_start` / `plugin_stop` / `plugin_configure` 对第三方**一律显式拒绝**，并给出指路（改 profile 依赖 pin 或官方 `dsh plugin --profile <p> add/remove`）。
  **理由**：本工具的生命周期原语是「写 `link:` 依赖 + 插 patch 行」——只对自研成立；第三方是 profile 依赖 + 包自带 `dsh.bundle.patch`（自述式挂载），用自研路径操作它会写出**错误的依赖形态与多余 patch 行**。
  **教训**：「工具能看见某资源」≠「工具的操作语义对它有定义」——**可见性补完必须立刻问一句「那我的写操作对它意味着什么」**。
- **不变量 I6 只读面永不抛**：`plugin_list`/`plugin_inspect` 对坏包、缺失目录逐目录 `try/catch` 跳过并继续；`loadSystemState`/`loadOfficialCatalog` 读不到返回 `{}`/`[]`。
- **`pnpm install --package-import-method=copy`**：copy 导入方式绕开 Windows 上 link/rename 的 EPERM（`spawn(..., { shell: true })`）。
- **预检本体零重复实现**：`profile.ts:preflight()` 是 `dsh-agent-preflight` 的 `runPreflightCore` 薄封装，预算 `preflightReadyMs = 90000`（为 48 插件组合实测约 40s 留 2.25x 余量）。
- **并行实例协调的判据**：`.plugin-manager-events.log` 由 `event-log.ts:appendLineSafe` 写入（吞错返回 bool）——**事件行失败绝不阻断主流程**，但它是「另一个我是否正在部署」的唯一线索。
- **反定位**（本文不管什么）：不管**进程**生命周期（kill/spawn/保活归 `dsh-agent-guardian`/`dsh-agent-sentinel`，本插件只写哨兵）；不管**预检实现**（归 `dsh-agent-preflight`）；不管语义文档注册（归 `dsh-semantic-docs`）；**不是**沙箱、不是权限边界；**不是** npm 包管理器。

**未支持项 / 已知缺口**（不吹）：

| 项 | 状态 |
|----|------|
| `registryFile` 配置项 | **死配置**——声明 + 默认值存在，全仓库无读取点 |
| 自证轨迹的 `build` 字段（五问①） | **缺**——事件日志无「跑的是哪个构建」自报，只能靠 mtime 对照 |
| 自证轨迹的耗时字段（五问⑤） | **缺**——事件行只有 ISO 时刻，无 `durationMs`/预算字段 |
| 端到端自动化测试 | **缺**——真改 profile → 真预检 → 真回滚链路无夹具 |
| 调用者鉴权 | **无**——有权限的调用方即可操作；保护来自备份 + 回滚 + 预检门控 + 上层裁决包 |
| `plugin_unmount` 名称 | 与 `plugin_remove` 同义（工具名如此，描述里已注明）；数据目录不含在内 |

## 相关文档

| 文档 | 内容 |
|------|------|
| [`docs/semantic.md`](docs/semantic.md) | **权威契约**：定位与反定位、术语表、概念模型与 6 条不变量、契约（配置实际使用列 + 10 工具 + 调用点清单）、边界与信任、与既有机制的关系、可证伪验收清单（A1–A9）、实现关系、实践修订记录、未决问题 U1–U5 |
| [alice-digital-life](https://github.com/jonah791/alice-digital-life) | 本插件所属生态的中心索引（全部自研插件） |
| 技能 `plugin-workflow` | 插件全生命周期编排（检查 → 升级 → 测试 → 命名 → 发布 → 回退） |
| 技能 `plugin-maintainability` / `dsh-plugin-development` | 机制自证与可维护性工程、DSH 插件开发方法论 |

## License

PolyForm Noncommercial License 1.0.0 © jonah791

---

本插件属于我的数字生命爱丽丝（[alice-digital-life](https://github.com/jonah791/alice-digital-life)）的 DSH 自研插件生态——**50 个插件**按生命/认知/感知/行动/通信/治理/呈现七层组织。
