import type {
  DocumentChatApplyState,
  DocumentChatApplyUpdate,
  DocumentChangeSummary,
} from './types'

/**
 * 「已写回正文」状态的合并规则 —— 主进程与渲染层共用同一份实现。
 *
 * 两处必须给出完全一致的结果：渲染层先用它做乐观更新（按钮立刻收起），
 * 主进程随后用它落库（重开文档后读回）。规则一旦在两处各写一半，
 * 就会出现「点完按钮消失了、切走再回来按钮又长出来」这种自相矛盾的界面 ——
 * 而且只在特定操作顺序下复现，极难排查。
 *
 * 为什么需要合并而不是直接覆盖：消息里的 ```markdown 文档块是**逐个**确认的。
 * 模型偶尔会给出多个块，用户可能先把块 1 应用了、再回头应用块 0；
 * 整段覆盖会让先前那个块的记录丢失，按钮重新长出来 —— 而对同一段改写再点一次
 * 「确定」，就是在已经改过的正文上白跑一轮模型调用。
 */
export function mergeDocumentApplyState(
  current: DocumentChatApplyState | undefined,
  update: DocumentChatApplyUpdate,
): DocumentChatApplyState {
  // `result` 是更强的结论（整条消息都是应用轮产出，整条都不该再有按钮），
  // 既不会被单块记录降级覆盖，也会覆盖掉先前的单块记录。
  if (update.kind === 'result') {
    const previous = current?.kind === 'result' ? current : undefined
    // 明细是**覆盖**语义（这一轮应用对应这一份明细），但只在本次确实带了明细时替换：
    // 少一次写入就把已有的明细抹掉，用户看到的改动列表会凭空消失。
    const summary = update.summary ?? previous?.summary
    // 正文快照（撤销用）同理：只在本次带了才替换。撤销那一次写入只带 `reverted`，
    // 若把它当成「不带快照」的新记录，之前存下的两份正文就没了，撤销按钮会消失。
    const before = update.before ?? previous?.before
    const after = update.after ?? previous?.after
    /**
     * `reverted` 是**三重态**，不能写成 `update.reverted ?? previous?.reverted`：
     * 「本轮写入带了正文快照」= 一次新的改写 → `reverted` 必须复位成 false，
     * 上一轮撤销过的标记不能顺着沿用到这一轮（否则新改动一落笔就被标成已撤销）。
     */
    const reverted = update.before !== undefined || update.after !== undefined
      ? Boolean(update.reverted)
      : (update.reverted ?? previous?.reverted ?? false)
    return {
      kind: 'result',
      ...(summary ? { summary } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(reverted ? { reverted: true } : {}),
    }
  }
  if (current?.kind === 'result') return current

  const blocks = current?.kind === 'source' ? [...current.blocks] : []
  const index = blocks.findIndex((item) => item.blockIndex === update.block.blockIndex)
  if (index >= 0) blocks[index] = update.block
  else blocks.push(update.block)
  blocks.sort((a, b) => a.blockIndex - b.blockIndex)
  return { kind: 'source', blocks }
}

/**
 * 某个文档块是否已经应用过（界面据此收起「确定」）。
 *
 * 只看块序号，不看明细：明细已经移到「产出消息」上（见 `DocumentChatApplyState`），
 * 这里再要求 `summary` 存在的话，升级前的老记录（明细记在块上）还好，
 * 新记录却会一律被判成「没应用过」—— 按钮重新长出来。
 */
export function isBlockApplied(
  state: DocumentChatApplyState | undefined,
  blockIndex: number,
): boolean {
  if (!state || state.kind !== 'source') return false
  return state.blocks.some((item) => item.blockIndex === blockIndex)
}

/**
 * 某条消息上「这次改了哪几处」的明细。
 *
 * 只有**产出消息**（`result`）带明细 —— 它是真正把内容写回正文的那一篇，
 * 明细展示在它后面，用户顺着会话读下来就是「这是什么 → 改了哪几处」的顺序。
 */
export function changeSummaryForMessage(
  state: DocumentChatApplyState | undefined,
): DocumentChangeSummary | undefined {
  if (!state || state.kind !== 'result') return undefined
  return state.summary
}

/** 老数据兼容：升级前明细记在**改写结果消息的块**上。
 *
 * 新版不再往那里写，但库里可能已经存着这种记录。读到时把它取出来，
 * 挂在同一条消息上照旧展示 —— 老会话的改动列表不会因为这次调整而消失。
 */
export function legacyBlockSummary(
  state: DocumentChatApplyState | undefined,
  blockIndex: number,
): DocumentChangeSummary | undefined {
  if (!state || state.kind !== 'source') return undefined
  return state.blocks.find((item) => item.blockIndex === blockIndex)?.summary
}
