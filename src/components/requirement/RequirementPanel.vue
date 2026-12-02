<script setup lang="ts">
/**
 * 「需求管理」模块：左侧需求列表 + 右侧需求详情。
 *
 * 数据层在主进程（electron/requirements/db.ts），这里只管交互：
 *  - 单个需求可以绑定**多个项目的多个 agent 会话**，详情里按项目分组展示；
 *  - 未归档的会话可直接点击，跳回 Ai-agent 对应会话（见 useAgentSessionNavigation）；
 *  - 已归档的会话只显示、不可点击 —— 归档等于用户主动把它移出了工作队列，
 *    从需求里点开会让用户落在一个侧边栏列表里看不到的页面上；
 *  - 已被删除的会话保留绑定记录并显示「会话已不存在」，用户可以自己解绑，
 *    而不是让这一行凭空消失。
 *
 * 保存策略与文档模块一致：标题 / 正文 / 状态 / 优先级各自防抖落库，
 * 不做「整表单提交」，避免光标停在正文里时另一个字段的改动被覆盖。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import { useToast } from '@/composables/useToast'
import { useImagePreview } from '@/composables/useImagePreview'
import { requestOpenAgentSession } from '@/composables/useAgentSessionNavigation'
import { requestOpenDocument } from '@/composables/useDocumentNavigation'
import { translateSessionTitle } from '@/i18n/utils/translate'
import { attachmentFileType, formatBytes } from '@shared/agents/attachments'
import ImagePreviewModal from '@/components/agent/ImagePreviewModal.vue'
import RequirementDocumentPicker from './RequirementDocumentPicker.vue'
import RequirementSessionPicker from './RequirementSessionPicker.vue'
import type {
  RequirementAttachment,
  RequirementDocumentLink,
  RequirementPriority,
  RequirementRecord,
  RequirementStatus,
} from '@shared/requirements/types'
import { requirementStatusMissingDate } from '@shared/requirements/types'

const i18n = useI18n({ useScope: 'global' })
const { t } = i18n
const { show: showToast } = useToast()

/**
 * 会话标题展示用的兜底。
 *
 * 会话默认标题存的是 i18n key（`agent.newChat`），直接渲染会看到裸 key；
 * 标题为空（例如会话被删、绑定行还在）时按缺失处理，交给调用方决定文案。
 */
function sessionTitleOf(title: string) {
  if (!title) return ''
  return translateSessionTitle(i18n, title)
}

/**
 * 详情 / 列表里给一条绑定会话用的显示标题。
 *
 * 三种情况必须分开：标题为空但会话仍在（不该说「已不存在」）、会话已被删除、
 * 正常会话。前一版把它们都退化成同一句「会话已不存在」，会把可点的会话写成失效。
 */
function sessionLabel(session: { title: string; exists: boolean }) {
  return (
    sessionTitleOf(session.title)
    || (session.exists ? t('requirement.untitledSession') : t('requirement.sessionMissing'))
  )
}

/** 正文防抖落库：与文档模块同样的 600ms，打字过程中不反复写库。 */
const DESCRIPTION_SAVE_DEBOUNCE_MS = 600
/** 标题防抖比正文更长一点：标题常在输入法里逐字变化，落库太勤会让列表不断重排。 */
const TITLE_SAVE_DEBOUNCE_MS = 800

type StatusFilter = 'all' | RequirementStatus

const requirements = ref<RequirementRecord[]>([])
const loading = ref(true)
const loadError = ref('')
const activeId = ref('')
const keyword = ref('')
const statusFilter = ref<StatusFilter>('all')

const active = computed(
  () => requirements.value.find((item) => item.id === activeId.value) ?? null,
)

/** 状态筛选 + 关键字（标题、正文、项目名、会话标题、关联文档标题都参与匹配）。 */
const filtered = computed(() => {
  const text = keyword.value.trim().toLowerCase()
  return requirements.value.filter((item) => {
    if (statusFilter.value !== 'all' && item.status !== statusFilter.value) return false
    if (!text) return true
    if (item.title.toLowerCase().includes(text)) return true
    if (item.description.toLowerCase().includes(text)) return true
    if (item.documents.some((document) => document.title.toLowerCase().includes(text))) return true
    return item.sessions.some(
      (session) =>
        sessionLabel(session).toLowerCase().includes(text)
        || session.projectName.toLowerCase().includes(text),
    )
  })
})

const statusCounts = computed(() => {
  const counts: Record<StatusFilter, number> = { all: requirements.value.length, todo: 0, doing: 0, done: 0 }
  for (const item of requirements.value) counts[item.status] += 1
  return counts
})

const STATUS_FILTERS = computed<Array<{ key: StatusFilter; label: string }>>(() => [
  { key: 'all', label: t('requirement.filterAll') },
  { key: 'todo', label: t('requirement.statusTodo') },
  { key: 'doing', label: t('requirement.statusDoing') },
  { key: 'done', label: t('requirement.statusDone') },
])

const STATUS_OPTIONS = computed<Array<{ value: RequirementStatus; label: string }>>(() => [
  { value: 'todo', label: t('requirement.statusTodo') },
  { value: 'doing', label: t('requirement.statusDoing') },
  { value: 'done', label: t('requirement.statusDone') },
])

const PRIORITY_OPTIONS = computed<Array<{ value: RequirementPriority; label: string }>>(() => [
  { value: 'low', label: t('requirement.priorityLow') },
  { value: 'normal', label: t('requirement.priorityNormal') },
  { value: 'high', label: t('requirement.priorityHigh') },
])

/* ------------------------------------------------------------ 详情编辑态 */

const draftTitle = ref('')
const draftDescription = ref('')
/**
 * 开始 / 结束时间的编辑态（`datetime-local` 的字符串形式，空串＝未填写）。
 *
 * 单独用一份 draft 而不是从 active 直接读：输入过程中每次按键都会产生中间态
 * （`2026-11-30T1`），直接双向绑定到记录上会让列表跟着抖。
 */
const draftStartedAt = ref('')
const draftEndedAt = ref('')
/**
 * 编辑态当前归属的需求 id。
 *
 * 不能直接拿 activeId 当「要保存到哪条」：切需求时 activeId 先变、防抖中的旧改动
 * 还没落库，若按新 activeId 写就会把 A 的正文写进 B。因此编辑态自己记一份归属，
 * 切需求时先用它把旧改动冲掉，再换成新需求。
 */
const editingId = ref('')
/** 正文与标题各自记录「最近一次已落库的值」，防抖回调里据此跳过无改动写入。 */
let savedTitle = ''
let savedDescription = ''
/** 时间字段同理，存的是 `datetime-local` 形式的字符串（便于直接与 draft 比较）。 */
let savedStartedAt = ''
let savedEndedAt = ''
let titleTimer: ReturnType<typeof setTimeout> | undefined
let descriptionTimer: ReturnType<typeof setTimeout> | undefined
const saving = ref(false)

const sessionPickerOpen = ref(false)
const documentPickerOpen = ref(false)

/* ------------------------------------------------------------ 时间字段 */

/**
 * ISO → `datetime-local` 的输入值（本地时区，`YYYY-MM-DDTHH:mm`）。
 *
 * 不能直接 `slice(0, 16)` ISO 串：ISO 是 UTC，界面上会整体差出一个时区，
 * 用户填「15:04」存回去却显示成「07:04」。这里按本地年月日时分拼。
 */
