#!/usr/bin/env node
/**
 * Windows 打包脚本（可在 macOS 上直接跑，产出一个可在 Windows 安装的 exe）。
 *
 * ------------------------------------------------------------------ 用法
 *
 *   pnpm build:win          # 打 NSIS 安装包（release/<version>/…-Windows-…-Setup.exe）— 默认 x64
 *   pnpm build:win:dir      # 只出解包目录（不开 installer，调试 / 快速验证用）— 默认 x64
 *   pnpm build:win:arm64    # 打 Windows on ARM 安装包（…-arm64-Setup.exe，给骁龙 X 等 ARM 机器）
 *
 * 目标架构由 `--arch <x64|arm64>` 决定（缺省 x64，与历史行为完全一致）。
 *
 * ------------------------------------------------------------------ 为什么单独一个脚本
 *
 * 原来的 `pnpm build` 是一串 bash：
 *
 *   vue-tsc --noEmit && vite build && bash scripts/build-scroll-limiter.sh && electron-builder
 *
 * 其中两段是 **macOS 专属**，在打 Windows 包时必须跳过：
 *
 *  1. `scripts/build-scroll-limiter.sh`：用 `cc -framework ApplicationServices` 编译
 *     一个 macOS 原生长截图辅助程序（Mach-O 二进制）。Windows 用不上，也编不出来。
 *  2. `rebuild-native.sh`：按 darwin-arm64 / darwin-x64 重编 node-pty。
 *
 * 反过来，打 Windows 包**必须**做而 mac 打包不需要的事：
 *
 *  3. 确认 `node-pty` 的 win32 预编译产物在（`node_modules/node-pty/prebuilds/win32-<arch>`，
 *     即 win32-x64 或 win32-arm64，按目标架构取）。这个包自带 win32 预编译，通常不需要编译；
 *     缺了才有问题，所以先检查再继续。
 *  4. 传 `--win` 给 electron-builder，否则它只按当前平台（mac）出 dmg。
 *
 * ------------------------------------------------------------------ 在 macOS 上打 Windows 包的可行性
 *
 * NSIS 安装包由 electron-builder 用 node 脚本组装（不是 wine），因此 **不需要 wine** 就能
 * 产出 exe，普通 x64 包可以直接在 mac 上生成。
 *
 * 但有两点必须清楚：
 *  - **原生模块的架构要匹配目标平台**：`node-pty` 有 win32-x64 与 win32-arm64 两套预编译，
 *    都能用；但如果你将来加了「需要针对目标平台编译」的原生模块，就必须在 Windows 机器上打包
 *    （或配 CI）。本项目的 git 实现已经改成纯 JS（git CLI），因此没有这个负担。
 *  - **产物没有签名**：Windows SmartScreen 会提示"未知发布者"。
 *    要消掉提示需要代码签名证书（见脚本末尾说明）。
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const isDirOnly = process.argv.includes('--dir')

/**
 * 目标 CPU 架构：x64（默认，和以前一样）或 arm64（Windows on ARM）。
 *
 * 支持 `--arch arm64` 与 `--arch=arm64` 两种写法。不传就保持 x64，
 * 所以 `pnpm build:win` / `pnpm build:win:dir` 的行为一个字节都不会变。
 */
function resolveTargetArch() {
  const inline = process.argv.find((arg) => arg.startsWith('--arch='))
  let value = inline ? inline.slice('--arch='.length) : ''
  if (!value) {
    const index = process.argv.findIndex((arg) => arg === '--arch')
    if (index !== -1) value = process.argv[index + 1] || ''
  }
  value = value.trim().toLowerCase()
  if (!value) return 'x64'
  if (value !== 'x64' && value !== 'arm64') {
    fail(`不支持的架构：${value}（只支持 x64 / arm64）`)
  }
  return value
}

const targetArch = resolveTargetArch()

function log(message) {
  console.log(`\x1b[36m[build:win]\x1b[0m ${message}`)
}

function warn(message) {
  console.warn(`\x1b[33m[build:win]\x1b[0m ${message}`)
}

function fail(message) {
  console.error(`\x1b[31m[build:win]\x1b[0m ${message}`)
  process.exit(1)
}

function run(command, args, options = {}) {
  log(`$ ${command} ${args.join(' ')}`)
  execFileSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...(options.env || {}) },
  })
}

/** 用 node 直接调用本地 bin，避免依赖 shell / PATH 解析。 */
function runLocalBin(binName, args, options = {}) {
  const binDir = path.join(ROOT, 'node_modules', '.bin')
  const candidates = [
    path.join(binDir, `${binName}.cmd`),
    path.join(binDir, binName),
  ]
  const target = candidates.find((candidate) => fs.existsSync(candidate))
  if (!target) fail(`找不到 ${binName}，请先执行 pnpm install`)
  // .cmd 在 Windows 上需要经 shell 执行
  if (process.platform === 'win32' && target.endsWith('.cmd')) {
    run('cmd.exe', ['/d', '/s', '/c', `"${target}"`, ...args], options)
    return
  }
  run(target, args, options)
}

