<script setup lang="ts">
/**
 * 文档模块的「首页」：进入模块、且没有选中任何文档时，它占据中间那一栏。
 *
 * 为什么要有这一页 ——
 * 以前 `loadTree` 在首次加载时**默认打开第一篇文档**，用户一进模块就被塞进
 * 一篇陌生的文档（可能是很久以前的草稿），想新建反而得先想法子离开它。
 * 现在默认停在首页，由用户自己决定「继续写哪一篇」还是「新建一篇」。
 *
 * 本组件只负责展示与转发意图，不碰 IPC：
 *  - 新建 / 导入都要先确定落在哪个空间、要落库后再刷新目录树，那些都在父级；
 *  - 打开某篇文档同样走父级的 openDocument（它还要先 flush 未落库的内容）。
 *
 * 关于「落在哪个空间」——
 * 首页没有「当前空间」这个上下文。空间只有一个时无从选错，直接执行；
 * 一旦有多个，本组件先弹一个空间选择浮层，由用户指定，**不**替用户猜。
 * （父级仍保留兜底推断，只用于 0 / 1 个空间这两种不由用户决定的情形。）
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useLocale } from '@/i18n/composables/useLocale'
import type { DocumentSpaceNode } from '@shared/documents/types'

const props = defineProps<{
  /** 目录树（只读，用来算「最近编辑」） */
  tree: DocumentSpaceNode[]
  /**
   * 目录树是否还在首次加载。
   *
   * 只用来压掉「还没有文档」这句结论性文案 —— 树还在路上时说「没有文档」是错的。
   */
  loading?: boolean
  /** 「最近编辑」最多展示几篇 */
  recentLimit?: number
}>()

const emit = defineEmits<{
  /** 点了最近编辑里的某一篇 */
  'select-document': [documentId: string]
  /**
   * 点了「新建文档」并已确定空间。
   *
   * 空串表示目录树里一个空间都没有 —— 由父级先建默认空间再落文档。
   */
  'create-document': [spaceId: string]
  /** 点了「导入 Markdown」并已确定空间，空串语义同上 */
  'import-document': [spaceId: string]
}>()

const { t } = useI18n({ useScope: 'global' })
const { formatDateTime } = useLocale()

/** 可选空间（首页只关心「叫什么、id 是什么」）。 */
const spaces = computed(() => props.tree.map((node) => node.space))

/**
 * 两个按钮在目录树首次加载期间禁用。
 *
 * 那段时间还不知道有几个空间，允许点会让「要不要先选空间」这个判断建立在空数据上。
 */
const buttonsDisabled = computed(() => Boolean(props.loading) && !spaces.value.length)

/**
 * 正在为哪个动作选空间：null 表示浮层关闭。
 *
 * 新建和导入共用一个浮层，但要记住「点了哪个按钮」—— 用户选完空间后
 * 该做的事不一样（一个 create、一个弹文件选择框）。
 */
const pickerFor = ref<'create' | 'import' | null>(null)

function openPicker(kind: 'create' | 'import') {
  /*
   * 目录树还在首次加载：此刻 `spaces` 为空，若照「0 个空间」处理会直接让父级
   * 新建一个默认办公空间 —— 而树一到可能本来就有空间，平白多出一个空空间。
   * 这段时间按钮本身是禁用的（见模板），这里再挡一层，防键盘/程序触发。
   */
  if (props.loading && !spaces.value.length) return
  // 只有 0 / 1 个空间时不必问：0 个交给父级建默认空间，1 个没有歧义。
  if (spaces.value.length <= 1) {
    emitPick(kind, spaces.value[0]?.id ?? '')
    return
  }
  pickerFor.value = pickerFor.value === kind ? null : kind
}

/**
 * 转发「在哪个空间新建 / 导入」。
 *
 * 分成两支而不是 `emit(kind === 'create' ? ... : ..., id)`：后者拼出来的
 * 事件名是个联合类型，`defineEmits` 的重载签名认不出它，类型检查会报错。
 */
function emitPick(kind: 'create' | 'import', spaceId: string) {
  if (kind === 'create') emit('create-document', spaceId)
  else emit('import-document', spaceId)
}

