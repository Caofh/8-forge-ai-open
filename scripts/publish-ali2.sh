#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

usage() {
  echo "用法:"
  echo "  pnpm publishAli2 -- \"本次更新描述\""
  echo "  pnpm publishAli2 -- 1.11.3 \"本次更新描述\""
  echo ""
  echo "说明:"
  echo "  - 传入版本号时使用指定版本并写入 package.json"
  echo "  - 未传版本号时比较 package.json 与线上版本：本地版本小于等于线上版本时，以线上版本为基准 patch +1；否则直接使用本地版本"
  exit 1
}

if [ $# -eq 0 ]; then
  usage
fi

VERSION_ARG=""
if [[ "${1:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  VERSION_ARG="$1"
  shift
fi

DESCRIPTION="${*:-}"
if [ -z "$DESCRIPTION" ]; then
  usage
fi

if [ -n "$VERSION_ARG" ]; then
  VERSION="$(node --input-type=module -e "
	import fs from 'node:fs';
	import semver from 'semver';
	const pkgPath = './package.json';
	const next = process.argv[1];
if (!semver.valid(next)) {
  console.error('版本号格式错误: ' + next);
  process.exit(1);
}
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.version = next;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
console.log(next);
" "$VERSION_ARG")"
  VERSION_LABEL="指定版本"
else
  VERSION="$(node --input-type=module -e "
	import fs from 'node:fs';
	import semver from 'semver';
	const pkgPath = './package.json';
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const localVersion = pkg.version;
const onlineVersionUrl = process.env.FORGE_UPDATE_INFO_URL || 'https://your-domain.example.com/resource/updates/update-info-latest.json';
if (!semver.valid(localVersion)) {
  console.error('package.json 版本号格式错误: ' + localVersion);
  process.exit(1);
}

const response = await fetch(onlineVersionUrl);
if (!response.ok) {
  console.error('读取线上版本失败: HTTP ' + response.status);
  process.exit(1);
}
const onlineInfo = await response.json();
const onlineVersion = onlineInfo?.version;
if (!semver.valid(onlineVersion)) {
  console.error('线上版本号格式错误: ' + onlineVersion);
  process.exit(1);
}

const next = semver.lte(localVersion, onlineVersion)
  ? semver.inc(onlineVersion, 'patch')
  : localVersion;
if (!next) {
  console.error('无法确定发布版本号，本地版本: ' + localVersion + '，线上版本: ' + onlineVersion);
  process.exit(1);
}
pkg.version = next;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
console.log(next);
")"
  VERSION_LABEL="已按线上版本比较"
fi

echo "=========================================="
echo "Electron 发布流程"
echo "版本号: ${VERSION} (${VERSION_LABEL})"
echo "更新描述: ${DESCRIPTION}"
echo "=========================================="
echo ""

echo "[1/6] 清理 build 目录..."
npm run rm-build

echo "[2/6] 构建 Apple Silicon 包..."
npm run build-unsigned

echo "[3/6] 构建 Intel 包..."
npm run build-x64-unsigned

echo "[4/6] 生成自动更新包..."
node scripts/build-update.js "${VERSION}" "${DESCRIPTION}"

echo "[5/6] 上传更新文件到服务器..."
npm run build-update-upload-qiniu
npm run build-update-upload

echo "[6/6] 上传更新文件到 Web 服务器..."
npm run build-update-upload-web

echo ""
echo "✅ Electron 发布完成: v${VERSION} — ${DESCRIPTION}"
