<script setup lang="ts">
/**
 * 「重要数据」面板。
 *
 * 左侧是数据清单（新建 / 搜索 / 选中），右侧用 MonacoEditor 渲染当前这条数据的正文：
 *  - `json` 类型按 JSON 高亮，保存前校验格式；
 *  - `code` 类型可选语言（TypeScript / Python / Shell …），按所选语言高亮。
 *
 * 数据本身存在主进程的 SQLite（`agents/sql-DB/data-records.sqlite`）；
 * 模型侧通过 `read_data_record` 工具按名字取用（系统提示里只放目录，不放正文）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import MonacoEditor from "monaco-editor-vue3";
import { editor as monacoEditorApi } from "monaco-editor";
import { bridge } from "@/bridge";
import { useToast } from "@/composables/useToast";
import {
  DATA_RECORD_CODE_LANGUAGES,
  DEFAULT_DATA_RECORD_LANGUAGE,
  validateDataRecordJson,
  type DataRecord,
  type DataRecordKind,
} from "@shared/agents/data-records";

type MonacoTextModel = Parameters<typeof monacoEditorApi.setModelLanguage>[0];

/**
 * Monaco 底层 editor 实例的最小接口。
 * 只有 editorDidMount 拿得到真身（monaco-editor-vue3 没有 expose editor），
 * 语言切换必须走这个实例（与 ProjectCodeEditor 一致）。
 */
type MonacoRawEditor = {
  getModel?: () => MonacoTextModel | null;
  layout?: () => void;
};

const { t } = useI18n({ useScope: "global" });
const toast = useToast();

const records = ref<DataRecord[]>([]);
const activeRecordId = ref("");
const search = ref("");
const loading = ref(false);
const saving = ref(false);
const deleting = ref(false);
const error = ref("");
/**
 * `home` 是模块的默认落地页：不预选任何记录。
 *
 * 之前一进面板就 `records[0]` 直接进编辑态，看起来像「第一条被选中了」，
 * 而且右侧立刻挂上 Monaco（一条几千字的代码片段会先渲染一遍）。
 * 现在默认给人一张总览页，说明这块数据是干什么的、有多少条，
 * 用户点左侧某一条或「新建数据」才进编辑态。
 */
const editorMode = ref<"home" | "create" | "edit">("home");

const draftName = ref("");
const draftKind = ref<DataRecordKind>("json");
const draftLanguage = ref(DEFAULT_DATA_RECORD_LANGUAGE);
const draftDescription = ref("");
const draftContent = ref("");

const savedName = ref("");
const savedKind = ref<DataRecordKind>("json");
const savedLanguage = ref(DEFAULT_DATA_RECORD_LANGUAGE);
const savedDescription = ref("");
const savedContent = ref("");

/**
 * Monaco 实例**不能**放进响应式 ref。
 *
 * 用 `ref(rawEditor)` 时 Vue 会把整个编辑器对象图（model / tokenizer / bracketPairsTree…）
 * 深度代理成 Proxy；`applyModelLanguage` 在 watch 副作用里调用代理方法，
 * 读到的每个内部属性都变成这个 watch 的依赖 —— `setModelLanguage` 一改语言，
 * `bracketPairsImpl.canBuildAST` 里的 `textModel.getValueLength()` 又触发同一个副作用，
 * 于是 getter 里反复 `track` / `createReactiveObject`，主线程彻底锁死（点「代码片段」即卡死）。
 * 因此这里用普通变量持有实例：它只是命令式句柄，不需要参与渲染。
 *
 * 注意：这里**必须**是 `let`，不能写成 `ref(...)` / `shallowRef(...)`。
 * 之前误写成 `ref` 时，点「代码片段」切语言会立刻把渲染进程主线程锁死
 * （`setModelLanguage` → model 内部读取 → 再次触发同一个 watch 副作用）。
 * `let` 声明不会进入 setup 的响应式作用域，Vue 也就不会给它套代理。
 */
let rawEditor: MonacoRawEditor | null = null;

