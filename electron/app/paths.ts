import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'

export const APP_DIR_NAME = '8-forge-ai'
export const DEV_APP_DIR_NAME = '8-forge-ai-dev'

/** 临时实例（从主实例“打开新窗口”新起的独立进程）相关环境变量 */
export const TEMP_INSTANCE_ENV = '8_FORGE_TEMP_INSTANCE'
export const TEMP_DIR_ENV = '8_FORGE_TEMP_DIR'
/** 标记临时实例为“git-tree 独享”：默认进入 git-tree 模块，其余模块入口隐藏 */
export const GIT_TREE_ONLY_ENV = '8_FORGE_GIT_TREE_ONLY'
/** 标记临时实例为“文档独享”：默认进入文档模块，其余模块入口隐藏 */
export const DOCUMENT_ONLY_ENV = '8_FORGE_DOCUMENT_ONLY'
/** 独立文档窗口复用的文档库目录（指回主实例的 agents/sql-DB），保证两个进程共享同一份文档数据 */
export const DOCUMENTS_DIR_ENV = '8_FORGE_DOCUMENTS_DIR'
/**
 * 独立文档窗口复用的「文档图片」目录（指回主实例的 document-images）。
 *
 * 与 `DOCUMENTS_DIR_ENV` 同一个理由，缺了它会出现「正文在、图没了」：
 * 独立文档窗口是临时实例，数据根目录落在系统临时目录、关闭时整个删掉；
 * 而它写的是**主实例的**文档库。若图片按临时目录落盘，
 * 一旦那个窗口关闭，主实例里的正文就会留下一堆指向已删文件的破图。
 */
export const DOCUMENT_IMAGES_DIR_ENV = '8_FORGE_DOCUMENT_IMAGES_DIR'
/**
 * 独立文档窗口「只读」复用的主实例会话库路径（指向主实例 agents/sql-DB/sessions.sqlite）。
 *
 * 与上面两个目录型覆盖不同，这里传的是**文件**，且只用于读：
 * 文档助手引用 agent 会话时，需要列出「项目 → 会话」，这些数据在主实例的会话库里。
 * 独立文档窗口是临时实例，数据根目录落在系统临时目录 —— 不指过来它看到的就是一份空库，
 * 于是菜单里永远显示「这个项目里还没有带内容的会话」。
 *
 * 为什么只读而不是像文档库那样直接读写：会话的写入方是 Ai-agent 主实例，
 * 文档窗口只「挑一段历史当参考」，没有任何写会话的入口。多一个写方只会带来
 * 「两边各写一半」的风险，而这份 20G 级库本来也只有一个写入者。
 */
export const SHARED_SESSIONS_DB_ENV = '8_FORGE_SHARED_SESSIONS_DB'
/** 临时实例数据目录前缀，位于系统临时目录下 */
const TEMP_DIR_PREFIX = `${APP_DIR_NAME}-temp-`

/** 当前进程是否为临时实例：由父进程通过环境变量标记 */
export function isTempInstance(): boolean {
  return (process.env[TEMP_INSTANCE_ENV] || '').trim() === '1'
}

/** 当前进程是否为“git-tree 独享”临时实例：默认进入 git-tree 模块，隐藏其余模块 */
export function isGitTreeOnly(): boolean {
  return (process.env[GIT_TREE_ONLY_ENV] || '').trim() === '1'
}

/** 当前进程是否为“文档独享”临时实例：默认进入文档模块，隐藏其余模块 */
export function isDocumentOnly(): boolean {
  return (process.env[DOCUMENT_ONLY_ENV] || '').trim() === '1'
}

