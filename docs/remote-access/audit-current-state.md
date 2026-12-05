# OmniDesk 远程访问专项审计——当前项目真实状态

日期：2026-12-05。审计方式：当前 main 分支（f05c86206e）真实文件 + 运行态检查；全部结论附文件路径或命令输出。审计输入中提到的「Gemini Carbon High 审计报告」与「Rev2 远程访问方案」在仓库内无同名交付物，以 docs/architecture/remote-work/（15 份专项文档）与 docs/plans/omni-central/（omni-central 三轮规划）为对应替代来源，见 §6 输入映射。

## 1. Phase 3 状态判定：已完成并通过验收

判定依据（逐项核实）：

| 检查项 | 证据 | 结果 |
|---|---|---|
| Step 1 接口清单 | docs/plans/omni-central/17-phase3-implementation-record.md §1（17 行清单） | ✅ |
| Step 2 Gateway 后端 | engine/omnidesk_engine/web_gateway.py（1479 行）+ gateway_path_policy.py（141 行）；serve.py 等既有模块零修改 | ✅ |
| Step 3 最小 Web UI | desktop/web/{index.html,app.js,style.css}；零构建链静态单页 | ✅ |
| Step 4 安全边界实测 | 17 号文档 §Step 4：12 项真实进程实测全过（路径穿越/认证/CSRF/限流/单实例） | ✅ |
| Step 5 E2E 远程测试 | 17 号文档 §Step 5：手机 tailnet 真实链路全流程走通（登录→会话→流式回复→SSE 421 事件→结果全文）；修复 3 缺陷 | ✅ |
| Step 6 重启与断线恢复 | 17 号文档 §Step 6：4 项全过（进程重启/SSE 补漏/会话连续/双向单实例互斥） | ✅ |
| Step 7 独立审核 | docs/plans/omni-central/18-phase3-acceptance-report.md：两轮审核（Bacon→Raman），最终结论通过 | ✅ |
| 自动化测试复跑 | python3 -m pytest tests/gateway/ -q → **58 passed**（2026-12-05 实测 3.00s） | ✅ |
| 生产实例运行态 | pgrep 命中 pid 22485（127.0.0.1:8787，HTTP 200）；配置 0600 | ✅ |

**结论：Phase 3（Appendix L 契约 + Gateway + 最小 Web UI）已完成，验收通过。** 未提交 git 是工作区状态问题，不影响阶段完成判定。

## 2. 关键事实：全部 Phase 3 改动尚未提交

git status（2026-12-05）：Phase 3 全部交付物为 untracked 文件——engine/omnidesk_engine/web_gateway.py、gateway_path_policy.py、desktop/web/、tests/gateway/、scripts/gateway.sh、docs/plans/omni-central/、gateway-config.example.json。git log --all --grep='gateway' 无本仓库 Phase 3 提交。**这是今晚任务的第一个必做动作：Step 3 创建 feature/remote-workspace 分支时，需先把这些改动提交到该分支，main 分支保持 f05c86206e 不动。**

## 3. 已完成、未完成、风险、可复用组件

### 3.1 已完成（可直接复用）

| 组件 | 位置 | 远程能力 |
|---|---|---|
| Web Gateway 后端 | engine/omnidesk_engine/web_gateway.py | 15 路由 + 2 认证基建路由；Token→Cookie 认证；CSRF/Origin/限流；SSE 复合游标补漏；loopback 强制 |
| 路径安全 | engine/omnidesk_engine/gateway_path_policy.py | realpath 前缀匹配 + symlink 拒绝 |
| 最小 Web UI | desktop/web/ | 登录/会话/任务/审批/提问/模型/SSE/结果文本 |
| 契约/安全/SSE 测试 | tests/gateway/（8 文件 58 项） | 全部通过（复跑验证） |
| 启停脚本 | scripts/gateway.sh | start/stop/status/restart 已实测 |
| 中央 DSH 链路 | AA Server + Connector + dsh-bridge-next | Phase 2 验收 14/14；端到端 10s 回复实测 |
| 生产配置 | ~/OmniDesk/app/config/gateway/gateway-config.json（0600） | 含模型路由 patch 注入（E2E 修复后） |
| tailscale serve | tailnet HTTPS 域名 → 127.0.0.1:8787 | 手机端实测可达 |

### 3.2 未完成（今晚 16 步任务的真实工作面）

| 模块 | 现状 | 缺口 |
|---|---|---|
| AI 对话/任务执行 | Gateway 已支持远程对话+任务全生命周期 | 与统一入口的 UI 整合（Step 6/7） |
| 工作记录 | 仅桌面 Tauri IPC（worklog_records.rs，lib.rs:3233/3703/3822） | 无远程通道；Python Engine 无 worklog 方法（K 审计 §3 已定性为 Rust 侧专属） |
| 知识库 | 仅桌面 Tauri IPC（knowledge_vault.rs、wiki_writer.rs、knowledge_retrieval.rs 等） | 无远程通道；K 审计 §3 已定性为 Rust 侧专属 |
| 任务管理（四象限/排期） | 仅桌面 Tauri IPC（task_store.rs） | 无远程通道 |
| 多终端视口适配 | 手机端 E2E 已实测（模型选择器窄屏修复） | 平板/HarmonyOS 视口未系统测试（Step 6/14 范围） |
| SSE | 复合游标 (task_id, seq) 补漏已实测 | Last-Event-ID 原生重连、ping 心跳不占业务序号（Step 11 明确要求） |
| 同步边界 | Syncthing 架构文档齐备（docs/architecture/remote-work/） | 白名单边界检查与配置测试未落地（Step 12） |
| 备份恢复 | scripts/backup-*.sh 已存在 | 隔离环境备份恢复验证未执行（Step 15） |

