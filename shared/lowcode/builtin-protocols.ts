import type { LowCodeProtocol } from './types'

/**
 * 内置原子模块协议。
 *
 * 这里就是「左侧模块库」的初始内容 —— 每个对象都是**纯数据**，
 * 渲染层按 `render.engine` + `render.template` 决定怎么画，
 * 属性面板按 `propsSchema.groups` 决定渲染哪些控件。
 *
 * 新增内置模块只需要往这个数组里加一项；AI 生成的模块结构与它们完全一致，
 * 因此用户看不出「内置」与「AI 生成」的区别（只有 `builtin` 标记用于禁止删除）。
 */
export const BUILTIN_PROTOCOLS: LowCodeProtocol[] = [
  {
    id: 'builtin.heading',
    name: '标题',
    category: 'text',
    icon: 'H',
    description: '一级/二级标题，支持副标题与对齐',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'heading' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            text: { type: 'string', title: '主标题', default: '页面标题', bindable: true },
            sub: { type: 'string', title: '副标题', default: '用一句话说明这个页面', bindable: true },
            level: { type: 'select', title: '层级', options: ['1', '2', '3'], default: '1' },
          },
        },
      ],
    },
    docs: '适合页面顶部的标题区。text 可绑定数据（如基座里的 title 变量）。',
  },
  {
    id: 'builtin.text',
    name: '文本段落',
    category: 'text',
    icon: 'T',
    description: '一段多行文本，支持字号与颜色',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'text' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            text: { type: 'textarea', title: '正文', default: '在这里输入正文内容。', bindable: true },
            size: { type: 'number', title: '字号', default: 14, min: 10, max: 32, step: 1 },
            color: { type: 'color', title: '文字颜色', default: '#2c2722' },
            lineHeight: { type: 'number', title: '行高', default: 1.7, min: 1, max: 3, step: 0.1 },
          },
        },
      ],
    },
  },
  {
    id: 'builtin.metric',
    name: '指标卡',
    category: 'data',
    icon: '∑',
    description: '一个大数字 + 名称 + 变化说明',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'metric' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            label: { type: 'string', title: '指标名称', default: '总销售额', bindable: true },
            value: { type: 'string', title: '数值', default: '128,900', bindable: true },
            unit: { type: 'string', title: '单位', default: '' },
            trend: { type: 'string', title: '变化说明', default: '+12.4% 环比', bindable: true },
            trendUp: { type: 'boolean', title: '变化为正（绿色）', default: true },
          },
        },
        {
          key: 'style',
          title: '样式',
          fields: {
            accent: { type: 'color', title: '强调色', default: '#b8956a' },
          },
        },
      ],
    },
    data: { accepts: ['http', 'base'], binding: 'value', shape: '单个对象或字符串，取数值展示' },
  },
  {
    id: 'builtin.list',
    name: '列表',
    category: 'data',
    icon: '≡',
    description: '按数组渲染多行，支持主副标题与徽标',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'list' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            title: { type: 'string', title: '列表标题', default: '数据列表' },
            items: {
              type: 'list',
              title: '列表项',
              bindable: true,
              default: [
                { title: '第一项', desc: '说明文字', tag: '标签' },
                { title: '第二项', desc: '说明文字', tag: '标签' },
              ],
              itemFields: {
                title: { type: 'string', title: '主标题' },
                desc: { type: 'string', title: '副标题' },
                tag: { type: 'string', title: '徽标' },
              },
            },
          },
        },
        {
          key: 'style',
          title: '样式',
          fields: {
            dense: { type: 'boolean', title: '紧凑模式', default: false },
            showIndex: { type: 'boolean', title: '显示序号', default: false },
          },
        },
      ],
    },
    data: {
      accepts: ['http', 'base'],
      binding: 'items',
      shape: '数组，元素为 { title, desc, tag }，多余字段会按 title 兜底展示',
      mapFields: [
        { key: 'title', title: '主标题' },
        { key: 'desc', title: '副标题' },
        { key: 'tag', title: '徽标' },
      ],
    },
  },
  {
    id: 'builtin.table',
    name: '表格',
    category: 'data',
    icon: '▦',
    description: '按数组渲染表格，列可自定义',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'table' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            caption: { type: 'string', title: '表格标题', default: '' },
            columns: {
              type: 'table',
              title: '列定义',
              default: [
                { key: 'name', label: '名称' },
                { key: 'value', label: '数值' },
              ],
            },
            rows: { type: 'list', title: '数据行', bindable: true, default: [] },
          },
        },
        {
          key: 'style',
          title: '样式',
          fields: {
            striped: { type: 'boolean', title: '斑马纹', default: true },
            compact: { type: 'boolean', title: '紧凑', default: false },
          },
        },
      ],
    },
    data: {
      accepts: ['http', 'base'],
      binding: 'rows',
      shape: '数组，元素为对象；列定义里的 key 对应对象字段名',
    },
  },
  {
    id: 'builtin.image',
    name: '图片',
    category: 'media',
    icon: '▣',
    description: '展示一张图片，支持圆角与说明文字',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'image' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            src: { type: 'string', title: '图片地址', default: '', placeholder: 'https://…', bindable: true },
            alt: { type: 'string', title: '替代文字', default: '' },
            caption: { type: 'string', title: '说明文字', default: '' },
          },
        },
        {
          key: 'style',
          title: '样式',
          fields: {
            radius: { type: 'number', title: '圆角', default: 12, min: 0, max: 48, step: 1 },
            fit: { type: 'select', title: '填充方式', options: ['cover', 'contain'], default: 'cover' },
            height: { type: 'number', title: '高度', default: 180, min: 60, max: 800, step: 10 },
          },
        },
      ],
    },
    data: { accepts: ['http', 'base'], binding: 'src', shape: '字符串 URL，或 { url } 对象' },
  },
  {
    id: 'builtin.button',
    name: '按钮',
    category: 'action',
    icon: '⏎',
    description: '展示一个动作按钮，可跳转链接',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'button' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            text: { type: 'string', title: '按钮文字', default: '查看详情' },
            href: { type: 'string', title: '跳转链接', default: '', placeholder: 'https://…' },
            variant: { type: 'select', title: '样式', options: ['primary', 'ghost'], default: 'primary' },
            fullWidth: { type: 'boolean', title: '占满整行', default: false },
          },
        },
      ],
    },
  },
  {
    id: 'builtin.card',
    name: '卡片容器',
    category: 'layout',
    icon: '▢',
    description: '带标题与描述的容器，用来分组内容',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'card' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            title: { type: 'string', title: '标题', default: '卡片标题' },
            desc: { type: 'textarea', title: '描述', default: '这里是卡片描述。' },
            footer: { type: 'string', title: '底部说明', default: '' },
          },
        },
        {
          key: 'style',
          title: '样式',
          fields: {
            tone: { type: 'select', title: '底色', options: ['plain', 'tinted'], default: 'plain' },
          },
        },
      ],
    },
  },
  {
    id: 'builtin.tag',
    name: '标签组',
    category: 'text',
    icon: '#',
    description: '一组小标签，适合分类 / 关键字',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'tag' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            tags: {
              type: 'list',
              title: '标签',
              bindable: true,
              default: [{ title: '标签一' }, { title: '标签二' }],
              itemFields: { title: { type: 'string', title: '文字' } },
            },
            color: { type: 'color', title: '颜色', default: '#b8956a' },
          },
        },
      ],
    },
    data: {
      accepts: ['http', 'base'],
      binding: 'tags',
      shape: '字符串数组，或 { title } 对象数组',
      mapFields: [{ key: 'title', title: '文字' }],
    },
  },
  {
    id: 'builtin.divider',
    name: '分割线',
    category: 'layout',
    icon: '—',
    description: '一条水平分割线',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'divider' },
    propsSchema: {
      groups: [
        {
          key: 'style',
          title: '样式',
          fields: {
            label: { type: 'string', title: '中间文字', default: '' },
            margin: { type: 'number', title: '上下间距', default: 16, min: 0, max: 80, step: 2 },
          },
        },
      ],
    },
  },
  {
    id: 'builtin.bar-chart',
    name: '条形图',
    category: 'chart',
    icon: '◫',
    description: '用纯 CSS 画一组横向条形，适合小数据量对比',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'bar-chart' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            title: { type: 'string', title: '图表标题', default: '数据对比' },
            items: {
              type: 'list',
              title: '数据',
              bindable: true,
              default: [
                { title: '项目 A', value: 72 },
                { title: '项目 B', value: 48 },
                { title: '项目 C', value: 30 },
              ],
              itemFields: {
                title: { type: 'string', title: '名称' },
                value: { type: 'number', title: '数值' },
              },
            },
            color: { type: 'color', title: '条形颜色', default: '#b8956a' },
          },
        },
      ],
    },
    data: {
      accepts: ['http', 'base'],
      binding: 'items',
      shape: '数组，元素为 { title, value }；也可给 { name, count } 之类，按 title/value 兜底',
      mapFields: [
        { key: 'label', title: '名称字段' },
        { key: 'value', title: '数值字段' },
      ],
    },
  },
  {
    id: 'builtin.progress',
    name: '进度条',
    category: 'data',
    icon: '◐',
    description: '展示一个进度百分比，可带阶段说明',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'progress' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            label: { type: 'string', title: '名称', default: '整体进度', bindable: true },
            percent: { type: 'number', title: '百分比', default: 62, min: 0, max: 100, step: 1, bindable: true },
            stage: { type: 'string', title: '阶段说明', default: '开发中', bindable: true },
          },
        },
        {
          key: 'style',
          title: '样式',
          fields: {
            color: { type: 'color', title: '进度颜色', default: '#b8956a' },
            showValue: { type: 'boolean', title: '显示百分比数字', default: true },
          },
        },
      ],
    },
    data: {
      accepts: ['http', 'base'],
      binding: 'percent',
      shape: '数字（0~100），或 { percent, stage } 对象',
    },
  },
  {
    id: 'builtin.timeline',
    name: '时间轴',
    category: 'data',
    icon: '⌇',
    description: '按数组渲染一条纵向时间轴，适合流程 / 日志',
    version: 1,
    builtin: true,
    render: { engine: 'builtin', template: 'timeline' },
    propsSchema: {
      groups: [
        {
          key: 'content',
          title: '内容',
          fields: {
            title: { type: 'string', title: '标题', default: '关键节点' },
            items: {
              type: 'list',
              title: '节点',
              bindable: true,
              default: [
                { time: '09:00', title: '启动', desc: '任务开始执行' },
                { time: '12:30', title: '中期检查', desc: '进度过半' },
                { time: '18:00', title: '交付', desc: '产出归档' },
              ],
              itemFields: {
                time: { type: 'string', title: '时间' },
                title: { type: 'string', title: '标题' },
                desc: { type: 'string', title: '说明' },
              },
            },
          },
        },
        {
          key: 'style',
          title: '样式',
          fields: {
            color: { type: 'color', title: '节点颜色', default: '#b8956a' },
          },
        },
      ],
    },
    data: {
      accepts: ['http', 'base'],
      binding: 'items',
      shape: '数组，元素为 { time, title, desc }',
      mapFields: [
        { key: 'time', title: '时间' },
        { key: 'title', title: '标题' },
        { key: 'desc', title: '说明' },
      ],
    },
  },
]

/** 按 id 找内置协议 */
export function findBuiltinProtocol(id: string): LowCodeProtocol | null {
  return BUILTIN_PROTOCOLS.find((item) => item.id === id) ?? null
}
