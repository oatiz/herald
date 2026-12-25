# Herald v2 架构设计与五阶段实施计划

本文档定义 `herald` v2 作为 Unix 分层子代理调度平台的终态架构、领域类型契约、模块合并清单与可验证实施检查表。目标是在不增加额外计算资源、常驻进程或外部依赖，且不牺牲任何安全性、崩溃恢复与精确写回能力的前提下，消除外部编排工具（如 `pi-pstack`、`pi-orchestrator`）、零配置原生用户与 `codemode` 自定义脚本之间的体验割裂。

## 1. 实测基线与问题根因

基于本地 `~/.pi/agent/herald-runs/`（26 个父会话、198 个批次、309 次子代理运行、22,721 次子代理工具调用）与 `~/.pi/agent/sessions/`（52 个父会话记录、649 次父级 `herald*` 调用）的只读遥测审计：

1. 启动开销并非瓶颈：`admittedAt -> startedAt` 中位数为 54 ms，`target.createdMs` 到子会话落盘中位数为 275 ms，子 Pi 启动到首次工具调用中位数为 1,273 ms；单次运行中位总耗时 286.9 s 由上游模型推理与测试执行主导。
2. 编排层摩擦占父级调用的 44.5%（289 / 649）：
   - `herald_wait` 超时轮询空转 140 次（占 211 次等待的 66.4%，单会话最高 97 次）。
   - `herald_manage` 的 `result` 二次拉取 117 次（占 206 次管理调用的 56.8%），根因是 `src/parent.ts:321-325` 硬编码了单条 4 KiB / 100 行截断上限，且截断后未记为已读，触发同回合重复 `<pi-steering>` 通知竞态。
   - 13 次运行失败 100% 为准入前校验拒绝（0 次运行时崩溃），包括同组读写锁拒绝、重复传入一致 `resume` 元数据被拒、`workGoal` 二次微调被拒。
   - 11 次 `claude-opus-5-5` 运行（占 44 次的 25.0%）因第三方配额耗尽在 0 工具调用下直接退出，缺少运行时熔断与预设回退。
   - 8 次 `herald_manage` 参数报错（4 次 `agent` 与 `workId` 字段互斥、3 次 `jj` 工作树执行 `save` 失败、1 次分支句柄未命中）。
3. 架构双轨割裂：
   - 隔离代码变更同时存在 6 套重叠机制（`worktree` `changes.patch`、`checkpoint`、`fromWorktree`、`revision v:...`、`writeback p:...`、`joint` + `repair`），导致 59.6%（208 / 349）的任务绕过插件在外部手工执行 `git worktree add`。
   - 只读主目录与禁止执行 shell 被硬编码绑定（`src/config.ts:212-238`、`src/manager-admission.ts:586-588`），导致对抗性审查（如 `pstack-interrogate`）无法在一次性副本内运行复现测试，5 次真实 `review` 运行因此报告缺失验证证据。
   - 缺少内置有效角色目录，新用户无 `~/.pi/agent/herald/config.json` 时可用角色数为 0，而维护者需手工维护 193 行 JSON 与 9 个提示词文件，并在 94.8%（293 / 309）的任务文本首行手工粘贴 `worker.md` 契约。

## 2. 三层 Unix 架构准则与减法账本

### 2.1 分层铁律

1. Layer 0（无策略微内核管道层 Plumbing）：仅负责进程生命周期、文件系统快照与合成、同步等待与信号、配额熔断、以及项目授信与落盘门控。内核不感知交互模式（不在 `solo` 隐藏派发工具），不按角色名锁死 `resume`，不把工作流拓扑写进准入锁，所有工具均声明 TypeBox `outputSchema` 以便 `codemode` 直接消费强类型对象。
2. Layer 1（无特权标准库与角色目录层 Built-in Porcelain）：包含 `project > user > bundled` 三层 `.md/.yml` 声明式角色目录与 4 个内置组装算子（`race`、`panel`、`stage`、`relay`）。全部基于 Layer 0 公开接口实现，禁止拥有私有状态后门。
3. Layer 2（外壳与自由编排层 Shell / Skills / External）：外部编排器（`pi-pstack`、`pi-orchestrator`）、原生 `/herald` 交互用户、以及用户在 `SKILL.md` / `codemode` 中编写的自定义循环流共用同一套 Layer 0 与 Layer 1 原语。

