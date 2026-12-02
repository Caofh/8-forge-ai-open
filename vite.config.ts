import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { electronSimple } from 'vite-plugin-electron/multi-env'
import { notBundle } from 'vite-plugin-electron/plugin'

const NODEGIT_AGENT_OUTPUT_DIR = path.resolve(__dirname, 'dist-electron/agents')
const NODEGIT_WORKER_SOURCE = path.resolve(__dirname, 'electron/agents/nodegit-worker.cjs')
const NODEGIT_WORKER_OUTPUT = path.join(NODEGIT_AGENT_OUTPUT_DIR, 'nodegit-worker.cjs')
const NODEGIT_NODE_OUTPUT = path.join(
  NODEGIT_AGENT_OUTPUT_DIR,
  process.platform === 'win32' ? 'nodegit-node.exe' : 'nodegit-node',
)

function copyNodegitWorker() {
  if (!fs.existsSync(NODEGIT_WORKER_SOURCE)) return
  fs.mkdirSync(path.dirname(NODEGIT_WORKER_OUTPUT), { recursive: true })
  fs.copyFileSync(NODEGIT_WORKER_SOURCE, NODEGIT_WORKER_OUTPUT)
}

/**
 * 拷贝 Windows 用的 git CLI worker（与 mac 的 nodegit worker 是两套实现）。
 *
 * 为什么要单独拷：它是 `.cjs` + 多个 `require('./xxx.cjs')` 的文件组，
 * 不参与 vite 打包（worker 由 `node <script>` 直接启动），
 * 因此必须原样落到 dist-electron/agents/git-cli/ 下，运行时按同级路径查找。
 */
const GIT_CLI_SOURCE_DIR = path.resolve(__dirname, 'electron/agents/git-cli')
const GIT_CLI_OUTPUT_DIR = path.join(NODEGIT_AGENT_OUTPUT_DIR, 'git-cli')

function copyGitCliWorker() {
  if (!fs.existsSync(GIT_CLI_SOURCE_DIR)) return
  fs.mkdirSync(GIT_CLI_OUTPUT_DIR, { recursive: true })
  for (const name of fs.readdirSync(GIT_CLI_SOURCE_DIR)) {
    if (!name.endsWith('.cjs')) continue
    fs.copyFileSync(path.join(GIT_CLI_SOURCE_DIR, name), path.join(GIT_CLI_OUTPUT_DIR, name))
  }
}

// 数据备份 / 导入的打包工作进程：以独立进程（ELECTRON_RUN_AS_NODE）运行，
// 不参与 vite 打包，必须原样拷到 dist-electron/agents 下，运行时按同级路径查找。
const DATA_BACKUP_WORKER_SOURCE = path.resolve(__dirname, 'electron/agents/data-backup-worker.mjs')
const DATA_BACKUP_WORKER_OUTPUT = path.join(NODEGIT_AGENT_OUTPUT_DIR, 'data-backup-worker.mjs')

function copyDataBackupWorker() {
  if (!fs.existsSync(DATA_BACKUP_WORKER_SOURCE)) return
  fs.mkdirSync(path.dirname(DATA_BACKUP_WORKER_OUTPUT), { recursive: true })
  fs.copyFileSync(DATA_BACKUP_WORKER_SOURCE, DATA_BACKUP_WORKER_OUTPUT)
}

// 这些名字都是包管理器可执行文件，不是 Node 解释器：pnpm 会把 NODE / npm_node_execpath
// 指向 pnpm 自己（pnpm 11+ 为原生二进制，`nodegit-node -v` 会输出 10.0.0）。
// 一旦被当作解释器拷成 nodegit-node，dev 下 worker 一启动就 EACCES 退出，
// git 读取全部失败（例如「添加项目」取不到 git 地址）。
const PACKAGE_MANAGER_BINARIES = new Set([
  'pnpm', 'pnpm.exe', 'pnpm.cmd',
  'npm', 'npm.exe', 'npm.cmd',
  'yarn', 'yarn.exe', 'yarn.cmd',
  'npx', 'npx.exe', 'npx.cmd',
  'corepack', 'corepack.exe', 'corepack.cmd',
  'bun', 'bun.exe', 'bunx', 'bunx.exe',
])

function readTextIfExists(file: string) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/**
 * nvm 当前选中的 Node 解释器。
 *
 * 1. `NVM_BIN`：`nvm use` 时由 nvm 注入，指向 `~/.nvm/versions/node/<version>/bin`；
 * 2. `.nvmrc` 与 nvm 的 `default` 别名：在 `$NVM_DIR/versions/node` 下按版本号匹配
 *    （支持 `22.18.0` 这类精确值和 `22` 这类前缀值）。
 *
 * 注意：不能信任 `NODE` / `npm_node_execpath` —— `pnpm run dev` 会把它们指向 pnpm 自身
 * （pnpm 11+ 是原生二进制，`-v` 输出 10.0.0），既不是 nvm 的 Node 也不是任何 Node 解释器。
 * 而 `process.execPath` 在 vite config 求值阶段确实是 nvm 的 Node，可作为最后兜底。
 */
