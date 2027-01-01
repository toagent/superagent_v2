# superagent Agent 参考

本文只说明调用路径与处置动作。所有输出均为 JSON；字段和参数以 CLI 帮助为准。

## 选择入口

- 单包交付：`superagent quick --card <card.md> --accept "<cmd>" --scope "<glob>" [--size S|M|L]`，默认 S，租约分别为 30、45、60 分钟。
- 多包、依赖或不同门禁：先写 plan，再运行 `superagent run <plan.json>`。
- plan 外的一次性调研或评审：`superagent job exec --role general --title <title> -- <cmd>`。

已知目标文件或不超过四项常规修复无需派单前置 `job exec` 侦察。单树微修直接使用
`superagent quick`，多模块需求使用 `plan draft` 与 `superagent run`，由引擎自动合包或并行分片。

`quick` 仍会生成并冻结 plan，后续生命周期与 `run` 相同。不要用 `job exec` 代替有
交付验收的工作包。

## 引擎版本

用 `superagent quick --bump minor ...`，或在 plan 顶层写 `"version_bump": "minor"`。
修复和调整用 `patch`（缺省），新增能力用 `minor`，删除或改变现有 CLI、plan 或持久化契约用 `major`。

引擎首次晋升从 `1.0.0` 起步。后续以候选提交祖先中的最高版本为基准，取该版本之后已合入 run 的最高 bump。
晋升成功时只打本地 annotated tag `superagent-vA.B.C`，绝不 push。
`superagent engine status` 显示当前版本、主检出 HEAD 是否同步（`source_in_sync`）和打标签失败时的 `version_error`，默认精简已回收历史收据（保留现存快照、活跃 run 与最近 10 条收据 SHA，并附 `snapshots_total`/`receipts_total`/`runs_total`）；需查看全量历史时使用 `superagent engine status --all`。

## 全局工作入口

当前 AI 可用结构化检索词定位跨项目事实，或读取全局待决队列：

```bash
superagent work find --terms-json '["功能词","错误码"]' --json
superagent work queue --json
```

`find` 只检索 `export --all-repos` 的当前投影；`queue` 只投影 `cockpit.needs`。返回的
action descriptor 供 AI 选择现有 `ask answer` 或 `inbox --ack` 控制入口，不直接执行动作，
也不代表 commit、合入、push 或部署能力。

## 主流程

```bash
superagent plan check <plan.json>
superagent run <plan.json>
superagent wait <run> --timeout <seconds>
superagent brief <run>
superagent land <run> --apply
superagent retro <run> --effect "<本次效果>" --improve "<下次改进>"
```

`run` 创建隔离 worktree 后立即返回。`wait` 阻塞到终态、挂起或超时；超时返回运行中，
再次等待即可。接手时先用 `brief` 读取有界摘要，需要完整投影再用
`superagent status <run>`。交付默认锁定启动时仓库主检出的当前分支，允许 main、master、
dev、develop 和 release-\*。可用 `delivery_checkout` 指定同仓其他检出的绝对路径。
`land --apply` 在目标锁内以目标分支实时 tip 组合验收并本地快进。交付无需新建提交，
push 由人工执行。目标历史重写、默认检出切换分支、脏检出或无法安全组合时挂起。
发布回执包含本次提交清单，最多 30 条，超出时附总数。supervise-tick 将合入记录写入
目标检出的 Orca comment，保留用户原文和最近 5 段引擎记录。Orca 故障只产生警告。

run 终态并完成 land/验收后提交复盘。`--effect` 与 `--improve` 各 1–3 条，可重复传入；
全部条目去除首尾空白后合计不超过 200 个 Unicode 字符。重复提交会修订并保留最近 5 版历史。

已有 run 因范围批准需要后续包时，修订 plan 后使用
`superagent run <plan.json> --adopt <run>`，保留可验证的交付链。

## 合并任务 worktree

