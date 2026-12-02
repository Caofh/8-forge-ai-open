/**
 * 飞书通道的端到端验证脚本（一次性使用，不进构建）。
 *
 * 直接复用主进程那份 `online-feishu.ts`？做不到：它 import 了 `electron`（safeStorage
 * 间接经由 db.ts），在纯 Node 下跑不起来。因此这里**独立**走一遍 lark-cli，
 * 用与实现完全相同的调用姿势（登录 shell 定位二进制 → argv + stdin → 解析 JSON 信封）
 * 来证明那条链路在当前机器上真的成立。
 *
 * 验证的四件事，每一件都对应实现里的一处关键假设：
 *   1. 二进制能被登录 shell 解析到（`resolveLarkCli` 的 marker 方案）；
 *   2. `auth status` 的真身不走 { ok, data } 信封（`getFeishuStatus` 读顶层）；
 *   3. 正文经 stdin 传入能完整落进飞书（不经过 shell，无注入/转义风险）；
 *   4. `+update --doc <链接>` 能吃 URL 而不是只吃 token（`targetUrl` 的落点）。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const POSIX_PROFILE_PREFIX = 'source ~/.zshrc >/dev/null 2>&1 || true; source ~/.bash_profile >/dev/null 2>&1 || true; '
const CLI_BIN_MARKER = '__FORGE_LARK_BIN__'

function execCapture(command, args, stdin, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, env: process.env })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn) => { if (settled) return; settled = true; clearTimeout(timer); fn() }
    const timer = setTimeout(() => { try { child.kill('SIGTERM') } catch {} ; finish(() => reject(new Error('timeout'))) }, timeoutMs)
    child.stdout.on('data', (c) => { stdout += c.toString() })
    child.stderr.on('data', (c) => { stderr += c.toString() })
    child.on('error', (e) => finish(() => reject(e)))
    child.on('close', (code) => finish(() => resolve({ stdout, stderr, exitCode: code })))
    if (stdin === null) child.stdin.end()
    else child.stdin.end(stdin)
  })
}

function parseCliJson(raw) {
  const text = raw.trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error(`无法解析 lark-cli 输出：${text.slice(0, 300)}`)
  return JSON.parse(text.slice(start, end + 1))
}

async function resolveLarkCli() {
  const script = `${POSIX_PROFILE_PREFIX}printf '${CLI_BIN_MARKER}%s\\n' "$(command -v lark-cli)"`
  const { stdout } = await execCapture('/bin/zsh', ['-lc', script], null, 20000)
  const line = stdout.split('\n').find((item) => item.startsWith(CLI_BIN_MARKER))
  const binPath = line ? line.slice(CLI_BIN_MARKER.length).trim() : ''
  return binPath && fs.existsSync(binPath) ? binPath : ''
}

const results = []
function check(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail.replace(/\n/g, '\n      ')}` : ''}`)
}

const main = async () => {
  console.log('=== 飞书通道端到端验证 ===\n')

  // 1. 二进制定位
  const binPath = await resolveLarkCli()
  check('1. 登录 shell 能解析出 lark-cli 绝对路径', Boolean(binPath), binPath || '未找到')

  // 2. auth status 的形状（实现读的是顶层字段，不是 data）
  const status = parseCliJson((await execCapture(binPath, ['auth', 'status'], null, 20000)).stdout)
  const hasEnvelope = status.ok !== undefined && status.data !== undefined
  check(
    '2. auth status 直接平铺字段（顶层可读 identity / identities）',
    typeof status.identity === 'string' && Boolean(status.identities),
    `identity=${status.identity}  userAvailable=${status.identities?.user?.available}  ` +
      `信封形态=${hasEnvelope ? '有 data（实现也能兼容）' : '无 data（与实现假设一致）'}`,
  )

  // 3. 正文经 stdin 完整落进飞书
  //
  // 这里要证明的是「正文没有经过 shell」——判据必须选**只有 shell 才会展开**的形态：
  // `$(whoami)` 与 `${HOME}` 若经过 shell 会被替换成实际值，而 Markdown 渲染不会动它们。
  // 刻意**不用** `` `id` `` / `*glob*` 当判据：那是合法的 Markdown 语义
  // （行内代码 / 强调），飞书把它们渲染成 <code> / <em> 是正确行为，不是内容被破坏。
  const marker = `STDIN-MARKER-${Date.now()}`
  const body = [
    '# 通道验证',
    '',
    `marker: ${marker}`,
    '',
    'shell 展开探针：$(whoami) ${HOME} $(echo x)',
    '',
    '| 列 A | 列 B |',
    '|---|---|',
    '| 1 | 2 |',
  ].join('\n')

  const created = parseCliJson((await execCapture(binPath, [
    'docs', '+create', '--doc-format', 'markdown', '--title', `通道验证 ${marker}`, '--content', '-',
  ], body)).stdout)

  const newToken = created.data?.document?.document_id ?? ''
  const createdUrl = created.data?.document?.url ?? ''
  check('3a. 正文经 stdin 建文档成功', created.ok === true && Boolean(newToken), `token=${newToken} url=${createdUrl}`)

  // 3b. 回读校验：marker 与元字符是否原样存下来了
  const fetched = parseCliJson((await execCapture(binPath, ['docs', '+fetch', '--doc', newToken], null, 30000)).stdout)
  const content = String(fetched.data?.document?.content ?? '')
  const markerIntact = content.includes(marker)
  // 判据：shell 展开形态是否原样保留（被展开过就说明正文经过了 shell）。
  const shellSafe = content.includes('$(whoami)') && content.includes('${HOME}') && content.includes('$(echo x)')
  check(
    '3b. 回读内容包含 marker，且 shell 展开形态原样保留（证明正文未经过 shell）',
    markerIntact && shellSafe,
    `marker 在文中=${markerIntact}  shell 展开形态原样=${shellSafe}`,
  )

  // 4. +update --doc <URL> 能否吃链接（而不是只吃 token）
  const marker2 = `URL-UPDATE-${Date.now()}`
  const body2 = `# 更新验证\n\nmarker2: ${marker2}\n`
  const updated = parseCliJson((await execCapture(binPath, [
    'docs', '+update', '--doc', createdUrl, '--command', 'overwrite', '--doc-format', 'markdown', '--content', '-',
  ], body2)).stdout)
  const fetched2 = parseCliJson((await execCapture(binPath, ['docs', '+fetch', '--doc', newToken], null, 30000)).stdout)
  const content2 = String(fetched2.data?.document?.content ?? '')
  check(
    '4. +update 能吃完整链接（--doc <url>），且内容已替换',
    updated.ok === true && updated.data?.result === 'success' && content2.includes(marker2),
    `result=${updated.data?.result} 新 marker 已生效=${content2.includes(marker2)}`,
  )

  // 5. bot 身份的归属实况（这是「用户打不开」的根因证据）
  const members = parseCliJson((await execCapture(binPath, ['drive', '+member-list', '--token', newToken, '--type', 'docx'], null, 30000)).stdout)
  const owners = (members.data?.items ?? []).map((item) => `${item.member_type}:${item.member_id}`)
  check(
    '5. bot 建出的文档 owner 是 appid（解释了「没有权限访问」）',
    owners.length > 0 && owners.every((item) => item.startsWith('appid:')),
    `成员=${JSON.stringify(owners)}`,
  )

  const failed = results.filter((item) => !item.ok)
  console.log(`\n=== 结果：${results.length - failed.length}/${results.length} 通过 ===`)

  // 顺手把本次验证建出来的文档记下来，方便用户手动清理（我们缺 drive:drive，删不掉）
  const notePath = path.join(os.tmpdir(), 'fg-feishu-verify-docs.txt')
  fs.appendFileSync(notePath, `${newToken}\t${createdUrl}\n`)
  console.log(`本次/历史验证文档已记入：${notePath}`)
  if (failed.length) process.exitCode = 1
}

main().catch((error) => {
  console.error('验证脚本异常：', error)
  process.exitCode = 1
})