/**
 * 编辑器 options 必须是稳定引用。
 * 模板里内联对象字面量每次渲染都是新引用，会让 monaco-editor-vue3 反复 updateOptions。
 */
const EDITOR_OPTIONS: Record<string, unknown> = {
  minimap: { enabled: false },
  fontSize: 13,
  wordWrap: "on",
  automaticLayout: true,
  tabSize: 2,
  readOnly: false,
  scrollBeyondLastLine: false,
  smoothScrolling: true,
  renderLineHighlight: "line",
  padding: { top: 8, bottom: 8 },
  scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
};

const filteredRecords = computed(() => {
  const query = search.value.trim().toLocaleLowerCase();
  if (!query) return records.value;
  return records.value.filter((record) =>
    `${record.name} ${record.description} ${record.content}`
      .toLocaleLowerCase()
      .includes(query),
  );
});

const activeRecord = computed(
  () => records.value.find((record) => record.id === activeRecordId.value) ?? null,
);

/** 首页统计：JSON 与代码片段各有多少条 */
const jsonCount = computed(
  () => records.value.filter((record) => record.kind === "json").length,
);
const codeCount = computed(
  () => records.value.filter((record) => record.kind === "code").length,
);

/** 当前编辑器语言：json 类型恒为 json，code 类型取用户所选 */
const editorLanguage = computed(() =>
  draftKind.value === "json" ? "json" : draftLanguage.value || "plaintext",
);

/** JSON 类型下的格式错误（实时提示，保存时也会再拦一次） */
const jsonError = computed(() =>
  draftKind.value === "json" && draftContent.value.trim()
    ? validateDataRecordJson(draftContent.value)
    : null,
);

const hasChanges = computed(
  () =>
    draftName.value !== savedName.value ||
    draftKind.value !== savedKind.value ||
    draftLanguage.value !== savedLanguage.value ||
    draftDescription.value !== savedDescription.value ||
    draftContent.value !== savedContent.value,
);

const canSave = computed(
  () =>
    Boolean(draftName.value.trim()) &&
    Boolean(draftContent.value.trim()) &&
    !jsonError.value &&
    !saving.value,
);

function languageLabel(record: DataRecord) {
  if (record.kind === "json") return "JSON";
  return (
    DATA_RECORD_CODE_LANGUAGES.find((item) => item.id === record.language)?.label ??
    record.language ??
    t("agent.dataRecordKindCode")
  );
}

function applyRecord(record: DataRecord) {
  editorMode.value = "edit";
  activeRecordId.value = record.id;
  draftName.value = record.name;
  draftKind.value = record.kind;
  draftLanguage.value = record.language || DEFAULT_DATA_RECORD_LANGUAGE;
  draftDescription.value = record.description;
  draftContent.value = record.content;
  savedName.value = draftName.value;
  savedKind.value = draftKind.value;
  savedLanguage.value = draftLanguage.value;
  savedDescription.value = draftDescription.value;
  savedContent.value = draftContent.value;
  error.value = "";
}

