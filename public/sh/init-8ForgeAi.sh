#!/usr/bin/env bash
set -euo pipefail

UPDATE_INFO_URL="${FORGE_UPDATE_INFO_URL:-https://your-domain.example.com/resource/updates/update-info-latest.json}"
APP_NAME="8-forge-ai.app"
APP_PROCESS_NAME="8-forge-ai"
TARGET="/Applications/${APP_NAME}"
TARGET_DIR="/Applications"
WORKDIR="${TMPDIR:-/tmp}/8-forge-ai-software-install"
MOUNT_POINT=""
AUTO_OVERWRITE=false

for arg in "$@"; do
  case "$arg" in
    -y|--yes|--force|--overwrite|--non-interactive)
      AUTO_OVERWRITE=true
    ;;
    *)
      # Ignore unknown arguments for backward compatibility.
    ;;
  esac
done

detect_language() {
  local lang=""
  if command -v defaults >/dev/null 2>&1; then
    lang="$(defaults read -g AppleLanguages 2>/dev/null | awk -F'\"' '/\"/ { print $2; exit }' || true)"
    if [[ -z "$lang" ]]; then
      lang="$(defaults read -g AppleLocale 2>/dev/null || true)"
    fi
  fi
  lang="${lang:-${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}}"
  case "$lang" in
    zh*|ZH*) echo "zh" ;;
    *) echo "en" ;;
  esac
}

SCRIPT_LANG="$(detect_language)"

msg() {
  local key="$1"
  if [[ "$SCRIPT_LANG" == "zh" ]]; then
    case "$key" in
      overwrite_prompt) echo "软件已存在，是否覆盖安装？请输入 是/否 [是/否]: " ;;
      overwrite_auto) echo "检测到自动覆盖安装参数，将直接覆盖当前软件。" ;;
      overwrite_yes) echo "将覆盖安装当前软件。" ;;
      install_cancelled) echo "已取消安装。" ;;
      invalid_yes_no) echo "请输入 是 或 否。" ;;
      no_tty) echo "当前环境无法读取交互输入，已取消安装。" ;;
      app_running) echo "检测到 8-forge-ai 正在运行，正在关闭应用 ..." ;;
      app_closed) echo "8-forge-ai 已关闭。" ;;
      app_force_closing) echo "应用未能自动退出，正在强制结束进程 ..." ;;
      app_force_closed) echo "8-forge-ai 已强制关闭。" ;;
      app_close_failed) echo "无法关闭正在运行的 8-forge-ai，请手动退出后重试。" ;;
      unsupported_arch) echo "不支持的 CPU 架构: %s" ;;
      apple_chip) echo "Apple 芯片" ;;
      intel_chip) echo "Intel 芯片" ;;
      fetching_update) echo "检测到 %s，正在获取 8-forge-ai 更新信息 ..." ;;
      parse_failed) echo "解析更新信息失败" ;;
      latest_version) echo "最新版本: %s" ;;
      download_url) echo "下载地址: %s" ;;
      downloading) echo "正在下载 %s ..." ;;
      download_failed) echo "下载失败，请检查网络或更新地址是否有效" ;;
      mounting) echo "正在挂载镜像 ..." ;;
      mount_failed) echo "挂载 dmg 失败: 无法解析挂载点" ;;
      app_not_found) echo "未在 dmg 中找到 .app 应用包" ;;
      installing_to) echo "正在安装到 %s ..." ;;
      removing_quarantine) echo "正在移除隔离属性 ..." ;;
      quarantine_removed) echo "隔离属性已移除。" ;;
      quarantine_missing) echo "未发现隔离属性，跳过。" ;;
      install_done) echo "8-forge-ai %s 安装完成: %s" ;;
    esac
  else
    case "$key" in
      overwrite_prompt) echo "8-forge-ai is already installed. Overwrite it? Please enter yes/no [yes/no]: " ;;
      overwrite_auto) echo "Auto-overwrite flag detected. The current app will be overwritten." ;;
      overwrite_yes) echo "The current app will be overwritten." ;;
      install_cancelled) echo "Installation cancelled." ;;
      invalid_yes_no) echo "Please enter yes or no." ;;
      no_tty) echo "Unable to read interactive input in this environment. Installation cancelled." ;;
      app_running) echo "8-forge-ai is running. Closing the app ..." ;;
      app_closed) echo "8-forge-ai has been closed." ;;
      app_force_closing) echo "The app did not quit automatically. Force closing the process ..." ;;
      app_force_closed) echo "8-forge-ai has been force closed." ;;
      app_close_failed) echo "Unable to close the running 8-forge-ai app. Please quit it manually and try again." ;;
      unsupported_arch) echo "Unsupported CPU architecture: %s" ;;
      apple_chip) echo "Apple silicon" ;;
      intel_chip) echo "Intel chip" ;;
      fetching_update) echo "Detected %s. Fetching 8-forge-ai update information ..." ;;
      parse_failed) echo "Failed to parse update information" ;;
      latest_version) echo "Latest version: %s" ;;
      download_url) echo "Download URL: %s" ;;
      downloading) echo "Downloading %s ..." ;;
      download_failed) echo "Download failed. Please check your network or update URL." ;;
      mounting) echo "Mounting disk image ..." ;;
      mount_failed) echo "Failed to mount dmg: unable to resolve mount point" ;;
      app_not_found) echo "No .app bundle found in the dmg" ;;
      installing_to) echo "Installing to %s ..." ;;
      removing_quarantine) echo "Removing quarantine attribute ..." ;;
      quarantine_removed) echo "Quarantine attribute removed." ;;
      quarantine_missing) echo "No quarantine attribute found. Skipping." ;;
      install_done) echo "8-forge-ai %s installed successfully: %s" ;;
    esac
  fi
}

