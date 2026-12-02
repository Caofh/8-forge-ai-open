/**
 * 放大编辑右侧栏「快捷键」页签的清单。
 *
 * 为什么清单要单独一个文件而不是写在组件里：
 *  1. 页签上的条数（「快捷键 2 个」）与列表本身必须同源 —— 写在两处，
 *     以后加一条快捷键忘了改计数，那个数字就是错的；
 *  2. 组件与清单都是「照着按就能用」的东西：键位一旦和 `LowCodeCodeEditor`
 *     里真正注册的 keybinding 不一致，用户按下去什么都不会发生，
 *     而界面上看起来完全正常。两边都从这个文件取，就不会各写一套。
 *
 * 与「快捷编码」的区别（也是它按平台分叉的原因）：
 *  快捷编码里的代码是**插到代码里**的，与平台无关；
 *  这里的键位是**手上的键**，Mac 上是 ⌘ / ⌥，Windows / Linux 上是 Ctrl / Alt。
 *  真正的 keybinding 由 Monaco 的 `KeyMod.CtrlCmd` 翻译，所以清单只影响「显示」。
 */

export type LowCodeShortcut = {
  /** 稳定 id，用于 v-for 的 key */
  id: string
  /** 键帽（按平台不同）：一个字符一个键帽，如 ['⌘', 'D'] */
  keys: string[]
  /** 一条说明的 i18n key：写「什么时候按」，不复述键位（键位就在左边） */
  descKey: string
}

/**
 * 当前是不是 Mac。
 *
 * 用 `navigator.platform` 而不是 `usePlatformCapabilities`：后者的值来自主进程 IPC，
 * 在纯浏览器（UI 验证脚本、将来的 Web 版）里拿不到，会一律落到「不是 mac」，
 * 于是 Mac 上显示成 Ctrl + D。这里只影响显示，判错的代价也就是一个键帽写错。
 */
export const isMacPlatform = /Mac|iPhone|iPad|iPod/i.test(
  typeof navigator === 'undefined' ? '' : navigator.platform,
)

/**
 * 快捷键清单。
 *
 * 两条的共同前提：**以整行为单位**，与选区里具体选中了哪些字符无关 ——
 * 这正好和 Monaco 内置的「复制选区内容」相反，所以必须自己在编辑器里注册，
 * 不能指望默认键位（见 LowCodeCodeEditor.vue 的 registerLineShortcuts）。
 */
export function shortcutList(isMac = isMacPlatform): LowCodeShortcut[] {
  const cmd = isMac ? '⌘' : 'Ctrl'
  const alt = isMac ? '⌥' : 'Alt'
  return [
    {
      id: 'delete-lines',
      keys: [cmd, 'D'],
      descKey: 'lowcode.shortcutDeleteLines',
    },
    {
      id: 'copy-lines-down',
      keys: [alt, cmd, '↓'],
      descKey: 'lowcode.shortcutCopyLinesDown',
    },
  ]
}