async function loadRecords(preferredId = activeRecordId.value) {
  loading.value = true;
  error.value = "";
  try {
    records.value = await bridge.agent.listDataRecords();
    // 只在调用方**明确要求**某条记录时才进编辑态（新建/保存后的回填）：
    // 首次进入或删掉当前记录后退回首页，不再默认把第一条塞进编辑器。
    const target = preferredId
      ? records.value.find((record) => record.id === preferredId)
      : undefined;
    if (target) {
      applyRecord(target);
    } else {
      startHome();
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    loading.value = false;
  }
}

/**
 * 回到默认首页：清空选中与草稿，右侧换成总览卡片。
 * 草稿也一并清掉，避免「首页已经显示没有选中，但点保存还会存上一份草稿」的错觉。
 */
function startHome() {
  editorMode.value = "home";
  activeRecordId.value = "";
  draftName.value = "";
  draftKind.value = "json";
  draftLanguage.value = DEFAULT_DATA_RECORD_LANGUAGE;
  draftDescription.value = "";
  draftContent.value = "";
  savedName.value = "";
  savedKind.value = "json";
  savedLanguage.value = DEFAULT_DATA_RECORD_LANGUAGE;
  savedDescription.value = "";
  savedContent.value = "";
  error.value = "";
}

function startCreate() {
  editorMode.value = "create";
  activeRecordId.value = "";
  draftName.value = "";
  draftKind.value = "json";
  draftLanguage.value = DEFAULT_DATA_RECORD_LANGUAGE;
  draftDescription.value = "";
  // 正文从空白开始：预填的 JSON 骨架反而要先删掉，且未写完时 jsonError 会一直挂着。
  draftContent.value = "";
  savedName.value = "";
  savedKind.value = "json";
  savedLanguage.value = DEFAULT_DATA_RECORD_LANGUAGE;
  savedDescription.value = "";
  savedContent.value = "";
  error.value = "";
}

function resetDraft() {
  if (editorMode.value === "create") {
    startCreate();
    return;
  }
  const record = activeRecord.value;
  if (record) applyRecord(record);
}

function switchKind(kind: DataRecordKind) {
  if (draftKind.value === kind) return;
  draftKind.value = kind;
  if (kind === "json") {
    // 从代码切到 JSON：内容原样保留，交给 jsonError 提示是否合法，
    // 不自动改写用户写下的东西。
    draftLanguage.value = "json";
  } else if (draftLanguage.value === "json") {
    draftLanguage.value = DEFAULT_DATA_RECORD_LANGUAGE;
  }
}

async function saveRecord() {
  if (!canSave.value) return;
  const wasCreate = editorMode.value === "create";
  saving.value = true;
  error.value = "";
  try {
    const draft = {
      name: draftName.value.trim(),
      kind: draftKind.value,
      language: draftKind.value === "json" ? "json" : draftLanguage.value,
      description: draftDescription.value,
      content: draftContent.value,
    };
    const saved = wasCreate
      ? await bridge.agent.createDataRecord(draft)
      : await bridge.agent.updateDataRecord(activeRecordId.value, draft);
    await loadRecords(saved.id);
    toast.show(
      t(wasCreate ? "agent.dataRecordCreated" : "agent.dataRecordSaved"),
      "success",
    );
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    saving.value = false;
  }
}

async function removeRecord() {
  const record = activeRecord.value;
  if (!record || deleting.value) return;
  if (!window.confirm(t("agent.dataRecordDeleteConfirm", { name: record.name })))
    return;
  deleting.value = true;
  error.value = "";
  try {
    await bridge.agent.deleteDataRecord(record.id);
    toast.show(t("agent.dataRecordDeleted"), "success");
    activeRecordId.value = "";
    await loadRecords("");
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    deleting.value = false;
  }
}

/**
 * 切换记录 / 切换类型后，Monaco 的 model 语言不会跟着 :language 变
 * （monaco-editor-vue3 只监听 value 与 options），这里在拿到底层实例后手动设置。
 */
function applyModelLanguage(language: string) {
  const model = rawEditor?.getModel?.();
  if (!model) return;
  if (model.getLanguageId() === language) return;
  monacoEditorApi.setModelLanguage(model, language);
}

function onEditorDidMount(editor: MonacoRawEditor) {
  rawEditor = editor;
  applyModelLanguage(editorLanguage.value);
}

watch(editorLanguage, async (language) => {
  await nextTick();
  applyModelLanguage(language);
});

/**
 * 面板卸载（关弹窗 / 切到别的 tab）后 Monaco 实例已被销毁，
 * 这里同步清掉句柄：否则仍挂着的语言 watch 会拿着失效实例去 `getModel()`。
 */
onBeforeUnmount(() => {
  rawEditor = null;
});

onMounted(() => void loadRecords());
</script>

<template>
  <section class="data-record-manager">
    <div v-if="error" class="data-record-error">{{ error }}</div>
    <div class="data-record-layout">
      <aside class="data-record-list-panel">
        <button type="button" class="data-record-add" @click="startCreate">
          <span aria-hidden="true">＋</span> {{ t("agent.dataRecordAdd") }}
        </button>
        <label class="data-record-search">
          <span aria-hidden="true">⌕</span>
          <input
            v-model="search"
            type="search"
            :placeholder="t('agent.dataRecordSearch')"
          />
        </label>
        <div v-if="loading" class="data-record-list-state">
          {{ t("agent.dataRecordLoading") }}
        </div>
        <div v-else class="data-record-list">
          <!-- 默认首页入口：点进某条记录后还能回到总览，不必靠删除记录退回 -->
          <button
            type="button"
            class="data-record-list-item data-record-list-item--home"
            :class="{ active: editorMode === 'home' }"
            @click="startHome"
          >
            <span class="data-record-list-icon home" aria-hidden="true">▤</span>
            <span class="data-record-list-copy">
              <strong>{{ t("agent.dataRecordHomeNav") }}</strong>
              <small>{{ records.length }} {{ t("agent.dataRecordHomeStatTotal") }}</small>
            </span>
          </button>
          <button
            v-for="record in filteredRecords"
            :key="record.id"
            type="button"
            class="data-record-list-item"
            :class="{ active: record.id === activeRecordId && editorMode === 'edit' }"
            @click="applyRecord(record)"
          >
            <span class="data-record-list-icon" :class="record.kind">
              {{ record.kind === "json" ? "{}" : "//" }}
            </span>
            <span class="data-record-list-copy">
              <strong>{{ record.name }}</strong>
              <small>{{ languageLabel(record) }}</small>
            </span>
          </button>
          <div v-if="!filteredRecords.length" class="data-record-list-state">
            {{ t("agent.dataRecordEmpty") }}
          </div>
        </div>
      </aside>

      <div class="data-record-editor">
        <!-- 默认首页：没有任何记录被选中时显示总览，而不是硬塞第一条进编辑器 -->
        <template v-if="editorMode === 'home'">
          <header class="data-record-editor-head">
            <div>
              <span>{{ t("agent.dataRecordHomeKicker") }}</span>
              <h3>{{ t("agent.dataRecordHomeTitle") }}</h3>
            </div>
            <div class="data-record-editor-actions">
              <button type="button" class="primary" @click="startCreate">
                <span aria-hidden="true">＋</span> {{ t("agent.dataRecordAdd") }}
              </button>
            </div>
          </header>

          <div class="data-record-home">
            <p class="data-record-home-desc">
              {{ t("agent.dataRecordHomeDesc") }}
            </p>

            <div class="data-record-home-stats">
              <div class="data-record-home-stat">
                <strong>{{ records.length }}</strong>
                <span>{{ t("agent.dataRecordHomeStatTotal") }}</span>
              </div>
              <div class="data-record-home-stat">
                <strong>{{ jsonCount }}</strong>
                <span>JSON</span>
              </div>
              <div class="data-record-home-stat">
                <strong>{{ codeCount }}</strong>
                <span>{{ t("agent.dataRecordKindCode") }}</span>
              </div>
            </div>

            <div v-if="records.length" class="data-record-home-recent">
              <span class="data-record-home-recent-title">
                {{ t("agent.dataRecordHomeRecent") }}
              </span>
              <div class="data-record-home-recent-list">
                <button
                  v-for="record in records.slice(0, 6)"
                  :key="record.id"
                  type="button"
                  class="data-record-home-recent-item"
                  @click="applyRecord(record)"
                >
                  <span class="data-record-list-icon" :class="record.kind">
                    {{ record.kind === "json" ? "{}" : "//" }}
                  </span>
                  <span class="data-record-list-copy">
                    <strong>{{ record.name }}</strong>
                    <small>{{ languageLabel(record) }}</small>
                  </span>
                </button>
              </div>
            </div>
            <p v-else class="data-record-home-empty">
              {{ t("agent.dataRecordEmpty") }}
            </p>

            <ul class="data-record-home-tips">
              <li>{{ t("agent.dataRecordHomeTipCatalog") }}</li>
              <li>{{ t("agent.dataRecordHomeTipPick") }}</li>
              <li>{{ t("agent.dataRecordHomeTipJson") }}</li>
            </ul>
          </div>
        </template>

        <template v-else>
          <header class="data-record-editor-head">
            <div>
              <span>{{
                t(
                  editorMode === "create"
                    ? "agent.dataRecordNewKicker"
                    : "agent.dataRecordEditKicker",
                )
              }}</span>
              <h3>
                {{
                  t(
                    editorMode === "create"
                      ? "agent.dataRecordAdd"
                      : "agent.dataRecordEdit",
                  )
                }}
              </h3>
            </div>
            <div class="data-record-editor-actions">
              <button
                type="button"
                :disabled="!hasChanges || saving"
                @click="resetDraft"
              >
                {{ t("agent.dataRecordReset") }}
              </button>
              <button
                v-if="editorMode === 'edit'"
                type="button"
                class="danger"
                :disabled="deleting"
                @click="removeRecord"
              >
                {{ deleting ? t("agent.dataRecordDeleting") : t("common.delete") }}
              </button>
              <button type="button" class="primary" :disabled="!canSave" @click="saveRecord">
                {{
                  saving
                    ? t("agent.dataRecordSaving")
                    : t(
                        editorMode === "create"
                          ? "agent.dataRecordCreate"
                          : "agent.dataRecordSave",
                      )
                }}
              </button>
            </div>
          </header>

          <div class="data-record-meta">
            <label class="data-record-field data-record-field-name">
              <span>{{ t("agent.dataRecordName") }}</span>
              <input
                v-model="draftName"
                type="text"
                maxlength="80"
                :placeholder="t('agent.dataRecordNamePlaceholder')"
              />
            </label>
            <div class="data-record-field data-record-field-kind">
              <span>{{ t("agent.dataRecordKind") }}</span>
              <!-- 新建时可选类型；已保存的记录只读展示当前类型，避免改类型把正文和已有的调用语义弄坏 -->
              <div v-if="editorMode === 'create'" class="data-record-kind-switch">
                <button
                  type="button"
                  :class="{ active: draftKind === 'json' }"
                  @click="switchKind('json')"
                >
                  JSON
                </button>
                <button
                  type="button"
                  :class="{ active: draftKind === 'code' }"
                  @click="switchKind('code')"
                >
                  {{ t("agent.dataRecordKindCode") }}
                </button>
              </div>
              <div v-else class="data-record-kind-static">
                <span class="data-record-list-icon" :class="draftKind" aria-hidden="true">
                  {{ draftKind === "json" ? "{}" : "//" }}
                </span>
                <strong>
                  {{ draftKind === "json" ? "JSON" : t("agent.dataRecordKindCode") }}
                </strong>
              </div>
            </div>
            <label
              v-if="draftKind === 'code'"
              class="data-record-field data-record-field-lang"
            >
              <span>{{ t("agent.dataRecordLanguage") }}</span>
              <select v-model="draftLanguage">
                <option
                  v-for="item in DATA_RECORD_CODE_LANGUAGES"
                  :key="item.id"
                  :value="item.id"
                >
                  {{ item.label }}
                </option>
              </select>
            </label>
          </div>

          <label class="data-record-field">
            <span>{{ t("agent.dataRecordDescription") }}</span>
            <input
              v-model="draftDescription"
              type="text"
              maxlength="200"
              :placeholder="t('agent.dataRecordDescriptionPlaceholder')"
            />
          </label>

          <div class="data-record-content">
            <div class="data-record-content-head">
              <span>{{ t("agent.dataRecordContent") }}</span>
              <span v-if="jsonError" class="data-record-json-error">
                {{ t("agent.dataRecordJsonInvalid", { message: jsonError }) }}
              </span>
            </div>
            <div class="data-record-monaco">
              <MonacoEditor
                :value="draftContent"
                width="100%"
                height="100%"
                :language="editorLanguage"
                theme="vs"
                :options="EDITOR_OPTIONS"
                @change="draftContent = $event"
                @editor-did-mount="onEditorDidMount"
              />
            </div>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.data-record-manager {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
}

.data-record-error {
  margin-bottom: 0.7rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid rgba(199, 91, 91, 0.25);
  border-radius: 8px;
  background: var(--danger-light);
  color: var(--danger);
  font-size: 13px;
}

.data-record-layout {
  display: grid;
  grid-template-columns: 230px minmax(0, 1fr);
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.data-record-list-panel {
  display: flex;
  min-height: 0;
  flex-direction: column;
  gap: 0.55rem;
  padding: 0.15rem 1rem 0.15rem 0.1rem;
  border-right: 1px solid var(--border);
}

.data-record-add {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  width: 100%;
  padding: 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.32);
  border-radius: 9px;
  background: var(--surface-raised);
  color: var(--text-heading);
  font-size: 13px;
  font-weight: 700;
  box-shadow: var(--shadow-raised-sm);
}

.data-record-add span {
  color: var(--primary);
  font-size: 16px;
}

.data-record-search {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.48rem 0.6rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-deep);
  color: var(--text-faint);
}