find_app_bundle() {
  local root="$1"
  find "$root" -maxdepth 3 -name "*.app" -type d ! -path "*/.*" ! -path "*/__MACOSX/*" | head -1
}

parse_mount_point() {
  local output="$1"
  echo "$output" | grep -Eo '/Volumes/.+$' | tail -1
}

confirm_overwrite_install() {
  local answer=""
  if [[ ! -r /dev/tty ]]; then
    echo "$(msg no_tty)" >&2
    return 1
  fi

  while true; do
    read -r -p "$(msg overwrite_prompt)" answer < /dev/tty
    case "$answer" in
      是|Y|y|YES|Yes|yes)
        echo "$(msg overwrite_yes)"
        return 0
      ;;
      否|N|n|NO|No|no)
        echo "$(msg install_cancelled)"
        return 1
      ;;
      *)
        echo "$(msg invalid_yes_no)"
      ;;
    esac
  done
}

is_app_running() {
  pgrep -x "$APP_PROCESS_NAME" >/dev/null 2>&1 \
    || pgrep -f "$TARGET/Contents/" >/dev/null 2>&1
}

stop_running_app() {
  if ! is_app_running; then
    return 0
  fi

  echo "$(msg app_running)"
  osascript -e 'tell application "8-forge-ai" to quit' >/dev/null 2>&1 || true

  for _ in {1..10}; do
    if ! is_app_running; then
      echo "$(msg app_closed)"
      return 0
    fi
    sleep 1
  done

  echo "$(msg app_force_closing)"
  pkill -x "$APP_PROCESS_NAME" >/dev/null 2>&1 || true
  pkill -f "$TARGET/Contents/" >/dev/null 2>&1 || true

  for _ in {1..5}; do
    if ! is_app_running; then
      echo "$(msg app_force_closed)"
      return 0
    fi
    sleep 1
  done

  echo "$(msg app_close_failed)" >&2
  exit 1
}

cleanup() {
  if [[ -n "$MOUNT_POINT" && -d "$MOUNT_POINT" ]]; then
    hdiutil detach "$MOUNT_POINT" -quiet 2>/dev/null \
      || hdiutil detach "$MOUNT_POINT" -force -quiet 2>/dev/null \
      || true
  fi
  if [[ -f "${ARCHIVE_PATH:-}" ]]; then
    rm -f "$ARCHIVE_PATH"
    rmdir "$WORKDIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# 检测真实硬件架构。
# 注意：脚本如果在 Rosetta 2 / x86_64 模拟环境中运行，uname -m 以及部分 macOS 版本下的
# sysctl -n hw.machine 可能都会返回 x86_64。Apple Silicon 机器上 hw.optional.arm64 会返回 1，
# 因此优先用它判断真实硬件，避免误下载 Intel 包。
detect_arch() {
  if command -v sysctl >/dev/null 2>&1; then
    local optional_arm64=""
    optional_arm64="$(sysctl -n hw.optional.arm64 2>/dev/null || true)"
    if [[ "$optional_arm64" == "1" ]]; then
      echo "arm64"
      return 0
    fi

    local machine=""
    machine="$(sysctl -n hw.machine 2>/dev/null || true)"
    if [[ -n "$machine" ]]; then
      echo "$machine"
      return 0
    fi
  fi

  uname -m
}

ARCH="$(detect_arch)"
case "$ARCH" in
  arm64)
    CHIP_LABEL="$(msg apple_chip)"
  ;;
  x86_64)
    CHIP_LABEL="$(msg intel_chip)"
  ;;
  *)
    printf "$(msg unsupported_arch)\n" "$ARCH" >&2
    exit 1
  ;;
