# 远程访问最终架构决策记录

日期：2026-12-05。输入来源：docs/remote-access/audit-current-state.md（Step 1）、docs/plans/omni-central/09-final-architecture-baseline.md（已批准基线）、appendix L/K、Phase 1–3 验收结论（18 号报告）。本文档将既有决策固化为本轮实施的权威依据，不引入新架构。

## 1. 唯一业务入口与唯一数据权威

- **OmniDesk 是唯一业务入口、唯一业务 UI、唯一数据权威**（红线）。OmniDesk Web Gateway（engine/omnidesk_engine/web_gateway.py）是长期统一业务入口，直接对接中央 Engine。
- Mac mini 是中央 Agent 与中央数据节点；Windows 11、HarmonyOS 平板、手机浏览器为远程终端。
- **AA 仅承担远程接入基础设施**：AA Server（:8441）+ Connector + dsh-bridge-next 承载远程 Agent 会话链路；web-next 永不发展为 OmniDesk 业务入口（09 号基线红线）。AA PostgreSQL 是会话投影（可重建）；DSH 是原始会话唯一权威。
- 不存在 AA 与 OmniDesk 双业务入口冲突：两套入口各自独立认证（Gateway 只认自己的 Token，AA 只认 AA JWT，appendix L §5 红线），数据归属见 §3。

## 2. 远程访问链路

```
浏览器（tailnet 内）
  │ HTTPS（tailscale serve 反代，仅 tailnet 可达）
  ▼
OmniDesk Web Gateway（127.0.0.1:8787，loopback 绑定）
  │ 同进程直调 EngineService.handle()（serve.py 零修改）
  ▼
EngineService → WebApiAdapter/AcpEngineAdapter → DSH
```

- Tailscale 仅承担连通层与传输加密；认证由 Gateway 自行完成（Token→会话 Cookie）。
- 永不绑定 0.0.0.0/公网；不部署 Cloudflare Tunnel，不配置公网端口映射（任务书红线 9）。
- DSH 由 OmniDesk Engine 统一管理（Gateway 与桌面 UI 经 process_owner.py owner.json 台账实现单实例互斥，双向实测）；任何终端不得独立启动 Agent。

## 3. 数据归属与同步边界

| 数据 | 权威节点 | 同步策略 |
|---|---|---|
| 会话/任务台账（JSON/JSONL） | 中央 Engine | 不同步；远程经 API 访问 |
| DSH 原始会话 | 中央 DSH | 不同步 |
| SQLite（AA 投影/业务库） | 中央 Engine 唯一写者 | 多端禁止直接访问数据库文件（红线 5） |
| 知识库/草稿/附件（Markdown+YAML） | 中央 | Syncthing 白名单双向同步（含 trashcan）；Step 12 固化边界检查 |
| 凭据/模型缓存/运行状态 | 中央 | 永不同步（红线 7） |
| 工作记录 | 中央 | 经统一入口 API 读写；写入统一经过中央 Engine |

## 4. 身份认证责任

| 面 | 认证方式 | 责任边界 |
|---|---|---|
| OmniDesk Web Gateway | 配置文件 Token（0600）→ HttpOnly+Secure+SameSite=Strict 会话 Cookie；CSRF 头；Origin 白名单 | Gateway 自治，与 AA 无关 |
| AA Server / web-next | AA JWT（签名/iss/aud/exp/nbf/JWKS 轮换） | AA 自治；同一浏览器可同时持有两种凭据但作用域隔离 |
| 禁止 | 客户端自行传入的身份标识一律不信任；服务端身份只来自已验证凭据 | 两套入口同标准 |

## 5. 同步链路（Step 12 依据）

Syncthing 2.1.7 只同步明确白名单内的 Markdown 与附件（docs/architecture/remote-work/sync-protocol-design.md 方案已定）。SQLite、会话运行状态、凭据、模型缓存、runtime 文件一律不进同步范围。同步是文件层冗余，不是业务数据通道；业务数据一律经 Gateway API。

## 6. 与既有能力的复用关系（不重复开发）

| 已有能力 | 复用方式 |
|---|---|
| AA v2.2.0 + Connector + dsh-bridge-next | 远程 Agent 基础设施原样使用 |
| EngineService（serve.py） | Gateway 同进程直调，零修改 |
| gateway_path_policy.py | 路径白名单唯一实现，新模块复用不重写 |
| tests/gateway/ 58 项 | 今晚新改动必须保持全过，新增面补新增测试 |
| Syncthing 2.1.7 PoC | 白名单配置直接落地（Step 12） |

## 7. 今晚实施的边界约束（固化）

1. 桌面 Tauri 本机功能保持可用（红线 12）；Gateway 与桌面 UI 的单实例互斥是设计行为，不是缺陷。
2. 工作记录/知识库/任务管理远程化优先只读接入 + 经中央 Engine 的写路径；不做第二套业务会话。
3. 禁止公网暴露、正式 launchd 变更、正式库迁移、真实银行资料接入（任务书 §六）。
4. 全部改动在 feature/remote-workspace 分支完成，main 不动。
