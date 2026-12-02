/**
 * 「插件市场 · 技能」的数据契约。
 *
 * 目录本身**不在本地硬编码**：每次打开插件的「技能」tab 都由主进程向线上接口拉一次
 * （见 electron/agents/online-skill-market.ts，对应 服务端的 /8ForgeAi/skillMarket/get）。
 * 上架 / 下架 / 改下载地址都只改表，不用发版。
 *
 * 每个条目的 `id` 就是安装后的 Skill 目录名（`agents/skills/<id>/`），因此服务端把它约束成
 * 与 skill-storage 的 SKILL_ID_PATTERN 一致（小写字母 / 数字 / 连字符），客户端取到时还会
 * 再校验一遍。压缩包里如果自带 frontmatter `name`，安装时以目录名为准，保证界面上的
 * 「已安装」判定永远可靠。
 */

/**
 * 安装方式（服务端 `install_type` 字段）：
 *
 * - `zip`：下载 skill 压缩包 → 解包到 `agents/skills/<id>/`（原有方式，逻辑不变）。
 * - `cmd`：在主进程里执行一条**安装指令**（如 `npx dashi-ppt-skill@latest --dir {dir}`），
 *   由这个 npm 包自己把文件写进 skills 目录。用户侧完全无感知：界面上仍然是「安装」按钮，
 *   区别只在于客户端不再下载 zip，而是跑一条命令。
 *
 * 为什么要有第二种：像 dashi-ppt 这类技能的发布方本来就只提供 npx 安装包，
 * 让运营侧另外维护一份 zip 等于多一条容易过期的发布链路。
 *
 * 注意：这是**新增**的可选方式，不是替换。老数据没有 install_type 时按 `zip` 处理，
 * 下载安装链路的每一行代码都保持原样。
 */
export type SkillInstallType = 'zip' | 'cmd'

export interface SkillMarketItem {
  /** 安装后的 Skill id（= 目录名），对应服务端的 skill_key */
  id: string
  /** 展示名称 */
  name: string
  /** 一句话说明，列表里直接展示 */
  description: string
  /**
   * 「资源地址」（服务端 `download_url` 字段）—— 给用户看的那个地址，界面上就是这一行：
   *
   * - `installType === 'zip'`：skill 压缩包地址，也是唯一的安装来源；
   * - `installType === 'cmd'`：这个 skill 的**文档 url**（可以是文档页 / 仓库页，也可以是
   *   可下载的 zip），与安装过程无关，可以为空（空则界面上不出现这一行）。
   */
  downloadUrl: string
  /**
   * 安装指令原文（服务端 `install_command` 字段），**只有 `installType === 'cmd'` 时有值**。
   *
   * 它是实现细节：界面上任何地方都不展示，仅由主进程在执行安装时使用 ——
   * 指令里的 `{dir}` 会被替换成本机 skills 目录（见 electron/agents/skill-market.ts）。
   * `zip` 方式恒为空串。
   */
  installCommand: string
  /** 安装方式，见 SkillInstallType。旧数据 / 脏值一律按 `zip` 处理，保证老链路不变。 */
  installType: SkillInstallType
  /**
   * 主入口路径（服务端 `entry_path` 字段，相对 skill 目录），默认 `SKILL.md`。
   *
   * 第三方来源的 skill 常把主入口放在子目录里（如 `project/deck/SKILL.md`），
   * 安装完成后客户端会把这一项写进本机 `agents/skills/.skill-entries.json`，
   * 之后列表读取、详情编辑、提示注入都指向这份文件。空串按默认值处理。
   */
  entryPath: string
  /**
   * 线上最新版本号（服务端 version 字段，形如 "1.0.0"）。
   * 旧数据可能没有，按空串处理：此时界面上不显示「最新版本」，也不会出现「升级」按钮。
   */
  version: string
  /**
   * 详细介绍（服务端 usage_guide 字段，Markdown）：「详情」弹窗里展示的使用方式与示例。
   * 由运营侧在表里维护，可以为空（空则弹窗里提示「暂无详细介绍」）。
   */
  usageGuide: string
}

/**
 * 列表条目 + 本机安装状态。
 *
 * 拆成 installed / enabled 两个字段而不是一个状态枚举，是因为界面要分别决定
 * 「按钮显示什么」和「按钮能不能点」：未安装 → 安装；已安装未启用 → 启用；
 * 已安装且启用 → 停用。安装中则只由渲染层的本地状态覆盖（不落磁盘）。
 */
