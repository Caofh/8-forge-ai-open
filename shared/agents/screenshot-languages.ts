/**
 * 截图翻译的**目标语言**清单（面板上那个语言下拉框的数据源）。
 *
 * 为什么放在 shared 而不是渲染层：目标语言要跨进程使用 ——
 * 渲染层负责「用户选了哪个」，主进程负责「把它们拼进提示词」。
 * 因此每个选项同时携带：
 *   - `labelKey`：界面显示用的 i18n key（界面语言是中文就显示「中文简体」，英文就显示
 *     "Simplified Chinese"）；
 *   - `native`：该语言自己的写法，作为选项的 tooltip 辅助辨认；
 *   - `promptName`：真正交给模型的英文语言名。
 * 三者放在同一个数据结构里一一对应，避免「界面上加了语言、提示词里漏了」
 * 这类只在用户选中时才暴露的缺陷。
 *
 * 界面文案走 i18n 而不是直接在清单里写中文名：下拉框关着时显示的宽度有限
 *（它在结果标题行里），必须用「中文简体」这种短名；而英文界面下写死中文名不成立。
 *
 * `auto` 保留的是改造前的行为（截图里主要是中文就译成英文、否则译成简体中文），
 * 单独留一个选项让「按内容自动判断方向」仍然可达；但**默认值是简体中文**
 *（需求：默认中文），不再随内容改变方向。
 */

export interface ScreenshotTargetLanguageOption {
  id: ScreenshotTargetLanguageId
  /** 界面文案的 i18n key，例如 `screenshot.targetLanguages.zh-CN`。 */
  labelKey: string
  /** 该语言自己的写法 / 英文名，作为选项 tooltip，供辨认。 */
  native: string
  /** 交给模型的英文语言名；`null` 表示「按内容自动判断」（即 auto）。 */
  promptName: string | null
}

/**
 * 可选的目标语言 id。
 *
 * 手写联合而不是从数组反推（`typeof ARRAY[number]['id']`）：那样会让
 * `id: ScreenshotTargetLanguageId` 与数组的字面量推导互相引用，TS 报
 * 「circularly references itself」。这里把「合法 id 集合」显式写一次，
 * 下面数组再用 `satisfies` 与它对齐，任一处的拼写错误都会在编译期暴露。
 */
export type ScreenshotTargetLanguageId =
  | 'auto'
  | 'zh-CN'
  | 'zh-TW'
  | 'en'
  | 'ja'
  | 'ko'
  | 'fr'
  | 'ru'
  | 'de'
  | 'es'
  | 'it'
  | 'pt'
  | 'pl'
  | 'nl'
  | 'ar'

/**
 * 「自动选择」：不指定目标语言，由模型按内容决定方向。
 * 与 `AgentScreenshotTask` 的旧语义一致（中文→英文、其它→简体中文）。
 */
const AUTO_OPTION: ScreenshotTargetLanguageOption = {
  id: 'auto',
  labelKey: 'screenshot.targetLanguages.auto',
  native: 'Auto',
  promptName: null,
}

/** 默认目标语言选项：简体中文（需求里的「默认中文」）。 */
const DEFAULT_OPTION: ScreenshotTargetLanguageOption = {
  id: 'zh-CN',
  labelKey: 'screenshot.targetLanguages.zh-CN',
  native: 'Simplified Chinese',
  promptName: 'Simplified Chinese',
}

export const SCREENSHOT_TARGET_LANGUAGES = [
  AUTO_OPTION,
  DEFAULT_OPTION,
  { id: 'zh-TW', labelKey: 'screenshot.targetLanguages.zh-TW', native: 'Traditional Chinese', promptName: 'Traditional Chinese' },
  { id: 'en', labelKey: 'screenshot.targetLanguages.en', native: 'English', promptName: 'English' },
  { id: 'ja', labelKey: 'screenshot.targetLanguages.ja', native: 'Japanese', promptName: 'Japanese' },
  { id: 'ko', labelKey: 'screenshot.targetLanguages.ko', native: 'Korean', promptName: 'Korean' },
  { id: 'fr', labelKey: 'screenshot.targetLanguages.fr', native: 'French', promptName: 'French' },
  { id: 'ru', labelKey: 'screenshot.targetLanguages.ru', native: 'Russian', promptName: 'Russian' },
  { id: 'de', labelKey: 'screenshot.targetLanguages.de', native: 'German', promptName: 'German' },
  { id: 'es', labelKey: 'screenshot.targetLanguages.es', native: 'Spanish', promptName: 'Spanish' },
  { id: 'it', labelKey: 'screenshot.targetLanguages.it', native: 'Italian', promptName: 'Italian' },
  { id: 'pt', labelKey: 'screenshot.targetLanguages.pt', native: 'Portuguese', promptName: 'Portuguese' },
  { id: 'pl', labelKey: 'screenshot.targetLanguages.pl', native: 'Polish', promptName: 'Polish' },
  { id: 'nl', labelKey: 'screenshot.targetLanguages.nl', native: 'Dutch', promptName: 'Dutch' },
  { id: 'ar', labelKey: 'screenshot.targetLanguages.ar', native: 'Arabic', promptName: 'Arabic' },
] satisfies ScreenshotTargetLanguageOption[]

/** 面板每次打开时选中的目标语言：简体中文。 */
export const DEFAULT_SCREENSHOT_TARGET_LANGUAGE: ScreenshotTargetLanguageId = DEFAULT_OPTION.id

/**
 * 把外部传进来的值（渲染层的 select value、或旧版本载荷）归一化成合法选项。
 *
 * 非法 / 缺失一律回落到默认语言（简体中文），而不是「原样拼进提示词」：
 * 提示词里出现一个凭空的语言名（甚至字面量 `undefined`）会让译文方向漂移，
 * 这比「用默认语言翻译」糟得多，而且这种失败很难从译文上看出来。
 */
export function resolveScreenshotTargetLanguage(value: unknown): ScreenshotTargetLanguageOption {
  const matched = typeof value === 'string'
    ? SCREENSHOT_TARGET_LANGUAGES.find((option) => option.id === value)
    : undefined
  return matched ?? DEFAULT_OPTION
}
