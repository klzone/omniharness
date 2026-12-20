# Windows 文件同步

Mac 作为主存储，Windows 作为本地备份和日常使用端。客户端使用 Mac Gateway 的
`/api/sync/*` 做三方增量同步；断网时不改本地文件，冲突时两端内容都保留。

## 客户端内设置（推荐）

0.2.98 起，桌面端「设置 → 双端同步」已内置配置与后台执行：

1. 在 Windows 的 OmniDesk 中打开「设置 → 双端同步」。
2. 填入 Mac 端 Gateway 地址与 Cloudflare Access Service Token（Client ID / Secret）。
   已有的 Mac 配置可在 Mac 的 `~/.omnidesk/win-sync-config.json` 中查看。
3. 先点「仅检查变更」，确认计划后点「立即同步」。
4. 勾选「应用打开时自动后台同步」并保存；Windows 关闭应用期间不会在后台运行。

内置同步覆盖四个目录域：

- `work`：本机工作记录根（默认 `%USERPROFILE%\OmniDesk\work`），包含写作、随记、任务、素材、复盘等；
- `library`：本机库根（默认 `%USERPROFILE%\OmniDesk\库`），包含知识库、原文、收件箱、治理记录与报告归档。
- `artifacts`：成果目录（默认 `%USERPROFILE%\OmniDesk\workspace\artifacts`），包含交付物与成果附件。
- `reading`：阅读目录（默认 `%USERPROFILE%\OmniDesk\reading`），包含书籍、阅读进度、批注、笔记、RSS 订阅与文章。

两边同时改同一文件时，Mac 版本成为主文件，Windows 本地版本另存为同目录
`<stem>.win-conflict-<YYYYMMDD-HHMMSS><ext>`，并记录在同步状态里。

## 命令行方式（备用）

仍可使用仓库里的 `scripts/omnidesk_sync.py` + Windows 计划任务，每 30 分钟做一次三方增量同步。

> 本文只使用占位符与示例域名（`desk.example.com` / `127.0.0.1`）。真实域名、邮箱、Token、Service Secret 一律不要写进仓库。

## 0. 前置条件

- Mac mini 已运行 Gateway，M3 同步接口可用，且 `https://<your-gateway-domain>` 能通过 Cloudflare Access 访问。
- Windows 已安装 Python 3，命令行可以执行 `python --version`。
- 同步配置文件和状态文件放在仓库之外，例如 `%USERPROFILE%\.omnidesk\` 或 `D:/OmniDesk/app/`。两者都不要提交到 Git。

## 1. 在 Cloudflare Zero Trust 创建 Service Token

后台路径（不同版本可能显示为 Service authentication）：

1. `Access → Service Auth → Service Tokens → Create Service Token`。
2. 名称填 `omnidesk-win-sync`，按需选择有效期，创建。
3. **Client ID 与 Client Secret 只在创建时显示一次**，立即复制到密码管理器。Secret 关闭页面后无法再次查看。
4. 回到 `Access → Applications → 你的 Gateway 应用 → Policies`，新增策略：
   - Action：`Allow`
   - Include：`Service Auth`，选择刚创建的 token
   - 保存并部署。
5. 如果应用已有「邮箱 Allow」策略，保留即可。Service Token 需要独立的一条 Include 规则才能通过。

客户端请求会携带 `CF-Access-Client-Id` 与 `CF-Access-Client-Secret`，由 Cloudflare 边缘校验并注入 JWT；Gateway 只接受同步接口的 Service Token 访问。

## 2. 写配置

新建 `%USERPROFILE%\.omnidesk\sync-config.json`：

```json
{
  "server_url": "https://<your-gateway-domain>",
  "cf_client_id": "<service-token-client-id>",
  "cf_client_secret": "<service-token-client-secret>",
  "bearer_token": "",
  "scopes": {
    "knowledge": "D:/OmniDesk/knowledge",
    "writing": "D:/OmniDesk/writing",
    "worklog": "D:/OmniDesk/worklog",
    "tasks": "D:/OmniDesk/tasks",
    "materials": "D:/OmniDesk/materials"
  },
  "state_file": "D:/OmniDesk/app/sync-state.json",
  "interval_seconds": 1800
}
```

字段说明：

- `scopes` 支持 `knowledge / writing / worklog / tasks / materials` 旧五域，也支持
  `work / library` 两个完整目录域；只同步其中一部分时删掉不需要的键，但至少保留一个。
  旧配置可继续使用，新内置同步默认使用 `work` + `library`。
- 目录可以写 `D:/OmniDesk/...` 这种正斜杠路径，也支持 `%USERPROFILE%` 与 `~` 展开。
- `state_file` 记录上次同步快照与冲突历史，损坏时会自动备份为 `<state>.corrupt-<时间戳>` 并从首次同步恢复。
- `interval_seconds` 默认 1800 秒，即 30 分钟。
- `cf_client_id` / `cf_client_secret` 用于生产通道；`bearer_token` 只用于本机或测试通道（例如 `http://127.0.0.1:8787`），生产环境留空。

