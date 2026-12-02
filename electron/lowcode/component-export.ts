import fsp from 'node:fs/promises'
import path from 'node:path'
import type {
  LowCodeComponentExportRequest,
  LowCodeComponentExportResult,
  LowCodeReferenceProject,
} from '../../shared/lowcode/types'
import {
  buildLogicInventory,
  verifyLogicCoverage,
  type LogicUnit,
} from '../../shared/lowcode/logic-inventory'
import { stripInlineRuntime } from '../../shared/lowcode/runtime-strip'
import { buildComponentExportPrompt } from '../../shared/lowcode/component-prompt'
import { extractJsonObject } from './ai'
import { completeJsonDetailed, suggestedOutputBudget } from './model'
import { writeLowCodeReferenceBundle } from './preview'
import { listAllProtocols } from './storage'

function frameworkOf(packageJson: Record<string, unknown>): LowCodeReferenceProject['framework'] {
  const all = { ...(packageJson.dependencies as object), ...(packageJson.devDependencies as object) } as Record<string, unknown>
  if ('vue' in all || '@vitejs/plugin-vue' in all) return 'vue'
  if ('react' in all || 'next' in all || '@vitejs/plugin-react' in all) return 'react'
  return 'unknown'
}

export async function inspectReferenceProject(rootPath: string): Promise<LowCodeReferenceProject> {
  const resolvedRoot = path.resolve(rootPath.trim())
  let framework: LowCodeReferenceProject['framework'] = 'unknown'
  try {
    const raw = await fsp.readFile(path.join(resolvedRoot, 'package.json'), 'utf8')
    framework = frameworkOf(JSON.parse(raw) as Record<string, unknown>)
  } catch { /* non-node projects are still selectable for a clear mismatch message */ }
  return { id: resolvedRoot, name: path.basename(resolvedRoot) || resolvedRoot, rootPath: resolvedRoot, framework, frameworkLabel: framework === 'vue' ? 'Vue' : framework === 'react' ? 'React' : '未知' }
}

async function projectContext(rootPath: string): Promise<{ packageJson: string; files: string[]; routerSources: string[] }> {
  let packageJson = '{}'
  try { packageJson = (await fsp.readFile(path.join(rootPath, 'package.json'), 'utf8')).slice(0, 12000) } catch { /* prompt explains missing package */ }
  const files: string[] = []
  async function walk(dir: string, depth: number) {
    if (depth > 3 || files.length >= 180) return
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'build') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, depth + 1)
      else files.push(path.relative(rootPath, full))
      if (files.length >= 180) break
    }
  }
  try { await walk(rootPath, 0) } catch { /* the model can still generate a new component */ }

  // 路由是增量注入的关键上下文。只给文件名时，模型很容易凭空重建
  // router/index.ts，进而丢失参考项目已有页面。读取少量路由源码用于生成
  // 追加式修改；真正落盘前仍会做一次不可删除校验。
  const routerSources: string[] = []
  for (const relative of files.filter((file) => /(^|\/)(router|routes)(\/|\.)/i.test(file)).slice(0, 6)) {
    try {
      const source = await fsp.readFile(path.join(rootPath, relative), 'utf8')
      routerSources.push(`文件：${relative}\n${source.slice(0, 30000)}`)
    } catch { /* ignore unreadable files */ }
  }
  return { packageJson, files, routerSources }
}

function safeRelativeFile(filePath: string): string {
  const value = filePath.replaceAll('\\', '/').trim()
  if (!value || path.isAbsolute(value) || value.split('/').some((part) => part === '..')) throw new Error(`模型返回了不安全的文件路径：${filePath}`)
  return value
}

function isProtectedFile(relativePath: string): boolean {
  const normalized = relativePath.toLowerCase()
  return normalized === 'package.json'
    || normalized === 'package-lock.json'
    || normalized === 'yarn.lock'
    || normalized === 'pnpm-lock.yaml'
    || normalized.endsWith('/package.json')
    || normalized.endsWith('/package-lock.json')
    || normalized.endsWith('/yarn.lock')
    || normalized.endsWith('/pnpm-lock.yaml')
}

