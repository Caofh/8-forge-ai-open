import { BrowserWindow, Notification, shell } from 'electron'
import type { WebContents } from 'electron'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import type {
  AppSystemNotificationPayload,
  AppSystemNotificationPermissionResult,
  AppSystemNotificationPrimePayload,
  AppSystemNotificationPrimeResult,
  AppSystemNotificationSettingsOpenResult,
} from '@shared/bridge/ipc'

const execFileAsync = promisify(execFile)

const MAC_NOTIFICATION_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
// 与 electron-builder.json 中的 appId 保持一致；macOS 通知设置页可用它尝试定位到当前 App。
const MAC_NOTIFICATION_BUNDLE_ID = 'ai.forge8.app'
// macOS 通知偏好中的 flags 不是纯开关值；当前机器上“允许通知”开启时为 0x1280200e，关闭时为 0x1080200e。
// 两者稳定差异是 0x02000000，因此只用该位判断 macOS 顶部“允许通知”总开关。
const MAC_NOTIFICATION_ALLOWED_FLAG = 0x02000000
/**
 * 通知权限未开启时，两次「唤起权限引导弹窗」之间的最小间隔。
 * 避免每次推送都弹窗打扰用户，同时保证过一段时间后仍能再次引导。
 */
const NOTIFICATION_PERMISSION_PROMPT_COOLDOWN_MS = 500

let lastNotificationPermissionPromptAt = 0

/* -------------------------------------------------------------------------- */
/* 底层推送：只负责把通知投递出去，不做权限判断                                */
/* -------------------------------------------------------------------------- */