用户要求合并 Orca 任务时，元帅先用 `superagent merge <S> --dry-run --json` 核对父分支、提交和待补验收。默认父检出是 Git worktree 列表的第一项。用 `--into <checkout>` 可指定同仓库的其他检出。

根据预览中的 SHA 写简体中文提交说明，标题概括任务，正文列出 run ID 和主要改动。执行 `superagent merge <S> --message-file <文件> --json`。如果预览列出未覆盖的提交，给正式命令加上相应的 `--accept <命令>`，可多次指定。命令只提交到本地。按回执汇报父检出、合并 SHA 和回滚命令。回执显示收尾待补时，使用原命令继续。

| 退出码 | 含义                                                               |
| ------ | ------------------------------------------------------------------ |
| 0      | 合并完成、无需合并或预览成功。回执也会标明父检出已合入但收尾待补。 |
| 1      | 候选提交验收失败。                                                 |
| 3      | 有前置条件或状态需处理，查看 `next_action`。                       |
| 64     | 命令用法或检出参数无效。                                           |
| 75     | 任务正在合并或接纳新 run，稍后重试。                               |

## plan.json

最小结构：

```json
{
  "repo": "/absolute/repo",
  "base_ref": "feature-branch",
  "packages": [
    {
      "id": "api",
      "title": "完成 API 行为",
      "goal": "可验收的结果",
      "scope": { "write": ["src/**"], "read_hint": ["tests/**"] },
      "accept": [{ "cmd": "bun test tests/api.test.ts", "timeout_s": 120 }],
      "risk": "G1",
      "size": "S"
    }
  ]
}
```

必填顶层字段是 `repo`、`base_ref`、`packages[]`。每个包必须有 `id`、`title`、
`goal`、`scope.write`、`accept`、`risk`、`size`。常用可选字段：

- `deps` 声明包依赖；`milestone` 把包归入同一交付批次；
- `non_goals` 列出明确不做的事项（最多 5 条，每条 1–200 字符且含非空白字符），供编码和评审核对范围；
- `max_net_lines` 限制非测试、非生成代码的净增行数；
- `budget_min` 可为包内将军节点声明正整数分钟预算；缺省按 `size` 使用 S=30、M=45、L=60；
- `signoff:"human"` 声明人工签收；`review_reason` 保存用户要求独立评审的原话；
- `environment` 在派发前运行环境检查，可位于顶层或包内；
- `console` 选择评审路由池；`mode` 选择已支持的路由模式；
- `request_ref` 关联外部请求；`caps` 收紧执行能力；
- `scope.read_hint` 给出优先读取路径，不扩大写范围。

完整结构以 `schemas/plan.schema.json` 为准。将军节点到达时间预算后由 `supervise-tick`
按近期工作树进展续租一次；超限只写交回报告并唤醒一次 `wait`，不会取消或暂停 run。

## 控制台模型路由

支持的客户端为四端：`claude`、`codex`、`agy` 和 `grok`。plan 的 `console` 以显式值为准。
缺省时 `agy` 使用 `gemini` 控制台，`grok` 使用 `grok` 控制台，`claude`、`codex` 和普通 shell 使用 `claude` 控制台。
Orca 对话版 Neon 与终端 `agy` 共用 superagent 护栏和 `gemini` 控制台。
只有显式设置 `console: "codex"` 才使用 Codex 控制台，默认保留跨厂商评审。
生成的 run 快照保存该值，恢复时沿用。
用 `superagent models --mode auto` 查看实时候选顺序。

| 控制台   | 元帅       | 默认将军   | 正式评审                                  |
| -------- | ---------- | ---------- | ----------------------------------------- |
| `claude` | Claude 池  | ChatGPT 池 | 优先 Claude，ChatGPT 可接替               |
| `codex`  | ChatGPT 池 | ChatGPT 池 | ChatGPT 池，排除作者模型                  |
| `gemini` | Gemini 池  | ChatGPT 池 | 优先 Claude，ChatGPT 可接替，排除作者模型 |
| `grok`   | Grok 池    | ChatGPT 池 | 优先 Claude，ChatGPT 可接替，排除作者模型 |

