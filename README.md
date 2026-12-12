# Codex Plugin for Antigravity

此插件从 [OpenAI Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc) 的 `db52e28` 移植，保留原执行、审查和任务管理逻辑，并用 Antigravity 技能调用。源代码及修改按随附的 Apache-2.0 许可分发。

## 安装

本机需要 Node.js 18.18 或更新版，以及已登录的 Codex CLI。

### Antigravity Desktop

将仓库中 Git 跟踪的文件复制到 `~/.gemini/config/plugins/codex`，确认清单位于 `~/.gemini/config/plugins/codex/plugin.json`。可用 `git archive HEAD` 导出当前提交的安装文件。如果只在一个项目启用，则复制到该项目的 `.agents/plugins/codex`。重新打开 Antigravity，在 **Customizations → Installed** 中确认 **Codex Plugin for Antigravity** 已启用，再在目标项目的新会话里调用 `/codex-setup`。 [Google 桌面端安装文档](https://antigravity.google/docs/plugins#manual-plugin-installation)

### Antigravity CLI

如果已安装 `agy`，也可以从导出的插件目录运行：

```sh
agy plugin validate --strict "$PWD"
agy plugin install "$PWD"
```

## 使用

- `/codex-setup` 检查本地 CLI 和登录状态。缺少 Codex 且 npm 可用时，可以确认安装，安装完成后会重新检查。
- `/codex-rescue --background 修复失败的测试，执行项目对应的测试命令` 让 Codex 在当前仓库执行。
- 按返回的任务 ID 使用 `/codex-status <job-id>`、`/codex-result <job-id>` 或 `/codex-cancel <job-id>`。
- `/codex-review` 和 `/codex-adversarial-review` 执行只读代码审查。
- `/codex-transfer` 将当前 Antigravity 聊天中的用户和助手文本导入本地 Codex 会话。同一份聊天记录的文本内容未变时，重复导入同一工作区会复用会话。历史轮次可在 Codex 中查看，也可用返回的 `codex resume <thread-id>` 继续。使用 `/codex-transfer --source <transcript.jsonl>` 可指定其他 Antigravity 聊天记录。移交范围为文本消息，需要支持会话导入的 Codex CLI。
- 自动审查默认关闭。运行 `/codex-setup --enable-review-gate` 后，插件会在同一会话的正常 Stop 时审查成功的 Antigravity 编辑工具记录和 Codex 写入任务报告的文件。编辑工具记录关联发起编辑的聊天请求，Codex 报告关联派发时的任务正文，取消任务后仍可审查已记录的改动。审查发现阻塞问题时，会请求 Antigravity 继续处理，并在这次返工的正常 Stop 复核。每轮最多请求一次继续。如果复核仍有问题，插件会记录原因并保留待审记录，供下次正常 Stop 审查。Stop 跳过、审查暂时失败，或任务历史因达到保留上限而清理时，待审记录也会保留。

自动审查从 Codex App Server 的 `fileChange` 事件获取任务修改的文件。即使最终答复列出了 Shell 命令写入的路径，单靠答复文本也不会触发自动审查。需要检查这类改动时，可运行 `/codex-review --scope working-tree`，审查范围包括工作区已有改动。

Antigravity 的外层终端沙箱可能阻止 Codex 访问本机认证、状态目录或网络。出现这种情况时，使用 Antigravity 对该次调用提供的批准选项。

任务记录按仓库和本机用户区分。macOS 和 Linux 默认使用系统临时目录中的 `antigravity-codex-companion-<uid>` 私有目录，Windows 使用当前用户的临时目录。升级时会继续使用归当前用户所有且权限安全的旧仓库目录，保留任务和日志路径。也可以通过 `CODEX_COMPANION_DATA` 指定持久目录，相对路径以目标仓库根目录为基准。同一个任务的派发、查询和取消需使用同一个仓库与状态目录。

插件在会话开始时提供当前聊天 ID。命令按 `--session-id`、`CODEX_COMPANION_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID` 的顺序选取会话。单独运行脚本时，可为同一组命令指定同一个会话 ID。没有会话 ID 时，使用命令返回的完整任务 ID 查询或取消任务。前台命令的 JSON 输出包含 `jobId`，文本模式在 stderr 显示任务 ID。

任务查询和取消默认限定在当前会话。要从新会话访问同一仓库的旧任务，可使用 `/codex-status --all-sessions <完整任务ID>`、`/codex-result --all-sessions <完整任务ID>` 或 `/codex-cancel --all-sessions <完整任务ID>`。该选项不接受前缀，也不能列出其他会话的任务。`status --all` 仍只显示当前会话的全部可用记录。

仓库保留最近 50 条完整任务记录和所有进行中的任务。超出范围的已结束任务会清理结果和日志。每个已标识会话最近的可续跑任务在清理时会另存线程 ID 和简短摘要等信息，供该会话继续使用 `--resume`，清理后无法再通过 `result` 取回完整输出。自动 Stop 审查不会成为续跑候选。扫描时会跳过格式错误或 ID 与文件名不符的记录，保留原文件。

共享 broker 在没有客户端连接和进行中的请求或流时开始计时，默认空闲 30 分钟后自动退出，并清理 socket 和 PID 文件。可以通过环境变量 `CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS` 设置空闲毫秒数，设为 `0` 可禁用自动退出。也可以从目标仓库运行 `node scripts/codex-companion.mjs shutdown` 主动关闭该仓库的 broker。

## 开发验证

运行 `npm ci` 后执行 `npm test` 和 `npm run build`。构建会用本机 Codex CLI 生成 App Server 协议类型，再运行 TypeScript 检查。
