# 双向同步、离线缓存及冲突处理机制设计（Step 11，2026-12-06 修订）

- 日期：2026-11-27（初版）；2026-12-06（架构修订）
- 问题：Central Authority、Local Cache、Sync Queue、Revision、乐观并发、幂等、Change Log、冲突处理、删除同步。

> **2026-12-06 修订说明：** 本文 Step 11 初版的「中央 Authority + 客户端只读缓存」模型以及「Syncthing 仅限 workspace/库、排除 work/」的评估**已废弃**。当前落地架构为「双端独立引擎 + 底层数据同步」的分布式高可用方案：Mac 与 Windows 各自运行完整 OmniDesk 引擎，独立建库、独立检索，消除 Mac 断网或断电时的单点故障。初版中乐观并发、事件表、软删等存储层设计仍然有效，但访问模型以下文修订后的矩阵为准。

## 1. 总体模型

当前模型为**双端对等 + 单向权威目录的混合拓扑**，替代初版的「中央 Host ↔ 只读缓存」模型。

```
Mac mini（家庭主节点）                Windows（移动/外部节点）
┌──────────────────────┐            ┌──────────────────────┐
│ OmniDesk 引擎（完整） │            │ OmniDesk 引擎（完整） │
│ 本地 SQLite + 向量库  │            │ 本地 SQLite + 向量库  │
└──────────┬───────────┘            └───────────┬──────────┘
           │        Syncthing 文件同步           │
           └──────────────┬─────────────────────┘
                          │
              库/知识库、work/写作：双端对等双写
              work/工作记录、work/任务：Mac 单向权威
```

- **双端对等双写域**：库/知识库、work/写作。两端均可本地写入与编辑，Syncthing Send & Receive 双向合并，纯文本 Markdown 冲突概率极低。
- **Mac 单向权威域**：work/工作记录、work/任务。Mac 端 Send Only 唯一写入，Windows 端 Receive Only 只读查阅；Windows 端对状态机类数据（TODO/DONE）的操作回落到远程或 Mac 主节点执行。
- **本地引擎独立**：两端各自监听本地文件变动，各自构建与维护本地 SQLite 索引与向量库，任一端断网/断电不影响另一端的 AI 计算与知识检索闭环。
- **Sync Queue（初版设计，保留备用）**：当未来某数据域需要「离线写 + 重连提交」语义时启用；本次落地的四个目录不使用该机制。

## 1.1 双端同步与计算边界（2026-12-06 新增）

### 数据分类与同步策略矩阵

| 数据域 | 同步方向 | Syncthing 模式（Mac / Win） | 架构意图 |
| --- | --- | --- | --- |
| 库/知识库 | 双端对等读写 | Send & Receive / Send & Receive | 高频交互底座，Windows 可本地沉淀灵感与知识卡片，双向合并。 |
| work/写作 | 双端对等读写 | Send & Receive / Send & Receive | 草稿随时随地对等编辑。 |
| work/工作记录 | Mac 权威只读 | Send Only / Receive Only | 时间序列日志严格单写者，防止多端并发写入导致时间戳与流程序列错乱。 |
| work/任务 | Mac 权威只读 | Send Only / Receive Only | 状态机数据（TODO/DONE）严格单写者，Windows 仅查阅，状态操作回落 Mac 或远程。 |

### 计算边界

- **独立建库**：Mac 与 Windows 各自运行完整 OmniDesk 引擎，各自监听本地文本变动，各自构建与维护本地 SQLite 索引与向量库。本地无数据库但有 .md 文件时，引擎冷启动自动全量重建（engine/omnidesk_engine/knowledge_watcher.py 的 ensure_ready / full_rebuild）。
- **静默热更新**：Syncthing 后台拉取或覆盖 .md 文件触发本地文件系统事件，Watcher 捕获后按 debounce 间隔对本地索引执行 upsert 或 delete，保持索引与文本最终一致。
- **强隔离护城河（.stignore）**：所有同步目录强制注入 templates/syncthing/.stignore.template，屏蔽全部数据库（*.db、*.sqlite、*.sqlite-wal、*.sqlite-shm）、向量库与大文件缓存（chroma/、vector_store/、embeddings/、.bge-m3-cache/）、运行环境（node_modules/、.next/、dist/、.env*）、编辑器独占状态（.obsidian/workspace.json、.vscode/）以及 Syncthing 自身状态与冲突文件。数据库与索引文件永不进入同步通道，杜绝 WAL 日志锁冲突导致的文件损坏，同时保证两端索引天然独立、互不污染。
- **单点故障消除**：任一端离线时，另一端拥有完整文本副本与独立本地 AI 计算能力（云端大模型 API 密钥双端各自配置），检索与写作闭环不中断。

### 落地脚本对应关系

