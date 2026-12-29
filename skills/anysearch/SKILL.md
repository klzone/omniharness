---
name: anysearch
description: OmniDesk 的联网检索薄包装。转发到本机已安装的 AnySearch CLI，用于规范、公开资料与新闻查询；不读取或打印密钥。
user-invocable: true
---

# 联网检索

## 一、用途

只在需要当前信息或公开来源时使用：查规范、政策原文、公开报道、产品文档、事实核对。纯凭已有材料能回答的问题不要检索。

## 二、触发与排除

- 触发：需要 2025 年之后的新信息；核对公开链接是否仍可访问；查规范与公开报道的原文。
- 排除：材料里已有答案；内部记录、私人材料；案件、线索、人物画像、未公开审查调查信息。

## 三、调用

本 Skill 是薄包装，实体由设置 → 技能与插件里的「一键安装 AnySearch Skill」装到本机技能目录。默认位置：

```
~/.codex/skills/anysearch
```

安装器会生成 `runtime.conf`，里面给出当前平台可直接执行的 `Command`（指向本机 Node.js 与已安装的 CLI）。先读这个文件（也可用 `ANYSEARCH_SKILL_DIR` 指向的目录），把 `Command:` 那一行当作命令头，再追加子命令和参数：

```bash
# runtime.conf 示例（macOS/Linux）
Command: "/opt/homebrew/bin/node" "/Users/you/.codex/skills/anysearch/scripts/anysearch_cli.js"
# 使用时：在命令头后追加参数
... search "查询词" --max_results 5
... extract "https://example.com/page"
```

Windows 对话里用 PowerShell 执行同一条 `Command`（以 `& "...node.exe" "...anysearch_cli.js"` 开头），再追加相同参数。

没有 `runtime.conf` 时，按平台回退：Windows 用 `node "%USERPROFILE%\.codex\skills\anysearch\scripts\anysearch_cli.js"`；macOS/Linux 用 `python3 "$HOME/.codex/skills/anysearch/scripts/anysearch_cli.py"` 或 `node "$HOME/.codex/skills/anysearch/scripts/anysearch_cli.js"`。

参数以 CLI 实际返回为准；不要编造 `--format` 之类不存在的参数。参数报错时先跑该子命令的 `--help`。

## 四、结果与边界

1. 先给结论，再列实际使用的来源链接与日期。
2. 区分「检索结果原文」「自己的归纳」与「未核实」；没有检索到就直说，不用模型记忆补齐。
3. 同一问题检索一次即可，不重复刷同一查询；需要多个独立事实时用 `batch_search` 一次并行。
4. CLI 自行加载 `.env`。不要读取、打印、复制 `.env`，不要把密钥写进查询、仓库、日志或成果文件。
5. 查询词与 URL 会发给外部服务。案件、线索、人物画像、未公开调查信息、身份证号、手机号一律不检索；确需检索时先去掉可识别信息。

## 五、垂直域

金融、学术、医疗、法律、代码、安全、专利、能源、环境、农业、社交平台等主题，先 `get_sub_domains --domain <域>`，再按返回的 `sub_domain` 与必填参数调用；不确定是否属于垂直域时，用一条通用查询加一条垂直查询并行。

## 六、不可用时

OmniDesk 引擎环境可能尚未安装本机 AnySearch Skill——找不到 `scripts/anysearch_cli.js` / `anysearch_cli.py` 时，不要反复重试，也不要搜索安装路径或自行下载安装；直接改用可用的联网手段（web_fetch 直连权威来源等），在结果里如实标注实际使用的渠道与来源限制，并提示用户到 设置 → 技能与插件 点击「一键安装 AnySearch Skill」。

目录或 CLI 不存在时，明确回报「AnySearch 未安装或路径不可用」，不尝试安装、下载或改写上游技能包，也不凭空返回检索结果。

## 七、依赖

Node.js CLI 零外部依赖；Python CLI 需要 `requests`（证书链由 `certifi` 提供）。发布包已在 `runtime/python-vendor` 内置，宿主会把该目录加入 `PYTHONPATH`，无需用户 pip；只有开发态缺内置目录时才在引擎所用 Python 中安装。
