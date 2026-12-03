# Codex Companion for Antigravity

此插件从 [OpenAI Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc) 的 `db52e28` 移植，保留原执行、审查和任务管理逻辑，并用 Antigravity 技能调用。源代码及修改按随附的 Apache-2.0 许可分发。

## 安装

本机需要 Node.js 18.18 或更新版，以及已登录的 Codex CLI。

### Antigravity Desktop

将整个仓库目录复制到 `~/.gemini/config/plugins/codex`，确认清单位于 `~/.gemini/config/plugins/codex/plugin.json`。如果只在一个项目启用，则复制到该项目的 `.agents/plugins/codex`。重新打开 Antigravity，在 **Customizations → Installed** 中确认 **Codex Companion** 已启用，再在目标项目的新会话里调用 `/codex-setup`。 [Google 桌面端安装文档](https://antigravity.google/docs/plugins#manual-plugin-installation)

### Antigravity CLI

如果已安装 `agy`，也可以从此目录运行：

```sh
agy plugin validate "$PWD"
agy plugin install "$PWD"
```

## 使用

- `/codex-setup` 检查本地 CLI 和登录状态。
- `/codex-rescue --background 修复失败的测试，执行项目对应的测试命令` 让 Codex 在当前仓库执行。
- 按返回的任务 ID 使用 `/codex-status <job-id>`、`/codex-result <job-id>` 或 `/codex-cancel <job-id>`。
- `/codex-review` 和 `/codex-adversarial-review` 执行只读代码审查。
- 如需启用自动审查，可运行 `/codex-setup --enable-review-gate`。默认关闭。Antigravity 的 Stop hook 使用本轮用户请求和工作区进行审查，最多要求当前轮继续一次。

Antigravity 的外层终端沙箱可能阻止 Codex 访问本机认证、状态目录或网络。出现这种情况时，使用 Antigravity 对该次调用提供的批准选项。

任务记录按仓库和本机用户区分。默认保存在系统临时目录的 `antigravity-codex-companion` 子目录，也可以通过 `CODEX_COMPANION_DATA` 指定持久目录。同一个任务的派发、查询和取消需使用同一个仓库与状态目录。

如果已知 Antigravity 会话 ID，派发、续跑、查询和取消任务时可以传入 `--session-id <id>`。省略该参数时，Companion 使用 `CODEX_COMPANION_SESSION_ID`。

共享 broker 在没有客户端连接和进行中的请求或流时开始计时，默认空闲 30 分钟后自动退出，并清理 socket 和 PID 文件。可以通过环境变量 `CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS` 设置空闲毫秒数，设为 `0` 可禁用自动退出。也可以从目标仓库运行 `node scripts/codex-companion.mjs shutdown` 主动关闭该仓库的 broker。