function isoToLocalInput(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 时间字段的展示文案。
 *
 * 与 `formatTime` 分开：`formatTime` 走「刚刚 / 3 天前」的相对口吻，适合「更新」，
 * 但一个需求的开始 / 结束时间是排期事实，相对时间会让人反复换算，必须给绝对时间。
 */
function formatDateTime(value: string) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 正在被「提醒去填」的时间字段，用来给输入框打高亮并聚焦。 */
const dateAttention = ref<'' | 'startedAt' | 'endedAt'>('')

/**
 * 当前需求的「状态已满足、但缺必需时间」情况（'' 表示没问题）。
 *
 * 光靠点击拦截不够：旧版本存下来的「进行中」需求可能没有开始时间、「已完成」需求
 * 可能没有结束时间（本功能上线前就已经是这个状态）。这些记录不会经过点击校验，
 * 所以在这里算出来，在状态旁边挂一个小提示，让不一致是「看得见的」，
 * 而不是等用户下次点状态时才突然冒出来。
 */
const statusDateGap = computed(() => {
  const item = active.value
  if (!item) return ''
  return requirementStatusMissingDate(item.status, {
    startedAt: draftStartedAt.value || item.startedAt,
    endedAt: draftEndedAt.value || item.endedAt,
  })
})

const startedAtInput = ref<HTMLInputElement | null>(null)
const endedAtInput = ref<HTMLInputElement | null>(null)

/** 点状态按钮时缺时间 → 高亮输入框、滚动到可见处并聚焦，让用户知道该填哪儿。 */
async function focusDateField(field: 'startedAt' | 'endedAt') {
  dateAttention.value = field
  await nextTick()
  const input = field === 'startedAt' ? startedAtInput.value : endedAtInput.value
  input?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  input?.focus()
  // 高亮保留一会儿但自动褪掉，避免用户补完时间后那一圈红边一直挂着。
  window.setTimeout(() => {
    if (dateAttention.value === field) dateAttention.value = ''
  }, 2600)
}

function clearDateAttention() {
  dateAttention.value = ''
}

/**
 * 切需求时把编辑态同步过来。
 *
 * 监听 activeId 而不是 active：active 会因为列表刷新（保存后重新拉取）多次变化，
 * 每次都覆盖编辑态会把用户正在输入的字擦掉。只有真正换了一条需求才重置。
 *
 * flush 顺序很关键：先按 editingId（仍是旧需求）把待写入的改动落库，
 * 再把编辑态指向新需求 —— 反过来会把旧正文写进新需求。
 */
watch(activeId, () => {
  flushPendingSaves()
  const item = active.value
  editingId.value = item?.id ?? ''
  draftTitle.value = item?.title ?? ''
  draftDescription.value = item?.description ?? ''
  draftStartedAt.value = isoToLocalInput(item?.startedAt ?? '')
  draftEndedAt.value = isoToLocalInput(item?.endedAt ?? '')
  savedTitle = item?.title ?? ''
  savedDescription = item?.description ?? ''
  savedStartedAt = draftStartedAt.value
  savedEndedAt = draftEndedAt.value
  clearDateAttention()
})

watch(draftTitle, (value) => {
  if (!editingId.value) return
  clearTimeout(titleTimer)
  titleTimer = setTimeout(() => {
    if (value === savedTitle) return
    void persist({ title: value })
  }, TITLE_SAVE_DEBOUNCE_MS)
})

watch(draftDescription, (value) => {
  if (!editingId.value) return
  clearTimeout(descriptionTimer)
  descriptionTimer = setTimeout(() => {
    if (value === savedDescription) return
    void persist({ description: value })
  }, DESCRIPTION_SAVE_DEBOUNCE_MS)
})

/**
 * 时间字段不做防抖、直接落库：`datetime-local` 只在「选完」时触发一次 change，
 * 中途不会像标题那样逐字变化，套一层防抖反而会延迟用户看到的结果。
 */
async function changeStartedAt(value: string) {
  if (!active.value) return
  draftStartedAt.value = value
  clearDateAttention()
  if (value === savedStartedAt) return
  const ok = await persist({ startedAt: value })
  if (ok) savedStartedAt = value
}

async function changeEndedAt(value: string) {
  if (!active.value) return
  draftEndedAt.value = value
  clearDateAttention()
  if (value === savedEndedAt) return
  const ok = await persist({ endedAt: value })
  if (ok) savedEndedAt = value
}

/**
 * 一键填「现在」/ 清空 —— 排期里最常见的两个动作。
 * 手输 `2026-11-30T15:04` 这种格式很不友好，给按钮比让人记住格式更实际。
 */
function stampStartedAtNow() {
  void changeStartedAt(isoToLocalInput(new Date().toISOString()))
}

function stampEndedAtNow() {
  void changeEndedAt(isoToLocalInput(new Date().toISOString()))
}

function clearStartedAt() {
  void changeStartedAt('')
}

function clearEndedAt() {
  void changeEndedAt('')
}

/** 立即把还在防抖中的改动写下去（切需求 / 卸载 / 关窗前的兜底）。 */
function flushPendingSaves() {
  clearTimeout(titleTimer)
  clearTimeout(descriptionTimer)
  if (!editingId.value) return
  const patch: { title?: string; description?: string } = {}
  if (draftTitle.value !== savedTitle) patch.title = draftTitle.value
  if (draftDescription.value !== savedDescription) patch.description = draftDescription.value
  if (Object.keys(patch).length) void persist(patch)
}

async function persist(patch: {
  title?: string
  description?: string
  status?: RequirementStatus
  priority?: RequirementPriority
  startedAt?: string
  endedAt?: string
}): Promise<boolean> {
  // 保存目标是与编辑态绑定的那条需求，而不是「此刻选中的那条」（见 editingId 注释）。
  const id = editingId.value || activeId.value
  if (!id) return false
  saving.value = true
  try {
    const updated = await bridge.requirement.update(id, patch)
    if (updated) {
      applyRecord(updated)
      if (patch.title !== undefined) savedTitle = updated.title
      if (patch.description !== undefined) savedDescription = updated.description
      if (patch.startedAt !== undefined) draftStartedAt.value = isoToLocalInput(updated.startedAt)
      if (patch.endedAt !== undefined) draftEndedAt.value = isoToLocalInput(updated.endedAt)
    }
    return true
  } catch (error) {
    const dateKey = statusDateErrorKey(error)
    if (dateKey) {
      // 主进程拦下的「状态缺时间」：换成本地化提示，并定位到对应输入框。
      showToast(t(dateKey), 'warning')
      void focusDateField(dateKey.includes('EndedAt') ? 'endedAt' : 'startedAt')
    } else {
      showToast(`${t('requirement.saveFailed')}：${messageFromError(error)}`, 'error')
    }
    return false
  } finally {
    saving.value = false
  }
}

/** 把主进程返回的记录合并回列表（同一个 id 就替换，没有就插入）。 */
function applyRecord(record: RequirementRecord) {
  const index = requirements.value.findIndex((item) => item.id === record.id)
  if (index >= 0) {
    requirements.value = requirements.value.map((item) => (item.id === record.id ? record : item))
  } else {
    requirements.value = [record, ...requirements.value]
  }
}

function messageFromError(error: unknown) {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

/**
 * 主进程的状态校验错误 → 本地化文案。
 *
 * 主进程抛的是固定前缀 `REQUIREMENT_STATUS_DATE_REQUIRED:startedAt`，
 * 直接把它显示给用户就是一段天书；这里认出来换成本地化提示，
 * 并且**不**显示「保存失败」前缀 —— 用户什么都没填错，只是还差一步。
 */
function statusDateErrorKey(error: unknown): string {
  const text = messageFromError(error)
  if (!text.includes('REQUIREMENT_STATUS_DATE_REQUIRED')) return ''
  return text.includes('endedAt') ? 'requirement.statusNeedsEndedAt' : 'requirement.statusNeedsStartedAt'
}

/* ------------------------------------------------------------ 列表与 CRUD */

async function load(selectId?: string) {
  if (!isIpcAvailable()) {
    loading.value = false
    loadError.value = t('requirement.desktopOnly')
    return
  }
  loading.value = true
  loadError.value = ''
  try {
    const list = await bridge.requirement.list()
    requirements.value = list
    const nextId = selectId ?? activeId.value
    if (nextId && list.some((item) => item.id === nextId)) {
      activeId.value = nextId
    } else {
      activeId.value = list[0]?.id ?? ''
    }
  } catch (error) {
    loadError.value = messageFromError(error)
  } finally {
    loading.value = false
  }
}

async function createRequirement() {
  try {
    const record = await bridge.requirement.create({ title: t('requirement.untitled') })
    requirements.value = [record, ...requirements.value]
    activeId.value = record.id
    statusFilter.value = 'all'
    keyword.value = ''
  } catch (error) {
    showToast(`${t('requirement.createFailed')}：${messageFromError(error)}`, 'error')
  }
}

/** 删除走两步：第一次点击把按钮切成「确认删除」，2.5 秒无操作自动还原。 */
const pendingDeleteId = ref('')
let deleteTimer: ReturnType<typeof setTimeout> | undefined

function requestDelete(id: string) {
  if (pendingDeleteId.value !== id) {
    pendingDeleteId.value = id
    clearTimeout(deleteTimer)
    deleteTimer = setTimeout(() => (pendingDeleteId.value = ''), 2500)
    return
  }
  clearTimeout(deleteTimer)
  pendingDeleteId.value = ''
  void confirmDelete(id)
}

async function confirmDelete(id: string) {
  try {
    await bridge.requirement.remove(id)
    requirements.value = requirements.value.filter((item) => item.id !== id)
    if (activeId.value === id) activeId.value = requirements.value[0]?.id ?? ''
    showToast(t('requirement.deleted'), 'success')
  } catch (error) {
    showToast(`${t('requirement.deleteFailed')}：${messageFromError(error)}`, 'error')
  }
}

/**
 * 切换状态。
 *
 * 「进行中」必须有开始时间、「已完成」必须有结束时间 —— 缺时间时不改状态，
 * 而是提示并直接把光标送到对应的日期输入框。「待开始」没有任何时间限制。
 *
 * 为什么不「先改状态、再拿 toast 报错」：那样库里会留下一条状态与时间自相矛盾的记录
 * （进行中 / 没有开工时间），用户还得自己再切回来。校验前置只多一步提示，
 * 但数据库里永远只有自洽的数据。主进程 updateRequirement 里还有同一套兜底。
 */
async function changeStatus(status: RequirementStatus) {
  if (!active.value) return
  /*
   * 校验放在「状态未变化就跳过」之前。
   *
   * 用户可能直接点已是当前值的那颗按钮（比如新建需求默认「待开始」，再点一次「待开始」），
   * 若先按「状态相同 → 什么都不做」返回，缺时间的记录就永远不会被提示。
   * 现在点同一个状态也会校验一次，缺时间就提示；校验通过后再判断是否真的需要写库。
   */
  const missing = requirementStatusMissingDate(status, {
    startedAt: draftStartedAt.value || active.value.startedAt,
    endedAt: draftEndedAt.value || active.value.endedAt,
  })
  if (missing === 'startedAt') {
    showToast(t('requirement.statusNeedsStartedAt'), 'warning')
    void focusDateField('startedAt')
    return
  }
  if (missing === 'endedAt') {
    showToast(t('requirement.statusNeedsEndedAt'), 'warning')
    void focusDateField('endedAt')
    return
  }
  if (active.value.status === status) return
  await persist({ status })
}

async function changePriority(priority: RequirementPriority) {
  if (!active.value || active.value.priority === priority) return
  await persist({ priority })
}

/* ------------------------------------------------------------ 会话绑定 */

/**
 * 点击绑定的会话 → 跳到 Ai-agent 打开它。
 *
 * 只有「存在且未归档」的会话可点：
 *  - 归档会话点了会落到一个侧边栏列表里看不到的页面上（见组件头部说明）；
 *  - 已删除的会话没有任何东西可打开。
 */
function openSession(session: { sessionId: string; projectId: string; archived: boolean; exists: boolean }) {
  if (!session.exists || session.archived) return
  requestOpenAgentSession(session.sessionId, session.projectId)
}

/** 详情里的会话按项目分组展示（一个需求横跨多个项目时才能看清结构）。 */
const groupedSessions = computed(() => {
  const groups = new Map<
    string,
    { projectId: string; projectName: string; sessions: RequirementRecord['sessions'] }
  >()
  for (const session of active.value?.sessions ?? []) {
    const key = session.projectId || '__unknown__'
    const group = groups.get(key) ?? {
      projectId: session.projectId,
      projectName: session.projectName || t('requirement.projectUnknown'),
      sessions: [],
    }
    group.sessions.push(session)
    groups.set(key, group)
  }
  return [...groups.values()]
})

const boundProjectCount = computed(() => {
  const ids = new Set((active.value?.sessions ?? []).map((session) => session.projectId || session.sessionId))
  return ids.size
})

async function openSessionPicker() {
  if (!active.value) return
  sessionPickerOpen.value = true
}

async function handleSessionsPicked(sessionIds: string[]) {
  sessionPickerOpen.value = false
  if (!active.value || !sessionIds.length) return
  try {
    const updated = await bridge.requirement.bindSessions(active.value.id, sessionIds)
    if (updated) {
      applyRecord(updated)
      showToast(t('requirement.bindSucceeded', { count: sessionIds.length }), 'success')
    }
  } catch (error) {
    showToast(`${t('requirement.bindFailed')}：${messageFromError(error)}`, 'error')
  }
}

async function unbindSession(sessionId: string) {
  if (!active.value) return
  try {
    const updated = await bridge.requirement.unbindSession(active.value.id, sessionId)
    if (updated) {
      applyRecord(updated)
      showToast(t('requirement.unbindSucceeded'), 'success')
    }
  } catch (error) {
    showToast(`${t('requirement.unbindFailed')}：${messageFromError(error)}`, 'error')
  }
}

/* ------------------------------------------------------------ 关联文档 */

/** 文档标题兜底：文档已被删除时不能说「未命名文档」，必须明确告诉用户去解绑。 */
function documentLabel(document: RequirementDocumentLink) {
  return document.title || (document.exists ? t('requirement.untitledDocument') : t('requirement.documentMissing'))
}

/**
 * 点击关联文档 → 跳到「文档-写作」打开它。
 *
 * 文档没有归档这一维，判断条件只有 `exists`；跳转走 useDocumentNavigation，
 * 与 Ai-agent「沉淀技术文档」后打开文档是同一套机制（挂起目标 + 全局事件）。
 */
function openDocument(document: RequirementDocumentLink) {
  if (!document.exists) return
  requestOpenDocument(document.documentId)
}

function openDocumentPicker() {
  if (!active.value) return
  documentPickerOpen.value = true
}

async function handleDocumentsPicked(documents: Array<{ documentId: string; spaceId: string }>) {
  documentPickerOpen.value = false
  if (!active.value || !documents.length) return
  try {
    const updated = await bridge.requirement.bindDocuments(active.value.id, documents)
    if (updated) {
      applyRecord(updated)
      showToast(t('requirement.documentBindSucceeded', { count: documents.length }), 'success')
    }
  } catch (error) {
    showToast(`${t('requirement.documentBindFailed')}：${messageFromError(error)}`, 'error')
  }
}

async function unbindDocument(documentId: string) {
  if (!active.value) return
  try {
    const updated = await bridge.requirement.unbindDocument(active.value.id, documentId)
    if (updated) {
      applyRecord(updated)
      showToast(t('requirement.documentUnbindSucceeded'), 'success')
    }
  } catch (error) {
    showToast(`${t('requirement.documentUnbindFailed')}：${messageFromError(error)}`, 'error')
  }
}

/* ------------------------------------------------------------ 附件 */

/**
 * 需求附件。
 *
 * 两条来源共用一处展示、一个列表：
 *  - 需求描述输入框里粘贴的截图（`source: 'paste'`）；
 *  - 点区块右上角「+」选择的本地文件（`source: 'file'`）。
 *
 * 附件本体是磁盘上的真实文件（主进程落 requirement-attachments/<需求 id>/），
 * 因此这里只持有元信息；图片靠 `forge-requirement-attachment://` 协议渲染。
 */
const MAX_ATTACHMENT_COUNT = 50
const attachmentInput = ref<HTMLInputElement | null>(null)
const attachmentBusy = ref(false)
/** 拖拽文件到附件区时的落点提示（与文档助手一致的行为）。 */
const attachmentDragActive = ref(false)
let attachmentDragDepth = 0

const attachments = computed(() => active.value?.attachments ?? [])

/** 放大预览弹层的全局态（与 Ai-agent / 文档模块共用同一个 `ImagePreviewModal`）。 */
const { open: openImagePreview } = useImagePreview()

function isImageAttachment(item: RequirementAttachment) {
  return Boolean(item.url) && item.mimeType.toLowerCase().startsWith('image/')
}

/** 图片附件点击 → 打开公用的放大弹层（缩放 / 旋转 / 拖动 / 下载都现成）。 */
function openAttachment(item: RequirementAttachment) {
  if (isImageAttachment(item)) {
    openImagePreview({ src: item.url, name: item.name, mimeType: item.mimeType })
    return
  }
  void bridge.app.openWithDefaultApp({ filePath: item.filePath }).catch((error) => {
    showToast(`${t('requirement.attachmentOpenFailed')}：${messageFromError(error)}`, 'error')
  })
}

/**
 * 打开附件所在位置。
 *
 * 走 `bridge.app.openLocalPath` 直接打开**目录**（而不是 revealInFinder 高亮某个文件）：
 * 一个需求下常有多个附件，用户点「打开附件位置」想看的是「它们都放在哪儿」，
 * 高亮随机一个文件反而让人以为只有那一个。
 */
async function openAttachmentDir() {
  const item = attachments.value[0]
  if (!item) return
  // 用 path 的最后一段反推目录：附件路径由主进程给出，macOS / Windows 分隔符都可能是它。
  const dir = item.filePath.slice(0, Math.max(item.filePath.lastIndexOf('/'), item.filePath.lastIndexOf('\\')))
  if (!dir) return
  try {
    await bridge.app.openLocalPath({ path: dir })
  } catch (error) {
    showToast(`${t('requirement.openAttachmentDirFailed')}：${messageFromError(error)}`, 'error')
  }
}

function triggerAttachmentPick() {
  attachmentInput.value?.click()
}

function blobToBase64Payload(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result ?? '')
      resolve(result.includes(',') ? result.slice(result.indexOf(',') + 1) : '')
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsDataURL(blob)
  })
}

