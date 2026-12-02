<script setup lang="ts">
/**
 * 「新模块源码教程」弹窗。
 *
 * 从「AI 生成新模块 → 手动增加」那一页点进来的说明书：把模块协议 JSON 的
 * **每一个字段**摊开讲一遍，并给一份可以直接粘贴进编辑器的最小完整示例。
 *
 * 为什么单独做一个弹窗（而不是在编辑器旁边堆一列说明）：
 *  - 协议有 7 个顶层字段、每个字段下还有 1~4 个子字段，平铺在编辑器旁边会把
 *    编辑区挤成一条缝，而新用户第一次进来最需要的就是「先看一遍全貌」；
 *  - 看完就关掉，不需要它长期占位置 —— 之后的查漏有编辑器下方的字段速查表。
 *
 * 内容顺序刻意与「写一个模块」的思考顺序一致：
 * 我是谁（name / icon / category / description）→ 我能改什么（propsSchema）
 * → 我怎么画（render）→ 我怎么吃数据（data）→ 我哪里能点（elements）。
 */
import { computed, onBeforeUnmount, onMounted } from 'vue'

const props = defineProps<{
  /** 教程里那份示例源码（与「手动增加」页签里的模板同源，避免两处内容漂移） */
  sample?: string
}>()

const emit = defineEmits<{
  close: []
  /** 把示例源码填进「手动增加」页签的编辑器 */
  useSample: [source: string]
}>()

interface FieldDoc {
  /** 字段名（代码，照抄即用，故不进 i18n） */
  key: string
  /** 中文名 */
  title: string
  /** 是否必填 */
  required?: boolean
  /** 说明 */
  desc: string
  /** 示例值（代码字面量） */
  example?: string
}

interface SectionDoc {
  id: string
  title: string
  intro: string
  fields: FieldDoc[]
}

