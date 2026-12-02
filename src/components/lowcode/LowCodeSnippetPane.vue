<script setup lang="ts">
/**
 * 放大编辑时右侧那一列：「快捷编码」+「快捷键」两个页签。
 *
 * 为什么会有这一列：
 *  编辑器下方的「内置函数使用方法」（LowCodeCtxApiHelp）回答的是「有哪些能力」，
 *  但用户真正卡住的是「这一段该怎么写」：ctx.fetch 的第二个参数长什么样、
 *  ctx.on 的回调有几个形参、POST 的 body 到底是对象还是字符串。
 *  放大编辑时右半屏本来是空的 —— 正好拿来摊开一份「照抄即用」的清单。
 *
 * 为什么要第二个页签（快捷键）：
 *  上一轮只解决了「写什么」，没解决「怎么改」。用户从 VS Code / Cursor 过来，
 *  手上最熟的两个动作在这里都没有：删掉选中的几行、把选中的几行复制一份。
 *  这两个动作也放不进「快捷编码」—— 那里点一条是**往代码里插一段字**，
 *  而这里按一下是**对现有的行做操作**，混在一个列表里会让人以为它们也能点。
 *
 * 三条约定：
 *  1. 代码写字面量、说明走 i18n（清单见 code-snippets.ts / code-shortcuts.ts）；
 *  2. 只列当前作用域真的存在的方法 —— 页面初始化代码里没有 ctx.setProp / ctx.row，
 *     ctx.fetch 虽然三层都有，但「参数从哪来」不同，清单里会按作用域换写法；
 *  3. 点一条 = 插入到光标处，而不是打开预览 / 弹窗。这个组件的全部价值就是少打字。
 *
 * 交互细节：条目用 `@mousedown.prevent` 吃掉默认行为，
 * 这样点按钮时编辑器**不会失焦** —— 光标位置还在，插入点就是用户刚才停的那里；
 * 顺带也不会触发「失焦才提交」的落盘（白提交一次没有意义）。
 * 页签按钮同样如此：切到「快捷键」之后多半马上要按那几个键，焦点得留在编辑器里。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { snippetGroups, type SnippetScope } from './code-snippets'
import { shortcutList } from './code-shortcuts'

const props = withDefaults(
  defineProps<{
    /** 这段代码跑在哪：页面初始化 / 模块初始化 / 事件 */
    scope: SnippetScope
  }>(),
  {},
)

const emit = defineEmits<{
  /** 用户点了某一条：把这段代码插到编辑器光标处 */
  insert: [code: string]
}>()

const { t } = useI18n()

type PaneTab = 'snippets' | 'shortcuts'

/**
 * 默认停在「快捷编码」。
 *
 * 它是这个列的主职；「快捷键」是查手册性质的 —— 用户点进来是想找一段代码，
 * 顺手看到右边还有个页签就够了，不该让手册先占满屏幕。
 */
const activeTab = ref<PaneTab>('snippets')

const keyword = ref('')

/** 快捷键清单按平台给键帽（Mac 上 ⌘ / ⌥，其它平台 Ctrl / Alt）；键位由编辑器真正注册 */
const shortcuts = shortcutList()

/**
 * 搜索：签名、说明、分类名三者任意命中。
 * 中文用户大多搜「请求」「接口」「提示」这类用途词，所以说明与分类名都要参与匹配，
 * 只匹配 `ctx.fetch` 的话他们永远搜不到自己想要的那条。
 */
const groups = computed(() => {
  const all = snippetGroups(props.scope)
  const key = keyword.value.trim().toLowerCase()
  if (!key) return all
  return all
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        const desc = t('lowcode.' + item.descKey).toLowerCase()
        const groupLabel = t(group.labelKey).toLowerCase()
        return (
          item.sig.toLowerCase().includes(key) ||
          desc.includes(key) ||
          groupLabel.includes(key)
        )
      }),
    }))
    .filter((group) => group.items.length > 0)
})

const totalCount = computed(() =>
  groups.value.reduce((sum, group) => sum + group.items.length, 0),
)
</script>

