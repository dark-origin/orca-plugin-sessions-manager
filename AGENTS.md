# 仓库开发规范

本文件是 `orca-plugin-rpi-sessions` 的贡献者指南。本插件在 Orca 侧边栏中列出并恢复 RPI 与 Codex 的 agent 会话。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `main.mjs` | Worker 入口，注册全部 `orca.panels.handle(...)` 请求处理器（`sessions.list`、`sessions.catalog`、`sessions.focus`、`sessions.resume` 等） |
| `src/agent-runtime.js` | 把会话映射到活动终端，判断当前会话，负责聚焦与恢复 |
| `src/session-catalog.js` | 扫描 RPI 与 Codex 历史文件，产出统一的会话对象 |
| `src/session-watcher.js` | 轮询会话文件并派发变更事件 |
| `src/workspace-paths.js` | 解析已迁移的 `cwd` 路径，读取终端布局 |
| `src/status.js` | 归一化状态字符串，过滤非消息类的用户文本 |
| `src/notification-service.js` | 通知设置读写（`orca.storage` 的 `notify:settings` / `notify:state`）、提示音与飞书 Webhook 卡片推送、图片上传 |
| `panel/` | 侧边栏 UI：`index.html`、`app.js`、`markdown.js`（零依赖渲染器）、`styles.css`、`logos/`；「任务状态通知」对话框位于 `index.html` 与 `app.js` |
| `orca-plugin.json` | 清单文件，声明面板、命令、事件与所需能力 |

## 命令

本项目没有构建步骤，也没有依赖清单，源码直接运行。

完整验证流程见「测试与验证」一节，开发完成后必须按该流程执行。

修改 `orca-plugin.json` 的 `capabilities` 后，插件会进入 `pending` / `needsReconsent` 状态，需在 Orca 中重新授权才能恢复 `running`。

## 代码规范

选定规范：**ESM + 无框架 + 无打包器**，全部源码保持零运行时依赖。

- 缩进 2 空格，使用双引号，语句结尾加分号，文件末尾保留一个换行。
- 不引入 TypeScript、打包器或前端框架；`panel/markdown.js` 必须保持零依赖。
- `main.mjs` 只做路由分发，业务逻辑放进 `src/` 的独立模块。
- 优先拆出有语义的小函数，避免在处理器里堆叠长流程。
- 异步统一用 `async/await`；集合遍历用 `forEach` 或 `for...of`，与现有代码保持一致。
- 错误不得静默吞掉：`catch` 中至少 `console.warn` 或向调用方抛出。

## 命名规范

| 对象 | 规则 | 示例 |
| --- | --- | --- |
| 变量、函数 | 小驼峰 `camelCase` | `sessionItem`、`refreshCatalog`、`expandedKey` |
| 常量 | 全大写下划线 `UPPER_SNAKE_CASE` | `MAX_LIMIT`、`AGENT_FILTERS` |
| 模块文件 | 小写加连字符 `kebab-case` | `agent-runtime.js`、`session-catalog.js` |
| CSS 类 | 小写加连字符，按 `区块-元素-变体` 组织 | `.detail-preview`、`.detail-caption.user` |
| CSS 变量 | `--orca-*` 主题变量优先，自有变量加业务前缀 | `--accent`、`--detail-lines` |
| DOM id | 小驼峰 | `sessionLog`、`filterToggle` |
| 请求通道 | `资源.动作`，动词用小写 | `sessions.focus`、`sessions.markRead` |
| 布尔值 | 用 `is/has/can/should` 前缀 | `alreadyCurrent`、`needsResume` |

## 注释规范

代码以自解释为主，注释只补充"为什么"，不重复"做了什么"。

```js
// 推荐：解释意图和非显而易见的取舍
// Windows 下 Codex TUI 的焦点上报可能导致会话退出，因此布局不可用时跳过聚焦
if (!layoutAvailable) return { ok: true, focusDeferred: true };

// 不推荐：复述代码
// 如果 layoutAvailable 为 false 就返回
```

- 单行注释用 `//`，与代码之间空一行；行尾注释尽量少用。
- 文件头不写许可证或版权声明。
- 导出函数在上方写一句用途说明；内部小函数不强制。
- 注释使用中文，与界面文案和提交信息保持一致。
- 禁止留下 `TODO` 而不说明归属和触发条件，形如 `// TODO(owner): 条件`。
- 调试日志必须带上下文前缀（如 `[traceId]`），并在问题定位后删除临时诊断代码。

## 开发规范