| 脚本/文件 | 作用 |
| --- | --- |
| scripts/syncthing_setup.sh | Mac 端初始化：注册 Win 设备，按矩阵模式挂载 4 条文件夹（幂等）。 |
| scripts/syncthing_setup_win.ps1 | Windows 端对照初始化，模式与 Mac 矩阵对齐。 |
| scripts/inject_stignore.sh | 向 库/* 与 work/* 各一级子目录注入/合并 .stignore（幂等，保留自定义行）。 |
| templates/syncthing/.stignore.template | 屏蔽规则标准模板。 |
| engine/omnidesk_engine/knowledge_watcher.py | 本地 SQLite 索引冷启动重建 + mtime/size 增量热更新 + 冲突文件登记。 |
| docs/architecture/remote-work/sync-conflict-playbook.md | 冲突文件人工裁决流程。 |

## 2. 版本与并发

| 机制 | 设计 |
| --- | --- |
| Revision | 文件级：SHA-256（已有 sha256.rs）+ updated_at；集合级：events.jsonl 的 seq（全局单调） |
| 乐观并发 | 读写请求带 If-Match: <hash>；服务端不匹配返回 409 + 当前版本；客户端三路合并或人工选择 |
| 幂等 | 写操作带 client_op_id（UUID）；服务端去重表（内存 + events 落盘 ref）防重复提交 |
| Change Log | events.jsonl 即 change log（追加、seq 单调、不存正文）；客户端按 seq 增量拉取失效列表 |
| 同步队列 | 仅"允许离线域"（成果新建、知识新建/编辑）产生队列项；中央实时域离线只读 |

## 3. 冲突处理规则

| 数据 | 冲突场景 | 处理 |
| --- | --- | --- |
| 任务/项目元数据字段（state、due 等） | 双端同时改 | 409；提示双方值，用户选（单用户场景，低频） |
| 任务追加段（## 进展/## 状态历史） | 双端同时追加 | 追加天然可合并（行级 append），服务端合并两条并记 actor |
| 成果/知识既有文件 | 双端改同文件 | 409 + 三方对比（中央/本地/基线快照），默认保留中央，本地另存副本 |
| 成果/知识新建文件 | 各自新建 | 文件名唯一化（时间戳后缀），无真冲突 |
| 删除 vs 编辑 | 一端删一端改 | 删除是软删（移目录）；编辑命中软删对象 → 409，用户裁决恢复或丢弃 |
| events.jsonl | 永远只有中央单写者 | 无冲突 |

补充（2026-12-06）：文件级 Sync 冲突的处理流程见 docs/architecture/remote-work/sync-conflict-playbook.md；knowledge_watcher 只登记不自动合并。

## 4. 删除同步

- 业务实体删除 = 状态迁移（已取消）或移入 quarantine 目录，产生 task.deleted 类事件。
- 客户端缓存收到事件后移除缓存项。
- 物理清理只由中央定期维护（保留 quarantine，不自动销毁）。

## 5. 第三方同步工具评估（Syncthing 等，2026-12-06 修订）

以下初版评估结论（「仅限 workspace/库、排除 work/」「非必须」）**已废弃**，实际落地以 3.1 节矩阵与脚本为准。

| 问题 | 当前回答（2026-12-06） |
| --- | --- |
| 为什么需要 | 双端独立引擎架构要求两端各自持有完整文本副本并独立建库，Syncthing 承担底层无感同步。 |
| 覆盖范围 | 库/知识库、work/写作（双向对等）；work/工作记录、work/任务（Mac 单向权威）。不再排除 work/。 |
| 单写者约束 | 通过 Syncthing 模式（Send Only / Receive Only）在目录级强制执行，取代初版「全部经 API 写」的方案。 |
| 与 API 写路径的关系 | Mac 端 web_gateway 写层继续生效；work 目录的写权限收敛到 Mac 单端后，API 双写冲突风险随之消除。 |
| 额外维护成本 | 常驻进程 + 双端配置；.stignore 护城河保证数据库/环境依赖不入同步通道，维护面收敛为纯文本。 |
| 必要性 | 必须。这是「消除 Mac 断网断电单点故障」目标的直接实现路径。 |

## 6. 明确禁止同步的数据

- ~/OmniDesk/runtime/dsh-home/（DSH 内部格式 + projcache）
- ~/OmniDesk/app/engine-state/（中央 Engine 台账）
- work/events.jsonl 作为文件对象（只能经 API 按 seq 读）
- 凭证、ui-state、logs
- 全部数据库、索引与缓存文件（*.db、*.sqlite*、chroma/、vector_store/、embeddings/、.bge-m3-cache/、node_modules/、.next/、dist/、.env*、.obsidian/workspace.json、.vscode/、.stfolder/、*.sync-conflict-*），由 templates/syncthing/.stignore.template 强制屏蔽（2026-12-06 新增）。

## 7. 结论

现有原子写 + 哈希校验 + 追加式事件表提供存储层基础；2026-12-06 起架构升级为双端独立引擎 + Syncthing 底层同步：四个数据域按 3.1 节矩阵挂载，双端各自建库检索，.stignore 护城河隔离全部数据库与环境依赖，彻底消除 Mac 断网或断电时的单点故障。存储层不需要 CRDT、不需要 Operational Transformation；冲突依赖极低概率 + 冲突文件人工裁决兜底（见 sync-conflict-playbook.md）。
