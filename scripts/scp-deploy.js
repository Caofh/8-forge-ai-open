#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url));

import { readDeployConfig, CONFIG_PATH, CONFIG_KEY } from './read-deploy-config.js'

function usage() {
  console.error('用法: node scripts/scp-deploy.js <local-path> <remote-path>')
  console.error('示例: node scripts/scp-deploy.js dist /var/www/my-app')
  console.error('')
  console.error(`部署账号从 ${CONFIG_PATH} 的 ${CONFIG_KEY} 读取 aliIp / EcsPassword`)
  process.exit(1)
}

const local = process.argv[2]
const remotePath = process.argv[3]

if (!local || !remotePath) {
  usage()
}

try {
  const { aliIp, password } = readDeployConfig()
  const remote = `root@${aliIp}:${remotePath}`

  console.log(`SCP 上传: ${local} -> ${remote}`)

  const result = spawnSync('expect', [path.join(__dirname, 'scp-upload.exp')], {
    stdio: 'inherit',
    env: {
      ...process.env,
      SCP_PASSWORD: password,
      SCP_LOCAL: local,
      SCP_REMOTE: remote,
    },
  })

  if (result.status !== 0) {
    throw new Error('SCP 部署失败')
  }

  console.log('SCP 上传完成')
} catch (error) {
  console.error(error.message || error)
  process.exit(1)
}
