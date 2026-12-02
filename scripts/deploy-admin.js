#!/usr/bin/env node

/**
 * 把管理后台的构建产物上传到服务器静态目录。
 *
 * 用法：
 *   node scripts/deploy-admin.js                        # 默认 dist -> /data/web/pro/8-forge-ai-admin
 *   node scripts/deploy-admin.js --build                # 先构建再上传
 *   node scripts/deploy-admin.js --remote /data/web/pro/xxx
 *
 * 服务器地址与密码复用统一部署配置（本地配置文件里的 host / password 字段），
 * 不再单独维护一套账号。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { readDeployConfig, CONFIG_PATH, CONFIG_KEY } from './read-deploy-config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
const ADMIN_DIR = path.join(ROOT_DIR, 'web-admin')
const DEFAULT_REMOTE = '/data/web/pro/8-forge-ai-admin'
/** 站点上的访问子路径，必须和 nginx 的 location 以及构建时的 VITE_PUBLIC_PATH 一致 */
const DEFAULT_PUBLIC_PATH = '/8ForgeAiAdmin/'

function parseArgs(argv) {
  const args = { build: false, remote: DEFAULT_REMOTE, publicPath: DEFAULT_PUBLIC_PATH }
  for (let i = 0; i < argv.length; i += 1) {
    const current = argv[i]
    if (current === '--build') args.build = true
    else if (current === '--remote') args.remote = argv[++i] || DEFAULT_REMOTE
    else if (current === '--public-path') args.publicPath = argv[++i] || DEFAULT_PUBLIC_PATH
  }
  return args
}

/**
 * 校验产物里的静态资源引用前缀。
 *
 * 这是「部署后线上资源 404」的唯一根因防线：vite 的 base 只影响 index.html 里
 * js/css 的引用路径，忘了设 base 时 index.html 照样能打开，只是资源全打到了域名根目录。
 * 所以上传前直接把 dist/index.html 读出来检查，前缀不对就中止，绝不推上去。
 */
function assertAssetBase(distDir, publicPath) {
  const indexPath = path.join(distDir, 'index.html')
  if (!fs.existsSync(indexPath)) {
    throw new Error(`产物缺少 index.html: ${indexPath}`)
  }

  const html = fs.readFileSync(indexPath, 'utf8')
  const expected = publicPath.replace(/\/+$/, '')
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map(match => match[1])
    .filter(url => url.includes('/assets/'))

  if (refs.length === 0) {
    throw new Error('产物 index.html 里没有找到 /assets/ 引用，构建可能不完整')
  }

  const bad = refs.filter(url => !url.startsWith(`${expected}/`))

  if (bad.length > 0) {
    throw new Error(
      [
        '构建产物的资源前缀与部署路径不一致，上传后静态资源会 404：',
        `  期望前缀: ${expected}/`,
        ...bad.map(url => `  实际引用: ${url}`),
        '',
        '原因：构建时的 VITE_PUBLIC_PATH 没设成部署子路径。',
        `修法：设置 VITE_PUBLIC_PATH=${publicPath} 后重新构建（web-admin/.env.production）`,
      ].join('\n'),
    )
  }

  console.log(`[校验通过] 资源前缀 ${expected}/ （共 ${refs.length} 个引用）`)
}

/** 读取 web-admin/.env.production 里的 VITE_PUBLIC_PATH，仅用于构建前的提示 */
function readExpectedPublicPath() {
  const envPath = path.join(ADMIN_DIR, '.env.production')
  if (!fs.existsSync(envPath)) return null

  const text = fs.readFileSync(envPath, 'utf8')
  const matched = text.match(/^\s*VITE_PUBLIC_PATH\s*=\s*(.+)\s*$/m)
  return matched ? matched[1].trim() : null
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    stdio: 'inherit',
    cwd: ROOT_DIR,
    ...options,
  })
  if (result.status !== 0) {
    throw new Error(`命令执行失败: ${command} ${commandArgs.join(' ')}`)
  }
}

const args = parseArgs(process.argv.slice(2))

try {
  const envPublicPath = readExpectedPublicPath()

  if (envPublicPath && envPublicPath.replace(/\/+$/, '') !== args.publicPath.replace(/\/+$/, '')) {
    console.warn(
      `[提示] web-admin/.env.production 的 VITE_PUBLIC_PATH=${envPublicPath}，` +
        `而本次部署路径是 ${args.publicPath}，两者不一致时产物会 404。`,
    )
  }

  if (args.build) {
    console.log('[1/3] 构建管理后台...')
    run('pnpm', ['--dir', ADMIN_DIR, 'build'])
  } else {
    console.log('[1/3] 跳过构建（未传 --build），直接上传现有 dist')

    const check = spawnSync('test', ['-d', path.join(ADMIN_DIR, 'dist')])
    if (check.status !== 0) {
      throw new Error('web-admin/dist 不存在，请先运行 pnpm build:admin 或加上 --build')
    }
  }

  const local = path.join(ADMIN_DIR, 'dist')

  console.log('[2/3] 校验产物资源前缀...')
  assertAssetBase(local, args.publicPath)

  const { aliIp, password } = readDeployConfig()
  const remote = `root@${aliIp}:${args.remote}`

  console.log(`[3/3] 上传 ${local} -> ${remote}`)
  run('expect', [path.join(__dirname, 'scp-upload.exp')], {
    env: {
      ...process.env,
      SCP_PASSWORD: password,
      SCP_LOCAL: local,
      SCP_REMOTE: remote,
    },
  })

  console.log('')
  console.log('✅ 管理后台上传完成')
  console.log(`   远端目录: ${args.remote}（账号来自 ${CONFIG_PATH} 的 ${CONFIG_KEY}）`)
  console.log(`   访问地址: ${process.env.FORGE_SERVICE_ORIGIN || 'https://your-domain.example.com'}${args.publicPath}`)
  console.log('   注意: Nginx 需要配 try_files $uri $uri/ ' + args.publicPath + 'index.html; 以支持 history 模式')
} catch (error) {
  console.error(error.message || error)
  process.exit(1)
}