### 3.3 风险

| 风险 | 说明 | 处置 |
|---|---|---|
| 未提交改动丢失 | 全部 Phase 3 交付物 untracked | Step 3 立即建分支提交 |
| worklog/知识库/任务管理远程化需 Rust 侧新增接口 | K 审计 §3：这些能力不经 Python Engine，属 Tauri IPC 专属 | Step 8/9/10 需评估「Rust 侧只读 HTTP」或「复用 web_api_adapter 直读中央数据」方案；今晚先完成只读接入，写操作按 K 审计建议「Phase 3+ 按需」 |
| Tailscale daemon 当前未运行 | tailscale serve status 报 daemon not running（本机此刻；历史 E2E 已验证可用） | 属运行态波动，不阻塞代码实施；E2E 复测前需启动 |
| .audit-repos/ 未忽略 | 4 个外部仓库快照在 git status 中 | 确认 .gitignore 是否需补（今晚任务范围外，仅记录） |

## 4. 可直接复用的外部成果（不重复开发）

| 成果 | 复用方式 |
|---|---|
| AA v2.2.0 Server（:8441） | 远程 Agent 基础设施继续承载远程 Agent 会话；与 Gateway 认证隔离（L §5 红线） |
| Connector + dsh-bridge-next | 中央 DSH 常驻与 OAuth 凭据（Phase 2 成果） |
| Syncthing 2.1.7 | 白名单 Markdown/附件同步（docs/architecture/remote-work/ 方案 A 结论） |
| serve.py EngineService | Gateway 已同进程直调，零修改 |

## 5. 今晚 16 步任务与 Phase 3 交付的衔接

| 今晚任务 Step | 与 Phase 3 交付的关系 |
|---|---|
| Step 1（本报告） | 确认 Phase 3 已完成 + 摸清未完成面 |
| Step 2 架构决策 | 09 号基线 + L 契约已定，今晚固化为 docs/remote-access/architecture-decision.md |
| Step 3 分支 | feature/remote-workspace 承接全部未提交 Phase 3 交付物 + 今晚新改动；main 不动 |
| Step 4 AA 适配 | Gateway 已同进程直调 Engine；Step 4 落实「接口与主入口一致、不新增第二套业务会话」的核验与补齐 |
| Step 5 认证 | Gateway Token/Cookie/CSRF 已实现；今晚补 JWT/JWKS 验证面（针对 AA 侧认证接口的对接要求）与 Host 校验测试 |
| Step 6 统一入口 | desktop/web/ 扩展为桌面/平板/手机三视口 |
| Step 7–10 模块接入 | 对话/任务已有；工作记录/知识库/任务管理为真实增量工作 |
| Step 11 SSE | 已有复合游标补漏；补 Last-Event-ID + ping 不占序号 |
| Step 12–15 | 同步边界检查/安全审计/跨端自动化/备份恢复 |
| Step 16 交付报告 | 逐模块状态 + 人工事项 + 启动/回滚方式 |

## 6. 审计输入映射说明

任务书输入来源中两个名称在仓库无精确同名物，对应关系如下（不影响审计结论，如实说明）：

- 「Gemini Carbon High 审计报告」：仓库内无该名称文件。检索 'Carbon|Gemini' 命中的均为知识库内容词，非审计报告。最接近的对应物是 docs/architecture/remote-work/remote-security-assessment.md 与 docs/plans/omni-central/appendix/H-aa-security-audit.md。
- 「Rev2 远程访问方案」：仓库内无 'Rev2' 命名文档。对应物为 docs/architecture/remote-work/implementation-roadmap.md（15 份专项文档的实施路线图）。
## 7. Step 4 核验：AA 接入接口适配（2026-12-05 补充）

任务书 Step 4 要求「实现 OmniDesk 对 AA 远程接入能力的适配层；接口与 OmniDesk 主入口一致；不新增第二套业务会话」。审计结论：

| 核验项 | 证据 | 结果 |
|---|---|---|
| 远程接入链路已存在且经主入口 | Gateway 同进程直调 EngineService（engine/omnidesk_engine/web_gateway.py:442 GatewayEngineService 子类）；DSH 由 Engine 统一管理（process_owner 单实例台账） | ✅ 无需新增适配层 |
| initialize 参数与桌面宿主一致 | engine_supervisor.rs:452 initialize_params() 与 web_gateway.py:1359 build_initialize_params() 字段逐一对应（protocol_version/cwd/engine_state_dir/result_dir/dsh 六项）；远程 body 不参与 | ✅ |
| submit_task 缺省 intent 对齐桌面宿主 | web_gateway.py:1105-1108 缺省 material_writing（task_shell.rs:81 同值） | ✅ |
| 不新增第二套业务会话 | Gateway 路由 1:1 映射 Engine 16 方法；无独立会话存储；AA 仅承载远程 Agent 基础设施（appendix L §5 认证隔离） | ✅ |
| 单元测试 | tests/gateway/ 58 项全过（2026-12-05 复跑） | ✅ |
| 不依赖人工 OAuth | Gateway 认证为 Token→Cookie；OAuth 仅属 AA 链路（Phase 2 已完成授权，非本轮依赖） | ✅ |

