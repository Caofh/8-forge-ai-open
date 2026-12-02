#!/usr/bin/env node
/**
 * 按目标架构获取「随包使用的真实 Node 解释器」。
 *
 * ------------------------------------------------------------------ 为什么需要它
 *
 * macOS 包里的 git 能力走 nodegit worker，而 worker 必须由一个**真实 Node** 启动：
 * Electron 42 内置的是 Node 24 / ABI 146，而 @readme/nodegit 的预编译包是 Node 22 / ABI 127，
 * 用 `process.execPath + ELECTRON_RUN_AS_NODE` 会直接抛
 * 「No native build was found ... runtime=electron abi=146」。
 *
 * 所以打包前要把一个 Node 22 解释器拷成 dist-electron/agents/nodegit-node 一起打进去
 * （见 vite.config.ts 的 copyNodegitNodeBinary）。
 *
 * ------------------------------------------------------------------ 为什么不入库
 *
 * 该二进制约 108 MB，超过 GitHub 单文件 100 MB 的硬限制，入库会导致无法 push；
 * 同时它只是构建输入——运行时读的是 dist-electron/agents/nodegit-node，
 * 由 vite 在构建期拷贝，源码树里的这一份不参与任何运行路径。
 *
 * 因此改为：构建时若缺失就自动下载官方二进制到 resources/node/<arch>/node，
 * 该目录已被 .gitignore 忽略。
 *
 * ------------------------------------------------------------------ 用法
 *
 *   node scripts/fetch-node.cjs --arch arm64      # 下载并校验，打印 JSON 路径
 *   node scripts/fetch-node.cjs --arch x64
 *   node scripts/fetch-node.cjs --arch x64 --force  # 忽略已有文件重新下载
 *
 * 版本取自 .nvmrc → package.json 的 engines.node → 兜底 22.18.0，
 * 保证与 nodegit 预编译包的 ABI 一致。
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const https = require('node:https')
const { execFileSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const FALLBACK_VERSION = '22.18.0'

function readFileTrim(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

/** 目标 Node 版本：优先 .nvmrc，其次 package.json engines.node，最后兜底。 */
function resolveNodeVersion() {
  const fromEnv = (process.env.NODEGIT_NODE_VERSION || '').trim().replace(/^v/, '')
  if (fromEnv) return fromEnv

  const fromNvmrc = readFileTrim(path.join(ROOT, '.nvmrc')).replace(/^v/, '')
  if (/^\d+\.\d+\.\d+$/.test(fromNvmrc)) return fromNvmrc

  try {
    const engines = JSON.parse(readFileTrim(path.join(ROOT, 'package.json'))).engines || {}
    const fromEngines = String(engines.node || '').replace(/^[^\d]*/, '').trim()
    if (/^\d+\.\d+\.\d+$/.test(fromEngines)) return fromEngines
  } catch {
    // 忽略：走兜底版本
  }

  return FALLBACK_VERSION
}

/** 解析命令行参数。 */
function parseArgs(argv) {
  const options = { arch: process.arch, force: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--arch') {
      options.arch = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--arch=')) {
      options.arch = arg.slice('--arch='.length)
    } else if (arg === '--force') {
      options.force = true
    }
  }
  if (options.arch === 'amd64') options.arch = 'x64'
  if (!['x64', 'arm64'].includes(options.arch)) {
    throw new Error(`不支持的架构：${options.arch}（仅支持 x64 / arm64）`)
  }
  return options
}

/** 运行时平台对应的官方发行包平台名。 */
function distPlatform() {
  if (process.platform === 'darwin') return 'darwin'
  if (process.platform === 'linux') return 'linux'
  throw new Error(
    `当前平台 ${process.platform} 不需要单独下发 Node 解释器：` +
      'Windows 的 git worker 由 Electron 自带的 Node 直接启动（见 nodegit-engine.ts 的 resolveNodeExecutable）。',
  )
}

