# Herald v2 架构设计与六阶段实施计划（经三厂商对抗审查加固版 · Rev 3）

本文档定义 `herald` v2 作为 Unix 分层子代理调度平台的终态架构、领域类型契约、模块整合清单与可验证实施检查表。本版（Rev 3）已融合 `openai-codex/gpt-6.3-astra`（high）、`antigravity/claude-opus-5-5`（medium）与 `antigravity/gemini-4-neon`（high）三席跨家族独立对抗审查（`pstack-interrogate`）针对 `src/*.ts` 与 Pi SDK `1.10.0` 源码实证发现的全部关键修正。

## 1. 实测基线与问题根因

基于本地 `~/.pi/agent/herald-runs/`（26 个父会话、198 个批次、309 次子代理运行、22,721 次子代理工具调用）与 `~/.pi/agent/sessions/`（52 个父会话记录、649 次父级 `herald*` 调用）的只读遥测审计：

1. 启动开销并非瓶颈：`admittedAt -> startedAt` 中位数为 54 ms，`target.createdMs` 到子会话落盘中位数为 275 ms，子 Pi 启动到首次工具调用中位数为 1,273 ms；单次运行中位总耗时 286.9 s 由上游模型推理与测试执行主导。
2. 编排层摩擦占父级调用的 44.5%（289 / 649）：
   - `herald_wait` 超时轮询空转 140 次（占 211 次等待的 66.4%，单会话最高 97 次）。
   - `herald_manage` 的 `result` 二次拉取 117 次（占 206 次管理调用的 56.8%），根因是 `src/parent.ts:321-325` 对批次与 `wait` 返回硬编码了单条 4 KiB / 100 行截断上限（单条 `result` 调用虽用全局 50 KiB 预算，但每次截断都迫使多走一轮工具往返并引发同回合重复 `<pi-steering>` 推送竞态）。
   - 13 次运行失败 100% 为准入前校验拒绝（0 次运行时崩溃），包括同组读写锁拒绝、重复传入一致 `resume` 元数据被拒、`workGoal` 二次微调被拒。
   - 11 次 `claude-opus-5-5` 运行（占 44 次的 25.0%）因第三方配额耗尽在 0 工具启动下直接退出，缺少跨会话持久冷却与预设回退。
   - 8 次 `herald_manage` 参数报错（4 次 `agent` 与 `workId` 字段互斥、3 次 `jj` 工作树执行 `save` 失败、1 次分支句柄未命中）。
3. 架构双轨割裂：
   - 隔离代码变更同时存在 6 套重叠机制（`worktree` `changes.patch`、`checkpoint`、`fromWorktree`、`revision v:...`、`writeback p:...`、`joint` + `repair`），导致 59.6%（208 / 349）的任务绕过插件在外部手工执行 `git worktree add`。
   - 只读主目录与禁止执行 shell 被硬编码绑定（`src/config.ts:64,212-238`、`src/manager-admission.ts:586-588`），导致对抗性审查（如 `pstack-interrogate`）无法在一次性副本内运行复现测试，且 `researcher` 传入 `read` scope 会被误剥夺 `pi-web-access` 与 `codemode`，不传则被 `src/work.ts` 误判为 `isWriter`。
   - 缺少内置有效角色目录，新用户无 `~/.pi/agent/herald/config.json` 时可用角色数为 0，维护者需手工维护 193 行 JSON 与 9 个提示词文件，并在 94.8%（293 / 309）的任务文本首行手工粘贴 `worker.md` 契约。

## 2. 三层 Unix 架构准则与减法账本

### 2.1 分层铁律

