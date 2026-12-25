# Herald 形式化验证选型实验（非正式门禁）

在仓库根目录运行，需已有 Bun、Git、依赖及 everystate。为保留修复前反例，实验在临时副本中从 `43d8a41` 提取 deliver、artifacts 和 space-service，其他依赖取工作树。不改插件或 CI。正式验证见上级目录。

```sh
out=$(mktemp -d)
bun formal/pilot/probe.mjs "$out"
bun formal/pilot/bench.mjs
for s in formal/pilot/*.tla; do everystate -json "$s"; done
everystate conform -trace "$out/observer-crash.jsonl" formal/pilot/Delivery.tla
everystate conform -trace "$out/observer-race.jsonl" formal/pilot/Delivery.tla # 预期 20
everystate conform -hidden 2 -trace "$out/hooks-race.jsonl" formal/pilot/Delivery.tla # 预期 0，错误被补步隐藏
```

`probe.mjs` 用临时副本插桩，使用真实仓库、快照、文件和 SQLite。事件的 phase 来自读回或返回值，writes 来自两文件内容。仅一个真实操作，第二槽始终 ready。Crash 是 onArmed 抛错后重开账本，不是断电或 SIGKILL。脚本以成功复现现有缺陷为断言；修复后应改成正向断言，另存负向突变。不要将此原型直接接入 CI。

## 证据与范围

代码定位基于实验时工作树。未以 README 或架构文档为依据。

- P0 写回与恢复：`src/deliver.ts:342-405,1308-1420,1463-1520`。确认前预检，确认后按根串行、重验印章、arm、逐文件写入、核摘要和索引、转 applied；写入异常尝试 uncertain。`src/worktree.ts:172-188` 是进程内 Promise 表，非跨进程文件锁。`src/sqlite-ledger.ts:128-148,292-300` 用 WAL/FULL 和 BEGIN IMMEDIATE，重叠根检查、插入与事件在同一事务，阶段转换检查来源；精确根另有部分唯一索引。文件和事务不原子。恢复读取阶段后逐文件 await，未排除活写者。复现：onArmed 暂停，acceptCurrent 看到两文件 before 并返回 reconciled，原写者继续写两文件，最后从 reconciled 转 applied 失败。只检查也可把活操作改为 uncertain。候选性质：活写者独占 armed，恢复不能撤销其权利后仍允许其写。正式模型还需区分初始确认、失败、索引检查、观察和恢复提交、跨进程及旧账本阻断。
- P0 产物锁：`src/artifacts.ts:57-96,669-697`。批内 canonical claim 不替代跨进程 O_EXCL。超过 30 秒且 PID 探测未成功才尝试删除。两方均已判断旧锁失效，第一方删锁重建，第二方按旧结果删除新锁。用已退出子进程 PID、回拨 mtime、两个暂停点，实测两个回调同时在临界区。单调高阈值不能解决。模型 Guarded 为原子禁止删除活锁的目标，不是一次额外 lstat 就能实现。未覆盖权限错误、PID 复用、锁初始化中断、双重释放和路径别名的全部系统语义。
- P1 提名丢更新：`src/space-service.ts:479-485,926-978,1008-1013` 与 `src/io.ts:65-68`。两个不同组读取相同快照后分别改写，rename 只保证单次替换；两个 stage 成功，磁盘仅一组。模型只看不同组新增，正式版还需 clear 与重新提名交错。
- P1 调度、租约、重启是一条协议：`src/queue.ts:42-45,77-95,141-176` 的 waiting/active/uncertain、FIFO 写者阻塞、取消和退出探测；`src/admission.ts:3074-3096,3287-3356` 排队后重新解析范围、取租约、推进 head、执行和 finally 释放；`src/storage.ts:303-396,415-425` 的 .running wx、.reclaim mkdir、读旧租约、判退出、unlink、再建、released 标记；`src/manager.ts:677-693` 重装未确认占用。检验退出证据不足不放行、同会话单写、恢复不越过前驱；区分安全与遗留 .reclaim 导致的可用性问题。不要把进程内队列当成跨父进程锁。
- P1 授权与证据：`src/admission.ts:3230` 挂载和后续 proof，`src/space-service.ts:334-389,938-963,985-1003` 独立只读审查、阻断意见、ref/run/revision/indexRevision、已验证检查和交付，`src/session-guard.ts:38-45,91-151` generation、abort、planning、closing、信任和 origin。应验证跨 await 的过期证据、换分支和取消，不单独建模同步布尔判断，不假设所有调用都已重验。`src/snap-store.ts:1184-1251,1954-1992` 先 pin 后原子发布 manifest，建模可见性和崩溃后孤立引用，不模拟 Git 对象算法。
- P2 消息：`src/steering.ts:98-159,246-324` 超时撤回 unlink 与领取 rename 竞赛、内存队列、同文本匹配、关闭清理及 queued/delivered/undelivered；验证撤回后不能投递、终态不逆转，不将 queued 视作已送达。
- 不建模：UI、报告排版、参数解析、摘要和 diff 算法、Git/jj 与 SQLite 内部实现、路径字符串处理。使用真实集成测试和属性测试，协议模型只接收等价类和外部原子性假设。

