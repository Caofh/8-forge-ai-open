/**
 * 给「在普通 node 里 import electron 主进程代码」用的最小 `electron` 桩模块。
 *
 * `electron/lowcode/ai.ts` 只做纯逻辑（拼提示词 / 归一化协议），但它顶层
 * `import { completeJson } from './model'`，而 `model.ts` 又 `import { net } from 'electron'`
 * —— 一旦真的去解析 `electron`，普通 node 会报「Cannot find module 'electron'」
 * （那个包只在 electron 运行时里成立）。
 *
 * 所以验证脚本用 jiti 的 `alias: { electron: <本文件> }` 把它指过来。
 * 只实现被 import 到的那几个名字，行为一律「什么都不做」：
 * `normalizeProtocol` 不碰网络，也不会走到这些函数里。
 *
 * 注意：这不是给运行时代码用的，只在 `scripts/lowcode-verify-*.mjs` 里引用。
 */
export const net = {
  /** 被 `agentFetch` 引用；验证脚本里永远不会真的发请求 */
  request: () => {
    throw new Error('electron net stub：这次验证不应该发请求')
  },
}

export const app = {
  isPackaged: false,
  getPath: (name) => `/tmp/lowcode-verify-${name}`,
}

export const ipcMain = {
  handle() {},
  on() {},
}

export default { net, app, ipcMain }