1. Layer 0（无策略微内核管道层 Plumbing）：仅负责进程生命周期、文件系统快照与合成、同步等待与信号、配额熔断、以及项目授信与落盘门控。内核不在 `solo` 隐藏派发工具，不按角色名锁死 `resume`，不把工作流拓扑写进准入锁。所有工具均声明 TypeBox `outputSchema` 并在 `AgentToolResult.structuredContent` 中返回强类型 `{ ok: boolean, ... }` 判别联合对象（同时保留 `content` 供模型阅读、`details` 供 TUI 与收据对账）。
2. Layer 1（无特权标准库与角色目录层 Built-in Porcelain）：包含 `project > user > bundled` 三层 `.md/.yml` 声明式角色目录与 4 个内置组装算子（`race`、`panel`、`stage`、`relay`）。全部基于 Layer 0 公开接口实现，禁止拥有私有状态后门。
3. Layer 2（外壳与自由编排层 Shell / Skills / External）：
   - 外部编排器（`pi-pstack`、`pi-orchestrator`）、原生 `/herald` 交互用户与自定义 `SKILL.md` 共用同一套 Layer 0 与 Layer 1 原语。
   - `codemode` 编排边界约束（重要 SDK 实证约束）：Pi 1.10.0 全局最多允许 2 个并发 `codemode` QuickJS worker（等待超 60 s 即报错，`docs/codemode.md:252`）。因此长时间阻塞等待必须走顶层直接工具调用（`herald` 前台模式或直接调用 `herald_ctl({ action: "wait" })`，零 QuickJS worker 占用）；`codemode` 专用于毫秒级非阻塞批处理（`background: true` 并发派发、消费已结束运行的 `structuredContent` 与 `reportPath` 批量归并过滤、`combine`、`diff`、`query`）。

### 2.2 移除与整合清单

1. 合并 6 套隔离机制为单一增量/引用固定快照 `SnapId`（`s:<24-hex>`）：移除 `src/checkpoint.ts`、`src/joint.ts`、`src/repair.ts`，废弃手工 `/herald revision save` 与手抄 `v:...`/`p:...` 双句柄，同时将 `grant.ts`、`detached.ts`、`peer.ts`（`shareChanges`）、`recover.ts`、`emacs.ts` 同步迁移至 `SnapId`（兼容读取历史 `v:...` 记录）。
2. 移除 `src/strategy.ts`：策略回归 Pi 原生 `SKILL.md`、`prompts/*.md` 与内置组装算子；`src/config.ts` 在过渡期对旧 `config.json` 中的 `profiles`/`strategy`/`strategies` 字段保持容忍并发出软提示，防止升级瞬间启动崩溃。
3. 拆分 `herald_manage` 为进程控制 `herald_ctl`（含 `reply`/`deny` 阻塞终端交互）与空间代数 `herald_space`（含 `status`/`reconcile` 与 `check_main`），并将 `herald_ctl`、`herald_space` 加入 `src/config.ts:57` 的 `NESTED_DELEGATION_TOOLS` 与 `--exclude-tools`，彻底封死子进程嵌套越权调用。

## 3. 核心领域类型与安全边界契约

### 3.1 品牌化标识与四模式能力矩阵（`src/types.ts`）

注：`read`、`artifact`、`verify`、`write` 构成四模式能力矩阵（`artifact` 可落盘受控宿主机产物但无 `bash`；`verify` 可在一次性副本跑 `bash` 但非 OS 沙箱），在 `resume` 或角色覆盖时严禁跨模式静默提权。

