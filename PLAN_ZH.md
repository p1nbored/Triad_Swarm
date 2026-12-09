# Triad Swarm 工程构建计划 (ZH)

## 1. 系统约束与安全红线
- **零二进制篡改**：100% 使用 Antigravity 官方插件接口（`plugin.json`、`mcp_config.json`、`hooks.json`、`@modelcontextprotocol/ext-apps`）与 `claude` / `codex` 公开 CLI 参数。严禁修改客户端二进制或破解 Feature Flag。
- **纯订阅通道隔离**：衍生 `claude` 与 `codex` 子进程时，必须从环境变量中剔除 `ANTHROPIC_API_KEY` 与 `OPENAI_API_KEY`，且严禁向 `claude` 传递 `--bare`（保留 macOS Keychain OAuth 订阅登录态）。
- **双端零冲突并行开发边界**：
  - **AGY 构建会话独占目录**：`plugin.json`、`mcp_config.json`、`hooks.json`、`assets/`、`rules/`、`skills/`、`agy-server/`、`ui/`
  - **Claude Code 构建会话独占目录**：`models.json`、`schemas/`、`engine/`

---

## 2. 模型路由与职责矩阵

| 角色 / 任务分档 | 绑定运行时与模型 | 输入契约 | 核心职责与输出 |
| :--- | :--- | :--- | :--- |
| **顶层交互 & 测绘 & 红队** | Antigravity `Gemini 4 Carbon` | 用户原始输入 / 终局战报 | 1. 收敛需求；2. 生成 ≤2KB 全仓爆炸半径地图 `context_pack.md`；3. 提交 `Tier L/XL` 规划提案 A；4. 高敏代码安全/内存红队终审；5. 向用户做终局汇报。 |
| **弹性分级路由 (`Triage`)** | `engine` + `Carbon` | `context_pack.md` + 任务书 | • `Tier S` (≤30 行单点修改)：直通单切片 `Sonnet`/`Opus` + 本地门禁；<br>• `Tier M` (2~5 文件常规功能)：跳过三方竞标，直入 `Wave 0` + `Fable` 拆解；<br>• `Tier L/XL` (新架构/跨端重构)：启动三方平行提案竞标。 |
| **三方规划竞标与融合** | `Carbon` + `claude (fable)` + `codex (astra)` | 中立问题与约束书 | 1. 三方背靠背独立输出 `proposal_{gemini,claude,gpt}.json`；<br>2. `Astra` (`-s read-only`) 执行反过度设计压力测试；<br>3. `Fable` 选定 1 份主基座（Base Winner）并融合另两家优点输出 `master_plan.json`。 |
| **无脑雾总控 (`Ralph Loop`)** | `claude -p --model fable` | `.triad/beads/` 磁盘交接卡 | **禁用超长单一会话**。每次拉起上下文 <15% 的全新短实例读取状态卡：执行 `Wave 0` 接口契约冻结、派发 DAG 波次、裁决终审结果（含 `OVERRULE_AND_APPROVE` 否决权）。 |
| **Squad 1 · 前端设计 & UI** | `claude --model fable` + `--agents` (`opus`) | 冻结契约 + 设计规范 | `Fable` 定 Design Tokens 与骨架，指挥 `Opus` 并行实现组件。**强制 SVG/CSS 代码优先**；仅写实配图/贴图调双生图组；完工必触发 `browser` 实机截图验收。 |
| **Squad 2 · 后端开发** | `claude (fable)` -> `codex exec -m astra` | `Wave 0` 冻结接口桩 | **严禁混改同一层**：`Fable` 冻结接口类型与边界 -> `Astra` 依据高约束规格书独立实现核心引擎/SQL/并发逻辑 -> `Fable` 完成跨层装配。 |
| **Squad 3 · 最艰巨攻坚** | `claude (fable)` + `codex (astra)` | 失败复现用例 / 性能基线 | Bug 类强制 **先红后绿（Red-to-Green 复现测试）**；算法/架构难题采用双平行 Git Worktree 竞速（Arena），以实测基准胜出者合入。 |
| **Squad 4 · 中等任务** | `claude -p --model opus` | 窄切片规格书 | 独立 Git Worktree 实现常规业务模块、重构与配套单测。 |
| **Squad 5 · 极简任务** | `claude -p --model sonnet` | 窄切片规格书 | 独立 Git Worktree 秒级处理配置、类型补全、脚手架与文档同步。 |
| **Squad 6 · 多模态与实机** | GPT 生图 + AGY `browser` / `image-generator` / `Flash` | `.triad/events/outbox/` 事件 | • **生图**：文字排版/UI/透明贴图用 GPT，写实氛围用 Gemini，主视觉双路比稿由前端 `Fable` 择优；<br>• **实机 QA**：AGY `browser` (`Flash`) 访问 `localhost` 点击走查并截图；<br>• **侦察**：`Flash` 联网查最新 SDK 文档。 |
| **联合盲审与棘轮收官** | `codex (astra -s read-only)` + 隔离只读 `fable` (+ 按需 `Gemini`) | 验收契约 + Raw Diff + 测试日志 | 剥离编写者辩解文本执行**严格盲审**（含 UI 附实拍截图审阅；高敏附 Carbon 安全审计），受**四重防死循环锁**约束；收官提炼 ≤3 行 **棘轮防坑规则（Ratchet）**。 |

