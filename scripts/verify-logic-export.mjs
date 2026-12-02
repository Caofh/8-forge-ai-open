/**
 * 验证「组件导出不再遗漏 JS 逻辑」这条链路的四个关键点。
 *
 * 为什么要有这个脚本，而不是只靠人工点一次导出：
 *  这次的 bug 不是崩溃，而是**静默丢内容** —— 导出成功、文件也写进去了，
 *  只是 JS 逻辑没了。这种问题没有报错可看，只能靠断言把「提示词里到底有没有
 *  逻辑」「校验能不能挡住遗漏」固定下来，否则以后任何一次提示词微调都可能在
 *  没有人察觉的情况下退回原样。
 *
 * 运行：node scripts/verify-logic-export.mjs
 */

import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function load() {
  // 用 tsx 编译后的模块：脚本本身是 .mjs，shared 里是 .ts，
  // 所以通过 tsx 的 loader 执行（见 package.json 里的调用方式）。
  const { buildLogicInventory, verifyLogicCoverage } = await import(
    path.join(root, 'shared/lowcode/logic-inventory.ts')
  )
  const { stripInlineRuntime } = await import(path.join(root, 'shared/lowcode/runtime-strip.ts'))
  const { buildComponentExportPrompt } = await import(
    path.join(root, 'shared/lowcode/component-prompt.ts')
  )
  return { buildLogicInventory, verifyLogicCoverage, stripInlineRuntime, buildComponentExportPrompt }
}

const page = {
  id: 'p1',
  name: '开发demo',
  description: '',
  version: 1,
  baseData: { currentId: 3 },
  initActions: [{ id: 'a1', key: 'articles', sourceId: 's1', path: 'data.list' }],
  initCode: "ctx.log('页面启动');\nconst cached = ctx.storage.get('filters', null);\nif (cached) ctx.set('currentId', cached.id);",
  dataSources: [
    {
      id: 's1',
      name: '文章列表',
      kind: 'http',
      method: 'GET',
      url: 'https://api.demo.com/articles',
      headers: { Authorization: 'Bearer demo-token' },
      query: [{ key: 'type', value: '1' }],
      path: 'data.list',
      refreshInterval: 30000,
    },
  ],
  externalScripts: [
    { id: 'e1', src: 'https://cdn.jsdelivr.net/npm/echarts/5.5.0/dist/echarts.min.js', name: 'echarts', enabled: true },
  ],
  blocks: [
    {
      id: 'b1',
      protocolId: 'list',
      title: '文章列表',
      props: { items: { kind: 'binding', sourceId: 's1', path: 'data.list', global: 'articles' } },
      style: {},
      visible: true,
      dataMode: 'dynamic',
      fieldMap: { title: 'article_name' },
      initCode: 'ctx.set("total", articles.length)',
      events: [
        {
          id: 'ev1',
          target: 'list.row',
          trigger: 'click',
          code: "ctx.fetch('s1', { query: [{ key: 'id', value: ctx.row.id }] }).then(function () { ctx.toast('已加载详情') })",
        },
      ],
    },
  ],
}

const runtime = '(function(){var payload=window.__LC_PAGE__;window.__LC_MODULES__={};/*engine*/})();'
const payload = JSON.stringify({ dataSources: [{ id: 's1' }], blocks: [{ id: 'b1' }] })
const previewHtml = `<!doctype html><html><head><meta charset="utf-8">
<script>window.__LC_PAGE__ = ${payload.replace(/</g, '\\u003c')};</script>
<script>${runtime}</script>
</head><body><main class="lc-page"><h1>页面标题</h1><div class="lc-row">行</div></main></body></html>`

let failures = 0
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  ✓ ${name}`)
    return
  }
  failures += 1
  console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`)
}

const { buildLogicInventory, verifyLogicCoverage, stripInlineRuntime, buildComponentExportPrompt } = await load()