esac

if [[ -d "$TARGET" ]]; then
  if [[ "$AUTO_OVERWRITE" == "true" ]]; then
    echo "$(msg overwrite_auto)"
  elif ! confirm_overwrite_install; then
    exit 0
  fi
fi

printf "$(msg fetching_update)\n" "$CHIP_LABEL"
UPDATE_JSON="$(curl -fsSL "$UPDATE_INFO_URL")"

read -r VERSION DOWNLOAD_URL ARCHIVE_NAME < <(
  UPDATE_JSON="$UPDATE_JSON" python3 - "$ARCH" <<'PY'
import json
import os
import sys

data = json.loads(os.environ["UPDATE_JSON"])
arch = sys.argv[1]

def pick_url(*keys):
    for key in keys:
        value = data.get(key)
        if value:
            return value
    return ""

if arch == "arm64":
    download_url = pick_url("downloadUrlQiniu", "downloadUrl")
    archive_name = data.get("name", "")
else:
    download_url = pick_url("downloadUrlInterQiniu", "downloadUrlInter")
    archive_name = data.get("nameInter", "")

print(data.get("version", ""), download_url, archive_name, sep="\t")
PY
)

if [[ -z "$DOWNLOAD_URL" || -z "$ARCHIVE_NAME" ]]; then
  echo "$(msg parse_failed)" >&2
  exit 1
fi

ARCHIVE_PATH="$WORKDIR/$ARCHIVE_NAME"
mkdir -p "$WORKDIR"

printf "$(msg latest_version)\n" "$VERSION"
printf "$(msg download_url)\n" "$DOWNLOAD_URL"
printf "$(msg downloading)\n" "$ARCHIVE_NAME"

if ! curl -fL --retry 3 --retry-delay 2 -o "$ARCHIVE_PATH" "$DOWNLOAD_URL"; then
  echo "$(msg download_failed)" >&2
  exit 1
fi

echo "$(msg mounting)"
ATTACH_OUTPUT="$(hdiutil attach "$ARCHIVE_PATH" -nobrowse -noverify -noautoopen 2>&1)"
MOUNT_POINT="$(parse_mount_point "$ATTACH_OUTPUT")"

if [[ -z "$MOUNT_POINT" || ! -d "$MOUNT_POINT" ]]; then
  echo "$(msg mount_failed)" >&2
  echo "$ATTACH_OUTPUT" >&2
  exit 1
fi

APP_SRC="$(find_app_bundle "$MOUNT_POINT")"
if [[ -z "$APP_SRC" ]]; then
  echo "$(msg app_not_found)" >&2
  exit 1
fi

printf "$(msg installing_to)\n" "$TARGET"
if [[ -d "$TARGET" ]]; then
  if [[ "$AUTO_OVERWRITE" != "true" ]]; then
    stop_running_app
  fi
  rm -rf "$TARGET"
fi

ditto "$APP_SRC" "$TARGET"

hdiutil detach "$MOUNT_POINT" -quiet
MOUNT_POINT=""

echo "$(msg removing_quarantine)"
if xattr -l "$TARGET" 2>/dev/null | grep -q "com.apple.quarantine"; then
  sudo xattr -d com.apple.quarantine "$TARGET"
  echo "$(msg quarantine_removed)"
else
  echo "$(msg quarantine_missing)"
fi

tccutil reset ScreenCapture ai.forge8.app

tccutil reset Accessibility ai.forge8.app

printf "$(msg install_done)\n" "$VERSION" "$TARGET"