.data-record-search input {
  width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
}

.data-record-list {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 0.35rem;
  overflow-y: auto;
}

.data-record-list-item {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  width: 100%;
  padding: 0.58rem;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  text-align: left;
  box-shadow: none;
}

.data-record-list-item:hover,
.data-record-list-item.active {
  border-color: rgba(184, 149, 106, 0.28);
  background: var(--primary-light);
  transform: none;
  box-shadow: var(--shadow-inset-sm);
}

.data-record-list-icon {
  display: grid;
  width: 2rem;
  height: 2rem;
  flex: 0 0 auto;
  place-items: center;
  border-radius: 7px;
  background: rgba(184, 149, 106, 0.14);
  color: var(--primary-hover);
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 900;
}

.data-record-list-icon.code {
  background: rgba(77, 125, 99, 0.12);
  color: #3f6f59;
}

/* 首页条目：视觉上略轻，避免和真实数据抢注意力 */
.data-record-list-item--home {
  margin-bottom: 0.15rem;
}

.data-record-list-icon.home {
  background: transparent;
  border: 1px solid var(--border);
  color: var(--text-faint);
  font-size: 12px;
}

.data-record-list-copy {
  flex: 1;
  min-width: 0;
}

.data-record-list-copy strong,
.data-record-list-copy small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.data-record-list-copy strong {
  color: var(--text-secondary);
  font-size: 13px;
}