```ts
export type RunId = string & { readonly __brand: "RunId" };
export type AgentId = string & { readonly __brand: "AgentId" };
export type SnapId = `s:${string}`;
export type DeliverOpId = `op:${string}`;
export type GroupId = string & { readonly __brand: "GroupId" };
export type DetachId = `d:${string}`;

export type ExplicitTargetRef =
  | SnapId
  | DeliverOpId
  | DetachId
  | `run:${string}`
  | `agent:${string}`
  | `group:${string}`;

// 裸字符串按动作域解析；若同时命中同名 agent 与 group 则 fail-closed 报错要求加前缀
export type TargetRef = ExplicitTargetRef | string;

export type TaskAuthority = "read" | "artifact" | "verify" | "write";

export interface ArtifactRecord {
  name: string;
  path: string;
  bytes: number;
  lines?: number;                       // 文本产物记录行数，二进制产物（如 .sqlite/.cpuprofile/.png）省略
  binary?: boolean;
  sha256: string;
}

export type SpaceSource =
  | "shared"
  | "ephemeral"
  | "worktree"
  | { from: TargetRef }                 // 从已有 SnapId 或前序 run 派生
  | { gitRef: string }                  // 从指定分支/提交（如 "main" 或 cloud_base_branch）检出
  | { snaps: readonly SnapId[] };       // 只读交叉裁判同时挂载多份候选快照对比

export type ExecutionEnv =
  | {
      authority: "read";
      space: "shared" | { from: TargetRef } | { snaps: readonly SnapId[] };
      review?: { target?: TargetRef };
    }
  | {
      authority: "artifact";
      space: "shared" | { from: TargetRef } | { snaps: readonly SnapId[] };
      outputs: readonly string[];
    }
  | {
      authority: "verify";
      space: "ephemeral" | { from: TargetRef } | { gitRef: string };
      outputs?: readonly string[];
    }
  | {
      authority: "write";
      space: "shared" | "worktree" | { from: TargetRef } | { gitRef: string };
      checks?: readonly string[];
      outputs?: readonly string[];
    };
```

### 3.2 四模式安全不变量与分阶段原子产物发布（防 TOCTOU 与跨进程冲突）

1. `authority: "read"`：
   - 绝对零项目与宿主机写入（禁止传 `outputs`，禁止 `bash`、`write`、`edit` 与 `handoff`），可在未授信项目运行。
   - 保留角色声明的只读检索与调研工具（`group:read`、`fffind`/`ffgrep`、`load_skill`、`package:pi-web-access`、MCP 只读资源）及受 `pi.on("tool_call")` 嵌套钩子强校验的只读 `codemode`（已由 Pi 1.10.0 `agent-session.js:456-480` 实证嵌套调用必触发 `tool_call`；注意 `codemode` 自身临时缓存落盘在系统 `$TMPDIR`，不触碰项目树）。
   - 开启 `review` 时校验 `space` 与 `review.target` 一致，全仓摘要采样期间锁定重叠写操作。
2. `authority: "artifact"`（传入 `outputs` 且省略 `authority` 时自动推导）：
   - 必须 `ctx.isProjectTrusted()`，禁止 `bash` 与 `handoff`。
   - 为彻底根除扩展钩子顺序篡改（`runner.js:972-987`）、内置 `write` 的符号链接 TOCTOU 竞态、跨 OS 子进程抢锁以及半截崩溃脏文件：在子进程中通过 `--exclude-tools write,edit,bash` 彻底禁用内置 `write/edit`，仅提供子进程专属工具 `herald_artifact({ path, content | sourcePath, mode?: "overwrite" | "append" | "copy" })`。
   - 子进程运行期所有产物仅写入私有暂存区 `runs/<runId>/staged-outputs/<relPath>`（经扩展后的 `safe-path` 校验：拦截 `..`、`.git`、`.jj`、`.env` 及私钥路径，允许普通点目录或安全文件名）。
   - 仅当子进程确认成功退出后，由父进程单点协调器对目标 `outputs` 路径逐级执行 `lstat`（任何一级为符号链接即拒绝，防软链逃逸）并检查父进程级 `OutputFileClaims`：若同批次兄弟任务声明了同一目录但产出不同文件名则 100% 并发原子 `rename/copy` 发布；若发生同名文件碰撞或任务失败，保留在 `runs/<runId>/staged-outputs/` 隔离区并在 `RunReceipt` 明确报错，绝不静默覆盖或弄脏主工作区及在途 `reviewProof`。
