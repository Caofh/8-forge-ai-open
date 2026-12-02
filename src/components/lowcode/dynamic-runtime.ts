/**
 * 预览 / 产物里的「浏览器运行时」。
 *
 * 静态页不需要它：数据在配置阶段就算好、直接烘进 DOM。但只要页面里出现
 * **动态数据**或**事件**，产物就必须在浏览器里再跑一小段脚本：
 *
 *   - 动态数据：按 `dataSources` 自己请求接口 → 跑 `initActions` → 重新渲染该模块；
 *   - 事件：给带 `data-lc-el` 的元素挂 click / hover，执行用户写的 JS。
 *
 * ── 为什么这里还要再写一份渲染逻辑 ────────────────────────────────────
 * 画布用 Vue 模板、静态预览用 `preview-renderer.ts`。动态页没法复用它们：
 * 产物必须是**一个可以双击打开的 HTML 文件**，不能依赖应用 bundle、不能用
 * `<script type="module">`（file:// 下被 CORS 拦掉）。所以这里是一段纯 ES5 风格
 * 的 IIFE，体积小、无依赖，class 名与另两处保持一致。
 *
 * 代价是「同一模板有三份画法」，所以约束是：
 *  1. 新增内置模板时三处都要补（`LowCodeBlockView` / `preview-renderer` / 这里）；
 *  2. 取值兜底统一走 `mappedField` 的等价实现（字段映射优先，再按候选词猜）；
 *  3. 事件目标统一用 `data-lc-el` + `data-lc-row`，三处一致。
 */

import type {
  LowCodeBlockInstance,
  LowCodePage,
  LowCodeProtocol,
  LowCodeRequestOverride,
} from '@shared/lowcode/types'
import { blockVars, propAliasOf } from '@shared/lowcode/vars'
import { blockInitCode, codeFetchSourceIds, pageInitCode } from '@shared/lowcode/utils'
import { callKeyOf, pageCallsOf } from '@shared/lowcode/request'

/** 一个模块在运行时需要知道的全部信息（不含已解析的数据） */
export interface RuntimeBlock {
  id: string
  /** 渲染引擎：builtin 走模板名，html 走模板字符串 */
  engine: 'builtin' | 'html'
  /** engine = builtin 时是模板名，engine = html 时是模板串 */
  template: string
  /** 属性绑定原样带上（运行时自己求值） */
  props: Record<
    string,
    | { kind: 'literal'; value: unknown }
    | {
        kind: 'binding'
        sourceId?: string
        path?: string
        /** 这次调用的参数覆盖（同一接口的不同模块各带一套） */
        request?: LowCodeRequestOverride
      }
  >
  fieldMap?: Record<string, string>
  dataMode: 'static' | 'dynamic'
  /**
   * 静态模块**构建时烘焙进 DOM 的属性值**。
   *
   * 为什么重绘需要它：静态模块的绑定值在产物里没有接口数据（它选的就是静态），
   * 一旦有代码改了某个值触发重绘，实时求值路径会把其余绑定属性算成 undefined，
   * 整块内容就被刷成空白了。带上这份底稿，重绘才能「只改该改的、其余保持原样」。
   *
   * 动态模块不带：它的值本来就该实时算，带底稿反而会让旧数据复活。
   */
  baked?: Record<string, unknown>
  /**
   * 模块备注名与协议 id —— 只为了 `ctx.block` 能回答「我是谁」。
   *
   * 不给的话事件代码里只能拿到 id（一串 UUID），排查时必须回编辑器对着看；
   * 有了备注名，`ctx.log(ctx.block.title)` 打出来的日志直接可读。
   */
  title?: string
  protocolId?: string
  /**
   * 这个模块自己的初始化代码。
   *
   * 运行顺序：页面初始化代码 → 各模块初始化代码（按 blocks 顺序）→ 渲染 / 绑定事件。
   * 所以它写进基座的值，本模块的属性绑定（读基座那一档）与事件里的 ctx.page 都能读到。
   * 没配就不带这个字段（产物 JSON 越小越好）。
   */
  initCode?: string
  /**
   * 该模块声明的全局变量：变量名 → 取值规则（数据源 + 路径）。
   *
   * 运行时把它们挂到 `window.__LC_MODULES__[blockId]` 下，并在执行这个模块的
   * 事件代码时作为**函数形参**注入 —— 于是代码里能直接写 `articles`，
   * 又不会和别的模块同名变量互相踩。规则与 `shared/lowcode/vars.ts` 一致。
   */
  vars?: Record<string, { sourceId: string; path: string; key: string }>
  /**
   * 「变量名 → 属性 key」别名表（如 `{ titleMain: 'sub' }`）。
   *
   * 用户在属性面板上看到的是变量名，照着它写 `ctx.setProp('titleMain', v)`
   * 是很自然的动作；而真实属性 key 是 `sub`。带上这张表，两种名字都能改到同一处。
   * 只在真有变量时下发（产物 JSON 越小越好）。
   */
  aliases?: Record<string, string>
  /** 需要挂事件的元素与代码 */
  events?: Array<{ target: string; trigger: 'click' | 'hover'; code: string }>
}

/** 产物里要发的一次调用（运行时按 key 存结果，key 与编辑器一致） */
export interface RuntimeCall {
  key: string
  sourceId: string
  request?: LowCodeRequestOverride
  /**
   * 发起这次调用的模块 id（只有模块绑定才有）。
   *
   * 运行时用它定位 `{{@变量}}` 的命名空间；初始化动作 / 全局变量这类调用没有它，
   * 于是 `{{@x}}` 在那里一律取不到 —— 与「页面级不存在本模块变量」一致。
   */
  blockId?: string
}

export interface RuntimePayload {
  /** 页面级：数据源、初始化、基座底稿 */
  dataSources: LowCodePage['dataSources']
  initActions: LowCodePage['initActions']
  baseData: Record<string, unknown>
  /**
   * 页面初始化代码：产物启动时的**第一段**被执行的东西，
   * 早于接口请求 / 初始化注入 / 事件绑定。空串表示没配（产物里也不带这个字段）。
   */
  initCode?: string
  /**
   * 启动时要发的调用清单（已按 `sourceId + 参数指纹` 去重）。
   *
   * 之前运行时是「把页面用到的接口各请求一次」，于是同一个接口被两个模块
   * 以不同参数调用时只会发一次请求。现在按调用清单发，几条调用就几个请求。
   */
  calls: RuntimeCall[]
  blocks: RuntimeBlock[]
}

/**
 * 一个模块的全局变量表（变量名 → 取值规则），空表返回 undefined ——
 * 运行时不带 `{}` 字段，产物 JSON 小一点，`if (block.vars)` 的判断也更直观。
 */
export function varsOf(block: LowCodeBlockInstance): Record<string, { sourceId: string; path: string; key: string }> | undefined {
  const vars = blockVars(block)
  if (!vars.length) return undefined
  const output: Record<string, { sourceId: string; path: string; key: string }> = {}
  for (const item of vars) {
    /**
     * 变量带上「它那次调用的结果键」（`key`）。
     *
     * 只带 sourceId 的话，同一个接口在列表上配 `type=1`、在图表上配 `type=2` 时，
     * 两个模块的变量都会读到同一份缓存（先算出来的那次），
     * 于是「图表的变量其实是列表的数据」—— 而这种错在产物里完全看不出来。
     */
    output[item.name] = {
      sourceId: item.sourceId,
      path: item.path,
      key: callKeyOf(item.sourceId, item.request, block.id),
    }
  }
  return output
}

/**
 * 一个模块的「变量名 → 属性 key」别名表，空表返回 undefined。
 *
 * 与 `varsOf` 同一条思路：产物里不带空对象，运行时用 `if (block.aliases)` 判断。
 */
export function aliasesOf(block: LowCodeBlockInstance): Record<string, string> | undefined {
  const alias = propAliasOf(block)
  return Object.keys(alias).length ? alias : undefined
}

/**
 * 把页面「编译」成运行时载荷：丢掉已算好的值，只保留规则。
 *
 * `dataSources` 里**接口只带页面真正用得到的那几条**（`usedSourceIds`）。
 * 之前是全量下发，于是「页面上留了两条还没接线的接口草稿」也会被产物请求一遍：
 * 用户打开预览，DevTools 里看到三个请求，而实际只有接口3的数据被用到。
 * 更要紧的是草稿接口一旦报错（缺 token / 跨域），失败提示会盖在产物上，
 * 让人以为正在用的那个接口坏了。
 *
 * 基座源一律保留：它是内存取值、不发请求，剔掉没有收益；反过来，
 * 少带一条「初始化动作引用了但模块没直接引用」的基座源，就会让注入拿到空值。
 * 这条规则与编辑器侧 `useLowCodePage.resolveAll` 完全一致。
 */
export function buildRuntimePayload(
  page: LowCodePage,
  protocols: LowCodeProtocol[],
  /**
   * blockId → 构建时已解析的属性值（静态模块烘进 DOM 的那一份）。
   *
   * 只给静态模块用，且只在「这个静态模块配了代码 / 有事件」时才有意义 ——
   * 那种模块将来可能被代码改一个值触发重绘，重绘时其余属性必须还有值可用。
   * 不给就退化成老行为（静态模块不参与重绘），产物不会因此变大。
   */
  values?: Record<string, Record<string, unknown>>,
): RuntimePayload {
  const protocolMap = new Map(protocols.map((item) => [item.id, item]))
  const blocks: RuntimeBlock[] = []
  for (const block of page.blocks ?? []) {
    if (block.visible === false) continue
    const protocol = protocolMap.get(block.protocolId)
    if (!protocol) continue
    blocks.push({
      id: block.id,
      engine: protocol.render.engine,
      template: protocol.render.template,
      props: block.props as RuntimeBlock['props'],
      fieldMap: block.fieldMap,
      dataMode: block.dataMode === 'dynamic' ? 'dynamic' : 'static',
      /**
       * 静态模块带上「构建时烘焙进 DOM 的那份值」。
       *
       * 只有静态模块需要：它不参与实时求值，重绘时若没有底稿，绑定属性会被算成
       * undefined，整块内容刷成空白。动态模块不带 —— 它的值本来就该实时算，
       * 带底稿会让上一次构建的旧数据复活。
       */
      ...(block.dataMode !== 'dynamic' && values?.[block.id]
        ? { baked: values[block.id] }
        : {}),
      /** ctx.block 要回答「我是谁」—— 备注名与协议 id 只有编辑器侧知道 */
      ...(block.title ? { title: block.title } : {}),
      ...(block.protocolId ? { protocolId: block.protocolId } : {}),
      /** 只有真配了代码才带上（空串等于没配，运行时也就不执行） */
      ...(blockInitCode(block).trim() ? { initCode: blockInitCode(block) } : {}),
      vars: varsOf(block),
      /** 变量名 → 属性 key：用户在面板上看到的是变量名，两种名字都要能改到 */
      ...(aliasesOf(block) ? { aliases: aliasesOf(block) } : {}),
      events: (block.events ?? [])
        .filter((event) => event.enabled !== false && (event.code ?? '').trim())
        .map((event) => ({ target: event.target, trigger: event.trigger, code: event.code })),
    })
  }
  /**
   * 调用清单：与编辑器共用的同一份规则（`pageCallsOf`）。
   *
   * 清单本身就是「页面真正用得到的那几条」（未接线的草稿接口不会进来），
   * 因此 `dataSources` 可以直接按清单裁剪 —— 既不会再请求草稿接口，
   * 也不会漏掉「只被初始化动作引用」的那条。
   */
  const calls = pageCallsOf(page).map((call) => ({
    key: call.key,
    sourceId: call.sourceId,
    request: call.request,
    ...(call.blockId ? { blockId: call.blockId } : {}),
  }))
  const callIds = new Set(calls.map((call) => call.sourceId))
  /**
   * 代码里 `ctx.fetch('xxx')` 点名的接口也要留在产物里。
   *
   * 上面那份清单只统计声明式用法（绑定 / 变量 / 初始化动作），而「只在代码里取一次数」
   * 的接口在清单里不存在 —— 只按清单裁剪的话，产物里 `ctx.fetch` 会直接报
   * 「数据源不存在」，编辑器里却完好（编辑器用的是完整 dataSources）。
   * 它们不进 `calls`：那是「页面一打开就该发的请求」，事件里点一下才取的不算。
   */
  const codeFetchIds = codeFetchSourceIds(page)
  return {
    dataSources: (page.dataSources ?? []).filter(
      (source) => source.kind === 'base' || callIds.has(source.id) || codeFetchIds.has(source.id),
    ),
    initActions: (page.initActions ?? []).map((action) => ({
      id: action.id,
      key: action.key,
      sourceId: action.sourceId,
      path: action.path,
      value: action.value,
    })),
    baseData: page.baseData ?? {},
    // 只有真配了才带上（产物 JSON 越小越好；空串等于没配，运行时也就不执行）
    ...(pageInitCode(page).trim() ? { initCode: pageInitCode(page) } : {}),
    calls,
    blocks,
  }
}

/**
 * 运行时脚本本体。
 *
 * 写成普通字符串而不是函数 `toString()`：打包压缩后函数名会被改，
 * `toString()` 出来的代码引用的是压缩后的标识符，一旦有同名遮蔽就会静默错乱。
 * 字符串常量虽然「不在类型检查范围内」，但它是产物的一部分，稳定优先。
 */
