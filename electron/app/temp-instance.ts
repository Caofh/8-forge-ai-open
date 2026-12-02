import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import type { AppOpenTempInstanceResult } from '@shared/bridge/ipc'
import { getSqlDbDir, getSqlDbPath, SESSIONS_DB_FILE_NAME } from '../agents/sql-DB/db-path'
import {
  createTempDataDir,
  DOCUMENT_IMAGES_DIR_ENV,
  DOCUMENT_ONLY_ENV,
  DOCUMENTS_DIR_ENV,
  getDocumentImagesDir,
  GIT_TREE_ONLY_ENV,
  isProductionRuntime,
  SHARED_SESSIONS_DB_ENV,
  TEMP_DIR_ENV,
  TEMP_INSTANCE_ENV,
} from './paths'

/**
 * 打开临时实例的附加选项。
 */
export interface OpenTempInstanceOptions {
  /** 默认进入 git-tree 模块，并隐藏其余模块入口（用于“打开独立 git-tree 窗口”）。 */
  gitTreeOnly?: boolean
  /** 默认进入文档模块，并隐藏其余模块入口（用于顶部 D 图标的“打开独立文档窗口”）。 */
  documentOnly?: boolean
}

/**
 * 从主实例“打开新窗口”再拉起一个完全独立的 8-forge-ai 进程（临时实例）。
 *
 * - 该进程通过环境变量 8_FORGE_TEMP_INSTANCE=1 标记自身为临时实例；
 * - 数据目录落在系统临时目录（8_FORGE_TEMP_DIR），与主实例 ~/8-forge-ai 完全隔离；
 * - 进程退出（will-quit）时自动删除该临时数据目录，主实例目录永不改动。
 *
 * 通过 detached: true 让新进程脱离当前进程的生命周期：
 * 即使主实例退出，临时实例也照常独立运行；由用户自行关闭临时实例窗口。
 */
export function openTempInstance(options: OpenTempInstanceOptions = {}): Promise<AppOpenTempInstanceResult> {
  return new Promise((resolve) => {
    try {
      const tempDir = createTempDataDir()
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        [TEMP_INSTANCE_ENV]: '1',
        [TEMP_DIR_ENV]: tempDir,
      }
      if (options.gitTreeOnly) {
        env[GIT_TREE_ONLY_ENV] = '1'
      }
      if (options.documentOnly) {
        env[DOCUMENT_ONLY_ENV] = '1'
        // 文档库不属于 workspace 项目，是整机共享资源：让独立文档窗口直接读写主实例的
        // agents/sql-DB 目录，而不是在临时目录里另起一份（否则两个窗口的文档互相看不见）。
        env[DOCUMENTS_DIR_ENV] = getSqlDbDir()
        // 正文里的图片必须与文档库同源：库里存的是 Markdown，图落在磁盘上。
        // 只对齐库、不对齐图片目录的话，这个窗口写入的图会随临时目录一起被删掉，
        // 主实例里的正文立刻变成破图（见 getDocumentImagesDir 的说明）。
        env[DOCUMENT_IMAGES_DIR_ENV] = getDocumentImagesDir()
        // 办公助手「引用 agent 会话」要列主实例的项目与会话：会话库同样指回主实例。
        // 不给的话这个窗口只能看到自己临时目录里的空库，
        // 表现出来就是「项目里还没有带内容的会话」——项目列表有、会话一条没有。
        env[SHARED_SESSIONS_DB_ENV] = getSqlDbPath(SESSIONS_DB_FILE_NAME)
      }

      const { command, args } = resolveLaunchCommand()
      const child = spawn(command, args, {
        env,
        detached: true,
        stdio: 'ignore',
      })

      // spawn 事件表示进程已成功开始执行，此时即可视为拉起成功。
      child.once('spawn', () => {
        resolve({ ok: true, tempDir, pid: child.pid })
      })

      child.once('error', (error) => {
        // 启动失败时清理已创建的临时目录，避免残留孤儿目录。
        try {
          fs.rmSync(tempDir, { recursive: true, force: true })
        } catch {
          // 忽略清理失败
        }
        resolve({ ok: false, tempDir, pid: child.pid, error: error.message })
      })

      child.unref()
    } catch (error) {
      resolve({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })
}

/**
 * 计算如何启动一个新的 8-forge-ai 进程：
 * - 开发模式：Electron 可执行文件 + 主入口脚本（dist-electron/main/index.js）；
 * - 生产模式：当前已打包应用的可执行文件（无需额外参数）。
 */
function resolveLaunchCommand(): { command: string; args: string[] } {
  const execPath = process.execPath

  if (isProductionRuntime()) {
    // 打包后的 .app：直接再次运行同一可执行文件。
    return { command: execPath, args: [] }
  }

  // 开发模式：electron 二进制 + 主入口脚本。
  const mainEntry = path.join(process.env.APP_ROOT || '', 'dist-electron/main/index.js')
  return { command: execPath, args: [mainEntry] }
}
