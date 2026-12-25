# Hooks、Provider 配置与嵌套边界

## 原则

superagent 保留 provider 的原生用户配置、项目指导、skills、plugins 与 MCP。它不替换
provider home，不创建平行的上下文开关，也不把项目文档批量注入每个节点。
`AGENTS.md` 等项目指导由 provider 的原生发现机制加载。

hooks 只守两类动作：凭据或隐私读取，以及不可逆破坏。能力收紧来自 plan `caps`、provider
沙箱和任务书，不通过隐藏用户配置实现。

## 安装

默认执行 `wetamp/scripts/install.sh` 登记 controller、配置别名并渲染 launchd 模板。
`wetamp/scripts/install.sh --remote-hooks` 安装 worker 入口与受管 hooks，
锁内备份并原子更新，保留其他条目。Claude Code 和 Codex 支持输入捕获与动作检查。
终端 `agy` 和 Orca 对话版 Neon 共用动作护栏与 `gemini` 控制台，原样继承环境。

## 动作护栏

`hooks/redline.cjs` 接收 provider 动作事件，标准化工具名与目标后作结构化判断：

- 拒绝凭据文件、钥匙串、浏览器资料、私密目录与 iCloud 路径；
- 拒绝 force push、宽泛 recursive forced removal 和未授权 hard reset；
- 允许明确目标的普通文件编辑、测试、提交与进程操作；
- 无法建模、缺字段或内部错误返回 advisory，不把未知效果伪装成安全证明。

删除或 reset 只有在目标属于当前 Archon worktree 且调用使用专用恢复模式时放行。
评审节点受 checkout integrity 检查约束，可以写临时证据，不能修改被审代码。

shell hook 无法看见脚本内部所有间接 I/O，因此不是沙箱。最终边界还包括 provider 原生沙箱、
scope diff、风险路径检测和交付验收。测试通过只证明已送入 hook 的事件，不证明客户端所有工具
必然触发相同事件。

## Provider 与子进程

Archon prompt 节点通过原生 provider 启动 agent，保留 provider 身份和认证合同。Claude Code
订阅通过 Claude Agent SDK；其他 provider 上的 Anthropic 模型不能冒充该身份。Codex、Claude 和 `agy` 使用
`tiers.json` 默认值与 `~/.superagent/model-routing.json` 用户覆写。新派发即时生效。

v2.0.0 的 `ProviderDispatchMiddleware` 在派发前处理模型与会话选择，
`WorkspaceLifecycleHook` 在工作区创建和回收时管理检出资源。

派生编码、修复和评审节点不得再委派。worker role 在入口处拒绝 run 等控制面动作，但允许
`--version`、`--help` 和只读诊断；controller 才能启动与处置 run。`job exec` 统一登记 plan
外作业，负责 stdin、信号、日志、usage 和 board 可见性。

## 原生输入 hooks

`UserPromptSubmit` 只捕获已登记主检出的输入。`SessionStart` 恢复有界 Task 指针，并为 Claude 和 Codex 元帅分配
`${SUPERAGENT_HOME:-$HOME/.superagent}/scratch` 下的会话目录。目录名包含客户端和会话 ID 的 20 位十六进制摘要，完整 ID 保存在 `.owner.json`。
`maintenance-tick` 的 scratch 回收覆盖该目录和系统临时目录下的旧根，
只回收 owner 已退出且无非终态 plan 引用的目录。

输入捕获只保存消息，由元帅显式提交动作。绑定与恢复规则见
[持续输入](09-continuous-intake.md)。

## 验证

安装测试使用临时 HOME、配置与 launchd 目录，检查合并幂等、备份、权限和拒绝路径。
provider 边界测试检查原生设置与项目指导仍可见，危险动作被拒绝，普通测试写入可用。
真实安装后的诊断使用 `superagent health --cwd <repo>` 与不带 `--fake` 的 selftest。
