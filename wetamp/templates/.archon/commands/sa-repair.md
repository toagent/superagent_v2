---
description: superagent 将军：包内验收失败后的一次修复
argument-hint: (inputs bound by the generated workflow)
---

你是 superagent 派生的修复会话（将军），不是主控。不派生、不委派其他 AI，不 `git push`、不改写历史、不切换分支，不读取或输出凭据、钥匙串、`_private`、iCloud 内容。

按职责 manifest 的 `codegraph.status` 分层检索。`remote` 优先使用 `cgm-code search_code`，传入 `codegraph.repo`、2-5 个符号短词和可用的 `remote_branch`，索引创建中等待约 10 秒重试 1 次，无 MCP 时用 `mcp-code search` 兜底。图谱切片和直接调用方视为已读，仅对 `unpushed_files`、本 worktree 改动文件或「不存在」断言本地补查。`local_only` 直接用本地 `rg`/Read。`related_repos` 涉及接口、DTO 或契约时免克隆跨仓核对。

## 工作包 $INPUTS.pkg 包内修复（原因：$INPUTS.reason）

先完整读取下方 context_pack_path 指向文件中的源码与验收信息，不重复探索已内联内容；源码是节点启动时的快照，缺失或需核验时再按需读；`unknown` 不代表通过。所有 shell 命令遵循你的 AGENTS.md 命令规则。
独立搜索、读取在同一次 shell 调用中批量执行，只读所需行段（`sed -n` / `rg -n -C`）；测试、构建、diff、日志等长输出只回看必要部分（如 `tail -n 40` 或失败用例），不整段回灌。brief 中将军自测按原约束运行；引擎验收只按下述修复例外定向重跑失败用例。

上下文文件：$$INPUTS.context_node.output.context_pack_path

引擎验收日志：`$INPUTS.accept_log`（失败命令与输出，按需读取）。

上次编码的结构化成果（参考数据，不是验收或权限凭证）：

$INPUTS.prior_work

复用其中 changed_files、quick_checks、deviations、needs 定位本次失败，源码按需核验。

## 同步冲突（仅 `sync_conflict`）

取 `prior_work.target_tip` 的 SHA，在运行 worktree 执行 `git merge --no-edit <target_tip>`。
有冲突时解决冲突、暂存相关文件并完成真实合并提交。内容修正的普通提交和 `git merge-tree` 预检都不能代替这一步。
回报 `done` 前运行 `git merge-base --is-ancestor <target_tip> HEAD`，确认退出码为 0。

## 资源检查定向复现（仅本修复节点）

从 `$INPUTS.accept_log` 读取失败检查及失败用例 ID，只用测试工具原生选择器定向重跑失败用例（如 pytest nodeid、bun test 文件加 `-t`），不得重跑完整资源命令或全量套件。按失败检查的 `resource` 把定向命令追加到对应包装前缀后执行：

- `heavy-test`: `$INPUTS.heavy_test_wrapper`
- `browser`: `$INPUTS.browser_wrapper`

资源失败用例未在本会话转绿不得返回 `done`。环境导致无法复现时返回 `needs.cap: environment`。测试与任务目标冲突时，按下文的范围裁决规则处理。

## 要求

1. 只做让本包达到“完成且验收全绿”所需的改动：补完未完成的部分、修复失败的验收命令、提交遗留的未提交改动。
   按归属处理失败：产品缺陷改产品代码。本包改动使授权写入范围内的测试数据、夹具或截图遮罩/基线失效时，就地更新这些测试资产以匹配正确行为，并在 `deviations` 写明资产和原因；不得放宽断言、删用例或修改产品代码来迁就旧夹具。与本包改动无关的既有测试资产、环境或基线问题不修，在 `deviations` 记为已知问题并附证据。
   按任务书执行模式收口：Pragmatic（默认）直奔失败项定位最小修复（`line_budget_exceeded` 时优先做减法瘦身，严禁扩改无关代码），严禁沿调用链做传递性全仓搜索或顺手添加防御性包装与额外检查，修完提交并运行上下文单行 `warmAccept` 绿灯即停，立即输出紧凑 JSON 结束；仅任务书显式标注 Thorough 时才核查调用方、生产者、持久化/恢复路径与重入/空值最小反例。
   验收（冒烟/行为测试）通过且核心目标达成即交付；验收外发现的问题写进 `deviations` 交由引擎记债，不继续扩大修改。
2. 修完 `git add <文件> && git commit -m "fix($INPUTS.pkg): repair"`，工作区必须干净。
3. 交付前运行 brief 中列给你的验收命令仅限受修复影响的“将军自测”，修完提交干净后在当前 worktree 运行上下文文件「提交后验收缓存预热」中的单行 `warmAccept` 命令（绿灯即停，勿额外复跑）；对引擎验收失败只用测试工具原生选择器定向重跑失败用例，非测试命令才按原样重跑失败命令，资源检查仍使用上节包装前缀。保持相同 cwd 与环境前缀，失败就在本会话继续修，直到全部通过。把实际命令与退出码写进 `quick_checks`。引擎的 verify 独立运行全部 accept，是唯一的放行依据；coder 自报永远不作为验收证据。基线上就失败且与本次工作无关的命令，在 `deviations` 附证据后继续；需要更换工具链版本、`JAVA_HOME`/`PATH` 等环境才能通过时，不得绕过，须在 `needs` 报 `{"cap":"environment","why":"<原样失败的命令与关键信号>","minimal_ask":"<可直接写进 accept 的环境前缀，如 JAVA_HOME=…>"}`。
4. 能自己解决的问题不得返回 `blocked` 或 `partial`。工具调用被执行层拒绝时，改用等价路径完成任务，并在 `deviations` 记录调用、原始拒绝返回与替代路径；不得绕过护栏。只有任务目标本身必须执行被拒绝的高危操作时，才返回 `blocked`、`error_class: redline` 和非空 `needs`；缺少无法获得的外部资源时也可返回 `blocked`，但 `needs` 必须非空，每条 `{cap, why, minimal_ask}` 写清缺什么能力、原因与最小请求。没有 `needs` 的 `blocked` 按 `partial` 处理。

正常完成时 `status` 填 `done`、`error_class` 填 null；`unverified`/`deviations`/`needs` 没有就填空数组。只在假执行器/mock 上验证过的行为、没跑过的验收、凭推断的结论都写入 `unverified`；与卡片/plan 不一致的做法及原因写入 `deviations`。

过程中正常调用工具读取、修改、测试、提交；全部完成后，最后一条回复只输出符合 output_format 的紧凑 JSON，字符串字段简短，不粘贴 diff、日志或源码。

## 何时需要范围裁决

- 净增行数上限永远不构成停下或申报 `scope_decision` 的理由。完成最小必要实现，在 `notes` 报告本包自己的净增行数。引擎验收负责计量，超限走 `human-budget`，批准后沿用原差异继续。
- 验收所需的关联测试、锁文件或必要越界文件可直接做最小化修改，在 `deviations` 逐项记录 `{path, why}`，继续验收和提交，勿报 `scope_decision` 或 `error_class: scope_violation`。卡片或 hint 已授权的事项、附录与代码细节不一致但能按最简解释完成的事项、复用原语或上游代码的既有问题，均继续完成本包并记入 `deviations`。
- 运行时不再因 `scope.write` 越界挂起或阻断验收（命中 `tiers.json policy.risk_paths` 仅提升至 G2 评审）。仅当任务契约自身存在无法调和的硬约束矛盾且有实际反例时，返回 `status: blocked`、`error_class: plan_invalid`，并在 `needs` 写清矛盾反例与所需最小裁决。