Claude 和 Codex 控制台沿用预算降级规则。要固定 Neon 首发，设为 `single:gemini` 并关闭 `gemini_review`；要固定 Grok 首发，设为 `single:grok`。

`agy` 发起的 `job exec` 自动选模使用 Gemini 控制台，军师走 Gemini 评审池；`grok` 发起的 `job exec` 自动选模使用 Grok 控制台。将军默认走 Codex 池（Grok 默认自动分配为 0），可用 `--mode single:gemini` 显式选择 Neon，或用 `--mode single:grok` 显式选择 Grok。

### 手改模型路由

用 `superagent models init` 在 `$SUPERAGENT_HOME/model-routing.json`（默认
`~/.superagent/model-routing.json`）写入在服引擎的默认路由。权限为 `0600`，文件已存在时拒绝覆盖。

支持 `commander.by_console`、`coder.models`、`coder.share`、`reviewer.by_console`、
`reviewer.by_risk`、`gemini`（`command`、`review`、可选 `code`）、`grok`（`command`、`review`、可选 `code`）和 `offline`。每个出现的顶层键整体替换默认值。
例如只替换将军列表，按首选到最后兜底排列（模型名以 `superagent models --mode auto` 输出为准）。保留需要使用的派发模式所对应的供应商候选。

```json
{ "coder": { "models": ["<首选模型>", "<次选模型>", "<跨厂商备选模型>"] } }
```

保存后，下次 `run`、`quick`、带 `--role` 的 `job exec` 和 `plan draft` 立即读取。显式覆盖 `coder` 后，
`auto` 模式的 `run`、`quick` 与自动 `job exec --role general` 按比例在可用厂商间抽取首发。默认将 `coder.models` 里的厂商平分，抽中厂商的模型按配置顺序排在候选前面。比例为 0 的厂商仍可后备，`job exec` 仍只执行一次。未覆盖 `coder` 时将军仍只使用 Codex 池，Codex 已下线时按内置默认池顺序改用其余厂商。

`superagent models share codex=50` 将 Codex 设为 50%，`coder.models` 内其余两家各 25%（未列入 `coder.models` 的 `grok` 默认自动分配为 0）。可同时指定多家，`superagent models share equal` 恢复默认平分。用 `superagent models` 查看比例及当前不可用原因。已启动的 run 沿用冻结比例，后续新 run 和作业读取当前配置。
已有运行继续使用生成时的快照。文件缺失时使用引擎默认值。文件有误时拒绝新派发并报告路径、字段和原因。
`superagent models` 用 `user` 或 `engine` 标明每个角色候选列表的来源。

前端包可显式声明 `kind: "frontend"`，快捷派发用 `quick --kind frontend`。
`auto` 优先使用 `coder.by_kind.frontend.share`，缺省沿用全局将军路由。每个 run 冻结生效的配置。
`superagent models share --kind frontend gemini=70 claude=30` 设置比例，末尾改为 `equal` 删除该表。
`models` 显示已配置的前端比例，`run --json` 的 `coder_routes` 按包列出首发厂商和比例来源。

故障时用 `superagent models offline <codex|claude|gemini|grok>...` 下线一个或多个厂商，恢复后用 `online` 上架；
含不合法厂商时整条命令拒绝、文件不变。命令幂等，只增删顶层 `offline` 键，其他内容与权限不变。该键不进运行快照，
下次派发起元帅、军师、将军都剔除该厂商模型（`gemini` 覆盖 Neon）；在途任务的下一个节点也实时读取，
跳过已下线厂商并发 `vendor_skipped` 后改派，已产生工具副作用的节点仍停下不重放。下线 Claude 在路由上等同熔断，但不触发接手问询、不被探测清除。
剔除后无候选时拒绝派发，报错列出已下线厂商，不回退到已下线厂商。`superagent models` 标明已下线厂商。
agy 或 grok 启动前提缺失（可执行文件、受管 hook）时派发直接跳过对应候选，不加冷却；`superagent models` 显示具体问题。
记忆反思同样遵守该文件与 `offline`；Codex 已下线时 Claude 熔断接手不拉起 Codex 元帅，`rollover start` 拒绝沿用已下线厂商。

