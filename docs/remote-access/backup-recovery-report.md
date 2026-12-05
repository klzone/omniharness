# 备份与恢复验证报告

日期：2026-12-05。范围：任务书 Step 15（隔离测试环境，零正式数据触碰）。

## 1. 验证方法

1. 构造隔离测试数据（tmp 目录）：engine-state 台账 JSON 1 条 + 工作记录 Markdown 1 条（真实 frontmatter 形状）+ 知识库笔记 1 条（YAML frontmatter）。
2. 备份：tar.gz 镜像 + SHA-256 逐文件清单（备份前）。
3. 恢复：tar 解压到新目录 + SHA-256 逐文件清单（恢复后）。
4. 清单对比 + 字段级校验：恢复后数据经 gateway_worklog/gateway_kb 真实解析器读取，关键字段断言（标题/tags/状态）。

## 2. 验证结果

| 检查 | 结果 |
|---|---|
| SHA-256 清单一致性 | ✅ 3/3 文件逐字节一致 |
| 工作记录恢复后解析（标题/正文） | ✅ |
| 知识笔记恢复后解析（tags/正文） | ✅ |
| 台账 JSON 恢复后字段（omni_task_id/state） | ✅ |
| 测试环境清理 | ✅ 临时目录已删 |

## 3. 正式数据备份方案（不执行，仅说明）

scripts/backup-workspace.sh（全量镜像 ~/OmniDesk + ~/.dsh）与 scripts/backup-sessions.sh（DSH 会话增量）为既有方案。**今晚不执行正式备份**（涉及正式数据根的写操作按任务书 §六「不覆盖用户现有数据」边界，列为明天人工事项：建议用户在确认后手动执行一次 backup-workspace.sh 并核对备份目录）。

## 4. 恢复流程（记录用）

```bash
# 从备份恢复：
mkdir -p ~/OmniDesk-restored && tar xzf <backup.tar.gz> -C ~/OmniDesk-restored
# 校验：
cd ~/OmniDesk-restored && find . -type f -exec shasum -a 256 {} + | sort > /tmp/after.sha
# 与备份时清单 diff，零差异即恢复完整。
```
