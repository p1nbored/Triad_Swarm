# Triad Swarm 构建计划

## 1. 原则与开发边界
- **合规调用**：仅使用 Antigravity 官方插件接口（`plugin.json`、`mcp_config.json`、`hooks.json`、`MCP App`）及 `claude` / `codex` 官方 CLI 参数；子进程剔除 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`，禁用 `--bare`，走本机 OAuth 订阅。
- **双端并行目录切分**：
  - **AGY 构建范围**：`plugin.json`、`mcp_config.json`、`hooks.json`、`assets/`、`rules/`、`skills/`、`agy-server/`、`ui/`
  - **Claude 构建范围**：`models.json`、`schemas/`、`engine/`

## 2. 模型分工路由
- **顶层交互、全仓测绘与安全终审**：Antigravity `Gemini`（需求收敛、产出 `context_pack.md`、参与规划提案、高敏代码安全审计、终局汇报）。
- **总控编排**：Claude Code `Fable`（采用短会话 + `.triad/beads/` 磁盘交接卡驱动；负责方案融合、接口契约冻结、DAG 派发、终审后下一步裁决）。
- **子代理战队**：
  - **前端设计 & UI**：`Fable` 主设 + `--agents` 指挥 `Opus`（SVG/CSS 代码优先，完工触发 `browser` 实机验收）。
  - **后端开发**：`Fable` 冻结接口契约 -> Codex `Astra` 实现核心引擎 -> `Fable` 集成装配。
  - **高难攻坚**：Bug 强制先红后绿（Red-to-Green）；核心难题采用 `Fable` 与 `Astra` 双平行 Git Worktree 竞速择优。
  - **中等任务**：`Opus` 独立 Worktree。
  - **极简任务**：`Sonnet` 独立 Worktree。
  - **多模态与实机**：GPT + Gemini 双引擎生图（专长分派 / 主视觉比稿）；AGY `browser` 实机截图走查；Gemini `Flash` 实时文档检索。
- **整体终审**：`Astra`（`-s read-only` 严格盲审）+ 隔离只读 `Fable`（+ 按需 Gemini 视觉/安全审阅）-> 呈交 `Fable` 主控裁决下一步 -> 收官提炼棘轮规则并唤醒顶层 `Gemini` 汇报。

## 3. 核心流水线
1. **弹性分级**：`Tier S`（单切片直通）、`Tier M`（跳过竞标直入契约冻结与 DAG）、`Tier L/XL`（完整三方竞标）。
2. **三方规划融合（`Tier L/XL`）**：`Gemini` / `Claude Fable` / `GPT Astra` 独立提交方案 -> `Astra` 压力测试砍除过度设计 -> `Fable` 选定主基座并融合另两家优点。
3. **契约冻结与并行执行**：`Wave 0` 提交共享类型与接口桩 -> 各子代理在独立 `.triad/worktrees/<slice_id>` 执行 -> 本地编译/测试/反假测试硬门禁 -> 独立预合入树验证。
4. **盲审收敛锁**：仅附带具体触发路径的 `P0/P1` 可拦截（`P2/P3` 记账放行）；第 2 轮仅核验首轮问题与补丁回归；主控可签发否决放行；最多返工 2 轮，超限停机交用户拍板。

## 4. 跨端共享状态契约（`<workspace>/.triad/runs/<mission_id>/`）
- **状态黑板**：`board.jsonl`（`@mention` 与 `#seq` 消息流）、`members.json`（成员状态与实时动作）、`view.json`（面板概览投影）、`beads/`（短会话交接卡）。
- **异步事件信箱**：`events/outbox/*.req.json`（Engine 请求 AGY 执行提案/Browser/生图/安全审阅/完成通知）与 `events/inbox/*.res.json`（AGY 回写结果）。
- **Engine CLI（`engine/bin/triad-engine`）**：提供 `doctor`、`start`、`reply-event`、`intervene`、`report` 五个标准子命令供 `agy-server` 调用。

## 5. 双端构建清单
- **AGY 部分**：
  1. `plugin.json`、`mcp_config.json`、`hooks.json`（任务锁期间拦截顶层会话直接写业务源码 + `Stop` 闸机）。
  2. `agy-server/`：暴露模型调度 MCP 工具、App 增量轮询/控制工具及 `ui://triad-swarm/board.html`（挂载 `aux_pane` 与 `global`）。
  3. `ui/`：复刻原生 Swarm 主题与五视图（`Overview`、`Board`、`Members`、`Graph`、`Arena & Reviews`）。
  4. `rules/AGENTS.md` 与 `skills/triad/SKILL.md`：注册 `/triad`、生成 `context_pack.md`、沙箱事件休眠唤醒与终局汇报。
- **Claude 部分**：
  1. `models.json` 与 `schemas/*.schema.json`。
  2. `engine/`：实现三文件四游标黑板、`Beads` 状态卡、分级与三方规划融合器、`Wave 0` 与 Git Worktree 隔离器、六路子代理调度器、本地反作弊门禁、四重收敛盲审器、棘轮规则提炼器及 `triad-engine` CLI。
