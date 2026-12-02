/**
 * Windows 版 Git worker 的公共工具（git 子进程 + 路径归一化）。
 *
 * ------------------------------------------------------------------ 为什么会有这一层
 *
 * macOS 侧的 `nodegit-worker.cjs` 依赖 nodegit（libgit2 绑定）。而 `@readme/nodegit@3.2.0`
 * 的预编译产物只有 darwin-arm64 / darwin-x64 / linux-*，**没有 win32**：
 * Windows 上 `require('nodegit')` 直接失败，git-tree / 代码审查 / 工作区 diff 全挂。
 *
 * 因此 Windows 版不复用那个 worker，而是用 **git 命令行**（用户装了 Git for Windows 就有）
 * 重新实现同一套方法名与返回结构，主进程侧 `nodegit-engine.ts` 一行不用改。
 * 这也是本文件存在的唯一理由：把所有 subprocess 细节收在一起，
 * 方法实现里只关心「跑什么命令、怎么解析」。
 */

const { spawn } = require('node:child_process')

/**
 * git 可执行文件。
 *
 * 优先 `GIT_EXECUTABLE`（便于用户/测试覆盖），否则交给 PATH。
 * 不写死 `C:\Program Files\Git\cmd\git.exe`：用户可能装在别处，也可能用 scoop 版。
 */
function gitExecutable() {
  return process.env.GIT_EXECUTABLE || process.env.NODEGIT_GIT || 'git'
}

/**
 * git 子进程环境。
 *
 * 几个刻意设置：
 *  - `GIT_TERMINAL_PROMPT=0`：没有凭据时**立即失败**，不要挂在那儿等一个看不见的输入框
 *    （Electron 主进程没有 tty，等待会导致整条请求永久悬挂）。
 *  - `LC_ALL`/`LANG`：Windows 上 git 默认输出可能走本地化，解析 `--porcelain` 之外的
 *    人类可读输出会不稳；这里统一成 C，保证我们解析的字段格式稳定。
 *  - `GIT_OPTIONAL_LOCKS=0`：只读查询不要抢 index.lock（避免与用户自己的 git 操作打架）。
 */
function gitEnv(extra) {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LANG: 'C',
    LC_ALL: 'C',
    ...extra,
  }
}

/**
 * 跑一次 git，返回 { stdout, stderr, exitCode }。
 *
 * 不抛异常（除了 spawn 本身失败）：git 的非 0 退出在业务上是常见情况
 * （比如空仓库 `rev-parse HEAD` 失败），由调用方按 exitCode 判断，
 * 这样与原来 nodegit worker 里 `ok()/fail()` 的语义保持一致。
 */
function runGit(cwd, args, options) {
  const opts = options || {}
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const child = spawn(gitExecutable(), args, {
      cwd,
      env: gitEnv(opts.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // Windows 上 git 是 .exe，直接 spawn 即可；不经 shell 可以避免引号重排。
      shell: false,
    })

    if (opts.registerChild) opts.registerChild(child)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      // 大仓库的 diff 可能几十 MB：只保留需要的部分，避免拖垮 worker 内存。
      if (opts.maxBytes && stdout.length > opts.maxBytes) {
        try { child.kill() } catch { /* ignore */ }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })

    child.on('error', (error) => {
      if (settled) return
      settled = true
      // Windows 上最常见的原因是「没装 Git for Windows」：此时 spawn 报 ENOENT，
      // 原始英文信息（spawn git ENOENT）对用户没有指导意义，这里换成可操作的提示。
      const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
      const message = code === 'ENOENT'
        ? '未检测到 git 命令。请先安装 Git for Windows（https://git-scm.com/download/win），并确保安装时勾选了「Git from the command line」，然后重启本应用。'
        : String(error && error.message ? error.message : error)
      resolve({ stdout: '', stderr: message, exitCode: -1 })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      resolve({ stdout, stderr, exitCode: typeof code === 'number' ? code : -1 })
    })
  })
}

/** 只读查询：失败时按「结果为空」处理，不把异常抛给上层（与 nodegit 版一致）。 */
async function gitText(cwd, args, options) {
  const result = await runGit(cwd, args, options)
  return result.exitCode === 0 ? result.stdout : ''
}

/** 写操作：失败必须抛错，让用户看到真实原因。 */
async function gitOrThrow(cwd, args, options) {
  const result = await runGit(cwd, args, options)
  if (result.exitCode !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim()
    throw new Error(detail || `git ${args.join(' ')} failed with exit code ${result.exitCode}`)
  }
  return result.stdout
}

/**
 * 把任意路径统一成 `/` 分隔的相对形态。
 *
 * 与 mac 侧 `toSlashPath` 同义：上层界面与 diff 解析都假定分隔符是 `/`。
 */
function toSlashPath(value) {
  return String(value || '').replace(/\\/g, '/')
}

/** 去掉 `./` 前缀与多余的 `/`。 */
function normalizeRelPath(value) {
  return toSlashPath(value).replace(/^\.\//, '').replace(/^\/+/, '')
}

/**
 * 解析 `git status --porcelain=v1 -z` 的输出。
 *
 * 用 `-z` 而不是默认的换行分隔：文件名里可以有空格、中文、甚至换行，
 * 只有 `\0` 分隔 + `-z` 才能无歧义地解析（默认格式还会把特殊字符加引号转义）。
 *
 * 返回 [{ code, filePath }]，`code` 与 nodegit 版的两字符状态码同义
 * （`M ` / ` M` / `??` / `UU` / `A ` / `D ` …）。
 */
function parseStatusPorcelainZ(output) {
  const entries = []
  const parts = String(output || '').split('\0')
  for (let index = 0; index < parts.length; index += 1) {
    const item = parts[index]
    if (!item || item.length < 4) continue
    const code = item.slice(0, 2)
    const filePath = normalizeRelPath(item.slice(3))
    // 重命名/复制在 -z 模式下是「新路径在前、原路径作为下一条记录」：
    // 这里跳过那一条，只保留新路径（与 nodegit 版关闭 rename 检测后的表现一致：
    // 删除与新增各自成一条记录）。
    if (code[0] === 'R' || code[0] === 'C') {
      index += 1
    }
    if (filePath) entries.push({ code, filePath })
  }
  return entries
}

module.exports = {
  gitExecutable,
  gitEnv,
  runGit,
  gitText,
  gitOrThrow,
  toSlashPath,
  normalizeRelPath,
  parseStatusPorcelainZ,
}
