import type { LowCodeProtocol } from '@shared/lowcode/types'

/**
 * 「手动增加新模块」的初始源码 + 「新模块源码教程」里展示的完整示例。
 *
 * 为什么用对象 + `JSON.stringify` 而不是手写一段模板字符串：
 *  1. 手写字符串里的引号、反斜杠要转义两层（JSON 里再套 HTML 的 style 属性），
 *     一个 `\"` 数错，用户拿到的「示例」就是一段解析不了的 JSON —— 教程本身失效；
 *  2. 这份示例必须是**合法 JSON**（编辑器用带校验的 `json` 语言，写错当场红线），
 *     对象序列化出来天生合法；
 *  3. 教程弹窗与编辑器共用同一份，改一处两边同步，不会出现「教程说这样写、
 *     编辑器里给的却是另一个样子」。
 *
 * 示例刻意选一个**列表型模块**：它同时用到了 string / list / color 三种控件、
 * `{{#each}}` 循环、`{{props.x}}` 插值、`bindable` + `data.binding` 的接线，
 * 以及 `elements` 的按行元素 —— 一个模块把协议里最容易踩的几个点全占了，
 * 用户照着改就能变成自己的模块。
 */
const SAMPLE: Omit<LowCodeProtocol, 'id' | 'version' | 'builtin'> = {
  name: '公告栏',
  category: 'data',
  icon: '◆',
  description: '带标题的公告列表，每行显示标题与时间',
  propsSchema: {
    groups: [
      {
        key: 'content',
        title: '内容',
        fields: {
          title: { type: 'string', title: '区块标题', default: '最新公告' },
          items: {
            type: 'list',
            title: '公告列表',
            bindable: true,
            default: [
              { title: '系统升级通知', time: '09-12' },
              { title: '季度数据回顾', time: '09-08' },
            ],
            itemFields: {
              title: { type: 'string', title: '标题' },
              time: { type: 'string', title: '时间' },
            },
          },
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
  render: {
    engine: 'html',
    template:
      '<div style="padding:4px 0">'
      + '<h3 style="margin:0 0 8px;font-size:15px;color:{{props.accent}}">{{props.title}}</h3>'
      + '<ul style="margin:0;padding:0;list-style:none">'
      + '{{#each props.items}}'
      + '<li data-lc-el="notice.row" style="display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid #eee">'
      + '<span>{{this.title}}</span>'
      + '<span style="color:#999;font-size:12px">{{this.time}}</span>'
      + '</li>'
      + '{{/each}}'
      + '</ul>'
      + '</div>',
  },
  data: {
    accepts: ['http', 'base'],
    binding: 'items',
    shape: '数组，每项含 title / time',
    mapFields: [
      { key: 'title', title: '标题' },
      { key: 'time', title: '时间' },
    ],
  },
  elements: [
    { key: 'notice.title', title: '区块标题' },
    { key: 'notice.row', title: '每一条公告', perRow: true },
  ],
  docs: '适合展示公告、通知一类的短列表。标题与列表都能在右侧改，列表还能绑定数据源。',
}

/** 给人看 / 给人粘的源码文本（缩进 2 空格，与落盘格式一致） */
export const PROTOCOL_SAMPLE_SOURCE = JSON.stringify(SAMPLE, null, 2)