---

## 3. 跨端共享协议（AGY ↔ Claude 唯一接口契约）

### 3.1 目录全貌
```text
/Users/taojuguo/.gemini/antigravity/scratch/triad-swarm/
├── PLAN_ZH.md                       # 中文构建计划
├── PLAN_EN.md                       # 英文构建计划
├── plugin.json                      # [AGY 负责] Antigravity 插件清单
├── mcp_config.json                  # [AGY 负责] 注册 triad_swarm MCP 服务
├── hooks.json                       # [AGY 负责] PreToolUse 源码写入锁 + Stop 闸机
├── assets/logo.svg                  # [AGY 负责] 插件图标
├── rules/AGENTS.md                  # [AGY 负责] 顶层 Gemini 职责协议
├── skills/triad/SKILL.md            # [AGY 负责] /triad 命令与事件响应标准流
├── agy-server/                      # [AGY 负责] MCP Server + MCP App 资源宿主
├── ui/                              # [AGY 负责] 1:1 原生 Swarm 风格单文件副面板前端
├── models.json                      # [Claude 负责] 模型别名与分级阈值配置
├── schemas/                         # [Claude 负责] 全链路 JSON Schemas
└── engine/                          # [Claude 负责] 核心调度引擎 (暴露 engine/bin/triad-engine CLI)
```

### 3.2 运行时状态总线（`<workspace>/.triad/runs/<mission_id>/`）
1. **`board.jsonl`**（追加写，每行 1 个 JSON）：
   `{"seq":1,"ts":"ISO8601","agent":"fable-master","role":"coordinator","model":"claude-fable","text":"@be-astra 请实现 #1 冻结契约","mentions":["be-astra"],"refs":[1],"channel":"main"}`
2. **`members.json`**（原子覆盖写）：
   `{"title":"任务标题","tier":"L","phase":{"index":2,"total":4,"label":"Worktree 并发攻坚"},"members":{"fable-master":{"role":"coordinator","model":"fable","provider":"claude-20x","status":"working","activity":"Compiling Wave 1 DAG","steps":4,"last_read_seq":3,"updated_at":"ISO8601"}}}`
3. **`view.json`**（供 UI `Overview` 与 `Arena & Reviews` 直接投影，≤64KB）：
   包含 `version`、`as_of_seq`、`headline`、`tier`、`phase`、`attention[]`（`429` / `stuck` / `escalation`）、`workstreams[]`（切片状态与 `files[]`）、`screenshots[]`、`proposals`（三方提案与融合溯源）、`reviews`（盲审裁决记录）、`ratchet`（提炼的防坑规则）。
4. **`beads/mission_state.json` & `beads/handoff_<step>.json`**：
   保存 `Ralph Loop` 短会话交接卡：`{objective, frozen_contracts[], completed_slices[], active_failures[], review_round, locked_r1_issues[], next_decision_required}`。
5. **双向事件信箱（Engine ↔ AGY 异步桥）**：
   - `events/outbox/<event_id>.req.json`：由 `engine` 写入，包含 `type` ∈ `NEED_GEMINI_PROPOSAL | NEED_BROWSER_QA | NEED_IMAGE_GEN | NEED_SECURITY_AUDIT | USER_ESCALATION | MISSION_COMPLETE` 及 `payload`。
   - `events/inbox/<event_id>.res.json`：由 AGY 处理完成后写入结果，唤醒 `engine` 继续推进。