/**
 * 允许模型向已有源码中追加 import / route，但不允许删除或改写原有代码行。
 * 用顺序子序列而不是字符串包含，是为了允许模型在原有代码之间插入新路由。
 */
function preservesExistingLines(original: string, candidate: string): boolean {
  const originalLines = original.split(/\r?\n/).filter((line) => line.trim())
  const candidateLines = candidate.split(/\r?\n/).filter((line) => line.trim())
  let cursor = 0
  for (const line of originalLines) {
    const found = candidateLines.indexOf(line, cursor)
    if (found < 0) return false
    cursor = found + 1
  }
  return true
}

// 模型接口偶发返回空内容、截断 JSON 或临时网关错误。导出自动恢复，
// 但保留上限，避免模型配置错误时用户一直等待。
const COMPONENT_EXPORT_MAX_ATTEMPTS = 4
/** 首次请求的输出预算。两份文件（组件 + 路由）通常 1 万 tokens 左右就够。 */
const COMPONENT_EXPORT_BASE_TOKENS = 24000
/** 预算上限：再大也只是让用户多等，正常组件不会需要这么多。 */
const COMPONENT_EXPORT_MAX_TOKENS = 120000
/**
 * 把「模型没有正文」说清楚。
 *
 * 推理模型（deepseek / o 系列 / claude thinking）会把 reasoning 也算进输出预算，
 * 页面稍复杂时推理就能吃掉两万 tokens，正文直接被挤成空串，网关仍回 200、
 * 正文是 `""`、`finish_reason=length`。此时如果只报「模型没有返回内容」，
 * 用户会以为是自己页面写坏了或者 Key 有问题，实际上只是预算不够。
 */
function describeTruncation(budget: number, reasoningTokens: number): string {
  const reasoning = reasoningTokens > 0
    ? `其中推理占 ${reasoningTokens} tokens，正文被挤掉了`
    : '正文被截断'
  return `模型输出超出本次预算（${budget} tokens，${reasoning}）`
}

/**
 * 输出被预算截断（`finish_reason=length`）。
 *
 * 这类失败必须和「模型真的报错了」区分开：预算不足不是模型的错，原样重试只会
 * 再截断一次，得先把预算加上去。用错误类型承载而不是几个并行局部变量，是因为
 * 预算、推理消耗、判定结果都是在请求返回处才知道的，用异常一起抛给 catch，
 * 就不需要跨 try/catch 维护一堆可能忘记重置的 let。
 */
