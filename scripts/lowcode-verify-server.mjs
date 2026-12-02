/**
 * 低代码「数据模式 + 事件」端到端验证服务。
 *
 * 用 jiti 直接加载 TS 源码（不打包、不构建），这样跑的就是仓库里真实的
 * `buildPreviewHtml`，而不是另写一份等价实现 —— 否则验证的是验证脚本自己。
 *
 * 起一个进程同时提供两件事：
 *   GET /page.html   → 现造的页面产物（静态 + 动态 + 事件混合）
 *   GET /apps        → 假的业务接口（带 CORS 头，供动态模块在浏览器里请求）
 *
 * 用法：node scripts/lowcode-verify-server.mjs [端口]
 */
import { createServer } from 'node:http'
import path from 'node:path'
import { createJiti } from 'jiti'

const PORT = Number(process.argv[2] || 8787)

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: {
    '@shared': path.resolve('shared'),
    '@': path.resolve('src'),
  },
})

// jiti 的相对路径以本文件为基准，而脚本在 scripts/ 下，所以要显式带 ../ 
const { buildPreviewHtml } = await jiti.import('../src/components/lowcode/preview-renderer.ts')
const { BUILTIN_PROTOCOLS } = await jiti.import('../shared/lowcode/builtin-protocols.ts')

const API_PATH = '/apps'
let requestCount = 0

/** 假接口：字段名刻意用 type_name（不是 title），验证字段映射 */
const apiPayload = {
  code: 200,
  data: [
    { type_name: '接口返回的第一条', status: 'A', sort: 3 },
    { type_name: '接口返回的第二条', status: 'B', sort: 1 },
  ],
}

const style = {
  width: 'full',
  align: 'left',
  marginTop: 0,
  padding: 0,
  background: 'transparent',
  radius: 12,
  border: false,
}

const page = {
  id: 'verify-page',
  name: '验证页',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  style: { background: '#faf9f6', padding: 24, gap: 16, maxWidth: 0 },
  baseData: {},
  initActions: [],
  dataSources: [
    {
      id: 'src-api',
      name: '接口1',
      kind: 'http',
      method: 'GET',
      url: `http://127.0.0.1:${PORT}${API_PATH}`,
      headers: {},
      path: 'data',
      refreshInterval: 0,
    },
  ],
  blocks: [
    {
      id: 'blk-heading',
      protocolId: 'builtin.heading',
      title: '标题',
      dataMode: 'static',
      props: {
        text: { kind: 'literal', value: '静态标题' },
        level: { kind: 'literal', value: '1' },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-static',
          target: 'heading.main',
          trigger: 'click',
          code: 'ctx.toast("静态click:" + ctx.el.textContent)',
          enabled: true,
        },
      ],
    },
    {
      id: 'blk-static-list',
      protocolId: 'builtin.list',
      title: '静态列表',
      dataMode: 'static',
      props: {
        title: { kind: 'literal', value: '静态列表' },
        items: { kind: 'literal', value: [{ title: '写死的 A' }, { title: '写死的 B' }] },
      },
      style,
      visible: true,
    },
    {
      id: 'blk-dynamic-list',
      protocolId: 'builtin.list',
      title: '动态列表',
      dataMode: 'dynamic',
      fieldMap: { title: 'type_name', tag: 'status' },
      props: {
        title: { kind: 'literal', value: '动态列表' },
        items: { kind: 'binding', sourceId: 'src-api', path: '' },
        showIndex: { kind: 'literal', value: true },
      },
      style,
      visible: true,
      events: [
        {
          id: 'evt-row',
          target: 'list.row',
          trigger: 'click',
          code: 'ctx.toast("行:" + (ctx.row && ctx.row.title))',
          enabled: true,
        },
        {
          id: 'evt-hover',
          target: 'list.row',
          trigger: 'hover',
          code: 'ctx.el.style.background = "rgb(240, 230, 215)"',
          enabled: true,
        },
      ],
    },
  ],
}

/** 配置阶段算好的属性值（动态模块这里只给「首屏快照」） */
const values = {
  'blk-heading': { text: '静态标题', level: '1' },
  'blk-static-list': {
    title: '静态列表',
    items: [{ title: '写死的 A' }, { title: '写死的 B' }],
  },
  'blk-dynamic-list': {
    title: '动态列表',
    items: [{ title: '快照 C', tag: '0' }],
    showIndex: true,
  },
}

const html = buildPreviewHtml({ page, protocols: BUILTIN_PROTOCOLS, values })

const server = createServer((req, res) => {
  const url = req.url || '/'

  if (url.startsWith(API_PATH)) {
    requestCount += 1
    res.setHeader('content-type', 'application/json')
    // 产物可能是 file:// 打开的（origin: null），所以这里放开 CORS
    res.setHeader('access-control-allow-origin', '*')
    res.end(JSON.stringify(apiPayload))
    return
  }

  if (url.startsWith('/stats')) {
    res.setHeader('content-type', 'application/json')
    res.setHeader('access-control-allow-origin', '*')
    res.end(JSON.stringify({ requestCount }))
    return
  }

  if (url.startsWith('/page.html') || url === '/') {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(html)
    return
  }

  res.statusCode = 404
  res.end('not found')
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`verify server on http://127.0.0.1:${PORT}/page.html`)
  console.log(`staticOnlyNoScript=${!html.includes('<script')}`)
  console.log(`hasRuntime=${html.includes('window.__LC_PAGE__')}`)
  console.log(`hasElementMark=${html.includes('data-lc-el="list.row"')}`)
  console.log(`hasSnapshot=${html.includes('快照 C')}`)
})
