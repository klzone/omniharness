# 同步边界检查与配置说明（Step 12 交付）

日期：2026-12-05。实现：scripts/sync_boundary.py（标准库，无依赖）；测试：tests/verification/test_sync_boundary.py（8 项全过）。

## 1. 同步白名单（SYNC_ALLOWED_PREFIXES）

仅以下数据根相对前缀允许进入 Syncthing 同步：

- work/写作、work/工作记录、work/素材篮（Markdown + 附件）
- 库/知识库（Markdown + YAML frontmatter + 附件）

## 2. 永不同步清单（SYNC_FORBIDDEN_FRAGMENTS）

SQLite 数据库（.sqlite/.db）、DSH 会话（dsh-home）、Agent 运行时（agents-home）、Engine 台账（engine-state/owner.json/events.jsonl）、凭据（credentials/.credentials）、模型缓存（model-cache）、runtime、Gateway 配置（config/gateway）。嵌套命中同样拒绝（测试固化）。

## 3. .stignore 必备模式（REQUIRED_IGNORES）

*.sqlite、*.db、.credentials*、owner.json。缺失任一即校验失败（防数据库/凭据漏配）。

## 4. 使用方式

```bash
# 从 Syncthing REST 读取当前配置校验：
curl -s -H 'X-API-Key: <key>' http://127.0.0.1:8384/rest/config > /tmp/sync-cfg.json
python3 -c "import json,sys; sys.path.insert(0,'scripts'); from sync_boundary import check_sync_config; r=check_sync_config(json.load(open('/tmp/sync-cfg.json'))); print(json.dumps(r, ensure_ascii=False, indent=2))"
```

violations 非空即越界，必须先修正 Syncthing 配置再继续同步。

## 5. 校验结果与红线对照

| 红线 | 落实 |
|---|---|
| 5. SQLite 仅中央 Engine 读写；多端禁直接访问 | .sqlite/.db 在 FORBIDDEN + REQUIRED_IGNORES |
| 6. Syncthing 只同步白名单 Markdown 和附件 | ALLOWED_PREFIXES 白名单机制 |
| 7. 禁止同步 SQLite、会话运行状态、凭据、模型缓存、运行时 | FORBIDDEN_FRAGMENTS 嵌套检查 |

## 6. 部署状态

Syncthing 2.1.7 在 Mac mini 与 Windows 11 已按 Phase 1 PoC 部署（docs/architecture/remote-work/）；本轮交付的边界检查脚本可在每次配置变更后执行，作为静态校验门。真实 Syncthing 实例的当前配置核对需 REST API key（属运行态，属用户明天人工验证项）。