<template>
  <aside class="lc-snip">
    <!--
      两个页签常驻在顶部：条数直接写在标签里（「快捷编码 28」「快捷键 2」），
      省掉「点进去才知道有几条」这一步。
    -->
    <div class="lc-snip-tabs" role="tablist">
      <button
        type="button"
        role="tab"
        class="lc-snip-tab"
        :class="{ active: activeTab === 'snippets' }"
        :aria-selected="activeTab === 'snippets'"
        @mousedown.prevent
        @click="activeTab = 'snippets'"
      >
        <span class="lc-snip-title">{{ t('lowcode.snippetsTitle') }}</span>
        <span class="lc-snip-count">{{ totalCount }}</span>
      </button>
      <button
        type="button"
        role="tab"
        class="lc-snip-tab"
        :class="{ active: activeTab === 'shortcuts' }"
        :aria-selected="activeTab === 'shortcuts'"
        @mousedown.prevent
        @click="activeTab = 'shortcuts'"
      >
        <span class="lc-snip-title">{{ t('lowcode.shortcutsTitle') }}</span>
        <span class="lc-snip-count">{{ shortcuts.length }}</span>
      </button>
    </div>

    <template v-if="activeTab === 'snippets'">
      <input
        v-model="keyword"
        type="search"
        class="lc-snip-search"
        :placeholder="t('lowcode.snippetsSearch')"
        spellcheck="false"
      />

      <p class="lc-snip-hint">{{ t('lowcode.snippetsHint') }}</p>

      <div class="lc-snip-body">
        <section v-for="group in groups" :key="group.id" class="lc-snip-group">
          <h4 class="lc-snip-group-title">
            {{ t(group.labelKey) }}
            <span class="lc-snip-group-count">{{ group.items.length }}</span>
          </h4>
          <button
            v-for="item in group.items"
            :key="item.id"
            type="button"
            class="lc-snip-item"
            :title="t('lowcode.snippetsInsertTip', { sig: item.sig })"
            @mousedown.prevent
            @click="emit('insert', item.code)"
          >
            <code class="lc-snip-sig">{{ item.sig }}</code>
            <span class="lc-snip-desc">{{ t('lowcode.' + item.descKey) }}</span>
          </button>
        </section>

        <p v-if="!groups.length" class="lc-snip-empty">{{ t('lowcode.snippetsEmpty') }}</p>
      </div>
    </template>

    <template v-else>
      <p class="lc-snip-hint">{{ t('lowcode.shortcutsHint') }}</p>

      <div class="lc-snip-body">
        <!--
          快捷键是**照着按**的，不是点的，所以这里不做成按钮：
          一块可点区域会让人以为点一下等于执行一次，而它只是手册。
          键位与编辑器里注册的 keybinding 同源（code-shortcuts.ts），不会各自漂移。
        -->
        <div v-for="item in shortcuts" :key="item.id" class="lc-snip-shortcut">
          <div class="lc-snip-keys">
            <kbd v-for="(key, index) in item.keys" :key="index" class="lc-snip-key">{{ key }}</kbd>
          </div>
          <span class="lc-snip-key-desc">{{ t(item.descKey) }}</span>
        </div>
      </div>
    </template>
  </aside>
</template>

<style scoped>
/*
 * 整列是「放大态右半屏」：左边界一条细线，
 * 底色比编辑区浅一档，让「参考区 / 写作区」一眼分得开，但又不抢代码的注意力。
 */
.lc-snip {
  display: flex;
  flex-direction: column;
  /*
   * 宽度用 clamp 而不是写死：放大态是 90vw，小窗口（笔记本缩放）里 320px 会占到
   * 近一半，把写代码的地方挤没了；大屏上又没必要更宽。24vw 落在浮层宽度的 26% 左右，
   * 上下限把它夹在 240–340 之间。
   */
  flex: 0 0 clamp(240px, 24vw, 340px);
  min-height: 0;
  border-left: 1px solid var(--border);
  background: var(--surface-raised);
}