3. `authority: "verify"`：
   - 必须 `ctx.isProjectTrusted()`，禁止 `handoff` 与 `resume`。诚实定义为“在一次性链接检出副本中的授信命令执行”（非 OS 内核沙箱，`bash` 拥有当前用户权限，首次或未获 `grant` 时遵循授信门控）。
   - 默认捕获当前主目录含未提交改动的脏基线（满足 `pstack-interrogate` 要求），也可传 `gitRef` 指定分支基线；通过 `worktree.ts` 创建独立检出并挂载只读/常规 `copyFiles`、`symlinkDirs`（如 `node_modules`、`.venv`）及可选 `setup`，确保 `bun test` / `tsc` / `pytest` 依赖完整可用。
   - 在调度器与工作台视图中标记为活跃执行（不隐瞒可能得自 `bash` 的外部影响），准入前写 `ephemeral: true`；退出确认后先安全 `unlink` 全部 `symlinkDirs` 软链再递归销毁副本（绝不跟随软链删主目录 `node_modules`），永不生成可合入的 `SnapId`。若声明了 `outputs`，同样经 `staged-outputs` 在销毁前由父进程原子导出（支持文本与二进制性能火焰图/数据库产物）。
4. `authority: "write"`：
   - 必须 `ctx.isProjectTrusted()`；`space: "worktree"`（或 `{ from }` / `{ gitRef }`）运行在确定性路径 `workspaces/<agentId>`，结算自动生成 `SnapId`。

### 3.3 增量引用固定型 `SnapId` 引擎与 `K=2` 安全驱逐协议（突破 2,048 文件上限）

针对 `git-cas.ts` 原全树打包 2,048 文件 / 32 MiB 上限在大型单仓（如 `inai-mono`）会崩溃的缺陷，`SnapManifestV1` 升级为「底层 Git 对象库引用固定 + 散落/跨会话增量包」双模架构：

1. O(变更文件) 结算封包：
   - 对单仓/多仓 Git 及 colocated `jj` 成员：直接复用宿主机底层 `.git/objects` 固定 `refs/herald/snaps/<snapId>/<member>` 的 `baseCommit/baseTree` 与 `resultCommit/resultTree`（支持 10 万+ 文件大仓、受控跟踪软链与 submodule，结算耗时 < 50 ms，无 2,048 文件或 32 MiB 全树限制）。
   - 对仓外 `:loose` 散落文件或纯非 colocated `jj` 成员：仅对变更文件与基线清单在 `git-cas.ts` 中构建增量对象包；仅在跨机导出或 `detached` 跨仓归档时按需打包增量 `git pack-objects`。
   - 即使运行无文件修改（`empty`），也记录 `baseTree === resultTree` 的基线 `SnapId`，保证后续冷 `resume` 拥有精确起点。
2. `K=2` 热检出缓存与冷重建契约：
   - 提交顺序铁律：必须先将 `SnapManifestV1` 原子落盘校验并持久化写入 `runs/<runId>/state.json`，之后才允许将该工作树纳入 `K=2` LRU 可驱逐池。
   - 不可驱逐钉住集（Pinned Set）：正在运行的任务、活跃只读消费者、`exit-unconfirmed` 任务、捕获失败需人工挽救的检出、以及 `handoff -w`（`outlive_parent: true`）存活终端的工作树严禁被 LRU 或父会话关闭驱逐；`handoff -w` 终端退出后在下次 `/herald` 查看或 `deliver` 时惰性封包为 `SnapId`。
   - 冷重建契约：当已被驱逐的 `agentId` 收到 `resume` 或 `{ from: snapId }` 时，在原确定性路径 `workspaces/<agentId>` 从固定 ref 重新检出工作树并重新应用 `copyFiles`、`symlinkDirs` 与可选 `setup`（在 `RunReceipt` 标注 `reconstructedCheckout: true`，明确告知未跟踪的临时构建缓存已重置）；`hc-emacs` 查看已驱逐快照差异时按需从 `SnapId` 生成缓存 `.diff` 文件供 `emacs.ts` 打开。

### 3.4 全场景 `deliver` 落盘引擎、大差异审阅与 `DeliverOpId` 崩溃恢复

1. 默认三路合并与精确模式并存：
   - `deliver` 默认采用 `mode: "merge"`（基于 `SnapId` 的 `baseTree`、`resultTree` 与当前主目录状态做内存三路合并预检，只要与主目录后续编辑无冲突即可顺滑合入，解决合入 A 后 B 立即失效的问题）；可选 `mode: "exact"` 要求主目录与 `baseTree` 完全一致。
   - 完整支持普通 Git 仓、linked Git worktree（通过 `--git-common-dir` 与当前 worktree 索引分离校验）、colocated `jj`（观测 `@` change/commit 与 opId，不调用会隐式刷索引的 `jj status`）、纯 `jj` 与多仓 + 散落文件。若仅选择了部分 `paths/hunks`，明确标注该部分合并结果未经原整树 `checks/review` 覆盖。