/**
 * 批量新增附件。
 *
 * 逐个调用而不是批量接口：主进程一次只落一个文件，失败的那一个单独报错，
 * 不会因为列表里有一个坏文件而把其余正常的附件一起丢掉。
 *
 * 串行化：连续粘贴截图 / 连续选两批文件时，两个 addAttachments 会并发跑，
 * 主进程按「当前最小 / 最大 position」排位就会算重（两张图拿到同一个位置）。
 * 这里用一条 promise 链把整批任务串起来，顺序与用户的动作顺序一致。
 */
let attachmentQueue: Promise<void> = Promise.resolve()

async function addAttachments(
  files: Array<{ name: string; mimeType: string; blob: Blob }>,
  source: 'paste' | 'file',
) {
  if (!active.value || !files.length) return
  const task = attachmentQueue.then(() => appendAttachments(files, source))
  attachmentQueue = task.catch(() => {})
  await task
}

async function appendAttachments(
  files: Array<{ name: string; mimeType: string; blob: Blob }>,
  source: 'paste' | 'file',
) {
  if (!active.value) return
  const requirementId = active.value.id
  if (attachments.value.length + files.length > MAX_ATTACHMENT_COUNT) {
    showToast(t('requirement.attachmentTooMany', { count: MAX_ATTACHMENT_COUNT }), 'warning')
    return
  }
  attachmentBusy.value = true
  let added = 0
  try {
    for (const file of files) {
      const data = await blobToBase64Payload(file.blob)
      if (!data) continue
      const updated = await bridge.requirement.addAttachment(requirementId, {
        name: file.name,
        mimeType: file.mimeType,
        data,
        source,
      })
      // 切换需求时把回来的记录丢掉：否则 A 的附件列表会盖到 B 上。
      if (!updated || activeId.value !== requirementId) continue
      applyRecord(updated)
      added += 1
    }
    if (added) showToast(t('requirement.attachmentAddSucceeded', { count: added }), 'success')
  } catch (error) {
    showToast(`${t('requirement.attachmentAddFailed')}：${messageFromError(error)}`, 'error')
  } finally {
    attachmentBusy.value = false
  }
}

