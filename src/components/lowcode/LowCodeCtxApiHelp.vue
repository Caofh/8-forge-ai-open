<script setup lang="ts">
/**
 * 「内置函数使用方法」——代码编辑器下方的 ctx API 参考。
 *
 * 为什么要有这个组件：
 *  之前这里是两行灰色长文案（`可用：ctx.set / ctx.get / ...` + 把所有规则塞进
 *  一句话的说明）。信息其实全在，但**没法扫读**：14 个函数连成一行，
 *  用户要用的那个永远找不到，也分不清哪个是框架内置的、哪个是自己配的。
 *
 * 现在的形态由三个约束决定：
 *  1. 右栏只有约 280–340px 宽 —— 分类用一行可换行的 chip，不做侧边树；
 *  2. 不能把下面的「事件」区块顶出屏幕 —— 只展开当前分类（同类最多 5 条），
 *     整块高度稳定在 200px 上下；全部平铺是 580px，等于把事件挤走；
 *  3. 分类名 + 条数必须同时可见 —— 用户先要「知道自己有哪些能力」，
 *     再决定点开哪一类；藏进下拉框等于没有分类。
 *
 * 作用域（scope）决定能看到哪些函数：页面级初始化代码拿不到 ctx.setProp /
 * ctx.var / ctx.block（那时还没有「当前模块」），列出来只会让人照着写错。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

type ApiScope = 'page' | 'block'

type ApiItem = {
  /** 函数签名：照抄即用，故不进 i18n */
  sig: string
  /** 说明文字的 i18n key（`lowcode.ctxApiXxx`） */
  key: string
  scopes: ApiScope[]
}

type ApiGroup = {
  id: string
  labelKey: string
  items: ApiItem[]
}

const props = withDefaults(
  defineProps<{
    /** 哪个作用域的代码在编辑：页面级 / 模块级 */
    scope?: ApiScope
    /** `ctx.setProp` 可直接改的名字（属性名 / 变量名），模块作用域才有 */
    setPropNames?: string[]
    /** 本段代码 `ctx.var()` 注入的变量名 */
    codeVarNames?: string[]
  }>(),
  {
    scope: 'block',
    setPropNames: () => [],
    codeVarNames: () => [],
  },
)

const { t } = useI18n()

const ALL: ApiScope[] = ['page', 'block']
const MODULE_ONLY: ApiScope[] = ['block']

/**
 * 函数清单。
 *
 * 分组按「写这段代码时的真实顺序」排：先想改数据 → 再想读数据 → 存中间结果 →
 * 取模块身份 → 落盘 → 最后才是调试。调试放最后是因为它是兜底手段，不是主流程。
 * 「改数据」放在第一位：这段代码 90% 的用途就是改数据让界面变。
 */
