# Herald 本地协议验证

从仓库根运行。需要已安装的项目依赖、Git、Bun 和 `everystate`。实测 macOS arm64、Bun 1.4.5、everystate 0.4.13。无网络、无 CI 或包脚本依赖。

```sh
bun formal/check.mjs
# 要保留证据，传入尚不存在的输出目录：
out=$(mktemp -d)/traces
bun formal/check.mjs "$out"
everystate -json formal/Delivery.tla
everystate -json formal/Publish.tla
everystate conform -trace "$out/delivery-crash.jsonl" formal/Delivery.tla
everystate conform -trace "$out/publish-recover.jsonl" formal/Publish.tla
# 两条命令均应返回 20：
everystate conform -trace "$out/delivery-live.jsonl.mutant" formal/Delivery.tla
everystate conform -trace "$out/publish-recover.jsonl.mutant" formal/Publish.tla
```

`check.mjs` 使用临时 Git 工作树、真实 SQLite、文件系统和 Bun 子进程。仅对自己启动的故障注入子进程发送 SIGKILL。临时数据在 finally 中清理；显式指定的输出目录保留 JSON Lines，不记录仓库路径、文件内容、PID 或用户信息。每次先检查原模型退出 0，再在临时配置关闭一项保护，要求退出 12 且违反 `Exclusive`。正向轨迹全部要求退出 0，不补步；删事件负例要求退出 20。脚本本身只有所有预期结果都满足时才成功。

## 观察契约

- 模型的初态不写入日志。每行是 `{action, params:[actor], state}`。观察的是动作发生后的部分状态。编号是测试场景的稳定映射，不是进程号。模型动作名不能靠忽略未知 JSON 字段匹配。
- `src/deliver.ts` 和 `src/artifacts.ts` 只在原有执行点发出同步事件。`src/io.ts` 隔离回调异常，观察者不得参与业务决策。生产默认不注册，不读环境变量、不写跟踪文件。测试在每个场景结束时先核对完整动作序列，再调用 conform。这样空日志、合法但缺尾的前缀、丢事件和多事件均会失败。动作清单不是轨迹生成器。
- 写回每步独立读账本和两个文件；第二槽对应被拒绝的竞争者。发布读回锁文件、接管目录和目标内容。`Blocked` 来自真实调用的拒绝结果，`Crash` 来自父进程确认的退出信号，`Age` 是回拨 mtime，`Unknown` 是损坏元数据。其余动作来自真实回调。测试用同步子进程固定关键交错，不依赖 sleep 或日志时间排序。
- 新增持久化阶段、改变动作顺序或改变原子性时，应先解释模型动作与实际提交点的对应关系，同时更新正反例。不要调大 `-hidden` 来消除失败。原型中 `-hidden 2` 曾掩盖真实缺陷，见 [分诊与实验](pilot/NOTES.md)。`pilot/` 只用于历史对照，不是正式门禁。

## 模型范围和边界

### Delivery

`Delivery.cfg`：2 个同根操作，每次 2 个更新。`Arm` 表示确认和印章检查后的 SQLite 提交；`Write` 是单条文件更新返回；`Verified` 在文件摘要和适用的索引检查之后；`Finish` 是 applied 提交。`Interrupt` 表示异常已持久化为 uncertain，`Crash` 表示写者退出而保留 armed。恢复的扫描和提交分开；`LoseScan` 表示扫描者中断。一个操作最多建模一次在途恢复扫描，不模拟多观察者逐文件读到的不同内容。

- `Exclusive` 要求同根至多一个未解决操作，写者必须仍持有 armed。`Durable` 要求 applied 已完成所有写与验证，reconciled 对应显式接受。`Fence = FALSE` 重现活写者被检查动作改为 uncertain。SQLite 事务视为原子，不把进程内根锁当成跨进程互斥。
- `delivery-live`：暂停在 arm 后，本进程和另一进程只读查看、拒绝接受，另一笔写回被阻断，原操作正常完成。读到的文件状态不是一致性快照。`delivery-crash`：第一条写入后 SIGKILL，重开账本，观察一前一后，检查后仍阻断，显式接受才解除。`delivery-interrupt`：模拟第二个文件被外部编辑，验证进入 uncertain。删除 `Verified` 或 `Crash` 必须失败。
- 只有明确 ESRCH 才把外部 PID 视为已退出。复用 PID 或权限不足可能延迟恢复。本地 `onArmed` 抛错属于明确已退出写路径的测试例外，凭操作 ID 在当前模块中记录，恢复后移除。没有自动重放或回滚。约定所有参与者采用新协议，旧版本可能把仍有写者的记录改成 uncertain，升级时应先停止旧写者。

### Publish

`Publish.cfg`：同一目标 3 个身份，覆盖崩溃持有者和两个接管者。正常获取用 O_EXCL；接管用独占 `.reclaim` 目录。取得接管权后才检查锁龄、完整 PID 记录和死亡证据，持有打开的旧文件并核对设备号和 inode，再删除。`Stale` 与 `Reap` 分步，不能假定文件系统支持原子比较删除。`Serialize = FALSE` 允许两方根据过时观察删除新锁，违反 `Exclusive`。`Ownership` 约束发布状态、未知持有者与接管权。

- `publish-normal`：正常发布。`publish-recover`：旧持有者 SIGKILL，超过 30 秒，第二方判定旧锁可回收时第三方尝试进入并被拒。`publish-guard-crash`：判定后、删除前接管者退出。`publish-young`、`publish-old-live`、`publish-unknown` 分别拒绝年轻死锁、超龄活锁和不可解析的持有者。删除 `Acquire` 或 `Stale` 必须失败。
- 接管目录本身若因崩溃残留，不会自动接管它。需人工确认持有者、接管者均已退出后再处理。年龄只说明可以开始核查，不是退出证据。模型把成功写入锁元数据后的状态作为 Acquire，写入前中断用未知记录等价类表示。单次获取失败与重试次数未建模为活性保证。

上述均为有限安全性检查，不证明无饥饿、断电持久性、任意规模或所有程序行为。依赖同一主机 PID 命名空间、协作方使用同一账本或同一目标锁、可靠的本地文件语义和专用锁路径。不覆盖不协作进程篡改锁、跨主机共享目录、Git/SQLite 内部算法或整个授权与审查链。提名丢更新保留为已复现、未修复的范围外问题。
