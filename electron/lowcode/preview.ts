import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { shell } from 'electron'
import { pathToFileURL } from 'node:url'

/**
 * 页面预览：把渲染层算好的自包含 HTML 落成临时文件，再交给系统默认浏览器打开。
 *
 * 为什么由主进程写文件 + openExternal：
 *  - 渲染层是 Electron 的 file:// 页面，直接 `window.open` 一个 file:// 会被 Chromium
 *    拦掉（file 协议下不允许脚本打开同源之外的窗口，且没有浏览器 UI）；
 *  - 用户要的是「在浏览器里看」，那就是系统浏览器，不是应用内的 webview。
 *
 * 为什么每次覆盖同一个文件名（而不是按页面 id 分开）：
 * 预览产物是**一次性的快照**，用户连点几次「预览」只想看最新的那一版；
 * 同名覆盖还能让浏览器少攒一堆临时 HTML 文件。文件名里带页面名只是为了
 * 在浏览器标签页上好看一点，落盘位置在系统临时目录下的固定子目录里。
 */

const PREVIEW_DIR_NAME = '8-forge-ai-lowcode-preview'

function previewDir(): string {
  const dir = path.join(os.tmpdir(), PREVIEW_DIR_NAME)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 把页面名变成安全的文件名（去掉路径分隔符与 Windows 非法字符） */
function safeFileName(name: string): string {
  const cleaned = (name || '')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, '-')
    .trim()
  return (cleaned || 'page').slice(0, 60)
}

export interface LowCodePreviewResult {
  ok: boolean
  /** 落盘的 HTML 绝对路径（用户排查 / 二次分享时有用） */
  filePath?: string
  /** 浏览器打开的 file:// 地址 */
  url?: string
  error?: string
}

/**
 * 将预览 HTML 写入临时目录，但不打开浏览器。
 *
 * 组件导出也需要这份真实的预览产物作为模型源文件。单独抽出写文件步骤，
 * 避免组件导出为了拿到路径而打开一个用户并不需要的浏览器窗口。
 */
export function writeLowCodePreviewFile(html: string, pageName: string): string {
  if (!html || typeof html !== 'string') throw new Error('预览内容为空')
  const filePath = path.join(previewDir(), `${safeFileName(pageName)}.html`)
  fs.writeFileSync(filePath, html, 'utf-8')
  return filePath
}

/**
 * 组件导出用的「参考文件包」：结构快照 HTML + JS 逻辑清单。
 *
 * 为什么要拆成两个文件而不是只给一份 HTML：
 *  预览 HTML 是**可运行产物**，里面嵌着几十 KB 的低代码运行时引擎，真正属于
 *  用户的 script（页面初始化、模块初始化、事件回调、接口调用）被引擎代码埋住。
 *  组件导出时模型读的正是这份文件，于是「逻辑」成了顺带扫一眼的东西，导出结果
 *  只剩静态结构。清单文件把逻辑逐条列出来（带 id 与原样代码），HTML 只承担
 *  「结构与样式的真相」，两者分工明确。
 *
 * 落盘的 HTML 是**已剥离运行时引擎**的那份，和提示词里内联的快照是同一份内容 ——
 * 不能让提示词说「已剥离」、用户点开文件却还是带引擎的原文。
 */
export function writeLowCodeReferenceBundle(
  structureHtml: string,
  pageName: string,
  logicText: string,
): { htmlPath: string; logicPath: string } {
  if (!structureHtml || typeof structureHtml !== 'string') throw new Error('预览内容为空')
  // 用独立后缀，不覆盖「预览」落的那份 HTML：用户可能正开着那个标签页，
  // 导出参考件把它改掉会让人以为预览出了问题。
  const base = `${safeFileName(pageName)}.export`
  const htmlPath = path.join(previewDir(), `${base}.html`)
  fs.writeFileSync(htmlPath, structureHtml, 'utf-8')
  const logicPath = path.join(previewDir(), `${base}.logic.md`)
  fs.writeFileSync(logicPath, logicText || '# 本页面没有配置任何 JS 逻辑', 'utf-8')
  return { htmlPath, logicPath }
}

/**
 * 写 HTML 并用默认浏览器打开。
 *
 * 写入用 UTF-8 且带 `<meta charset="utf-8">`（由渲染层保证），
 * 所以中文内容在浏览器里不会乱码。
 */
export async function openLowCodePreview(
  html: string,
  pageName: string,
): Promise<LowCodePreviewResult> {
  if (!html || typeof html !== 'string') {
    return { ok: false, error: '预览内容为空' }
  }
  try {
    const filePath = writeLowCodePreviewFile(html, pageName)
    // 不加 ?t= 之类的查询串：这个地址要交给 shell.openExternal，
    // 由系统根据路径找到默认浏览器打开，带查询串时部分浏览器会解析不出本地文件。
    // 避免「连点两次看到上一版」靠 HTML 里的 no-store 保证（见 preview-renderer）。
    const url = pathToFileURL(filePath).toString()
    await shell.openExternal(url)
    return { ok: true, filePath, url }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
