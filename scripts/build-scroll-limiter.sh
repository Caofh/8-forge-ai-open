#!/usr/bin/env bash
# 编译滚动限速器（native/scroll-limiter.c → native/scene-bin/scroll-limiter）。
#
# 产物会被 electron-builder 的 extraResources 拷进 app 的 Resources 目录，
# 运行时由 electron/screenshot/native/limiter.ts 找出来拉起。
#
# 为什么要在打包前编好，而不是运行时现编：
#   运行时现编需要用户机器上装了 Xcode Command Line Tools。开发者机器一般都有，
#   普通用户很可能没有 —— 那就等于「限速静默失效」，手动快滚时又会丢内容。
#   所以打包时必须把二进制带上；运行时现编只是开发/未重新打包时的兜底。
#
# 只编译本机架构：这个二进制只在 macOS 上用到，而构建产物本身就分 arch 打包。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/electron/screenshot/native/scroll-limiter.c"
OUT_DIR="$ROOT/electron/screenshot/native/scene-bin"
OUT="$OUT_DIR/scroll-limiter"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[scroll-limiter] 跳过：只在 macOS 上构建（当前 $(uname -s)）"
  exit 0
fi

if [[ ! -f "$SRC" ]]; then
  echo "[scroll-limiter] 源码不存在：$SRC" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

# -O2：限速器的回调跑在每一次滚轮事件上，必须足够快（它只做几个整数运算）。
# ApplicationServices：CGEventTap / CGEventPost 所在框架。
# CoreFoundation：CFRunLoop / CFMachPort 所在框架。
cc -O2 -o "$OUT" "$SRC" \
  -framework ApplicationServices \
  -framework CoreFoundation

chmod +x "$OUT"
echo "[scroll-limiter] 已构建：$OUT"
file "$OUT" | sed 's/^/[scroll-limiter] /'