### 显式使用 Grok 将军

`grok` 已完整纳入四端体系（元帅、军师、将军与护栏/交接/用量），支持 `--mode single:grok` 显式运行，默认不在自动编码池中且默认自动分配为 0；未来升级或调整 Grok 模型池只需修改 `tiers.json`（或通过 `model-routing.json` 覆盖）。

在 plan 顶层设置 `"mode": "single:grok"` 并通过 `superagent run plan.json` 派发，或用 `superagent job exec --role general --mode single:grok --title <title> --prompt-file <file>` 运行一次性作业；用 `superagent models --mode single:grok` 查看实时候选。启动需要 PATH 上的 `grok` 及 `$GROK_HOME/hooks/superagent.json`（默认 `~/.grok/hooks/superagent.json`）中匹配且启用的受管 `PreToolUse` hook，任一缺失时节点报错。登录方式由用户的 `grok` 配置决定，引擎原样继承环境。

`grok` 每次开启新会话，修复通过任务卡和已有工作交接；正式评审沿用现有独立评审路由。在引擎安装检出根目录运行 `bun wetamp/src/install-hooks.ts --only grok --purge-v1` 可备份并撤下 `grok` 的受管 hook。

## 单次使用 Gemini Neon

```bash
superagent plan draft task.md plan.json > plan.receipt.json && superagent plan check plan.json
```

任务书须含仓库绝对路径、基线与可发给网关的材料。检查计划后执行 `superagent run plan.json`。
已有 plan 可加 `"gemini_review": true` 来启用正式评审。将军沿用原路由。
经网关的军师与起草进程继承 `AGY_LLM_GATEWAY_URL` 和已注入的 `AGY_LLM_GATEWAY_API_KEY` 或 `ANTIGRAVITY_API_KEY`。
军师只接收冻结任务材料、diff 和验收日志，检测到受限材料即失败。网关不可用或候选耗尽时切换至
该角色现有合格候选。元帅回执写 stdout，军师回执写入 run 的 `policy-attempts.json`。

### 显式使用 Neon 将军

在 plan 顶层设置 `"mode": "single:gemini"`。用 `superagent models --mode single:gemini`
查看候选，通过 `superagent run plan.json` 派发。启动需要 PATH 上的 `agy`、已安装且匹配的
引擎受管的 `PreToolUse` hook，任一缺失时节点报错。登录方式由用户的 agy 配置决定，引擎原样继承环境。

`agy` 每次开启新会话，修复通过任务卡和已有工作交接。护栏会拒绝结果无法遮蔽的工具。
此模式须关闭 `gemini_review`，正式评审沿用现有独立评审路由。

`agy` 的工具为 `read_file`、`write_file`、`edit_file`、`run_command`、`manage_task`、`finish`，没有内置的列目录、查找或搜索工具。
hook 进程非零退出时，本次工具调用失败。护栏脚本无法加载会导致全部工具调用失败，可用 `superagent health` 检查。
在引擎安装检出根目录运行 `bun wetamp/src/install-hooks.ts --only agy --purge-v1` 可备份并撤下 agy 的受管 hook。

### Neon 元帅与 Orca ACP

Orca ACP 会等后台命令结束才继续。Neon 元帅和 Codex 一样，在前台运行
`superagent wait <run> --timeout 3000` 或 `superagent inbox --wait --timeout 3000`。
终端 agy 与 Orca ACP 的 `Stop` 钩子会在存在待处理责任，或活跃 run、待答复问询缺少所需的前台等待进程时，
每回合最多强制 `continue` 一次。`PreToolUse` 仍会对同一事项提供一次兜底提醒。