.data-record-list-copy small {
  margin-top: 0.18rem;
  color: var(--text-faint);
  font-size: 10.5px;
}

.data-record-list-state {
  padding: 1.2rem 0.5rem;
  color: var(--text-muted);
  font-size: 12px;
  text-align: center;
}

/* ---------------------------------------------------------------------------
   默认首页（未选中任何记录时的总览）
   --------------------------------------------------------------------------- */
.data-record-home {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 1.1rem;
  overflow-y: auto;
  padding-right: 0.3rem;
}

.data-record-home-desc {
  margin: 0;
  color: var(--text-secondary);
  font-size: 13px;
  line-height: 1.75;
}

.data-record-home-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.7rem;
}

.data-record-home-stat {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 0.25rem;
  padding: 0.85rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-deep);
  box-shadow: var(--shadow-inset-sm);
}

.data-record-home-stat strong {
  color: var(--text-heading);
  font-family: var(--font-mono);
  font-size: 20px;
  font-weight: 800;
  line-height: 1.1;
}

.data-record-home-stat span {
  color: var(--text-faint);
  font-size: 11.5px;
  font-weight: 600;
}

.data-record-home-recent {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.data-record-home-recent-title {
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 700;
}

.data-record-home-recent-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.45rem;
}

.data-record-home-recent-item {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  min-width: 0;
  padding: 0.55rem 0.6rem;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: transparent;
  text-align: left;
  box-shadow: none;
}

