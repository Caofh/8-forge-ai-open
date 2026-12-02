/**
 * 线上服务地址的**唯一出口**。
 *
 * 为什么要有这个文件：此前每个模块各自把 `https://<你的域名>/api_2020/...` 写死在
 * 自己的常量里（插件市场、技能市场、文档分享、图片上传、工作流分享、官方音乐、
 * 自动更新…），一共二十多处。开源之后，任何想自建后端的人都得挨个文件去改，
 * 漏一处就会出现「一半请求打到别人的服务器」的情况。
 *
 * 用法（优先级从高到低）：
 *
 *   1. 环境变量 —— 主进程启动前 export 即可，改完不必重新编译常量：
 *        FORGE_SERVICE_ORIGIN=https://api.your-domain.com
 *        FORGE_SOFTWARE_ORIGIN=https://cdn.your-domain.com
 *      （单项覆盖见下面每个导出的 *_ENV 常量，例如 FORGE_MCP_MARKET_API 只改那一个地址）
 *
 *   2. 本文件的 `DEFAULT_*` 常量 —— 只改一次，全仓生效。
 *
 * 兜底值是 `example.com` 占位域名：开源版的默认状态是**不指向任何真实服务器**，
 * 而不是偷偷指向作者的私有服务器。谁要用，谁自己配。
 *
 * 注意：这个文件同时被主进程（electron/）、渲染层（src/）和 shared/ 引用，
 * 所以不能直接用 `process.env`（渲染层里没有 process），必须走下面的 readEnv。
 */

/**
 * 读取一个环境变量，主进程与渲染层都能安全调用。
 *
 * 渲染层（Vite）里 `process` 可能完全不存在，`import.meta.env` 又拿不到运行时
 * 注入的变量，所以这里统一做「有就取、没有就空串」，任何异常都退化成空串，
 * 绝不因为读不到变量而让整个模块在 import 阶段就抛。
 */
function readEnv(key: string): string {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    const value = env?.[key]
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
}

/** 主站根地址（接口、落地页、安装脚本、自动更新都挂在它下面）。 */
export const SERVICE_ORIGIN = readEnv('FORGE_SERVICE_ORIGIN') || 'https://your-domain.example.com'

/** 静态资源 / CDN 根地址（官方音乐、安装包分发等）。 */
export const SOFTWARE_ORIGIN = readEnv('FORGE_SOFTWARE_ORIGIN') || 'https://cdn.your-domain.example.com'

/** 业务接口根地址。 */
export const API_BASE = readEnv('FORGE_API_BASE') || `${SERVICE_ORIGIN}/api_2020`

/** 分享落地页（Markdown 渲染页）。 */
export const RENDER_MD_BASE_URL = readEnv('FORGE_RENDER_MD_BASE_URL') || `${SERVICE_ORIGIN}/renderMd`

/** 产品介绍 / 下载页。 */
export const INTRODUCTION_URL = readEnv('FORGE_INTRODUCTION_URL') || `${SERVICE_ORIGIN}/introduction`

/** 各业务模块接口地址（每项都允许用环境变量单独覆盖，便于只替换某一个后端）。 */
export const MCP_MARKET_API = readEnv('FORGE_MCP_MARKET_API') || `${API_BASE}/mcpMarket`

export const SKILL_MARKET_API = readEnv('FORGE_SKILL_MARKET_API') || `${API_BASE}/skillMarket`

export const MD_DOCUMENT_API = readEnv('FORGE_MD_DOCUMENT_API') || `${API_BASE}/mdDocument`

export const MD_DOCUMENT_GET_API = readEnv('FORGE_MD_DOCUMENT_GET_API') || `${MD_DOCUMENT_API}/get`

export const IMAGE_UPLOAD_API = readEnv('FORGE_IMAGE_UPLOAD_API') || `${API_BASE}/common/uploadImg`

export const MUSIC_API = readEnv('FORGE_MUSIC_API') || `${API_BASE}/music`

export const WORKFLOW_SHARE_API = readEnv('FORGE_WORKFLOW_SHARE_API') || `${API_BASE}/workflowShare`

/** 自动更新：版本清单地址与一键安装脚本地址。 */
export const UPDATE_INFO_URL =
  readEnv('FORGE_UPDATE_INFO_URL') || `${SERVICE_ORIGIN}/resource/updates/update-info-latest.json`

export const INSTALL_SCRIPT_URL = readEnv('FORGE_INSTALL_SCRIPT_URL') || `${SERVICE_ORIGIN}/sh/init.sh`

/** 安装脚本的一行命令形式（自动更新弹窗里直接给用户复制）。 */
export const INSTALL_SCRIPT_COMMAND = `curl -fsSL ${INSTALL_SCRIPT_URL} | bash`

/** 环境 / 软件清单（「环境·软件」面板的两份 JSON）。 */
export const DEV_ENV_LIST_URL = readEnv('FORGE_DEV_ENV_LIST_URL') || `${SERVICE_ORIGIN}/staticJson/dev-env-list.json`

export const SOFTWARE_LIST_URL =
  readEnv('FORGE_SOFTWARE_LIST_URL') || `${SERVICE_ORIGIN}/staticJson/software-list.json`

/** 静态资源目录前缀（skills 包、安装包等）。 */
export const RESOURCE_BASE_URL = readEnv('FORGE_RESOURCE_BASE_URL') || `${SERVICE_ORIGIN}/resource`

/** 官方推荐音乐的地址前缀：`<MUSIC_FILE_BASE_URL>/<文件名>`。 */
export const MUSIC_FILE_BASE_URL = readEnv('FORGE_MUSIC_FILE_BASE_URL') || `${SOFTWARE_ORIGIN}/music`

/** 把音乐文件名拼成完整直链（默认曲目列表用）。 */
export function musicFileUrl(filename: string): string {
  return `${MUSIC_FILE_BASE_URL.replace(/\/+$/, '')}/${filename.replace(/^\/+/, '')}`
}
