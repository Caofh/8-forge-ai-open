/**
 * electron-builder 的 afterPack 钩子：打 Windows 包时剔除 macOS 专属产物。
 *
 * ------------------------------------------------------------------ 为什么需要它
 *
 * 顶层 `files` / `asarUnpack` 是**跨平台共用**的，里面必须保留 mac 需要的：
 *
 *   dist-electron/agents/nodegit-node        真实 Node 解释器（106 MB，Mach-O）
 *   node_modules/nodegit/prebuilds/darwin-*  nodegit 的 mac 原生库（32 MB）
 *   node_modules/@napi-rs/canvas-darwin-*    PDF/EMF 预览用的 canvas
 *
 * 这些在 Windows 上**一个都用不到**：Windows 的 git 实现是纯 JS 的 git CLI worker
 * （见 electron/agents/git-cli/），nodegit 及其二进制完全不参与。
 *
 * 但 electron-builder 的平台段（`win` / `mac`）**不支持** `files` 字段
 * （实测写了会被忽略），因此只能在打包完成后按平台删掉。
 *
 * ------------------------------------------------------------------ 安全性
 *
 * 只在 `electronPlatformName === 'win32'` 时执行；macOS 打包走同一个钩子但**直接 return**，
 * 所以 mac 产物一个字节都不会变。
 *
 * 删的都是「Windows 上确定不会被加载」的文件，不会影响启动：
 *  - git-cli/*.cjs 是纯 JS，不 require 任何原生模块；
 *  - 内置终端用的是 node-pty 的 win32 prebuild，与 canvas/nodegit 无关。
 */

const fs = require('node:fs')
const path = require('node:path')

/** 打 Windows 包时从 app.asar.unpacked 里剔除的目录（相对 unpacked 根）。 */
const WINDOWS_EXCLUDED_DIRS = [
  // nodegit 原生库：Windows 用 git CLI 实现，不加载 nodegit
  'node_modules/nodegit',
  'node_modules/@axosoft',
  // canvas：只给 PDF/EMF 预览的渲染层用，且这些是 darwin 二进制
  'node_modules/@napi-rs',
]

/** 打 Windows 包时剔除的文件前缀（相对 unpacked 根）。 */
const WINDOWS_EXCLUDED_FILES = [
  // mac 版 Node 解释器（nodegit worker 用），Windows 不需要
  'dist-electron/agents/nodegit-node',
]

function removeIfExists(target) {
  try {
    if (!fs.existsSync(target)) return 0
    const stats = fs.statSync(target)
    const size = stats.isDirectory() ? 0 : stats.size
    fs.rmSync(target, { recursive: true, force: true })
    return size
  } catch (error) {
    console.warn('[after-pack] failed to remove:', target, error)
    return 0
  }
}

function directorySize(dir) {
  let total = 0
  const walk = (current) => {
    let entries = []
    try {
      // 传入的是文件时读不到目录项，这里先按文件处理（用于统计单个被删文件的大小）。
      const stats = fs.statSync(current)
      if (!stats.isDirectory()) {
        total += stats.size
        return
      }
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else {
        try {
          total += fs.statSync(full).size
        } catch {
          // ignore
        }
      }
    }
  }
  walk(dir)
  return total
}

/**
 * 同时提供具名导出与 default。
 *
 * electron-builder 的 `resolveFunction` 取值顺序是：
 *   1. `m[name]`（这里 name = 'afterPack'）
 *   2. `m.default`
 *   3. `m` 本身
 *
 * 只写 `module.exports = fn` 时三样都不匹配（`m.afterPack` undefined、
 * `m.default` undefined、`typeof m === 'function'` 但不会走到第三步的调用约定），
 * 实测会报 `handler is not a function`。因此这里显式命名导出。
 */
async function afterPack(context) {
  // 只处理 Windows；macOS / Linux 打包直接返回，产物不受任何影响。
  if (context.electronPlatformName !== 'win32') return

  const resourcesDir = path.join(context.appOutDir, 'resources')
  const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked')
  if (!fs.existsSync(unpackedDir)) return

  let removedBytes = 0

  for (const relative of WINDOWS_EXCLUDED_DIRS) {
    const target = path.join(unpackedDir, relative)
    if (!fs.existsSync(target)) continue
    const bytes = directorySize(target)
    removeIfExists(target)
    removedBytes += bytes
    console.log(`[after-pack] removed (win32): ${relative} (${(bytes / 1024 / 1024).toFixed(1)} MB)`)
  }

  for (const relative of WINDOWS_EXCLUDED_FILES) {
    for (const candidate of [relative, `${relative}.exe`]) {
      const target = path.join(unpackedDir, candidate)
      if (!fs.existsSync(target)) continue
      // 单文件也要走 directorySize（它对单个文件同样能取到大小），
      // 之前直接用 statSync().size 在「路径是文件」的分支里拿不到，会打 0.0 MB。
      const bytes = directorySize(target)
      removeIfExists(target)
      removedBytes += bytes
      console.log(`[after-pack] removed (win32): ${candidate} (${(bytes / 1024 / 1024).toFixed(1)} MB)`)
    }
  }

  if (removedBytes > 0) {
    console.log(`[after-pack] total removed on win32: ${(removedBytes / 1024 / 1024).toFixed(1)} MB`)
  }
}

module.exports = afterPack
module.exports.afterPack = afterPack
module.exports.default = afterPack