async function onAttachmentFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const picked = Array.from(input.files ?? [])
  input.value = ''
  if (!picked.length) return
  await addAttachments(
    picked.map((file) => ({
      name: file.name,
      mimeType: file.type || 'application/octet-stream',
      blob: file,
    })),
    'file',
  )
}

/**
 * 需求描述里粘贴截图 → 存成附件。
 *
 * 只截「剪贴板里的图片」这一种，纯文本仍然由 textarea 原生插入 ——
 * 需求描述是 Markdown 原文，粘一段文字进去被吞掉会非常反直觉。
 *
 * `preventDefault` 的时机按剪贴板内容区分：
 *  - 剪贴板**只有**图片（截图工具的典型形态）→ 拦掉，正文里不出现任何东西；
 *  - 剪贴板同时带文本（从网页 / Word 复制的图文混排）→ 不拦，文本照常插入，
 *    图片仍然进附件区。否则用户复制一段带图的说明，文字会被悄悄丢掉。
 */
async function onDescriptionPaste(event: ClipboardEvent) {
  const clipboardData = event.clipboardData
  if (!clipboardData || !active.value) return
  const files: Array<{ name: string; mimeType: string; blob: Blob }> = []
  let index = 0
  for (const clipboardItem of Array.from(clipboardData.items ?? [])) {
    if (clipboardItem.kind !== 'file') continue
    if (!clipboardItem.type.startsWith('image/')) continue
    const blob = clipboardItem.getAsFile()
    if (!blob) continue
    const ext = clipboardItem.type.split('/')[1] || 'png'
    files.push({
      name: blob.name && !/^image\.\w+$/i.test(blob.name) ? blob.name : `screenshot-${Date.now()}-${index++}.${ext}`,
      mimeType: clipboardItem.type,
      blob,
    })
  }
  if (!files.length) return
  const hasText = Boolean(clipboardData.getData('text/plain').trim())
  if (!hasText) event.preventDefault()
  await addAttachments(files, 'paste')
}

async function removeAttachment(item: RequirementAttachment) {
  if (!active.value) return
  const requirementId = active.value.id
  try {
    const updated = await bridge.requirement.removeAttachment(requirementId, item.id)
    if (updated && activeId.value === requirementId) {
      applyRecord(updated)
      showToast(t('requirement.attachmentRemoved'), 'success')
    }
  } catch (error) {
    showToast(`${t('requirement.attachmentRemoveFailed')}：${messageFromError(error)}`, 'error')
  }
}

/* 附件拖拽：把文件直接拖到附件区也能加。 */
function onAttachmentDragEnter(event: DragEvent) {
  if (!active.value) return
  if (!event.dataTransfer?.types.includes('Files')) return
  attachmentDragDepth += 1
  attachmentDragActive.value = true
}

function onAttachmentDragOver(event: DragEvent) {
  if (!attachmentDragActive.value) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

function onAttachmentDragLeave() {
  if (!attachmentDragActive.value) return
  attachmentDragDepth = Math.max(0, attachmentDragDepth - 1)
  if (!attachmentDragDepth) attachmentDragActive.value = false
}

async function onAttachmentDrop(event: DragEvent) {
  if (!attachmentDragActive.value) return
  event.preventDefault()
  attachmentDragDepth = 0
  attachmentDragActive.value = false
  const dropped = Array.from(event.dataTransfer?.files ?? [])
  if (!dropped.length) return
  await addAttachments(
    dropped.map((file) => ({
      name: file.name,
      mimeType: file.type || 'application/octet-stream',
      blob: file,
    })),
    'file',
  )
}

/** 附件文件的类型标签（与 Ai-agent 附件卡片同一套：扩展名大写）。 */
function attachmentType(item: RequirementAttachment) {
  return attachmentFileType(item.name)
}

/**
 * 加载失败的图片附件（文件被用户手工删掉 / 拷贝过程中断了）。
 *
 * 图片走的是自定义协议，文件不存在时 `<img>` 只会静默空白 —— 用户看到一块白方块，
 * 既不知道「图还没加载」还是「文件没了」。这里记下失败的键，卡片改显示一个明确的
 * 缺失标记，比空白可信。
 *
 * 键带上需求 id（`<需求 id>:<附件 id>`）而不是只用附件 id：切到别的需求再切回来时，
 * 记的是「这条需求的这个附件坏了」，不需要额外写一个 watch 去清空 —— 换了需求，
 * 键自然就对不上了。
 */
const brokenAttachments = ref<Set<string>>(new Set())

function attachmentBrokenKey(item: RequirementAttachment) {
  return `${activeId.value}:${item.id}`
}

function isAttachmentBroken(item: RequirementAttachment) {
  return brokenAttachments.value.has(attachmentBrokenKey(item))
}

function markAttachmentBroken(item: RequirementAttachment) {
  const key = attachmentBrokenKey(item)
  if (brokenAttachments.value.has(key)) return
  const next = new Set(brokenAttachments.value)
  next.add(key)
  brokenAttachments.value = next
}

/** 卡片上的扩展名标签统一大写（`pdf` → `PDF`），与 Ai-agent 的附件卡片一致。 */
function attachmentMark(item: RequirementAttachment) {
  return attachmentType(item).toUpperCase()
}

function formatAttachmentSize(item: RequirementAttachment) {
  return formatBytes(item.size)
}

/* ------------------------------------------------------------ 时间展示 */

function formatTime(value: string) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const now = Date.now()
  const diff = now - date.getTime()
  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return t('requirement.justNow')
  if (diff < hour) return t('requirement.minutesAgo', { count: Math.floor(diff / minute) })
  if (diff < day) return t('requirement.hoursAgo', { count: Math.floor(diff / hour) })
  if (diff < day * 7) return t('requirement.daysAgo', { count: Math.floor(diff / day) })
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/* ------------------------------------------------------------ 键盘 */

function handleKeydown(event: KeyboardEvent) {
  // ⌘/Ctrl + N：新建需求。只在模块可见（组件已挂载）时生效。
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') {
    event.preventDefault()
    void createRequirement()
  }
}

onMounted(() => {
  void load()
  window.addEventListener('keydown', handleKeydown)
})

onBeforeUnmount(() => {
  flushPendingSaves()
  clearTimeout(deleteTimer)
  window.removeEventListener('keydown', handleKeydown)
})
</script>