const SECTIONS: SectionDoc[] = [
  {
    id: 'meta',
    title: '① 模块身份',
    intro: '决定这个模块叫什么、在左侧模块库的哪一组里、图标与一句话简介。',
    fields: [
      {
        key: 'name',
        title: '模块名',
        required: true,
        desc: '显示在模块库卡片和画布角标上。建议 8 个字以内，超长会被截断。',
        example: '"团队卡片"',
      },
      {
        key: 'icon',
        title: '图标',
        desc: '一个 emoji 或 1~2 个字符，模块库卡片左侧那一小块。不填默认 ✦。',
        example: '"◆"',
      },
      {
        key: 'category',
        title: '分类',
        desc: '决定它出现在模块库的哪一组：layout 布局 / text 文本 / data 数据 / chart 图表 / media 媒体 / action 交互 / custom 自定义。填错会落到「自定义」。',
        example: '"data"',
      },
      {
        key: 'description',
        title: '简介',
        desc: '一句话说明这个模块展示什么，显示在名称下方（超出会省略）。它同时也是你自己以后认模块的唯一线索。',
        example: '"横排展示头像与姓名的卡片组"',
      },
    ],
  },
  {
    id: 'props',
    title: '② 可配置属性（propsSchema）',
    intro:
      '决定右侧「模块属性」面板出现哪些字段、用什么控件。这里写几个字段，用户就能改几个值。',
    fields: [
      {
        key: 'groups',
        title: '属性分组',
        required: true,
        desc: '数组。每一项是 { key, title, fields } 一组，面板上按组显示成一个小标题。字段多了就分组（如「内容」「样式」），别把所有字段堆在一组里。',
        example: '[{ "key": "content", "title": "内容", "fields": { … } }]',
      },
      {
        key: 'fields',
        title: '字段表',
        required: true,
        desc: '对象：属性名 → 字段定义。属性名就是模板里 {{props.属性名}} 用的那个名字，一旦定下别再改（改了页面里已拖入的模块会取不到值）。',
        example: '{ "title": { "type": "string", "title": "标题", "default": "核心团队" } }',
      },
      {
        key: 'type',
        title: '控件类型',
        desc: 'string 单行文本 / textarea 多行文本 / number 数字 / boolean 开关 / color 颜色 / select 下拉 / list 数组（可逐行编辑、可绑定数据）/ table 表格 / json 任意 JSON。',
        example: '"string"',
      },
      {
        key: 'default',
        title: '默认值',
        desc: '强烈建议每个字段都给。缺了它，新拖入的模块那块内容就是空白，看起来像「模块坏了」。数组类型给 []，数字给 0。',
        example: '"核心团队"',
      },
      {
        key: 'bindable',
        title: '可绑定数据源',
        desc: '设为 true 时，这个字段右侧会出现「⛓ 绑定数据源」按钮，可以让接口数据灌进来。想让模块能接真数据，必须在这个字段上打开它，并让 data.binding 指向同一个名字。',
        example: 'true',
      },
      {
        key: 'options',
        title: '下拉选项',
        desc: '仅 type = select 使用，字符串数组。',
        example: '["left", "center", "right"]',
      },
      {
        key: 'itemFields',
        title: '数组每一项的字段',
        desc: '仅 type = list 使用。声明数组元素长什么样，属性面板据此生成逐行编辑的表单。',
        example: '{ "name": { "type": "string", "title": "姓名" } }',
      },
      {
        key: 'columns',
        title: '表格列',
        desc: '仅 type = table 使用。每项 { key, label }，key 是行数据里的字段名。',
        example: '[{ "key": "name", "label": "姓名" }]',
      },
    ],
  },
  {
    id: 'render',
    title: '③ 怎么画（render）',
    intro:
      '模块的本体：一段纯 HTML 模板。渲染前会经 DOMPurify 净化，<script>、<style>、on* 事件、javascript: 协议一律丢弃，因此写进去也不会被执行。',
    fields: [
      {
        key: 'engine',
        title: '渲染引擎',
        required: true,
        desc: '自定义模块固定写 "html"。另一个取值 builtin 是内置模块专用（交给代码里写死的模板），手写模块填了它不会生效。',
        example: '"html"',
      },
      {
        key: 'template',
        title: 'HTML 模板',
        required: true,
        desc: '一段 HTML 片段（不要 <html>/<body>）。样式请用行内 style 属性 —— <style> 标签会被净化掉。',
        example: '"<div style=\\"padding:8px\\">{{props.title}}</div>"',
      },
      {
        key: '{{props.x}}',
        title: '插值',
        desc: '取一个属性值并转义输出。可以取嵌套路径，如 {{props.user.name}}。',
        example: '"<h3>{{props.title}}</h3>"',
      },
      {
        key: '{{#each}}',
        title: '循环',
        desc: '遍历数组属性，循环体内用 {{this.字段名}} 取当前行的字段、{{this}} 取当前行本身。这是列表型模块的写法。',
        example: '"{{#each props.members}}<li>{{this.name}}</li>{{/each}}"',
      },
      {
        key: '{{#if}}',
        title: '条件',
        desc: '条件为真才输出这一段。空字符串、0、false、空数组、空对象都算假。',
        example: '"{{#if props.sub}}<p>{{props.sub}}</p>{{/if}}"',
      },
      {
        key: '{{raw}}',
        title: '不转义输出',
        desc: '{{raw props.xxx}} 不转义（仍然会被净化）。只有当你确实需要输出一段 HTML 时才用，普通文案一律用 {{props.x}}，否则内容里的 < > 会破坏结构。',
        example: '"{{raw props.html}}"',
      },
    ],
  },
  {
    id: 'data',
    title: '④ 怎么吃数据（data）',
    intro:
      '模块自己不请求接口。数据由页面数据源提供，通过属性绑定灌进 props。这一段是可选的，纯静态模块整段删掉即可。',
    fields: [
      {
        key: 'accepts',
        title: '接受的数据源类型',
        desc: '数组：http 外部接口 / base 页面基座变量。不写默认两类都接受。',
        example: '["http", "base"]',
      },
      {
        key: 'binding',
        title: '默认绑定属性',
        desc: '用户选了数据源但没指定灌到哪个属性时，就落到这个属性名上。它必须与某个字段名一致，且该字段的 bindable 为 true —— 否则面板里连绑定按钮都不会出现。',
        example: '"members"',
      },
      {
        key: 'shape',
        title: '数据形状说明',
        desc: '一句话写清期望接口返回什么，显示在右侧「数据」区，用户照着对接口。',
        example: '"数组，每项含 name / title / avatar"',
      },
      {
        key: 'mapFields',
        title: '行内字段映射角色',
        desc: '数组模块逐行取值时用的「角色名」。宿主会用它在属性面板生成一组下拉，让用户把接口里的真实字段（可能是 type_name）对到你的角色名上；模板里仍写 {{this.name}}。',
        example: '[{ "key": "name", "title": "姓名" }]',
      },
    ],
  },
  {
    id: 'elements',
    title: '⑤ 哪里能点（elements）',
    intro:
      '可选。列出模块里「有内容的元素」，用户配事件时就能在下拉里直接选中，不用手写 CSS 选择器。',
    fields: [
      {
        key: 'key',
        title: '元素标识',
        desc: '建议写成「模板名.元素名」保证全局唯一。模板里给对应元素加 data-lc-el="同一个 key"，宿主就能精确命中。',
        example: '"card.title"',
      },
      {
        key: 'title',
        title: '元素说明',
        desc: '事件面板下拉里显示的名字。',
        example: '"卡片标题"',
      },
      {
        key: 'perRow',
        title: '按行重复',
        desc: '列表行 / 表格行这类「一行一个」的元素设为 true，事件回调里就能拿到那一行的数据（ctx.row）。',
        example: 'true',
      },
    ],
  },
]

