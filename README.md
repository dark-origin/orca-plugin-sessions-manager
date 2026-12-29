# RPI Sessions Manager（orca-plugin-rpi-sessions）

Orca 侧边栏会话管理插件，用于浏览、搜索和恢复本机的 **RPI** 与 **Codex** 会话，并在任务完成、等待确认或执行失败时发送提醒。

## 功能特性

- **会话聚合**：读取 `~/.rpi/sessions` 与 `~/.codex/sessions` 下的 JSONL 历史文件，合并标题、工作目录、消息摘要、图片与回复计数。
- **状态分组**：按未读、进行中、等待中、已完成、失败、已归档分组展示；支持智能体筛选、时间范围筛选与分组折叠状态记忆。
- **实时刷新**：监听会话文件变化及 Orca 的 `agent.status.changed`、`workspace.changed` 事件，自动刷新列表并保留展开状态。
- **详情预览**：会话卡片内置零依赖 Markdown 渲染器，渲染前转义 HTML，链接协议限制为 `http`、`https`、`mailto`。
- **聚焦与恢复**：优先聚焦已关联的活动终端；会话未运行时，经确认后调用 Orca 的会话恢复能力重新启动。
- **已读与归档**：记录已读回复序号与状态，支持手动归档会话；已迁移的工作目录可结合 Orca 工作区列表解析。
- **完成通知**：支持提示音与飞书自定义机器人 Webhook 卡片推送；配置飞书应用 `App ID` / `App Secret` 后，可将用户消息中的图片上传并嵌入卡片。Webhook 与凭证均不硬编码，由用户在面板中填写。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `main.mjs` | Worker 入口，注册 `sessions.*` 与 `notifications.*` 请求处理器及后台扫描任务 |
| `src/session-catalog.js` | 增量扫描 RPI 与 Codex 会话日志，提取元数据、消息与图片 |
| `src/agent-runtime.js` | 关联会话与活动终端，判断运行状态，执行聚焦与恢复 |
| `src/session-watcher.js` | 轮询会话文件并触发变更事件 |
| `src/workspace-paths.js` | 解析迁移后的 `cwd` 路径并读取终端布局 |
| `src/status.js` | 归一化会话状态、未读判定与系统文本过滤 |
| `src/notification-service.js` | 通知设置持久化、提示与飞书卡片/Webhook 推送 |
| `panel/` | 侧边栏页面（`index.html`、`app.js`、`markdown.js`、`styles.css`） |
| `orca-plugin.json` | 插件清单、面板、命令、事件与能力声明 |

## 运行要求与能力权限

- Orca 版本：`>= 1.4.300`。
- 本机已存在 RPI 和/或 Codex 会话目录（未安装对应智能体时，该类会话列表为空）。
- 插件声明的能力：`storage:own`、`workspace:read`、`workspace:write`、`agent:read`、`agent:launch`、`history:read`、`terminal:send`。
- 修改 `orca-plugin.json` 的 `capabilities` 后，Orca 会将插件置为 `pending` / `needsReconsent`，需在 Orca 界面重新授权。

## 安装与使用

1. 将本仓库克隆或下载到本地，确保目录内包含 `orca-plugin.json` 与 `main.mjs`。
2. 在 Orca 中加载该本地插件目录并确认能力授权，确认插件状态为 `running`。
3. 打开侧边栏的 **RPI Sessions** 面板：
   - 单击会话卡片展开或折叠 Markdown 详情；再次单击或双击按面板交互聚焦、恢复会话。
   - 使用顶部筛选控件按智能体、时间范围查看会话，或归档不需要的会话。
   - 点击面板顶部铃铛按钮打开「任务状态通知」，配置提示音音量、飞书 Webhook 及可选的飞书应用凭证，保存后可发送测试卡片。

## 通知配置与持久化

- 无需手动编辑配置文件。点击面板顶部铃铛按钮打开「任务状态通知」对话框，可设置：
  - **启用通知**：总开关。
  - **提示音音量**：0%–100%。
  - **飞书 Webhook 地址**：飞书群自定义机器人地址，必须是 `https`（仅 `localhost` / `127.0.0.1` 允许 `http`）；留空则不推送飞书消息。
  - **飞书 App ID / App Secret**（可选）：用于上传用户消息中的图片并嵌入卡片；不填时卡片仅以链接或文字提示图片。
- 点击「保存」后由 Worker 通过 `orca.storage` 持久化，键为 `notify:settings`；重新打开面板或重启 Orca 后自动回填。
- 点击「测试发送」会先校验并试发当前填写的 Webhook（仅当前会话有效，不持久化）；「测试提示音」用于本地试听。
- 飞书通知的触发与去重状态持久化在 `notify:state`，避免重启后重复推送。
- 面板中的分组折叠状态使用浏览器 `localStorage`（键 `rpi-sessions:collapsedGroups`），仅影响当前界面。

## 数据与隐私说明

- 会话正文仅从本机历史文件读取；预览通过 `SessionMarkdown.render` 转义后渲染。
- 插件通过 `orca.storage` 保存已读状态、归档状态、终端映射和通知设置。
- **启用飞书 Webhook 通知时**，会话标题、工作目录路径、用户最近消息、助手回复摘要及会话 ID 会作为卡片内容发送到所配置的飞书机器人地址；请勿在公共群或不受信任的 Webhook 中启用包含敏感项目信息的会话通知。

## 开发与验证

项目无构建步骤、无第三方运行时依赖，直接使用 ESM 源码。

```powershell
node --check main.mjs
node --check panel\app.js
node --check panel\markdown.js
Get-ChildItem src -Filter *.js | ForEach-Object { node --check $_.FullName }
npx --yes oxlint@latest main.mjs src panel --deny-warnings
git diff --check
orca plugin validate . --json
orca plugin check . --json
orca plugin list --json
```

更多编码与提交规范见 [AGENTS.md](AGENTS.md)。

## License

[Apache License 2.0](LICENSE)
