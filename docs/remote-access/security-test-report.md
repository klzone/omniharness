# 远程访问专项安全测试报告

日期：2026-12-05。测试对象：feature/remote-workspace 分支全部安全面（Gateway + 新增只读层）。

## 1. 测试层次

| 层次 | 数量 | 结果 |
|---|---|---|
| 自动化测试（pytest） | 77 项 Gateway + 8 项同步边界 = 85 | 全过（4.09s/3.72s 实测） |
| 真实进程安全复测（生产实例 127.0.0.1:8787，重启加载新代码后） | 10 项 | 全过（脚本输出留档） |
| Phase 3 既有安全实测（17 号记录） | 12 项 | 全过（路径穿越/认证/CSRF/限流/单实例） |

## 2. 真实进程复测明细（2026-12-05，pid 27592）

| 用例 | 期望 | 实测 | 结果 |
|---|---|---|---|
| Host 注入（evil.example） | 403 INVALID_HOST | 403 | ✅ |
| Host 正常 loopback | 401（未认证） | 401 | ✅ |
| 无 Cookie 访问 /api/sessions | 401 | 401 | ✅ |
| 错 Token 登录 | 401 | 401 | ✅ |
| 无 Cookie 访问工作记录 | 401 | 401 | ✅ |
| 无 Cookie 访问知识库 | 401 | 401 | ✅ |
| 无 Cookie 访问任务管理 | 401 | 401 | ✅ |
| 工作记录双编码穿越 | 404（路由不匹配） | 404 | ✅ |
| SSE 未认证 | 401 | 401 | ✅ |
| 敏感日志扫描 | 无 token/cookie 泄露 | 日志仅请求行与状态码（/Users/yvan/OmniDesk/app/logs/web-gateway.log 核查） | ✅ |

## 3. 验收标准对照（任务书 Step 13）

| 要求 | 覆盖 |
|---|---|
| 认证绕过 | 无 Cookie/错 Token/伪造 Cookie 全 401（自动化 12 项 + 真实 4 项） |
| 越权访问 | 新增只读层（工作记录/知识库/任务管理）未认证全 401；路径白名单/id 形状校验/resolved 前缀三重防线 |
| Host 注入 | _check_host：白名单外 Host 403（本轮新增 + 真实进程验证） |
| CSRF | 非 GET 无 X-Omni-CSRF 403（既有 12 项） |
| 请求限流 | 每 IP 每方法滑动窗口；XFF 不信任（R2 闭合）；SSE 豁免 |
| 敏感日志 | 日志仅请求行与状态码；token/cookie 不落日志 |
| 文件路径越权 | gateway_path_policy（realpath+symlink）+ gateway_worklog/kb/tasks（id 形状+resolved 前缀+双编码拒绝） |
| 会话撤销 | POST /api/auth/logout（本轮新增）+ expire_all + 滑动续期不复活过期会话 |
| 多端并发 | 中央单写者；SSE 只读；多终端共享同一 Engine（单实例台账） |

## 4. P0/P1 问题清单

**P0/P1：0 项。** 本轮发现并闭合的问题：

| 级别 | 问题 | 状态 |
|---|---|---|
| P2（审计发现→闭合） | Host 头未校验（DNS 重绑定风险） | ✅ _check_host 已实现 + 3 项测试 |
| P2 | 会话无退出/撤销端点 | ✅ logout 已实现 + 测试 |
| P2 | 会话固定时效无续期 | ✅ 滑动续期已实现 + 测试 |
| P3 | 双重编码穿越（%252e%252e）在知识库路径路由的形态差异 | ✅ 已实测拦截（字面目录不存在 404）+ 测试固化 |

## 5. JWT 偏差重申

任务书 Step 5 要求 JWT 验证（签名/iss/aud/exp/nbf/JWKS）。按架构决策 §4，JWT 验证由 AA Server 承载（AA 红线），OmniDesk Gateway 不实现（避免第二套认证体系）。该偏差记录于 audit-current-state.md §8，属有意设计边界，不是遗漏。