### 3.3 `engine/bin/triad-engine` CLI 接口契约（供 `agy-server` 调用）
- `triad-engine doctor --json`：校验 `claude` / `codex` OAuth 登录态（确认未混入 API Key）、Git 版本与模型可用性。
- `triad-engine start --workspace <path> --mission-file <brief.json> --run-dir <dir>`：后台拉起编排守护进程，立即返回 `{"mission_id","pid","run_dir"}`。
- `triad-engine reply-event --run-dir <dir> --event-id <id> --file <res.json>`：向守护进程回传 Gemini 提案或子代理（Browser/生图/红队）结果。
- `triad-engine intervene --run-dir <dir> --action <pause|resume|abort|inject> [--note <text>]`：响应侧边栏 UI 人工干预。
- `triad-engine report --run-dir <dir> --json`：输出终局高信噪比结构化简报。

---

## 4. 四重防死循环盲审协议（双方必须严格对齐的硬规则）
1. **严重度实证门槛**：Review Schema 强制区分 `P0_CRITICAL` / `P1_BLOCKING`（必填 `repro_scenario` 具体崩溃或违约触发路径）与 `P2_ADVISORY` / `P3_NIT`。无 `P0/P1` 时强制判定为 `APPROVED_WITH_NOTES` 直接放行。
2. **第 2 轮增量收敛锁（Delta-Only Lock）**：Round 1 锁定 `locked_r1_issues[]`；Round 2 复审提示词与校验器仅允许核验 `locked_r1_issues[]` 修复状态及补丁行新增回归，丢弃对未改动代码的发散挑刺。
3. **主控反过度设计否决权**：`Fable` 主控可签发 `OVERRULE_AND_APPROVE`（需记录 `overrule_reason` 写入终局报告）。
4. **硬性 2 轮上限熔断**：整体返工超过 2 轮仍有未决 `P0/P1` 时，立即写 `USER_ESCALATION` 事件停机交人类裁决。

---

## 5. 分包构建清单

### Workstream A：Antigravity (AGY) 部分构建任务（在新 AGY 会话中执行）
1. **插件清单与生命周期护栏**：
   - 编写 `plugin.json`（名称 `triad-swarm`，含图标与 3 条 `suggestedPrompts`）与 `mcp_config.json`（启动 `agy-server`，传入 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}`）。
   - 编写 `hooks.json`：`PreToolUse` 检查 `<workspace>/.triad/active.lock`，锁存在时 `deny` 主会话对业务源码路径的 `edit_file` / `write_file`（放行 `.triad/` 与 `<artifact_dir>`）；`Stop` Hook 确保未消费完本地回传事件前不提前断流。
2. **MCP Server (`agy-server/`)**：
   - 暴露模型侧紧凑工具：`triad_open_panel`、`triad_start_mission`、`triad_submit_event_result`、`triad_intervene`、`triad_get_report`。
   - 暴露 App 专属工具（`visibility: ["app"]`）：`app_poll_board`（支持 `etag` 与 `since/tail` 增量拉取 `board.jsonl`、`members.json`、`view.json`）、`app_control_mission`（暂停/继续/终止/批注）。
   - 注册 `ui://triad-swarm/board.html` 资源（`text/html;profile=mcp-app`），挂载 `aux_pane`（右上角 `+` 菜单）与 `global`（左侧全局栏）双入口。
3. **1:1 原生 Swarm 风格副面板 (`ui/`)**：
   - 使用 `@modelcontextprotocol/ext-apps` + Vite 单文件打包，同步宿主深浅色 CSS 变量。
   - 实现 5 个标签页：`Overview`（阶段进度、429/Stall 系统告警条、切片卡片联动 `com.google.antigravity/toggle-aux-pane` 打开 `fileView`、Browser 截图时间轴）、`Board`（`@mention` 群聊流、`#seq` 锚点跳转、角色过滤）、`Members`（模型/订阅徽章 + `Shimmer` 微光实时动作条）、`Graph`（`@mention` 脉冲拓扑与滑块回放）、`Arena & Reviews`（三方提案对比、盲审红绿报告、棘轮采纳按钮）。
4. **规则与技能 (`rules/AGENTS.md` & `skills/triad/SKILL.md`)**：
   - 定义 `/triad` 斜杠命令与自然对话派单流：生成 ≤2KB `context_pack.md` -> 调 `triad_start_mission` -> 启动默认沙箱后台事件监听脚本等待 `events/outbox/*.req.json`（零轮询 0 Token 待机）-> 自动响应原生 `browser` / `image-generator` / `Flash` 子代理请求 -> 收到 `MISSION_COMPLETE` 后向用户结构化汇报并解除 `active.lock`。