2. 超过 48 KiB / 1,900 行大重构的安全确认：
   - 不再像 v1 `writeback.ts:58` 那样直接拒绝落盘；当转义后完整净差异超过 TUI 单屏安全上限时，自动将完整净差异落盘到私有只读文件（在 `hc-emacs` 可用时支持一键打开审阅），并在 TUI 确认框（默认焦点 `Cancel`）中完整列出全部变更文件路径、增删行数、SHA-256 摘要与分页差异浏览视图。
3. 独立 v2 写回账本与自治预提名：
   - 使用独立新账本 `deliveries-v2.sqlite`（主键为 `DeliverOpId` `op:<24-hex>`，锁定所有涉及的物理成员仓根路径），启动时同时只读检查旧 `.writebacks/ledger.sqlite` 是否存在未决的 `armed/uncertain` 锁，彻底避免向 v1 严格 `^v:` schema 写入 `s:` 导致账本损坏。
   - `herald_space` 提供 `status` 与 `reconcile` 动作处理中断的 `op:...`；非交互模式（print/RPC/detached/planning）调用 `deliver` 显式拒绝写回；在有效 `grant` 或 `detached` 模式下支持 `stage` 动作将验证通过的 `SnapId` 标记为该 `group` 的待确认候选（不弹 TUI 阻塞框），待人类回到交互式 TUI 后一键审阅 `deliver`。

## 4. 三大微内核工具、双层报告与 8+1 命令集

### 4.1 三大工具契约（全部输出 `structuredContent`）

1. `herald`（进程派发与拓扑展开）：
   - 支持 `tasks[]`（含 `authority: "read" | "artifact" | "verify" | "write"`、`outputs`、`space`、`from`、`gitRef`、`snaps`、`resume`、`fork`、`handoff`、`split`、`topology: { kind: "race" | "panel", seats }`、`checks`、`after`、`peers`、`group`、`goal`、`preset`、`model`、`thinking`、`tier`、`diversity`）与 `background?: boolean`。
   - `group` 自动记录拓扑类型（`"partition"` vs `"race"`），防止后续 `/herald stage` 误将互斥竞速分支强行合并。
2. `herald_ctl`（控制、同步、阻塞交互与分支契约）：
   - 动作：`wait`（事件驱动阻塞，遇到任一目标进入 `status === "blocked"` 立即提前唤醒返回提示，防止死锁）、`query`（`status | result | transcript | group | peers | compare`，其中 `compare` 保留 `blind` 与 `includeDiff`）、`steer`、`reply`（向实时 `blocked` 终端发送输入或续跑决策）、`deny`（拒绝阻塞提示或打回重做）、`stop`、`contract`（挂载/清除分支级 `worker.md` 契约）、`cleanup`。
3. `herald_space`（快照代数、隔离验证与唯一落盘出口）：
   - 动作：`diff`、`combine`（2..16 路合并 + 可选隔离副本联合 `runChecks`，每个副本自动配置 `copyFiles`/`symlinkDirs`）、`check`（单快照隔离检查）、`check_main`（落盘后在主工作区经确认运行集成验证命令，对应原 `/herald verify --run`）、`stage`（将快照提名为组候选，适配 `grant/detached`）、`deliver`（支持 `mode: "merge" | "exact"`、`paths/hunks`、`requireReview`、`discardSiblings`）、`status`、`reconcile`、`export`、`discard`。

### 4.2 统一动态内联与文件直读双层交付