<template>
  <div class="req-layout">
    <!-- 左侧：需求列表 -->
    <aside class="req-list-pane">
      <header class="req-list-head">
        <div class="req-list-title">
          <span>{{ t('requirement.title') }}</span>
          <em class="req-count">{{ requirements.length }}</em>
        </div>
        <button
          type="button"
          class="req-new-btn"
          :title="t('requirement.newRequirement')"
          @click="createRequirement"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3.2v9.6M3.2 8h9.6" />
          </svg>
          <span>{{ t('requirement.new') }}</span>
        </button>
      </header>

      <div class="req-search">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="7" cy="7" r="4.3" />
          <path d="m10.2 10.2 3 3" />
        </svg>
        <input
          v-model="keyword"
          type="text"
          :placeholder="t('requirement.searchPlaceholder')"
        />
        <button
          v-if="keyword"
          type="button"
          class="req-search-clear"
          :aria-label="t('requirement.clearSearch')"
          @click="keyword = ''"
        >×</button>
      </div>

      <div class="req-filters">
        <button
          v-for="item in STATUS_FILTERS"
          :key="item.key"
          type="button"
          class="req-filter-btn"
          :class="{ active: statusFilter === item.key }"
          @click="statusFilter = item.key"
        >
          {{ item.label }}
          <em>{{ statusCounts[item.key] }}</em>
        </button>
      </div>

      <div class="req-list-scroll">
        <p v-if="loading" class="req-list-hint">{{ t('requirement.loading') }}</p>
        <p v-else-if="loadError" class="req-list-hint is-error">{{ loadError }}</p>
        <p v-else-if="!filtered.length" class="req-list-hint">
          {{ requirements.length ? t('requirement.emptyFiltered') : t('requirement.emptyList') }}
        </p>
        <button
          v-for="item in filtered"
          :key="item.id"
          type="button"
          class="req-item"
          :class="{ active: item.id === activeId }"
          @click="activeId = item.id"
        >
          <div class="req-item-top">
            <span class="req-item-title">{{ item.title }}</span>
            <span class="req-status-dot" :class="`is-${item.status}`" aria-hidden="true"></span>
          </div>
          <p v-if="item.description" class="req-item-desc">{{ item.description }}</p>
          <!--
            绑定会话概览：按「项目名 · 会话标题」压成一行小标签。
            需求要能横跨多个项目，列表这一层就必须先把「涉及哪几个项目」露出来，
            否则用户得点进每一条才能知道它落在哪个仓。
          -->
          <div v-if="item.sessions.length" class="req-item-sessions">
            <span
              v-for="session in item.sessions.slice(0, 3)"
              :key="session.sessionId"
              class="req-item-session-chip"
              :class="{ 'is-archived': session.archived, 'is-missing': !session.exists }"
            >
              <b v-if="session.projectName">{{ session.projectName }}</b>
              <span>{{ sessionLabel(session) }}</span>
            </span>
            <span v-if="item.sessions.length > 3" class="req-item-session-more">
              +{{ item.sessions.length - 3 }}
            </span>
          </div>
          <div class="req-item-meta">
            <span class="req-priority" :class="`is-${item.priority}`">{{ t(`requirement.priority${item.priority === 'low' ? 'Low' : item.priority === 'high' ? 'High' : 'Normal'}`) }}</span>
            <span>{{ formatTime(item.updatedAt) }}</span>
          </div>
        </button>
      </div>
    </aside>

    <!-- 右侧：需求详情 -->
    <section class="req-detail-pane">
      <div v-if="!active" class="req-empty">
        <div class="req-empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M6 3.5h8.5L20 9v11.5H6z" />
            <path d="M14 3.5V9h5.5" />
          </svg>
        </div>
        <h3>{{ t('requirement.noSelection') }}</h3>
        <p>{{ t('requirement.noSelectionHint') }}</p>
        <button type="button" class="req-empty-btn" @click="createRequirement">
          {{ t('requirement.newRequirement') }}
        </button>
      </div>

      <template v-else>
        <header class="req-detail-head">
          <input
            v-model="draftTitle"
            class="req-title-input"
            type="text"
            :placeholder="t('requirement.titlePlaceholder')"
          />
          <div class="req-detail-actions">
            <span v-if="saving" class="req-saving">{{ t('requirement.saving') }}</span>
            <button
              type="button"
              class="req-delete-btn"
              :class="{ 'is-confirming': pendingDeleteId === active.id }"
              @click="requestDelete(active.id)"
            >
              {{ pendingDeleteId === active.id ? t('requirement.deleteConfirm') : t('requirement.delete') }}
            </button>
          </div>
        </header>

        <div class="req-detail-meta">
          <!-- 状态 / 优先级：两个胶囊下拉，改完立刻落库 -->
          <div class="req-field">
            <span class="req-field-label">{{ t('requirement.status') }}</span>
            <div class="req-status-row">
              <div class="req-segmented">
                <button
                  v-for="option in STATUS_OPTIONS"
                  :key="option.value"
                  type="button"
                  class="req-seg-btn"
                  :class="{ active: active.status === option.value, [`is-${option.value}`]: true }"
                  @click="changeStatus(option.value)"
                >
                  {{ option.label }}
                </button>
              </div>
              <!--
                「状态已满足、但缺必需时间」的可见提示。
                旧数据里可能存在「进行中但没开始时间」「已完成但没结束时间」，
                这些记录从不经过点击校验，只能在这里暴露出来（点击直接跳到输入框）。
              -->
              <button
                v-if="statusDateGap"
                type="button"
                class="req-status-gap"
                :title="statusDateGap === 'startedAt' ? t('requirement.statusNeedsStartedAt') : t('requirement.statusNeedsEndedAt')"
                @click="focusDateField(statusDateGap === 'startedAt' ? 'startedAt' : 'endedAt')"
              >
                {{ statusDateGap === 'startedAt' ? t('requirement.missingStartedAt') : t('requirement.missingEndedAt') }}
              </button>
            </div>
          </div>
          <div class="req-field">
            <span class="req-field-label">{{ t('requirement.priority') }}</span>
            <div class="req-segmented">
              <button
                v-for="option in PRIORITY_OPTIONS"
                :key="option.value"
                type="button"
                class="req-seg-btn"
                :class="{ active: active.priority === option.value }"
                @click="changePriority(option.value)"
              >
                {{ option.label }}
              </button>
            </div>
          </div>
          <!--
            开始 / 结束时间包成一组：它们是「排期的两端」，窄屏换行时必须整组一起走。
            拆开换行会出现「开始时间在第一行末尾、结束时间掉到第二行开头」，
            两个本该并排对比的时间被硬生生分开看。
          -->
          <div class="req-field-dates">
            <div class="req-field req-field-date" :class="{ 'is-attention': dateAttention === 'startedAt' }">
              <span class="req-field-label">{{ t('requirement.startedAt') }}</span>
              <div class="req-date-control">
                <input
                  ref="startedAtInput"
                  :value="draftStartedAt"
                  class="req-date-input"
                  :class="{ 'is-empty': !draftStartedAt }"
                  type="datetime-local"
                  :title="draftStartedAt ? formatDateTime(active.startedAt) : t('requirement.datetimeHint')"
                  @change="changeStartedAt(($event.target as HTMLInputElement).value)"
                />
                <button
                  v-if="!draftStartedAt"
                  type="button"
                  class="req-date-quick"
                  @click="stampStartedAtNow"
                >{{ t('requirement.setNow') }}</button>
                <button
                  v-else
                  type="button"
                  class="req-date-quick is-clear"
                  :title="t('requirement.clear')"
                  @click="clearStartedAt"
                >×</button>
              </div>
            </div>
            <div class="req-field req-field-date" :class="{ 'is-attention': dateAttention === 'endedAt' }">
              <span class="req-field-label">{{ t('requirement.endedAt') }}</span>
              <div class="req-date-control">
                <input
                  ref="endedAtInput"
                  :value="draftEndedAt"
                  class="req-date-input"
                  :class="{ 'is-empty': !draftEndedAt }"
                  type="datetime-local"
                  :title="draftEndedAt ? formatDateTime(active.endedAt) : t('requirement.datetimeHint')"
                  @change="changeEndedAt(($event.target as HTMLInputElement).value)"
                />
                <button
                  v-if="!draftEndedAt"
                  type="button"
                  class="req-date-quick"
                  @click="stampEndedAtNow"
                >{{ t('requirement.setNow') }}</button>
                <button
                  v-else
                  type="button"
                  class="req-date-quick is-clear"
                  :title="t('requirement.clear')"
                  @click="clearEndedAt"
                >×</button>
              </div>
            </div>
          </div>
          <div class="req-field req-field-static">
            <span class="req-field-label">{{ t('requirement.updatedAt') }}</span>
            <span class="req-field-value">{{ formatTime(active.updatedAt) }}</span>
          </div>
          <div class="req-field req-field-static">
            <span class="req-field-label">{{ t('requirement.createdAt') }}</span>
            <span class="req-field-value">{{ formatTime(active.createdAt) }}</span>
          </div>
        </div>

        <div class="req-detail-body">
          <!-- 需求描述：Markdown 原文，纯文本编辑（需求是短文档，不值得引富文本编辑器） -->
          <section class="req-section">
            <h4 class="req-section-title">
              {{ t('requirement.description') }}
              <em>{{ t('requirement.descriptionHint') }}</em>
            </h4>
            <textarea
              v-model="draftDescription"
              class="req-description"
              :placeholder="t('requirement.descriptionPlaceholder')"
              spellcheck="false"
              @paste="onDescriptionPaste"
            ></textarea>
          </section>

          <!--
            附件：正文粘贴的截图 + 「+」添加的本地文件，统一在这里展示。
            放在描述下方紧贴描述 —— 附件的语义就是「这条需求的相关材料」，
            与描述是一体的，不能沉到关联会话 / 关联文档下面去找。
          -->
          <section
            class="req-section"
            @dragenter="onAttachmentDragEnter"
            @dragover="onAttachmentDragOver"
            @dragleave="onAttachmentDragLeave"
            @drop="onAttachmentDrop"
          >
            <h4 class="req-section-title">
              <!--
                红框处的「+」：放在标题行**左端**（紧贴描述框下方），
                视觉上是「从这里接着往描述里加东西」，点击弹出文件选择。
                图标按钮而不是文字按钮：这一行还要放数量与右侧操作，
                文字按钮会把标题挤散。
              -->
              <button
                type="button"
                class="req-attachment-add"
                :title="t('requirement.addAttachment')"
                :aria-label="t('requirement.addAttachment')"
                :disabled="attachmentBusy"
                @click="triggerAttachmentPick"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M8 3.2v9.6M3.2 8h9.6" />
                </svg>
              </button>
              {{ t('requirement.attachments') }}
              <em>{{ t('requirement.attachmentSummary', { count: attachments.length }) }}</em>
              <!--
                「打开附件位置」只在**已有附件**时出现：附件落在
                ~/requirement-attachments/<需求 id>/，用户要批量拷走 / 在访达里整理时
                不必自己去找这个目录。
              -->
              <button
                v-if="attachments.length"
                type="button"
                class="req-attachment-dir"
                :title="t('requirement.openAttachmentDir')"
                @click="openAttachmentDir"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    fill="none"
                    stroke="currentColor"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="1.3"
                    d="M2.2 4.6a1 1 0 0 1 1-1h2.6l1.2 1.4h5.8a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1z"
                  />
                </svg>
                {{ t('requirement.openAttachmentDir') }}
              </button>
            </h4>

            <input
              ref="attachmentInput"
              type="file"
              class="req-attachment-input"
              multiple
              @change="onAttachmentFilesSelected"
            />

            <p v-if="!attachments.length" class="req-session-empty" :class="{ 'is-drag-active': attachmentDragActive }">
              {{ t('requirement.noAttachment') }}
            </p>

            <div v-else class="req-attachment-list" :class="{ 'is-drag-active': attachmentDragActive }">
              <div
                v-for="item in attachments"
                :key="item.id"
                class="req-attachment-card"
                :class="[`is-${attachmentType(item)}`, { 'is-image': isImageAttachment(item) }]"
              >
                <button
                  type="button"
                  class="req-attachment-main"
                  :title="isImageAttachment(item) ? t('requirement.attachmentPreviewHint') : item.name"
                  @click="openAttachment(item)"
                >
                  <img
                    v-if="isImageAttachment(item) && !isAttachmentBroken(item)"
                    class="req-attachment-thumb"
                    data-copyable-image="true"
                    :src="item.url"
                    :alt="item.name"
                    @error="markAttachmentBroken(item)"
                  />
                  <span v-else-if="isImageAttachment(item)" class="req-attachment-missing">
                    {{ t('requirement.attachmentMissing') }}
                  </span>
                  <span v-else class="req-attachment-mark" aria-hidden="true">
                    {{ attachmentMark(item) }}
                  </span>
                  <span v-if="!isImageAttachment(item)" class="req-attachment-meta">
                    <span class="req-attachment-name">{{ item.name }}</span>
                    <span class="req-attachment-size">{{ formatAttachmentSize(item) }}</span>
                  </span>
                </button>
                <button
                  type="button"
                  class="req-attachment-remove"
                  :title="t('requirement.removeAttachment')"
                  @click.stop="removeAttachment(item)"
                >×</button>
              </div>
            </div>
          </section>

          <!-- 绑定会话：按项目分组，一个需求可以横跨多个项目 -->
          <section class="req-section">
            <h4 class="req-section-title">
              {{ t('requirement.boundSessions') }}
              <em>
                {{ t('requirement.boundSummary', {
                  sessions: active.sessions.length,
                  projects: boundProjectCount,
                }) }}
              </em>
              <button type="button" class="req-bind-btn" @click="openSessionPicker">
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M8 3.2v9.6M3.2 8h9.6" />
                </svg>
                {{ t('requirement.bindSession') }}
              </button>
            </h4>

            <p v-if="!active.sessions.length" class="req-session-empty">
              {{ t('requirement.noBoundSession') }}
            </p>

            <div v-for="group in groupedSessions" :key="group.projectId || group.projectName" class="req-session-group">
              <div class="req-session-group-head">
                <span class="req-session-project">{{ group.projectName }}</span>
                <em>{{ t('requirement.sessionCount', { count: group.sessions.length }) }}</em>
              </div>
              <div class="req-session-list">
                <div
                  v-for="session in group.sessions"
                  :key="session.sessionId"
                  class="req-session-card"
                  :class="{
                    'is-clickable': session.exists && !session.archived,
                    'is-archived': session.archived && session.exists,
                    'is-missing': !session.exists,
                  }"
                  :role="session.exists && !session.archived ? 'button' : undefined"
                  :tabindex="session.exists && !session.archived ? 0 : undefined"
                  :title="
                    !session.exists
                      ? t('requirement.sessionMissingHint')
                      : session.archived
                        ? t('requirement.sessionArchivedHint')
                        : t('requirement.sessionOpenHint')
                  "
                  @click="openSession(session)"
                  @keydown.enter="openSession(session)"
                >
                  <div class="req-session-card-main">
                    <span class="req-session-title">{{ sessionLabel(session) }}</span>
                    <div class="req-session-sub">
                      <span v-if="session.archived" class="req-badge is-archived">{{ t('requirement.archived') }}</span>
                      <span v-if="!session.exists" class="req-badge is-missing">{{ t('requirement.sessionDeleted') }}</span>
                      <span>{{ t('requirement.messageCount', { count: session.messageCount }) }}</span>
                      <span>{{ formatTime(session.updatedAt) }}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    class="req-session-unbind"
                    :title="t('requirement.unbind')"
                    @click.stop="unbindSession(session.sessionId)"
                  >
                    {{ t('requirement.unbind') }}
                  </button>
                </div>
              </div>
            </div>
          </section>

          <!-- 关联文档：「文档-写作」里的方案 / 评审记录，点开直接跳过去 -->
          <section class="req-section">
            <h4 class="req-section-title">
              {{ t('requirement.boundDocuments') }}
              <em>{{ t('requirement.boundDocumentSummary', { count: active.documents.length }) }}</em>
              <button type="button" class="req-bind-btn" @click="openDocumentPicker">
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M8 3.2v9.6M3.2 8h9.6" />
                </svg>
                {{ t('requirement.bindDocument') }}
              </button>
            </h4>

            <p v-if="!active.documents.length" class="req-session-empty">
              {{ t('requirement.noBoundDocument') }}
            </p>

            <div v-else class="req-session-list req-doc-list">
              <div
                v-for="document in active.documents"
                :key="document.documentId"
                class="req-session-card"
                :class="{
                  'is-clickable': document.exists,
                  'is-missing': !document.exists,
                }"
                :role="document.exists ? 'button' : undefined"
                :tabindex="document.exists ? 0 : undefined"
                :title="document.exists ? t('requirement.documentOpenHint') : t('requirement.documentMissingHint')"
                @click="openDocument(document)"
                @keydown.enter="openDocument(document)"
              >
                <div class="req-session-card-main">
                  <span class="req-session-title">{{ documentLabel(document) }}</span>
                  <div class="req-session-sub">
                    <!-- 标题已经写着「文档已不存在」时不再重复一个「已删除」徽标；
                         仍存在的文档正常显示空间名 / 字数 / 更新时间。 -->
                    <template v-if="document.exists">
                      <span v-if="document.spaceName" class="req-doc-space">{{ document.spaceName }}</span>
                      <span>{{ t('requirement.charCount', { count: document.charCount }) }}</span>
                      <span v-if="document.updatedAt">{{ formatTime(document.updatedAt) }}</span>
                    </template>
                  </div>
                </div>
                <button
                  type="button"
                  class="req-session-unbind"
                  :title="t('requirement.unbind')"
                  @click.stop="unbindDocument(document.documentId)"
                >
                  {{ t('requirement.unbind') }}
                </button>
              </div>
            </div>
          </section>
        </div>
      </template>
    </section>

    <RequirementSessionPicker
      v-if="sessionPickerOpen && active"
      :requirement-id="active.id"
      @close="sessionPickerOpen = false"
      @confirm="handleSessionsPicked"
    />

    <RequirementDocumentPicker
      v-if="documentPickerOpen && active"
      :requirement-id="active.id"
      @close="documentPickerOpen = false"
      @confirm="handleDocumentsPicked"
    />

    <!--
      图片放大弹层：与 Ai-agent / 文档模块共用同一个全局态（useImagePreview）
      和同一个组件实例，因此缩放 / 旋转 / 拖动 / 下载都沿用现成实现，
      不在这里另写一个弹层。
    -->
    <ImagePreviewModal />
  </div>