.data-record-home-recent-item:hover {
  border-color: rgba(184, 149, 106, 0.28);
  background: var(--primary-light);
  transform: none;
  box-shadow: var(--shadow-inset-sm);
}

.data-record-home-tips {
  margin: 0;
  padding-left: 1.15rem;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.9;
}

.data-record-home-empty {
  margin: 0;
  padding: 1.4rem 0.9rem;
  border: 1px dashed var(--border);
  border-radius: 10px;
  color: var(--text-muted);
  font-size: 12.5px;
  text-align: center;
}

.data-record-home-tips li::marker {
  color: var(--primary-hover);
}

.data-record-editor {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  gap: 0.6rem;
  padding-left: 1.05rem;
}

.data-record-editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.data-record-editor-head span {
  color: var(--primary-hover);
  font-size: 10px;
  font-weight: 900;
  letter-spacing: 0.12em;
}

/* 头部按钮里的图标「＋」不该继承 kicker 的小字号 / 字距 */
.data-record-editor-head .data-record-editor-actions span {
  color: inherit;
  font-size: inherit;
  font-weight: inherit;
  letter-spacing: normal;
}

.data-record-editor-head h3 {
  margin: 0.1rem 0 0;
  color: var(--text-heading);
  font-size: 16px;
}

.data-record-editor-actions {
  display: flex;
  gap: 0.4rem;
}

