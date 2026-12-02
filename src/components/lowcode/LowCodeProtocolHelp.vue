<script setup lang="ts">
/**
 * 「模块协议是什么」说明弹窗 —— 由「AI 生成新模块」里那句
 * 「生成的模块会遵守模块协议」点开。
 *
 * 为什么要单独做这个弹窗：
 *  原文是一句只读灰字，用户看不到「协议」约束了什么，于是生成结果里
 *  「为什么只有这几个属性」「为什么模板里的样式不生效」「为什么事件要另外挂」
 *  全都无从判断。这里是给用户的**说明**，不是给模型看的提示词，
 *  所以刻意用可扫读的分节，而不是贴一遍 electron/lowcode/ai.ts 里的 system prompt。
 *
 * 内容必须与代码同源，改约束时这里要跟着改，否则说明会变成谎言：
 *  - 协议字段 / 字段约束 → `shared/lowcode/types.ts`（LowCodeProtocol / LowCodeFieldSchema）
 *  - 模板四种写法与净化白名单 → `src/utils/lowcode-template.ts`
 *  - 规范化兜底（缺项自动补默认值）→ `shared/lowcode/protocol.ts`
 *  - 模型输出解析失败的处理 → `electron/lowcode/ai.ts`
 *
 * Esc 由调用方（LowCodeGenerateModal）统一处理：它要区分「关说明」和「关生成弹窗」，
 * 这里再监听一次会双触发。
 */
const emit = defineEmits<{ close: [] }>()

/** 协议字段表：左边是 JSON 里的键，右边是它管什么 */
const PROTOCOL_FIELDS: Array<{ key: string; desc: string }> = [
  { key: 'name / icon / category', desc: '模块名（≤16 字）、左栏列表里的图标、分类（自定义之外还有布局 / 文本 / 数据 / 媒体 / 交互 / 图表）' },
  { key: 'propsSchema', desc: '属性清单：决定右侧属性面板出现哪些字段、怎么分组、每组怎么折叠' },
  { key: 'render', desc: '渲染方式：engine 固定为 html，template 是一段纯 HTML 模板' },
  { key: 'data', desc: '数据接入声明：哪个属性可绑数据、期望的数据形状（shape）、每行取哪几样字段（mapFields）' },
  { key: 'elements', desc: '可挂事件的元素清单：事件面板据此列出可点击 / hover 的目标，按行重复的标 perRow' },
  { key: 'docs', desc: '给用户看的使用说明' },
]

/** 属性字段可选的约束键：与 LowCodeFieldSchema 一一对应，多出来的一律被丢弃 */
const FIELD_KEYS: Array<{ key: string; desc: string }> = [
  { key: 'type', desc: 'string / textarea / number / boolean / color / select / list / table / json，只认这九种' },
  { key: 'default', desc: '默认值。每个字段都该给，否则新拖到画布上的实例是空白的' },
  { key: 'bindable', desc: '能否绑定页面数据源；列表、表格这类整块数据必须为 true' },
  { key: 'options', desc: 'type = select 时的候选值' },
  { key: 'min / max / step', desc: 'type = number 时的取值范围与步长' },
  { key: 'itemFields', desc: 'type = list 时每一行的字段形状' },
  { key: 'columns', desc: 'type = table 时的列定义（key + 列名）' },
]

/** 模板里允许的写法，与渲染器实现完全一致 —— 多一种都不支持 */
const TEMPLATE_SYNTAX: Array<{ code: string; desc: string }> = [
  { code: '{{props.title}}', desc: '取属性，转义输出（内容里的尖括号不会变成标签）' },
  { code: '{{raw props.html}}', desc: '不转义输出，仍然会被净化一遍' },
  { code: '{{#each props.items}}…{{/each}}', desc: '循环数组，循环体内用 {{this.字段名}} 取当前行' },
  { code: '{{#if props.show}}…{{/if}}', desc: '真假判断，只在有值时渲染这一段' },
]

/** 一份最小可用协议：字段都是真实存在的，可直接照着改 */
const PROTOCOL_SKELETON = `{
  "name": "预算进度",
  "icon": "◐",
  "category": "data",
  "propsSchema": {
    "groups": [
      {
        "key": "content",
        "title": "内容",
        "fields": {
          "title": { "type": "string", "title": "标题", "default": "本月预算" },
          "used":  { "type": "number", "title": "已用", "default": 32 },
          "items": {
            "type": "list", "title": "明细", "bindable": true,
            "itemFields": { "title": { "type": "string" } }
          }
        }
      }
    ]
  },
  "render": {
    "engine": "html",
    "template": "<div style=\\"padding:8px\\">{{props.title}}：{{props.used}}</div>"
  },
  "data": { "accepts": ["http", "base"], "binding": "items", "shape": "数组，每项含 title" },
  "elements": [{ "key": "progress.row", "title": "每一行", "perRow": true }],
  "docs": "显示已用金额与预算进度"
}`
</script>

