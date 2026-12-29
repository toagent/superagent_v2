# superagent on Archon 架构

## 定位

Archon 拥有 DAG、run、attempt、retry、resume、approval、worktree 和终态。
`wetamp/` 是治理与交付层：验证 `plan.json`，生成工作流，把控制面动作映射到 Archon，
保存可审计回执，并在目标分支实时状态上完成本地集成。它不复制 provider 能力或运行状态机。

核心边界：

- `schemas/plan.schema.json` 是 plan wire 结构真源；生成类型由脚本维护；
- `tiers.json` 定义默认模型、路由、effort、重试和风险路径。用户可在
  `~/.superagent/model-routing.json` 用 `coder.share` 分配 Codex、Claude、Gemini 的份额。
  新派发即时读取，在途 run 沿用冻结配置。
- `src/reasons.ts` 是原因与处置类别真源；
- Archon 数据库是执行生命周期真源，superagent ledger 只保存控制面事实和证据指针；
- 目标仓库不接收生成工作流；运行源位于 `$SUPERAGENT_HOME/gen/<run>`。

## v2.0.0 目标架构

`wetamp/src/spi/index.ts` 统一装配五组正交 SPI。`wetamp/src/` 与 `wetamp/templates/`
只通过 `@archon/*` 公开导出接入内核，禁止深导私有源码或直接执行 SQLite 语句。

| SPI                                             | 职责                             |
| ----------------------------------------------- | -------------------------------- |
| `ProviderDispatchMiddleware`                    | 派发前应用模型路由与会话策略     |
| `ExecutionLeaseStore`                           | 保存执行租约与续期记录           |
| `NodeExecutionInterceptor` / `SubprocessRunner` | 拦截节点执行并管理子进程         |
| `DynamicLoopController`                         | 根据评审结果决定下一轮           |
| `WorkspaceLifecycleHook`                        | 在工作区创建和回收时执行项目操作 |

## 状态与持久化

v2.0.0 以 `$SUPERAGENT_HOME/state.db` 为控制面单一事实源。Archon 负责执行生命周期。
当前检出仍从 `runs/<run>.json` 读取控制面记录，恢复时须核对 Archon run 与交付证据。
所有权未知或仍有活跃执行者时拒绝接管。确认原执行者退出后，先核对副作用和准入条件再恢复。

## Plan 与生成

plan 顶层给出 repo、base、环境、路由和默认能力；package 给出目标、依赖、范围、验收、
风险、规模与门禁。生成器先做 schema、路径、依赖、重叠、环境和路由检查，再创建 run。

每个包的主路径是：

```text
environment -> code -> verify -> diff -> optional review/fix -> settle -> publish
```

包按 `deps` 拓扑执行，共享同一 run 的隔离 worktree，写入串行。
确定性节点记录退出码与产物，`requirements[].verified_by` 指向覆盖需求的验收命令。
缺少退出码时结果保持未知。

v2.0.0 由 `DynamicLoopController` 按未关闭的阻断项动态安排修复与复审。
`budget_min` 定义执行租约的分钟预算，活跃节点按执行进度续期。
同包修复优先续接可用的热会话，`agy` 每次新建会话，靠任务卡和已有工作交接。

## 评审与交付

独立评审由运行时事实触发：实际 diff 命中 `tiers.json policy.risk_paths`，包含 git mode
`160000`（子模块）或 `120000`（符号链接）变更，或包有非空 `review_reason`。声明 risk、mode
或布尔 review 不单独触发。合格独立评审的结果为 `PASS`，且评审模型必须不同于全部实际作者。
评审池耗尽时允许对抗自审，结果为 `DEGRADED_PASS`，带评审债集成，不算合格独立评审。

冒烟或行为验收通过且核心目标完成即可形成交付决定。非阻断 finding 作为 debt 写入回执，
不要求为零。`signoff:"human"` 才生成显式人工签收节点。

delivery 先记录候选提交与启动目标身份。目标未前进时直接快进候选 HEAD。目标前进且免审、
无交集时经 `git merge-tree` 内存合成并一步快进。出现冲突或需要检出验证时，使用临时检出、
`mergiraf` 和定向验收。历史重写、目标检出变化或评审证据失效时停止。成功回执记录目标提交，
`land` 只在本地合入。

## Caps 与动作护栏

`caps` 只能收紧能力，包级声明完整覆盖顶层值。动作检查与派生节点限制见
[Hooks 与嵌套边界](04-hooks-and-nesting.md)。

## 挂起处置

按 CLI 的 `next_action` 和 [原因注册表](../src/reasons.ts) 处理挂起。
范围待裁决时核对 `scope_violation` 的实际差异，缺外部资源时在 `needs` 写明最小请求。
获批或补齐资源后在原 run、原工作树恢复，保留已有差异。
所有权不明确时保留现场，禁止根据日志猜测终态。

## 预算与报告

预算是观测合同。`weighted_tokens`、cost、launches、deadline 预测和 p50 用于预警、排序与
报告，不因达到阈值自动停止正常执行。`efficiency_telemetry` 概览积累四维面板：按角色首次编辑、
未识别动作排行、按仓库/验收工具链和按版本/规模。明确的 package `max_net_lines` 是交付规模门禁，超限
需要签收或缩小实现。

`report` 从 ledger、Archon 事件、provider usage 和交付回执折叠 episode，展示完成率、耗时、
token、重试、人工决定、评审产出和 slow nodes。未知 usage、缺事件和不可读数据单独计数，
不填零。报告不回写生命周期，也不把本地成功表述为部署或外部确认。

## Hooks 安装

`scripts/install.sh --remote-hooks` 安装 worker 入口和受管 hooks。
Claude Code、Codex 与 `agy`（终端 Neon 和 Orca 对话版 Neon）的覆盖范围见
[安装说明](04-hooks-and-nesting.md#安装)。

## Upstream 维护

`wetamp/FORK` 精确登记相对 upstream 的有意差异，`wetamp/UPSTREAM` 钉住来源身份。
`check-upstream-clean.sh` 以 `git merge-base HEAD upstream/dev` 为基线核对差异路径。
跨大版本选择性移植时在 `wetamp/FORK` 用 `# Selective upstream port:` 注明来源提交，
逐项登记路径。升级后检查差异、运行 wetamp 测试与真实 selftest，再提交来源身份。