.data-record-editor-actions button {
  padding: 0.45rem 0.7rem;
  font-size: 12px;
}

.data-record-editor-actions .primary {
  border-color: var(--primary-hover);
  background: var(--primary);
  color: #fff;
}

.data-record-editor-actions .danger {
  border-color: rgba(199, 91, 91, 0.28);
  background: var(--danger-light);
  color: var(--danger);
}

.data-record-meta {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  gap: 0.7rem;
}

.data-record-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 0.35rem;
}

.data-record-field > span,
.data-record-content-head > span {
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 700;
}

.data-record-field input,
.data-record-field select {
  padding: 0.5rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  outline: 0;
  background: var(--bg-deep);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  box-shadow: var(--shadow-inset-sm);
}

.data-record-field input:focus,
.data-record-field select:focus {
  border-color: rgba(184, 149, 106, 0.55);
  box-shadow: var(--shadow-inset-sm), 0 0 0 2px rgba(184, 149, 106, 0.1);
}

.data-record-kind-switch {
  display: flex;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-deep);
}

.data-record-kind-switch button {
  padding: 0.38rem 0.7rem;
  border: 0;
  border-radius: 6px;
  background: transparent;
  box-shadow: none;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 700;
}

.data-record-kind-switch button:hover {
  transform: none;
  box-shadow: none;
}

.data-record-kind-switch button.active {
  background: var(--surface-raised);
  color: var(--text-heading);
  box-shadow: var(--shadow-inset-sm);
}

/* 编辑态：类型只读展示，尺寸对齐上面的输入框 / 切换器高度 */
.data-record-kind-static {
  display: flex;
  min-height: 34px;
  align-items: center;
  gap: 0.45rem;
  padding: 0.25rem 0.6rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-deep);
  box-shadow: var(--shadow-inset-sm);
}

.data-record-kind-static .data-record-list-icon {
  width: 1.35rem;
  height: 1.35rem;
  border-radius: 5px;
  font-size: 9px;
}

.data-record-kind-static strong {
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 700;
}

.data-record-content {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 0.35rem;
}

.data-record-content-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.6rem;
}

.data-record-json-error {
  overflow: hidden;
  color: var(--danger);
  font-size: 11px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.data-record-monaco {
  min-height: 0;
  flex: 1;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-deep);
}

.data-record-monaco:focus-within {
  border-color: rgba(184, 149, 106, 0.55);
  box-shadow: 0 0 0 2px rgba(184, 149, 106, 0.1);
}

:deep(.monaco-editor .view-line),
:deep(.monaco-editor textarea) {
  font-family: var(--font-mono) !important;
}

@media (max-width: 980px) {
  .data-record-layout {
    grid-template-columns: 190px minmax(0, 1fr);
  }

  .data-record-meta {
    grid-template-columns: minmax(0, 1fr) auto;
  }
}
</style>