ACP 通过 `PreToolUse` 的拒绝理由向模型送达工具调用期间的通知。交接、责任清单、30% 与 70% 上下文提醒
以 `SUPERAGENT 通知（非错误）` 送达。监督者通过同一入口送达 `【监督者纠偏】` 或 `【监督者暂停】`。
每条通知只送一次。终端 Neon 使用同一通知格式。按提示处理后重试工具。
交接完成后，旧会话的工具调用会持续被拒绝。

启用秘密防火墙时，ACP 命令须以 `. ~/.wetamp/jail/sa-redact.sh;` 开头。
ACP 在工具调用时检查已发送的最新用户输入，发现凭据会拦截本回合工具调用并提示轮换。
修改秘密扫描规则后，在引擎检出根目录用普通终端执行
`bun wetamp/src/secrets/build.ts ~/.wetamp/jail` 重建产物。AI 会话没有该目录写权限。

Neon 暂无压缩复位卡。终端 `/compact` 没有公开的完成事件，ACP 样本中也未见 compaction 事件。

Orca 对话版 Neon 的默认目录为 `~/Library/Application Support/orca/antigravity-chat`。
护栏位于 `config/hooks.json`，协议文件 `GEMINI.md` 软链到 `~/.gemini/GEMINI.md`。
涉及 Orca 护栏安装的测试须把 `ORCA_USER_DATA_PATH` 指向测试临时目录。

## 元帅微改与排查护栏（G-1）

`tiers.json` 的 `policy.commander_gate.investigate_calls` 设置默认排查上限。
元帅首次调用工具时记录会话的 Git 工作树基线，HEAD 变化后重建。后续调用比较已暂存和未暂存的改动，
按 `micro_edit` 的 30 行或 2 个文件、禁止新建代码文件及 `risk_paths` 判断是否超限。原生结构化编辑
仍在执行前计量。仓库外的计划和 scratch、仓库内的豁免路径不计。超限后可用只读 Git 查看、等待、交接和
派单命令，例如 `superagent quick --card <card.md> --accept "<cmd>" --scope "<glob>"`。

文件读取、搜索、代码索引和 shell 排查段共享每会话预算。对引擎证据和共享记忆的文件读取豁免。
Shell 分类会拆开管道、连接命令和 `bash -lc` 的内容，并处理 `env`、`timeout` 等包装命令。
`cd`、`pwd`、`echo` 等中性命令不计费。内联脚本计入排查，实际改动由下次工具调用核对。

- 纯排查超出预算时拒绝，例如 `cd repo && git log -3`。含引擎操作或测试、构建等执行段时放行，
  其中独立排查段继续扣减，例如 `git status && bun test`。
- 执行或引擎输出后的管道格式化不计费，例如 `bun test | tail -20` 和 `superagent status | head`。
- `superagent run`、`quick` 或 `job exec` 成功后复位排查预算。

用户明确授权后，在当前元帅会话运行 `superagent grant <次数> --reason '<用户原话>'`。
次数须为正安全整数。授权保留本会话已用次数，派单成功重置用量后仍沿用授权上限。

`policy.commander_gate.rules` 可覆盖内置命令分类，按去除包装后的 argv 匹配最长前缀。
例如 `[{"prefix":["sqlite3"],"class":"read"},{"prefix":["git","log"],"class":"exec"}]`。
可用类别为 `read`、`exec`、`neutral`。
`read_tools` 替换内置读工具名单，例如 `["Read","Grep","mcp__cgm-code__*"]`，尾部 `*` 表示前缀匹配。

在 `block` 模式下，剩余两次或更少时每轮提醒一次。预算用完后，拒绝消息列出最近三次计数的类别，
只保留命令或工具类别标签。可在后台运行
`superagent job exec --title "<标题>" --role general --prompt-file <卡片> --output <结论文件>`。
Claude 的 Agent 和 Task 在此模式下会被拒绝。

