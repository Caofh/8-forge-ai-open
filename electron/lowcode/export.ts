import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extname } from 'node:path'
import type { LowCodeExportRequest, LowCodeExportResult } from '../../shared/lowcode/types'

/**
 * 页面导出：把渲染层算好的自包含 HTML 写到用户选定目录下的 .html 文件。
 *
 * 与「预览」（`preview.ts`）的区别只有三点，产物本身是**同一份 HTML**：
 *  1. 落盘位置由用户选（预览固定丢系统临时目录，同名覆盖）；
 *  2. 可选压缩（预览从不压缩 —— 用户要看的是「和编辑器里一模一样」）；
 *  3. 不自动用浏览器打开（导出是「拿走一个文件」，不是「现在就看」）。
 *
 * 之所以由主进程写：渲染层跑在 `file://` 下，既拿不到可靠的可写路径，
 * 也没有 `dialog`；文件系统这一侧统一交给主进程最省事。
 */

/** 把页面名变成安全的文件名（去掉路径分隔符与 Windows 非法字符） */
function safeFileName(name: string): string {
  const cleaned = (name || '')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, '-')
    .trim()
  return (cleaned || 'page').slice(0, 60)
}

/**
 * 压缩 CSS。
 *
 * 只做「语义无损」的三件事：去注释、把连续空白压成一个、去掉 `{};:,>` 两侧的空格。
 * 刻意不碰 `calc(100% - 2px)` 这类带空格的表达式（减号两侧的空格去掉了会变成
 * `100%-2px`，在 calc 里是非法值，整条声明失效 —— 页面直接塌掉）。
 */
function minifyCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};:,>])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim()
}

/** `<script>`/`<style>`/`<pre>`/`<textarea>` 内部不能随便压空白，先切出来单独处理 */
const PROTECTED_BLOCK = /<(script|style|pre|textarea)\b[\s\S]*?<\/\1>/gi

/**
 * 压缩 HTML。
 *
 * 边界刻意保守：
 *  - `<script>` 里的用户代码**原样保留** —— 那不是我们生成的，任何「聪明」的压缩
 *    都可能改坏字符串里的空格或吞掉换行（`//` 注释还会跟着吃掉下一行）。
 *  - `<style>` 里的 CSS 用上面的 `minifyCss` 处理，这也是体积的大头。
 *  - 块外的注释删掉，连续空白压成一个空格（不是删光 ——
 *    `<span>甲</span> <span>乙</span>` 之间的空格是有意义的，删了两个字会粘在一起）。
 */
function minifyHtml(html: string): string {
  let out = ''
  let cursor = 0
  for (const match of html.matchAll(PROTECTED_BLOCK)) {
    const start = match.index ?? 0
    out += minifyText(html.slice(cursor, start))
    const block = match[0]
    if (match[1].toLowerCase() === 'style') {
      const openEnd = block.indexOf('>') + 1
      const closeStart = block.lastIndexOf('</')
      out += `${block.slice(0, openEnd)}${minifyCss(block.slice(openEnd, closeStart))}${block.slice(closeStart)}`
    } else {
      out += block
    }
    cursor = start + block.length
  }
  out += minifyText(html.slice(cursor))
  return out.trim()
}

function minifyText(segment: string): string {
  if (!segment) return ''
  return segment
    .replace(/<!--(?!\[if)[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
}

/**
 * 目标文件路径。
 *
 * 同名文件不覆盖而是加 `(2)`、`(3)` 后缀：用户导出的页面很可能叫「开发demo.html」，
 * 第二次导出直接把上一份盖掉才是最让人意外的行为（预览用覆盖是对的，因为那份是
 * 一次性快照；导出是用户自己的文件）。
 */
function resolveTargetPath(dir: string, baseName: string): string {
  const base = safeFileName(baseName) || 'page'
  let candidate = path.join(dir, `${base}.html`)
  let index = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${index}).html`)
    index += 1
  }
  return candidate
}

/** 兜底目录：优先用用户选的，没选就落到系统下载目录（没有下载目录时用桌面/家目录） */
function fallbackDir(dir: string | undefined): string {
  const picked = (dir ?? '').trim()
  if (picked) {
    // 用户可能在输入框里手动敲了文件路径（带 .html），这里只取目录部分。
    return extname(picked).toLowerCase() === '.html' ? path.dirname(picked) : picked
  }
  for (const name of ['downloads', 'desktop', 'home'] as const) {
    try {
      const dirPath = os.homedir()
      if (name === 'downloads') {
        const downloads = path.join(dirPath, 'Downloads')
        if (fs.existsSync(downloads)) return downloads
        continue
      }
      if (name === 'desktop') {
        const desktop = path.join(dirPath, 'Desktop')
        if (fs.existsSync(desktop)) return desktop
        continue
      }
      return dirPath
    } catch {
      /* 取不到就用下一个候选 */
    }
  }
  return os.homedir()
}

export async function exportLowCodePage(
  request: LowCodeExportRequest,
): Promise<LowCodeExportResult> {
  const html = typeof request?.html === 'string' ? request.html : ''
  if (!html) return { ok: false, error: '导出内容为空' }
  try {
    const dir = fallbackDir(request?.targetDir)
    fs.mkdirSync(dir, { recursive: true })
    const filePath = resolveTargetPath(dir, request?.fileName || 'page')
    const content = request?.compress ? minifyHtml(html) : html
    fs.writeFileSync(filePath, content, 'utf-8')
    return {
      ok: true,
      filePath,
      bytesRaw: Buffer.byteLength(html, 'utf-8'),
      bytesOut: Buffer.byteLength(content, 'utf-8'),
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