</template>

<style scoped>
.req-layout {
  display: flex;
  min-height: 0;
  height: 100%;
  background: var(--bg-base);
}

/* ------------------------------------------------------------ 左侧列表 */

.req-list-pane {
  display: flex;
  flex-direction: column;
  flex: 0 0 340px;
  min-height: 0;
  border-right: 1px solid var(--border);
  background: var(--surface);
}

.req-list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  padding: 1rem 1rem 0.6rem;
}

.req-list-title {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  color: var(--text-heading);
  font-size: var(--text-xl);
  font-weight: 800;
  letter-spacing: 0.01em;
}

.req-count {
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-style: normal;
  font-weight: 700;
}

.req-new-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  padding: 0.34rem 0.62rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.6rem;
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 700;
  transition: background var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast);
}

.req-new-btn:hover {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.req-new-btn svg {
  width: 0.82rem;
  height: 0.82rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.9;
  stroke-linecap: round;
}

.req-search {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin: 0 1rem 0.55rem;
  padding: 0.34rem 0.55rem;
  border: 1px solid var(--border);
  border-radius: 0.6rem;
  background: var(--bg-base);
}

.req-search svg {
  width: 0.85rem;
  height: 0.85rem;
  flex: 0 0 auto;
  fill: none;
  stroke: var(--text-faint);
  stroke-width: 1.6;
  stroke-linecap: round;
}

.req-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--text);
  font-size: var(--text-sm);
  outline: none;
}

.req-search-clear {
  border: none;
  background: transparent;
  color: var(--text-faint);
  font-size: 0.95rem;
  line-height: 1;
}

.req-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
  padding: 0 1rem 0.6rem;
}

.req-filter-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.22rem 0.5rem;
  border: 1px solid transparent;
  border-radius: 999px;
  background: var(--bg-deep);
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-weight: 700;
}

.req-filter-btn em {
  color: var(--text-faint);
  font-style: normal;
  font-weight: 600;
}