/* ---------- 页签 ---------- */

.lc-snip-tabs {
  display: flex;
  flex: 0 0 auto;
  gap: 1rem;
  padding: 0.45rem 0.7rem 0.1rem;
  border-bottom: 1px solid var(--border);
}

.lc-snip-tab {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-width: 0;
  padding: 0 0 0.32rem;
  border: none;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  cursor: pointer;
  transition: color var(--transition-fast), border-color var(--transition-fast);
}

.lc-snip-tab:hover {
  background: transparent;
  box-shadow: none;
  transform: none;
}

.lc-snip-tab.active {
  border-bottom-color: var(--primary);
}

.lc-snip-title {
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-faint);
}

.lc-snip-tab.active .lc-snip-title {
  color: var(--text-heading);
}

.lc-snip-count {
  font-size: var(--text-xs);
  color: var(--text-faint);
}

.lc-snip-tab.active .lc-snip-count {
  color: var(--primary-hover);
}

.lc-snip-search {
  flex: 0 0 auto;
  margin: 0.45rem 0.7rem 0;
  height: 24px;
  padding: 0 0.45rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font-size: var(--text-xs);
  outline: none;
}

.lc-snip-search:focus {
  border-color: var(--primary);
}

.lc-snip-hint {
  flex: 0 0 auto;
  margin: 0.35rem 0.7rem 0.2rem;
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--text-faint);
}

/* 列表区独立滚动：条目多的时候只滚这一块，标题与搜索框常驻 */
.lc-snip-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0.15rem 0.55rem 0.8rem;
}

/* ---------- 快捷编码 ---------- */

.lc-snip-group {
  margin-top: 0.55rem;
}

.lc-snip-group-title {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 0 0 0.3rem 0.15rem;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--text-faint);
  text-transform: uppercase;
}

.lc-snip-group-count {
  font-weight: 500;
  opacity: 0.7;
}

/*
 * 条目：一行签名 + 一行说明。
 * 不做 hover 才显形的操作按钮 —— 点整块就是插入，少一次瞄准。
 */
.lc-snip-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  margin-bottom: 3px;
  padding: 5px 7px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: var(--surface);
  text-align: left;
  cursor: pointer;
  transition:
    border-color var(--transition-fast),
    background var(--transition-fast);
}

.lc-snip-item:hover,
.lc-snip-item:focus-visible {
  border-color: var(--primary-ring);
  background: var(--primary-light);
  transform: none;
}

/*
 * 签名用等宽字体、主色：这是「照抄的那一行」，必须比说明显眼。
 * 换行交给 word-break —— ctx.fetch 后面跟着 query / body 的时候一行放不下。
 */
.lc-snip-sig {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  line-height: 1.4;
  color: var(--primary-hover);
  word-break: break-all;
}

.lc-snip-desc {
  font-size: 10.5px;
  line-height: 1.45;
  color: var(--text-muted);
}

.lc-snip-empty {
  margin: 1rem 0.3rem;
  font-size: var(--text-xs);
  color: var(--text-faint);
}

/* ---------- 快捷键 ---------- */

/*
 * 一条 = 一排键帽 + 一行说明。
 * 上下留白比「快捷编码」的条目大一点：这里只有两条，稀疏一点反而更好扫。
 */
.lc-snip-shortcut {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 0.5rem 0.45rem;
  border-bottom: 1px dashed var(--border);
}

.lc-snip-shortcut:last-child {
  border-bottom: none;
}

.lc-snip-keys {
  display: flex;
  align-items: center;
  gap: 3px;
}

/*
 * 键帽：白底 + 一条细边 + 一点下沿阴影，模拟真正按下去的那块键。
 * 不做 hover / 点击态 —— 它是说明书上的图，不是按钮。
 */
.lc-snip-key {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border: 1px solid var(--border);
  border-bottom-width: 2px;
  border-radius: 5px;
  background: var(--surface);
  color: var(--text-heading);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  line-height: 1;
}

.lc-snip-key-desc {
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--text-muted);
}
</style>