/** 「写完之后会怎样」—— 给新用户一条能验证的下一步，而不是看完就断了 */
const NEXT_STEPS = [
  '点下面的「填入示例源码」，编辑器里会出现一份能直接用的完整模块。',
  '点「创建模块」落库，它会立刻出现在左侧模块库的「自定义」组里。',
  '把它拖到画布上，右侧「模块属性」就能改模板里声明的每一个字段。',
  '想改结构（不只是改值）时，回到右侧「编辑模块源代码」直接改 JSON。',
]

const sampleSource = computed(() => props.sample?.trim() ?? '')

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') emit('close')
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div class="lc-modal-mask" @click.self="emit('close')">
    <div class="lc-modal lc-guide" role="dialog" aria-modal="true">
      <header class="lc-modal-head">
        <div>
          <h3>新模块源码教程</h3>
          <p>
            一个模块就是一份 JSON：前半段描述「能改什么」，后半段描述「怎么画」。
            看完这一页，你就能手写第一个模块。
          </p>
        </div>
        <button type="button" class="lc-modal-close" @click="emit('close')">×</button>
      </header>

      <div class="lc-modal-body">
        <section v-for="section in SECTIONS" :key="section.id" class="lc-guide-section">
          <div class="lc-guide-section-head">
            <strong>{{ section.title }}</strong>
            <p>{{ section.intro }}</p>
          </div>
          <ul class="lc-guide-fields">
            <li v-for="field in section.fields" :key="field.key" class="lc-guide-field">
              <div class="lc-guide-field-head">
                <code>{{ field.key }}</code>
                <span class="lc-guide-field-title">{{ field.title }}</span>
                <em v-if="field.required" class="lc-guide-required">必填</em>
              </div>
              <p class="lc-guide-field-desc">{{ field.desc }}</p>
              <code v-if="field.example" class="lc-guide-field-example">{{ field.example }}</code>
            </li>
          </ul>
        </section>

        <section class="lc-guide-section">
          <div class="lc-guide-section-head">
            <strong>⑥ 写完怎么验证</strong>
          </div>
          <ol class="lc-guide-steps">
            <li v-for="step in NEXT_STEPS" :key="step">{{ step }}</li>
          </ol>
        </section>

        <section v-if="sampleSource" class="lc-guide-section">
          <div class="lc-guide-section-head">
            <strong>完整示例（可直接用）</strong>
            <p>下面这份就是编辑器里的初始模板，改几个字段就能变成你自己的模块。</p>
          </div>
          <pre class="lc-guide-sample">{{ sampleSource }}</pre>
        </section>
      </div>

      <footer class="lc-modal-foot">
        <button type="button" class="lc-modal-btn" @click="emit('close')">关闭</button>
        <button
          v-if="sampleSource"
          type="button"
          class="lc-modal-btn is-primary"
          @click="emit('useSample', sampleSource)"
        >
          填入示例源码
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.lc-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 3100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  background: rgba(30, 26, 22, 0.4);
  backdrop-filter: blur(2px);
}