派生会话不受 G-1 限制。守卫读取 wetamp-bot 自有的 `~/.config/wetamp-bot/tasks/*.repo.json`，解析路径后将工作目录位于 `wt` 且 `wt` 与 `repo_path` 不同的会话识别为派生会话。wetamp-bot 无需依赖 superagent。
设 `SUPERAGENT_ALLOW_COMMANDER_WRITE=1` 可放行 G-1，
设 `mode: advisory` 可降级为提示。计量或解析出错时提示并放行，原有安全护栏仍适用。

## 引擎稳定性探测

`superagent engine probe G1|G2` 保留晋升探测。用 `superagent engine probe --console gemini --scenario repair` 选择控制台和场景。控制台支持 `claude`（默认）、`codex`、`gemini`、`grok`。场景支持 `simple`、`repair`、`review`、`scope`，其中 `scope` 以等待范围审批为成功。

`superagent engine probe --matrix [--parallel N]` 默认串行对照 Claude 和 Gemini。每个场景独立计时，G1 最多 15 分钟，G2 最多 30 分钟。JSON 写入 stdout，可读对照写入 stderr。每次探测的临时仓库和证据保存在 `$SUPERAGENT_HOME/probes/`。

## 评审

只有实际 diff 命中 `tiers.json` 的 `policy.risk_paths`、包含 git mode `160000`（子模块）或
`120000`（符号链接）变更，或用户本轮明确要求时才触发独立评审。合格独立评审结果为 `PASS`，
且评审模型不同于全部实际作者。评审池耗尽时对抗自审结果为 `DEGRADED_PASS`，带评审债集成，
不算合格独立评审。`quick` 用 `--review-reason` 保存用户原话：

报告概览中的 `efficiency_telemetry` 累积四维面板，分别按角色首次编辑、未识别动作排行、
仓库/验收工具链和版本/规模展示。

```bash
superagent quick --card <card.md> --accept "<cmd>" --scope "<glob>" --review-reason "<用户原话>"
```

plan 包使用非空 `review_reason`。`risk:"G2"`、`mode:"strict"` 和 `review:true` 本身不触发评审。

## 退出码

|  码 | 含义     | 动作                                     |
| --: | -------- | ---------------------------------------- |
|   0 | 完成     | 检查交付回执                             |
|   1 | 失败     | 看 `brief` 的失败节点与证据，修复或重试  |
|   2 | 取消     | 核对取消来源                             |
|   3 | 待决策   | 按 `state`、`reason`、`next_action` 处置 |
|   4 | 运行中   | 继续 `wait`                              |
|   5 | 别名漂移 | 运行 `health`，重跑安装或移除 repo 覆盖  |
|  64 | 用法错误 | 按紧凑帮助修正参数                       |
|  75 | 暂拒启动 | 未创建 run，稍后重试同一启动命令         |

## 状态处置

`brief` 和 `status` 返回的 `next_action` 是当前状态的处置入口；动作前先核对 owner 与证据。

| 状态                                                       | 含义                       | 常用动作                                        |
| ---------------------------------------------------------- | -------------------------- | ----------------------------------------------- |
| `held:human`                                               | plan 声明人工签收          | `superagent decide <run> approve` 或 reject     |
| `held:environment`                                         | 环境检查失败               | 修好环境后 `superagent decide <run> retry`      |
| `held:gate` / `held:scope` / `held:rework`                 | 验收、范围或返工需要决定   | 按证据 approve，或带包与提示 retry              |
| `held:paused`                                              | 显式暂停                   | `superagent resume <run>`                       |
| `held:target_dirty` / `target_dirty`                       | 目标检出有操作者改动       | 清理归属后重新 land                             |
| `held:owner_unknown` / `owner_lost`                        | 执行 owner 不明确或已丢失  | 先对账，再 recover                              |
| `held:recovery_admission_unknown` / `held:reclaim_pending` | 恢复接纳或回收续授权未确认 | 对账后 `recover --reconciled`；不确定就停下报告 |
| `held:engine_suspect`                                      | 引擎判定与验收矛盾         | 看 `brief` 证据，按引擎缺陷处理，不重跑规避     |
| `sync_conflict` / `target_advanced` / `review_stale`       | 实时目标 tip 无法直接组合  | 按 `next_action` 重同步或重验                   |

