# Cloudflare Tunnel + Access 部署运维指南

> 本文档全部使用虚构占位符（desk.example.com / user@example.com / example.cloudflareaccess.com）。部署前把占位符替换为用户自己的真实值；**真实域名/邮箱/AUD/Team 名一律不得写入本仓库**。

## 1. cloudflared 最小安全配置

`~/.cloudflared/config.yml`（权限 0600）：

```yaml
tunnel: <TUNNEL-UUID>
credentials-file: /Users/<you>/.cloudflared/<TUNNEL-UUID>.json

ingress:
  # 唯一业务入口：只转发 Gateway
  - hostname: desk.example.com
    service: http://127.0.0.1:8787
    httpHostHeader: desk.example.com
  # 兜底：其余全部 404
  - service: http_status:404
```

**红线**：严禁开启 WARP routing / 私有网段路由（`warp-routing: enabled: true` 绝不出现）；ingress 只有这一条业务转发 + 404 兜底。

## 2. Cloudflare 后台必配三项

1. **Access Self-hosted 应用**：域名填 desk.example.com，策略 Allow，Include Emails = user@example.com（单邮箱 Allow；不要用 Everyone）。
2. **Cache Rule**：`/api/*` 必须 Bypass Cache（防 SSE 被边缘缓冲）。
3. **子域层级**：只用根域或**一级子域**（desk.example.com）。免费 Universal SSL 证书只覆盖一层通配，多级子域（a.b.example.com）会证书不匹配。

## 3. Mac mini 本机代理分流（科学上网场景必配）

本机若运行 TUN 模式代理（Clash/ClashX 等），必须给 cloudflared 流量加直连规则，防止隧道流量被本机 TUN 劫持形成套娃断流：

```yaml
rules:
  - PROCESS-NAME,cloudflared,DIRECT
  - DOMAIN-SUFFIX,argotunnel.com,DIRECT
```

Cloudflare Tunnel 的边缘协议流量走 argotunnel.com 域名族；进程级 + 域名级双规则都加上最稳。

## 4. 联调通过后的 launchd 模板（本轮不自动安装）

`~/Library/LaunchAgents/com.omnidesk.cloudflare.tunnel.plist`（联调手动验证通过后再装）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.omnidesk.cloudflare.tunnel</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/cloudflared</string>
    <string>tunnel</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>/Users/<you>/OmniDesk/app/logs/cloudflared.log</string>
  <key>StandardErrorPath</key><string>/Users/<you>/OmniDesk/app/logs/cloudflared.log</string>
</dict>
</plist>
```

防休眠检查（Mac mini 需要持续可达）：

```bash
pmset -g | grep -E 'sleep|displaysleep'   # sleep 应为 0（永不睡眠）
sudo pmset -a sleep 0                      # 如需设置
```

## 5. Gateway 配置启用（用户拿到真实值后）

`gateway-config.json` 中追加（保持 0600）：

```json
"cf_access": {
  "enabled": true,
  "hostname": "desk.example.com",
  "team_domain": "example.cloudflareaccess.com",
  "aud": "<从 Access 应用页 Copied AUD>",
  "allowed_emails": ["user@example.com"]
}
```

启用后自动生效：公网通道（Host=desk.example.com）凭 CF JWT 无感换发本地会话；本地/Tailscale 通道保持静态 Token 登录不变。

## 6. 验证清单（联调时逐项勾选）

- [ ] 公网浏览器打开 desk.example.com → Access 登录页 → 邮箱验证码 → 直达工作台（无需输 Token）
- [ ] Mac mini 本机 127.0.0.1:8787 → 静态 Token 登录正常（备用通道独立可用）
- [ ] Tailscale 域名 → 静态 Token 登录正常
- [ ] 手机锁屏 10 分钟后唤醒 → 页面恢复显示最新状态，SSE 自动重连
- [ ] Access 会话过期 → 页面提示刷新，点按钮重新过 Access
- [ ] SSE 流式输出在公网通道正常（Bypass Cache 生效）