1. 每个已结束运行幂等生成纯 Markdown 文件 `runs/<runId>/report.md`（后台尚未结束或准入被拒的运行 `reportPath` 为 `undefined`，由类型联合显式区分）。
2. 统一预算规则：整次工具文本返回遵循 Pi 的 `DEFAULT_MAX_BYTES`（50 KiB）/ `DEFAULT_MAX_LINES`（2,000 行）总上限，在同批条目间动态公平分配并重分配短报告盈余。每个条目先渲染带硬上限摘要的决断头（`outcome`、`verdict`、前 N 条 `blocking` 缺陷摘要及总数、以及 `reportPath` 与 `artifacts` 清单），随后填充正文；若整批在 50 KiB 内完整容纳则记入已读收据（并在 `delivery.ts` 维护当前回合临时预留锁消除重复 `<pi-steering>`，同时兼容识别旧收据），若超出则保留未读摘要指引父模型对 `reportPath` / `artifacts` 按行 `read(offset, limit)` 或在 `codemode` 内存归并。若上游子模型发生 `stopReason === "length"` 截断，严格保持 `outcome: "unknown", truncated: true`。

### 4.3 三层声明式角色目录与跨进程配额熔断

1. 角色目录：`project (.pi/herald/agents/, 仅授信项目) > user (~/.pi/agent/herald/agents/) > bundled (src/bundled-agents/)`，支持 `.md` 完整定义与 `.yml` 稀疏覆盖（`.yml/.md` 覆盖严禁突破所选 `authority` 的安全能力上限）；外部 `.claude/agents` 与 `.cursor/agents` 仅经 `/herald agents import` 显式预览导入。
2. 跨进程配额熔断器：冷却记录原子持久化于 `~/.pi/agent/herald/quota-cooldowns.json`（多会话与 `detached` 进程共享）；仅当进程确认退出、`ActivityStepTracker` 确认 `startedToolCalls === 0`（零工具启动）、且为 `fresh` 任务时自动执行至多 1 次授权池内 `fallback` 重派（禁止同 provider 虚拟模型绕路与未授权跨 provider `resume/fork`）；若 `panel` 回退导致模型家族重复，在 `RunReceipt` 中显式标记 `diversityDegraded: true`。

### 4.4 顶层斜杠命令集（8 + 1，补齐交互闭环）

- `/herald`（`Alt+H`）：打开统一收件箱与任务组工作台（保留 `r` 回复阻塞、`R` 打回、`d` Emacs/内联差异、`a` 交付、`A` 竞速赢家交付并清理兄弟）。
- `/herald run [@agent] [-w] [--base REF] [--fork] <task>`：快速派发后台任务。
- `/herald race [--verify] [--check "CMD"]... <s1,s2,...> <task>`：启动 2..6 路隔离代码竞速或跨家族对抗验证面板。
- `/herald stage [--main] [group]`：合成组内就绪 `SnapId` 并跑隔离联合检查（拒绝 `"race"` 组误合并；`--main` 在主目录跑集成检查）。
- `/herald deliver <target>`：审阅净差异并确认写回主工作区。
- `/herald handoff [-w] [--fresh] [--no-split] <task>`：启动脱离父会话的交互式终端。
- `/herald agents [import | reload | <name>]`：查看、显式导入或重载三层角色目录。
- `/herald config [session | global | mode | contract]`：设置面板、委派倾向或挂载分支 `contract`。
- `/herald admin <reply|deny|grant|detach|recover|watch|cleanup>`：二级控制、自治授权与恢复命令组。

## 5. 六单元无冲突实施顺序与验收清单

为确保每一步 `tsc`、`bun run check:boundaries`（非外壳模块内部运行时依赖严格 <= 10，0 循环）与测试 100% 全绿，先以串行基础单元 `单元 0` 落定共享类型与边界槽位，再推进完全文件正交的后续单元。终态源码模块数从 56 个收敛至约 45 个。

### 单元 0：共享 v2 领域类型、嵌套排除表与边界骨架（串行地基）