5. **挂载部署**：软链或安装至 `~/.gemini/config/plugins/triad-swarm` 并通过 Language Server `RefreshMcpServers` 验证加载。

### Workstream B：Claude & Codex 引擎部分构建任务（交由 Claude Code 执行）
1. **配置与强类型契约 (`models.json` & `schemas/`)**：
   - 编写 `models.json`（集中配置 `fable`、`opus`、`sonnet`、`astra` 模型名、超时与并发上限）。
   - 编写 JSON Schemas：`mission_brief`、`proposal`、`master_plan`、`dag_plan`、`bead_handoff`、`blind_verdict`、`ratchet_rule`。
2. **黑板与无脑雾状态机 (`engine/src/board_store.ts` & `beads_state.ts`)**：
   - 实现原子锁安全的 `board.jsonl` 追加写、4 游标追踪、`members.json` 与 `view.json` 实时刷新，以及 `QUOTA_RE` (`429/rate limit`) 嗅探暂停与断点续跑。
   - 实现 `Ralph Loop` 交接卡读写器，确保每次调用 `claude` 或 `codex` 上下文精简在 15% 以内。
3. **分级与三方规划竞技场 (`engine/src/triage_arena.ts`)**：
   - 实现 `Tier S/M/L/XL` 判定；`Tier L/XL` 时并发向 `events/outbox/` 请求 Gemini 提案、拉起 `claude -p --model fable --permission-mode plan --json-schema` 与 `codex exec -m astra -s read-only --output-schema`，完成 `Astra` 毒舌压力测试与 `Fable` 主基座择优融合。
4. **Wave 0 契约冻结与 Git Worktree 管理器 (`engine/src/wave0_worktree.ts`)**：
   - 创建任务集成分支 `triad/<mission_id>`；执行 `Wave 0` 提交共享接口桩并通过类型检查。
   - 为每个窄切片创建 `.triad/worktrees/<slice_id>`，校验 `owned_paths` 越界修改，并在独立预合入树（Reconciliation Worktree）验证通过后再快进合入集成分支。
5. **六路特种兵团执行器 (`engine/src/squad_runners.ts`)**：
   - 封装纯净订阅环境执行器（剥离 API Keys，解析 `claude --output-format stream-json --forward-subagent-text` 与 `codex exec --json` 实时更新 `Members` 微光动作条）。
   - 按第 2 节矩阵实现：前端 `Fable` + `--agents` `Opus`（SVG 优先）、后端 `Fable -> Astra` 串并咬合、攻坚组 `Red-to-Green` + 双 Worktree Arena、中等 `Opus`、极简 `Sonnet`，以及通过 `events/outbox/` 调度 GPT+Gemini 生图比稿与 AGY `browser` 实机验收。
6. **本地反作弊门禁、严格盲审与棘轮提炼 (`engine/src/review_ratchet.ts`)**：
   - 本地门禁：跑编译/Lint/测试 + 静态拦截 `.skip` / `.only` / 空断言假测试（失败直接本地打回，0 终审额度消耗）。
   - 联合盲审：构造纯净盲审包（仅含契约 + Raw Git Diff + 测试实证），并发调度 `codex exec -m astra -s read-only` 与全新只读 `claude -p --model fable`，执行第 4 节四重防死循环收敛锁与 `Fable` 主控下一步裁决；若有修复过的 `P0/P1`，收官自动生成 `ratchet_rule`。
7. **CLI 封装与自测 (`engine/bin/triad-engine`)**：
   - 封装第 3.3 节全部 CLI 子命令，编写单元测试与 Mock 流水线集成测试确保 `doctor` -> `start` -> `report` 全链路跑通。

---

## 6. 双端联调验收清单
1. `triad-engine doctor --json` 返回 Claude 20x 与 Codex 5x 均为 OAuth 订阅态且无 API Key 污染。
2. Antigravity 右上角 `+` 菜单成功打开 `Triad Swarm` 副面板，深浅色主题切换正常。
3. 触发 `Tier S` 任务：自动跳过三方规划，90 秒内单切片过门禁完成汇报。
4. 触发 `Tier L` 全栈任务：面板实时依次呈现三方提案与融合 -> `Wave 0` 契约冻结 -> 前端 `Fable+Opus` 与后端 `Astra` 并行 Worktree 微光闪烁 -> `browser` 实机截图上屏 -> `Astra+Fable` 严格盲审收敛放行 -> `hooks.json` 全程阻止顶层 Gemini 直接改源码 -> 顶层 Gemini 自动唤醒输出终局汇报与棘轮建议。