console.log('\n1. 逻辑清单：页面上每一处会执行的逻辑都要被点名')
const inventory = buildLogicInventory(page, [
  { id: 'list', elements: [{ key: 'list.row', title: '每一行', perRow: true }] },
])
const kinds = inventory.units.map((unit) => unit.kind)
check('识别出页面初始化代码', kinds.includes('page-init'))
check('识别出外链脚本', kinds.includes('external-script'))
check('识别出接口', kinds.includes('data-source'))
check('识别出初始化注入', kinds.includes('init-action'))
check('识别出模块初始化代码', kinds.includes('block-init'))
check('识别出事件', kinds.includes('event'))
check('识别出模块变量', kinds.includes('binding-var'))
check('识别出字段映射', kinds.includes('field-map'))
check(
  '清单文本里带着原样 JS 代码',
  inventory.text.includes("ctx.toast('已加载详情')") && inventory.text.includes("ctx.storage.get('filters', null)"),
)
check('每项都有稳定 id（重试时可精确点名）', inventory.units.every((unit, index) => unit.id === `L${index + 1}`))

console.log('\n2. 结构快照：剥掉运行时引擎，但保留结构与用户脚本')
const stripped = stripInlineRuntime(previewHtml)
check('运行时引擎被剥掉', !stripped.html.includes('__LC_PAGE__') && !stripped.html.includes('__LC_MODULES__'))
check('DOM 结构仍在', stripped.html.includes('页面标题') && stripped.html.includes('lc-row'))
check('确实剥掉了内容（不是空操作）', stripped.strippedBytes > 0 && stripped.strippedScripts === 2)
const userScriptHtml = '<html><body><script>console.log("用户自己的脚本")</script></body></html>'
check('用户自己的内联脚本不会被误删', stripInlineRuntime(userScriptHtml).strippedBytes === 0)

console.log('\n3. 提示词：清单必须真的进到模型上下文里（这是本次修复的核心）')
const prompt = buildComponentExportPrompt({
  framework: 'vue',
  page,
  prompt: '沿用现有布局',
  inventory,
  packageJson: '{"dependencies":{"vue":"^3.4.0"}}',
  projectFiles: ['src/router/index.ts', 'src/views/Home.vue'],
  routerSources: ['文件：src/router/index.ts\nconst routes = [{ path: "/", component: Home }]'],
  structureHtml: stripped.html,
  referencePaths: { htmlPath: '/tmp/demo.export.html', logicPath: '/tmp/demo.export.logic.md' },
})
check('system 里明确要求不遗漏 JS 逻辑', prompt.system.includes('不要遗漏任何 JS 逻辑'))
check('system 里给了逐类转换规则（初始化 / 事件 / 接口）',
  prompt.system.includes('组件挂载阶段按原顺序执行')
  && prompt.system.includes('绑定到对应元素上')
  && prompt.system.includes('真的发请求'))
check('system 里给了 ctx.* 到目标框架的映射', prompt.system.includes('ctx.set / ctx.page → 组件状态'))
check('user 里带上了完整逻辑清单', prompt.user.includes('完整 JS 逻辑清单') && prompt.user.includes(inventory.text))
check('清单里的事件代码出现在提示词中', prompt.user.includes("ctx.toast('已加载详情')"))
check('要求模型逐项回传 coverage', prompt.system.includes('coverage') && prompt.user.length > 0)
check('提示词里不再夹带运行时引擎', !prompt.user.includes('__LC_MODULES__'))
check('自定义提示词也被带上', prompt.user.includes('沿用现有布局'))
check('路由增量规则仍在（没有为了修逻辑而丢旧约束）',
  prompt.system.includes('绝对不能重写、删除、合并或格式化已有路由'))

console.log('\n4. 校验：漏逻辑 / 假声明都要被挡住')
const fullFile = {
  path: 'src/views/Articles.vue',
  content: [
    "import { onMounted, ref } from 'vue'",
    'const articles = ref([])',
    'const total = ref(0)',
    'onMounted(() => {',
    "  console.log('页面启动')",
    '  const cached = localStorage.getItem("filters")',
    "  fetch('https://api.demo.com/articles?type=1', { headers: { Authorization: 'Bearer demo-token' } })",
    "    .then(r => r.json()).then(d => { articles.value = d.data.list; total.value = articles.value.length })",
    '})',
    'function openRow(row) {',
    "  fetch('https://api.demo.com/articles?id=' + row.id).then(() => { alert('已加载详情') })",
    '}',
    'const echartsSrc = "https://cdn.jsdelivr.net/npm/echarts/5.5.0/dist/echarts.min.js"',
    'const render = (a) => a.article_name',
  ].join('\n'),
}
const honestCoverage = inventory.units.map((unit) => ({
  id: unit.id,
  file: 'src/views/Articles.vue',
  evidence: unit.markers[0] ?? '',
}))
const okResult = verifyLogicCoverage(inventory, { files: [fullFile], coverage: honestCoverage })
check('真正实现 + 逐项声明 → 通过', okResult.missing.length === 0 && okResult.unsupported.length === 0,
  JSON.stringify(okResult.missing.map((u) => u.id)) + JSON.stringify(okResult.unsupported.map((u) => u.id)))