- [ ] 依赖：当前 `HEAD`。
- [ ] 编辑文件：`src/types.ts`、`src/safe-path.ts`、`src/config.ts`、`scripts/check-boundaries.ts`、`test/unit/kernel-primitives.test.ts`。
- [ ] 构建内容：在 `src/types.ts` 落定 v2 品牌化 ID、`TaskAuthority`、`ArtifactRecord`、`ExecutionEnv`、`SnapManifestV1` 与 `structuredContent` 类型；在 `src/safe-path.ts` 补齐允许普通点路径但拦截 `.git/.jj/.env*` 与私钥的输出路径校验函数；在 `src/config.ts` 将 `herald_ctl`、`herald_space` 加入 `NESTED_DELEGATION_TOOLS` 并容忍旧配置废弃键；在 `scripts/check-boundaries.ts` 预注册新模块分层 DAG 槽位。
- [ ] 验证：`bun run check && bun run check:boundaries && bun test test/unit/kernel-primitives.test.ts` 全绿。

### 单元 1：增量引用型 `snap-store`、带依赖挂载的 `ephemeral` 与全场景 `deliver`

- [ ] 依赖：单元 0（与单元 2 文件完全不重叠，可并行开发）。
- [ ] 编辑与新增文件：`src/snap-store.ts`、`src/ephemeral.ts`、`src/deliver.ts`、`src/worktree.ts`、`test/unit/snap-store.test.ts`、`test/unit/deliver.test.ts`。
- [ ] 构建内容：实现基于底层 `.git/objects` 引用固定 + 散落文件增量包的 `SnapManifestV1`（无 2,048 文件限制，支持跟踪软链、submodule、colocated `jj`、纯 `jj`、linked git worktree 与多仓）、`K=2` 安全钉住驱逐与带 `copyFiles/symlinkDirs/setup` 的冷重建、带软链安全卸载的 `ephemeral` 一次性副本、支持 `mode: "merge" | "exact"` 与 >48 KiB 大差异审阅的 `deliver` 及独立 `deliveries-v2.sqlite`（同时兼容检测 v1 未决锁）。
- [ ] 验证：在 >3,000 文件 + 含 `node_modules` 软链与 tracked symlink 的模拟仓库及 colocated `jj` 仓库中，跑通封包、驱逐冷重建跑测试、2..16 路 `combine`、双写先后三路 `deliver`、>60 KiB 大差异确认及 `armed -> uncertain -> reconcile` 恢复；500 文件单仓结算封包中位耗时 <= 100 ms。

### 单元 2：三层角色目录 `agent-catalog` 与持久化配额熔断器 `model-router`

- [ ] 依赖：单元 0（与单元 1 文件完全不重叠，可并行开发）。
- [ ] 编辑与新增文件：`src/bundled-agents/*.md`、`src/agent-catalog.ts`、`src/model-router.ts`、`src/config-ui.ts`、`test/unit/agent-catalog.test.ts`、`test/unit/model-router.test.ts`。
- [ ] 构建内容：实现 6 核心内置角色 + `operator`、`project > user > bundled` 的 `.md/.yml` 加载与能力上限裁剪、`/herald agents import` 解析器、`diversity: "cross-family"` 家族路由（含回退降级标记 `diversityDegraded`）、以及基于 `quota-cooldowns.json` 跨进程共享的 `QuotaCircuitBreaker`。
- [ ] 验证：空配置目录解析 6 内置角色；未授信项目屏蔽项目层角色；`.yml` 试图给 `read` 角色加 `bash` 被强制裁剪；跨进程冷却文件读写与 `startedToolCalls === 0` 单次 `fallback` 路由测试全绿，目录扫描解析中位耗时 <= 15 ms。

### 单元 3：四模式准入内核、`staged-outputs` 原子产物发布与自治/伙伴模块迁移