// ---------------------------------------------------------------------------
// 0. 环境自检
// ---------------------------------------------------------------------------

function checkPrerequisites() {
  log(`当前打包主机：${process.platform} ${os.arch()}`)

  if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
    fail('未找到 node_modules，请先执行 pnpm install')
  }

  // node-pty 的 win32 预编译产物：这是 Windows 上内置终端能否工作的前提。
  // 必须按目标架构取对应目录：win32-x64 / win32-arm64，两者不可混用。
  const ptyPrebuildName = `win32-${targetArch}`
  const ptyWin = path.join(ROOT, 'node_modules', 'node-pty', 'prebuilds', ptyPrebuildName)
  if (!fs.existsSync(ptyWin)) {
    warn(
      `未找到 node-pty 的 ${ptyPrebuildName} 预编译产物（node_modules/node-pty/prebuilds/${ptyPrebuildName}）。\n` +
      '             Windows 上内置终端会无法启动。若你的 node-pty 版本不带该架构的预编译，\n' +
      '             需要在 Windows 机器上执行 `pnpm rebuild node-pty` 后再打包。',
    )
  } else {
    log(`node-pty ${ptyPrebuildName} 预编译产物已就绪`)
  }

  // git CLI worker（Windows 的 git 实现）必须存在，否则 git 面板全挂。
  const gitCliDir = path.join(ROOT, 'electron', 'agents', 'git-cli')
  if (!fs.existsSync(path.join(gitCliDir, 'worker.cjs'))) {
    fail('缺少 electron/agents/git-cli/worker.cjs（Windows 的 git 实现）')
  }
  log('git-cli worker 已就绪')
}

// ---------------------------------------------------------------------------
// 1. 类型检查 + 构建
// ---------------------------------------------------------------------------

function buildRenderer() {
  // 类型检查与 build 命令共用（与 mac 打包保持一致，避免"能跑但类型不对"）。
  runLocalBin('vue-tsc', ['--noEmit'])
  runLocalBin('vite', ['build'], {
    env: {
      // Windows 包不需要 nodegit-node（git 用 CLI 实现），留空避免误拷 mac 二进制。
      NODEGIT_NODE: '',
    },
  })
}

// ---------------------------------------------------------------------------
// 2. electron-builder 出包
// ---------------------------------------------------------------------------

function packageWindows() {
  /**
   * 参数必须按架构分别拼：
   *
   *  - x64（历史行为，保持原样）：`--win --x64`。
   *  - arm64：`--win nsis --arm64`。
   *
   * 为什么 arm64 分支要显式带上 `nsis`？因为 `electron-builder.json` 的
   * `win.target` 里写死了 `arch: ["x64"]`，而 electron-builder 在「只给了
   * `--win`、没给 target 名」时会把这个 x64 目标再合并进来 —— 结果是
   * **x64 和 arm64 各打一遍**（两倍耗时）。显式给 `nsis` 后，架构列表
   * 只取命令行里的 arm64，配置里的 x64 就不参与合并。
   *
   * 安装包名也要区分架构，否则 arm64 会覆盖同名的 x64 Setup.exe
   * （x64 的 artifactName 保持 electron-builder.json 里那份不变）。
   */
  const args = ['--win']
  if (targetArch === 'arm64') {
    if (!isDirOnly) args.push('nsis')
    args.push('--arm64')
    if (!isDirOnly) {
      args.push('--config.win.artifactName=8-forge-ai-Windows-${version}-arm64-Setup.${ext}')
    }
  } else {
    args.push('--x64')
  }
  if (isDirOnly) args.push('--dir')

  runLocalBin('electron-builder', args, {
    env: {
      // 不给 Windows 包做签名时，显式关掉 mac 侧的签名自动发现，
      // 避免 electron-builder 尝试用本机证书签一个 Windows 产物。
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      NODE_ENV: 'production',
    },
  })
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function main() {
  log(`目标架构：${targetArch}${isDirOnly ? '（只出解包目录）' : ''}`)
  checkPrerequisites()
  buildRenderer()
  packageWindows()

  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
  const outputDir = path.join(ROOT, 'release', version)
  log(`完成。产物目录：${outputDir}`)
  if (!isDirOnly) {
    log(
      targetArch === 'arm64'
        ? '安装包文件名形如：8-forge-ai-Windows-<version>-arm64-Setup.exe'
        : '安装包文件名形如：8-forge-ai-Windows-<version>-Setup.exe',
    )
    log(
      '提示：未签名的安装包在用户机器上会触发 SmartScreen「未知发布者」提示。\n' +
      '      要消除提示需要一张 Windows 代码签名证书，并用 CSC_LINK / CSC_KEY_PASSWORD 环境变量\n' +
      '      交给 electron-builder（配置见 electron-builder.json 的 win 段）。',
    )
  }
}

main()