### 2.2 直接移除与合并的历史概念

1. 合并 6 套隔离代码机制为单一不可变内容寻址快照 `SnapId`（`s:<24-hex>`）：删除 `src/checkpoint.ts`、`src/joint.ts`、`src/repair.ts`，废弃手工 `/herald revision save` 仪式以及 `v:...` 与 `p:...` 双句柄搬运。
2. 删除 `src/strategy.ts`：工作流策略回归 Pi 原生 `SKILL.md`、`prompts/*.md` 与内置组装算子。
3. 拆分 `herald_manage`（18 动作 + 5 互斥选择器）为进程控制 `herald_ctl`（6 动作）与空间代数 `herald_space`（7 动作），统一接受多态 `TargetRef`。
4. 收敛 `/herald` 顶层斜杠命令：从 30 个顶层子命令精简至 8 个核心命令加 1 个 `/herald admin` 维护命名空间。

## 3. 核心领域类型与工具契约

### 3.1 品牌化标识与五维正交任务模型（`src/types.ts`）

```ts
export type RunId = string & { readonly __brand: "RunId" };
export type AgentId = string & { readonly __brand: "AgentId" };
export type SnapId = `s:${string}`;
export type GroupId = string & { readonly __brand: "GroupId" };
export type DetachId = `d:${string}`;

export type TargetRef =
  | SnapId
  | DetachId
  | `run:${string}`
  | `agent:${string}`
  | `group:${string}`
  | string;

export type HistorySpec =
  | { kind: "fresh" }
  | { kind: "resume"; target: string }
  | { kind: "fork"; from: "parent" | string };

export type TaskAuthority = "read" | "artifact" | "verify" | "write";

export interface ArtifactRecord {
  name: string;
  path: string;
  bytes: number;
  lines: number;
  sha256: string;
}

export type ExecutionEnv =
  | {
      authority: "read";
      space: "shared" | { snap: TargetRef };
      review?: { target?: TargetRef };
    }
  | {
      authority: "artifact";
      space: "shared" | { snap: TargetRef };
      outputs: readonly string[];
    }
  | {
      authority: "verify";
      space: "ephemeral" | { snap: TargetRef };
      outputs?: readonly string[];
    }
  | {
      authority: "write";
      space: "shared" | "worktree" | { from: TargetRef };
      checks?: readonly string[];
      outputs?: readonly string[];
    };

export type CapabilityTier = "deep" | "balanced" | "fast";
export type DiversityPolicy = "inherit" | "cross-family";

export interface ModelRequest {
  preset?: string;
  provider?: string;
  model?: string;
  thinking?: TaskThinkingLevel;
  tier?: CapabilityTier;
  diversity?: DiversityPolicy;
}
```

关键安全不变量：