重试可缩小到包并附修复提示：

```bash
superagent decide <run> retry --pkg <id> --hint "<evidence-backed hint>"
superagent recover <run> --reconciled
superagent cancel <run> --reason superseded
superagent abandon <run> --reason "<reason>"
```

`cancel --reason` 只接受标签：unstated、superseded、replaced、deadline、operator、test、duplicate、obsolete、rejected。
`abandon --reason` 接受自由文本，用于终止 paused/failed 的 run。
`recover` 只接纳已确认失去 owner 且副作用完成对账的 run；live 或 unknown owner 会拒绝。
租约交回后可再次 `superagent wait <run>`，或显式执行 `superagent cancel <run> --reason operator`。

## 常见拒绝

- 写范围与未集成 run 重叠：先协调；确认可并行时用
  `superagent run <plan.json> --allow-overlap "<具体原因>"`。
- repo 不在允许根目录：调整 `SUPERAGENT_WRITE_ROOTS` 或使用允许路径。
- 别名漂移：运行 `superagent health --cwd <repo>`，再重跑 `install.sh` 或移除目标 repo 的别名覆盖。
- `scope_violation`：批准准确 diff，或把必要路径写进后续 plan 并 adopt；不要靠放宽验收掩盖。
- worker 角色：只能读取状态，回到 controller 启动和处置 run。

## 协作与用户决策

```bash
superagent owner <path>
superagent claim <path>
superagent claim <path> --takeover --reason "<用户授权原话>"
superagent release <path>
superagent handoff --to <path> --kind task --title "<title>" --body-file <file>
superagent broadcast "<消息>" --ttl 120
superagent broadcast --list
superagent broadcast --clear [id]
superagent inbox --wait --timeout <seconds>
superagent inbox --ack <id> accepted --note "<note>"
```

owner 离线时用普通 `claim`；在线或未知时不得自行接管。`wait` 因未答复的交接返回 3 时，先逐条 ack 再重新等待。需要用户选择时创建签名问询，
随后等待 inbox；通知通道不可用时保持挂起，在本地取得明确选择后回填：

```bash
superagent ask --source <source> --title "<title>" --body "<body>" --callback <ref> --expires-at <ISO8601> --option "yes=继续" --option "no=停止" --recommend yes --why "<理由>"
superagent ask status <id>
superagent ask answer <id> <option>
superagent notify --id <id> --title "<title>" --body "<body>"
```

问询也可用 `--spec <file>` 一次传入（不能与上面的字段参数混用）。标题与正文写清项目、事件、选项后果。`notify` 只发只读告警，不代替决策。

mini/dev worker 可独立运行 `superagent notify`。已发送的 `--id` 在本机持久化去重，
未送达时以非零退出，可用相同 `--id` 重试。发布凭据优先读
`~/.config/superagent/ntfy-publisher.token`，文件缺失时读 `SA_NTFY_PUBLISHER_TOKEN`，
环境变量为空且进程在 AI 沙箱外时，读取 1Password 同步到本机登录钥匙串的同名凭据。

## 辅助入口

2026-11-24 起，新 run id 中的时间默认为台北时间，此前为 UTC。`SUPERAGENT_TIMEZONE` 可覆盖引擎用于编号、面向人的钟点和每日统计的时区，默认 `Asia/Taipei`。历史 run id 保持原样，时间筛选和排序以各 run 的 ledger 时间为准。

