export type SkillScope = 'global' | 'project'

export interface SkillMeta {
  id: string
  name: string
  description: string
  scope?: SkillScope
  /**
   * 主入口文件在 skill 目录内的相对路径（如 `SKILL.md`、`project/deck/SKILL.md`）。
   *
   * 默认就是 skill 目录根下的 `SKILL.md`；第三方来源的 skill 主入口可能埋在任何一层，
   * 因此这个字段既可以在界面上改成任意相对路径，也会在默认位置缺失时自动落到
   * 搜到的那一份 SKILL.md 上（见 skill-storage 的 resolveSkillEntry）。
   */
  entryPath?: string
}

export interface SkillDetail extends SkillMeta {
  content: string
}

export interface SkillCreatePayload {
  id: string
  name: string
  description: string
  content?: string
}

export interface SkillUpdatePayload {
  id: string
  name: string
  description: string
  content: string
}

/**
 * 「导入 Skill 压缩包」弹窗里展示的预览信息。
 *
 * 用户选完 zip 后先解析一遍包内容（不写盘），把 id / 名称 / 描述摊在弹窗里给他确认，
 * 只有点了「确认导入」才真正解包落盘。`replaced` 为真表示本机已有同 id 目录，确认后会整体覆盖。
 */
export interface SkillPackagePreview {
  /** 用户选中的 zip 绝对路径 */
  filePath: string
  /** zip 文件名（含扩展名），弹窗里做简短展示 */
  fileName: string
  /** 解析出的 skill 元信息（scope 固定 global） */
  skill: SkillMeta
  /** 覆盖安装时为真 */
  replaced: boolean
  /** 压缩包内的文件数量（不含目录） */
  fileCount: number
  /** zip 体积（字节） */
  fileSize: number
}

/**
 * 「导入 Skill 压缩包」的结果。
 *
 * 导入 = 把 zip 解到 `agents/skills/<id>/` 并顺手加入全局启用列表（需求里的「直接应用」），
 * 因此除了 skill 本身还要把最新的启用 id 列表回传给界面，避免它再单独查一次 config。
 * `replaced` 为真表示本机原本就有同 id 的目录，这次是整目录替换（相当于升级）。
 */
export interface SkillImportResult {
  skill: SkillMeta
  enabledSkillIds: string[]
  replaced: boolean
}

export interface SkillPromptSlice {
  id: string
  name: string
  description: string
  /** Absolute SKILL.md path on local disk, for the model to know where this skill lives. */
  path?: string
  /** Full skill instructions. Empty when only passing catalogue metadata. */
  body: string
  scope?: SkillScope
}