function resolveNvmNode(): string | null {
  const nvmDir = process.env.NVM_DIR || path.join(process.env.HOME || '', '.nvm')
  const versionsDir = path.join(nvmDir, 'versions/node')
  const hits: string[] = []

  if (process.env.NVM_BIN) hits.push(path.join(process.env.NVM_BIN, 'node'))

  let installed: string[] = []
  try {
    installed = fs.readdirSync(versionsDir)
  } catch {
    // 未安装 nvm / 目录不存在：交给后续候选
  }

  const aliases = [
    readTextIfExists(path.resolve(__dirname, '.nvmrc')),
    readTextIfExists(path.join(nvmDir, 'alias/default')),
  ]
  for (const alias of aliases) {
    const wanted = alias.trim().replace(/^v/, '')
    if (!wanted) continue
    const matched = installed
      .filter((name) => name === `v${wanted}` || name.startsWith(`v${wanted}.`))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .pop()
    if (matched) hits.push(path.join(versionsDir, matched, 'bin/node'))
  }

  return hits.find((candidate) => isNodeExecutable(candidate)) ?? null
}

/** 只认真正的 Node 解释器（探测 `-v`，兼容 nvm / homebrew / 打包内置 Node 与 Electron）。 */
function isNodeExecutable(candidate: string) {
  if (!candidate || !fs.existsSync(candidate)) return false
  if (PACKAGE_MANAGER_BINARIES.has(path.basename(candidate).toLowerCase())) return false
  try {
    const version = execFileSync(candidate, ['-v'], { encoding: 'utf8', timeout: 10_000 }).trim()
    return /^v\d+\.\d+\.\d+/.test(version)
  } catch {
    return false
  }
}

/**
 * 从 code 里取路径要用的 Node 架构名（与 resources/node/<arch>/ 目录一致）。
 * 交叉编译 x64 包时 `process.arch` 是 arm64，因此不能直接拿它当目标架构。
 */
function targetNodeArch() {
  const fromEnv = (process.env.npm_config_arch || process.env.FORGE_TARGET_ARCH || '').trim()
  if (fromEnv === 'x64' || fromEnv === 'arm64') return fromEnv
  return process.arch
}

/**
 * 确保 resources/node/<arch>/node 存在（A 方案：该二进制不入库，构建时按需下载）。
 *
 * 为什么需要：它约 108 MB，超过 GitHub 单文件 100 MB 的硬限制，入库会导致 push 被拒；
 * 而它只是**构建输入**（运行时读的是 dist-electron/agents/nodegit-node，由本文件拷贝），
 * 所以改为构建时自动获取，见 scripts/fetch-node.cjs。
 *
 * 只在「本机没有架构匹配的 Node」时触发：dev 与本机构建直接沿用 nvm / 系统 Node，
 * 不会为启动开发服务器或打本机架构的包额外下载 108 MB。
 * 下载失败时不抛错，交由后续候选路径兜底（离线也能继续用本机 Node）。
 */
function ensureDownloadedNode(arch: string): string | null {
  const target = path.resolve(__dirname, 'resources/node', arch, 'node')
  try {
    const stdout = execFileSync(process.execPath, ['scripts/fetch-node.cjs', '--arch', arch], {
      cwd: __dirname,
      encoding: 'utf8',
      timeout: 300_000,
    })
    const parsed = JSON.parse(stdout.trim().split('\n').pop() || '{}') as { path?: string }
    return parsed.path || target
  } catch (error) {
    console.warn('[nodegit] 自动获取 Node 解释器失败，改用本机 Node：', (error as Error).message)
    return fs.existsSync(target) ? target : null
  }
}