/**
 * 当前进程是否为「单模块独立实例」——顶部 G 图标拉起的 git-tree 独享实例，
 * 或顶部 D 图标拉起的文档独享实例。
 *
 * ── 为什么单拎出这一个判据 ──────────────────────────────────────────────
 * 这两类实例只跑一个模块（git-tree / 文档），它们在功能上不包含「截图翻译」与
 * 「划词翻译」：那两个功能的产物（译文小卡片）是会话区的东西，而这两类窗口里
 * 根本没有 AgentPanel。
 *
 * 更关键的是：它们**不该再注册一遍全局快捷键**。`globalShortcut` 是进程级注册，
 * 但系统会把同一次按键广播给**所有**注册了该加速键的进程。实测（两个最小 Electron
 * 进程，都用 `globalShortcut.register('CommandOrControl+Shift+S')` 注册）：
 *
 *   进程 A 注册 → true；进程 B 也注册 → true（不报冲突）
 *   按一次 ⌘⇧S  → A、B 的回调**都**执行
 *   按一次 ⌥F    → A、B 的回调**都**执行
 *
 * 也就是说：打开独立 git-tree / 文档窗口之后再按 ⌘⇧S，会同时拉起两条截图链路
 * （两个 `screencapture -i` 抢同一块屏、叠出两个面板），⌥F 同理。
 * 因此单模块实例必须整体禁用这两个功能（不注册快捷键 + IPC 入口直接返回），
 * 让它们只由主实例提供。
 */
export function isSingleModuleInstance(): boolean {
  return isGitTreeOnly() || isDocumentOnly()
}

let resolvedTempDataDir: string | null = null

/** 临时实例从主实例复制过来的默认配置文件（位于主实例 agents 目录下）。 */
const DEFAULT_CONFIG_FILES = ['config.json', 'workspace.json']

/**
 * 从主实例的 agents 目录复制默认配置文件到临时目录（作为临时实例的初始配置）。
 * 仅当当前进程不是临时实例时执行——即只在主实例创建临时目录时复制。
 * 源文件缺失时静默跳过，不因此导致创建失败。
 */
function copyDefaultConfigFiles(tempDir: string): void {
  if (isTempInstance()) return
  try {
    const sourceAgentsDir = path.join(getAppRootDir(), 'agents')
    const targetAgentsDir = path.join(tempDir, 'agents')
    fs.mkdirSync(targetAgentsDir, { recursive: true })
    for (const file of DEFAULT_CONFIG_FILES) {
      const src = path.join(sourceAgentsDir, file)
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(targetAgentsDir, file))
      }
    }
  } catch (error) {
    console.warn('[paths] failed to copy default config files to temp dir:', error)
  }
}

/** 生成一个全新的、不缓存的临时数据目录（供主实例每次拉起新临时实例时使用）。 */
export function createTempDataDir(): string {
  const dir = path.join(os.tmpdir(), `${TEMP_DIR_PREFIX}${randomUUID()}`)
  fs.mkdirSync(dir, { recursive: true })
  // 生成后立即把主实例的默认配置复制过去，作为临时实例的初始配置。
  copyDefaultConfigFiles(dir)
  return dir
}

/**
 * 临时实例的数据目录：优先取父进程传入的临时目录（8_FORGE_TEMP_DIR），
 * 否则回退到一个新生成的临时目录。整个进程内保持一致，退出时删除。
 */
export function getTempDataDir(): string {
  if (resolvedTempDataDir) return resolvedTempDataDir
  const fromEnv = (process.env[TEMP_DIR_ENV] || '').trim()
  resolvedTempDataDir = fromEnv || createTempDataDir()
  return resolvedTempDataDir
}

/** 仅用于退出时清理；未初始化过则返回 null */
export function getCurrentTempDataDir(): string | null {
  return resolvedTempDataDir
}

function runtimeEnvOverride(): string {
  return (process.env.APP_RUNTIME_ENV || process.env.APP_ENV || '').trim().toLowerCase()
}

function isInstalledMacProductionApp(): boolean {
  const appBundleBinDir = path.join('/Applications', `${APP_DIR_NAME}.app`, 'Contents', 'MacOS')
  return path.normalize(process.execPath).startsWith(`${appBundleBinDir}${path.sep}`)
}

export function isProductionRuntime(): boolean {
  const env = runtimeEnvOverride()
  if (['production', 'prod', 'online', 'release'].includes(env)) return true
  if (['development', 'dev', 'local', 'test', 'testing', 'staging'].includes(env)) return false
  if (process.env.VITE_DEV_SERVER_URL || !app.isPackaged) return false
  if (process.platform === 'darwin') return isInstalledMacProductionApp()
  return true
}

export function getAppDirName(): string {
  return isProductionRuntime() ? APP_DIR_NAME : DEV_APP_DIR_NAME
}