class TruncatedOutputError extends Error {
  constructor(
    readonly budget: number,
    readonly reasoningTokens: number,
  ) {
    super(describeTruncation(budget, reasoningTokens))
    this.name = 'TruncatedOutputError'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 「逻辑清单里有条目没落地」。
 *
 * 单独成类是因为它和截断、网关错误的重试策略不同：预算已经够用（JSON 是完整的），
 * 问题在于模型自认为写完了。所以重试时必须把**具体哪几项**、以及「上一轮怎么算
 * 没实现」讲清楚，让它针对性补齐，而不是重复一遍「不要遗漏」。
 */
class MissingLogicError extends Error {
  constructor(
    readonly units: LogicUnit[],
    readonly total: number,
    readonly declaredOnly: boolean,
    /**
     * 模板里引用但脚本没定义的标识符。
     * 与「漏逻辑」共用这条错误通道：都是「模型自认为写完了」，
     * 重试时要给它看的材料不同（这里是绑定对不上的清单，不是原代码）。
     */
    readonly brokenBindings: string[] = [],
  ) {
    super(brokenBindings.length ? describeBrokenBindings(brokenBindings) : describeMissingLogic(units, total))
    this.name = 'MissingLogicError'
  }
}

/** 绑定错位的报错文案：直接点名文件和标识符，方便用户也能看懂。 */
export function describeBrokenBindings(problems: string[]): string {
  return `生成的组件里模板引用了一些脚本中没有定义的状态（编译能过但页面会空白）：${problems.slice(0, 4).join('；')}`
}

/**
 * 把「哪几项逻辑没被实现」整理成一句给模型看的话。
 *
 * 重试提示必须**点名到条目**（L3 / L7 + 标题）：只说「不要遗漏 JS 逻辑」时，
 * 模型上一轮已经自认为写全了，照着同一句提醒再生成一遍，往往漏的还是同几项。
 */
export function describeMissingLogic(units: LogicUnit[], total: number): string {
  const list = units.slice(0, 12).map((unit) => `${unit.id} ${unit.title}`).join('；')
  const more = units.length > 12 ? ` 等 ${units.length} 项` : ''
  return `上一轮有 ${units.length} 项 JS 逻辑没有真正实现（清单共 ${total} 项）：${list}${more}。`
}

export async function exportComponent(request: LowCodeComponentExportRequest): Promise<LowCodeComponentExportResult> {
  const reference = await inspectReferenceProject(request.projectRoot)
  /**
   * 「其他技术栈」（`auto`）不做技术栈匹配校验：
   * 它本来就不预设框架，而是让模型先分析参考项目再按结论生成，
   * 参考项目是 Angular / Svelte / 原生时也应该能导出。
   * 明确指定 vue / react 时才拦下不匹配的项目（否则模型会按错的框架写文件）。
   */
  if (request.framework !== 'auto' && reference.framework !== request.framework) {
    return { ok: false, error: `参考项目技术栈为${reference.frameworkLabel}，不能导出为${request.framework === 'vue' ? 'Vue' : 'React'}组件` }
  }
  const context = await projectContext(reference.rootPath)
  /**
   * 逻辑清单：转换的**权威依据**。
   *
   * 以前的提示词只有「不要遗漏 JS 逻辑」这句原则，模型手上能读到的却是一份
   * 内联了运行时引擎的 HTML —— 逻辑既没有逐项点名、也没有可核对的清单，漏了
   * 谁都不知道。现在先把它抽成带 id 的条目（页面初始化 / 模块初始化 / 每条事件 /
   * 每个接口 / 变量 / 字段映射），再要求模型逐项交代落点，主进程硬校验。
   */
  const inventory = buildLogicInventory(request.page, listAllProtocols())
  // 快照剥掉内联运行时：结构与样式留给模型照抄，逻辑改由清单逐条给出。
  const stripped = stripInlineRuntime(request.renderedHtml ?? '')
  // 落盘的是剥过运行时的结构快照，与内联给模型的内容保持一致。
  const previewPath = stripped.html.trim()
    ? writeLowCodeReferenceBundle(stripped.html, request.page.name || 'page', inventory.text)
    : null
  // 提示词由纯函数构建：可逐字验证「清单确实交给了模型」。
  const { system, user } = buildComponentExportPrompt({
    framework: request.framework,
    page: request.page,
    prompt: request.prompt,
    inventory,
    packageJson: context.packageJson,
    projectFiles: context.files,
    routerSources: context.routerSources,
    structureHtml: stripped.html,
    referencePaths: previewPath,
  })

  let files: Array<{ path: string; content: string }> = []
  /** 「其他技术栈」模式下模型对参考项目的技术栈分析结论，回传给弹窗展示。 */
  let analyzedStack = ''
  let lastError = '模型没有返回内容'
  /**
   * 针对「上一轮漏了哪几项逻辑」生成的补充指令。
   *
   * 与 `lastError` 分开保存：错误文案是给用户看的（简短），补充指令是给模型看的
   * （逐项点名 + 明确要求补齐），两者混用会让提示词里出现一堆给用户的解释。
   */
  let retryFocus = ''
  // 预算随截断逐次放大：`finish_reason=length` 说明问题出在预算上，
  // 用同一个预算重试只会再截断一次，每次都白等一次完整推理。
  // 初值按模型的推理等级取（推理 token 与正文共享同一份额度）。
  let budget = suggestedOutputBudget(COMPONENT_EXPORT_BASE_TOKENS)

  // “生成、解析、校验”必须作为一个原子尝试处理。任何一步失败都重新请求，
  // 但在所有尝试成功前不写入参考项目，避免自动重试留下半成品。
  for (let attempt = 1; attempt <= COMPONENT_EXPORT_MAX_ATTEMPTS; attempt += 1) {
    const retryInstruction = attempt === 1
      ? ''
      : [
        `\n\n这是第 ${attempt} 次自动重试。上一次失败原因：${lastError}`,
        retryFocus,
        '请修正该问题后重新生成完整结果。不要省略组件中的 JavaScript 逻辑、事件处理、数据处理和交互逻辑；必须返回闭合完整的 JSON，并且 coverage 要逐项对应。',
      ].filter(Boolean).join('\n')
    try {
      const completion = await completeJsonDetailed({
        maxTokens: budget,
        system: `${system}${retryInstruction}`,
        user: `${user}${retryInstruction}`,
      })
      const output = completion.text
      const ranOutOfBudget = completion.finishReason === 'length'
      // 空正文 / JSON 不闭合 + 触发预算上限 = 截断，两者都要加大预算重来，
      // 区别只在「正文有没有挤出来一点」。
      if (!output.trim()) {
        if (ranOutOfBudget) throw new TruncatedOutputError(budget, completion.reasoningTokens)
        throw new Error('模型没有返回内容')
      }

      let parsed: {
        files?: Array<{ path?: unknown; content?: unknown }>
        coverage?: Array<{ id?: unknown; file?: unknown; evidence?: unknown }>
        stack?: unknown
      }
      try {
        parsed = extractJsonObject(output) as typeof parsed
      } catch (error) {
        if (ranOutOfBudget) throw new TruncatedOutputError(budget, completion.reasoningTokens)
        throw error
      }
      const candidateFiles = (parsed.files ?? [])
        .map((item) => ({ path: safeRelativeFile(String(item.path ?? '')), content: String(item.content ?? '') }))
        .filter((item) => item.path && item.content)
      if (!candidateFiles.length) throw new Error('模型没有生成可写入的组件文件')
      /**
       * 技术栈结论：只有 `auto` 模式才读。
       *
       * 它同时充当「模型真的先分析过」的证据 —— 提示词要求它写完结论再动手，
       * 这里只要拿到非空结论就记下来回传给弹窗；为空时不阻断导出（模型可能
       * 只在代码里体现了分析结果），但弹窗会显示「未返回技术栈结论」。
       */
      if (request.framework === 'auto') analyzedStack = String(parsed.stack ?? '').trim()

      /**
       * 逐项核对 JS 逻辑有没有真的落地。
       *
       * 这是「不要遗漏 JS 逻辑」从口号变成约束的地方：模型自己回传 coverage，
       * 主进程拿清单硬比。声明了却没写在文件里的（evidence 搜不到、关键痕迹也
       * 搜不到）同样算缺失 —— 否则模型只要把 12 项都抄进 coverage 就能蒙过去。
       */
      const coverageCheck = verifyLogicCoverage(inventory, {
        files: candidateFiles,
        coverage: (parsed.coverage ?? []).map((item) => ({
          id: String(item.id ?? ''),
          file: String(item.file ?? ''),
          evidence: String(item.evidence ?? ''),
        })),
      })
      const dropped = [...coverageCheck.missing, ...coverageCheck.unsupported]
      if (coverageCheck.unverifiable.length) {
        /**
         * 校验不了的条目（该项没有可识别痕迹，比如变量只有取数路径甚至为空）。
         * 这类条目**不能**参与重试判定：无论模型怎么改都不可能「通过校验」，
         * 只会把用户拖进注定失败的重试，最后连合格的结构都拿不到。
         */
        console.warn(
          '[lowcode] 组件导出：以下逻辑缺少可识别痕迹，跳过自动校验：',
          coverageCheck.unverifiable.map((unit) => unit.id).join(', '),
        )
      }
      /**
       * 模板引用了不存在的状态：编译能过、页面空白，是最隐蔽的一类失败。
       * 它和「漏逻辑」性质相同（模型自认为写完了），所以复用同一个重试通道，
       * 但要求它把模板里的绑定与脚本里的声明对齐。
       */
      if (coverageCheck.brokenBindings.length) {
        throw new MissingLogicError(
          [],
          inventory.units.length,
          true,
          coverageCheck.brokenBindings,
        )
      }
      if (dropped.length) {
        const declaredOnly = coverageCheck.missing.length === 0
        /**
         * 最后一轮只有「声明了但证据对不上」时放行。
         *
         * 证据对不上有两种可能：模型确实没写（该退回重做），或者它把逻辑做了
         * 等价改写（变量名、写法都变了，字符串却还在）。后者在最后一轮继续失败
         * 只会让用户拿到一句报错、项目里什么都没有，所以这里选择交付：
         * 少一项「可核对的证据」比整次导出白跑更接近用户的期望。
         */
        if (!(declaredOnly && attempt === COMPONENT_EXPORT_MAX_ATTEMPTS)) {
          throw new MissingLogicError(dropped, inventory.units.length, declaredOnly)
        }
        console.warn(
          '[lowcode] 组件导出：以下逻辑只有 coverage 声明、未在代码里找到证据，已放行交付：',
          dropped.map((unit) => unit.id).join(', '),
        )
      }

      // 先完整校验，再统一写入。任何一个已有文件被模型删改，都不落盘，
      // 避免出现“组件已写入但路由/旧页面已损坏”的半成功状态。
      for (const file of candidateFiles) {
        if (isProtectedFile(file.path)) throw new Error(`禁止修改项目配置文件：${file.path}`)
        const target = path.resolve(reference.rootPath, file.path)
        try {
          const original = await fsp.readFile(target, 'utf8')
          if (!preservesExistingLines(original, file.content)) {
            throw new Error(`模型试图删除或改写参考项目已有内容，已取消导出：${file.path}`)
          }
        } catch (error) {
          if (error instanceof Error && error.message.includes('已取消导出')) throw error
          // 文件不存在，属于新组件文件，可以继续写入。
        }
      }
      files = candidateFiles
      break
    } catch (error) {
      lastError = errorMessage(error)
      if (error instanceof MissingLogicError) {
        /**
         * 漏逻辑 / 绑定错位：预算够、JSON 也完整，说明模型只是「按结构写完就收工」。
         * 这里不但要报错，还要给下一次请求准备一份**点名到条目**的补充材料
         * （带原样代码），否则下一轮只会照同样思路再漏一遍。
         */
        if (error.brokenBindings.length) {
          retryFocus = [
            '',
            '### 上一轮模板与脚本对不上（必须修正）',
            ...error.brokenBindings.map((item) => `- ${item}`),
            '',
            '这些标识符在模板里被当作状态使用，但脚本里没有定义（或名字写错）。',
            '请确保：模板里读到的每一个状态 / 计算值 / 方法，都在 <script setup> 中真实声明并赋过值；',
            '不要把低代码页面 JSON 里的属性名（如列表模块的 items）直接当成组件状态来用，',
            '要使用你实际从接口拿到并赋值的那个状态名。',
          ].join('\n')
          if (attempt < COMPONENT_EXPORT_MAX_ATTEMPTS) continue
          throw new Error(
            `${error.message}。已重试 ${COMPONENT_EXPORT_MAX_ATTEMPTS} 次仍存在绑定错位：`
            + '请检查这些状态是否真的声明并赋值，或换一个模型再试。',
          )
        }
        retryFocus = [
          '',
          '### 上一轮未落地的逻辑（必须逐项补齐，并给出 coverage）',
          ...error.units.map((unit) => [
            `- ${unit.id} ${unit.title}`,
            unit.code?.trim() ? `  原逻辑：\n\`\`\`js\n${unit.code.trim()}\n\`\`\`` : `  说明：${unit.note}`,
          ].join('\n')),
          '',
          error.declaredOnly
            ? '注意：上一轮有些条目只在 coverage 里声明了，但文件里找不到对应实现。这次必须真的写进代码，evidence 必须是文件里能搜到的原文片段。'
            : '注意：上一轮这些条目连 coverage 都没返回。这次请为清单里每一项都返回 coverage。',
        ].join('\n')
        // 最后一轮再漏就直接收工（下面统一报错），不能 continue 之后
        // 让 files 还是空的就当成成功返回。
        if (attempt < COMPONENT_EXPORT_MAX_ATTEMPTS) continue
        throw new Error(
          `${error.message}。已重试 ${COMPONENT_EXPORT_MAX_ATTEMPTS} 次仍有 ${error.units.length} 项逻辑没落地：`
          + '请在「自定义提示词」里指明最关键的那几项，或换一个上下文更长、更少跳步的模型再试。',
        )
      }
      if (error instanceof TruncatedOutputError) {
        /**
         * 截断说明模型「想写的」比预算多，原样重试必然再截断一次。
         * 直接翻倍（并至少吃掉上次的推理消耗），让下一次能把正文写完。
         */
        const grown = Math.max(budget * 2, budget + error.reasoningTokens * 2)
        const next = Math.min(COMPONENT_EXPORT_MAX_TOKENS, Math.max(budget + 8000, grown))
        if (next > budget && attempt < COMPONENT_EXPORT_MAX_ATTEMPTS) {
          budget = next
          lastError = `${error.message}，已将预算提高到 ${budget} tokens 重试`
          continue
        }
        // 预算已经顶到上限还写不完，说明这个页面确实太大：继续加预算只是让用户
        // 白等，如实告诉他可以怎么绕过去。
        throw new Error(
          `${error.message}。已到预算上限（${COMPONENT_EXPORT_MAX_TOKENS} tokens）仍写不完整个页面：`
          + '可以在「自定义提示词」里要求拆分（只导出主视图，列表 / 弹窗后续单独导出），'
          + '或换一个推理开销更小的模型再试。',
        )
      }
      if (attempt === COMPONENT_EXPORT_MAX_ATTEMPTS) {
        const missingNote = error instanceof MissingLogicError
          ? '（这不是模型坏了：它把结构写完了但 JS 逻辑没落地。可以在「自定义提示词」里指明哪些逻辑最关键，或换一个上下文更长的模型再试。）'
          : ''
        throw new Error(`组件导出自动重试 ${COMPONENT_EXPORT_MAX_ATTEMPTS} 次后仍失败：${lastError}${missingNote}`)
      }
      // 给短暂的网关/限流错误一个恢复窗口；解析错误则立即进入下一次请求。
      await new Promise((resolve) => setTimeout(resolve, Math.min(1200, attempt * 300)))
    }
  }

  for (const file of files) {
    const target = path.resolve(reference.rootPath, file.path)
    if (target !== reference.rootPath && !target.startsWith(`${path.resolve(reference.rootPath)}${path.sep}`)) throw new Error('模型返回的文件路径超出参考项目目录')
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, file.content, 'utf8')
  }
  return { ok: true, projectName: reference.name, files: files.map((file) => file.path), stack: analyzedStack || undefined }
}