.lc-modal {
  display: flex;
  flex-direction: column;
  width: min(48rem, 100%);
  max-height: 84vh;
  border-radius: 16px;
  background: var(--surface-raised);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.24);
  overflow: hidden;
}

.lc-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.1rem 0.7rem;
  border-bottom: 1px solid var(--border);
}

.lc-modal-head h3 {
  margin: 0 0 0.2rem;
  font-size: var(--text-xl);
  font-weight: 700;
  color: var(--text-heading);
}

.lc-modal-head p {
  margin: 0;
  font-size: var(--text-sm);
  line-height: 1.55;
  color: var(--text-muted);
}

.lc-modal-close {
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

.lc-modal-close:hover {
  background: var(--danger-light);
  color: var(--danger);
}

.lc-modal-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0.85rem 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
}

.lc-guide-section {
  padding: 0.6rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
}

.lc-guide-section-head strong {
  display: block;
  font-size: var(--text-sm);
  font-weight: 700;
  color: var(--text-heading);
}

.lc-guide-section-head p {
  margin: 0.2rem 0 0;
  font-size: var(--text-xs);
  line-height: 1.6;
  color: var(--text-muted);
}

.lc-guide-fields {
  margin: 0.5rem 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.lc-guide-field {
  padding: 0.4rem 0.5rem;
  border-radius: 8px;
  background: var(--bg-base);
}

.lc-guide-field-head {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  flex-wrap: wrap;
}

.lc-guide-field-head code {
  padding: 0.02rem 0.3rem;
  border-radius: 4px;
  background: rgba(184, 149, 106, 0.14);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--primary-hover);
}

.lc-guide-field-title {
  font-size: var(--text-xs);
  font-weight: 650;
  color: var(--text);
}

.lc-guide-required {
  font-style: normal;
  padding: 0 0.25rem;
  border-radius: 4px;
  background: var(--danger-light);
  color: var(--danger);
  font-size: 9px;
  line-height: 1.5;
}

.lc-guide-field-desc {
  margin: 0.22rem 0 0;
  font-size: var(--text-xs);
  line-height: 1.6;
  color: var(--text-muted);
}

.lc-guide-field-example {
  display: block;
  margin-top: 0.25rem;
  padding: 0.28rem 0.4rem;
  border-radius: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-family: var(--font-mono, monospace);
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-all;
}

.lc-guide-steps {
  margin: 0.4rem 0 0;
  padding-left: 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 0.22rem;
  font-size: var(--text-xs);
  line-height: 1.6;
  color: var(--text-muted);
}

.lc-guide-sample {
  margin: 0.45rem 0 0;
  max-height: 16rem;
  padding: 0.5rem 0.6rem;
  border-radius: 8px;
  background: var(--bg-base);
  border: 1px solid var(--border);
  font-family: var(--font-mono, monospace);
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--text-secondary);
  overflow: auto;
  white-space: pre;
}

.lc-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 0.45rem;
  padding: 0.7rem 1.1rem 0.9rem;
  border-top: 1px solid var(--border);
}

.lc-modal-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.4rem 0.9rem;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--surface);
  box-shadow: none;
  font-size: var(--text-sm);
  font-weight: 650;
  color: var(--text-secondary);
}

.lc-modal-btn.is-primary {
  border-color: transparent;
  background: var(--primary);
  color: #fff;
}

.lc-modal-btn.is-primary:hover {
  background: var(--primary-hover);
}
</style>