/**
 * Windows 版数据根目录。
 *
 * ------------------------------------------------------------------ 为什么不用盘符根目录
 *
 * 旧实现返回 `path.parse(os.homedir()).root + appDirName`，也就是 `C:\8-forge-ai`。
 * 从 Windows Vista 起，普通用户对盘符根目录**默认没有写权限**（UAC 要求管理员），
 * 因此 `mkdirSync('C:\\8-forge-ai')` 会直接 EPERM/EACCES —— 而 `agents/`、`slots/`、
 * `sql-DB/`、`markdown-images/` 全在这个目录下面，等于「应用一启动就写不了数据」。
 *
 * 改成用户目录下的 `%USERPROFILE%\8-forge-ai`：
 *  - 与 macOS 的 `~/8-forge-ai` 语义完全对齐（都是「当前用户自己的数据目录」）；
 *  - 无需任何提权，普通用户即可读写；
 *  - 备份/迁移逻辑（路径都是相对数据根拼接的）不受影响。
 *
 * 兼容已经跑过旧路径的机器：如果旧的 `C:\8-forge-ai` 存在、新目录还不存在，
 * 就把旧目录整体搬过来（同一分区内 rename 是原子操作，很快）。
 */
function resolveWindowsAppRootDir(appDirName: string): string {
  const homeDir = path.join(os.homedir(), appDirName)
  const legacyDir = path.join(path.parse(os.homedir()).root, appDirName)

  if (legacyDir === homeDir) return homeDir
  if (fs.existsSync(homeDir) || !fs.existsSync(legacyDir)) return homeDir

  try {
    fs.renameSync(legacyDir, homeDir)
    return homeDir
  } catch (error) {
    // 搬家失败（权限 / 被占用）不阻塞启动：退回旧目录，用原来的行为继续跑。
    console.warn('[paths] failed to migrate legacy windows data dir:', legacyDir, '->', homeDir, error)
    return legacyDir
  }
}

/** 应用数据目录：Windows/Linux/macOS 均为「用户主目录 + 应用名」 */
export function getAppRootDir(): string {
  if (isTempInstance()) {
    return getTempDataDir()
  }
  const appDirName = getAppDirName()
  if (process.platform === 'win32') {
    return resolveWindowsAppRootDir(appDirName)
  }
  return path.join(os.homedir(), appDirName)
}