function closePicker() {
  pickerFor.value = null
}

/** 选定空间：先关浮层再转发，避免父级刷新目录树时浮层还挂在旧坐标上。 */
function pickSpace(spaceId: string) {
  const kind = pickerFor.value
  closePicker()
  if (!kind) return
  emitPick(kind, spaceId)
}

/*
 * 点空白处关浮层。用「文档级监听 + 浮层内部 stopPropagation」这套老办法，
 * 与左侧目录树的「移动到」菜单同款（见 DocumentTreePane 的 openMoveMenu）。
 * 监听只在浮层打开期间挂上，关掉即摘除，不留常驻的全局句柄。
 */
watch(pickerFor, (open) => {
  if (open) document.addEventListener('click', closePicker)
  else document.removeEventListener('click', closePicker)
})

onBeforeUnmount(() => document.removeEventListener('click', closePicker))

/*
 * 浮层开着时目录树变了（例如另一个窗口删掉了某个空间）：
 * 只要可选空间不再多于一个，浮层就没有继续存在的理由，直接收起。
 */
watch(
  () => spaces.value.length,
  (count) => {
    if (count <= 1) pickerFor.value = null
  },
)

/** 首页的「新建 / 导入」在浮层里补一句说明，告诉用户为什么要先选空间。 */
const pickerHint = computed(() =>
  pickerFor.value === 'import' ? t('document.homePickSpaceImport') : t('document.homePickSpaceCreate'),
)

/**
 * 最近编辑的文档：跨空间平铺后按 `updatedAt` 倒序取前几条。
 *
 * 时间是主进程写入的 ISO 字符串，字典序与时间序一致，直接比较字符串即可，
 * 不必再 `new Date()`（既省一次解析，也避免时区参与排序）。
 */
const recent = computed(() => {
  const limit = props.recentLimit ?? 6
  const spaceNames = new Map(props.tree.map((node) => [node.space.id, node.space.name]))
  return props.tree
    .flatMap((node) => node.documents)
    .slice()
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, limit)
    .map((doc) => ({ doc, spaceName: spaceNames.get(doc.spaceId) ?? '' }))
})
</script>