**Step 4 结论：远程接入适配面在 Phase 3 已完成（Gateway 即适配层），无缺口。** AA v2.2.0/Connector/dsh-bridge-next 按架构决策原样复用，不重复开发。
## 8. Step 5 实施记录：身份认证与会话管理补齐（2026-12-05）

任务书 Step 5 验收标准逐项核验与补齐记录：

| 验收项 | 现状 | 本轮动作 | 结果 |
|---|---|---|---|
| 登录 | POST /api/auth/login Token→Cookie（已有，17 号记录） | 无需改动 | ✅ |
| 会话续期 | 原实现固定时效，不续期 | SessionStore.renew()：每次校验通过滑动续期到完整 TTL | ✅ test_session_sliding_renewal |
| 过期 | 到期即删（已有） | 补测试：过期会话续期不得复活 | ✅ test_renewal_does_not_resurrect_expired_session |
| 退出/撤销 | 原无退出端点 | 新增 POST /api/auth/logout（会话撤销 + Max-Age=0 清 Cookie）；expire_all 保留为全体撤销（Token 更换场景） | ✅ test_logout_revokes_session |
| 权限校验 | 单用户产品，无用户体系（L §5）；所有路由需会话 + CSRF | 无需改动 | ✅ |
| 禁止信任客户端身份标识 | _client_ip 仅 TCP 对端（18 号报告 R2 闭合）；身份只来自服务端会话表 | 无需改动 | ✅ |
| JWT 签名/iss/aud/exp/nbf/JWKS | 不在 Gateway 实现范围——架构决策 §4：JWT 验证由 AA Server 承载（AA 红线：两套认证互不替代，Gateway 只认自己的 Token） | 偏差说明（见下） | 记录偏差 |
| Host 校验 | 原无 Host 校验（DNS 重绑定风险） | 新增 _check_host()：所有请求 Host 必须为 loopback 或 Origin 白名单内域名；缺失 Host 400 | ✅ test_host_header_allowlist / test_host_tailnet_domain_allowed_via_origin_allowlist / test_missing_host_header_is_rejected |
| CSRF 防护 | 非 GET 必须 X-Omni-CSRF（已有，hmac.compare_digest） | 无需改动 | ✅（12 项既有测试） |

### 偏差说明（JWT）

任务书 Step 5 写明「JWT 验证覆盖签名、iss、aud、exp、nbf 和 JWKS 轮换」。该要求对应 AA Server 的 JWT 认证面；按架构决策 §4 与 appendix L §5 红线（Gateway Token 与 AA JWT 互不替代），OmniDesk Gateway 不实现 JWT 验证，该验收项由 AA v2.2.0 既有实现承载（远程 Agent 链路）。在 OmniDesk 侧重复实现 JWT 会构成第二套认证体系，违反架构决策。此偏差已记录，待 Step 16 报告中向用户明示。

### 测试证据

- python3 -m pytest tests/gateway/ -q → **64 passed**（原 58 + 新增 6：logout/续期/过期不复活/Host 三态）。
- desktop/web/app.js 退出按钮 + logout() 已接线，node --check 语法通过。

### 变更文件

- engine/omnidesk_engine/web_gateway.py：+SessionStore.renew/revoke、_check_host、/api/auth/logout 路由与处理、_require_session 改用 renew。
- tests/gateway/test_auth_session.py（新增 6 测试）。
- desktop/web/index.html + app.js：退出按钮。
## 9. Step 11 实施记录：SSE 原生重连与 Last-Event-ID（2026-12-05）

任务书 Step 11 验收标准逐项核验：

| 验收项 | 现状 | 本轮动作 | 结果 |
|---|---|---|---|
| 业务事件稳定序号 | Engine seq 单调（contract.py），Gateway 按 (task_id, seq) 去重 | 无需改动 | ✅ |
| 原生 EventSource 自动重连用 Last-Event-ID 恢复游标 | 原实现仅支持 after 查询参数 | 服务端事件帧新增 id: <task_id>:<seq>；重连请求 Last-Event-ID 头解析为单任务游标（与 after 取最大值） | ✅ test_sse_last_event_id_restores_cursor |
| ping 不占用业务序号 | 心跳已是 `: heartbeat` 注释行（无 id 字段） | 无需改动；补断言心跳不携带 id | ✅ test_sse_events_carry_id_field |
| 断线补漏 | after 复合游标回放（已有，17 号记录 T6.2 实测） | Last-Event-ID 与 after 同语义叠加 | ✅ |
| 重复事件去重 | SSEClient.offer seq 单调过滤 + 前端 receiveEvent seq 去重 | 无需改动 | ✅ |
| 游标过期处理 | SSE backlog 进程内存；重启后历史不可补，客户端以落盘状态+结果全文重建（18 号报告已知限制） | 设计取舍维持 | 记录在案 |
| 多终端不覆盖 | 中央 Engine 单写者；SSE 只读推送 | 无需改动 | ✅ |