function copyNodegitNodeBinary() {
  // Windows 不需要这一份：git CLI worker 是纯 JS，直接由 Electron 自带的 Node 跑
  // （见 nodegit-engine.ts 的 resolveNodeExecutable），不存在 ABI 不匹配问题。
  // 跳过还能避免打包产物里塞进一个无用的二进制。
  if (process.platform === 'win32') return

  // 显式设置 NODEGIT_NODE 时以它为准，不再自动下载：
  //  - 有值：指定路径（如 build-x64-unsigned 指向 resources/node/x64/node）；
  //  - 空串：本次构建确实不需要（如 scripts/build-windows.js 显式置空）。
  const explicit = process.env.NODEGIT_NODE
  if (explicit !== undefined) {
    if (!explicit.trim()) return
    if (isNodeExecutable(explicit)) {
      fs.mkdirSync(path.dirname(NODEGIT_NODE_OUTPUT), { recursive: true })
      fs.copyFileSync(explicit, NODEGIT_NODE_OUTPUT)
      fs.chmodSync(NODEGIT_NODE_OUTPUT, 0o755)
      console.log(`[nodegit] nodegit-node 已就绪，解释器：${explicit}`)
      return
    }
    console.warn(`[nodegit] NODEGIT_NODE 指定的路径不是可用的 Node 解释器：${explicit}，改为自动探测`)
  }

  // 顺序即优先级：
  // 1. NODE_BINARY：显式指定；
  // 2. nvm 当前选中的 Node（NVM_BIN / .nvmrc / default 别名）——见 resolveNvmNode 注释；
  // 3. npm_node_execpath（npm 下是 node 脚本，但 pnpm 下已被 isNodeExecutable 排除）；
  // 4. process.execPath（dev 下即 nvm 的 node；打包构建时是 Electron，靠 isNodeExecutable 探测）。
  const localCandidates = [
    process.env.NODE_BINARY,
    resolveNvmNode(),
    process.env.npm_node_execpath,
    process.execPath,
  ].filter((value): value is string => Boolean(value && value.trim()))

  // 本机架构与产物架构一致时，直接用本机已有的 Node，不为一次打包额外下载 108 MB。
  // 只有交叉打包（如 arm64 机器出 x64 包）本机 Node 架构对不上，才去下载目标架构的官方 Node，
  // 否则会把 arm64 解释器打进 x64 包，运行时 nodegit 原生模块加载失败。
  const targetArch = targetNodeArch()
  const local = process.arch === targetArch ? localCandidates.find((item) => isNodeExecutable(item)) : undefined
  const source = local ?? ensureDownloadedNode(targetArch) ?? localCandidates.find((item) => isNodeExecutable(item))
  if (!source) {
    console.warn('[nodegit] 未找到可用的 Node 解释器，跳过 nodegit-node 拷贝；dev 下 git 功能将不可用。')
    return
  }
  fs.mkdirSync(path.dirname(NODEGIT_NODE_OUTPUT), { recursive: true })
  fs.copyFileSync(source, NODEGIT_NODE_OUTPUT)
  fs.chmodSync(NODEGIT_NODE_OUTPUT, 0o755)
  console.log(`[nodegit] nodegit-node 已就绪，解释器：${source}`)
}

// @open-file-viewer/core 的传递依赖 emf-converter 会在 Node 环境下动态 import
// '@napi-rs/canvas' 原生模块，其中的 skia.*.node 是 Mach-O 二进制，打包器无法解析
// （UNLOADABLE_DEPENDENCY: stream did not contain valid UTF-8）。
// 渲染进程运行在浏览器环境，emf-converter 会优先走 OffscreenCanvas/HTMLCanvasElement 分支，
// 永远不需要该原生模块，因此这里显式排除掉，避免依赖预构建与打包时去加载二进制。
const NATIVE_CANVAS_MODULE = '@napi-rs/canvas'
const NATIVE_CANVAS_EXTERNALS: (string | RegExp)[] = [NATIVE_CANVAS_MODULE, /^@napi-rs\/canvas-/]

// https://vitejs.dev/config/
export default defineConfig(({ command }) => {
  fs.rmSync('dist-electron', { recursive: true, force: true })
  copyNodegitWorker()
  copyGitCliWorker()
  copyNodegitNodeBinary()
  copyDataBackupWorker()

  const isServe = command === 'serve'
  const isBuild = command === 'build'
  const sourcemap = isServe || !!process.env.VSCODE_DEBUG

  return {
    server: {
      port: 5199,
    },
    build: {
      rollupOptions: {
        // 生产构建同样需要把原生 canvas 模块排除，否则打包器会尝试读取 .node 二进制而失败。
        // emf-converter 里是 dynamic import 且被 try/catch 包裹，浏览器端永远不会走到该分支。
        external: NATIVE_CANVAS_EXTERNALS,
      },
    },
    optimizeDeps: {
      // 预构建阶段直接把原生 canvas 模块排除在外，避免打包器去解析 .node 二进制
      exclude: [NATIVE_CANVAS_MODULE],
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src'),
        '@shared': path.resolve(__dirname, 'shared'),
      },
    },
    plugins: [
      vue({
        template: {
          compilerOptions: {
            isCustomElement: (tag) => tag === 'webview',
          },
        },
      }),
      electronSimple({
        main: {
          input: 'electron/main/index.ts',
          plugins: [notBundle()],
          options: {
            build: {
              sourcemap,
              minify: isBuild,
              outDir: 'dist-electron/main',
            },
          },
        },
        preload: {
          input: 'electron/preload/index.ts',
          plugins: [notBundle()],
          options: {
            build: {
              sourcemap: sourcemap ? 'inline' : undefined, // #332
              minify: isBuild,
              outDir: 'dist-electron/preload',
            },
          },
        },
        // Polyfill the Electron and Node.js API for Renderer process.
        // If you want to use Node.js in Renderer process, the `nodeIntegration` needs to be enabled in the Main process.
        // See 👉 https://github.com/electron-vite/vite-plugin-electron-renderer
        // renderer: {},
      }),
    ],
    clearScreen: false,
  }
})