- 改动前先读 `orca-plugin.json`，确认所需能力已声明；不声明未使用的能力。
- 面板与 Worker 之间的数据必须显式校验：`Array.isArray`、类型判断、边界裁剪。
- 用户可见文案统一中文，包括筛选标签、日志、确认对话框。
- 颜色、圆角、间距一律走 CSS 变量，不写死具体色值。
- 新增交互要同步 `aria-expanded` / `aria-hidden` 等无障碍属性。
- 重构时顺手删除不再使用的函数、样式类和事件监听，不留死代码。

## 安全约定

- 会话消息来自 agent 历史文件，一律视为不可信文本。
- 渲染只能走 `SessionMarkdown.render`，它会转义 HTML 并把链接限制在 `http`、`https`、`mailto`。
- 禁止用 `innerHTML` 直接拼接消息内容，禁止把完整消息体写入会话日志。
- 禁止在源码、清单或测试中硬编码 Webhook 地址、飞书 `App Secret` 等凭证；通知配置只能由用户在面板填写，并持久化到 `orca.storage` 的 `notify:settings`。
- 飞书通知会外发会话标题、工作目录、消息摘要与图片，新增或修改通知负载时不得扩大外发字段范围。

## 测试与验证

仓库没有自动化测试。**代码开发完成后必须执行完整验证，未通过不得视为完成**。

### 第一阶段：语法与静态检查

```powershell
node --check main.mjs                        # Worker 入口语法
node --check panel\app.js                    # 面板脚本语法
node --check panel\markdown.js               # Markdown 渲染器语法
Get-ChildItem src -Filter *.js | ForEach-Object { node --check $_.FullName }   # 全部 src 模块
npx --yes oxlint@latest main.mjs src panel --deny-warnings                     # 静态检查，零警告
git diff --check                             # 空白字符与补丁格式
```

任一条命令失败即停止，先修复再继续。`oxlint` 的 `--deny-warnings` 表示警告也视为失败。

### 第二阶段：Orca 插件校验

```powershell
orca plugin validate . --json    # 清单结构校验，需 "ok": true
orca plugin check . --json       # 插件与能力校验，需 "valid": true 且 "errors": []
orca plugin list --json          # 确认插件状态
```

`orca plugin list --json` 的结果中，本插件应为 `"pluginKey": "local.rpi-sessions"` 且 `"status": "running"`。

- 若显示 `"status": "pending"` 与 `"needsReconsent": true`，说明 `orca-plugin.json` 的能力声明有变更，需在 Orca 界面重新授权后再次确认恢复 `running`。
- 若显示 `"status": "idle"` 或报错，说明 Worker 启动失败，回到第一阶段排查 `main.mjs` 与 `src/` 的语法和导入。

### 第三阶段：功能验证

语法与插件校验通过后，在 Orca 中手动验证改动涉及的功能：

- 会话列表按状态分组，时间和智能体筛选生效，自动刷新保留展开状态。
- 单击展开详情卡片，再次单击折叠；双击聚焦或恢复会话。
- Markdown 预览正常渲染，消息中的原始 HTML 保持转义。
- 底部日志折叠面板可展开，条数与实际日志一致。

### 验证清单

提交前逐项确认：

- [ ] `node --check` 覆盖 `main.mjs`、`panel/*.js`、`src/*.js`，全部通过
- [ ] `oxlint --deny-warnings` 零警告
- [ ] `git diff --check` 无输出
- [ ] `orca plugin validate` 返回 `"ok": true`
- [ ] `orca plugin check` 返回 `"valid": true`、`"errors": []`
- [ ] `orca plugin list` 中状态为 `running`
- [ ] 改动涉及的功能已在 Orca 中手动验证
- [ ] 临时文件已清理（见下一节）

## 临时文件清理

调试产物不得进入仓库，提交前必须清理干净：

```powershell
git status --short          # 检查是否有未跟踪的临时文件
git clean -nd               # 预览将被删除的文件，确认无误后再执行
git clean -fd               # 删除未跟踪文件与目录
```

- 临时脚本、HTML 复现页、日志输出等一律以 `.tmp-` 开头，便于识别和批量清理。
- 调试用浏览器 profile 目录（如 `.tmp-edge-profile`）用完立即删除，体积大且含缓存。
- 临时文件只放在仓库根目录，不散落到 `src/`、`panel/` 等源码目录。
- 若需长期忽略某类产物，写入 `.gitignore` 而不是每次手动删除。

## 提交与合并请求

提交信息沿用 Conventional Commits 加中文主题，类型取 `feat`、`fix`、`refactor`、`chore`，主题控制在 50 字以内：

```
feat: 会话列表支持按运行状态筛选
fix: 修复布局可用时跳过终端聚焦的问题
refactor: 拆分 main.mjs 为独立模块并分离面板资源
```

合并请求需说明行为变化、列出已执行的验证命令；涉及 UI 的改动附截图。