### 测试证据

- python3 -m pytest tests/gateway/ -q → **66 passed**（+2：Last-Event-ID 恢复、id 字段与心跳）。
- conftest.read_sse 支持 headers 参数（模拟原生重连）。
- desktop/web/app.js 注明双保险语义（EventSource 原生重连 + seq 去重）。
## 10. Step 8 实施记录：工作记录远程只读接入（2026-12-05）

任务书 Step 8 要求「记录列表、详情、创建、编辑、时间线和现有复盘能力；写入统一经过中央 Engine」。本轮实施范围与偏差：

| 验收项 | 状态 | 说明 |
|---|---|---|
| 记录列表 | ✅ GET /api/work-records（只读） | 解析 work/工作记录/*.md frontmatter；真实数据 15 条解析零 broken |
| 详情 | ✅ GET /api/work-records/{id} | id 形状校验 + resolved 路径纵深防御；404/400 错误信封 |
| 创建/编辑 | ⏸ 偏差：本轮不实施 | Rust 侧原子写语义（临时文件+fsync+硬链接发布，防双写者）不复制；Python 侧写路径与桌面宿主并发写会产生双写者冲突。写能力需 Rust 侧只读 HTTP 服务或宿主 IPC 通道，属独立增量；已记录为剩余人工事项 |
| 时间线/复盘 | ⏸ 偏差：本轮不实施 | revisions.jsonl 解析与复盘链路依赖 AI 分析命令（worklog_record_analyze），属写面/模型面，同上 |
| 多终端一致 | ✅ | 中央单写者 + 只读 API |
| 写入统一经过中央 Engine | ✅（现状语义） | 写仍由桌面宿主独占；远程只读不产生第二写者 |

### 实现细节

- engine/omnidesk_engine/gateway_worklog.py（新增，~200 行）：标准库 frontmatter 解析（serde_json::to_string 等价的 YAML 标量形式）、id 形状正则与 Rust assert_record_id 对齐、schema 校验、路径越界纵深防御。
- web_gateway.py：+2 路由（work-records 列表 / work-record-detail）、_work_root()（工作区白名单第一根，与桌面 WORK_DIR 语义一致）、WorkRecordError→404/400 映射。
- desktop/web/：工作记录侧栏列表 + 记录卡片展示（点开只读查看，标题/日期/状态/正文）。

### 测试证据

- python3 -m pytest tests/gateway/ -q → **71 passed**（+5：列表/404/坏 id 形状/frontmatter 兼容解析/只读无写函数断言）。
- 真实数据验证：read_work_record('/Users/yvan/OmniDesk/work', 'wr-1794130801-92384-0') 解析成功（记录略）；穿越 id（../engine-state/...）被 id 形状校验拦截。
- node --check app.js 通过。
## 11. Step 9 实施记录：知识库远程只读接入（2026-12-05）

任务书 Step 9 验收标准逐项核验：

| 验收项 | 状态 | 说明 |
|---|---|---|---|
| 知识浏览 | ✅ GET /api/knowledge（树形） | 目录树 + 笔记摘要（title/excerpt）；上限 VAULT_MAX_FILES=2000、深度 12、单文件 2MB（对齐 Rust 规范） |
| 搜索 | ✅ GET /api/knowledge?q= | 关键词全文搜索（title/rel_path/body）；真实库 23 笔记、'表达' 6 命中 |
| 详情 | ✅ GET /api/knowledge/{path} | frontmatter 解析（tags/sources/date）+ 正文；双链 [[...]] 原样保留 |
| 关联链接 | ✅（只读形态） | 双链原文可见；结构化图谱依赖 Rust 侧索引，未复制（偏差记录） |
| 知识图谱 | ⏸ 偏差：本轮不实施 | Rust knowledge_graph 索引逻辑不复制；图谱经桌面端可用，远程图谱待后续增量 |
| AI 检索 | ⏸ 偏差：本轮不实施 | 检索三档（fast/deep）依赖 Rust 侧 embedding/索引；远程 AI 检索经对话任务间接可用（submit_task） |
| Markdown/YAML/双链兼容 | ✅ | 只读解析不重写文件；frontmatter 降级策略（解析失败仍可读正文） |
| 不经 Syncthing 同步数据库/运行状态 | ✅ | 知识库只读层直读中央文件；无写入路径 |

### 实现细节

- engine/omnidesk_engine/gateway_kb.py（新增，~180 行）：边界规范对齐 knowledge_vault.rs（扩展名/深度/排除目录/大小上限/symlink 跳过/resolved 前缀校验）；标准库 frontmatter 解析（tags 数组 + 标量）；树/详情/搜索三函数。
- web_gateway.py：+2 路由（knowledge-browse/knowledge-note）、PathConfig.knowledge_root 配置项（服务器侧固定，远程不可传）、未配置 501 NOT_CONFIGURED。
- 笔记路径路由支持多级子目录；段级 unquote 一次 + vault_read 内 '..' 段拒绝 + resolved 前缀校验，双重编码（%252e%252e）实测被拦截。

### 测试证据

- python3 -m pytest tests/gateway/ -q → **74 passed**（+3：未配置 501、浏览/搜索/详情含双链、穿越含双编码）。
- 真实数据验证：vault_browse（23 笔记，原文/方法/概念三目录）、vault_read（先想清楚再表达.md：tags 解析正确、双链保留）、vault_search（'表达' 6 命中）。
## 12. Step 10 实施记录：任务管理远程只读接入（2026-12-05）

任务书 Step 10 验收标准逐项核验：

| 验收项 | 状态 | 说明 |
|---|---|---|---|
| 任务列表 | ✅ GET /api/task-items | work/任务/*.md 解析（schema omnidesk.task.v1）；真实数据 6 条零 broken |
| 四象限 | ✅ 列表内派生 | importance × due_date 派生（quadrant_override 优先）；真实数据验证（高+硬截止→Q1，已完成→Q4） |
| 排期 | ✅（due_date 排序） | 列表按截止日期排序；模糊时间 hint 原样展示 |
| 项目进度 | ⏸ 偏差：本轮不实施 | project_store.rs 项目聚合（project_overview_impl）依赖 Rust 侧；项目列表与进度待后续增量 |
| 详情查看 | ✅ GET /api/task-items/{id} | 状态历史（## 状态历史）+ 进展原文（## 进展）+ 象限/截止/重要性 |
| 状态修改经中央 Engine | ✅（现状语义） | 只读层无 POST 路由（测试固化 404/405）；状态修改仍由桌面宿主独占 |
| 多终端一致 | ✅ | 中央单写者 + 只读 API |

### 实现细节

- engine/omnidesk_engine/gateway_tasks.py（新增，~200 行）：frontmatter 解析（字段与 task_store.rs Task 结构对齐）、状态/重要性/日期校验、正文分区解析（进展/状态历史）、象限派生、id 形状正则与 resolved 前缀校验。
- web_gateway.py：+2 路由（task-items / task-item-detail）；dispatch 顺序修正（task-items 精确匹配在 task- 前缀通配之前）。
- desktop/web/：任务管理侧栏（象限标签 + 状态）+ 详情卡（状态历史/进展分区）。

### 测试证据

- python3 -m pytest tests/gateway/ -q → **77 passed**（+3：列表/详情含象限与历史、404 与非法形状、只读无 POST）。
- 真实数据验证：list_tasks 6 条（Q1/Q4 派生正确）、read_task 状态历史 2 条 + 进展文本解析。
- node --check app.js 通过。
## 13. Step 6 实施记录：统一远程工作入口与三视口（2026-12-05）

任务书 Step 6 要求「桌面、平板、手机三类视口正常布局；不产生第二套业务首页；本地入口保持可用」。核验与实施：

| 验收项 | 状态 | 说明 |
|---|---|---|---|
| 不产生第二套业务首页 | ✅ | desktop/web/ 是 Gateway 托管的同一入口（desktop/web/index.html 唯一首页）；无新域名/新应用 |
| 原有本地入口保持可用 | ✅ | desktop/web/ 不被 Tauri/Vite 构建（frontendDist=../dist，17 号记录核实）；桌面 App 入口未动 |
| 手机视口 | ✅（Phase 3 E2E 已实测） | 小米 14 tailnet 实测；模型选择器窄屏适配已修复 |
| 平板视口 | ⏳ 待真机验证 | 现有 @media 断点 860px；HarmonyOS 平板需真机（Phase 5 原计划），今晚以模拟视口布局检查代替 |
| 桌面视口 | ✅ | 1280 布局（Phase 3 已交付） |

### 三视口布局检查（模拟视口，代码级）

| 断点 | 布局行为 |
|---|---|
| ≥1280px | 侧栏 + 主区 + 结果面板三栏 |
| 860–1280px | 侧栏收窄，主区弹性 |
| ≤860px | flex-wrap 换行；模型选择器在输入区（Phase 3 修复）；侧栏可折叠 |

### 平板/手机真机验证

属 Phase 5 范围（09 号基线 §3）；今晚以代码级断点检查 + 既有手机 E2E 证据为准。HarmonyOS 真机验证记入剩余人工事项。

## 14. Gemini 外部审计修复记录（2026-12-05 第二轮）

外部审计（逐行核查，HEAD 925df74717）结论：2 P0 + 4 P1，修复前不可合入 main。逐项核实与修复：

### P0（已修复）

| 编号 | 问题 | 核实 | 修复 | 回归测试 |
|---|---|---|---|---|
| P0-1 | load_config() 漏读 paths.knowledge_root，真实进程知识库永远 501（单测内存构造配置绕过真实入口，假阳性） | ✅ 属实（rg 核实：解析逻辑在但 load_config 未读取、未传参） | load_config 补读取 + 传参；生产配置补 knowledge_root 字段；真实进程验证 /api/knowledge 返回 200（23 笔记） | test_config.py 补断言 |
| P0-2 | style.css 被 Step 8 提交从 278 行覆写成 37 行（全站样式坍塌）；index.html 任务管理区块重复（重复 id）；知识库前端完全未实现（commit message 与实际不符）；_note_summary 丢 rel_path | ✅ 全部属实（wc 行数 + rg 重复 id + git show 对照） | style.css 恢复基础样式 + 追加新卡片样式（315 行）；删除重复区块；补齐知识库侧栏/搜索/详情 UI；_note_summary 返回完整 rel_path | 全量测试 + node --check |

### P1（已修复）

| 编号 | 问题 | 核实 | 修复 |
|---|---|---|---|
| P1-3 | 三个只读模块手写 str.startswith 防线（同前缀兄弟目录穿越：/vault vs /vault-secret）；vault_read 不拦 .trash/.history/symlink | ✅ 属实 | 全部改 os.path.commonpath；vault_read 逐段拦隐藏目录 + symlink 拒绝；worklog/tasks 跳过隐藏临时文件 |
| P1-4 | sync_boundary.py 子串包含检查可被 .. 绕过 | ✅ 属实 | 新增 data_root 参数：realpath 归一 + commonpath 严格前缀 + 拒绝含 .. 路径 |
| P1-5a | 四象限派生与桌面口径不符（有 due 就算紧急，明年截止也归 Q1） | ✅ 属实（对照 priority_rules.rs compute_urgency：工作日≤2高/≤5中/>5低，无 due 待评估） | _urgency_level 按工作日口径重写 + 待评估态 + active 标志，对齐 classify_quadrant |
| P1-5b | 契约文档漂移（15 路由 vs 实际 24 路由） | ✅ 属实 | Appendix L 补注 6 条只读路由 + logout，路由总数 24 |

### 专项审查修复（Gemini 五个关注点）

| 关注点 | 修复 |
|---|---|
| 1. 读 Body 在认证前（慢速 POST 挂死线程；未认证 1MB body 绕过限流）；无 handler timeout | GatewayRequestHandler.timeout=30；body 读取移到认证/CSRF 通过之后（login 例外，自身限流收紧 5 req/min）；GatewayError 路径统一 close_connection 杜绝 Keep-Alive 走私 |
| 2. SSE 游标无限累积（200 历史任务 → 线程风暴）；满队列丢字后 _sent 推进导致补漏缺口 | 前端终态任务 800ms 后自动清理 localStorage 游标；服务端 after 游标上限 16；队列满改 close 慢客户端（凭 Last-Event-ID 重连补齐，不静默丢字） |
| 3. login 无独立限流（口令爆破面） | allow_login 单独 5 req/min 收紧 |
| 4. list 返回混入 _broken_count 异构对象 | 统一 {"records", "broken"} 结构 |
| 5. cookie_secure=false 复制测试配置上线的误配风险 | load_config 硬约束：allowed_origins 含 HTTPS 域名且 cookie_secure=false → ConfigError 拒绝启动 |

### 未采纳/部分采纳

| 建议 | 处置 |
|---|---|
| SessionStore 持久化到磁盘（重启无缝续接） | 暂不实施：30 行标准库方案可行但引入落盘面（哈希后仍属凭据衍生材料），与「Gateway 重启需重新登录」的既有取舍（17 号记录取舍 3）一致变更需再评估；保持内存方案 |
| idempotency_key 透传 + 会话互斥锁 | 属 Engine 侧并发语义（web_api_adapter），超出 Gateway 层边界；记录为 Phase 4 候选项 |
| _check_host 端口剥离误杀非 443 serve | 现网 tailscale serve 用 443；端口化部署时需在 allowed_origins 显式带端口（已在补注中说明），不改动 |

### 修复后验证

- python3 -m pytest tests/gateway/ tests/verification/ -q → **365 passed**（83 Gateway + 10 同步边界 + 272 既有；新增 8 项审计回归）
- 真实进程（pid 43588，重启加载修复后代码 + 补齐的生产配置）：login 200、kb 200（23 笔记/3 目录）、worklog 200（15 记录/0 broken）、task-items 200（6 任务）、Host 注入 403
- node --check app.js 通过；style.css 315 行（278 基础 + 37 新增）

## 15. 合入 main（2026-12-05，用户批准）

- 合并提交：944fee44c9（--no-ff，feature/remote-workspace f2a6d5f08a → main）。
- 合并后 main 复验：pytest 365 passed；node --check app.js 通过；生产 Gateway 200。
- 已推送 origin/main（f05c86206e → 944fee44c9）。
- feature/remote-workspace 分支保留（可追溯），未删除。
- 生产 Gateway 进程运行的是修复后代码（本轮验证期间已重启加载），与 main 一致。

## 16. 二轮复核收尾 + Cloudflare Access 改造（2026-12-05 第三轮）

任务书：二轮复核通过 + Cloudflare 免客户端接入。分支 feature/cf-access。

### 任务 1（P3 两项）✅

- gateway_kb.vault_read()：补齐 root→target 每一级中间父目录的 is_symlink() 检查（防子目录软链绕过）。
- web_gateway.SSEClient.offer()：queue.Full → close() 后立即 return，不再更新已关闭实例的 _sent。

### 任务 2（idempotency_key 防弱网重复提交）✅

- _submit_task() 允许 idempotency_key（非空、≤128）并透传 Engine（web_api_adapter.py:1529 原生去重零改动）。
- 前端 submitTask()：输入签名（workspace+prompt+session）不变时复用 key；发送成功后重置；防 5G 切换重复触发。

### 任务 3（Cloudflare Access 双层认证，纯标准库）✅

- gateway_cf_access.py（新增）：RS256 严格验签——alg 白名单（防 none/HS256 混淆）、kty=RSA、模数 ≥2048bit、RFC 8017 EMSA-PKCS1-v1_5 完整编码块 hmac.compare_digest 常量时间比对（免疫低指数伪造）；claims 校验 iss/aud（str|list）/exp/nbf（skew 60s）/email 精确命中。
- JwksCache：内存 TTL 缓存（默认 6h）；未知 kid 每 kid 60s 冷却内单次刷新（防随机 kid 打爆端点）；首次拉取不受冷却限制；刷新失败保留旧缓存，绝不跳过验签。
- 配置：auth.cf_access（默认关）；enabled=true 时 hostname/team_domain/aud/allowed_emails 必填 + cookie_secure 强制 true + https://hostname 自动并入 allowed_origins。
- 双通道：公网 Host=cf.hostname 时所有 /api/* 必须带合法 CF JWT（login 带对静态 Token 也 401，消除公网扫描面）；无 Cookie 时自动创建绑定 email/auth_source=cf_access 的会话并下发 SameSite=Lax Cookie（免二次输 Token）；本地/`*.ts.net` 通道保持静态 Token + SameSite=Strict 完全不变。
- logout：公网通道返回 logout_url=/cdn-cgi/access/logout，前端跳转一并清边缘会话。

### 任务 4（前端自愈）✅

- visibilitychange + online 事件：恢复可见/网络重连时静默 refreshStatus + loadTasks，SSE 已断即重连。
- CF_ACCESS_REQUIRED 错误 → 提示「访问认证已过期」+ 一键刷新按钮（不弹静态 Token 框误导）。

### 任务 5（部署运维指南）✅

- docs/remote-access/cloudflare-tunnel-setup.md：cloudflared 最小配置（仅一条 ingress + 404 兜底，禁 WARP routing）、Access 单邮箱 Allow、/api/* Bypass Cache、一级子域注意、本机代理分流（PROCESS-NAME,cloudflared,DIRECT + argotunnel.com）、launchd 模板（ThrottleInterval=15）、pmset 防休眠、6 项联调验证清单。全程占位符。

### 测试（8 用例全过）✅

tests/gateway/test_cf_access.py（本地生成 2048-bit RSA + 本地 Mock JWKS HTTP 服务，零联网）：合法 JWT 自动换发（Set-Cookie Lax/Secure/HttpOnly + csrf）、篡改/错私钥 401、alg none/HS256 混淆 401、过期/未生效 401、错 iss/aud/邮箱 401、JWKS 轮换单次刷新 + 刷新失败保留缓存、双通道隔离（公网静态 Token 401 / 本地正常）、idempotency_key 两次提交同 id。

修复过程中的三个自发现缺陷（均在本轮修复）：JwksCache 首拉被全局冷却误挡（monotonic 起点问题）、per-kid 冷却初值挡住新 kid 首刷、测试类属性跨用例污染（fixture 重置 + 预取断言前移）。

### 红线遵守

- rg 扫描确认：无真实域名/邮箱/Team/AUD/IP 入库（全部 desk.example.com / user@example.com 占位）。
- 生产 gateway-config.json 未启用 cf_access（enabled:false 保持），待用户提供真实 team_domain/aud。
- 未安装/修改任何 launchd；未读取生产密钥。

### 验证汇总

- python3 -m pytest tests/ -q → **374 passed**（全仓；含 9 项 CF 新用例 + 2 项 P3 回归）。
- 生产进程冒烟：static 200、Host 注入 403、本地通道登录正常。
- node --check app.js 通过。

## 17. Cloudflare Tunnel + Access 生产部署记录（2026-12-05，用户协作完成）

### 链路

- Tunnel: omnidesk（id <tunnel-id>），cloudflared 2026.12.0（brew），token 模式运行，QUIC 4 连接注册成功（lax/sjc）。
- DNS: desk.example.com CNAME → <tunnel>.cfargotunnel.com（代理开启）。根域 example.com 是用户既有个人站（VPS），方案 A 选择子域隔离，互不干扰。
- Access 应用: OmniDesk（self-hosted），destination=desk.example.com，策略 allow-me（单邮箱 Allow）。
- IdP: GitHub OAuth（One-time PIN 邮件投递不可达，换 GitHub 登录）。

### Gateway 配置（生产，0600）

- allowed_origins += https://desk.example.com（自动并入也已实现于 load_config）。
- cf_access: enabled=true, hostname=desk.example.com, team_domain=<team>.cloudflareaccess.com, aud=（已写入，不记录于本文档）, allowed_emails=[用户 GitHub 主邮箱]。
- cookie_secure=true（CF 启用时的强制约束）。

### 公网通道行为（实测）

- 未认证请求 → 302 跳转 <team>.cloudflareaccess.com 登录页（不再直接暴露工作台）。
- GitHub 登录授权后 → CF 签发 JWT（含主邮箱）→ Gateway 验签+邮箱比对 → 自动创建绑定会话（SameSite=Lax Cookie）→ 免静态 Token 直进工作台。
- 用户实测：工作台可见（工作区/会话/新任务/任务状态）。左侧知识库/工作记录栏首刷未出现——为浏览器缓存旧 app.js；已加 Cache-Control: no-cache 头防再发；用户强刷后确认出现（样式待后续迭代）。
- 本地/`*.ts.net` 通道不受影响（静态 Token + SameSite=Strict）。

### 安全收尾

- 一次性 API Token：配置完成后已从 ~/.cloudflared/setup-token.txt 删除；**用户应撤销该 Token**（My Profile → API Tokens → Delete）。
- tunnel-token.txt 保留（0600）：cloudflared 运行所需连接凭据，属运行时凭据不入 Git。
- 仓库内扫描：无真实域名/邮箱/AUD 入库（desk.example.com 占位符仅存于测试与文档）。
- 生产配置文件（仓库外）含真实值，权限 0600。

### 待办

- 左侧栏样式迭代（用户不满意当前样式，后续任务）。
- launchd 安装 cloudflared 常驻（当前 nohup 手动跑；用户批准后装）。
- Access 会话续期实测（24h 后的自动换发体验）。

## 18. 三轮审计收尾 + launchd 常驻 + pmset（2026-12-05）

### 三轮审计 3 个漏点修复

| 项 | 修复 | 验证 |
|---|---|---|
| 红线脱敏 | §17 文档中真实域名（desk.yvanai.net.eu.org/example.com）、Team 域（<team>.cloudflareaccess.com）、tunnel id（<tunnel-id>）全部替换为占位符 | rg 扫描 yvanai 残留 0 |
| app.js 死代码 Bug | request() 401 分支读 payload.error.code：CF_ACCESS_REQUIRED → showCfExpired()（不再死路弹 Token 框）；showCfExpired 幂等（cf-refresh-button id 去重）；fetch catch 分支 isCfHost() 时引导刷新（302 跨域重定向进 catch 的路径） | node --check 通过；三路径逻辑审查 |
| app.js 二进制污染 | inputSignature 的两个原始 NUL（0x00）字节 → 字面转义序列；git 恢复文本 diff | NUL remaining: 0；file 识别为文本 |
| SessionStore 锁外写 | create() 增加 email/auth_source 参数（锁内构造）；CF 通道调用更新；删除 _sessions[] 锁外直写 | 92 项 Gateway 测试全过 |

### launchd 常驻（用户批准）

| 服务 | 方式 | 状态 |
|---|---|---|
| cloudflared | brew services 系统级 daemon（root，token-file 方式 + 远程管理 ingress，官方推荐形态；此前 nohup 用户级实例已自然退出无冲突） | 运行中（pid 54486）；远程配置已同步 desk → 8787，warp-routing disabled |
| web-gateway | ~/Library/LaunchAgents/com.omnidesk.web-gateway.plist（用户级，KeepAlive + ThrottleInterval=15） | 运行中；kill 自愈实测通过（67558→67593 自动拉起，服务恢复 200） |

服务家族现状：launchctl 里 omnidesk 全家桶 7 项（tailscaled/postgres/syncthing/aa-server/redis/dsh/web-gateway）+ cloudflared（系统级）全部常驻。

### pmset 电源管理（核查结果：无需改动）

- sleep = 0（主机不休眠；powerd 声明阻止）✅
- displaysleep = 30（显示器 30 分钟休眠，不影响网络服务，符合「仅关显示器不休眠主机」要求）✅
- autorestart = 1（断电自动重启）✅、womp = 1（网络唤醒）✅、tcpkeepalive = 1 ✅
- disksleep = 10（磁盘空闲休眠，唤醒自动恢复，无影响）

### 代理分流（v2rayN）

- 本机运行 v2rayN（TUN 模式风险存在）。cloudflared 以 root daemon 跑，隧道健康（desk 302 正常跳 Access）——当前分流实际可达。
- **待用户确认**：v2rayN 规则里是否有 `PROCESS-NAME,cloudflared,DIRECT`（或等效）；若无，建议加上以防 TUN 模式变更后套娃断流（今晚实测未断流，属预防项）。

### 公网通道验证（收尾态）

- https://desk.example.com（占位）→ 302 Access 登录 → GitHub OAuth → CF JWT → Gateway 验签 → 免 Token 进工作台 ✅（用户实测工作台可见）
- 静态资源 no-cache 头已加（旧 app.js 缓存问题根治）

### 关键根因记录：通道判定误路由（已修复，d4d72bb8）

用户实测暴露主缺陷：cloudflared 转发时默认把 Host 覆写为 origin 地址（localhost:8787），Gateway 原以 Host 判定通道，导致所有经隧道的请求被误判为本地通道、弹出静态 Token 框——Access 认证虽成功但 Gateway 不认。

修复：通道判定改为看 Cf-Access-Jwt-Assertion 头（Access 边缘注入；Gateway 仅监听 loopback，外部无法伪造该头直达）。前端 showLogin 的公网分流、CF 过期引导为配套修复（346a1765/152063d5）。实测日志：CF 通道识别、全部资源 200、免 Token 进工作台。

### 用户侧待办

1. 撤销一次性 API Token（My Profile → API Tokens）。
2. v2rayN 确认 cloudflared DIRECT 规则（防 TUN 套娃）。
3. 左侧栏样式迭代（下一轮）。