function escapeAppleScriptString(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function showMacSystemNotificationFallback(payload: AppSystemNotificationPayload) {
  if (process.platform !== 'darwin') return false

  const script = `display notification "${escapeAppleScriptString(payload.body)}" with title "${escapeAppleScriptString(payload.title)}"`
  const result = spawnSync('osascript', ['-e', script], {
    encoding: 'utf8',
    stdio: 'pipe',
  })
  if (result.error || result.status !== 0) {
    console.info('[system-notification] macOS fallback was not shown:', result.error?.message || result.stderr)
    return false
  }
  return true
}

function resolveNotificationWindow(sender?: WebContents) {
  if (sender && !sender.isDestroyed()) {
    const senderWindow = BrowserWindow.fromWebContents(sender)
    if (senderWindow && !senderWindow.isDestroyed()) return senderWindow
  }
  return BrowserWindow.getAllWindows().find((win) => !win.isDestroyed()) ?? null
}

function focusNotificationWindow(sender?: WebContents) {
  const win = resolveNotificationWindow(sender)
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function notifyClickTarget(payload: AppSystemNotificationPayload, sender?: WebContents) {
  const win = resolveNotificationWindow(sender)
  const targetWebContents = sender && !sender.isDestroyed() ? sender : win?.webContents
  if (!targetWebContents || targetWebContents.isDestroyed()) return
  targetWebContents.send('bridge:system-notification-clicked', { target: payload.target })
}

function pushSystemNotification(payload: AppSystemNotificationPayload, sender?: WebContents): Promise<boolean> {
  if (!Notification.isSupported()) return Promise.resolve(showMacSystemNotificationFallback(payload))

  return new Promise<boolean>((resolve) => {
    let settled = false
    const settle = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    const notification = new Notification({
      title: payload.title,
      body: payload.body,
      icon: path.join(process.env.VITE_PUBLIC || '', 'logo.webp'),
    })

    notification.once('show', () => settle(true))
    notification.once('failed', (_event, error) => {
      console.info('[system-notification] notification was not shown:', error)
      settle(showMacSystemNotificationFallback(payload))
    })
    notification.on('click', () => {
      focusNotificationWindow(sender)
      notifyClickTarget(payload, sender)
    })

    notification.show()
    setTimeout(() => settle(showMacSystemNotificationFallback(payload)), 1000)
  })
}

/* -------------------------------------------------------------------------- */
/* 通知权限：读取 macOS 通知偏好                                               */
/* -------------------------------------------------------------------------- */

function buildMacNotificationSettingsUrls() {
  // 与 electron-builder.json 中的 appId 保持一致；macOS 通知设置页可用它尝试定位到当前 App。
  const bundleId = MAC_NOTIFICATION_BUNDLE_ID
  const urls = [
    `${MAC_NOTIFICATION_SETTINGS_URL}?BundleID=${encodeURIComponent(bundleId)}`,
    MAC_NOTIFICATION_SETTINGS_URL,
  ]
  return { bundleId, urls }
}

function parseMacNotificationPreference(plutilOutput: string, bundleId: string) {
  const lines = plutilOutput.split(/\r?\n/)
  const bundleLineIndex = lines.findIndex((line) => line.includes('"bundle-id"') && line.includes(`"${bundleId}"`))
  if (bundleLineIndex < 0) return { found: false as const }

  const entryStartIndex = (() => {
    for (let index = bundleLineIndex; index >= 0; index -= 1) {
      if (/^\s+\d+\s*=>\s*\{\s*$/.test(lines[index] || '')) return index
    }
    return Math.max(0, bundleLineIndex - 8)
  })()
  const entryEndIndex = (() => {
    for (let index = bundleLineIndex + 1; index < lines.length; index += 1) {
      if (/^\s+\d+\s*=>\s*\{\s*$/.test(lines[index] || '')) return index
    }
    return Math.min(lines.length, bundleLineIndex + 80)
  })()
  const entryLines = lines.slice(entryStartIndex, entryEndIndex)

  let auth: number | undefined
  let flags: number | undefined
  for (const line of entryLines) {
    if (auth === undefined) {
      const authMatch = line.match(/^\s+"auth"\s*=>\s*(\d+)/)
      if (authMatch) auth = Number.parseInt(authMatch[1], 10)
    }

    if (flags === undefined) {
      const flagsMatch = line.match(/^\s+"flags"\s*=>\s*(\d+)/)
      if (flagsMatch) flags = Number.parseInt(flagsMatch[1], 10)
    }

    if (auth !== undefined && flags !== undefined) break
  }

  return { found: true as const, auth, flags }
}

async function readMacNotificationPreference(bundleId: string) {
  const prefsPath = path.join(os.homedir(), 'Library/Preferences/com.apple.ncprefs.plist')
  const { stdout } = await execFileAsync('/usr/bin/plutil', ['-p', prefsPath], {
    maxBuffer: 1024 * 1024 * 6,
  })
  return parseMacNotificationPreference(stdout, bundleId)
}

async function getSystemNotificationPermission(): Promise<AppSystemNotificationPermissionResult> {
  if (process.platform !== 'darwin') {
    return { status: 'unsupported', source: 'unsupported-platform', reason: 'unsupported-platform' }
  }

  const bundleId = MAC_NOTIFICATION_BUNDLE_ID
  try {
    const pref = await readMacNotificationPreference(bundleId)
    if (!pref.found) {
      return { status: 'default', bundleId, source: 'macos-ncprefs', reason: 'app-not-found' }
    }

    if (pref.flags !== undefined && (pref.flags & MAC_NOTIFICATION_ALLOWED_FLAG) !== 0) {
      return { status: 'granted', bundleId, source: 'macos-ncprefs', auth: pref.auth, flags: pref.flags }
    }

    return {
      status: 'denied',
      bundleId,
      source: 'macos-ncprefs',
      reason: pref.flags === undefined ? 'flags-missing' : 'allowed-flag-missing',
      auth: pref.auth,
      flags: pref.flags,
    }
  } catch (error) {
    console.info('[system-notification] failed to read notification permission:', error)
    return { status: 'default', bundleId, source: 'unknown', reason: 'read-failed' }
  }
}

/**
 * 通知权限引导弹窗的统一触发点。
 *
 * 主进程只有在「真的要推送系统通知」时才会走到这里：权限未开启就向渲染进程回推事件，
 * 由渲染进程弹出「需要开启 8-forge-ai 通知」引导弹窗（弹窗样式与文案由渲染层维护）。
 * 不再在应用启动时无条件弹窗。
 */
function promptNotificationPermission(sender?: WebContents) {
  const now = Date.now()
  if (now - lastNotificationPermissionPromptAt < NOTIFICATION_PERMISSION_PROMPT_COOLDOWN_MS) return

  const win = resolveNotificationWindow(sender)
  if (!win || win.isDestroyed()) return

  lastNotificationPermissionPromptAt = now
  win.webContents.send('bridge:system-notification-permission-required')
  console.info('[system-notification] requested notification permission prompt')
}

/**
 * 首次注册系统通知（macOS 专用「让 App 出现在系统通知列表里」的推送）。
 *
 * 背景：macOS 只有在本 App 真正投递过至少一条通知后，才会把它注册进通知中心的
 * 应用列表（com.apple.ncprefs 里会出现本 App 的 bundle-id 记录）。新电脑上如果
 * 从未推送过，系统设置 → 通知里就找不到 8-forge-ai，用户也就无法开启通知权限，
 * 于是权限弹窗只能点「打开通知设置」扑空。
 *
 * 因此在权限弹窗出现时先调用本方法投递一次注册用通知：
 * - 系统已经注册过（ncprefs 里已有本 App 记录）时直接跳过，不重复打扰用户；
 * - 未注册时投递一条注册用通知，把 App 注册进系统通知列表。
 */
async function primeSystemNotification(
  payload: AppSystemNotificationPrimePayload,
): Promise<AppSystemNotificationPrimeResult> {
  if (process.platform !== 'darwin') {
    return { primed: false, shown: false }
  }

  try {
    const pref = await readMacNotificationPreference(MAC_NOTIFICATION_BUNDLE_ID)
    // 已注册：系统设置里已经能看到本 App，无需再发注册用通知。
    if (pref.found) return { primed: false, shown: false }
  } catch (error) {
    // 读取失败不阻塞：继续尝试投递一次通知完成注册。
    console.info('[system-notification] failed to read permission before priming:', error)
  }

  const title = (payload?.title || '').trim() || '8-forge-ai'
  const body = (payload?.body || '').trim()
  const shown = await pushSystemNotification({ title, body, target: 'agent' })
  console.info('[system-notification] primed system notification:', shown)
  return { primed: true, shown }
}

async function openSystemNotificationSettings(): Promise<AppSystemNotificationSettingsOpenResult> {
  // Windows：Toast 通知没有「按应用粒度」的开关深链，统一打开系统通知设置页。
  // （`ms-settings:notifications` 从 Windows 10 起就存在。）
  if (process.platform === 'win32') {
    try {
      await shell.openExternal('ms-settings:notifications')
      return { opened: true, reason: 'windows-settings' }
    } catch (error) {
      console.info('[system-notification] failed to open windows notification settings:', error)
      return { opened: false, reason: 'open-failed' }
    }
  }

  if (process.platform !== 'darwin') {
    return { opened: false, reason: 'unsupported-platform' }
  }

  const { bundleId, urls } = buildMacNotificationSettingsUrls()
  for (const url of urls) {
    try {
      await shell.openExternal(url)
      return { opened: true, bundleId, url }
    } catch (error) {
      console.info('[system-notification] failed to open notification settings:', url, error)
    }
  }

  return { opened: false, bundleId, reason: 'open-failed' }
}

/* -------------------------------------------------------------------------- */
/* 对外统一入口：所有系统通知都必须经过这里                                    */
/* -------------------------------------------------------------------------- */

/**
 * 投递系统通知（全应用通知的唯一收敛入口）。
 *
 * 渲染进程（bridge:show-system-notification）与主进程内部（定时任务等）都调用本方法，
 * 因此通知权限的判断统一收敛在这里：权限没开就不推送，改为引导用户去开启，
 * 不再依赖应用启动时的权限检查。
 */
export async function showSystemNotification(
  payload: AppSystemNotificationPayload,
  sender?: WebContents,
): Promise<boolean> {
  const permission = await getSystemNotificationPermission()

  if (permission.status === 'granted' || permission.status === 'unsupported') {
    return pushSystemNotification(payload, sender)
  }

  // 权限未开启：统一在这里唤起权限引导弹窗（带冷却，避免每次推送都打扰用户）。
  promptNotificationPermission(sender)

  if (permission.status === 'default') {
    // ncprefs 里还没有本 App 记录（从未投递过通知）：先投递一次完成注册，
    // 否则用户在「系统设置 → 通知」里找不到 8-forge-ai，「打开通知设置」会扑空。
    return pushSystemNotification(payload, sender)
  }

  // 已注册但用户关闭了通知：投递也不会展示，只做权限引导。
  return false
}

export {
  getSystemNotificationPermission,
  openSystemNotificationSettings,
  primeSystemNotification,
}