<template>
  <section class="doc-home">
    <div class="doc-home-inner">
      <header class="doc-home-head">
        <h1 class="doc-home-title">{{ t('document.homeTitle') }}</h1>
        <p class="doc-home-sub">{{ t('document.homeSubtitle') }}</p>
      </header>

      <div class="doc-home-actions">
        <!--
          `@click.stop`：浮层打开期间 document 上有「点空白关闭」的监听，
          按钮自身的点击若冒泡上去会把刚打开的浮层顺手关掉。
        -->
        <button
          type="button"
          class="doc-home-primary"
          :class="{ 'is-open': pickerFor === 'create' }"
          :disabled="buttonsDisabled"
          @click.stop="openPicker('create')"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M8 3.2v9.6M3.2 8h9.6" />
          </svg>
          {{ t('document.homeNewDocument') }}
        </button>
        <button
          type="button"
          class="doc-home-secondary"
          :class="{ 'is-open': pickerFor === 'import' }"
          :disabled="buttonsDisabled"
          @click.stop="openPicker('import')"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M8 13.4V6.2M5.2 9 8 6.2 10.8 9" />
            <path d="M3.2 3.6h9.6" />
          </svg>
          {{ t('document.homeImport') }}
        </button>

        <!--
          空间选择浮层：只在空间多于一个时出现（见 openPicker）。
          挂在 .doc-home-actions 内部并用绝对定位 → **脱离文档流**：展开时不推挤
          下方的「最近编辑」，浮层只是盖在它上面。因为 .doc-home-actions 是
          position: relative，浮层以按钮行的左下角为锚点，横向铺开时也不会跑偏。
        -->
        <div v-if="pickerFor" class="doc-home-picker" @click.stop>
          <p class="doc-home-picker-hint">{{ pickerHint }}</p>
          <ul class="doc-home-picker-list">
            <li v-for="space in spaces" :key="space.id">
              <button type="button" class="doc-home-picker-item" @click="pickSpace(space.id)">
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <path
                    d="M2.2 5.4A1.6 1.6 0 0 1 3.8 3.8h2.3l1.3 1.5h4.8a1.6 1.6 0 0 1 1.6 1.6v3.9a1.6 1.6 0 0 1-1.6 1.6H3.8a1.6 1.6 0 0 1-1.6-1.6Z"
                  />
                </svg>
                <span class="doc-home-picker-name">{{ space.name }}</span>
              </button>
            </li>
          </ul>
        </div>
      </div>

      <section v-if="recent.length" class="doc-home-recent">
        <h2 class="doc-home-section">{{ t('document.homeRecent') }}</h2>
        <ul class="doc-home-list">
          <li v-for="{ doc, spaceName } in recent" :key="doc.id">
            <button
              type="button"
              class="doc-home-doc"
              :title="doc.title.trim() || t('document.untitled')"
              @click="emit('select-document', doc.id)"
            >
              <svg class="doc-home-doc-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <path d="M4 2.4h5l3 3v8.2H4Z" />
                <path d="M9 2.6v3h2.9" />
              </svg>
              <span class="doc-home-doc-main">
                <span
                  class="doc-home-doc-title"
                  :class="{ 'is-untitled': !doc.title.trim() }"
                >{{ doc.title.trim() || t('document.untitled') }}</span>
                <span class="doc-home-doc-meta">
                  <span v-if="spaceName" class="doc-home-doc-space">{{ spaceName }}</span>
                  <span>{{ t('document.chars', { count: doc.charCount }) }}</span>
                  <span>{{ formatDateTime(doc.updatedAt) }}</span>
                </span>
              </span>
            </button>
          </li>
        </ul>
      </section>

      <p v-else-if="!loading" class="doc-home-empty">{{ t('document.homeEmpty') }}</p>
    </div>
  </section>
</template>

<style scoped>
.doc-home {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow-y: auto;
  background: var(--surface);
}

.doc-home-inner {
  max-width: 42rem;
  margin: 0 auto;
  padding: clamp(2.4rem, 10vh, 5.5rem) clamp(1.5rem, 6vw, 4.5rem) 3rem;
}

.doc-home-head {
  margin-bottom: 1.6rem;
}

/*
 * 标题用显示字族（衬线），与正文的无衬线形成对照 —— 与模块里其余「大标题」同款，
 * 让首页一眼看上去是页面标题，而不是一段正文。
 */
.doc-home-title {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-display);
  font-size: clamp(1.6rem, 2.6vw, 2.05rem);
  font-weight: 600;
  line-height: 1.25;
}

.doc-home-sub {
  margin: 0.55rem 0 0;
  max-width: 30rem;
  color: var(--text-muted);
  font-size: var(--text-base);
  line-height: 1.7;
}

/*
 * `position: relative` 是给空间选择浮层做锚点用的（浮层绝对定位在本行的左下角）。
 * 它自身不脱离文档流，按钮行仍按正常排版占位。
 */
.doc-home-actions {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6rem;
  margin-bottom: 2.4rem;
}

.doc-home-primary,
.doc-home-secondary {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  min-height: 2.3rem;
  padding: 0 1.05rem;
  border-radius: 999px;
  font-size: var(--text-base);
  font-weight: 750;
  white-space: nowrap;
}

.doc-home-primary {
  border: 1px solid rgba(154, 101, 48, 0.34);
  background: linear-gradient(135deg, #d9a65b, #b98545);
  color: #fffaf5;
  box-shadow: 0 0.55rem 1.2rem rgba(184, 124, 62, 0.2);
}

.doc-home-primary:hover:not(:disabled) {
  background: linear-gradient(135deg, #e0af69, #aa793c);
}

.doc-home-secondary {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  box-shadow: none;
}

.doc-home-secondary:hover:not(:disabled) {
  border-color: var(--primary-ring);
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover);
}

.doc-home-primary svg,
.doc-home-secondary svg {
  width: 0.85rem;
  height: 0.85rem;
  flex: 0 0 auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}

/* 浮层打开时给触发按钮一圈环，指明「这个选择器是从这儿开的」。 */
.doc-home-primary.is-open,
.doc-home-secondary.is-open {
  border-color: var(--primary-ring);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.16);
}