1. `authority: "read"` 严格零项目与宿主机写入（禁止传仓库或宿主机 `outputs`，仅允许通过子进程专属 `herald_artifact` 流式写入项目外私有 `runs/<runId>/artifacts/`），禁止 `bash` 与通用 `write/edit`，可在未授信项目安全运行；保留角色声明的只读检索与联网调研扩展（如 `fffind`/`ffgrep`、`load_skill`、`package:pi-web-access`、MCP 只读资源）以及受 `tool_call` 嵌套白名单强校验的只读 `codemode`（无法担保调停时 fail-closed）；绝不计入 `isWriter`，开启 `review` 时保留完整 `reviewProof` 摘要校验。
2. `authority: "artifact"`（当调用方传入 `outputs` 且省略 `authority` 时自动推导）：必须校验 `ctx.isProjectTrusted()`，禁止 `bash` 与修改业务代码，保留全部只读调研能力，并在 `src/child.ts` 的 `tool_call` 边界同时对 `herald_artifact`（支持 `mode: "overwrite" | "append"` 分章节流式写长文）和标准 `write` 实施 `outputs` 路径白名单监护（校验 `realpath` 防软链逃逸与 `..` 穿越，复用 `safe-path` 禁写 `.git`/`.jj`/`.env*`）；多个子代理共享同一输出目录时通过会话级细粒度文件租约表（`OutputFileClaims`）保持 100% 并发并阻止同名文件静默互踩；不计入源码 `worktree` `isWriter`，若 `outputs` 与在途 `review` 范围重叠则自动按路径排队以保护 `reviewProof`。
3. `authority: "verify"` 必须校验 `ctx.isProjectTrusted()`，强制在无回指软链的一次性副本（`ephemeral`）中运行，开放 `bash` 与 `codemode`（可选声明 `outputs` 导出基准数据或复现日志），准入前持久化 `ephemeral: true` 标记，确认进程退出或崩溃恢复时幂等销毁副本目录，绝不生成 `SnapId`，也不计入 `isWriter` 或冒充静态 `reviewProof`。
4. `authority: "write"` 必须校验 `ctx.isProjectTrusted()`；当 `space` 为 `"worktree"` 或 `{ from }` 且结算存在文件变更时，自动封包生成 `SnapId` 并按热缓存上限（默认保留最近 2 个热检出目录供快速 `resume`，其余回收并支持从 `SnapId` 毫秒级重建）管理磁盘。
5. 双层报告交付契约（解决超长审查与多产品调研容量冲突）：每次运行结算必在 `runs/<runId>/report.md` 物化排版干净的完整纯 Markdown 原文，并在 `RunReceipt` 中返回 `reportPath: string` 与 `artifacts: ArtifactRecord[]`（含每份产物的 `name`、`path`、`bytes`、`lines`、`sha256`）。内联返回永远置顶结构化决断头（`outcome`、`verdict`、全部 `blocking` 缺陷定位、以及 `reportPath`/`artifacts` 索引）；常规篇幅（单条 <= 16 KiB 且整批 <= 48 KiB）一次完整内联，超长篇幅或多席位长文扇出仅内联高密度决断摘要以保护父上下文窗口，父模型可直接对 `reportPath` 或 `artifacts` 执行 `read(offset, limit)`、`ffgrep` 或 `codemode` 内存批量归并。

### 3.2 三大微内核工具契约（带 `outputSchema`）

1. `herald`（派发与拓扑展开）：
   - 入参：`tasks[]`、`background?`。每个任务支持扁平字段 `task`、`name?`、`agent?`、`authority?: "read" | "artifact" | "verify" | "write"`、`outputs?: string | string[]`、`space?`、`from?`、`resume?`、`fork?`、`handoff?`、`topology?: { kind: "race" | "panel", seats: [...] }`、`context?`、`checks?`、`after?`、`peers?`、`group?`、`goal?`、`cwd?`、`preset?`、`model?`、`thinking?`、`tier?`、`diversity?`。
   - 结构化输出 `HeraldOutput`：`{ batchId, background, group?, runs: RunReceipt[] }`，其中 `RunReceipt` 直接携带 `runId`、`snapId?`、`reportPath`、`artifacts?: ArtifactRecord[]`、`changedFiles?`、`checks?`、`review?`、`report?`、`model`（含 `fallbackUsed?`）、`metrics` 与 `usage`。
2. `herald_ctl`（同步、查询、信号与分支契约）：
   - 动作：`wait`（默认无参事件驱动阻塞，`until: "all" | "any"`）、`query`（`view: "status" | "result" | "transcript" | "group" | "peers" | "compare"`）、`steer`、`stop`、`contract`（挂载或清除当前分支子代理公共前言文件，如 `worker.md`）、`cleanup`。
3. `herald_space`（纯快照树代数与受控写回）：
   - 无副作用树动作：`diff`、`combine`（2..16 路 `SnapId | RunId | GroupId` 执行 `git-cas` `merge-tree`，可选在一次性副本执行联合 `runChecks`）、`check`、`export`。
   - 状态清理与恢复：`discard`、`reconcile`。
   - 唯一主工作区落盘出口：`deliver`（支持全树精确写回或 `paths/hunks` 三路合并；强制在受信 TUI 弹出默认焦点为 `Cancel` 的完整净差异确认框，写锁内二次校验 Git 与 colocated `jj` 目标印章，并写入 `.writebacks/ledger.sqlite` 的 `armed -> applied | uncertain` 事务记录）。

### 3.3 三层声明式角色目录与配额熔断路由