const skeleton = { path: 'src/views/Articles.vue', content: '<template><div><h1>文章列表</h1></div></template>' }
const emptyCoverage = verifyLogicCoverage(inventory, { files: [skeleton], coverage: [] })
check('只有结构、没有逻辑 → 判定缺失', emptyCoverage.missing.length > 0)

const lying = verifyLogicCoverage(inventory, {
  files: [skeleton],
  coverage: inventory.units.map((unit) => ({ id: unit.id, file: 'src/views/Articles.vue', evidence: '已实现' })),
})
check('嘴上说实现了、代码里没有 → 判定 unsupported', lying.unsupported.length > 0)

const noCoverageButReal = verifyLogicCoverage(inventory, { files: [fullFile], coverage: [] })
check('模型没写 coverage 但逻辑确实写了 → 通过（不误杀）',
  noCoverageButReal.missing.length === 0 && noCoverageButReal.unsupported.length === 0)

console.log('\n5. 边界：不能被校验机制本身卡死')
/**
 * 真实会「校验不了」的是**代码里没有任何字符串字面量**的条目。
 * 例如事件里只写了 `ctx.refresh()`：没有提示文案、没有接口地址，
 * 只有符号和数字，任何痕迹比对都无从下手。
 */
const bareCodePage = {
  id: 'p3', name: '裸代码', description: '', version: 1, baseData: {}, initActions: [], initCode: '',
  dataSources: [], externalScripts: [],
  blocks: [{ id: 'b1', protocolId: 'list', title: '列表', style: {}, visible: true,
    props: {}, events: [{ id: 'e1', target: 'list.row', trigger: 'click', code: 'ctx.refresh()' }] }],
}
const bareInv = buildLogicInventory(bareCodePage, [])
const bareCheck = verifyLogicCoverage(bareInv, {
  files: [{ path: 'src/List.vue', content: '<template><div>列表</div></template>' }],
  coverage: [],
})
check('代码里没有可识别痕迹的条目 → 归入 unverifiable，而不是 missing',
  bareCheck.unverifiable.length > 0 && bareCheck.missing.length === 0,
  `unverifiable=${bareCheck.unverifiable.map((u) => u.id)} missing=${bareCheck.missing.map((u) => u.id)}`)

const varOnlyPage = {
  id: 'p4', name: '变量', description: '', version: 1, baseData: {}, initActions: [], initCode: '',
  dataSources: [{ id: 's1', name: '接口', kind: 'http', method: 'GET', url: 'https://api.demo.com/x', headers: {}, path: 'data' }],
  externalScripts: [],
  blocks: [{ id: 'b1', protocolId: 'list', title: '列表', style: {}, visible: true,
    props: { items: { kind: 'binding', sourceId: 's1', path: 'data.list', global: 'articles' } }, events: [] }],
}
const varInv = buildLogicInventory(varOnlyPage, [])
const varUnit = varInv.units.find((unit) => unit.kind === 'binding-var')
check('变量条不再拿变量名当证据（避免「只是同名」就放行）',
  Boolean(varUnit) && !varUnit.markers.includes('articles'),
  JSON.stringify(varUnit?.markers))
/**
 * 变量条不参与「必须落地的逻辑」判定：它是数据的另一种说法，
 * 真正的执行逻辑都在事件 / 初始化里，那些条目已经各自校验过了。
 * 若把变量条也算进去，页面里每个带变量的模块都会多一条永远无法自证的条目。
 */
