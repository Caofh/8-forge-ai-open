import { computed, ref, watch, type Ref } from 'vue'

/**
 * 列表页的「前端搜索 + 前端分页」小工具。
 *
 * 之所以全放在前端：服务端的插件市场 `get` 接口只支持 id / key / status
 * 这几个精确匹配条件（多传字段直接整体拒绝），没有关键词、没有模糊匹配，
 * 也没有排序字段。而这两张表的量级是「运营手工维护」——十几个到几十个，
 * 一次拉全再本地过滤，比为一个搜索词加接口参数要稳得多。
 */
export function useClientTable<T>(options: {
  rows: Ref<T[]>
  keyword: Ref<string>
  /** 参与关键词匹配的字段提取器 */
  searchFields: (row: T) => Array<string | number | null | undefined>
  pageSize?: number
}) {
  const page = ref(1)
  const pageSize = ref(options.pageSize ?? 20)

  const filtered = computed(() => {
    const words = options.keyword.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) return options.rows.value

    return options.rows.value.filter((row) => {
      const haystack = options.searchFields(row)
        .map((value) => (value === null || value === undefined ? '' : String(value)))
        .join(' ')
        .toLowerCase()
      return words.every((word) => haystack.includes(word))
    })
  })

  const total = computed(() => filtered.value.length)

  const paged = computed(() => {
    const start = (page.value - 1) * pageSize.value
    return filtered.value.slice(start, start + pageSize.value)
  })

  // 关键词变化后回到第一页，否则会停在一个空白的第 3 页上
  watch(options.keyword, () => {
    page.value = 1
  })

  // 数据变少（删掉最后一条）时把页码拉回到有效范围
  watch(total, (value) => {
    const maxPage = Math.max(1, Math.ceil(value / pageSize.value))
    if (page.value > maxPage) page.value = maxPage
  })

  return { page, pageSize, filtered, paged, total }
}