1. 角色目录优先级：`project (<repo>/.pi/herald/agents/, 仅授信项目) > user (~/.pi/agent/herald/agents/) > bundled (src/bundled-agents/)`。
   - `<name>.md`：YAML frontmatter + Markdown 系统提示词完整定义。
   - `<name>.yml`：稀疏属性覆盖（仅覆盖模型、档位、工具白名单等，保留下层系统提示词更新）。
   - 内置 6 个默认角色：`coder`、`coder-fast`、`reviewer`、`verifier`、`scout`、`researcher`（外加桌面可选 `operator`）。
   - `/herald agents import`（已锁定决策 `external_agent_autoload = explicit_import`）：仅通过显式预览导入 `.claude/agents/*.md`、`.cursor/agents/*.md` 与 `pi-subagent-manager` 角色定义，禁止运行时隐式降级读取未审计外部目录。
2. 配额熔断器（`QuotaCircuitBreaker`）：
   - `modelPresets` 支持 `fallback?: string | string[]`。
   - 当 `failureKind === "quota"` 时记录 `provider/model` 冷却截止时间；若 `metrics.toolCalls === 0` 且任务为 `fresh`，在已认证授权 provider 池内自动沿 `fallback` 链重派一次；`resume` 与 `fork` 除非显式开启 `allowCrossProviderResume: true`，严禁跨 provider 重路由。

### 3.4 顶层斜杠命令集（8 + 1）

- `/herald`（`Alt+H`）：打开统一收件箱与任务组交付工作台。
- `/herald run [@agent] [-w] [--fork] <task>`：快速派发后台任务。
- `/herald race [--verify] [--check "CMD"]... <s1,s2,...> <task>`：启动 2..6 路隔离代码竞速或跨家族对抗验证面板。
- `/herald stage [group]`：合成组内所有就绪 `SnapId` 并运行隔离联合检查。
- `/herald deliver <target>`：审阅净差异并确认写回主工作区。
- `/herald handoff [-w] [--fresh] <task>`：启动脱离父会话的交互式终端（支持 `hc-emacs` 分屏）。
- `/herald agents [import | reload | <name>]`：查看、导入或重载三层角色目录。
- `/herald config [session | global | mode | contract]`：打开设置面板、切换主动委派策略或挂载分支契约文件。
- `/herald admin <grant|detach|recover|watch|cleanup>`：二级维护与自治授权命令组。

## 4. 五单元实施顺序与可证伪验收清单

依赖拓扑：
- 单元 1 与单元 2 相互独立，均直接基于当前基准提交 `dc57f79` 构建 `src/types.ts` 底层契约。
- 单元 3 依赖单元 1 与单元 2。
- 单元 4 依赖单元 3。
- 单元 5 依赖单元 4，并在涉及交互界面与跨包文档变更处等待操作员审阅。

### 单元 1：统一快照引擎 `snap-store`、`ephemeral` 副本与 `deliver` 闭环

- [ ] 依赖：基准提交 `dc57f79`。
- [ ] 编辑与新增文件：`src/types.ts`、`src/snap-store.ts`、`src/ephemeral.ts`、`src/deliver.ts`、`src/worktree.ts`、`scripts/check-boundaries.ts` 及对应 `test/unit/snap-store.test.ts`、`test/unit/deliver.test.ts`（保持旧模块在单元 3/4 切换调用方前持续可编译，确保本单元独立全绿）。
- [ ] 已锁定热缓存策略（`hot_worktree_cache = lazy_k2`）：结算封包生成 `SnapId` 后保留最近 2 个热检出目录供毫秒级热 `resume`，超出上限或会话关闭时自动安全卸载软链并回收，其余 `resume`/`from` 均从 `SnapId` 按需重建。
- [ ] 构建内容：实现 `SnapManifestV1` 统一自动封包与按需物化（覆盖单仓 Git、colocated `jj`、非 colocated `jj`、多仓 + 散落文件）、2..16 路 `combine` 内存树合成、无软链 `ephemeral` 一次性副本生命周期、以及兼容 colocated `jj` 印章观测的无 `p:...` 单步事务化 `deliver`。
- [ ] 单元测试验证：覆盖 SHA-1/SHA-256 建树一致性、colocated `jj` 未导出 `@` 变更封包与写回、2..16 路无冲突合并与冲突路径提取、`ephemeral` 正常退出与崩溃恢复清理、`deliver` 印章漂移拒绝与 `armed -> uncertain -> reconcile` 状态流转。
- [ ] 实景验证：在带未提交改动的 colocated `jj` 临时仓库中，构造两个并发修改不同文件的快照，执行 `combine` 后对主工作区执行 `deliver`，验证主目录文件内容更新准确且 `.git/index` 哈希保持不变。
- [ ] 性能门控：对 500 文件单仓执行 `SnapId` 结算封包耗时中位数 <= 150 ms（连续 7 次采样，主目录无额外索引重写）。

