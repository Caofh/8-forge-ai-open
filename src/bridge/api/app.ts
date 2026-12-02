import { bridgeClient } from '../client'
import type {
  AppBrowserOpenNewTabPayload,
  AppOpenTempInstanceResult,
  AppSystemNotificationClickPayload,
  AppSystemNotificationPayload,
  AppSystemNotificationPermissionResult,
  AppSystemNotificationPrimePayload,
  AppSystemNotificationSettingsOpenResult,
  AppUpdateInstallProgress,
  AppPlatformCapabilities,
  AppWindowFullScreenChangePayload,
  EnvDependencyCheckProgress,
  EnvDependencyCheckResult,
  EnvDependencyKey,
  LocalEnvironmentScanResult,
  LocalInstalledAppsResult,
} from '@shared/bridge/ipc'

export const appApi = {
  getVersion() {
    return bridgeClient.invoke('bridge:get-app-version')
  },

  /**
   * 平台能力快照。渲染层据此隐藏当前平台未实现的入口
   * （截图 / 划词翻译 / SourceTree / 自更新 / 环境一键安装）。
   */
  getPlatformCapabilities(): Promise<AppPlatformCapabilities> {
    return bridgeClient.invoke('bridge:get-platform-capabilities')
  },

  checkUpdate() {
    return bridgeClient.invoke('bridge:check-update')
  },

  installUpdate() {
    return bridgeClient.invoke('bridge:install-update')
  },

  onUpdateInstallProgress(callback: (payload: AppUpdateInstallProgress) => void) {
    return bridgeClient.on('bridge:update-install-progress', callback)
  },

  restartApp() {
    return bridgeClient.invoke('bridge:restart-app')
  },

  showSystemNotification(payload: AppSystemNotificationPayload) {
    return bridgeClient.invoke('bridge:show-system-notification', payload)
  },

  getSystemNotificationPermission(): Promise<AppSystemNotificationPermissionResult> {
    return bridgeClient.invoke('bridge:get-system-notification-permission')
  },

  /**
   * 首次注册系统通知：新电脑（系统通知设置里还没有本 App）时先投递一次，
   * 让 8-forge-ai 注册进 macOS 通知中心的应用列表，用户才能在系统设置里看到并开启。
   */
  primeSystemNotification(payload: AppSystemNotificationPrimePayload) {
    return bridgeClient.invoke('bridge:prime-system-notification', payload)
  },

  openSystemNotificationSettings(): Promise<AppSystemNotificationSettingsOpenResult> {
    return bridgeClient.invoke('bridge:open-system-notification-settings')
  },
  
  openTerminalCommand(payload: { command: string; title?: string }) {
    return bridgeClient.invoke('bridge:open-terminal-command', payload)
  },

  /** 打开 CLI 历史记录查看器（主进程 spawn `npx -y claudecode-history-viewer`）。 */
  openCliHistoryViewer(payload?: { cwd?: string; language?: 'zh' | 'en' }) {
    return bridgeClient.invoke('bridge:open-cli-history-viewer', payload)
  },

  /**
   * 检测环境依赖。
   * force=true 时跳过 1 天检测缓存强制重新检测，用于用户安装完依赖后刷新状态。
   */
  checkEnvDependencies(payload?: { force?: boolean }): Promise<EnvDependencyCheckResult> {
    return bridgeClient.invoke('bridge:check-env-dependencies', payload)
  },

  /** 订阅环境依赖检测的实时进度（启动蒙层展示校验阶段文案与进度）。 */
  onEnvDependencyCheckProgress(callback: (payload: EnvDependencyCheckProgress) => void) {
    return bridgeClient.on('bridge:env-dependency-check-progress', callback)
  },

  installEnvDependency(key: EnvDependencyKey): Promise<{ ok: boolean; error?: string }> {
    return bridgeClient.invoke('bridge:install-env-dependency', key)
  },

  /** 扫描本机已安装的开发环境（Node / nvm / nrm / Homebrew / 全局 Node 包）。 */
  scanLocalEnvironment(payload?: { force?: boolean }): Promise<LocalEnvironmentScanResult> {
    return bridgeClient.invoke('bridge:scan-local-environment', payload)
  },

  /** 扫描本机已安装的 macOS 应用（.app）。 */
  scanLocalApps(payload?: { force?: boolean }): Promise<LocalInstalledAppsResult> {
    return bridgeClient.invoke('bridge:scan-local-apps', payload)
  },

  /** 在 Finder 中显示任意本地路径（「本机已安装软件」卡片用）。 */
  revealInFinder(payload: { path: string }) {
    return bridgeClient.invoke('bridge:reveal-in-finder', payload)
  },

  /** 用系统默认方式打开本地路径（.app 属于目录，不能用 openWithDefaultApp）。 */
  openLocalPath(payload: { path: string }) {
    return bridgeClient.invoke('bridge:open-local-path', payload)
  },

  onSystemNotificationClicked(callback: (payload: AppSystemNotificationClickPayload) => void) {
    return bridgeClient.on('bridge:system-notification-clicked', callback)
  },

  /**
   * 主进程在「要推送通知但权限未开启」时推送的事件，渲染层收到后弹权限引导弹窗。
   * 与 showSystemNotification 同属通知收敛链路，权限判断只在主进程做一次。
   */
  onSystemNotificationPermissionRequired(callback: () => void) {
    return bridgeClient.on('bridge:system-notification-permission-required', callback)
  },

  openNewWindow() {
    return bridgeClient.invoke('bridge:open-new-window')
  },

  openTempInstance(options?: { gitTreeOnly?: boolean; documentOnly?: boolean }): Promise<AppOpenTempInstanceResult> {
    return bridgeClient.invoke('bridge:open-temp-instance', options)
  },

  isTempInstance(): Promise<boolean> {
    return bridgeClient.invoke('bridge:is-temp-instance')
  },

  getWindowMeta() {
    return bridgeClient.invoke('bridge:get-window-meta')
  },

  onWindowFullScreenChanged(callback: (payload: AppWindowFullScreenChangePayload) => void) {
    return bridgeClient.on('bridge:window-full-screen-changed', callback)
  },

  onConfirmCloseWithAgentBusy(callback: () => void) {
    return bridgeClient.on('bridge:confirm-close-with-agent-busy', callback)
  },

  onBrowserOpenNewTab(callback: (payload: AppBrowserOpenNewTabPayload) => void) {
    return bridgeClient.on('bridge:browser-open-new-tab', callback)
  },

  openExternal(url: string) {
    return bridgeClient.invoke('bridge:open-external', url)
  },

  openProjectPath(payload: { path: string; app: 'vscode' | 'cursor' | 'finder' | 'terminal' | 'iterm' | 'xcode' | 'sourcetree' }) {
    return bridgeClient.invoke('bridge:open-project-path', payload)
  },

  checkProjectCodegraph(rootPath: string) {
    return bridgeClient.invoke('bridge:check-project-codegraph', rootPath)
  },

  /** 判断项目路径当前是否存在且为目录 */
  projectPathExists(rootPath: string) {
    return bridgeClient.invoke('bridge:project-path-exists', rootPath)
  },

  generateProjectCodegraph(rootPath: string) {
    return bridgeClient.invoke('bridge:generate-project-codegraph', rootPath)
  },

  syncProjectCodegraph(rootPath: string) {
    return bridgeClient.invoke('bridge:sync-project-codegraph', rootPath)
  },

  /** 取消指定项目进行中的双知识图谱任务；没有进行中的任务时返回 false */
  cancelProjectCodegraph(rootPath: string) {
    return bridgeClient.invoke('bridge:cancel-project-codegraph', rootPath)
  },

  openFilePath(payload: { rootPath: string; filePath: string; app: 'vscode' | 'cursor' | 'xcode' | 'textedit' }) {
    return bridgeClient.invoke('bridge:open-file-path', payload)
  },

  openHtmlFile(payload: { rootPath?: string; filePath?: string; name?: string }) {
    return bridgeClient.invoke('bridge:open-html-file', payload)
  },

  openFileAtLine(payload: { rootPath: string; filePath: string; line: number; app: 'vscode' | 'cursor' }) {
    return bridgeClient.invoke('bridge:open-file-at-line', payload)
  },

  resolveSelectionFile(payload: { rootPath: string; selection: string }) {
    return bridgeClient.invoke('bridge:resolve-selection-file', payload)
  },

  revealFileInFinder(payload: { rootPath: string; filePath: string }) {
    return bridgeClient.invoke('bridge:reveal-file-in-finder', payload)
  },

  /** 用系统默认程序打开本地文件（文档助手附件预览用） */
  openWithDefaultApp(payload: { filePath: string }) {
    return bridgeClient.invoke('bridge:open-with-default-app', payload)
  },

  saveFile(payload: { name: string; mimeType: string; data: string }) {
    return bridgeClient.invoke('bridge:save-file', payload)
  },

  copyImage(payload: { mimeType: string; data: string }) {
    return bridgeClient.invoke('bridge:copy-image', payload)
  },

  copyText(text: string) {
    return bridgeClient.invoke('bridge:copy-text', text)
  },

  saveMarkdownImage(payload: { name?: string; mimeType: string; data: string }) {
    return bridgeClient.invoke('bridge:save-markdown-image', payload)
  },

  /** 保存文档正文粘贴 / 拖入的图片（落 ~/document-images，返回 forge-document-image:// URL） */
  saveDocumentImage(payload: { name?: string; mimeType: string; data: string }) {
    return bridgeClient.invoke('bridge:save-document-image', payload)
  },

  pickDirectory(defaultPath?: string) {
    return bridgeClient.invoke('bridge:pick-directory', defaultPath)
  },

  pickFile(options?: { defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }) {
    return bridgeClient.invoke('bridge:pick-file', options)
  },

  listWorkspaceDirectory(payload: { rootPath: string; relativePath?: string }) {
    return bridgeClient.invoke('bridge:list-workspace-directory', payload)
  },

  readWorkspaceFileAttachment(payload: { rootPath: string; relativePath: string }) {
    return bridgeClient.invoke('bridge:read-workspace-file-attachment', payload)
  },

  readWorkspaceFileText(payload: { rootPath: string; relativePath: string }) {
    return bridgeClient.invoke('bridge:read-workspace-file-text', payload)
  },

  writeWorkspaceFileText(payload: { rootPath: string; relativePath: string; content: string }) {
    return bridgeClient.invoke('bridge:write-workspace-file-text', payload)
  },

  toggleWindowFullScreen() {
    return bridgeClient.invoke('bridge:toggle-window-full-screen')
  },

  toggleWindowMaximize() {
    return bridgeClient.invoke('bridge:toggle-window-maximize')
  },

  resetWindowSize() {
    return bridgeClient.invoke('bridge:reset-window-size')
  },

  minimizeWindow() {
    return bridgeClient.invoke('bridge:minimize-window')
  },

  closeWindow() {
    return bridgeClient.invoke('bridge:close-window')
  },

  forceCloseWindow() {
    return bridgeClient.invoke('bridge:force-close-window')
  },
}