const GROUPS: ApiGroup[] = [
  {
    id: 'data',
    labelKey: 'lowcode.ctxApiGroupData',
    items: [
      { sig: 'ctx.setProp(key, value)', key: 'ctxApiSetProp', scopes: MODULE_ONLY },
      { sig: 'ctx.set(key, value)', key: 'ctxApiSet', scopes: ALL },
      { sig: 'ctx.refresh()', key: 'ctxApiRefresh', scopes: ALL },
    ],
  },
  {
    id: 'read',
    labelKey: 'lowcode.ctxApiGroupRead',
    items: [
      { sig: 'ctx.get(key)', key: 'ctxApiGet', scopes: ALL },
      { sig: 'ctx.page', key: 'ctxApiPage', scopes: ALL },
      /**
       * 读本模块变量：属性上配的「全局变量」+ 代码里 `ctx.var()` 写的，
       * 与 ctx.setProp 的读取侧对称（setProp 改属性，getVar 读变量）。
       *
       * 只在模块作用域出现：页面初始化代码跑的时候还没有「本模块」。
       */
      { sig: 'ctx.getVar(name, fallback?)', key: 'ctxApiGetVar', scopes: MODULE_ONLY },
    ],
  },
  {
    id: 'vars',
    labelKey: 'lowcode.ctxApiGroupVars',
    items: [{ sig: 'ctx.var(name, value)', key: 'ctxApiVar', scopes: MODULE_ONLY }],
  },
  {
    /**
     * 模块间通信。放在「变量」之后、「本模块」之前：写代码时的顺序是
     * 「我要发一个事件」→「我要知道我是谁（日志里带模块名）」，
     * 而总线是跨模块的那一层，比「本模块」更靠近业务。
     */
    id: 'bus',
    labelKey: 'lowcode.ctxApiGroupBus',
    items: [
      { sig: 'ctx.emit(name, payload?)', key: 'ctxApiEmit', scopes: ALL },
      { sig: 'ctx.on(name, fn)', key: 'ctxApiOn', scopes: ALL },
      { sig: 'ctx.once(name, fn)', key: 'ctxApiOnce', scopes: ALL },
      { sig: 'ctx.off(name?)', key: 'ctxApiOff', scopes: ALL },
    ],
  },
  {
    id: 'module',
    labelKey: 'lowcode.ctxApiGroupModule',
    items: [{ sig: 'ctx.block', key: 'ctxApiBlock', scopes: MODULE_ONLY }],
  },
  {
    id: 'storage',
    labelKey: 'lowcode.ctxApiGroupStorage',
    items: [
      { sig: 'ctx.storage.get(key, fallback)', key: 'ctxApiStorageGet', scopes: ALL },
      { sig: 'ctx.storage.set(key, value)', key: 'ctxApiStorageSet', scopes: ALL },
    ],
  },
  {
    /**
     * 取数。
     *
     * 放在「存储」之后、「调试」之前：写代码时的顺序是「先改 / 读数据 → 存中间状态
     * → 按新参数再要一份数据 → 最后打印看结果」。放太前面会让最常用的 set /
     * setProp 沉到下面去。
     *
     * 三个作用域都有：初始化代码与事件里都是同一个方法、同一套参数形状
     * （见 useLowCodePage.fetchSource 与 dynamic-runtime.refetch）。
     */
    id: 'fetch',
    labelKey: 'lowcode.ctxApiGroupFetch',
    items: [{ sig: 'ctx.fetch(sourceId, request?)', key: 'ctxApiFetch', scopes: ALL }],
  },
  {
    id: 'debug',
    labelKey: 'lowcode.ctxApiGroupDebug',
    items: [
      { sig: 'ctx.toast(message)', key: 'ctxApiToast', scopes: ALL },
      { sig: 'ctx.log(value, ...)', key: 'ctxApiLog', scopes: ALL },
      { sig: 'ctx.warn(value, ...)', key: 'ctxApiWarn', scopes: ALL },
      { sig: 'ctx.error(value, ...)', key: 'ctxApiError', scopes: ALL },
      { sig: 'ctx.now()', key: 'ctxApiNow', scopes: ALL },
    ],
  },
]

/** 按作用域过滤：空分类整块不出现，tab 上不留死入口 */
const groups = computed(() =>
  GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => item.scopes.includes(props.scope)),
  })).filter((group) => group.items.length > 0),
)

/** 当前分类；切作用域后旧 id 可能不存在，activeGroup 会回落到第一类 */
const activeId = ref('data')
const activeGroup = computed(
  () => groups.value.find((group) => group.id === activeId.value) ?? groups.value[0],
)

const totalCount = computed(() =>
  groups.value.reduce((sum, group) => sum + group.items.length, 0),
)

const hasNames = computed(
  () => props.setPropNames.length > 0 || props.codeVarNames.length > 0,
)
</script>

<template>
  <div class="lc-api">
    <!--
      命名空间清单：这些名字是「这个模块此刻真的能写」的动态集合，
      与下面的通用函数表不是一回事，因此放在最上面常驻显示 ——
      用户照着它写 ctx.setProp，不该需要先点开某一类才看得到。
    -->
    <div v-if="hasNames" class="lc-api-names">
      <div v-if="setPropNames.length" class="lc-api-name-row">
        <span class="lc-api-name-label">
          <code>ctx.setProp</code> {{ t('lowcode.ctxApiSetPropNames') }}
        </span>
        <span class="lc-api-name-chips">
          <code v-for="name in setPropNames" :key="name" class="lc-api-chip">{{ name }}</code>
        </span>
        <span class="lc-api-name-note">{{ t('lowcode.ctxApiNameNote') }}</span>
      </div>
      <div v-if="codeVarNames.length" class="lc-api-name-row">
        <span class="lc-api-name-label">{{ t('lowcode.ctxApiVarNames') }}</span>
        <span class="lc-api-name-chips">
          <code v-for="name in codeVarNames" :key="name" class="lc-api-chip is-code">{{ name }}</code>
        </span>
      </div>
    </div>

    <!-- 函数表：分类 chip（可换行）+ 只展开当前类，高度稳定不挤走「事件」 -->
    <section class="lc-api-doc" :data-scope="scope">
      <header class="lc-api-head">
        <span class="lc-api-badge">{{ t('lowcode.ctxApiBadge') }}</span>
        <span class="lc-api-title">{{ t('lowcode.ctxApiTitle') }}</span>
        <span class="lc-api-count">{{ t('lowcode.ctxApiCount', { count: totalCount }) }}</span>
      </header>

      <p class="lc-api-note">{{ t('lowcode.ctxApiNote') }}</p>

      <nav class="lc-api-tabs" role="tablist">
        <button
          v-for="group in groups"
          :key="group.id"
          type="button"
          role="tab"
          class="lc-api-tab"
          :class="{ 'is-active': activeGroup?.id === group.id }"
          :aria-selected="activeGroup?.id === group.id"
          @click="activeId = group.id"
        >
          {{ t(group.labelKey) }}
          <span class="lc-api-tab-count">{{ group.items.length }}</span>
        </button>
      </nav>

      <div v-if="activeGroup" class="lc-api-body" role="tabpanel">
        <div v-for="item in activeGroup.items" :key="item.sig" class="lc-api-item">
          <code class="lc-api-sig">{{ item.sig }}</code>
          <span class="lc-api-text">{{ t('lowcode.' + item.key) }}</span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