const varCheck = verifyLogicCoverage(varInv, {
  files: [{ path: 'src/List.vue', content: 'const articles = ref([])' }],
  coverage: [],
})
check('变量条不会因为无法自证而把导出拖进重试',
  !varCheck.missing.some((unit) => unit.kind === 'binding-var')
  && !varCheck.unverifiable.some((unit) => unit.kind === 'binding-var'),
  JSON.stringify({ missing: varCheck.missing.map((u) => u.kind), unverifiable: varCheck.unverifiable.map((u) => u.kind) }))

console.log('\n6. 模板绑定：编译能过但页面空白的缺陷要能抓到')
const brokenBindingFiles = [{
  path: 'src/views/X.vue',
  content: `<template>
  <div v-for="row in items" :key="row.id">{{ row.article_name }}</div>
</template>
<script setup lang="ts">
import { ref } from 'vue'
const articles = ref([])
</script>`,
}]
const brokenCheck = verifyLogicCoverage(inventory, { files: brokenBindingFiles, coverage: [] })
check('模板用 items、脚本只有 articles → 抓到绑定错位',
  brokenCheck.brokenBindings.length > 0 && brokenCheck.brokenBindings[0].includes('items'),
  JSON.stringify(brokenCheck.brokenBindings))
const healthyFiles = [{
  path: 'src/views/Y.vue',
  content: `<template>
  <div>
    <span v-if="loading">加载中</span>
    <div v-for="(row, i) in articles" :key="row.id" @click="open(row, i)">{{ row.article_name }}</div>
  </div>
</template>
<script setup lang="ts">
import { ref, computed } from 'vue'
const articles = ref([])
const loading = ref(false)
const total = computed(() => articles.value.length)
function open(row, i) { console.log(row, i) }
</script>`,
}]
const healthyCheck = verifyLogicCoverage(inventory, { files: healthyFiles, coverage: [] })
check('正常的模板绑定不会误报', healthyCheck.brokenBindings.length === 0,
  JSON.stringify(healthyCheck.brokenBindings))

console.log('\n7. 纯静态页面：不该被这套约束卡住')
const staticPage = {
  id: 'p2', name: '静态页', description: '', version: 1, baseData: {}, initActions: [], initCode: '',
  dataSources: [], externalScripts: [], blocks: [],
}
const staticInventory = buildLogicInventory(staticPage, [])
check('静态页面清单为空', staticInventory.hasLogic === false && staticInventory.units.length === 0)
const staticPrompt = buildComponentExportPrompt({
  framework: 'react', page: staticPage, inventory: staticInventory,
  packageJson: '{}', projectFiles: [], routerSources: [], structureHtml: '<div>hi</div>',
})
check('静态页面不要求 coverage', !staticPrompt.system.includes('必须额外返回一个 coverage 数组'))
check('静态页面校验直接通过', verifyLogicCoverage(staticInventory, { files: [skeleton], coverage: [] }).missing.length === 0)

console.log('\n8. 「其他技术栈」：先分析参考项目再生成，不能被 Vue / React 的规则绑死')
const autoPrompt = buildComponentExportPrompt({
  framework: 'auto', page, prompt: '按参考项目来', inventory,
  packageJson: '{"dependencies":{"@angular/core":"^17.0.0"}}',
  projectFiles: ['src/app/app.routes.ts'],
  routerSources: ['文件：src/app/app.routes.ts\nexport const routes = []'],
  structureHtml: stripped.html,
})
check('auto 模式要求先分析参考项目技术栈',
  autoPrompt.system.includes('第一步必须先分析参考项目的技术栈'))
check('auto 模式的返回结构里带 stack 字段', autoPrompt.system.includes('"stack"'))
check('auto 模式不再把目标技术栈写死成 Vue / React',
  !autoPrompt.system.includes('目标技术栈是 Vue 3 SFC') && autoPrompt.system.includes('由参考项目决定'))
check('auto 模式的逻辑清单与 coverage 约束不受影响',
  autoPrompt.user.includes(inventory.text) && autoPrompt.system.includes('coverage 必须覆盖清单里的每一项'))
check('vue / react 模式不带 stack 字段（行为保持不变）',
  !prompt.system.includes('"stack"') && !staticPrompt.system.includes('"stack"'))

console.log(failures === 0 ? '\n全部通过 ✓\n' : `\n有 ${failures} 项未通过 ✗\n`)
process.exit(failures === 0 ? 0 : 1)