## 3. 首轮验证

在仓库目录执行：

```powershell
python scripts\omnidesk_sync.py --config "%USERPROFILE%\.omnidesk\sync-config.json" --dry-run
```

`--dry-run` 只拉取 manifest 并打印 `[plan]` 行，不写盘、不发 POST、不改快照。确认计划符合预期后执行一次真实同步：

```powershell
python scripts\omnidesk_sync.py --config "%USERPROFILE%\.omnidesk\sync-config.json" --once
```

输出示例：

```text
[summary] 拉取 12 / 推送 3 / 软删 0 / 冲突 0
  knowledge：拉取 12 / 推送 3 / 软删 0 / 冲突 0
```

查看状态：

```powershell
python scripts\omnidesk_sync.py --config "%USERPROFILE%\.omnidesk\sync-config.json" --status
```

退出码：`0` 成功，`2` 离线跳过，`3` 认证失败，`1` 配置或服务端错误。

## 4. 注册 30 分钟后台任务

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-win-sync-task.ps1
```

默认读取 `%USERPROFILE%\.omnidesk\sync-config.json`。配置放在其他位置时显式传入：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-win-sync-task.ps1 -ConfigPath "D:\OmniDesk\app\sync-config.json"
```

脚本会注册任务 `OmniDeskFileSync`：登录时启动，并每 30 分钟重复；优先使用 `pythonw.exe` 隐藏窗口，运行 `--watch`。

验证与手动触发：

```powershell
Get-ScheduledTask -TaskName OmniDeskFileSync | Format-List TaskName, State
Start-ScheduledTask -TaskName OmniDeskFileSync
```

卸载：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-win-sync-task.ps1 -Uninstall
```

## 5. 同步语义

- 三方对比 local / remote / 上次快照，只传输变化文件。
- 双端同时修改同一文件：本地版本另存为同目录 `<stem>.win-conflict-<YYYYMMDD-HHMMSS><ext>`，主文件替换为服务端版本，冲突记入状态文件。冲突副本是完整的本地原文。
- 删除一律软删：Mac 端进入同步域 `.trash/`，Windows 端进入本地同步域 `.trash/`；不会 unlink 用户文件。
- 忽略 `.sqlite / .db / .DS_Store / Thumbs.db / owner.json / events.jsonl` 以及所有以 `.` 开头的隐藏项；单文件上限 20MB。
- 下载使用临时文件 + fsync + 原子替换，失败不会留下半个文件。

## 6. 常见问题

**`[auth_error]` / 退出码 3**
检查 Client ID/Secret 是否完整、是否已删除或过期；检查 Access 应用策略里 Include 是否选中了该 Service Token；检查 Windows 时间是否准确。修正后重新执行 `--once`。

**`[offline_skipped]` / 退出码 2**
Mac 关机、隧道断开、DNS 或网络不可用。客户端会对网络失败自动重试 2 次（共 3 次尝试），并在重试输出里打印具体失败点；仍失败时本轮不会修改本地文件与快照，`--watch` 会在下一个周期自动重试。

设置页顶部的提示只显示“Mac 暂时不可达”，具体原因在下方「同步输出（退出码 2）」或状态卡片的“最近一次运行”里：

- `timed out` / `ConnectionResetError` / `WinError 10054`：跨境链路或本机网络抖动；国内直连 Cloudflare 时较常见。客户端会优先使用 IPv4，并在 TLS 握手失败时回退到其他解析地址，同时对清单和文件请求启用 gzip 与自动重试；若仍持续失败，则需要切换到能稳定访问 Cloudflare 的网络。
- `HTTP 520 / 522 / 523 / 524 / 530`：Cloudflare 到 Mac 的隧道暂时不可用；在 Mac 上检查 `cloudflared` 与 Gateway 服务，确认 Mac 未休眠。
- `getaddrinfo failed`：域名解析失败，检查 Gateway 地址拼写与本机 DNS。
- `Connection refused` / `WinError 10061`：Windows 系统代理或环境变量代理指向了未运行的端口；关闭失效代理，或给 Gateway 域名设置直连例外。

确认网络恢复后，重新点「立即同步」或在命令行执行 `--once`。

**出现 `.win-conflict-*` 文件**
说明双端都改过同一文件，内容已完整保留。比较两份内容后保留需要的一版，另一份可手动移入 `.trash/`。`--status` 会列出最近 10 条冲突记录。

**定时任务没有明显输出**
`pythonw.exe` 本来就没有控制台。需要观察日志时，用 `python scripts\omnidesk_sync.py --config ... --once` 手动运行，或查看 `--status`。

**状态文件损坏**
客户端会把原文件备份为 `<state>.corrupt-<时间戳>`，然后按首次同步重建。首次同步只做保守拉取/比对，不会删除用户文件。
