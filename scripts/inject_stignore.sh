#!/usr/bin/env bash
# .stignore 注入脚本（OmniDesk 双端高可用架构 Task 2）。
#
# 用途：把 templates/syncthing/.stignore.template 里的规则合并进各同步目录的 .stignore。
# 合并策略：目录里已有 .stignore 时只追加模板中缺失的条目，不覆盖已有自定义行；
#           目录里没有 .stignore 时整份写入模板内容。重复执行无副作用。
#
# 用法：
#   scripts/inject_stignore.sh            # 默认扫描 ~/OmniDesk 下「库」「work」两个一级子目录
#   scripts/inject_stignore.sh DIR...    # 显式传入一个或多个同步目录

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$SCRIPT_DIR/../templates/syncthing/.stignore.template"

if [ ! -f "$TEMPLATE" ]; then
  echo "错误：找不到模板文件 $TEMPLATE" >&2
  exit 1
fi

# 模板条目集合（去注释、去空行）。
mapfile -t TEMPLATE_LINES < <(grep -v '^[[:space:]]*#' "$TEMPLATE" | grep -v '^[[:space:]]*$' | sed 's/[[:space:]]*$//')

collect_targets() {
  if [ "$#" -gt 0 ]; then
    printf '%s\n' "$@"
    return
  fi
  local root="${HOME}/OmniDesk"
  if [ ! -d "$root" ]; then
    echo "错误：默认数据根 $root 不存在，请显式传入目录参数" >&2
    exit 1
  fi
  # 库/ 与 work/ 的一级子目录分别作为独立同步目录。
  for d in "$root/库"/*/ "$root/work"/*/; do
    [ -d "$d" ] && printf '%s\n' "${d%/}"
  done
}

process_dir() {
  local dir="$1"
  local target="$dir/.stignore"

  if [ ! -d "$dir" ]; then
    echo "跳过（不存在）：$dir"
    return
  fi

  if [ ! -f "$target" ]; then
    # 统一 LF，避免 Windows 侧 CRLF 混入。
    tr -d '\r' < "$TEMPLATE" > "$target"
    echo "已新建：$target"
    return
  fi

  # 合并去重：先读现有文件（strip CR），找出模板里缺失的行，追加到末尾。
  local existing added=0 line
  existing=$(tr -d '\r' < "$target")
  local tmp
  tmp=$(mktemp)
  printf '%s\n' "$existing" > "$tmp"
  for line in "${TEMPLATE_LINES[@]}"; do
    if ! grep -Fxq -- "$line" "$tmp"; then
      printf '%s\n' "$line" >> "$tmp"
      added=$((added + 1))
    fi
  done
  if [ "$added" -gt 0 ]; then
    mv "$tmp" "$target"
    echo "已合并（追加 $added 条）：$target"
  else
    rm -f "$tmp"
    echo "无变化：$target"
  fi
}

mapfile -t TARGETS < <(collect_targets "$@")
if [ "${#TARGETS[@]}" -eq 0 ]; then
  echo "错误：未找到任何可注入的同步目录" >&2
  exit 1
fi

for dir in "${TARGETS[@]}"; do
  process_dir "$dir"
done