/*
 * 空间选择浮层。
 *
 * **脱离文档流**：绝对定位在按钮行的左下角（`top: 100%` + 一点间距），
 * 展开 / 收起都不会推挤下方的「最近编辑」—— 它是从按钮「垂下来」的一层，
 * 不是插进正文里的一段。
 *
 * `width` 用固定值而不是 `max-width`：绝对定位元素的收缩宽度由内容决定，
 * 短空间名会让浮层忽宽忽窄，这里统一成 22rem，「最近编辑」那一列也正好等宽。
 *
 * z-index 只要压住同级的「最近编辑」区块即可，不需要和左侧「移动到」菜单
 * （z-index: 400）比高低 —— 两者不会同时出现。
 */
.doc-home-picker {
  position: absolute;
  z-index: 30;
  top: calc(100% + 0.45rem);
  left: 0;
  width: 22rem;
  max-width: 100%;
  padding: 0.6rem;
  border: 1px solid var(--border-strong, var(--border));
  border-radius: var(--radius-md, 0.75rem);
  background: var(--surface-raised, var(--surface));
  box-shadow: var(--shadow-float, 0 0.7rem 1.6rem rgba(60, 45, 30, 0.1));
}

.doc-home-picker-hint {
  margin: 0 0 0.4rem;
  padding: 0 0.35rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 650;
  line-height: 1.6;
}

.doc-home-picker-list {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  max-height: 15rem;
  overflow-y: auto;
  margin: 0;
  padding: 0;
  list-style: none;
}

.doc-home-picker-item {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  padding: 0.45rem 0.55rem;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-size: var(--text-base);
  font-weight: 650;
  text-align: left;
  box-shadow: none;
}

.doc-home-picker-item:hover:not(:disabled) {
  border-color: var(--border);
  background: rgba(184, 149, 106, 0.12);
  color: var(--primary-hover);
  box-shadow: none;
  transform: none;
}

.doc-home-picker-item svg {
  width: 0.95rem;
  height: 0.95rem;
  flex: 0 0 auto;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.3;
  stroke-linejoin: round;
  opacity: 0.75;
}

.doc-home-picker-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-home-section {
  margin: 0 0 0.55rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
  letter-spacing: 0.08em;
}

.doc-home-list {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

/*
 * 列表项是一整行可点的按钮：左侧文档图标 + 标题 / 元信息两行。
 * 去掉全局按钮的阴影与位移（`button` 在 style.css 里有 neu 阴影和 -1px hover），
 * 否则一排条目看起来像一堆凸起的方块。
 */
.doc-home-doc {
  display: flex;
  align-items: flex-start;
  gap: 0.6rem;
  width: 100%;
  padding: 0.6rem 0.7rem;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: inherit;
  text-align: left;
  box-shadow: none;
}

.doc-home-doc:hover:not(:disabled) {
  border-color: var(--border);
  background: rgba(184, 149, 106, 0.08);
  box-shadow: none;
  transform: none;
}

.doc-home-doc-icon {
  width: 1rem;
  height: 1rem;
  flex: 0 0 auto;
  margin-top: 0.15rem;
  fill: none;
  stroke: var(--text-faint);
  stroke-width: 1.3;
  stroke-linejoin: round;
}

.doc-home-doc-main {
  display: flex;
  flex-direction: column;
  gap: 0.16rem;
  min-width: 0;
}

.doc-home-doc-title {
  overflow: hidden;
  color: var(--text);
  font-size: var(--text-base);
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 空标题的占位：一档淡灰，只是「这里还没写标题」的提示，不是文档真叫这个名字。 */
.doc-home-doc-title.is-untitled {
  color: var(--text-faint);
  font-weight: 500;
}

.doc-home-doc-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 600;
}

.doc-home-doc-space {
  color: var(--text-muted);
}

.doc-home-empty {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-sm);
}
</style>
