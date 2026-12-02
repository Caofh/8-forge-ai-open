export const AgentErrors = {
  SESSION_NOT_FOUND: 'agent.errors.sessionNotFound',
  SESSION_TITLE_EMPTY: 'agent.errors.sessionTitleEmpty',
  MESSAGE_EMPTY: 'agent.errors.messageEmpty',
  EMPTY_RESPONSE: 'agent.errors.emptyResponse',
  BASE_URL_REQUIRED: 'agent.errors.baseUrlRequired',
  API_KEY_REQUIRED: 'agent.errors.apiKeyRequired',
  MODEL_ID_REQUIRED: 'agent.errors.modelIdRequired',
  NO_ACTIVE_MODEL: 'agent.errors.noActiveModel',
  NO_GIT_CHANGES: 'agent.errors.noGitChanges',
  MODEL_NOT_FOUND: 'agent.errors.modelNotFound',
  UNSUPPORTED_PROTOCOL: 'agent.errors.unsupportedProtocol',
  ABORTED: 'agent.errors.aborted',
  MODEL_TURN_TIMEOUT: 'agent.errors.modelTurnTimeout',
  COMMAND_EMPTY: 'agent.errors.commandEmpty',
  TERMINAL_MAC_ONLY: 'agent.errors.terminalMacOnly',
  TOOL_FAILED: 'agent.errors.toolFailed',
  SEARCH_QUERY_EMPTY: 'agent.errors.searchQueryEmpty',
  SEARCH_BLOCKED: 'agent.errors.searchBlocked',
  SEARCH_FAILED: 'agent.errors.searchFailed',
  SEARCH_NO_RESULTS: 'agent.errors.searchNoResults',
  ATTACHMENT_TOO_MANY: 'agent.errors.attachmentTooMany',
  ATTACHMENT_TOO_LARGE: 'agent.errors.attachmentTooLarge',
  ATTACHMENT_TYPE_UNSUPPORTED: 'agent.errors.attachmentTypeUnsupported',
  PROJECT_NOT_FOUND: 'agent.errors.projectNotFound',
  PROJECT_NAME_EMPTY: 'agent.errors.projectNameEmpty',
  PROJECT_GROUP_NOT_FOUND: 'agent.errors.projectGroupNotFound',
  PROJECT_GROUP_NAME_EMPTY: 'agent.errors.projectGroupNameEmpty',
  PROJECT_GROUP_NOT_EMPTY: 'agent.errors.projectGroupNotEmpty',
  PROJECT_ROOT_REQUIRED: 'agent.errors.projectRootRequired',
  PROJECT_ROOT_INVALID: 'agent.errors.projectRootInvalid',
  PROJECT_CLONE_URL_REQUIRED: 'agent.errors.projectCloneUrlRequired',
  PROJECT_CLONE_URL_INVALID: 'agent.errors.projectCloneUrlInvalid',
  PROJECT_CLONE_TARGET_REQUIRED: 'agent.errors.projectCloneTargetRequired',
  PROJECT_CLONE_TARGET_NOT_EMPTY: 'agent.errors.projectCloneTargetNotEmpty',
  PROJECT_CLONE_FAILED: 'agent.errors.projectCloneFailed',
  PROJECT_GIT_REMOTE_REQUIRED: 'agent.errors.projectGitRemoteRequired',
  /** 把非 Git 项目就地初始化为仓库失败（git init / 配置 remote 失败） */
  PROJECT_GIT_INIT_FAILED: 'agent.errors.projectGitInitFailed',
  PROJECT_GIT_INIT_URL_REQUIRED: 'agent.errors.projectGitInitUrlRequired',
  PROJECT_GIT_INIT_URL_INVALID: 'agent.errors.projectGitInitUrlInvalid',
  /** 删除项目 git 配置（移除 .git）失败（权限 / 文件被占用等） */
  PROJECT_GIT_REMOVE_FAILED: 'agent.errors.projectGitRemoveFailed',
  /** 项目目录不是 Git 仓库，没有可删除的 git 配置 */
  PROJECT_GIT_REMOVE_NOT_REPO: 'agent.errors.projectGitRemoveNotRepo',
  PROJECT_LAST_ONE: 'agent.errors.projectLastOne',
  SCREENSHOT_FAILED: 'agent.errors.screenshotFailed',
  SCREENSHOT_CANCELLED: 'agent.errors.screenshotCancelled',
  SCREENSHOT_EMPTY_RESULT: 'agent.errors.screenshotEmptyResult',
  SCREENSHOT_NO_SELECTION: 'agent.errors.screenshotNoSelection',
  SCREENSHOT_MODEL_BUSY: 'agent.errors.screenshotModelBusy',
  SCREENSHOT_MODEL_TIMEOUT: 'agent.errors.screenshotModelTimeout',
  SKILL_ID_INVALID: 'agent.errors.skillIdInvalid',
  SKILL_ALREADY_EXISTS: 'agent.errors.skillAlreadyExists',
  SKILL_NOT_FOUND: 'agent.errors.skillNotFound',
  /** 主入口路径填写的文件在 skill 目录内不存在（key 后会拼上填写的那条路径） */
  SKILL_ENTRY_NOT_FOUND: 'agent.errors.skillEntryNotFound',
  /** 插件市场：下载 skill 包失败（key 后会拼上每个候选地址的真实失败原因） */
  SKILL_DOWNLOAD_FAILED: 'agent.errors.skillDownloadFailed',
  /** 插件市场：包内没有 SKILL.md */
  SKILL_PACKAGE_INVALID: 'agent.errors.skillPackageInvalid',
  /** 插件市场：指令安装失败（key 后会拼上真实原因，如 npx 报错 / 装完没有目录） */
  SKILL_COMMAND_INSTALL_FAILED: 'agent.errors.skillCommandInstallFailed',
  /** 插件市场：目录里没有这个 id */
  SKILL_MARKET_ITEM_NOT_FOUND: 'agent.errors.skillMarketItemNotFound',
  /** 插件市场：拉取线上技能目录失败（key 后会拼上真实原因） */
  SKILL_MARKET_FETCH_FAILED: 'agent.errors.skillMarketFetchFailed',
  /** 插件市场：卸载时本地目录没删掉（权限 / 被占用） */
  SKILL_UNINSTALL_FAILED: 'agent.errors.skillUninstallFailed',
  /** 插件市场（MCP）：目录里没有这个 id */
  MCP_MARKET_ITEM_NOT_FOUND: 'agent.errors.mcpMarketItemNotFound',
  /** 插件市场（MCP）：拉取线上 MCP 目录失败（key 后会拼上真实原因） */
  MCP_MARKET_FETCH_FAILED: 'agent.errors.mcpMarketFetchFailed',
  /** 插件市场（MCP）：这个 key 与系统内置 MCP 同名，不允许通过市场安装 */
  MCP_MARKET_ID_RESERVED: 'agent.errors.mcpMarketIdReserved',
  /** 插件市场（MCP）：本地没有这个服务，无法删除 */
  MCP_MARKET_NOT_INSTALLED: 'agent.errors.mcpMarketNotInstalled',
} as const