export const RUNTIME_SCRIPT = String.raw`
(function () {
  var payload = window.__LC_PAGE__;
  if (!payload) return;

  /* ---------------------------------------------------------- 小工具 */

  /**
   * 拆分取值路径，规则必须与 shared/lowcode/utils.getByPath 完全一致。
   *
   * 关键在 trim()：属性面板里手写的路径常带空格（data[0]. article_name），
   * 编辑器侧会 trim，所以「一开始」能取到值；运行时这里若不 trim，段名就成了
   * 「 article_name」，接口回来一重绘取值变成 undefined，标题回落成兜底文案 ——
   * 表现正是「开始是对的，接口请求完又变回标题了」。
   */
  function segsOf(path) {
    return String(path == null ? '' : path)
      .replace(/\[(\d+)\]/g, '.$1')
      .split('.')
      .map(function (item) { return item.trim(); })
      .filter(Boolean);
  }

  function get(obj, path) {
    if (!path) return obj;
    if (obj == null) return undefined;
    var segs = segsOf(path);
    var cur = obj;
    for (var i = 0; i < segs.length; i++) {
      if (cur == null) return undefined;
      cur = cur[segs[i]];
    }
    return cur;
  }

  /* 与 shared/lowcode/utils.setByPath 同规则：中间层缺失时按下一段是否数字补 [] 或 {} */
  function set(obj, path, value) {
    var segs = segsOf(path);
    if (!segs.length) return;
    var cur = obj;
    for (var i = 0; i < segs.length - 1; i++) {
      var nextIsIndex = /^\d+$/.test(segs[i + 1]);
      var existing = cur[segs[i]];
      if (existing == null || typeof existing !== 'object') {
        cur[segs[i]] = nextIsIndex ? [] : {};
      }
      cur = cur[segs[i]];
    }
    cur[segs[segs.length - 1]] = value;
  }

  /**
   * 「读本模块变量」的哨兵 sourceId 与路径拆分（与 shared/lowcode/vars.ts 同一规则）。
   *
   * 产物是纯 ES5 字符串、不能 import，所以这里内联一份；改动时两处必须同步，
   * 否则会出现「编辑器里显示、导出后空白」。
   */
  var MODULE_VAR_SOURCE = '__module_vars__';

  function splitVarPath(path) {
    var text = String(path == null ? '' : path).trim();
    if (!text) return { name: '', rest: '' };
    var match = /^([^.[\]]+)([\s\S]*)$/.exec(text);
    if (!match) return { name: '', rest: '' };
    return { name: match[1].trim(), rest: match[2].replace(/^\./, '').trim() };
  }

  function esc(v) {
    if (v == null) return '';
    return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toArray(v) {
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      var preferred = ['list', 'rows', 'items', 'data', 'records', 'results'];
      for (var i = 0; i < preferred.length; i++) {
        if (Array.isArray(v[preferred[i]])) return v[preferred[i]];
      }
      for (var k in v) { if (Array.isArray(v[k])) return v[k]; }
    }
    return [];
  }

  function normKey(k) { return String(k).replace(/[^a-zA-Z0-9]/g, '').toLowerCase(); }

  /* 与 shared/lowcode/utils.rowField 同规则：先精确命中，再包含匹配 */
  function rowField(row, keys, fallback) {
    if (row == null) return fallback || '';
    if (typeof row !== 'object') return String(row);
    var i, v;
    for (i = 0; i < keys.length; i++) {
      v = row[keys[i]];
      if (v != null && v !== '') return String(v);
    }
    var entries = [];
    for (var k in row) { if (row[k] != null && row[k] !== '') entries.push([k, row[k]]); }
    for (i = 0; i < keys.length; i++) {
      var needle = normKey(keys[i]);
      if (!needle) continue;
      for (var j = 0; j < entries.length; j++) {
        if (normKey(entries[j][0]).indexOf(needle) >= 0) return String(entries[j][1]);
      }
    }
    return fallback || '';
  }

  function mapped(row, role, fieldMap, keys) {
    if (row == null) return '';
    if (typeof row !== 'object') return String(row);
    var f = fieldMap && fieldMap[role];
    if (f && row[f] != null && row[f] !== '') return String(row[f]);
    return rowField(row, keys, '');
  }

  /**
   * 把 fieldMap 里的「角色名 → 真实字段名」补到每一行上。
   *
   * 为什么需要：HTML 模板模块的模板里写的是 {{this.title}} 这种角色名，
   * 宿主改不了它的模板，只能在数据侧把 type_name 复制一份成 title。
   * 与 shared/lowcode/utils 的 applyFieldAliases 同一套规则（含数组/非对象跳过）。
   */
  function aliasRows(rows, fieldMap) {
    if (!fieldMap || !rows) return rows;
    var entries = [];
    for (var role in fieldMap) { if (fieldMap[role]) entries.push([role, fieldMap[role]]); }
    if (!entries.length) return rows;
    return rows.map(function (row) {
      if (row == null || typeof row !== 'object' || Array.isArray(row)) return row;
      var patched = {};
      for (var k in row) patched[k] = row[k];
      for (var i = 0; i < entries.length; i++) {
        var field = row[entries[i][1]];
        if (field !== undefined) patched[entries[i][0]] = field;
      }
      return patched;
    });
  }

  /* ---------------------------------------------------------- 数据 */

  var base = {};
  for (var bk in payload.baseData) base[bk] = payload.baseData[bk];
  /* ---------------------------------------------------------- 数据驱动重绘 */

  /**
   * 「改数据 → 自动重绘」的中枢。
   *
   * 运行时里的 base 是个普通对象，写它不会通知任何人 —— 这正是
   * 「代码里改了值、页面上一点反应都没有」的根因。用户只能绕过去直接改 DOM，
   * 而改 DOM 又会被下一次接口轮询重绘覆盖。这里把通知补上：
   *
   *  - ctx.set(key, value)   → 改基座 + 标脏（整页）
   *  - page.xxx = value       → 同上（page 是带写陷阱的代理）
   *  - ctx.setProp(key, value)→ 只改本模块的属性值 + 只重绘本模块
   *  - ctx.refresh()          → 手动整页重绘（原地改了数组/对象之后用）
   *
   * 为什么合批：一段代码里连写五六次 ctx.set 是常态，写一次画一次会把首屏
   * 白闪好几遍，也白白多跑几轮事件绑定。这里统一标脏、在本轮同步代码跑完后
   * 的微任务里重绘一次，用户看到的是最终状态，中间过程不闪。
   */
  var RENDER_PENDING = false;
  /** 待重绘的模块；allDirty 为真时表示整页 */
  var dirtyBlocks = {};
  var allDirty = false;
  /** 已发生的重绘次数：控制台与自动化验证都靠它判断「到底重绘了没有」 */
  var RENDER_COUNT = 0;

  /**
   * 模块级属性覆盖：blockId → { 属性名: 值 }。
   *
   * 与 base 的区别是作用范围：base 是页面共享的数据，一个模块改了别的模块也变；
   * 这里只影响一个模块自己，用来做「这张卡片显示成我算出来的样子」这类局部改写。
   * 优先级最高（在 base 与接口数据之上）—— 用户显式写的一次不该被数据源盖掉。
   */
  var PROP_OVERRIDES = {};

  /**
   * 「变量名 → 属性 key」别名表：blockId → { 变量名: 属性key }。
   *
   * 属性面板上配了全局变量之后，用户看到的那个名字在页面上是「显示成这个变量」
   * 的意思，很自然会照着它写 ctx.setProp('titleMain', 888)。但真实属性 key 是 sub，
   * 直接按 key 查不到 → 写进一个不存在的属性 → 页面毫无反应且不报错。
   * 运行时因此把变量名也认成该属性的别名（别名表随 payload 下发，见 block.aliases）。
   */
  var PROP_ALIAS = {};
  payload.blocks.forEach(function (block) {
    if (block.aliases) PROP_ALIAS[block.id] = block.aliases;
  });

  /**
   * 首次渲染是否已经发生。
   *
   * 用来守住一条既有规则：**数据回来之前不重绘动态模块**（那时画的是空骨架，
   * 提前重绘纯属白画一遍）。页面/模块初始化代码在启动阶段就会 ctx.set，
   * 若不 gate 住，动态模块会被这些写入提前刷成空内容。
   * 静态模块不受这条限制 —— 它本来就靠烘焙值显示，重绘是它唯一的更新途径。
   */
  var DATA_READY = false;

  /** 重绘整页（或指定的几个模块）。给 ctx.refresh 用的入口 */
  function refresh(blockId) {
    markDirty(blockId || null);
  }

  function markDirty(blockId) {
    if (!blockId) allDirty = true;
    else dirtyBlocks[blockId] = true;
    scheduleRender();
  }

  function scheduleRender() {
    if (RENDER_PENDING) return;
    RENDER_PENDING = true;
    var run = function () {
      RENDER_PENDING = false;
      var ids = [];
      for (var id in dirtyBlocks) ids.push(id);
      var every = allDirty;
      dirtyBlocks = {};
      allDirty = false;
      rerender(every ? null : ids);
    };
    /* 微任务合批；没有 Promise 的环境退化成 0ms 定时器，行为一致只是晚一帧 */
    if (typeof Promise !== 'undefined') Promise.resolve().then(run);
    else setTimeout(run, 0);
  }

  /** 这个模块有没有「绑定」（需要数据源 / 基座才能求值）的属性 */
  function hasBindingProps(block) {
    for (var k in block.props) {
      var entry = block.props[k];
      if (entry && entry.kind === 'binding') return true;
    }
    return false;
  }

  /**
   * 真正重绘。
   *
   * 静态模块也被纳进来：它虽然「数据在设计期就烘好了」，但用户完全可以在代码里
   * 改它的值（ctx.set 改基座、ctx.setProp 直接改属性），不重绘就永远看不到效果。
   *
   * 但静态模块要分两种：
   *  - 有绑定属性的：实时求值在产物里算不出值（产物没有配置阶段的数据），
   *    必须靠 payload 里的 baked 底稿才画得回来；没有底稿就跳过，
   *    否则重绘会把烘好的内容刷成空白；
   *  - 全是字面量的：实时求值就能算出正确结果，随时可以重绘。
   */
  function rerender(ids) {
    var list = payload.blocks || [];
    for (var i = 0; i < list.length; i++) {
      var block = list[i];
      if (ids && ids.indexOf(block.id) < 0) continue;
      /**
       * 动态模块在「数据还没回来」时不重绘：那时页面上是空骨架，
       * 重绘一遍没有意义，还会把初始化代码刚写进去的内容闪一下。
       */
      if (block.dataMode === 'dynamic' && !DATA_READY) continue;
      if (block.dataMode !== 'dynamic' && !block.baked && hasBindingProps(block)) continue;
      inject(block);
    }
    RENDER_COUNT++;
    publishAllVars();
  }

  /** 写基座 + 标脏（不对每一条 set 分别重绘，靠 scheduleRender 合批） */
  function writeBase(key, value) {
    set(base, key, value);
    markDirty(null);
    return value;
  }

  /**
   * 改本模块的一个属性值（优先级高于数据源与基座）。
   *
   * 名字先按属性 key 认，再按「变量名 → 属性 key」的别名认：
   * 属性面板上给某个绑定配了全局变量之后，用户看到的名字是变量名（titleMain），
   * 不是属性 key（sub）。两种写法都应该改到同一处，否则照着自己看到的名字写
   * 得到的是「静默无效」——不报错、不生效，最难自己查。
   *
   * 两个名字都不认识时给一条 console.warn 并列出可用名字：
   * 静默丢弃会让用户以为「改了数据不会重绘」，而真实原因是名字写错了。
   */
  function setProp(block, key, value) {
    var name = String(key == null ? '' : key).trim();
    var over = PROP_OVERRIDES[block.id] || (PROP_OVERRIDES[block.id] = {});
    if (!name) return value;
    if (!block.props || !(name in block.props)) {
      var alias = PROP_ALIAS[block.id];
      var target = alias && alias[name];
      if (target) {
        over[target] = value;
        markDirty(block.id);
        return value;
      }
      var known = [];
      for (var k in block.props) known.push(k);
      if (alias) { for (var a in alias) known.push(a + '→' + alias[a]); }
      console.warn('[lowcode] ctx.setProp("' + name + '") 不是这个模块的属性名，已忽略。可用：'
        + known.join(' / ') + '（模块 ' + block.id + '）');
      return value;
    }
    over[name] = value;
    markDirty(block.id);
    return value;
  }

  /**
   * page 的写入代理。
   *
   * 没有它，用户写 page.titleMain = 'x' 就是一次「静默修改」—— 值确实变了，
   * 但没有人知道该重绘，页面上什么都看不到。有了代理，赋值与 delete 都会标脏。
   *
   * 读一律透传（含 Object.keys / JSON.stringify 这类反射操作）。
   * 数组 / 深层对象的原地修改（page.items.push(x)）不经过 set 陷阱 —— 那是
   * 代理的能力边界，处理它的正确写法是改完调一次 ctx.refresh()。
   */
  var pageView = base;
  if (typeof Proxy === 'function') {
    try {
      pageView = new Proxy(base, {
        set: function (target, key, value) {
          target[key] = value;
          markDirty(null);
          return true;
        },
        deleteProperty: function (target, key) {
          delete target[key];
          markDirty(null);
          return true;
        }
      });
    } catch (e) {
      pageView = base;
    }
  }

  /**
   * 把基座挂到 window 上，供人在控制台里核对。
   *
   * 挂的是**代理**而不是原始对象：控制台里手敲 __LC_BASE__.title = 'x'
   * 也能触发重绘，排查「是数据没改到、还是改了没渲染」时很好用。
   */
  try { window.__LC_BASE__ = pageView; } catch (e) {}
  /**
   * 结果表：**按调用键**索引，不按数据源 id。
   *
   * 同一个接口在列表上配 type=1、在图表上配 type=2 时，那是两次真实请求，
   * 两份结果必须共存；按 sourceId 索引会让后到的覆盖先到的，
   * 表现就是「两个模块显示同一份数据」。键的算法与编辑器
   * （shared/lowcode/request.callKeyOf）完全一致。
   */
  var resolved = {};
  /**
   * 每条调用**上次取数完成**的时刻（按调用键记）。
   *
   * 轮询要按各接口自己的 refreshInterval 判断「这条到点没有」，就必须有一个
   * 逐条的时间基准；只记一个全局心跳的话，结果是「所有调用一起刷」。
   * 与编辑器侧 resolved[key].updatedAt 同义，失败也照样更新 —— 否则一个
   * 一直失败的接口会被每一跳重试，把心跳变成打爆服务端的重试器。
   *
   * 注意：这段代码整体住在一个 String.raw 模板里，注释里不能出现反引号，
   * 否则模板字符串会提前收尾（表现为构建后产物脚本语法错误）。
   */
  var fetchedAt = {};
  /**
   * 运行时启动时刻。
   *
   * 首屏请求发出后、结果回来前，fetchedAt 还是空的；此时若把「没记时间」
   * 当成 0，now - 0 一定大于任何间隔，于是轮询第一轮会把**所有**调用再打一遍
   * —— 填了 60 秒的接口会莫名其妙请求两次。以启动时刻作为兜底基准即可。
   */
  var startedAt = Date.now();
  /** 正在请求中的调用键，防首屏与轮询撞在一起重复发 */
  var inflight = {};

  /** 一条调用「上次取数」的时间基准（没取过就用启动时刻） */
  function lastAt(key) {
    var t = fetchedAt[key];
    return t == null ? startedAt : t;
  }

  /* --------- 与 shared/lowcode/request.ts 同一套规则的运行时实现 --------- */

  /** 参数表规整：丢空 key，值转字符串 */
  function paramList(items) {
    if (!items || !items.length) return [];
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item) continue;
      var k = String(item.key == null ? '' : item.key).trim();
      if (!k) continue;
      out.push({ key: k, value: item.value == null ? '' : String(item.value) });
    }
    return out;
  }

  /** 稳定序列化（与编辑器同一规则），保证「同样的参数得到同一个键」 */
  function stableStringify(value) {
    if (value == null) return '';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Object.prototype.toString.call(value) === '[object Array]') {
      var parts = [];
      for (var i = 0; i < value.length; i++) parts.push(stableStringify(value[i]));
      return '[' + parts.join(',') + ']';
    }
    var keys = [];
    for (var k in value) keys.push(k);
    keys.sort();
    var body = [];
    for (var j = 0; j < keys.length; j++) {
      body.push(JSON.stringify(keys[j]) + ':' + stableStringify(value[keys[j]]));
    }
    return '{' + body.join(',') + '}';
  }

  function hasOverride(request) {
    if (!request) return false;
    if (request.method) return true;
    if (String(request.body == null ? '' : request.body).trim()) return true;
    if (paramList(request.query).length) return true;
    if (paramList(request.headers).length) return true;
    return false;
  }

  function callKeyOf(sourceId, request, blockId) {
    if (!sourceId) return '';
    if (!hasOverride(request)) return sourceId;
    /* 覆盖里用了 {{@变量}} 时必须带上模块身份，否则两个模块的调用会撞键 */
    var identity = blockId && hasBlockVarRefs(request) ? '@' + blockId + ':' : '';
    return sourceId + '::' + identity + stableStringify(request);
  }

  /** 一段覆盖里有没有引用本模块变量（{{@xxx}}） */
  function hasBlockVarRefs(request) {
    if (!request) return false;
    var lists = [paramList(request.query), paramList(request.headers)];
    for (var i = 0; i < lists.length; i++) {
      for (var j = 0; j < lists[i].length; j++) {
        if (/\{\{\s*@/.test(String(lists[i][j].key)) || /\{\{\s*@/.test(String(lists[i][j].value))) return true;
      }
    }
    return /\{\{\s*@/.test(String(request.body == null ? '' : request.body));
  }

  /**
   * {{path}} 插值：从页面基座取值，{{@name}} 从本模块变量取值。
   *
   * 两个命名空间**互不兜底**，与 shared/lowcode/request.interpolateValue 同一规则：
   *  - {{key}} 只查基座，基座没有就是空串；
   *  - {{@key}} 只查这个模块的命名空间（window.__LC_MODULES__[blockId]）；
   *  - 回落到另一边会让「参数悄悄取到了别处的值」，错了也没有任何提示。
   *
   * 取不到时给空串而不是保留原样 —— 把 {{id}} 原样发出去只会得到一个
   * 「参数格式错误」，空串至少是「没传这个参数」，排查方向清楚得多。
   */
  function interpolate(input, scope, blockVars) {
    var text = input == null ? '' : String(input);
    if (text.indexOf('{{') < 0) return text;
    return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, function (_, raw) {
      var token = String(raw).trim();
      if (!token) return '';
      if (token === '$timestamp') return String(new Date().getTime());
      if (token === '$now') return new Date().toISOString();
      var fromBlock = token.charAt(0) === '@';
      var path = fromBlock ? token.slice(1).trim() : token;
      var value = path ? get(fromBlock ? (blockVars || {}) : (scope || {}), path) : undefined;
      if (value == null) return '';
      if (typeof value === 'object') {
        try { return JSON.stringify(value); } catch (e) { return ''; }
      }
      return String(value);
    });
  }

  function interpolateParams(list, scope, blockVars) {
    var items = paramList(list);
    var out = [];
    for (var i = 0; i < items.length; i++) {
      out.push({
        key: interpolate(items[i].key, scope, blockVars),
        value: interpolate(items[i].value, scope, blockVars)
      });
    }
    return out;
  }

  /**
   * 一个模块命名空间里的变量当前值（{{@name}} 的来源）。
   *
   * 必须走 publishVars 而不是直接读 MODULE_ROOTS：属性上配的变量是**算出来的**
   * （接口结果 + 取值路径 + 字段映射），只有 publishVars 会把它们与
   * ctx.var() 写的合并成同一份。直接读命名空间会拿到上一轮发布的旧快照。
   */
  function moduleVarsOf(blockId) {
    if (!blockId) return {};
    var block = blockById(blockId);
    if (!block) return MODULE_ROOTS[blockId] || {};
    return publishVars(block);
  }

  /**
   * 把「接口定义 + 本次覆盖」合并成一次真实调用。
   *
   * 合并规则与编辑器一致：query / headers 按 key 覆盖，method / body 非空即替换。
   *
   * blockId 决定 {{@变量}} 去哪个命名空间取值 —— 传空表示这次调用不属于
   * 任何模块（初始化动作 / 试跑），此时 {{@x}} 一律取不到（空串）。
   */
  function buildRequest(src, request, scope, blockId) {
    var override = request || null;
    var method = (override && override.method) || src.method || 'GET';
    var blockVars = blockId ? moduleVarsOf(blockId) : null;

    var queryMap = {};
    var order = [];
    var baseQuery = src.query || [];
    for (var i = 0; i < baseQuery.length; i++) {
      var bk2 = String(baseQuery[i].key || '').trim();
      if (!bk2) continue;
      if (!(bk2 in queryMap)) order.push(bk2);
      queryMap[bk2] = { key: bk2, value: baseQuery[i].value == null ? '' : String(baseQuery[i].value) };
    }
    var ovQuery = interpolateParams(override && override.query, scope, blockVars);
    for (var j = 0; j < ovQuery.length; j++) {
      var ok2 = ovQuery[j].key;
      if (!(ok2 in queryMap)) order.push(ok2);
      queryMap[ok2] = ovQuery[j];
    }
    var query = [];
    for (var q = 0; q < order.length; q++) query.push(queryMap[order[q]]);

    /* 接口定义上的默认 query 也要插值：调试地址里常写 ?id={{id}} */
    for (var qi = 0; qi < query.length; qi++) {
      query[qi] = { key: query[qi].key, value: interpolate(query[qi].value, scope, blockVars) };
    }

    var headers = {};
    var baseHeaders = src.headers || {};
    for (var hk in baseHeaders) headers[hk] = baseHeaders[hk];
    var ovHeaders = interpolateParams(override && override.headers, scope, blockVars);
    for (var hi = 0; hi < ovHeaders.length; hi++) headers[ovHeaders[hi].key] = ovHeaders[hi].value;

    var ovBody = override && override.body != null ? String(override.body).trim() : '';
    var body = ovBody ? interpolate(ovBody, scope, blockVars) : (src.body || '');

    /**
     * 地址里的参数也参与合并 —— 与编辑器同一个优先级：
     * 地址里的参数 < 接口默认参数 < 模块本次覆盖。
     *
     * 少了这一步，地址里写死的 page=1 和模块覆盖的 page=2 会**同时**发出去，
     * 服务端取第一个，表现为「覆盖没生效，还多了一个参数」（真实工单）。
     */
    var url = composeUrl(src.url || '', query, scope, blockVars);

    return { url: url, method: method, headers: headers, body: body };
  }

  /** 拆地址：'a/b?x=1&y=2#h' -> { base, hash, params }，raw 保留原始编码 */
  function splitUrl(url) {
    var raw = url == null ? '' : String(url);
    var hashAt = raw.indexOf('#');
    var head = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
    var hash = hashAt >= 0 ? raw.slice(hashAt) : '';
    var qAt = head.indexOf('?');
    var params = [];
    if (qAt < 0) return { base: head, hash: hash, params: params };
    var chunks = head.slice(qAt + 1).replace(/\?/g, '&').split('&');
    for (var i = 0; i < chunks.length; i++) {
      var chunk = chunks[i];
      if (!chunk) continue;
      var eq = chunk.indexOf('=');
      var rawKey = eq >= 0 ? chunk.slice(0, eq) : chunk;
      var rawValue = eq >= 0 ? chunk.slice(eq + 1) : '';
      params.push({ key: decodeParam(rawKey), value: decodeParam(rawValue), raw: chunk });
    }
    return { base: head.slice(0, qAt), hash: hash, params: params };
  }

  /** 非法百分号编码按原样处理，别让一次手改地址把整个请求弄挂 */
  function decodeParam(text) {
    try { return decodeURIComponent(text); } catch (e) { return text; }
  }

  /**
   * 拼最终地址（地址自带参数 + 合并后的参数，同名覆盖、位置不动）。
   *
   * 未被覆盖的参数原样拼回：有些接口对编码形态敏感（签名校验），
   * 重新编码一遍可能把 ',' 变成 '%2C' 导致签名不符。
   */
  function composeUrl(url, query, scope, blockVars) {
    var split = splitUrl(url);
    var order = [];
    var rendered = {};
    for (var i = 0; i < split.params.length; i++) {
      var item = split.params[i];
      if (!(item.key in rendered)) order.push(item.key);
      rendered[item.key] = item.raw.indexOf('{{') >= 0
        ? encodeURIComponent(interpolate(item.key, scope, blockVars)) + '=' + encodeURIComponent(interpolate(item.value, scope, blockVars))
        : item.raw;
    }
    var merged = paramList(query);
    for (var j = 0; j < merged.length; j++) {
      var key = merged[j].key;
      if (!(key in rendered)) order.push(key);
      rendered[key] = encodeURIComponent(key) + '=' + encodeURIComponent(merged[j].value);
    }
    var pairs = [];
    for (var k = 0; k < order.length; k++) {
      var text = rendered[order[k]];
      if (text) pairs.push(text);
    }
    return split.base + (pairs.length ? '?' + pairs.join('&') : '') + split.hash;
  }

  /**
   * 模块级全局变量命名空间：'window.__LC_MODULES__[blockId][变量名]'。
   *
   * 为什么按模块分一层，而不是全部摊在 window 上：
   * 两个模块各自有一个 'articles' 是完全正常的（一个绑列表、一个绑图表），
   * 摊平了就变成「谁最后渲染谁生效」，而这种错在编辑器里根本看不出来。
   * 事件代码里之所以能直接写 'articles'，是因为执行时把变量名当**函数形参**
   * 注入了（见 invoke），形参作用域天然局限在这个模块的这一段代码里。
   */
  var MODULE_ROOTS = window.__LC_MODULES__ || (window.__LC_MODULES__ = {});

  /**
   * 代码里**自己注入**的模块变量：blockId → { 变量名: 值 }。
   *
   * 属性绑定上的变量是「配置出来的」，只能由编辑器算；而模块初始化代码常常
   * 需要「算一个临时的东西，留给本模块的事件用」（比如把接口数据加工成
   * 图表要的 shape）。没有这层的话，那段代码唯一的落点是基座（ctx.set），
   * 于是同一份中间结果被写进页面级命名空间 —— 两个模块都这么写就会互相覆盖，
   * 而那正是「按模块隔离」要避免的问题。
   *
   * 所以给它一个模块内的落点：ctx.var('shape', [...])。
   * 写进去的值会出现在 window.__LC_MODULES__[blockId] 下，并被当作**形参**
   * 注入本模块的事件代码（与属性上配的变量完全同等的可用性）。
   */
  var MANUAL_VARS = {};

  function manualVarsOf(block) {
    var box = MANUAL_VARS[block.id];
    if (!box) box = MANUAL_VARS[block.id] = {};
    return box;
  }

  /**
   * 读本模块变量（ctx.getVar(name, fallback)）。
   *
   * 必须走 publishVars 而不是直接读 MODULE_ROOTS：属性上配的变量是「算出来的」
   * （接口结果 + 取值路径 + 字段映射），只有 publishVars 会把它们与 ctx.var()
   * 写的合并成同一份 —— 直接读命名空间会拿到上一轮发布的旧快照。
   *
   * 与事件代码里直接写变量名读的是同一个来源（invoke 也用 publishVars），
   * 所以 ctx.getVar('articles') 与 articles 不会给出两份不同的值。
   */
  function getVarOf(block, name, fallback) {
    var key = String(name == null ? '' : name).trim();
    if (!key) return fallback;
    var vars = publishVars(block);
    return key in vars && vars[key] !== undefined ? vars[key] : fallback;
  }

  /**
   * 往本模块命名空间写一个变量。
   *
   * 与属性变量的关系：**代码写的优先**。属性变量是「按数据源取一段」的声明式结果，
   * 代码是命令式的 —— 用户既然在代码里显式写了一次，就该以它为准；
   * 反过来（属性覆盖代码）会让「我在代码里改了却没生效」变成无法解释的现象。
   *
   * 名字不合法（my-list）照样写进命名空间（控制台可用），但不会被注入成事件
   * 形参 —— 非法标识符没法当形参，这一点与属性变量同一条规则。
   */
  function setVar(block, name, value) {
    var key = String(name == null ? '' : name).trim();
    if (!key) return value;
    manualVarsOf(block)[key] = value;
    publishVars(block);
    return value;
  }

  /** 按绑定规则求一个模块的全部变量值 */
  function moduleVarValues(block) {
    var out = {};
    if (!block.vars) return out;
    for (var name in block.vars) {
      var rule = block.vars[name];
      if (!rule) { out[name] = undefined; continue; }
      var sid = rule.sourceId;
      var raw;
      if (!sid) raw = get(base, rule.path);
      else {
        /* 变量跟着它那次调用的结果走（rule.key），不是跟着数据源走 */
        var r = resolved[rule.key || callKeyOf(sid, rule.request, block.id)];
        raw = r ? get(r.data, rule.path) : undefined;
      }
      /**
       * 变量也套一遍字段映射，让它是「这个模块视角下的数据」。
       *
       * 不套的话会出现最难解释的一类不一致：列表模块上配了
       * {title: 'type_name'} 字段映射，行里正常显示标题，但同一个模块的
       * 事件里写 articles[0].title 却是 undefined —— 变量给的是原始字段名。
       * 套上之后「你在界面上看到的字段」与「代码里能读到的字段」是同一套。
       * 只处理对象数组，其余原样返回（标量 / 嵌套对象不改结构）。
       */
      out[name] = Array.isArray(raw) ? aliasRows(raw, block.fieldMap) : raw;
    }
    return out;
  }

  /**
   * 把变量发布到 window 命名空间，便于在控制台里查/复用：
   *
   *   window.__LC_MODULES__['<blockId>'].articles
   *
   * 发布的就是事件执行时用的**同一个对象**，因此「控制台看到的值」与
   * 「事件代码里拿到的值」不会出现两份不一致的副本。
   *
   * 合并顺序：属性变量打底、代码写的覆盖它。理由见 setVar：命令式优先。
   */
  function publishVars(block) {
    var values = moduleVarValues(block);
    var manual = MANUAL_VARS[block.id];
    if (manual) {
      for (var name in manual) values[name] = manual[name];
    }
    MODULE_ROOTS[block.id] = values;
    return values;
  }

  function publishAllVars() {
    payload.blocks.forEach(function (block) { publishVars(block); });
  }


  /* ---------------------------------------------------------- 模块间通信 */

  /**
   * 页面内事件总线（模块 ↔ 模块 / 模块 ↔ 页面）。
   *
   * 与 shared/lowcode/bus.ts 是同一套语义的两份实现 —— 产物里不能 import，
   * 所以这里是纯 ES5。两边行为必须一致，判据是 scripts 下的总线测试。
   *
   * 为什么要它：跨模块协作以前只能靠基座（ctx.set）传值，而基座是「共享数据」，
   * 用它传信号会留下「这条 key 属于谁」的问题，也表达不了「发生了一次」
   * （同一个值连写两次，读的人分不出是两次还是没变）。
   *
   *  - ctx.emit(name, payload, { retain }) → 同步广播，返回命中的监听器数
   *  - ctx.on(name, fn) / ctx.once(name, fn) → 监听，返回取消函数
   *  - ctx.off(name?) → 取消本作用域的监听
   *  - '*' 作为事件名可监听一切
   */
  var BUS = [];
  /** retain: true 的最近一次发射：事件名 → { payload, meta } */
  var BUS_RETAINED = {};
  var BUS_SEQ = 0;
  var BUS_TRACE = [];
  var BUS_TRACE_LIMIT = 50;
  var BUS_SOFT_LIMIT = 20;

  function busMeta(from, name) {
    return {
      name: name,
      from: from ? { id: from.id, title: from.title, protocolId: from.protocolId } : null,
      scope: from ? 'block' : 'page',
      at: Date.now(),
      seq: ++BUS_SEQ
    };
  }

  /**
   * payload → 一行预览（与 shared/lowcode/bus.ts 的 busPayloadPreview 同规则）。
   *
   * 产物里也要这个：控制台的 __LC_BUS__.trace() 是用户排查「到底发了什么」的
   * 唯一入口，只给事件名的话，他分不清「发了空值」和「名字错了」。
   */
  function busPayloadPreview(payload) {
    if (payload === undefined || payload === null) return payload === null ? 'null' : '';
    var type = typeof payload;
    if (type === 'string') return payload.length > 120 ? payload.slice(0, 120) + '…' : payload;
    if (type === 'number' || type === 'boolean') return String(payload);
    if (type === 'function') return 'ƒ ()';
    try {
      var json = JSON.stringify(payload);
      if (!json) return String(payload);
      return json.length > 120 ? json.slice(0, 120) + '…' : json;
    } catch (e) {
      return Array.isArray(payload) ? '[Array]' : '[Object]';
    }
  }

  function busMatches(entry, name) {
    return entry.name === name || entry.name === '*';
  }

  /**
   * 广播。
   *
   * from 为 null 表示页面级发射（页面初始化代码 / 控制台），否则就是某个模块。
   * 同步执行：emit 返回时所有监听器都跑完了，「先 emit 再读结果」才成立。
   * 单个监听器抛错只上报、不中断 —— 否则一个监听器写崩，后面的全都收不到，
   * 症状与「事件没配上」完全一样。
   */
  function busEmit(from, name, payload, opts) {
    var key = String(name == null ? '' : name).trim();
    if (!key) {
      console.warn('[lowcode] ctx.emit() 需要一个事件名，已忽略');
      return 0;
    }
    var meta = busMeta(from, key);
    if (opts && opts.retain) BUS_RETAINED[key] = { payload: payload, meta: meta };
    meta.preview = busPayloadPreview(payload);
    BUS_TRACE.push(meta);
    if (BUS_TRACE.length > BUS_TRACE_LIMIT) BUS_TRACE.splice(0, BUS_TRACE.length - BUS_TRACE_LIMIT);

    /* 先切片再遍历：监听器里可能 off 掉自己或注册新监听 */
    var targets = BUS.filter(function (entry) { return busMatches(entry, key); });
    for (var i = 0; i < targets.length; i++) {
      var entry = targets[i];
      if (entry.once) {
        BUS = BUS.filter(function (item) { return item.id !== entry.id; });
      }
      try {
        entry.fn(payload, meta);
      } catch (err) {
        console.error('[lowcode] 监听器执行出错：' + key, err);
        toast('监听器出错（' + key + '）：' + (err && err.message ? err.message : err));
      }
    }
    /* 命中数写回 meta：trace() 里那一列「命中 N 个」就是它。
       历史与 retained 存的是同一个对象引用，所以补写即生效 */
    meta.listeners = targets.length;
    return targets.length;
  }

  function busOn(owner, name, fn, once) {
    var key = String(name == null ? '' : name).trim();
    if (!key) {
      console.warn('[lowcode] ctx.on() 需要一个事件名，已忽略');
      return function () {};
    }
    if (typeof fn !== 'function') {
      console.warn('[lowcode] ctx.on("' + key + '") 的第二个参数必须是函数，已忽略');
      return function () {};
    }
    var same = BUS.filter(function (entry) { return entry.owner === owner && entry.name === key; }).length;
    if (same >= BUS_SOFT_LIMIT) {
      console.warn('[lowcode] 作用域 ' + owner + ' 对事件 ' + key + ' 已注册 ' + same
        + ' 个监听器，疑似在事件回调里反复 ctx.on（点一次多一个）。'
        + '请用 ctx.on 返回的函数取消，或改用 ctx.once。');
    }
    var entry = { id: ++BUS_SEQ, owner: owner, name: key, fn: fn, once: !!once };
    BUS.push(entry);
    /* 保留值：页面先 emit、模块后 on 时补一次回调（模块代码跑得比页面代码晚） */
    var kept = BUS_RETAINED[key];
    if (kept) {
      try {
        fn(kept.payload, kept.meta);
      } catch (err) {
        console.error('[lowcode] 监听器执行出错：' + key, err);
      }
      if (once) return function () {};
    }
    return function () {
      BUS = BUS.filter(function (item) { return item.id !== entry.id; });
    };
  }

  function busOff(owner, name) {
    var key = name == null ? '' : String(name).trim();
    var before = BUS.length;
    BUS = BUS.filter(function (entry) {
      if (entry.owner !== owner) return true;
      return key ? entry.name !== key : false;
    });
    return before - BUS.length;
  }

  /** 某个作用域（模块 id / page）当前注册了哪些事件名 */
  function busOwned(owner) {
    var names = [];
    for (var i = 0; i < BUS.length; i++) {
      if (BUS[i].owner !== owner) continue;
      if (names.indexOf(BUS[i].name) < 0) names.push(BUS[i].name);
    }
    return names;
  }

  function busAll() {
    var out = {};
    for (var i = 0; i < BUS.length; i++) {
      var owner = BUS[i].owner;
      if (!out[owner]) out[owner] = [];
      if (out[owner].indexOf(BUS[i].name) < 0) out[owner].push(BUS[i].name);
    }
    return out;
  }

  /** 清空全部监听与保留值：每次重跑初始化代码前调用，避免监听器一轮轮累积 */
  function busReset() {
    BUS = [];
    BUS_RETAINED = {};
    BUS_TRACE = [];
    BUS_SEQ = 0;
  }

  /**
   * 给一段代码用的总线接口（页面 / 模块同形，只是 owner 不同）。
   *
   * owner 决定「谁在听」：模块用 block.id，页面用 'page'。它只影响 off / 诊断，
   * 不影响广播 —— 事件名是全局的，这正是「跨模块」的含义。
   */
  function busApi(owner, from) {
    return {
      emit: function (name, payload, opts) { return busEmit(from, name, payload, opts); },
      on: function (name, fn) { return busOn(owner, name, fn, false); },
      once: function (name, fn) { return busOn(owner, name, fn, true); },
      off: function (name) { return busOff(owner, name); },
      listeners: function () { return busOwned(owner); }
    };
  }

  /**
   * 挂在 window 上供控制台排查：能看到「谁听了哪个事件」和「最近发射了哪些」。
   *
   * 这两个问题在界面上完全看不出来 —— 事件没反应时，用户无法区分
   * 「emit 名字打错」「监听没注册」「注册在别的模块上」，只能靠工具。
   *
   * listenersWho(name) 是这一轮补的：反过来查「某个名字到底谁在听」，
   * 比把 all() 的整个对象摊在控制台里再肉眼找要快。
   */
  try {
    window.__LC_BUS__ = {
      emit: function (name, payload, opts) { return busEmit(null, name, payload, opts); },
      all: busAll,
      trace: function () { return BUS_TRACE.slice(); },
      listenersWho: function (name) {
        var key = String(name == null ? '' : name).trim();
        var owners = [];
        for (var i = 0; i < BUS.length; i++) {
          if (BUS[i].name !== key && BUS[i].name !== '*') continue;
          if (owners.indexOf(BUS[i].owner) < 0) owners.push(BUS[i].owner);
        }
        return owners;
      }
    };
  } catch (e) {}

  function businessError(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    var status = typeof parsed.status === 'string' ? parsed.status.toLowerCase() : '';
    var code = Number(parsed.code);
    var emptyData = parsed.data == null
      || (Array.isArray(parsed.data) ? !parsed.data.length : (typeof parsed.data === 'object' ? !Object.keys(parsed.data).length : false));
    if (status === 'fail' || status === 'failed' || status === 'error' || parsed.success === false
      || (isFinite(code) && code >= 400 && emptyData)) {
      return parsed.msg || parsed.message || parsed.error || '业务状态失败';
    }
    return null;
  }

  /**
   * 发一次请求。
   *
   * src 是接口定义，request 是本次调用的覆盖，scope 是插值来源（页面基座），
   * blockId 决定 {{@变量}} 的取值命名空间。
   * 合并 / 插值 / 拼 query 全部走 buildRequest，与编辑器同一套规则 ——
   * 否则会出现「编辑器画布上对、产物里参数丢了」这种最难查的偏差。
   */
  function fetchCall(src, request, scope, blockId) {
    var req = buildRequest(src, request, scope, blockId);
    var init = { method: req.method, headers: req.headers };
    if (req.method !== 'GET' && req.method !== 'DELETE' && req.body) init.body = req.body;
    return fetch(req.url, init).then(function (res) {
      return res.text().then(function (text) {
        var parsed = text;
        try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = text; }
        if (!res.ok) {
          /* 非 2xx 时服务端常把真正原因写在 body 里（缺 token / 无权限），
             优先用它，比「HTTP 500」有用得多 */
          var bodyMsg = parsed && typeof parsed === 'object'
            ? (parsed.msg || parsed.message || parsed.error)
            : '';
          return { ok: false, error: bodyMsg ? ('HTTP ' + res.status + '：' + bodyMsg) : ('HTTP ' + res.status), raw: text };
        }
        var bErr = businessError(parsed);
        if (bErr) return { ok: false, error: bErr, raw: text };
        return { ok: true, data: get(parsed, src.path) };
      });
    }).catch(function (err) {
      /* fetch 抛错 = 网络层失败。file:// 页面请求 http 时最常见的就是 CORS，
         但浏览器给的原因只有 "Failed to fetch"，所以补一句排查方向 */
      var msg = String(err && err.message ? err.message : err);
      return { ok: false, error: msg + '（产物以 file:// 打开时，接口需允许跨域）' };
    });
  }

  function sourceById(id) {
    for (var i = 0; i < payload.dataSources.length; i++) {
      if (payload.dataSources[i].id === id) return payload.dataSources[i];
    }
    return null;
  }

  /** 按 id 找模块（{{@变量}} 要按模块命名空间取值） */
  function blockById(id) {
    if (!id) return null;
    for (var i = 0; i < payload.blocks.length; i++) {
      if (payload.blocks[i].id === id) return payload.blocks[i];
    }
    return null;
  }

  /**
   * 执行初始化动作（把数据源结果 / 常量注入基座）。
   *
   * 'offline' = true 表示这一轮**不发任何请求**（页面里没有动态模块、也没有
   * 需要接口的全局变量）。此时只处理两类动作：
   *  - 常量注入（本来就不依赖网络）；
   *  - 引用「基座」数据源的动作（在内存里算得出来）。
   * 引用接口的动作跳过 —— 请求都没发，结果必然是 undefined，写进基座只会
   * 把用户配好的常量覆盖成空值。
   */
  function runInit(offline) {
    payload.initActions.forEach(function (action) {
      if (!action.key) return;
      var value;
      if (action.sourceId) {
        var r = resolved[action.sourceId];
        if (!r && offline) {
          var src = sourceById(action.sourceId);
          if (!src || src.kind !== 'base') return;
          value = get(get(base, src.path), action.path);
        } else {
          value = get(r && r.data, action.path);
        }
      } else {
        value = action.value;
      }
      set(base, action.key, value);
    });
  }

  /** 页面里有没有动态模块（它们的意义就是「产物自己请求」） */
  function hasDynamicBlocks() {
    for (var i = 0; i < payload.blocks.length; i++) {
      if (payload.blocks[i].dataMode === 'dynamic') return true;
    }
    return false;
  }

  /**
   * 有没有全局变量指向**接口**数据源。
   *
   * 这类变量必须联网才有值，所以即使全部模块都是静态模式，只要声明了它，
   * 产物也得请求一次 —— 否则用户在事件里读到的永远是 undefined，
   * 而画布上看不出任何异常。
   */
  function varsNeedHttp() {
    for (var i = 0; i < payload.blocks.length; i++) {
      var vars = payload.blocks[i].vars;
      if (!vars) continue;
      for (var name in vars) {
        var rule = vars[name];
        if (!rule || !rule.sourceId) continue;
        var src = sourceById(rule.sourceId);
        if (src && src.kind === 'http') return true;
      }
    }
    return false;
  }

  /**
   * 有没有**初始化动作**引用了接口数据源。
   *
   * 这条链路是「接口数据 → 注入基座 → 所有模块从这个 key 取值」。
   * 不请求就没有可注入的东西，离线分支会跳过引用接口的动作，
   * 于是绑定该 key 的模块（包括静态模块）全空。
   */
  function initNeedsHttp() {
    var actions = payload.initActions || [];
    for (var i = 0; i < actions.length; i++) {
      var id = actions[i].sourceId;
      if (!id) continue;
      var src = sourceById(id);
      if (src && src.kind === 'http') return true;
    }
    return false;
  }

  /* 先接口、再注入、后基座 —— 与编辑器里的顺序一致 */
  /**
   * 每条调用在**发出那一刻**看到的模块变量快照（只有带 {{@变量}} 的调用才有）。
   *
   * 用途是判断「这条调用的参数现在还算不算数」：{{@变量}} 的值绝大多数来自
   * 接口结果（「把列表第一行的 id 带给详情接口」），而首屏发请求时列表还没回来，
   * 于是第一次带出去的是空参数。数据回来之后必须能发现「参数变了」并重发一次，
   * 否则页面上永远是空数据，且没有任何报错。
   */
  var SENT_VARS = {};
  /**
   * 已经重发过几轮。
   *
   * 上限是必须的：如果某个变量每次取数都会变（时间戳、随机 id 那种），
   * 「变量变了 → 重发 → 变量又变」会变成死循环。两轮足够覆盖
   * 「列表回来 → 详情带 id」这种一两层的依赖，再多就交给事件里的 ctx.fetch。
   */
  var REFETCH_ROUNDS = 0;
  var MAX_REFETCH_ROUNDS = 2;

  function resolveAll() {
    /**
     * 按**调用清单**发请求，而不是「每个接口发一次」。
     *
     * 清单在编译期算好（payload.calls，与编辑器同一个 pageCallsOf），
     * 所以「哪些算用到了」「同一个接口配了两套参数」这些判断不会两处不一致。
     */
    var calls = payload.calls || [];
    return Promise.all(calls.map(fetchOne)).then(function () {
      runInit();
      resolveBaseSources();
      return refetchBlockVarCalls();
    });
  }

  /**
   * 参数里带 {{@变量}} 的调用：变量值变了就补一轮请求。
   *
   * 只重发**变量快照真的变了**的那些（不是全部重发一遍）：一轮数据回来通常会
   * 填上好几个变量，但只有引用了它们的调用才需要跟着更新，其余重发纯属浪费。
   * 变量仍是空值的也照样跳过 —— 空参数重发一次只会得到同样的空结果。
   */
  function refetchBlockVarCalls() {
    if (REFETCH_ROUNDS >= MAX_REFETCH_ROUNDS) return null;
    var calls = payload.calls || [];
    var due = [];
    for (var i = 0; i < calls.length; i++) {
      var call = calls[i];
      if (!call.blockId || !hasBlockVarRefs(call.request)) continue;
      var stamp = snapshotVars(call);
      /* 与发出那一刻相比没变化：这条调用的参数仍然有效，不要重发 */
      if (SENT_VARS[call.key] === stamp) continue;
      /* 引用的变量还是空的（首次取数还没回来 / 这个模块压根没配变量）：无从重发 */
      if (!stamp) continue;
      due.push(call);
    }
    if (!due.length) return null;
    REFETCH_ROUNDS += 1;
    return Promise.all(due.map(fetchOne)).then(function () {
      runInit();
      resolveBaseSources();
      /* 再检查一层依赖（详情接口的结果又喂给下一个接口） */
      return refetchBlockVarCalls();
    });
  }

  /**
   * 一条调用「参数里引用了哪些变量、它们现在是什么值」的指纹。
   *
   * 必须只算**这条调用真正引用的那几个变量**，不能算整个命名空间：
   * 命名空间里还包括这条调用自己的产出（detail 变量就是详情接口的结果），
   * 算上它的话，请求一回来「变量变了」→ 再发一次 → 又变 → 自己触发自己，
   * 一路撞到轮次上限才停（实测会稳定多发一次请求）。
   */
  function snapshotVars(call) {
    if (!call || !call.blockId) return '';
    var vars = moduleVarsOf(call.blockId);
    var names = blockVarRefs(call.request);
    var picked = {};
    var any = false;
    for (var i = 0; i < names.length; i++) {
      var path = names[i];
      /**
       * 引用里的 a.b / a[0] 取根名去查：变量本身就是一个对象时，
       * 用户可能写 {{@rows.0.id}}，根名 rows 才是命名空间里的 key。
       */
      var root = String(path).split('.')[0].split('[')[0];
      if (root in vars) {
        picked[root] = vars[root];
        any = true;
      }
    }
    if (!any) return '';
    try { return stableStringify(picked); } catch (e) { return ''; }
  }

  /** 一段覆盖里引用到的变量名（{{@a}} / {{@a.b}} → ['a', 'a.b']） */
  function blockVarRefs(request) {
    var out = [];
    var lists = [paramList(request && request.query), paramList(request && request.headers)];
    for (var i = 0; i < lists.length; i++) {
      for (var j = 0; j < lists[i].length; j++) {
        collectVars(lists[i][j].key, out);
        collectVars(lists[i][j].value, out);
      }
    }
    collectVars(request && request.body, out);
    return out;
  }

  function collectVars(text, out) {
    if (text == null) return;
    var raw = String(text);
    if (raw.indexOf('{{') < 0) return;
    var re = /\{\{\s*@\s*([^{}]+?)\s*\}\}/g;
    var m;
    while ((m = re.exec(raw))) {
      var token = String(m[1]).trim();
      if (token && out.indexOf(token) < 0) out.push(token);
    }
  }

  /**
   * 取一条调用并记下完成时刻。
   *
   * 抽出来是为了让首屏（resolveAll）与轮询共用同一段写入逻辑：
   * fetchedAt 必须**只在这一处**更新，否则首屏那条调用没记时间，
   * 轮询第一跳就会把它再请求一次。
   */
  function fetchOne(call) {
    var src = sourceById(call.sourceId);
    if (!src || src.kind !== 'http') return null;
    /* 已经在请求中：不重复发，等那一份回来即可 */
    if (inflight[call.key]) return inflight[call.key];
    /* 记下这一刻的模块变量，之后据此判断「这条调用的参数是否还作数」 */
    if (call.blockId) SENT_VARS[call.key] = snapshotVars(call);
    var task = fetchCall(src, call.request, base, call.blockId).then(function (r) {
      resolved[call.key] = r;
      fetchedAt[call.key] = Date.now();
    }, function (e) {
      /* fetchCall 自己已经兜住了网络错误，这里只防「它抛了但它没接」的意外，
         仍然记时间，避免这条调用变成每一跳都重试 */
      resolved[call.key] = { ok: false, error: String(e && e.message ? e.message : e) };
      fetchedAt[call.key] = Date.now();
    }).then(function () {
      delete inflight[call.key];
    });
    inflight[call.key] = task;
    return task;
  }

  /**
   * 轮询：**只取到点的调用**，各自按自己的 refreshInterval 排队。
   *
   * 之前是「取所有间隔的最小值当统一心跳，每跳把全部调用刷一遍」，两个后果：
   *  - 填 0 的接口也跟着被轮询，与界面上「0 = 只在打开时取一次」的说法矛盾；
   *  - 5 秒与 30 秒的两个接口被抹平成都是 5 秒，后者请求量翻 6 倍。
   * 编辑器侧一直是逐条比较时间（useLowCodePage.restartAutoRefresh），
   * 产物必须同规则，否则又是「编辑器里对、产物里错」。
   *
   * 间隔下限取 1000ms，与编辑器一致：填 500 也不会真的每半秒打一次。
   */
  function effectiveInterval(src) {
    var ms = Number(src && src.refreshInterval);
    if (!(ms > 0)) return 0;
    return Math.max(1000, ms);
  }

  function poll() {
    var calls = payload.calls || [];
    var now = Date.now();
    var due = [];
    for (var i = 0; i < calls.length; i++) {
      var call = calls[i];
      var src = sourceById(call.sourceId);
      if (!src || src.kind !== 'http') continue;
      var interval = effectiveInterval(src);
      if (!interval) continue;
      if (now - lastAt(call.key) >= interval) due.push(call);
    }
    /* 一条都没到点：什么都不做，也不重绘 —— 重绘会打断用户在页面上的操作 */
    if (!due.length) return Promise.resolve(false);
    return Promise.all(due.map(fetchOne)).then(function () {
      runInit();
      resolveBaseSources();
      return true;
    });
  }

  /**
   * 按需重新取一次数 —— 暴露给事件代码的 ctx.fetch。
   *
   * 这是「模块需要传入动态参数」的另一半：占位符解决「页面数据变了，参数跟着变」，
   * 而 ctx.fetch 解决「用户在界面上点了一下，需要立刻按新参数再取一次」。
   *
   *   ctx.fetch('source-id', { query: [{ key: 'id', value: ctx.row.id }] })
   *     .then(function (data) { ... })
   *
   * 结果会写进同一张 resolved 表（键与编辑器一致），随后重绘 + 重发布变量，
   * 因此「用事件改一次参数」不需要用户手写返回值的处理也能看到界面更新。
   */
  function refetch(sourceId, request, blockId) {
    var src = sourceById(sourceId);
    if (!src) return Promise.reject(new Error('数据源不存在：' + sourceId));
    if (src.kind === 'base') {
      return Promise.resolve(get(base, src.path));
    }
    var key = callKeyOf(sourceId, request, blockId);
    return fetchCall(src, request, base, blockId).then(function (r) {
      resolved[key] = r;
      /**
       * 手动取过就重置计时。
       *
       * 不记的话，事件里 ctx.fetch 刚拿完最新数据，定时器下一跳看着
       * fetchedAt 还是很久以前，立刻又按同一参数请求一次 —— 用户点一下
       * 反而多打了两次请求。
       */
      fetchedAt[key] = Date.now();
      /* 变量 / 绑定都可能引用这次结果，必须整体刷新而不是只返回给调用方 */
      publishAllVars();
      renderDynamic();
      return r.ok ? r.data : Promise.reject(new Error(r.error || '请求失败'));
    });
  }

  /**
   * 只算「基座」数据源（对已注入的 base 求值）。
   *
   * 单独抽出来是因为离线分支也要用它：页面里没有接口时我们不联网，
   * 但基座数据源仍然必须算出来 —— 否则指向基座的全局变量是 undefined，
   * 而这类页面恰恰是「纯本地数据 + 事件交互」最常见的形态。
   */
  function resolveBaseSources() {
    payload.dataSources.forEach(function (s) {
      if (s.kind !== 'base') return;
      resolved[s.id] = { ok: true, data: get(base, s.path) };
    });
  }

  /**
   * 求一个模块的全部属性值。
   *
   * 三层叠加，后面的覆盖前面的：
   *  1. **烘焙底稿**（block.baked）：构建产物时算好的值。静态模块在产物里本来
   *     就靠这份值显示内容，重绘时必须带上它 —— 否则「改了一个值触发重绘」会把
   *     其余属性全刷成空白（接口只回来一部分、基座里根本没有那个 key，都会 undefined）；
   *  2. **实时求值**：字面量 / 基座 / 接口结果，按绑定规则算；
   *  3. **模块属性覆盖**（ctx.setProp）：用户代码显式写的，最高优先级。
   *
   * 第 2 层算出来是 undefined 时**不覆盖**第 1 层：静态模块的绑定值在产物里
   * 本来就没有接口数据（它选的就是静态），回落空值等于把烘焙好的内容擦掉。
   */
  function propValues(block) {
    var out = {};
    var baked = block.baked;
    if (baked) { for (var b in baked) out[b] = baked[b]; }
    for (var key in block.props) {
      var entry = block.props[key];
      if (!entry) continue;
      if (entry.kind === 'literal') { out[key] = entry.value; continue; }
      /**
       * 读本模块变量：与原生产物里的事件 / ctx.getVar 共用 publishVars 那份表。
       * 用 publishVars 而不是 MODULE_ROOTS，保证「属性显示的值」不是上一轮的旧快照。
       */
      if (entry.sourceId === MODULE_VAR_SOURCE) {
        var mv = splitVarPath(entry.path);
        var table = mv.name ? publishVars(block) : null;
        var mvalue = table && (mv.name in table) ? get(table[mv.name], mv.rest) : undefined;
        if (mvalue !== undefined) out[key] = mvalue;
        else if (!(key in out)) out[key] = undefined;
        continue;
      }
      var sid = entry.sourceId;
      var value;
      if (!sid) value = get(base, entry.path);
      else {
        /* 带上这条绑定自己的参数算出调用键 —— 同一个接口的两套参数各有各的结果 */
        var r = resolved[callKeyOf(sid, entry.request, block.id)];
        value = r ? get(r.data, entry.path) : undefined;
      }
      if (value !== undefined) out[key] = value;
      else if (!(key in out)) out[key] = undefined;
    }
    /* 用户代码显式改过的属性最后落，优先级最高 */
    var over = PROP_OVERRIDES[block.id];
    if (over) { for (var o in over) out[o] = over[o]; }
    return out;
  }

  /**
   * 动态模块：绑定值没取到时留空串，不要留给 undefined。
   *
   * 为什么：模板里的兜底文案（str(v.text, '标题')）本意是「设计期占位」，
   * 但 undefined 也会命中它 —— 于是动态模块在接口回来之前 / 请求失败时
   * 页面上照样显示「标题」，看起来像「没请求到数据却已经有数据了」。
   * 空串不会被当成缺失，渲染出来就是空的，正是「动态数据还没到」该有的样子。
   * 字面量与已取到的值不受影响。
   */
  function blankUnresolved(block, values) {
    var out = {};
    for (var key in values) out[key] = values[key];
    for (var k in block.props) {
      var entry = block.props[k];
      if (entry && entry.kind === 'binding' && out[k] == null) out[k] = '';
    }
    return out;
  }

  /* ---------------------------------------------------------- 渲染 */

  function str(v, fb) {
    if (v == null) return fb || '';
    if (Array.isArray(v)) return v.join('、');
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }
  function num(v, fb) {
    var n = typeof v === 'number' ? v : Number(v);
    return isFinite(n) ? n : (fb || 0);
  }
  function bool(v, fb) {
    if (typeof v === 'boolean') return v;
    if (v == null || v === '') return !!fb;
    return v === 'true' || v === 1;
  }

  function renderBody(block) {
    var v = propValues(block);
    /* 动态模块：还没取到的绑定值留空，不要回落成「标题」这类占位文案 */
    if (block.dataMode === 'dynamic') v = blankUnresolved(block, v);
    var fm = block.fieldMap;
    var t = block.template;

    if (block.engine === 'html') {
      /* HTML 模板：只做 {{props.x}} 与 {{#each}}/{{#if}} 的等价替换，事件元素由用户在模板里自带选择器 */
      var html = String(t || '');
      html = html.replace(/\{\{#each\s+([\w.]+)\}\}([\s\S]*?)\{\{\/each\}\}/g, function (_, path, inner) {
        /* 与 applyFieldAliases 同义：把 fieldMap 配的角色名补到每一行上，
           模板里的 {{this.title}} 才能取到 type_name 这种真实字段 */
        var rows = aliasRows(toArray(get(v, path.replace(/^props\./, ''))), fm);
        return rows.map(function (row) {
          return inner.replace(/\{\{this\.([\w.]+)\}\}/g, function (__, f) { return esc(get(row, f)); })
            .replace(/\{\{this\}\}/g, esc(row));
        }).join('');
      });
      html = html.replace(/\{\{#if\s+([\w.]+)\}\}([\s\S]*?)\{\{\/if\}\}/g, function (_, path, inner) {
        return get(v, path.replace(/^props\./, '')) ? inner : '';
      });
      html = html.replace(/\{\{props\.([\w.]+)\}\}/g, function (_, key) { return esc(v[key]); });
      return '<div class="lc-custom">' + html + '</div>';
    }

    switch (t) {
      case 'heading': {
        var level = String(v.level || '1');
        var tag = level === '2' ? 'h2' : level === '3' ? 'h3' : 'h1';
        return '<div class="lc-heading"><' + tag + ' class="lc-heading-main" data-lc-el="heading.main">'
          + esc(str(v.text, '标题')) + '</' + tag + '>'
          + (str(v.sub) ? '<p class="lc-heading-sub" data-lc-el="heading.sub">' + esc(str(v.sub)) + '</p>' : '')
          + '</div>';
      }
      case 'text':
        return '<p class="lc-text" data-lc-el="text.body" style="font-size:' + num(v.size, 14) + 'px;color:'
          + esc(str(v.color, '#2c2722')) + ';line-height:' + num(v.lineHeight, 1.7) + '">' + esc(str(v.text)) + '</p>';
      case 'metric': {
        var accent = str(v.accent, '#b8956a');
        return '<div class="lc-metric" style="border-color:' + esc(accent) + '33">'
          + '<span class="lc-metric-label" data-lc-el="metric.label">' + esc(str(v.label, '指标')) + '</span>'
          + '<span class="lc-metric-value" data-lc-el="metric.value" style="color:' + esc(accent) + '">'
          + esc(str(v.value, '0')) + (str(v.unit) ? '<em class="lc-metric-unit">' + esc(str(v.unit)) + '</em>' : '')
          + '</span>'
          + (str(v.trend) ? '<span class="lc-metric-trend ' + (bool(v.trendUp, true) ? 'is-up' : 'is-down')
            + '" data-lc-el="metric.trend">' + esc(str(v.trend)) + '</span>' : '')
          + '</div>';
      }
      case 'list': {
        var rows = toArray(v.items);
        var body = rows.length ? '<ul class="lc-list-body' + (bool(v.dense) ? ' is-dense' : '') + '">'
          + rows.map(function (row, index) {
            return '<li class="lc-list-row" data-lc-el="list.row" data-lc-row="' + index + '">'
              + (bool(v.showIndex) ? '<span class="lc-list-index">' + (index + 1) + '</span>' : '')
              + '<span class="lc-list-text">'
              + '<strong data-lc-el="list.row.title">' + esc(mapped(row, 'title', fm, ['title', 'label', 'name']) || '-') + '</strong>'
              + (mapped(row, 'desc', fm, ['desc', 'description', 'sub', 'summary'])
                ? '<em>' + esc(mapped(row, 'desc', fm, ['desc', 'description', 'sub', 'summary'])) + '</em>' : '')
              + '</span>'
              + (mapped(row, 'tag', fm, ['tag', 'badge', 'type', 'status'])
                ? '<span class="lc-list-tag" data-lc-el="list.row.tag">' + esc(mapped(row, 'tag', fm, ['tag', 'badge', 'type', 'status'])) + '</span>' : '')
              + '</li>';
          }).join('') + '</ul>'
          : '<div class="lc-empty">暂无数据</div>';
        return '<div class="lc-list">' + (str(v.title) ? '<div class="lc-block-title" data-lc-el="list.title">' + esc(str(v.title)) + '</div>' : '') + body + '</div>';
      }
      case 'table': {
        var trows = toArray(v.rows);
        var keys = trows.length && trows[0] && typeof trows[0] === 'object' ? Object.keys(trows[0]) : [];
        var cols = Array.isArray(v.columns) && v.columns.length ? v.columns : keys.map(function (k) { return { key: k, label: k }; });
        if (!cols.length || !trows.length) return '<div class="lc-table-wrap">' + (str(v.caption) ? '<div class="lc-block-title">' + esc(str(v.caption)) + '</div>' : '') + '<div class="lc-empty">暂无数据</div></div>';
        return '<div class="lc-table-wrap">' + (str(v.caption) ? '<div class="lc-block-title" data-lc-el="table.caption">' + esc(str(v.caption)) + '</div>' : '')
          + '<table class="lc-table' + (bool(v.compact) ? ' is-compact' : '') + (bool(v.striped, true) ? ' is-striped' : '') + '">'
          + '<thead data-lc-el="table.head"><tr>' + cols.map(function (c) { return '<th>' + esc(c.label) + '</th>'; }).join('') + '</tr></thead>'
          + '<tbody>' + trows.map(function (row, i) {
            return '<tr data-lc-el="table.row" data-lc-row="' + i + '">' + cols.map(function (c) {
              return '<td data-lc-el="table.cell">' + esc(row && typeof row === 'object' ? (row[c.key] == null ? '-' : row[c.key]) : '-') + '</td>';
            }).join('') + '</tr>';
          }).join('') + '</tbody></table></div>';
      }
      case 'image': {
        var src = str(v.src);
        var h = num(v.height, 180), r = num(v.radius, 12);
        return '<figure class="lc-figure">' + (src
          ? '<img class="lc-image" data-lc-el="image.media" src="' + esc(src) + '" alt="' + esc(str(v.alt)) + '" style="border-radius:' + r + 'px;height:' + h + 'px;object-fit:' + esc(str(v.fit, 'cover')) + '">'
          : '<div class="lc-image-placeholder" style="height:' + h + 'px;border-radius:' + r + 'px">未设置图片地址</div>')
          + (str(v.caption) ? '<figcaption class="lc-figure-caption" data-lc-el="image.caption">' + esc(str(v.caption)) + '</figcaption>' : '')
          + '</figure>';
      }
      case 'button': {
        var href = str(v.href);
        return '<div class="lc-button-wrap"><a class="lc-button is-' + esc(str(v.variant, 'primary'))
          + (bool(v.fullWidth) ? ' is-block' : '') + '" data-lc-el="button.body"'
          + (href ? ' href="' + esc(href) + '" target="_blank" rel="noopener noreferrer"' : '') + '>'
          + esc(str(v.text, '按钮')) + '</a></div>';
      }
      case 'card':
        return '<div class="lc-card' + (str(v.tone, 'plain') === 'tinted' ? ' is-tinted' : '') + '" data-lc-el="card.body">'
          + '<div class="lc-block-title" data-lc-el="card.title">' + esc(str(v.title, '卡片标题')) + '</div>'
          + (str(v.desc) ? '<p class="lc-card-desc" data-lc-el="card.desc">' + esc(str(v.desc)) + '</p>' : '')
          + (str(v.footer) ? '<div class="lc-card-footer" data-lc-el="card.footer">' + esc(str(v.footer)) + '</div>' : '')
          + '</div>';
      case 'tag': {
        var tags = toArray(v.tags).map(function (item) {
          return item && typeof item === 'object' ? mapped(item, 'title', fm, ['title', 'label', 'name', 'text']) : String(item == null ? '' : item);
        }).filter(Boolean);
        var color = str(v.color, '#b8956a');
        if (!tags.length) return '<div class="lc-tags"><div class="lc-empty">暂无标签</div></div>';
        return '<div class="lc-tags">' + tags.map(function (tag) {
          return '<span class="lc-tag" data-lc-el="tag.item" style="color:' + esc(color) + ';border-color:' + esc(color)
            + '44;background:' + esc(color) + '12">' + esc(tag) + '</span>';
        }).join('') + '</div>';
      }
      case 'divider':
        return '<div class="lc-divider" style="margin:' + num(v.margin, 16) + 'px 0">'
          + (str(v.label) ? '<span class="lc-divider-label" data-lc-el="divider.label">' + esc(str(v.label)) + '</span>' : '')
          + '</div>';
      case 'bar-chart': {
        var items = toArray(v.items).map(function (row) {
          if (row && typeof row === 'object') {
            var mappedValue = fm && fm.value ? row[fm.value] : undefined;
            var raw = mappedValue != null ? mappedValue : (row.value != null ? row.value : (row.count != null ? row.count : row.amount));
            return { label: mapped(row, 'label', fm, ['title', 'label', 'name', 'key']) || '-', value: num(raw, 0) };
          }
          return { label: String(row == null ? '-' : row), value: 0 };
        });
        var max = Math.max.apply(null, [1].concat(items.map(function (i) { return i.value; })));
        var color2 = str(v.color, '#b8956a');
        var bars = items.length ? '<div class="lc-bars-body">' + items.map(function (item, index) {
          var pct = Math.round((item.value / max) * 100);
          return '<div class="lc-bar-row" data-lc-el="bars.row" data-lc-row="' + index + '">'
            + '<span class="lc-bar-label">' + esc(item.label) + '</span>'
            + '<span class="lc-bar-track"><span class="lc-bar-fill" style="width:' + pct + '%;background:' + esc(color2) + '"></span></span>'
            + '<span class="lc-bar-value">' + esc(item.value) + '</span></div>';
        }).join('') + '</div>' : '<div class="lc-empty">暂无数据</div>';
        return '<div class="lc-bars">' + (str(v.title) ? '<div class="lc-block-title" data-lc-el="bars.title">' + esc(str(v.title)) + '</div>' : '') + bars + '</div>';
      }
      case 'progress': {
        var raw2 = num(v.percent, 0);
        var pct2 = raw2 > 0 && raw2 <= 1 ? raw2 * 100 : raw2;
        pct2 = Math.max(0, Math.min(100, Math.round(pct2)));
        return '<div class="lc-progress">'
          + ((str(v.label, '进度') || str(v.stage))
            ? '<div class="lc-progress-head"><span class="lc-progress-label" data-lc-el="progress.label">' + esc(str(v.label, '进度')) + '</span>'
              + (str(v.stage) ? '<span class="lc-progress-stage">' + esc(str(v.stage)) + '</span>' : '') + '</div>'
            : '')
          + '<div class="lc-progress-track"><span class="lc-progress-fill" style="width:' + pct2 + '%;background:'
          + esc(str(v.color, '#b8956a')) + '"></span></div>'
          + (bool(v.showValue, true) ? '<span class="lc-progress-value" data-lc-el="progress.value">' + pct2 + '%</span>' : '')
          + '</div>';
      }
      case 'timeline': {
        var trows2 = toArray(v.items).map(function (item) {
          if (item && typeof item === 'object') {
            return {
              time: mapped(item, 'time', fm, ['time', 'date', 'at', 'timestamp']),
              title: mapped(item, 'title', fm, ['title', 'name', 'label', 'event']),
              desc: mapped(item, 'desc', fm, ['desc', 'description', 'content', 'summary'])
            };
          }
          return { time: '', title: String(item == null ? '' : item), desc: '' };
        });
        var tl = trows2.length ? '<ul class="lc-timeline-body">' + trows2.map(function (row, index) {
          return '<li class="lc-timeline-row" data-lc-el="timeline.row" data-lc-row="' + index + '">'
            + '<span class="lc-timeline-dot" style="border-color:' + esc(str(v.color, '#b8956a')) + '"></span>'
            + '<div class="lc-timeline-text"><div class="lc-timeline-head"><strong>' + esc(row.title || '-') + '</strong>'
            + (row.time ? '<em>' + esc(row.time) + '</em>' : '') + '</div>'
            + (row.desc ? '<p>' + esc(row.desc) + '</p>' : '') + '</div></li>';
        }).join('') + '</ul>' : '<div class="lc-empty">暂无数据</div>';
        return '<div class="lc-timeline">' + (str(v.title) ? '<div class="lc-block-title" data-lc-el="timeline.title">' + esc(str(v.title)) + '</div>' : '') + tl + '</div>';
      }
      default:
        return '<div class="lc-empty">未识别的模块模板：' + esc(t) + '</div>';
    }
  }

  /**
   * 取填充条当前的 CSS 过渡时长（毫秒）。
   *
   * 从计算样式里读而不是在脚本里写死 250：产物里的时长来自 --transition-base 这个
   * 变量，用户改了主题变量、或页面外链 CSS 覆盖了 .lc-progress-fill，动画要与 CSS
   * 保持同一个手感。读不到（无 transition / 老产物没这个变量）时给 250ms 兜底。
   */
  function transitionMsOf(node) {
    try {
      var cs = window.getComputedStyle(node);
      var raw = cs && cs.transitionDuration;
      if (!raw) return 250;
      /* 可能是 '0.25s' 或 '250ms'，也可能是逗号分隔的列表（取第一个） */
      var first = String(raw).split(',')[0].trim();
      var ms = parseFloat(first);
      if (!isFinite(ms)) return 250;
      return first.indexOf('ms') > 0 ? Math.round(ms) : Math.round(ms * 1000);
    } catch (e) {
      return 250;
    }
  }

  /**
   * 记下「即将被冲掉的」宽度：进度条 / 条形图的填充条。
   *
   * 为什么要记：重绘走的是把整段 HTML 赋给 innerHTML，旧元素连同它当前的
   * 渲染宽度一起被丢掉，新元素第一帧就是目标宽度 —— CSS 的 width 过渡
   * 需要「上一帧的值」才谈得上插值，凭空出现的新元素没有上一帧，
   * 于是过渡一定不触发。画布上没这问题：Vue 是原地改 style，元素还在，
   * 所以编辑器里是缓动的、产物里却是瞬间到位。
   *
   * 键用 data-lc-row（条形图一行一条）与固定串（进度条只有一条），
   * 这样行数增减、顺序变化时也不会把宽度串到别的条上。
   */
  function captureWidths(root) {
    var nodes = root.querySelectorAll('.lc-progress-fill, .lc-bar-fill');
    var widths = [];
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var row = node.closest ? node.closest('[data-lc-row]') : null;
      widths.push({
        key: (row && row.getAttribute('data-lc-row')) || ('#' + i),
        width: node.getBoundingClientRect().width
      });
    }
    return widths;
  }

  /**
   * 让「重绘后的新填充条」从旧宽度缓动到新宽度。
   *
   * 为什么不能靠 CSS 过渡：新元素是刚插进 DOM 的，它的初始计算值就是目标宽度，
   * 没有「上一帧」，width 过渡无从插值；把 style.width 改回旧值再用 rAF 设回
   * 新值也不行 —— 元素首次参与样式计算时 transition 会从**目标值**起步
   * （实测：新元素改回 120px 后量到的仍是 320px）。
   *
   * 所以这里显式补一对关键帧：[旧像素宽度 → 新目标宽度]。
   * 用像素而不是百分比做起点，是因为新旧两行的容器宽度可能不同（重绘后布局
   * 有变化时百分比起点会失真）；终点仍用元素自己的目标值，落点与静态产物一致。
   * 时长沿用 CSS 里的 --transition-base，让产物与画布的手感一致。
   */
  function animateWidths(root, prev) {
    if (!prev || !prev.length) return;
    if (typeof root.querySelectorAll !== 'function') return;
    var nodes = root.querySelectorAll('.lc-progress-fill, .lc-bar-fill');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var row = node.closest ? node.closest('[data-lc-row]') : null;
      var key = (row && row.getAttribute('data-lc-row')) || ('#' + i);
      var target = node.style.width;
      if (!target) continue;
      for (var j = 0; j < prev.length; j++) {
        if (prev[j].key !== key) continue;
        /* 宽度没变（例如只是改了文案）就别做无用功，免得白跑一段动画 */
        var now = node.getBoundingClientRect().width;
        if (!isFinite(prev[j].width) || Math.abs(prev[j].width - now) < 0.5) break;
        /* 老浏览器没有 WAAPI：直接落到目标值，等价于修复前的行为，不至于更糟 */
        if (typeof node.animate !== 'function') break;
        node.animate(
          [{ width: prev[j].width + 'px' }, { width: target }],
          { duration: transitionMsOf(node), easing: 'ease' }
        );
        break;
      }
    }
  }

  function inject(block) {
    var el = document.querySelector('[data-lc-block="' + block.id + '"] [data-lc-body]');
    if (!el) return;
    /* 重绘会整块换掉子树，宽度过渡的「起点」必须先存下来，见 captureWidths */
    var prevWidths = captureWidths(el);
    el.innerHTML = renderBody(block);
    animateWidths(el, prevWidths);
    bindEvents(block);
  }

  /* ---------------------------------------------------------- 事件 */

  function toast(msg) {
    var box = document.getElementById('lc-toast');
    if (!box) return;
    box.textContent = String(msg);
    box.style.opacity = '1';
    clearTimeout(box.__t);
    box.__t = setTimeout(function () { box.style.opacity = '0'; }, 2200);
  }

  /**
   * 执行一段用户事件代码，并把「全局变量」作为**函数形参**注入。
   *
   * 注入而不是 'window.xxx = value'：
   *  - 形参作用域只覆盖这一小段代码，两个模块各自声明 'articles' 不会互相覆盖；
   *  - 局部形参比访问 'window' 属性快，事件里循环读几千次也不明显；
   *  - 用户代码里若有一处 'var articles' 也不会污染全局命名空间。
   *
   * 同时注入 'data' / 'page' 两个内置名 —— 设计稿里「接口返回数据和基座数据
   * 可作为全局变量给 JS 引用」指的就是它们；'ctx.data' 仍然保留，
   * 两种写法等价，老代码不用改。
   */
  var IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  var BUILTIN_NAMES = { data: 1, page: 1, ctx: 1 };

  function invoke(block, code, ctx) {
    var names = ['ctx', 'data', 'page'];
    var values = [ctx, ctx.data, ctx.page];
    var vars = publishVars(block);
    for (var name in vars) {
      /* 只注入合法标识符：用户可能手写了 my-list，那种名字没法当形参，
         真实值仍然能在 window.__LC_MODULES__[blockId] 里取到 */
      if (!IDENT.test(name) || BUILTIN_NAMES[name]) continue;
      names.push(name);
      values.push(vars[name]);
    }
    try {
      /* eslint-disable no-new-func */
      var fn = new Function(names.join(','), code);
      fn.apply(null, values);
    } catch (err) {
      console.error('[lowcode] 事件执行出错', err);
      toast('事件出错：' + (err && err.message ? err.message : err));
    }
  }

  function bindEvents(block) {
    if (!block.events || !block.events.length) return;
    var root = document.querySelector('[data-lc-block="' + block.id + '"]');
    if (!root) return;
    /* 事件绑定时也发布一次：静态模块没有 renderDynamic 那一轮，
       不发布的话控制台里查不到这个模块的变量 */
    publishVars(block);
    block.events.forEach(function (ev) {
      var targets = [];
      try { targets = root.querySelectorAll('[data-lc-el="' + ev.target + '"]'); } catch (e) { targets = []; }
      /* 目录里没有 key（HTML 模板模块把目标写成选择器）时，直接当选择器用 */
      if (!targets.length) {
        try { targets = root.querySelectorAll(ev.target); } catch (e2) { targets = []; }
      }
      if (!targets.length) {
        /* 目标没命中是最常见的配置错误（选择器写错 / 元素被字段映射影响没渲染出来），
           静默跳过的话用户完全不知道事件为什么没反应 */
        console.warn('[lowcode] 事件目标未命中：' + ev.target + '（模块 ' + block.id + '）');
        return;
      }
      Array.prototype.forEach.call(targets, function (el) {
        var handler = function (event) {
          var rowIndex = -1;
          var rowEl = el.closest ? el.closest('[data-lc-row]') : null;
          if (rowEl) rowIndex = Number(rowEl.getAttribute('data-lc-row'));
          var ctx = {
            el: el,
            event: event,
            rowIndex: rowIndex,
            row: rowIndex >= 0 ? toArray(pickBoundRows(block))[rowIndex] : undefined,
            data: currentData(block),
            /** 基座（代理）：写 page.xxx = v 会触发重绘 */
            page: pageView,
            /**
             * 「我是谁」—— 事件里同样给 ctx.block。
             *
             * 只在模块初始化代码里给、事件里不给的话，用户在事件里写
             * ctx.block.id 会直接报 undefined 属性，而面板上两处提示
             * （初始化代码可用项 / 事件可用项）又是分开写的，很容易以为
             * 「事件拿不到模块信息」。两处同形最省事。
             */
            block: blockInfo(block),
            /** 改基座 + 整页重绘（与初始化代码里的 ctx.set 同一含义） */
            set: function (key, value) { return writeBase(key, value); },
            get: function (key) { return get(base, key); },
            /**
             * 只改本模块的属性值 + 只重绘本模块：ctx.setProp('value', 88)。
             *
             * 事件里最常用的一档 —— 点一下把这块的文案/数字换成新值，
             * 既不用拼 DOM 选择器，也不会影响别的模块。
             */
            setProp: function (key, value) { return setProp(block, key, value); },
            /** 手动重绘：只重绘本模块（原地改数组后调它） */
            refresh: function () { refresh(block.id); },
            /**
             * 事件里也能往本模块命名空间写变量：ctx.var('picked', ctx.row)。
             *
             * 用途是「点完一次，把结果留给同一模块的另一个事件用」——
             * 不给的话只能写基座（ctx.set），而那份数据其实是模块私有的，
             * 写到页面级命名空间里两个模块就会互相踩。
             */
            var: function (name, value) { return setVar(block, name, value); },
            /**
             * 读本模块变量：属性上配的全局变量 + ctx.var() 写的，同一份。
             *
             * 事件里通常直接写变量名（形参注入），这个用于「按名字动态取」，
             * 两者读到的值必须一样 —— 都走 publishVars。
             */
            getVar: function (name, fallback) { return getVarOf(block, name, fallback); },
            /**
             * 模块间通信：事件里最常用的一档。
             *
             *   ctx.emit('row-picked', ctx.row)
             *
             * 返回值是**同步调用了几个监听器**，不是布尔：ctx.emit 之后紧跟
             * if (!n) ctx.log('没人听') 就能定位「事件名打错 / 监听没注册」，
             * 这是这类问题唯一能自查的入口。
             */
            emit: function (name, payload, opts) { return busEmit(blockInfo(block), name, payload, opts); },
            /**
             * 监听其它模块 / 页面发出的事件，返回取消函数。
             *
             * 事件回调只在被触发时执行，所以在事件里注册的监听会**一直累积**
             * （点一次多一个）。因此这里给返回值，让用户能撤；也提供 once。
             */
            on: function (name, fn) { return busOn(block.id, name, fn, false); },
            once: function (name, fn) { return busOn(block.id, name, fn, true); },
            off: function (name) { return busOff(block.id, name); },
            /** 本作用域（本模块）已注册的事件名清单 —— 排查「我到底在听什么」 */
            listeners: function () { return busOwned(block.id); },
            log: function () { try { console.log.apply(console, ['[lowcode:' + block.id + ']'].concat([].slice.call(arguments))); } catch (e) {} },
            toast: toast,
            /**
             * 按新参数再取一次数。
             *
             * 这是「模块需要传入动态参数」最直接的那一半：
             *
             *   ctx.fetch('接口的数据源 id', { query: [{ key: 'id', value: ctx.row.id }] })
             *     .then(function (data) { ctx.toast('已加载 ' + data.length + ' 条'); })
             *
             * 第二个参数与属性面板里「本次调用参数」同一形状（query / headers / body / method），
             * 因此「面板里配的」和「代码里临时传的」是同一套东西，不用学两遍。
             * 结果会写回结果表并触发重绘，绑定同一调用的模块会一起更新。
             */
            fetch: function (sourceId, request) { return refetch(sourceId, request, block.id); },
            onLeave: function (fn) { if (typeof fn === 'function') el.addEventListener('mouseleave', function () { try { fn(ctx); } catch (e) { console.error(e); } }); }
          };
          invoke(block, ev.code, ctx);
        };
        el.addEventListener(ev.trigger === 'hover' ? 'mouseenter' : 'click', handler);
      });
    });
  }

  /* 取模块主绑定对应的数组，用于定位「这一行的数据」 */
  function bindingKeyOf(block) {
    /* 运行时不持有协议，按约定：列表/时间轴/图表读 items，表格读 rows，标签读 tags */
    var order = ['items', 'rows', 'tags'];
    for (var i = 0; i < order.length; i++) if (block.props && block.props[order[i]]) return order[i];
    return '';
  }

  function pickBoundRows(block) {
    var key = bindingKeyOf(block);
    if (!key) return [];
    /* 与渲染一致：带上字段映射的别名，事件里才能用 ctx.row.title 而不是 type_name */
    return aliasRows(toArray(propValues(block)[key]), block.fieldMap);
  }

  function currentData(block) {
    var key = bindingKeyOf(block);
    var entry = key && block.props ? block.props[key] : null;
    if (!entry || entry.kind !== 'binding') return undefined;
    if (entry.sourceId === MODULE_VAR_SOURCE) {
      var mv = splitVarPath(entry.path);
      var table = mv.name ? publishVars(block) : null;
      return table ? get(table[mv.name], mv.rest) : undefined;
    }
    if (!entry.sourceId) return get(base, entry.path);
    var r = resolved[callKeyOf(entry.sourceId, entry.request, block.id)];
    return r ? get(r.data, entry.path) : undefined;
  }

  /**
   * 执行「页面初始化代码」。
   *
   * 这是产物里跑的第一段用户 JS（见 start()）。它直接改 base ——
   * 之后的接口插值、初始化注入、属性求值、事件里的 ctx.page 读的都是这份 base，
   * 所以「代码里先铺一层，动作再覆盖其中几个 key」这种写法天然成立。
   *
   * 规则与编辑器侧（useLowCodePage 的 runPageInitCode）一致：
   *  - ctx.page / 形参 page 就是基座本身；
   *  - ctx.set('a.b', v) / ctx.get('a.b') 走同一套路径规则；
   *  - ctx.storage 用 localStorage 存页面状态；
   *  - 出错不阻断页面，只在控制台 + toast 上报。
   *
   * 注意：这段代码住在一个 String.raw 模板里，注释里不能出现反引号，
   * 否则模板会提前收尾（表现为构建后产物脚本语法错误）。
   */
  function runInitCode() {
    var code = payload.initCode;
    if (!code || !String(code).trim()) return;

    var ctx = {
      /**
       * 基座用**代理**而不是原始对象：写 page.xxx = v 也要能触发重绘。
       * 这是「数据驱动」的关键 —— 用户不该为了让界面更新而换一种写法。
       */
      page: pageView,
      base: pageView,
      /** 改基座：写入后自动重绘（实际写入的仍是原始 base，代理只负责通知） */
      set: function (key, value) { return writeBase(key, value); },
      get: function (key) { return get(base, key); },
      /**
       * 手动触发一次重绘。
       *
       * 用于「原地改了数组 / 深层对象」这类代理拦不到的情况：
       *   ctx.page.items.push(x); ctx.refresh()
       */
      refresh: function () { refresh(null); },
      storage: {
        get: function (key, fallback) {
          try {
            var raw = window.localStorage.getItem(key);
            return raw == null ? (fallback === undefined ? null : fallback) : JSON.parse(raw);
          } catch (e) { return fallback === undefined ? null : fallback; }
        },
        set: function (key, value) {
          try { window.localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
        }
      },
      log: function () { try { console.log.apply(console, ['[lowcode:init]'].concat([].slice.call(arguments))); } catch (e) {} },
      warn: function () { try { console.warn.apply(console, ['[lowcode:init]'].concat([].slice.call(arguments))); } catch (e) {} },
      error: function () { try { console.error.apply(console, ['[lowcode:init]'].concat([].slice.call(arguments))); } catch (e) {} },
      toast: toast,
      now: function () { return new Date(); },
      /**
       * 按新参数再取一次数 —— 与事件里的 ctx.fetch 同一个实现（refetch）。
       *
       * 页面级没有 blockId：{{@变量}} 取不到值（页面级本来就没有本模块变量），
       * 调用键也不带模块指纹，与页面级初始化动作 / 全局变量同一档。
       */
      fetch: function (sourceId, request) { return refetch(sourceId, request, null); },
      /**
       * 模块间通信：页面级发射用 from = null（meta.scope 为 page）。
       *
       * 页面能做的不只是「监听」—— 它是唯一在**所有模块代码之前**跑的位置，
       * 所以「先准备好，再等模块通知」这类整页逻辑只能写在这里。
       */
      emit: function (name, payload, opts) { return busEmit(null, name, payload, opts); },
      on: function (name, fn) { return busOn('page', name, fn, false); },
      once: function (name, fn) { return busOn('page', name, fn, true); },
      off: function (name) { return busOff('page', name); },
      listeners: function () { return busOwned('page'); }
    };

    try {
      /* eslint-disable no-new-func */
      var fn = new Function('ctx', 'page', code);
      fn.call(base, ctx, pageView);
    } catch (err) {
      console.error('[lowcode] 初始化代码执行出错', err);
      toast('初始化代码出错：' + (err && err.message ? err.message : err));
    }
  }

  /* ---------------------------------------------------------- 启动 */

  /**
   * ctx.block —— 「我是谁」。
   *
   * 事件与模块初始化代码都能拿到；页面初始化代码没有它（那时还没有「当前模块」）。
   * 给备注名与协议 id 是为了让日志直接可读：只给 id 的话
   * ctx.log(ctx.block.id) 打出来是一串 UUID，排查还得回编辑器对着看。
   *
   * 返回的是**每次新建的快照**，不是一个共享对象：用户改它（比如
   * ctx.block.id = 'x'）不会影响别的模块、也不会影响运行时自己的定位。
   */
  function blockInfo(block) {
    return {
      id: block.id,
      title: block.title || '',
      protocolId: block.protocolId || ''
    };
  }

  /**
   * 执行**某个模块**的初始化代码（模块级，不是页面级）。
   *
   * 与 runInitCode 的区别只有两点：
   *  1. 作用范围 / 时机：它属于一个模块，在 start 里紧跟页面代码之后跑一遍，
   *     早于任何请求、渲染与事件绑定（与编辑器 resolveAll 的顺序一致）；
   *  2. 可以拿到「当前是哪个模块」—— ctx.block，用来做按模块记日志 / 埋点。
   *
   * 出错不阻断页面：只在控制台 + toast 上报这个模块的代码挂了。
   */
  function runBlockInitCode(block) {
    var code = block && block.initCode;
    if (!code || !String(code).trim()) return;

    var ctx = {
      /** 基座（代理）：写 page.xxx = v 也会触发整页重绘 */
      page: pageView,
      base: pageView,
      /** 改基座 + 整页重绘（其他模块可能也读这个 key） */
      set: function (key, value) { return writeBase(key, value); },
      get: function (key) { return get(base, key); },
      /**
       * 只改**本模块**的属性值：ctx.setProp('text', '新标题')。
       *
       * 与 ctx.set 的分工：
       *  - ctx.set 是改页面共享数据，别的模块读同一个 key 也会跟着变；
       *  - ctx.setProp 改的是这个模块自己的显示值，别人不受影响，而且只重绘自己。
       *
       * 「改数据 → 自动重绘」最常用的一档 —— 多数需求就是「把这个模块的文案/数字
       * 换成我算出来的值」，不需要动页面级数据。
       */
      setProp: function (key, value) { return setProp(block, key, value); },
      /**
       * 手动重绘：只重绘本模块。
       * 原地改了数组 / 深层对象（代理拦不到）之后调一次即可。
       */
      refresh: function () { refresh(block.id); },
      storage: {
        get: function (key, fallback) {
          try {
            var raw = window.localStorage.getItem(key);
            return raw == null ? (fallback === undefined ? null : fallback) : JSON.parse(raw);
          } catch (e) { return fallback === undefined ? null : fallback; }
        },
        set: function (key, value) {
          try { window.localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
        }
      },
      block: blockInfo(block),
      /**
       * 模块内变量的写入入口：ctx.var('shape', ...)。
       *
       * 给返回值是为了能写 const shape = ctx.var('shape', ...) 这种一行两用。
       * 它的值会出现在 window.__LC_MODULES__[blockId].shape，并在本模块的
       * 事件代码里直接当形参可用（与属性上配的变量同一待遇）。
       */
      var: function (name, value) { return setVar(block, name, value); },
      /**
       * 读本模块变量（模块初始化代码里）。
       *
       * 模块代码的执行顺序在「请求 → 渲染」之前，此时属性上配的变量还取不到值
       * （它依赖接口结果），能读到的是代码自己 ctx.var() 刚写的那几个 ——
       * 这正是「先算一份中间结果，再按名字取回来复用」需要的语义。
       */
      getVar: function (name, fallback) { return getVarOf(block, name, fallback); },
      /**
       * 模块间通信：在模块初始化代码里「先听」。
       *
       * 模块代码是「按 blocks 顺序、在页面代码之后」跑的，所以在这里 on
       * 能收到所有**模块**发出的事件；页面代码发出的要配 retain: true
       * 才收得到（那条发射早于本段注册）。
       */
      emit: function (name, payload, opts) { return busEmit(blockInfo(block), name, payload, opts); },
      on: function (name, fn) { return busOn(block.id, name, fn, false); },
      once: function (name, fn) { return busOn(block.id, name, fn, true); },
      off: function (name) { return busOff(block.id, name); },
      listeners: function () { return busOwned(block.id); },
      log: function () { try { console.log.apply(console, ['[lowcode:init:' + block.id + ']'].concat([].slice.call(arguments))); } catch (e) {} },
      warn: function () { try { console.warn.apply(console, ['[lowcode:init:' + block.id + ']'].concat([].slice.call(arguments))); } catch (e) {} },
      error: function () { try { console.error.apply(console, ['[lowcode:init:' + block.id + ']'].concat([].slice.call(arguments))); } catch (e) {} },
      toast: toast,
      now: function () { return new Date(); },
      /**
       * 按新参数再取一次数（与事件里的 ctx.fetch 同一个实现）。
       *
       * 带 blockId：参数里的 {{@变量}} 按**本模块**命名空间取值，
       * 调用键也带模块指纹 —— 两个模块用同一个接口、不同参数时结果不会互相覆盖。
       */
      fetch: function (sourceId, request) { return refetch(sourceId, request, block.id); }
    };

    try {
      /* eslint-disable no-new-func */
      var fn = new Function('ctx', 'page', code);
      fn.call(base, ctx, pageView);
    } catch (err) {
      console.error('[lowcode] 模块初始化代码执行出错（' + block.id + '）', err);
      toast('模块初始化代码出错：' + (err && err.message ? err.message : err));
    }
  }

  /**
   * 按页面顺序把所有模块的初始化代码跑一遍。
   *
   * 顺序必须是「按 blocks 数组」而不是并行：模块代码之间可能互相依赖，
   * 谁先完成就谁先写的并行结果不可预期。与编辑器侧
   * （useLowCodePage.runAllBlockInitCode）保持同一条规则。
   *
   * 只在 start 跑这一次，**不为每次重绘再跑**（三处理由）：
   *  1. 语义本来就是「这个模块所有逻辑里最先跑的那一段」，跑在页面代码之后、
   *     任何请求与渲染之前，一次就够；
   *  2. 编辑器侧也是跑一次（resolveAll 里），产物重跑会让「编辑器里正常、
   *     产物里数据翻倍」—— ctx.page.list.push(x) 这种写法最典型；
   *  3. 重绘时这段代码能拿到的环境和第一次完全一样（此时数据还在 data /
   *     resolved 里，不在基座上），再跑一遍不会有新结果，只会有新副作用。
   */
  function runBlockInitCodes() {
    var blocks = payload.blocks || [];
    for (var i = 0; i < blocks.length; i++) {
      runBlockInitCode(blocks[i]);
    }
  }

  /**
   * 动态数据失败时给出可见反馈。
   *
   * 不加这一层的话，动态模块在产物里最常见的问题是「接口跨域 / 缺 token」，
   * 表现出来只是「暂无数据」——用户会以为是配置错了，回编辑器反复改绑定。
   * 这里把第一条错误原文抛到 toast 上，一眼就能看出是 401 还是 CORS。
   */
  function reportFailures() {
    var failed = [];
    for (var id in resolved) {
      if (resolved[id] && resolved[id].ok === false) failed.push(resolved[id].error);
    }
    if (!failed.length) return;
    toast('数据加载失败：' + failed[0]);
  }

  function renderDynamic() {
    payload.blocks.forEach(function (block) {
      if (block.dataMode !== 'dynamic') return;
      inject(block);
    });
  }

  function bindAll() {
    payload.blocks.forEach(function (block) {
      /* 静态模块的数据已经烘干进 DOM，只补事件 */
      if (block.dataMode === 'dynamic') return;
      bindEvents(block);
    });
  }

  function start() {
    /**
     * ★ 第一步：跑页面初始化代码。
     *
     * 位置与编辑器（useLowCodePage.resolveAll 里的 applyPageInitCode）一致：
     * 在**任何**接口请求、初始化注入、渲染、事件绑定之前。
     *
     * 原因同上：接口参数 / header / body 里的 {{key}} 是从基座插值的，
     * 而初始化代码往往正是「先把这些 key 算出来」的那一段 —— 放到后面跑，
     * 首次请求带出去的就是空参数，且产物的首屏已经画完了。
     *
     * 出错只记控制台 + toast，不阻断页面：初始化代码写崩不该让整页白屏。
     */
    runInitCode();

    /**
     * ★ 第二步：跑各模块的初始化代码。
     *
     * 位置在页面代码之后、绑事件与请求之前 —— 与编辑器（resolveAll 里
     * 页面代码 → 模块代码 → 发请求）严格对齐：模块代码常常正是「给这个模块
     * 算一个请求参数 / 派生一份显示数据」的那一段，晚一步跑首屏就是旧的，
     * 而接口参数的 {{key}} 插值也只能取到这一刻的基座。
     */
    runBlockInitCodes();

    bindAll();

    /**
     * 会不会联网，取决于三件事：
     *  1. 有动态模块（它的全部意义就是「产物自己请求」）；
     *  2. 有模块把**接口**数据声明成了全局变量 —— 变量本身就是那份接口数据，
     *     不请求就永远是 undefined，这是功能本身要求的，不是额外开销；
     *  3. 有初始化动作引用了接口 —— 那是「接口数据注入基座」这条主数据链路，
     *     不请求就没有可注入的东西，绑定该 key 的模块（包括静态模块）全是空的。
     *
     * 第 3 条是补上的：之前只看前两条，于是「全部模块静态 + 接口注入基座」的页面
     * 在产物里一个请求都不发，注入被离线分支跳过，模块全空；
     * 而编辑器画布上一切正常（编辑器不看动态模块，照样请求、照样注入）。
     * 用户选「静态」的含义是「模块不要自己实时请求」，不是「整页不要联网」。
     *
     * 除此之外一律不请求：不能因为页面里配了几个常量注入就偷偷发请求。
     */
    var needData = hasDynamicBlocks() || varsNeedHttp() || initNeedsHttp();

    if (!needData) {
      /**
       * 不联网也要把「基座」这一层算完，否则指向基座数据源的变量永远是 undefined
       * —— 而「纯本地数据 + 事件交互」正是这类页面最常见的形态。
       * 顺序与联网分支一致：先注入（常量 / 基座派生），再算基座数据源，最后发布变量。
       */
      runInit(true);
      resolveBaseSources();
      publishAllVars();
      /* 不发请求 = 没有「等数据回来」这一步，直接进入可重绘状态 */
      DATA_READY = true;
      return;
    }

    /**
     * 不在数据回来之前重绘动态模块：
     * 产物里的首屏本来就是「空的骨架」（绑定的属性在 buildPreviewHtml 里
     * 就被留空了，见 preview-renderer.pendingBoundValues），等 resolveAll
     * 完成再一次性填上。提前重绘只会白白多画一遍空内容。
     */
    resolveAll().then(function () {
      reportFailures();
      publishAllVars();
      DATA_READY = true;
      renderDynamic();
    }).catch(function (e) {
      console.error('[lowcode] 数据加载失败', e);
      publishAllVars();
      DATA_READY = true;
      renderDynamic();
    });

    /**
     * 轮询调度：等**最近一条**到点，而不是固定心跳。
     *
     * 固定心跳（setInterval(min)）有个相位问题：接口的完成时刻与心跳节拍
     * 天然错开，下一跳检查时常差往往「差一点点」，于是 1200ms 的接口实际
     * 两跳才刷一次 —— 用户填 1200 看到的是 2400。改成「每次排一条到期最近的
     * 定时器」，间隔就是设置值的真实值。
     *
     * 这里必须用 === null 判空：0 的含义是「已经到点，立刻取」，
     * 用 !delay 会把 0 当成「不需要轮询」而整个关掉定时器。
     */
    if (nextDelay() === null) return;
    pollLoop();
  }

  /**
   * 距「下一条调用到点」还有多少毫秒。
   *
   * 没有任何接口设了 refreshInterval 时返回 null（调用方据此不再排定时器）；
   * 已到点返回 0（立刻取）。
   */
  function nextDelay() {
    var calls = payload.calls || [];
    var now = Date.now();
    var min = null;
    for (var i = 0; i < calls.length; i++) {
      var src = sourceById(calls[i].sourceId);
      if (!src || src.kind !== 'http') continue;
      var interval = effectiveInterval(src);
      if (!interval) continue;
      var delta = lastAt(calls[i].key) + interval - now;
      if (delta < 0) delta = 0;
      if (min === null || delta < min) min = delta;
    }
    return min;
  }

  function pollLoop() {
    poll().then(function (changed) {
      if (!changed) return;
      /* 只有真的取到新数据才重绘 —— 变量也要跟着更新，
         否则事件里读到的还是上一轮的值 */
      publishAllVars();
      renderDynamic();
    }).catch(function () {}).then(function () {
      var delay = nextDelay();
      if (delay === null) return;
      /* 下限 50ms：一批调用都到点时下一轮会立刻到 0，不能退化成忙循环 */
      setTimeout(pollLoop, Math.max(50, delay));
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
`
