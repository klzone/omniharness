# OmniDesk 通宵自治实施晨间报告（2026-12-07）

> 执行窗口：2026-12-07 00:00 ~ 收工。规划文档：docs/remote-access/overnight-master-plan.md。
> 执行方式：单主 Agent（glm-5.3-flash）负责规划/派发/验收，代码实现由 deepseek-v4.1-flash-eco 子 Agent 承担（multi_agent_v1 调度，已实测可用）；每个里程碑独立提交推送。

## 总览

| 里程碑 | Commit | 说明 | 状态 |
|---|---|---|---|
| M1 | 41b12cad62 | feat(web-ui): add wikilink navigation and 409 conflict recovery banner | ✅ 完成 |
| M2 | 87f4263a1d | feat(gateway): support CF Access Service Token auth scoped to sync API | ✅ 完成 |
| M3 | 92550254c6 | feat(gateway): add atomic incremental sync API (/api/sync/*) | ✅ 完成 |
| M4 | d7edc08bfd | feat(sync): add offline-first 3-way incremental sync client and Windows setup | ✅ 完成 |
| M5 | 0f03a4bb8d | feat(gateway,ui): add workspace file upload/download and sync overview | ✅ 完成 |
| M6 | 本次提交 | 全量回归 + 线上重启 + 晨报 | ✅ 完成 |

分支：feature/cf-access（全程顺序提交，未强推、未重置）。

## 各里程碑交付与验证

### M1 知识库双链 + 409 冲突恢复 + 移动端体验（41b12cad62）
- desktop/web/app.js：阅读态正文 [[目标]] / [[目标|显示文案]] 双链渲染（纯 DOM 构造防 XSS），按 rel_path → 标题 → 文件名 stem 匹配跳转，未命中 toast「未找到笔记」。
- 409 CONFLICT：详情区顶部内联冲突提示条 +「加载最新版本」按钮，不自动覆盖草稿；重复触发不堆叠。
- <768px：任务/知识库/随记详情「‹ 返回列表」按钮（热区 89×44px），详情卡 220ms 滑入动画；桌面端隐藏。
- 静态资源版本号 20261207a。
- 验证：node --check 通过；pytest 117 passed（当时基线）；新增无头脚本 tests/verification/desktop/verify_m1_wikilink.py 18/18 PASS（390×844 与 1280×800 双视口）。

### M2 Service Token 机器认证（87f4263a1d）
- gateway_cf_access.py：verify_rs256() 新增 allowed_service_tokens 参数；JWT 无 email 时按 common_name（Service Token Client ID）匹配，命中返回 auth_kind="service_token"。
- web_gateway.py：CfAccessConfig.allowed_service_tokens 配置（兼容旧配置，缺省为空）；PathConfig 新增 writing_root / materials_root；中间件区分 auth_kind——Service Token 仅放行 /api/sync/*（其他路由 403），免 Cookie/CSRF；本地通道为 sync 路由开放 Bearer 静态 Token 测试通道。
- 验证：新增 tests/gateway/test_cf_service_token.py 6 用例，pytest 123 passed。

### M3 服务端增量同步 API（92550254c6）
- 新增 engine/omnidesk_engine/gateway_sync.py：5 白名单域（knowledge/writing/worklog/tasks/materials，后四者默认 workspace_roots[0] 下对应中文名目录）；严格忽略清单（.trash/.history/.candidates/.git/.obsidian/node_modules/target/dist/隐藏段/.DS_Store/Thumbs.db/desktop.ini/*.sqlite/*.db/owner.json/events.jsonl/credentials/dsh-home/agents-home/engine-state）；commonpath + 拒绝 .. 与 symlink；单文件 20MB、单域 5000 文件上限。
- 4 条接口上线（替换 M2 占位）：GET /api/sync/manifest（含 X-Omni-SHA256 的文件清单）、GET /api/sync/file（二进制流 + X-Omni-SHA256/X-Omni-Mtime + no-store）、POST /api/sync/file（base64 上传，原子写 + SHA-256 乐观锁，409 带 current_sha256）、POST /api/sync/delete（乐观锁通过后 soft_delete_to_trash 软删入 .trash）。
- sync 限流独立桶 max(rpm, 240)/min；sync POST 请求体上限放宽 32MB（容纳 20MB 文件 base64），其他路由保持 1MB。
- 验证：新增 tests/gateway/test_sync_api.py 12 用例，pytest 135 passed。

### M4 Windows 端离线优先同步客户端（d7edc08bfd）
- 新增 scripts/omnidesk_sync.py（纯标准库）：3-way 增量（local/remote/last_snapshot），双端同改冲突时本地版另存 <stem>.win-conflict-<时间戳><ext> 再拉远端版，绝不覆盖丢字节；单端删除软删对端（Mac 走 API 软删，Windows 本地移入 .trash/）；离线（超时/DNS/502/503/522/530）→ [offline_skipped] 不动本地文件与快照，--once 退出码 2，--watch 静默等下轮；CLI：--once/--watch/--dry-run/--status/--config。
- scripts/install-win-sync-task.ps1：任务计划程序注册 OmniDeskFileSync（登录触发 + 每 30 分钟重复，pythonw 静默），支持 -Uninstall。
- docs/remote-access/win-sync-setup.md：Service Token 创建步骤、配置模板、首轮 --dry-run 验证、常见问题。
- 验证：新增 tests/gateway/test_sync_client.py 7 个端到端用例（真实 Gateway + 真实子进程：首次全量拉取、断网不动本地、恢复自动推送、双端冲突双版本保留、双向删除传播、忽略文件绝不同步、--dry-run 零写入），pytest 142 passed。

### M5 Web 文件传输 + 同步概览（0f03a4bb8d）
- 后端：GET /api/files/list（materials/writing）、POST /api/files/upload（materials，15MB 上限，拒 .sh/.bat/.exe/.command/.app/.ps1/.cmd/.js/.jar/.com/.scr/.vbs，重名自动 -1 去重，原子新建绝不覆盖）、GET /api/files/download（materials/writing/knowledge，Content-Disposition: attachment + X-Omni-SHA256 + no-store，防穿越复用 sync 校验）。
- 前端：知识库详情「下载 .md」按钮；运行详情 ▾ 新增「素材与同步」区块（选文件上传到素材篮、素材/写作文件列表+下载、5 业务域文件总数与最近写入时间；同步状态拉取失败降级显示不阻塞）；版本号 20261207b。
- 验证：新增 tests/gateway/test_files_transfer.py 8 用例 + 无头脚本 verify_m5_files_ui.py 18/18 PASS，pytest 150 passed，node --check 通过。

### M6 全量回归与线上重启（本次提交）
- 全量测试（exec fact）：python3 -m pytest tests/gateway/ -q → **150 passed**（M1 前 117 → 最终 150，新增 33 用例）。
- 静态检查：node --check desktop/web/app.js 通过；index.html 74 个 id 无重复。
- 无头终验：M1 与 M5 两个脚本 36/36 PASS（390×844 / 1280×800）。
- 敏感词扫描：对 5 个功能 commit 涉及的全部文件执行邮箱/公网 IP/Token 模式扫描，仅命中 127.0.0.1 回环与 example.com 占位，无真实域名/邮箱/IP/凭证。
- 红线核查：无新增第三方依赖；无物理删除（同步删除全部走 soft_delete_to_trash）；写入全部原子 + SHA-256 乐观锁；未修改 gateway-config.json 与 runtime/。
- 线上重启（exec fact）：launchctl kickstart -k gui/501/com.omnidesk.web-gateway 后 HTTP 200，Cache-Control: no-store，HTML 携带 ?v=20261207b，未授权访问 /api/sync/manifest 返回 401（鉴权链路生效）。

## 未验证事项与需用户 2 分钟收尾动作

1. **Service Token 生产凭证（已完成）**：token 已于 2026-12-07 08:38 创建，Mac 端 gateway-config.json 已加入该 Client ID（cf_access.allowed_service_tokens，0600 原子写，备份在 ~/.omnidesk/backups/）。Cloudflare 后台的 "omnidesk service" Service Auth 策略已挂到 Access 应用（此前 reusable policy 的 Used by applications 为 0，是首次 403 的原因）。公网实测已通过：manifest 200、文件下载与 SHA-256 一致、Service Token 访问 /api/task-records 返回 403、上传与软删闭环（合成探针文件已进 materials/.trash）。Client Secret 与 Windows 配置在 ~/.omnidesk/win-sync-config.json（0600，未入 Git），复制到 Windows 后按实际目录调整。
2. **Windows 定时任务**：install-win-sync-task.ps1 按 PS 5.1 ScheduledTasks 模块编写，未在 Windows 实机执行（本机无 PowerShell）；首轮以 --dry-run 验证后再注册。
3. **CF 生产通道（已验证）**：Service Token 经 Cloudflare 边缘换 JWT 的链路已实测通过，覆盖 manifest、二进制下载、上传、软删与越权拒绝。Windows 客户端实机尚未运行，首次 --dry-run / --once 仍需在 Windows 上执行。
4. 15MB 上传上限测试采用 monkeypatch 加速 + 边界断言，未实际传输 15MB 文件（代码路径与 20MB sync 上传同构）。

## 交接提示

- Windows 首轮同步：python omnidesk_sync.py --config <配置> --dry-run → --once 查看摘要 → 注册定时任务。
- 同步冲突不会丢数据：Windows 版另存 .win-conflict-*，Mac 版为主文件，conflicts 清单在 --status 可查。