export function ensureAppRootDir(): string {
  const dir = getAppRootDir()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 资源目录：正式环境为 ~/8-forge-ai/resources，开发环境为 ~/8-forge-ai-dev/resources。
 * 项目之间再由 resources/<projectId> 做隔离。
 */
export function getSharedResourcesDir(): string {
  const dir = path.join(getAppRootDir(), 'resources')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function getAgentsDir(): string {
  const dir = path.join(getAppRootDir(), 'agents')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function removeLegacyAgentLogsDir(): boolean {
  const dir = path.join(getAgentsDir(), 'logs')
  try {
    if (!fs.existsSync(dir)) return false
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  } catch (error) {
    console.warn('[paths] failed to remove legacy agent logs dir:', dir, error)
    return false
  }
}

export function getAgentSkillsDir(): string {
  const dir = path.join(getAgentsDir(), 'skills')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function getWorkflowsDir(): string {
  const dir = path.join(getAgentsDir(), 'workflows')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function getScheduledTasksDir(): string {
  const dir = path.join(getAgentsDir(), 'scheduled-tasks')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Markdown 编辑器本地图片存储目录 */
export function getMarkdownImagesDir(): string {
  const dir = path.join(getAppRootDir(), 'markdown-images')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 「文档」正文里的本地图片存储目录（与 markdown-images 同级）。
 *
 * 单独开一个目录而不是复用 markdown-images：
 *  - markdown-images 装的是**项目描述 / 预置任务**这类项目级 Markdown 的配图；
 *  - 文档正文的配图属于文档资源，单独归档后既方便用户整体清理，
 *    也不会让「文档里的图」与「项目里的图」混在一处难以辨认来源。
 *
 * 与 markdown-images 同放在应用数据目录下，因此同样：开发环境落在
 * ~/8-forge-ai-dev/document-images、并且会被「备份全部数据」一并打包。
 *
 * 例外是**独立文档窗口**（文档独享临时实例）：它写的是主实例的文档库，
 * 图片也必须跟着落到主实例的目录（由 `DOCUMENT_IMAGES_DIR_ENV` 指回，
 * 见 `temp-instance.ts`），否则窗口一关，主实例里就只剩破图。
 */
export function getDocumentImagesDir(): string {
  const fromEnv = (process.env[DOCUMENT_IMAGES_DIR_ENV] || '').trim()
  const dir = fromEnv || path.join(getAppRootDir(), 'document-images')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 「需求管理」的附件根目录（不创建）。
 *
 * 读路径（装配需求列表、注册协议）只需要拼路径，不需要落目录；
 * 单独抽出来是为了让 `list()` 不必为每条附件都做一次 mkdirSync。
 */
export function getRequirementAttachmentsRootDir(): string {
  return path.join(getAppRootDir(), 'requirement-attachments')
}

/**
 * 「需求管理」的附件目录（按需求 id 分目录）。
 *
 * 需求附件是**用户自己丢进来的原始文件**（截图、PDF、Excel…），不能像文档配图那样
 * 只留一份 base64 在库里：库文件会被反复 VACUUM / 备份，塞满二进制会让备份包白胖一圈，
 * 也失去了「在访达里能直接看到、能拷走」这个基本预期。
 *
 * 因此正文只存元信息（文件名 / 大小 / 落盘文件名），文件本体落在
 * `<应用数据目录>/requirement-attachments/<需求 id>/` 下，随「备份全部数据」一起被打包。
 *
 * 目录名只做白名单清洗：需求 id 是 UUID，出现别的字符说明调用方传错了，
 * 清洗后即使误传也不会把路径带出这一层目录。
 */
export function getRequirementAttachmentsDir(requirementId: string): string {
  const dir = path.join(getRequirementAttachmentsRootDir(), sanitizeRequirementAttachmentId(requirementId))
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 需求 id → 安全的目录名（只保留 UUID 允许的字符）。
 *
 * 额外挡掉 `.` / `..`：这两个值虽然只由白名单字符组成，但 `path.resolve(root, '..')`
 * 会直接跳出附件根目录 —— 协议处理与删除目录都拿它当路径分量，必须显式拒绝。
 */
export function sanitizeRequirementAttachmentId(requirementId: string): string {
  const cleaned = String(requirementId ?? '').replace(/[^a-zA-Z0-9._-]/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') return '_'
  return cleaned
}

export function getWorkflowNodeTemplatesDir(): string {
  const dir = path.join(getWorkflowsDir(), 'node-templates')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 独立文档窗口要「只读」参考的主实例会话库路径；未配置时返回空串。
 *
 * 只认环境变量，不做事后推导：`sessions.sqlite` 归 agents 模块所有，
 * 由谁在什么位置读写是 db-path 的事；这里只回答「父进程有没有指定一份共享的」。
 * 文件不存在同样返回空串 —— 让调用方退回自己的库，而不是打开一个空文件。
 */
export function getSharedSessionsDbPath(): string {
  const fromEnv = (process.env[SHARED_SESSIONS_DB_ENV] || '').trim()
  if (!fromEnv) return ''
  try {
    if (!fs.statSync(fromEnv).isFile()) return ''
  } catch {
    return ''
  }
  return fromEnv
}

/**
 * 截图落盘中转目录。
 *
 * `screencapture -i` 只能把结果**写进文件**（没有 stdout 模式），因此必须有
 * 一个可写目录来接这一下；写完后主进程立刻读回、转成 PNG dataURL 交给面板，
 * 中转文件随即删除。
 *
 * 为什么不把「文件路径」而不是 dataURL 传给面板：面板窗口是 `sandbox: true` 的
 * 独立渲染进程，file:// 读本地文件会被 CSP 与沙箱拦掉，要读图就得再注册一个
 * 自定义协议；而截图的消费方（压体积、发给模型）在渲染层，一步 dataURL 到位
 * 比多开一条协议通道更短。
 *
 * 方案 B 之后这里经手的只是**用户框出来的那一块**（通常几十 KB），不再是整屏图。
 *
 * 放在 agents 目录下（同目录还有 sql-DB、skills 等），随应用数据一起被
 * 「备份全部数据」覆盖；每次截图前后都会清理残留，不会无限增长。
 */
export function getScreenshotTempDir(): string {
  const dir = path.join(getAgentsDir(), 'screenshot-tmp')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