.req-filter-btn.active {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.req-filter-btn.active em {
  color: var(--primary-hover);
}

.req-list-scroll {
  flex: 1;
  min-height: 0;
  padding: 0 0.6rem 1rem;
  overflow-y: auto;
}

.req-list-hint {
  margin: 1.4rem 0.6rem;
  color: var(--text-faint);
  font-size: var(--text-sm);
  line-height: 1.7;
  text-align: center;
}

.req-list-hint.is-error {
  color: var(--danger);
}

.req-item {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  width: 100%;
  margin-bottom: 0.42rem;
  padding: 0.62rem 0.7rem;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: transparent;
  text-align: left;
  transition: background var(--transition-fast), border-color var(--transition-fast);
}

.req-item:hover {
  background: var(--bg-deep);
  transform: none;
}

.req-item.active {
  border-color: var(--primary-ring);
  background: var(--surface-raised);
  box-shadow: var(--shadow-raised-sm);
}

.req-item-top {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
}

.req-item-title {
  flex: 1;
  min-width: 0;
  color: var(--text-heading);
  font-size: var(--text-base);
  font-weight: 700;
  line-height: 1.4;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.req-status-dot {
  flex: 0 0 auto;
  width: 0.46rem;
  height: 0.46rem;
  margin-top: 0.32rem;
  border-radius: 50%;
  background: var(--text-faint);
}

.req-status-dot.is-todo {
  background: var(--text-faint);
}

.req-status-dot.is-doing {
  background: var(--primary);
  box-shadow: 0 0 0 3px var(--primary-light);
}

.req-status-dot.is-done {
  background: #5f9a72;
}

.req-item-desc {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--text-2xs);
  line-height: 1.5;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.req-item-sessions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.24rem;
}

.req-item-session-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.22rem;
  max-width: 100%;
  padding: 0.12rem 0.4rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.12);
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.req-item-session-chip b {
  color: var(--primary-hover);
  font-weight: 800;
}

.req-item-session-chip span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 11rem;
}

.req-item-session-chip.is-archived {
  background: var(--bg-deep);
  color: var(--text-faint);
  text-decoration: line-through;
}

.req-item-session-chip.is-missing {
  background: rgba(199, 91, 91, 0.1);
  color: var(--danger);
}

.req-item-session-more {
  color: var(--text-faint);
  font-size: 11px;
  line-height: 1.8;
}

.req-item-meta {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  color: var(--text-faint);
  font-size: 11px;
}

.req-priority {
  padding: 0.05rem 0.32rem;
  border-radius: 0.3rem;
  background: var(--bg-deep);
  font-weight: 700;
}

.req-priority.is-high {
  background: rgba(199, 91, 91, 0.14);
  color: #b5533f;
}

.req-priority.is-low {
  color: var(--text-faint);
}

/* ------------------------------------------------------------ 右侧详情 */

.req-detail-pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  background: var(--bg-base);
}

.req-empty {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  padding: 2rem;
  text-align: center;
}

.req-empty-icon svg {
  width: 2.6rem;
  height: 2.6rem;
  fill: none;
  stroke: var(--text-faint);
  stroke-width: 1.2;
  stroke-linejoin: round;
}

.req-empty h3 {
  margin: 0.2rem 0 0;
  color: var(--text-secondary);
  font-size: var(--text-lg);
  font-weight: 700;
}

.req-empty p {
  margin: 0;
  max-width: 24rem;
  color: var(--text-faint);
  font-size: var(--text-sm);
  line-height: 1.7;
}

.req-empty-btn {
  margin-top: 0.5rem;
  padding: 0.42rem 0.9rem;
  border: 1px solid var(--primary);
  border-radius: 0.6rem;
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: var(--text-sm);
  font-weight: 700;
}

.req-detail-head {
  display: flex;
  align-items: center;
  gap: 0.8rem;
  padding: 1.1rem 1.6rem 0.5rem;
}

.req-title-input {
  flex: 1;
  min-width: 0;
  padding: 0.2rem 0.1rem;
  border: none;
  border-bottom: 1px solid transparent;
  background: transparent;
  color: var(--text-heading);
  font-family: var(--font-display);
  font-size: clamp(20px, 2.1vw, 26px);
  font-weight: 700;
  line-height: 1.35;
  outline: none;
  transition: border-color var(--transition-fast);
}

.req-title-input:focus {
  border-bottom-color: var(--primary-ring);
}

.req-detail-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex: 0 0 auto;
}

.req-saving {
  color: var(--text-faint);
  font-size: 11px;
}

.req-delete-btn {
  padding: 0.3rem 0.6rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-2xs);
  font-weight: 700;
}

.req-delete-btn:hover {
  border-color: rgba(199, 91, 91, 0.5);
  color: var(--danger);
}

.req-delete-btn.is-confirming {
  border-color: var(--danger);
  background: rgba(199, 91, 91, 0.12);
  color: var(--danger);
}

.req-detail-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.9rem 1.4rem;
  padding: 0.4rem 1.6rem 0.9rem;
  border-bottom: 1px solid var(--border);
}

.req-field {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.req-field-label {
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.req-field-value {
  color: var(--text-secondary);
  font-size: var(--text-2xs);
}

/* 状态胶囊 + 右侧「缺时间」小提示 */
.req-status-row {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
}

/*
 * 「缺时间」提示：琥珀色小胶囊，与校验 toast 同色系 —— 它不是错误（数据仍然可用），
 * 只是提醒这条状态还差一个时间。点击直接把光标送到对应的日期输入框。
 */
.req-status-gap {
  padding: 0.1rem 0.4rem;
  border: 1px solid rgba(196, 138, 46, 0.42);
  border-radius: 0.4rem;
  background: #fff8e8;
  color: #8a6015;
  font-size: 10px;
  font-weight: 700;
  line-height: 1.5;
  white-space: nowrap;
}

.req-status-gap:hover {
  border-color: rgba(196, 138, 46, 0.75);
  background: #fdf1d6;
}

/* -------------------------------------------------- 开始 / 结束时间字段 */
/*
 * 这两个字段是“可编辑的排期”，与右侧「更新 / 创建」两个只读时间并排放。
 * 结构：小写标签 + 输入框（+ 快捷按钮），横向排在同一个 flex 行里。
 *
 * 开始 / 结束时间作为一组参与 meta 行的 flex 排版。
 * 组内自己是 flex，因此窄屏时这一组整体换到下一行，而不是两个时间被拆到两行。
 * (max-content 让组自身的宽度等于两个字段之和，不会被 flex 压缩到把输入框挤扁。)
 */
.req-field-dates {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.9rem 1.4rem;
  width: max-content;
  max-width: 100%;
}

.req-date-control {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
}

.req-date-input {
  padding: 0.16rem 0.34rem;
  border: 1px solid var(--border);
  border-radius: 0.42rem;
  background: var(--surface);
  color: var(--text-secondary);
  font-family: var(--font-input);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
  outline: none;
  transition: border-color var(--transition-fast), box-shadow var(--transition-fast);
}

.req-date-input:focus {
  border-color: var(--primary-ring);
}

/* 未填写时给一层浅底，和「已经排过期」的字段区分开 */
.req-date-input.is-empty {
  color: var(--text-faint);
}

/*
 * 缺时间被拦下时的高亮：加一圈琥珀色 ring 并轻脉冲两次。
 * 不用红色 —— 这不是错误，只是「先补这一步再继续」。动画结束后由
 * focusDateField 里的定时器自动摘掉，不会一直挂着。
 */
.req-field-date.is-attention .req-date-input {
  border-color: rgba(196, 138, 46, 0.75);
  box-shadow: 0 0 0 3px rgba(196, 138, 46, 0.16);
  animation: req-date-pulse 0.9s ease-in-out 2;
}

.req-date-quick {
  padding: 0.14rem 0.34rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.38rem;
  background: var(--surface-raised);
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 700;
  line-height: 1.5;
  white-space: nowrap;
}

.req-date-quick:hover {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.req-date-quick.is-clear {
  padding: 0.1rem 0.3rem;
  font-size: 12px;
  line-height: 1.2;
}

.req-date-quick.is-clear:hover {
  border-color: rgba(199, 91, 91, 0.45);
  background: rgba(199, 91, 91, 0.08);
  color: var(--danger);
}

@keyframes req-date-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 3px rgba(196, 138, 46, 0.1);
  }
  50% {
    box-shadow: 0 0 0 5px rgba(196, 138, 46, 0.22);
  }
}

.req-segmented {
  display: inline-flex;
  padding: 2px;
  border-radius: 0.55rem;
  background: var(--bg-deep);
}

.req-seg-btn {
  padding: 0.2rem 0.5rem;
  border: none;
  border-radius: 0.42rem;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 700;
  transition: background var(--transition-fast), color var(--transition-fast);
}

.req-seg-btn:hover {
  color: var(--text-heading);
}

.req-seg-btn.active {
  background: var(--surface-raised);
  box-shadow: var(--shadow-raised-sm);
  color: var(--text-heading);
}

.req-seg-btn.is-doing.active {
  color: var(--primary-hover);
}

.req-seg-btn.is-done.active {
  color: #4a7f5c;
}

.req-detail-body {
  flex: 1;
  min-height: 0;
  padding: 1rem 1.6rem 2rem;
  overflow-y: auto;
}

.req-section + .req-section {
  margin-top: 1.5rem;
}

.req-section-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin: 0 0 0.6rem;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 800;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.req-section-title em {
  color: var(--text-faint);
  font-style: normal;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0;
  text-transform: none;
}

.req-bind-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  margin-left: auto;
  padding: 0.24rem 0.55rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.5rem;
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0;
  text-transform: none;
}