### 单元 2：三层声明式角色目录 `agent-catalog` 与配额熔断路由器 `model-router`

- [ ] 依赖：基准提交 `dc57f79`（与单元 1 共享 `src/types.ts` 基础类型）。
- [ ] 编辑与新增文件：`src/bundled-agents/*.md`（6 核心角色 + `operator`）、`src/agent-catalog.ts`、`src/model-router.ts`、`src/config.ts`、`src/config-ui.ts`、`scripts/check-boundaries.ts`、`test/unit/agent-catalog.test.ts`、`test/unit/model-router.test.ts`。
- [ ] 构建内容：实现 `project > user > bundled` 的 `.md` 与 `.yml` 稀疏覆盖加载器、未授信项目级角色屏蔽、外部 `.claude/.cursor` 角色导入解析器、`diversity: "cross-family"` 家族推导、以及带 TTL 的 `QuotaCircuitBreaker` 与 `fallback` 链。
- [ ] 单元测试验证：验证零配置文件下 6 个内置角色完整可用；`.yml` 仅覆盖指定字段且继承内置提示词；未授信项目忽略 `.pi/herald/agents/`；`HeraldConfigView` 区分 `inherited` 与用户显式覆盖；`quota` 冷却表在过期前后正确路由且 `resume`/`fork` 不跨 provider 泄露历史。
- [ ] 实景验证：在空 `PI_CODING_AGENT_DIR` 下加载配置模块并解析全部内置角色与跨家族路由，耗时 < 20 ms，0 错误。
- [ ] 性能门控：三层目录扫描与 YAML/frontmatter 解析冷启动耗时中位数 <= 15 ms（含 6 内置 + 10 自定义角色文件）。

### 单元 3：五维正交准入调度内核、`outputs/herald_artifact` 多产物监护、`race/panel` 展开与分支 `contract` 挂载

- [ ] 依赖：单元 1、单元 2。
- [ ] 编辑与新增文件：`src/admission.ts`、`src/space-service.ts`、`src/manager.ts`、`src/core.ts`、`src/child.ts`、`src/storage.ts`、`src/protocol.ts`；删除或合并旧 `src/manager-*.ts` 碎片文件；新增 `test/unit/admission-v2.test.ts`、`test/unit/artifacts-v2.test.ts`。
- [ ] 构建内容：实现 `parseTaskSpec` 边界校验与 `read | artifact | verify | write` 四级单调权限执行、保留只读角色 `pi-web-access`/只读 `codemode` 且不误标 `isWriter`、实现 `herald_artifact`（支持 `append` 流式追加）与受 `outputs` 白名单监护的 `write` 及 `OutputFileClaims` 并发防互踩租约、自动物化 `runs/<runId>/report.md` 与 `ArtifactRecord[]`、`topology: { kind: "race" | "panel" }` 展开、共享主目录读写与重叠 `outputs/review` 自动排队、`resume` 一致元数据幂等剥离、`group/goal` 版本化更新、`herald:contract-v1` 分支契约注入与 `fork` 剥离、0 工具调用配额失败自动切 `fallback` 重派、以及 `pi-orchestrator` 规划态静态只读穿透。
- [ ] 单元测试验证：回放历史 13 类准入误拒与 11 类 0 工具调用配额失败夹具，验证合法协作请求 100% 通过且越权请求（未授信 `verify/write`、只读 `codemode` 调写工具、跨 provider 未授权 `resume`）100% 拦截。
- [ ] 实景验证：利用离线 provider 并发启动 2 个 `authority: "verify"` 对抗验证子代理，在副本内各自创建临时复现文件并运行 `bash` 命令，验证退出后副本目录彻底清除、主目录 `git status` 为空、返回完整验证报告。
- [ ] 性能门控：同批次多子代理共享 `BaseSnapshotCache` 对同一仓库仅采样 1 次，准入到 `terminal.run` 派发开销中位数保持 <= 60 ms（不劣于基线 54 ms 的噪声范围）。

