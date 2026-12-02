import type { Composer } from 'vue-i18n'
import { AgentErrors } from '@shared/agents/errors'

const UNSUPPORTED_PROTOCOL_PREFIX = 'agent.errors.unsupportedProtocol:'

/** 剥离 Electron IPC 等外层错误包装，提取真实错误信息 */
export function unwrapErrorMessage(message: string): string {
  const ipcMatch = message.match(
    /Error invoking remote method ['"][^'"]+['"]:\s*(?:Error:\s*)?(.+)$/i,
  )
  if (ipcMatch?.[1]) return ipcMatch[1].trim()

  const nestedMatch = message.match(/^Error:\s*(.+)$/i)
  if (nestedMatch?.[1]) return nestedMatch[1].trim()

  return message.trim()
}

/** 将主进程抛出的 i18n key 或 API 原始错误翻译为当前语言 */
export function translateError(
  composer: Pick<Composer, 't' | 'te'>,
  rawMessage: string,
) {
  const message = unwrapErrorMessage(rawMessage)

  if (message.startsWith(UNSUPPORTED_PROTOCOL_PREFIX)) {
    const protocol = message.slice(UNSUPPORTED_PROTOCOL_PREFIX.length)
    return composer.t('agent.errors.unsupportedProtocol', { protocol })
  }

  const toolFailedPrefix = 'agent.errors.toolFailed:'
  if (message.startsWith(toolFailedPrefix)) {
    const reason = message.slice(toolFailedPrefix.length)
    return composer.t('agent.errors.toolFailed', { reason })
  }

  const searchFailedPrefix = 'agent.errors.searchFailed:'
  if (message.startsWith(searchFailedPrefix)) {
    const status = message.slice(searchFailedPrefix.length)
    return composer.t('agent.errors.searchFailed', { status })
  }

  // 截图任务的「网关繁忙」把网关原文拼在错误码后面（含 request_id，便于排查）。
  // 这里按错误码前缀取出并翻译，避免整串 key 直接显示到浮层上。
  if (message.startsWith(`${AgentErrors.SCREENSHOT_MODEL_BUSY}:`)) {
    return composer.t(AgentErrors.SCREENSHOT_MODEL_BUSY)
  }

  // 主入口路径填错时，把用户填的那条路径回显出来，方便对照目录改正。
  if (message.startsWith(`${AgentErrors.SKILL_ENTRY_NOT_FOUND}:`)) {
    const path = message.slice(AgentErrors.SKILL_ENTRY_NOT_FOUND.length + 1).trim()
    return path
      ? composer.t(AgentErrors.SKILL_ENTRY_NOT_FOUND, { path })
      : composer.t(AgentErrors.SKILL_ENTRY_NOT_FOUND, { path: '' })
  }

  // 克隆失败时主进程会在 i18n key 后拼接原始错误详情，这里拆出来作为 reason 展示；
  // 其余带冒号后缀的错误（如目标目录非空）同样剥离路径后再翻译。
  for (const key of [
    AgentErrors.PROJECT_CLONE_FAILED,
    AgentErrors.PROJECT_CLONE_TARGET_NOT_EMPTY,
    AgentErrors.PROJECT_GIT_REMOTE_REQUIRED,
    // 配置 git（非仓库项目就地 init）失败时同样把 git 原始报错带出来。
    AgentErrors.PROJECT_GIT_INIT_FAILED,
    // 删除 git 配置（移除 .git）失败时同样把原始报错带出来。
    AgentErrors.PROJECT_GIT_REMOVE_FAILED,
    // 插件市场下载失败会把每个候选地址的真实失败原因拼在后面，便于用户排查网路 / 地址问题；
    // 拉取列表失败同理，把服务端 / 网络返回的原文带出来。
    AgentErrors.SKILL_DOWNLOAD_FAILED,
    AgentErrors.SKILL_MARKET_FETCH_FAILED,
    // 指令安装失败时把 npx / 安装器的真实报错带出来（末尾几行），否则用户只看到一句「安装失败」。
    AgentErrors.SKILL_COMMAND_INSTALL_FAILED,
    // 插件市场（MCP）拉列表失败同样把真实原因带出来。
    AgentErrors.MCP_MARKET_FETCH_FAILED,
  ]) {
    if (message.startsWith(`${key}:`)) {
      const reason = message.slice(key.length + 1).trim()
      return reason ? composer.t(key, { reason }) : composer.t(key)
    }
  }

  if (composer.te(message)) {
    return composer.t(message)
  }

  return message
}

/** 工具输出是否为百度搜索被拦截 */
export function isSearchBlockedToolOutput(rawOutput: string): boolean {
  return unwrapErrorMessage(rawOutput) === AgentErrors.SEARCH_BLOCKED
}

/** 翻译工具返回文本（含 Error: agent.errors.*） */
export function translateToolOutput(
  composer: Pick<Composer, 't' | 'te'>,
  rawOutput: string,
) {
  const trimmed = rawOutput.trim()
  if (/^Error:/i.test(trimmed)) {
    return translateError(composer, trimmed)
  }
  return trimmed
}

/** 会话标题：默认标题存 i18n key，展示时翻译 */
export function translateSessionTitle(
  composer: Pick<Composer, 't' | 'te'>,
  title: string,
) {
  return composer.te(title) ? composer.t(title) : title
}

/** 消息角色标签 */
export function translateRole(
  composer: Pick<Composer, 't' | 'te'>,
  role: string,
) {
  const key = `agent.roles.${role}`
  return composer.te(key) ? composer.t(key) : role
}