- `superagent jobs --all` 查看登记作业；
- `superagent models --mode auto` 查看路由模型；
- `superagent report --since <YYYYMMDD|ISO>` 查看运行质量与效率口径；
- 夜报在引擎时区 02:00 后认领当天首轮，`superagent nightly-evolve` 可提前认领；`superagent report` 的 `latest_night_report` 指向最新文件。
- 夜报复用 `report` 的终态首次通过判定、验收通过包的加权 token 和逻辑 run 耗时。首次通过率单列操作者取消和被取代的 run。每包耗时是已集成 run 的总耗时除以包数。
- `attribution` 只使用派单时的特征。验收命令数和写范围 glob 数分为 0、1–3、4+ 三档。`failure_reasons` 按首次未通过 run 的包数统计原因占比，同一个包可计入多个原因。
- 夜报的 `models` 记录本地与远程提炼状态，`sources` 记录各来源试验结果。本地提炼通过 Archon 的 Pi provider，需要在 Pi 的 `models.json` 注册 `splash/qwen4-35b-a3b`，使用 `openai-completions` 和 `http://127.0.0.1:18081/v1`。本地注册缺失时，远程提炼仍可运行。
- 每个提炼来源记录 `no_output`、`schema_invalid`、`all_filtered`、`produced` 或执行状态，以及候选数量、过滤原因、模型、token 回执和工作流证据路径。缺失的用量回执保留为 `null`。
- `superagent memory import <file>` 接收候选数组（`id`、`merged_ids`、`content`）。可用 `applicability: "all"` 或非空标签数组覆盖原作用域。省略时保留现有范围，仅更新作用域会保留既有试验数据。实际写入前备份经验账本，合并成员保留历史并退出注入。超过 30 条可注入经验时拒绝整批。
- 注入按任务标题、目标、写范围与经验适用条件及正文的词面重合度排序，再按 Wilson 上界排序。临时仓库、fake run 和私有项目不纳入经验试验或夜报指标。
- `superagent intake list --repo <path>` 查看仓库 intake 任务；`superagent intake show <task-id> --repo <path>`、`superagent intake backlog --repo <path>` 与 `superagent intake context --repo <path>` 查看详情、待办与上下文；`superagent intake receive <payload.json>` 与 `superagent intake apply <payload.json>` 接收并应用结构化输入；
- `superagent debt list [--repo <path>] [--open] [--json]` 列出稳定债 ID；`superagent debt close <id>... --reason <text>` 显式关闭。计划包可用 `closes_debt: [<id>]` 在成功集成后关闭；
- `superagent quota` 查看当前配额投影；
- `superagent rollover start --reason "<reason>"` 创建会话换手令牌。
- Orca 中的 Neon 元帅（终端 agy 和 Orca 对话版）首次超过 70% 上下文用量时，护栏会拒绝一次工具调用并附上 `superagent rollover start` 换会话指令。用量每再增加窗口的 10% 时提醒一次。用户也可手动要求换会话，使用 `superagent rollover start --user "<原话>"`。Orca 使用默认模型启动接手会话，接手时移交已有的会话 scratch。已有监督登记时须先解除登记。

完整参数看 `superagent --help`；运维命令看 `superagent --help --all`。

## 1Password 凭据同步

每台机器先在普通 TTY 终端运行 `superagent secret init-op`，按返回命令把只读
`AI-Agents` 服务账号 token 保存到本机。controller 和 `--remote-hooks` 安装会在 GUI
会话中每 30 分钟运行一次增量同步，含空候选保护的 `--prune`。
手动同步时可用 `superagent secret sync --vault AI-Agents`，加 `--prune` 只清理由同步创建的名字。
运行 `superagent secret sync --host <ssh别名> --host <ssh别名>` 立即同步本机和指定主机，
回执中的 `local` 代表本机。远端使用已安装的 LaunchAgent 和它的默认保管库。
`--dry-run` 预演本机同步并检查远端 LaunchAgent。AI jail 禁止直接运行 `op` 和访问钥匙串。