.req-bind-btn:hover {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.req-bind-btn svg {
  width: 0.72rem;
  height: 0.72rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.9;
  stroke-linecap: round;
}

.req-description {
  width: 100%;
  min-height: 12rem;
  padding: 0.8rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
  color: var(--text-reading);
  font-family: var(--font-input);
  font-size: var(--text-base);
  line-height: 1.8;
  resize: vertical;
  outline: none;
  transition: border-color var(--transition-fast);
}

.req-description:focus {
  border-color: var(--primary-ring);
}

/* ------------------------------------------------------------ 附件 */

/*
 * 「+ 添加附件」：标题行左端的方形加号按钮。
 *
 * 为什么不用 .req-bind-btn（绑定会话 / 关联文档那套文字按钮）：这一行左侧是红框标出的
 * 「加号 icon」语义，右侧另有一个「打开附件位置」；两个文字按钮并列会把标题挤散。
 * 图标按钮只占一个方格，且悬停时用主色描边，位置紧贴描述框下沿。
 */
.req-attachment-add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  align-self: center;
  width: 1.15rem;
  height: 1.15rem;
  margin-right: -0.15rem;
  padding: 0;
  border: 1px solid var(--border-strong);
  border-radius: 0.35rem;
  background: var(--surface-raised);
  color: var(--text-secondary);
  transition:
    border-color var(--transition-fast),
    color var(--transition-fast),
    background var(--transition-fast);
}

.req-attachment-add:hover:not(:disabled) {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.req-attachment-add:disabled {
  opacity: 0.5;
}

.req-attachment-add svg {
  width: 0.68rem;
  height: 0.68rem;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
}

/* 隐藏原生 file input：真正的入口是标题行左端的那个「+」。 */
.req-attachment-input {
  display: none;
}

.req-attachment-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  padding-left: 1rem;
}

/*
 * 附件卡片：图片走缩略图、其它文件走「扩展名 + 文件名 + 大小」。
 * 两种形态共用同一个外框，让「一排附件」在视觉上是齐的，
 * 而不是图片一块、文件一块各排各的。
 */
.req-attachment-card {
  position: relative;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  overflow: hidden;
  transition:
    border-color var(--transition-fast),
    box-shadow var(--transition-fast);
}

.req-attachment-card:hover {
  border-color: var(--primary);
  box-shadow: var(--shadow);
}

.req-attachment-main {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.4rem 0.5rem;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
}

.req-attachment-card.is-image {
  width: 8.5rem;
}

.req-attachment-card.is-image .req-attachment-main {
  display: block;
  padding: 0;
  width: 100%;
}

.req-attachment-thumb {
  display: block;
  width: 100%;
  height: 5.2rem;
  object-fit: cover;
  background: var(--surface);
}

/* 图片附件本体缺失（文件被手工删掉）时的占位：比一块空白更可信。 */
.req-attachment-missing {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 5.2rem;
  padding: 0 0.4rem;
  background: var(--surface);
  color: var(--text-faint);
  font-size: 11px;
  text-align: center;
}

.req-attachment-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 2.1rem;
  height: 2.1rem;
  border-radius: var(--radius-sm);
  background: var(--primary-light);
  color: var(--primary-hover);
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.02em;
  text-transform: uppercase;
}

.req-attachment-meta {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  min-width: 0;
  max-width: 12rem;
}

.req-attachment-name {
  overflow: hidden;
  color: var(--text-primary);
  font-size: var(--text-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.req-attachment-size {
  color: var(--text-faint);
  font-size: 11px;
}

/*
 * 移除按钮：常态半透明，hover 卡片时浮到右上角。
 * 直接用字符 `×` 而不是 svg：这个尺寸下 svg 的描边会糊，`×` 反而更利。
 */
.req-attachment-remove {
  position: absolute;
  top: 0.2rem;
  right: 0.2rem;
  width: 1.05rem;
  height: 1.05rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 999px;
  background: rgba(58, 54, 50, 0.55);
  color: #fff;
  font-size: 12px;
  line-height: 1;
  opacity: 0;
  transition: opacity var(--transition-fast);
}

.req-attachment-card:hover .req-attachment-remove,
.req-attachment-remove:focus-visible {
  opacity: 1;
}

.req-attachment-dir {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  margin-left: auto;
  padding: 0.22rem 0.5rem;
  border: 1px solid var(--border-strong);
  border-radius: 0.5rem;
  background: var(--surface-raised);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0;
  text-transform: none;
}

.req-attachment-dir:hover {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.req-attachment-dir svg {
  width: 0.8rem;
  height: 0.8rem;
}

/* 「打开附件位置」靠右：用 margin-left:auto 把它推到标题行最右。 */
.req-section-title .req-attachment-dir {
  margin-left: auto;
}

/* 拖拽落点提示：与文档助手一致，拖到附件区时把虚线框 / 列表点亮。 */
.req-session-empty.is-drag-active,
.req-attachment-list.is-drag-active {
  border-color: var(--primary);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.req-attachment-list.is-drag-active {
  outline: 1px dashed var(--primary);
  outline-offset: 0.25rem;
  border-radius: var(--radius-md);
}

.req-session-empty {
  margin: 0;
  padding: 0.9rem;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-md);
  color: var(--text-faint);
  font-size: var(--text-sm);
  text-align: center;
}

.req-session-group + .req-session-group {
  margin-top: 0.9rem;
}

/* -------------------------------------------------- 区块内容的左侧缩进 */
/*
 * 详情里每个区块是「标题行（标题 + 摘要 + 右上操作按钮）+ 内容」的两层结构。
 * 标题行贴左边线，内容统一内缩一格，让「哪些东西属于这个区块」一眼可辨；
 * 不做缩进时标题与卡片左边缘对齐，视觉上像同一层级的两条列表。
 */
.req-session-group,
.req-doc-list {
  padding-left: 1rem;
}

/*
 * 空态占位框用 margin（而不是 padding）：它内部是居中单行文字，
 * 加 padding-left 会让文字在虚线框里整体偏移、看起来不居中。
 */
.req-detail-body > .req-section > .req-session-empty {
  margin-left: 1rem;
}

.req-session-group-head {
  display: flex;
  align-items: baseline;
  gap: 0.45rem;
  margin-bottom: 0.35rem;
}

.req-session-project {
  color: var(--text-secondary);
  font-size: var(--text-2xs);
  font-weight: 800;
}

.req-session-group-head em {
  color: var(--text-faint);
  font-style: normal;
  font-size: 11px;
}

.req-session-list {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.req-session-card {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.55rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  transition: border-color var(--transition-fast), background var(--transition-fast);
}

.req-session-card.is-clickable {
  cursor: pointer;
}

.req-session-card.is-clickable:hover {
  border-color: var(--primary-ring);
  background: var(--surface-raised);
}

/* 已归档：可见但不可点 —— 用「降饱和 + 虚线边」表达「只读留档」，而不是直接隐藏 */
.req-session-card.is-archived {
  border-style: dashed;
  background: var(--bg-deep);
  color: var(--text-faint);
  cursor: not-allowed;
}

.req-session-card.is-missing {
  border-color: rgba(199, 91, 91, 0.28);
  background: rgba(199, 91, 91, 0.06);
  cursor: not-allowed;
}

.req-session-card-main {
  flex: 1;
  min-width: 0;
}

.req-session-title {
  display: block;
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 700;
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.req-session-card.is-archived .req-session-title {
  color: var(--text-muted);
}

.req-session-card.is-missing .req-session-title {
  color: var(--danger);
}

.req-session-sub {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin-top: 0.1rem;
  color: var(--text-faint);
  font-size: 11px;
}

.req-badge {
  padding: 0.02rem 0.3rem;
  border-radius: 0.28rem;
  font-weight: 700;
}

.req-badge.is-archived {
  background: rgba(133, 124, 114, 0.18);
  color: var(--text-muted);
}

.req-badge.is-missing {
  background: rgba(199, 91, 91, 0.16);
  color: var(--danger);
}

/* 关联文档卡片上的空间名（与「已删除」徽标并列的一行小字） */
.req-doc-space {
  max-width: 12rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--primary-hover);
  font-weight: 700;
}

.req-session-unbind {
  flex: 0 0 auto;
  padding: 0.2rem 0.45rem;
  border: 1px solid transparent;
  border-radius: 0.4rem;
  background: transparent;
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 700;
  opacity: 0;
  transition: opacity var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast);
}

.req-session-card:hover .req-session-unbind,
.req-session-unbind:focus-visible {
  opacity: 1;
}

.req-session-unbind:hover {
  border-color: rgba(199, 91, 91, 0.4);
  color: var(--danger);
}

@media (max-width: 940px) {
  .req-list-pane {
    flex-basis: 280px;
  }
}
</style>