历史来源：`git show 43d8a41` 引入发布锁、收紧 reviewProof 和 stage verified；`git show be9a1e7` 改为每批 OutputFileClaims、绑定挂载的审查版本、处理真实祖先路径和完整确认视图。`git show 21f7b16` 只有 `docs/design-v2.md` 的设计变化，涉及旧账本、交付印章、父端发布与信任边界，不当成运行时代码修复。

## 实测

everystate 0.4.13，Bun 1.4.5，macOS arm64。5 次独立进程墙钟中位数，含启动。数字为 distinct / ms。默认配置为候选安全语义，绝非当前实现正确的证明。三个开关分别禁用恢复隔离、禁止误删活锁、读改写串行化保护，脚本逐次检查退出码。

|协议|直接 await 位置数，非动态次数|N=1|2|3|4|关闭保护|
|---|---|---|---|---|---|---|
|Delivery，2 文件|execute 8 + reconcile 1|20/3.33|175/3.26|1250/4.57|8125/14.32|N=2 退出 12，Arm Scan Inspect|
|Publish|锁内外辅助函数 8，调用区另 4|4/2.91|14/3.01|62/3.31|250/3.65|N=3 退出 12，Acquire Crash SeeStale SeeStale Reap Acquire Reap|
|Stage|stage 6，clear 3|3/3.02|11/3.01|58/3.12|409/3.40|N=2 退出 12，Read Read Rename Rename|

Delivery N=2，文件数 1/2/3/5 分别 96/175/276/544 状态，3.16/3.26/3.42/3.56 ms。推荐 2 操作 2 文件以覆盖部分写入，Publish 至少 3 方（2 方无此反例），Stage 至少 2 组。N 是同根一次性操作、竞争锁的身份或不同组，不能横向当作等量实现复杂度。模型只检验有限安全性，不证明活性或任意规模。

|落点|边界|测试改动|最小 hidden 正常/注入|竞态|
|---|---|---|---|---|
|原有 hook|46，通过|测试读账本并拼接返回值|2/1|1 时 20，但 2 时错误通过|
|可选 observer|46，通过|两个选项接口，六个点，一个共享回调；原测试无需改动|0/0|20|
|模块加载时缓存环境开关|46，通过|六个点，导入前注册进程级 sink，隔离模块实例|0/0|20|
|新增 src/trace.ts|47，边界退出 1|deliver 到新模块不在允许表|未测|未测|

关闭态每点 21 轮各 50 万次，中位数 ns：空基线 1.62，observer 1.51，缓存开关 1.40，动态环境读取 1.53。四分位区间重叠，JIT 可消除分支，不能断言零成本或某方案更快。未测端到端延迟。推荐协议原模块内可选同步 observer，测试侧序列化，禁止依赖全局开关和宽松补步。正式门禁还需拒绝空轨迹、缺尾、漏动作与错误场景，并核对终态和独立磁盘证据；conform 单独只校验有限前缀。仅 Delivery 跑了 conform，其他两项为分诊实验。