- [ ] 依赖：单元 1、单元 2。
- [ ] 编辑与新增文件：`src/admission.ts`、`src/space-service.ts`、`src/manager.ts`、`src/manager-autonomy.ts`、`src/core.ts`、`src/child.ts`、`src/storage.ts`、`src/protocol.ts`、`src/grant.ts`、`src/detached.ts`、`src/peer.ts`、`src/recover.ts`、`src/emacs.ts`、`test/unit/admission-v2.test.ts`、`test/unit/artifacts-v2.test.ts`。
- [ ] 构建内容：打通 `read | artifact | verify | write` 准入与执行、`herald_artifact` 私有 `staged-outputs` 暂存（支持文本 `append` 与二进制 `copy`）及父进程结算 `lstat` 原子发布与碰撞隔离、幂等生成 `runs/<runId>/report.md`、`race/panel` 展开与组类型标记、`herald:contract-v1` 挂载与 `fork` 剥离、`pi-orchestrator` 规划态仅放行 `authority: "read"`、并将 `grant`、`detached`、`peer`（`shareChanges`）、`recover`、`emacs` 完整迁移至 `SnapId`（兼容旧 `v:` 读取）；同时保持单模块运行时依赖 <= 10。
- [ ] 验证：回放历史 13 类准入误拒与 11 类配额失败夹具；并发双 `artifact` 写同一目录不同文件 100% 成功、同名碰撞安全隔离且无 TOCTOU 软链逃逸；`peer` 共享 `SnapId` 与 `detached` 跨会话领养 `SnapId` + `report.md` 全绿。

### 单元 4：三大 `structuredContent` 工具、非阻塞 `codemode` 协同、旧模块清理与极简 TUI（交互审阅门控）

- [ ] 依赖：单元 3。
- [ ] 编辑与新增文件：`src/parent.ts`、`src/delivery.ts`、`src/command-spec.ts`、`src/projection.ts`、`src/work.ts`、`src/ui.ts`、`src/work-desk.ts`、`src/work-screen.ts`、`src/writeback-ui.ts`、`src/compare.ts`、`src/operations.ts`、`scripts/check-boundaries.ts`、`test/unit/tools-v2.test.ts`、`test/integration/runtime.test.ts`。
- [ ] 同波次移除已完全无引用的旧模块：`src/checkpoint.ts`、`src/joint.ts`、`src/repair.ts`、`src/strategy.ts`、`src/revision.ts`、`src/revision-git.ts`、`src/writeback.ts`、`src/writeback-git.ts`、`src/writeback-store.ts` 及多余的旧 `src/manager-*.ts` 拆分文件。
- [ ] 构建内容：切换为 `herald`、`herald_ctl`（含 `reply/deny` 与 `blocked` 提前唤醒 `wait`）、`herald_space` 三工具并填充 `structuredContent`；实现 50 KiB 动态公平内联与同回合 `delivery.ts` 预留锁；落地单一 `projectGroupView` 驱动的 `Alt+H` 工作台与 8 + 1 斜杠命令。
- [ ] 验证：真实 Pi 进程集成测试验证非阻塞 `codemode` 批处理派发 + 顶层事件等待 + `codemode` 结构化消费 `structuredContent` 与 `combine`（避免占用全局 2 个 `codemode` worker 槽位）；3 并发 12 KiB 报告单次等待零截断零重推；`bun run check:boundaries` 全部模块（<= 46 个）0 循环且单模块业务依赖 <= 10。

### 单元 5：个人 `~/.pi/agent/herald/` 瘦身、文档更新与 `pi-pstack` 对称收敛（交互审阅门控）

- [ ] 依赖：单元 4。
- [ ] 编辑文件：`README.md`、`PRODUCT.md`、`docs/architecture.md`、`docs/configuration.md`、`docs/delegation.md`、`docs/commands.md`、`profiles.example.json`，以及本地 `~/.pi/agent/herald/` 与 `/Users/g01d-01-0778/Code/copythat/github/PI-Extensions/pi-pstack/docs/harness/pi.md`。
- [ ] 构建内容：精简个人 `herald/config.json` 为 `modelPresets` + `fallback` 链，角色微调迁入 `~/.pi/agent/herald/agents/*.yml`；更新 `pi-pstack/docs/harness/pi.md`（使用 `gitRef` 承接 `cloud_base_branch`，使用 `authority: "verify"` 承接 `interrogate`，使用 `contract` 承接 `worker.md`）。
- [ ] 全量验收：`herald` 7 项门控脚本与 `pi-pstack` `sync --check` 全绿；实机通过空配置开箱流程与 `pstack-poteto-mode` 对抗复现及双写合成验收。
