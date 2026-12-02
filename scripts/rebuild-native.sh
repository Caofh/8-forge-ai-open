#!/usr/bin/env bash
set -euo pipefail

ARCH="${1:-}"
if [ -z "$ARCH" ]; then
  echo "用法: bash scripts/rebuild-native.sh <arm64|x64>" >&2
  exit 1
fi

case "$ARCH" in
  arm64)
    VERIFY_ARCH="arm64"
    ;;
  x64)
    VERIFY_ARCH="x86_64"
    ;;
  *)
    echo "不支持的架构: $ARCH，仅支持 arm64 或 x64" >&2
    exit 1
    ;;
esac

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

ELECTRON_VERSION="$(node -p "require('./node_modules/electron/package.json').version")"
ELECTRON_MIRROR_URL="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
ELECTRON_HEADERS_URL="${npm_config_disturl:-https://npmmirror.com/mirrors/electron/}"
HEADERS_CACHE_DIR="${HOME}/.electron-gyp-cache"
HEADERS_TARBALL="${HEADERS_CACHE_DIR}/node-v${ELECTRON_VERSION}-headers.tar.gz"
HEADERS_URL="${ELECTRON_HEADERS_URL%/}/v${ELECTRON_VERSION}/node-v${ELECTRON_VERSION}-headers.tar.gz"

echo "[rebuild-native] arch=${ARCH}, verify=${VERIFY_ARCH}, electron=${ELECTRON_VERSION}"
echo "[rebuild-native] ELECTRON_MIRROR=${ELECTRON_MIRROR_URL}"
echo "[rebuild-native] npm_config_disturl=${ELECTRON_HEADERS_URL}"
echo "[rebuild-native] headers=${HEADERS_URL}"

if command -v curl >/dev/null 2>&1; then
  mkdir -p "${HEADERS_CACHE_DIR}"
  if [ ! -s "${HEADERS_TARBALL}" ]; then
    echo "[rebuild-native] 下载 Electron headers 到本地缓存..."
    if ! curl -L --connect-timeout 8 --max-time 120 -o "${HEADERS_TARBALL}.tmp" "${HEADERS_URL}"; then
      rm -f "${HEADERS_TARBALL}.tmp"
      echo "[rebuild-native] 无法下载 Electron headers：${HEADERS_URL}" >&2
      echo "[rebuild-native] 请检查网络/代理，或临时指定可访问镜像，例如：" >&2
      echo "  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm_config_disturl=https://npmmirror.com/mirrors/electron/ pnpm rebuild-native-${ARCH}" >&2
      exit 1
    fi
    mv "${HEADERS_TARBALL}.tmp" "${HEADERS_TARBALL}"
  fi
fi

rm -rf node_modules/node-pty/build

# electron-rebuild/node-gyp 会读取这些环境变量。这里集中设置，避免 x64 打包时仍然访问 electronjs.org 导致 ETIMEDOUT。
export ELECTRON_MIRROR="${ELECTRON_MIRROR_URL}"
export npm_config_disturl="${ELECTRON_HEADERS_URL}"
export npm_config_runtime="electron"
export npm_config_target="${ELECTRON_VERSION}"
export npm_config_arch="${ARCH}"
# 使用本地 tarball 可以绕过部分镜像 SHASUMS256.txt 缺少 headers 条目的问题。
export npm_config_tarball="${HEADERS_TARBALL}"

./node_modules/.bin/electron-rebuild \
  -f \
  --only node-pty \
  --arch="${ARCH}" \
  --dist-url="${ELECTRON_HEADERS_URL}"
node scripts/verify-pty-arch.js "${VERIFY_ARCH}"