export interface SkillMarketEntry extends SkillMarketItem {
  /** 磁盘上已存在 `agents/skills/<id>/SKILL.md` */
  installed: boolean
  /** 已安装且在当前全局启用列表里 */
  enabled: boolean
  /**
   * 本机已安装的版本号。
   *
   * 两个来源，按安装方式区分：
   * - `zip`：安装 / 升级时把当时的线上 `version` 记到 `skill-versions.json`（见
   *   electron/agents/skill-market.ts 的 versionsPath）。**压缩包里没有版本信息**
   *   （SKILL.md 的 frontmatter 只有 name / description），所以只能这样记。
   * - `cmd`：直接读包内 `agents/skills/<id>/SKILL.md` 里写的版本（`当前版本: \`0.4.5\``，
   *   也兼容 frontmatter 的 `version:`），见 parseSkillMarkdownVersion。
   *   指令安装由 npm 包自己写盘，客户端没有别的可靠来源，包内文件就是唯一的事实来源。
   *
   * 空串 = 版本未知（本功能上线前就装好的、手工放进 skills 目录的、或 SKILL.md 里没写版本）。
   */
  installedVersion: string
  /**
   * 是否应显示「升级」按钮。
   *
   * - `zip`：已安装 + 线上有版本号 + 本机版本更低。版本未知时按「需要升级」处理 ——
   *   无法证明它是最新的，而升级只是重新下载并替换目录，代价低；等它被升级一次之后
   *   就会写回版本号，不会再重复提示。
   * - `cmd`：**只要已安装就始终为 true**。指令安装的版本由那个 npm 包（`@latest`）自己决定，
   *   客户端既不知道装上是哪一版，也无法比较，界面上索性不显示「最新版本」，
   *   并把「升级」作为常驻入口 —— 需求里明确要求如此。
   */
  hasUpdate: boolean
}

/**
 * 从 `SKILL.md` 的正文 / frontmatter 里读出版本号。
 *
 * 为什么需要它：`cmd`（指令安装）方式的版本由那个 npm 包自己决定，客户端**没有**任何
 * 可靠的版本来源 —— 所以改成读包内 `SKILL.md`（安装器的产物）。目前线上的约定是正文里
 * 写一行 `当前版本: \`0.4.5\``（dashi-ppt 即如此），同时也兼容 frontmatter 的
 * `version: 1.2.3` 与英文 `Version: 1.2.3`。
 *
 * 识别得很克制，宁可不显示也不要显示错的号：
 * - 必须带 `当前版本` / `版本` / `version` 这类标签（`版本检查脚本:` 这种没有值、或值里
 *   没有数字的行直接跳过）；
 * - 只认 `1.2` / `1.2.3` / `1.2.3-beta.1` 这种**带点**的版本号，`4.x` 这种通配写法不认
 *   （它说的是「适配某大版本」，不是本技能的版本；要求带点也顺带挡掉了 `1000×600` 这类数字）。
 *
 * 返回空串 = 文件里没有版本信息（界面据此显示「未知」，与改动前一致）。
 */
export function parseSkillMarkdownVersion(content: string): string {
  if (!content) return ''
  const text = content.replace(/^\uFEFF/, '')

  /** 从一段文本里取第一个版本号 token，统一去掉 `v` 前缀（与 compareSkillVersion 一致）。 */
  const pickToken = (raw: string) => {
    const matched = raw.match(/\bv?(\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?)\b/i)
    return matched ? matched[1] : ''
  }

  // 1) frontmatter：`version: 1.2.3`（有的包把版本放这里）
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (frontmatter) {
    const line = frontmatter[1].match(/^version\s*:\s*(.+)$/im)?.[1] ?? ''
    const found = pickToken(line)
    if (found) return found
  }

  // 2) 正文：`当前版本: \`0.4.5\`` / `Version: 1.2.3` / `- **版本**：1.2.3`
  const labelPattern = /^[ \t>*+-]*(?:\*\*)?(?:当前版本|版本号|版本|version)(?:\*\*)?[ \t]*[:：][ \t]*(.*)$/gim
  for (const match of text.matchAll(labelPattern)) {
    const found = pickToken(match[1])
    if (found) return found
  }

  return ''
}

/**
 * 比较两个点分版本号（`1.2.10` vs `1.2.9`，允许 `v` 前缀与 `1.2.3-beta` 这类后缀）。
 * 返回 <0 表示 current 更旧，>0 更新，0 相同。非数字段按 0 处理，缺失段按 0 补齐。
 */
export function compareSkillVersion(current: string, latest: string): number {
  const toSegments = (value: string) => value
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((segment) => {
      const numeric = Number.parseInt(segment.replace(/[^0-9].*$/, ''), 10)
      return Number.isFinite(numeric) ? numeric : 0
    })

  const left = toSegments(current)
  const right = toSegments(latest)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  return 0
}

/** 安装 / 启停的统一返回：最新条目 + 最新的全局启用 id 列表 */
export interface SkillMarketMutationResult {
  entry: SkillMarketEntry
  enabledSkillIds: string[]
}