/** 下载到本地临时文件（递归跟随 3xx）。 */
function download(url, target, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) {
      reject(new Error(`重定向次数过多：${url}`))
      return
    }
    const request = https.get(url, { timeout: 60_000 }, (response) => {
      const status = response.statusCode || 0
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume()
        download(response.headers.location, target, redirects + 1).then(resolve, reject)
        return
      }
      if (status !== 200) {
        response.resume()
        reject(new Error(`下载失败 HTTP ${status}：${url}`))
        return
      }
      const total = Number(response.headers['content-length'] || 0)
      let received = 0
      let lastRatio = -1
      const file = fs.createWriteStream(target)
      response.on('data', (chunk) => {
        received += chunk.length
        if (!total) return
        // 只在跨过 10% 时打一行，避免刷屏
        const ratio = Math.floor((received / total) * 10)
        if (ratio !== lastRatio) {
          lastRatio = ratio
          process.stderr.write(`[fetch-node] ${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB\n`)
        }
      })
      response.pipe(file)
      file.on('finish', () => file.close(() => resolve()))
      file.on('error', reject)
    })
    request.on('timeout', () => request.destroy(new Error(`下载超时：${url}`)))
    request.on('error', reject)
  })
}

/** 探测解释器版本与架构，用于校验下载结果。 */
function probe(binary) {
  const output = execFileSync(binary, ['-p', 'process.version + " " + process.arch'], {
    encoding: 'utf8',
    timeout: 30_000,
  }).trim()
  const [version, arch] = output.split(' ')
  return { version, arch }
}

async function buildTargetBinary({ arch, force }) {
  const platform = distPlatform()
  const version = resolveNodeVersion()
  const target = path.join(ROOT, 'resources', 'node', arch, 'node')

  if (!force && fs.existsSync(target)) {
    const current = probe(target)
    if (current.version === `v${version}` && current.arch === arch) {
      return { path: target, version, arch, downloaded: false }
    }
    process.stderr.write(
      `[fetch-node] 现有文件版本/架构不匹配（实际 ${current.version} ${current.arch}，期望 v${version} ${arch}），重新下载\n`,
    )
  }

  const base = `https://nodejs.org/dist/v${version}`
  const name = `node-v${version}-${platform}-${arch}`
  const url = `${base}/${name}.tar.gz`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-node-'))
  const tarball = path.join(tmpDir, `${name}.tar.gz`)

  try {
    process.stderr.write(`[fetch-node] 下载 ${url}\n`)
    await download(url, tarball)

    // 用官方 SHASUMS256.txt 校验完整性，避免拿到被截断/篡改的包。
    const sumsFile = path.join(tmpDir, 'SHASUMS256.txt')
    await download(`${base}/SHASUMS256.txt`, sumsFile)
    const expected = fs
      .readFileSync(sumsFile, 'utf8')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .find((parts) => parts[1] === `${name}.tar.gz`)?.[0]
    if (!expected) throw new Error(`SHASUMS256.txt 中找不到 ${name}.tar.gz`)
    const actual = execFileSync('shasum', ['-a', '256', tarball], { encoding: 'utf8' }).trim().split(/\s+/)[0]
    if (actual !== expected) {
      throw new Error(`校验失败：期望 ${expected}，实际 ${actual}`)
    }

    execFileSync('tar', ['-xzf', tarball, '-C', tmpDir], { stdio: 'ignore' })
    const extracted = path.join(tmpDir, name, 'bin', 'node')
    if (!fs.existsSync(extracted)) throw new Error(`解压后未找到 ${extracted}`)

    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(extracted, target)
    fs.chmodSync(target, 0o755)

    const result = probe(target)
    if (result.version !== `v${version}` || result.arch !== arch) {
      throw new Error(`下载的二进制不匹配：实际 ${result.version} ${result.arch}，期望 v${version} ${arch}`)
    }
    return { path: target, version, arch, downloaded: true }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const result = await buildTargetBinary(options)
  const action = result.downloaded ? '已下载' : '已存在'
  process.stderr.write(
    `[fetch-node] ${action}：${path.relative(ROOT, result.path)} (${result.version} ${result.arch})\n`,
  )
  // 路径以 JSON 输出到 stdout，供 vite.config.ts 解析（stderr 只放人读的日志）。
  console.log(JSON.stringify({ path: result.path, version: result.version, arch: result.arch }))
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[fetch-node] ${error.message}\n`)
    process.exit(1)
  })
}

module.exports = { buildTargetBinary, resolveNodeVersion }
