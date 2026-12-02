/**
 * 模型请求体的序列化：逐条缓存 + 顶层手工拼接。
 *
 * 背景（实测，49.5MB 会话 / 71 条消息 / 48.9M base64 字符）：
 * chatOpenAIWithTools / chatAnthropicWithTools 每发送一轮都要把整个 requestBody
 * 做一次 JSON.stringify。实测单次 114ms，而一轮对话最多 5 轮（MAX_TOOL_ITERATIONS），
 * 累计约 545ms，全部同步阻塞主进程。
 *
 * 成本几乎全在「编码 messages 数组」这一步：messages 里的图片是
 * `data:image/png;base64,<约 1.9M 字符>` 的长字符串，JSON 编码器必须逐字符扫描、
 * 判断转义、再拷进结果。而一轮对话内绝大多数消息是**同一个对象**
 * （toApiMessages 在循环外只调用一次，循环内只整体替换 apiMessages[0] 与尾部追加），
 * 内容根本不会变 —— 等于把同样的 49MB 重复编码 5 次。
 *
 * 因此把编码拆开：
 *  - messages 的每个元素各编码一次，结果按**对象引用**缓存（WeakMap）；未变化的
 *    消息下一轮直接复用上次的 JSON 片段（实测命中后单轮 13ms）；
 *  - 顶层其余字段（model / tools / stream 等）都是小对象，正常 stringify；
 *  - 最后逐个键拼接成 `{...}`，拼出的字节与 `JSON.stringify(requestBody)` **完全一致**
 *    （在真实 49MB 体量上逐字节验证过）。
 *
 * 为什么不用 JSON.rawJSON：Node 22 的 rawJSON 只接受原始值（数字 / 字符串 /
 * 布尔 / null），传对象或数组会直接抛 SyntaxError，无法承载 messages 数组。
 *
 * 内存代价：缓存的 JSON 片段与「被引用的消息对象」同生命周期。一轮对话的消息对象
 * 在回合结束后即被释放，缓存随之消失；回合期间额外驻留一份约等于会话 JSON 体积的
 * 字符串（49MB 会话 → 约 49MB）。相比每轮省下的约 480ms 主线程阻塞，这个代价可以接受。
 *
 * 正确性前提：**消息一旦放入 messages 数组就不再被原地修改**，只会整体替换
 * （`apiMessages[0] = {...}`）或追加（`apiMessages.push(...)`）。openai-agent.ts /
 * anthropic-agent.ts 均满足该前提（循环内的 system 消息靠整体替换更新、追加的
 * tool 结果也是新对象）。若将来出现原地改字段的写法，必须同步让本缓存失效。
 */

/**
 * 消息对象的 JSON 片段缓存。
 *
 * 键是消息对象本身，因此条目随消息对象一起被 GC 回收，不需要也不应该手工清理。
 * 两个 agent 的 ApiMessage 类型不同，但按对象引用缓存互不干扰。
 */
const apiMessageJsonCache = new WeakMap<object, string>()

function encodeApiMessage(message: object): string {
  const cached = apiMessageJsonCache.get(message)
  if (cached !== undefined) return cached
  const json = JSON.stringify(message)
  apiMessageJsonCache.set(message, json)
  return json
}

/** 把 messages 数组编码成 `[a,b,...]`，尽量复用每条消息上一次的编码结果。 */
function encodeMessagesArray(apiMessages: readonly unknown[]): string {
  if (!apiMessages.length) return '[]'
  const parts = new Array<string>(apiMessages.length)
  for (let index = 0; index < apiMessages.length; index += 1) {
    const message = apiMessages[index]
    // 只有对象才可能被同一个引用复用。标量元素（真实调用路径不会出现）直接编码。
    parts[index] = message !== null && typeof message === 'object'
      ? encodeApiMessage(message)
      : JSON.stringify(message)
  }
  return `[${parts.join(',')}]`
}

/**
 * 与 `JSON.stringify(requestBody)` 逐字节等价的请求体序列化。
 *
 * 只用于「普通对象字面量」请求体（无 toJSON、无循环引用）；不满足条件时自动
 * 回退到原生 JSON.stringify，保证行为不变。
 *
 * @param requestBody 请求体
 * @param messagesKey messages 所在的键名，openai / anthropic 都是 'messages'
 */
export function serializeRequestJson(
  requestBody: Record<string, unknown>,
  messagesKey = 'messages',
): string {
  const messages = requestBody[messagesKey]
  if (
    !Array.isArray(messages)
    || typeof (requestBody as { toJSON?: unknown }).toJSON === 'function'
  ) {
    return JSON.stringify(requestBody)
  }

  const parts: string[] = []
  for (const [key, value] of Object.entries(requestBody)) {
    if (key === messagesKey) {
      parts.push(`${JSON.stringify(key)}:${encodeMessagesArray(messages)}`)
      continue
    }
    // 单键包裹再取内层：转义与「跳过 undefined / 函数 / symbol」的语义
    // 与整体 stringify 完全一致（JSON.stringify({k: undefined}) === '{}'）。
    const piece = JSON.stringify({ [key]: value })
    if (piece === '{}') continue
    parts.push(piece.slice(1, -1))
  }
  return `{${parts.join(',')}}`
}