<template>
  <div class="lc-proto-mask" @click.self="emit('close')">
    <div class="lc-proto" role="dialog" aria-modal="true">
      <header class="lc-proto-head">
        <div>
          <h3>模块协议是什么</h3>
          <p>
            每个模块 —— 内置的和 AI 生成的 —— 都是一份协议 JSON，它约束三件事：
            这个模块能填哪些属性、这段模板怎么画、数据从哪里来。AI 生成的结果会逐字段规范化，
            缺项自动补默认值，所以生成出来的模块与内置模块在画布上完全等价，可拖、可改、可删。
          </p>
        </div>
        <button type="button" class="lc-proto-close" @click="emit('close')">×</button>
      </header>

      <div class="lc-proto-body">
        <section class="lc-proto-section">
          <h4>一、协议由哪些部分组成</h4>
          <dl class="lc-proto-list">
            <template v-for="item in PROTOCOL_FIELDS" :key="item.key">
              <dt><code>{{ item.key }}</code></dt>
              <dd>{{ item.desc }}</dd>
            </template>
          </dl>
        </section>

        <section class="lc-proto-section">
          <h4>二、属性字段可用的约束</h4>
          <dl class="lc-proto-list">
            <template v-for="item in FIELD_KEYS" :key="item.key">
              <dt><code>{{ item.key }}</code></dt>
              <dd>{{ item.desc }}</dd>
            </template>
          </dl>
        </section>

        <section class="lc-proto-section">
          <h4>三、模板只支持这四种写法</h4>
          <ul class="lc-proto-syntax">
            <li v-for="item in TEMPLATE_SYNTAX" :key="item.code">
              <code>{{ item.code }}</code>
              <span>{{ item.desc }}</span>
            </li>
          </ul>
        </section>

        <section class="lc-proto-section">
          <h4>四、安全边界</h4>
          <ul class="lc-proto-rules">
            <li>
              模板只能是 HTML 片段，不能带 <code>&lt;script&gt;</code>、<code>&lt;style&gt;</code>、
              <code>&lt;iframe&gt;</code>、<code>&lt;form&gt;</code>；样式写在内联 <code>style</code> 属性里。
            </li>
            <li><code>on*</code> 事件属性、<code>javascript:</code> 协议的链接一律丢弃，渲染前还要过一遍 DOMPurify。</li>
            <li>交互不写在模板里：由 <code>elements</code> 声明可命中的元素，用户在右侧「事件」面板挂 JS，脚本单独存放、不在模板中执行。</li>
            <li>模型输出若不是合法 JSON，生成弹窗会保留原始输出并给出失败原因，改一句描述重试即可。</li>
          </ul>
        </section>

        <section class="lc-proto-section">
          <h4>五、一份最小可用的协议长这样</h4>
          <pre class="lc-proto-code">{{ PROTOCOL_SKELETON }}</pre>
        </section>
      </div>

      <footer class="lc-proto-foot">
        <button type="button" class="lc-proto-btn" @click="emit('close')">知道了</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
/**
 * z-index 比「AI 生成新模块」弹窗（3000）高一级：
 * 它是从那一层里点开的，遮罩必须盖住下面的弹窗，否则看起来像并排两个窗口。
 */
.lc-proto-mask {
  position: fixed;
  inset: 0;
  z-index: 3100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  background: rgba(30, 26, 22, 0.46);
  backdrop-filter: blur(2px);
}

.lc-proto {
  display: flex;
  flex-direction: column;
  width: min(42rem, 100%);
  max-height: 84vh;
  border-radius: 16px;
  background: var(--surface-raised);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.24);
  overflow: hidden;
}

.lc-proto-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.1rem 0.7rem;
  border-bottom: 1px solid var(--border);
}

.lc-proto-head h3 {
  margin: 0 0 0.25rem;
  font-size: var(--text-xl);
  font-weight: 700;
  color: var(--text-heading);
}

.lc-proto-head p {
  margin: 0;
  font-size: var(--text-sm);
  line-height: 1.6;
  color: var(--text-muted);
}

.lc-proto-close {
  flex: 0 0 auto;
  width: 1.6rem;
  height: 1.6rem;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  box-shadow: none;
  color: var(--text-faint);
  font-size: 1.1rem;
  line-height: 1;
}

.lc-proto-close:hover {
  background: var(--danger-light);
  color: var(--danger);
}

.lc-proto-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0.85rem 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
}

.lc-proto-section h4 {
  margin: 0 0 0.35rem;
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text);
}

/** 键值两列：键名取内容宽度、说明吃掉剩余宽度，长句换行不会挤压键名 */
.lc-proto-list {
  display: grid;
  grid-template-columns: minmax(6rem, max-content) 1fr;
  gap: 0.28rem 0.6rem;
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.6;
}

.lc-proto-list dt,
.lc-proto-list dd {
  margin: 0;
}

.lc-proto-list dd {
  color: var(--text-muted);
}

.lc-proto-section code {
  padding: 0.05rem 0.28rem;
  border-radius: 5px;
  background: var(--bg-base);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.94em;
  color: var(--text-secondary);
  word-break: break-all;
}

.lc-proto-syntax,
.lc-proto-rules {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  font-size: var(--text-xs);
  line-height: 1.6;
  color: var(--text-muted);
}

.lc-proto-syntax li {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 0.15rem 0.4rem;
}

.lc-proto-syntax li code {
  flex: 0 0 auto;
  color: var(--text-secondary);
}

.lc-proto-rules li {
  position: relative;
  padding-left: 0.7rem;
}

.lc-proto-rules li::before {
  content: '·';
  position: absolute;
  left: 0.2rem;
  color: var(--text-faint);
}

/** 代码块横向不折行：JSON 折行后括号层级会看不出层次 */
.lc-proto-code {
  max-height: 16rem;
  margin: 0;
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-base);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10px;
  line-height: 1.55;
  color: var(--text-secondary);
  overflow: auto;
  white-space: pre;
}

.lc-proto-foot {
  display: flex;
  justify-content: flex-end;
  padding: 0.7rem 1.1rem 0.9rem;
  border-top: 1px solid var(--border);
}

.lc-proto-btn {
  padding: 0.4rem 0.9rem;
  border: 1px solid transparent;
  border-radius: 9px;
  background: var(--primary);
  box-shadow: none;
  font-size: var(--text-sm);
  font-weight: 650;
  color: #fff;
}

.lc-proto-btn:hover {
  background: var(--primary-hover);
}
</style>
