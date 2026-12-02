import fs from 'node:fs'
import path from 'node:path'

const CONFIG_PATH =
  process.env.DEPLOY_CONFIG_PATH ||
  path.join(process.env.HOME, '.config/8-forge-ai/deploy.json')
const CONFIG_KEY = 'DEPLOY-CONFIG'

function readDeployConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`配置文件不存在: ${CONFIG_PATH}`)
  }

  const snippets = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
  const entry = snippets.find(item => item.article_name === CONFIG_KEY)

  if (!entry) {
    throw new Error(`未找到 ${CONFIG_KEY} 配置项`)
  }

  const content = JSON.parse(entry.article_content)
  const { aliIp, EcsPassword: password } = content

  if (!aliIp) {
    throw new Error(`${CONFIG_KEY} 中缺少 aliIp`)
  }

  if (!password) {
    throw new Error(`${CONFIG_KEY} 中缺少 EcsPassword`)
  }

  return { aliIp, password }
}

export {
  CONFIG_PATH,
  CONFIG_KEY,
  readDeployConfig,
}