/*
 * 整块是「卡片里分块」的版式：浅底 + 细描边，与右栏其它区块
 * （模块 id、数据源卡片）同一视觉语言；内层只靠一条虚线分隔，不再套框，
 * 否则窄栏里会出现三层嵌套边框。
 */
.lc-api {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  margin-top: 0.45rem;
}

/* ---------------- 命名空间清单 ---------------- */

.lc-api-names {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  padding: 0.4rem 0.5rem;
  border: 1px dashed var(--border-strong, var(--border));
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.045);
}

.lc-api-name-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem 0.3rem;
  min-width: 0;
}

.lc-api-name-label {
  font-size: 10px;
  color: var(--text-muted);
  font-weight: 650;
}

.lc-api-name-label code {
  padding: 0 0.18rem;
  border-radius: 3px;
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
  font-size: 10px;
}

.lc-api-name-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.22rem;
}

.lc-api-name-note {
  font-size: 9.5px;
  color: var(--text-faint);
}

.lc-api-chip {
  padding: 0.02rem 0.3rem;
  border-radius: 4px;
  background: rgba(184, 149, 106, 0.18);
  color: var(--primary-hover);
  font-size: 10px;
  font-weight: 650;
  font-family: var(--font-mono, ui-monospace, monospace);
}

/* 代码写进去的变量：虚线下划线，与「属性上配的变量」区分来源 */
.lc-api-chip.is-code {
  text-decoration: underline dotted;
  text-underline-offset: 2px;
}

/* ---------------- 内置函数表 ---------------- */

.lc-api-doc {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  padding: 0.5rem 0.55rem 0.55rem;
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.08));
  border-radius: 10px;
  background: var(--surface-raised, #fff);
}

.lc-api-head {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  min-width: 0;
}

/*
 * 「内置」标签。
 * 用户最容易混的是「框架内置函数」与「我配的变量 / 我自己定义的函数」，
 * 所以在标题前钉一个标签，一眼分清这份表讲的是框架给的东西。
 */
.lc-api-badge {
  flex: none;
  padding: 0.02rem 0.28rem;
  border-radius: 4px;
  background: var(--primary-hover);
  color: #fff;
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.lc-api-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--text);
}

.lc-api-count {
  margin-left: auto;
  flex: none;
  font-size: 9.5px;
  color: var(--text-faint);
}

.lc-api-note {
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  color: var(--text-faint);
}

/* 分类 chip：窄栏里必然换行，gap 同时管行内与行间 */
.lc-api-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 0.22rem;
}

.lc-api-tab {
  display: inline-flex;
  align-items: center;
  gap: 0.18rem;
  padding: 0.1rem 0.36rem;
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.1));
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 650;
  cursor: pointer;
  transition:
    color 0.15s ease,
    border-color 0.15s ease,
    background 0.15s ease;
}

.lc-api-tab:hover {
  border-color: rgba(184, 149, 106, 0.55);
  color: var(--primary-hover);
}

.lc-api-tab.is-active {
  border-color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.16);
  color: var(--primary-hover);
}

.lc-api-tab-count {
  font-size: 9px;
  opacity: 0.72;
}

.lc-api-body {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  padding-top: 0.35rem;
  border-top: 1px dashed var(--border-subtle, rgba(0, 0, 0, 0.08));
}

.lc-api-item {
  display: flex;
  flex-direction: column;
  gap: 0.08rem;
  min-width: 0;
}

/*
 * 签名：等宽 + 浅底，看起来像「可以复制走的一行」而不是普通文字。
 * 允许横向滚动而不折行 —— 折行会把 ctx.storage.get(key, fallback)
 * 断成两行，用户复制时容易少抄一半。
 */
.lc-api-sig {
  align-self: flex-start;
  max-width: 100%;
  padding: 0.02rem 0.28rem;
  border-radius: 4px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10px;
  white-space: nowrap;
  overflow-x: auto;
  scrollbar-width: none;
}

.lc-api-sig::-webkit-scrollbar {
  display: none;
}

/* 说明文字比签名小半档、更淡：扫读时先看签名，需要时才看它 */
.lc-api-text {
  font-size: 9.5px;
  line-height: 1.45;
  color: var(--text-faint);
  word-break: break-word;
}
</style>