### 单元 4：三大 `outputSchema` 原语工具、双层摘要与工件投递、旧模块清理与 8 命令极简 TUI（交互审阅门控）

- [ ] 依赖：单元 3。
- [ ] 编辑与新增文件：`src/parent.ts`、`src/delivery.ts`、`src/command-spec.ts`、`src/projection.ts`、`src/ui.ts`、`src/work-desk.ts`、`src/compare.ts`、`src/operations.ts`、`scripts/check-boundaries.ts`、`test/unit/tools-v2.test.ts`、`test/integration/runtime.test.ts`。
- [ ] 同波次移除已迁移完毕的旧模块与旧测试：`src/checkpoint.ts`、`src/joint.ts`、`src/repair.ts`、`src/strategy.ts`、`src/revision.ts`、`src/revision-git.ts`、`src/writeback.ts`、`src/writeback-git.ts`、`src/writeback-store.ts` 及仅测旧内部细节的测试文件。
- [ ] 构建内容：注册 `herald`、`herald_ctl`、`herald_space` 及完整 TypeBox `outputSchema`；将 `workerReports` 升级为 50 KiB / 2,000 行动态公平预算并加入当前回合 `delivery.ts` 预留锁；确保 `solo` 模式直接暴露 `herald`；实现单一 `projectGroupView` 驱动的 `Alt+H` 统一工作台与 8 + 1 斜杠命令补全。
- [ ] 单元测试验证：验证 1 至 5 个并发子代理输出在不同长度组合下的公平重分配与 UTF-8 边界安全、同回合零重复 `<pi-steering>` 推送、崩溃未落盘收据可安全重投、多态 `TargetRef` 消歧、以及 TUI 键盘/鼠标导航与 Cancel 默认确认框。
- [ ] 实景验证：运行 `bun run test:integration`，在真实子 Pi 进程与临时 `herdr-core` 下测试 `codemode` 脚本结构化串联 `herald -> herald_space(combine) -> query(compare)`。
- [ ] 性能门控：工具 Schema 总序列化字符体积较 v1（25 字段 + 18 动作）不增加，模块总数 <= 38，`bun run check:boundaries` 0 循环、单模块业务依赖 <= 10。
- [ ] 操作员审阅门控：由于变更了斜杠命令集与 `Alt+H` 交互界面，合并前须经操作员实机体验确认。

### 单元 5：个人配置迁移、文档更新与 `pi-pstack` 对称收敛（交互审阅门控）

- [ ] 依赖：单元 4。
- [ ] 编辑文件：`README.md`、`PRODUCT.md`、`docs/architecture.md`、`docs/configuration.md`、`docs/delegation.md`、`docs/commands.md`、`profiles.example.json`，以及本地 `~/.pi/agent/herald/` 与 `/Users/g01d-01-0778/Code/copythat/github/PI-Extensions/pi-pstack/docs/harness/pi.md`。
- [ ] 构建内容：将个人 `herald/config.json` 精简为 `modelPresets`（含 `fallback` 链）与基础偏好，将角色微调迁入 `~/.pi/agent/herald/agents/*.yml`；更新 `pi-pstack/docs/harness/pi.md` 映射表，移除手工外部 `git worktree add`、`solo` `codemode` 绕路与错误 `reviewer` shell 说明。
- [ ] 静态与单元验证：`herald` 仓库全量通过 `bun run check`、`bun run check:boundaries`、`bun run lint`、`bun run format:check`、`bun run test:unit`、`bun run test:integration`、`bun run check:package`；`pi-pstack` 仓库通过 `node scripts/sync-from-pstack.mjs --check`。
- [ ] 实景验收：
  1. 无 `pstack` 空配置验收：在无任何个人配置的会话中直接委派并行修改 + 跨家族审查 + `deliver`，全程 0 报错、0 手抄 ID。
  2. `pstack-poteto-mode` 验收：挂载一次 `worker.md` `contract` 后执行一次 `interrogate` 双模型一次性副本对抗验证与一次双写 `worktree` 合成，验证外部手建 worktree 数为 0、4 KiB 截断补拉次数为 0。
