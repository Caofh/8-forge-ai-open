<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { repositoryNameFromUrl } from "@shared/agents/clone-url";
import { normalizeDirPath, parentDirPath, resolveFinalTargetPath } from "@/utils/project-path";

/** 「添加项目」弹窗的两种来源：本地已有文件夹 / 从远程地址克隆 */
type AddProjectTab = "local" | "clone";

const props = defineProps<{
  showAddProject: boolean;
  addProjectTab: AddProjectTab;
  newProjectName: string;
  newProjectRoot: string;
  newCloneUrl: string;
  newCloneTargetDir: string;
  /**
   * 用户重新指定后的「项目最终文件夹完整路径」（含最后一级项目文件夹名）。
   * 为空时按 newCloneTargetDir + 仓库名推导。
   */
  newCloneTargetPath: string;
  /** 克隆目标目录已存在且非空：需要让用户重新指定一个目标项目文件夹 */
  cloneTargetConflict: boolean;
  addProjectBusy: boolean;
  addProjectError: string;
  pendingDeleteProjectId: string | null;
  pendingDeleteProjectName: string;
  pendingDeleteSessionId: string | null;
  pendingDeleteSessionTitle: string;
  pendingClearSessionHistory: boolean;
  pendingDeleteMessageId: string | null;
  pendingDeleteMessageRole: "" | "user" | "assistant" | "system";
  pendingDeleteProjectSideTabId: string | null;
  pendingDeleteProjectSideTabTitle: string;
  /** 批量删除侧栏标签（右键「删除右侧 / 其他所有」）需要的数量与跳过数 */
  pendingDeleteProjectSideTabsCount: number;
  pendingDeleteProjectSideTabsSkippedCount: number;
}>();

const emit = defineEmits<{
  "cancel-add-project": [];
  "confirm-add-project": [];
  "confirm-clone-project": [];
  "pick-folder": [];
  "pick-clone-target": [];
  "pick-clone-target-path": [];
  "update:addProjectTab": [value: AddProjectTab];
  "cancel-delete-project": [];
  "confirm-delete-project": [];
  "cancel-delete-session": [];
  "confirm-delete-session": [];
  "cancel-clear-session-history": [];
  "confirm-clear-session-history": [];
  "cancel-delete-message": [];
  "confirm-delete-message": [];
  "cancel-delete-project-side-tab": [];
  "confirm-delete-project-side-tab": [];
  "cancel-delete-project-side-tabs": [];
  "confirm-delete-project-side-tabs": [];
  "update:newProjectName": [value: string];
  "update:newProjectRoot": [value: string];
  "update:newCloneUrl": [value: string];
  "update:newCloneTargetDir": [value: string];
  "update:newCloneTargetPath": [value: string];
}>();

const { t } = useI18n({ useScope: "global" });

/** 用户是否手动改过「项目名称」；改过之后自动识别到的仓库名不再覆盖它。 */
const nameTouchedByUser = ref(false);

const projectNameModel = computed({
  get: () => props.newProjectName,
  set: (value: string) => {
    // 只有真正在输入框里敲过名字才标记为「用户指定」，此后的自动识别不再覆盖它。
    nameTouchedByUser.value = true;
    emit("update:newProjectName", value);
  },
});

const projectRootModel = computed({
  get: () => props.newProjectRoot,
  set: (value: string) => emit("update:newProjectRoot", value),
});

const cloneUrlModel = computed({
  get: () => props.newCloneUrl,
  set: (value: string) => emit("update:newCloneUrl", value),
});

/** 仓库名（拿不到时为空串） */
const cloneRepoName = computed(() => repositoryNameFromUrl(props.newCloneUrl));

/** 用户是否动过下方「重新指定目标项目文件夹」输入框 */
const repickDirty = ref(false);

/**
 * 项目最终的文件夹完整路径（含最后一级项目文件夹名）：
 * 重新指定过就用它（只填文件夹名时按上一级目录补全），否则按「克隆目标路径 / 仓库名」推导。
 */
const cloneResolvedTargetPath = computed(() =>
  resolveFinalTargetPath(
    props.newCloneTargetDir,
    props.newCloneTargetPath,
    cloneRepoName.value,
  ),
);

/**
 * 输入过程中的「上一级目录」：
 * 末尾带分隔符时说明用户当前正在这一层里输入，这一层本身就是上一级；
 * 否则按字符取父目录。这样边打字边联动时上方路径不会来回跳。
 */
function upperDirOf(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/[/\\]$/.test(trimmed)) return normalizeDirPath(trimmed);
  return parentDirPath(trimmed) || "";
}

/**
 * 上方「克隆目标路径」= 最终路径的上一级目录。
 * 用户重新指定过最终文件夹后，这里跟着显示它的上一级，
 * 因此上下两个输入框始终描述同一件事（同一个最终落点）。
 */
const cloneTargetModel = computed({
  get: () => {
    const explicit = props.newCloneTargetPath.trim();
    if (!explicit) return props.newCloneTargetDir;
    return upperDirOf(explicit) || props.newCloneTargetDir;
  },
  set: (value: string) => {
    // 用户直接改上一级目录：之前自定义的最终文件夹名不再适用，交回「父目录 + 仓库名」推导。
    if (props.newCloneTargetPath) emit("update:newCloneTargetPath", "");
    repickDirty.value = false;
    emit("update:newCloneTargetDir", value);
  },
});

/**
 * 目标已存在且非空时，弹窗下方追加的「重新指定目标项目文件夹」输入框。
 * 这里填的是**项目最终的文件夹完整路径**（含最后一级文件夹名），
 * 不是上一级目录 —— 仓库会直接克隆到这个文件夹里。
 */
const cloneTargetRepickModel = computed({
  // 用户动过这个输入框后，就直接回显他输入的原文（哪怕清空了也不回填推导值，
  // 否则删到一半路径会被「弹」回来、光标被打到末尾）；没动过时回显推导出的完整落点。
  get: () =>
    repickDirty.value ? props.newCloneTargetPath : cloneResolvedTargetPath.value,
  set: (value: string) => {
    repickDirty.value = true;
    emit("update:newCloneTargetPath", value);
    // 上一级目录同步跟着走，保证上方「克隆目标路径」与「将克隆到」预览一起更新。
    const parent = upperDirOf(value);
    if (parent) emit("update:newCloneTargetDir", parent);
  },
});

/** 克隆的最终落点：实时预览给用户确认 */
const clonePreviewPath = computed(() => cloneResolvedTargetPath.value);

/** 用户是否重新指定过最终的项目文件夹（此时上方路径只是它的上一级目录） */
const hasCustomClonePath = computed(() => Boolean(props.newCloneTargetPath.trim()));

const addProjectTabModel = computed({
  get: () => props.addProjectTab,
  set: (value: AddProjectTab) => emit("update:addProjectTab", value),
});

/**
 * tab 内容区的高度缓动。
 * 两种 tab 的字段数量不同（克隆多出 URL / 目标目录 / 预览），直接切换会让弹窗高度瞬间跳变。
 * 做法：切换时先把容器高度钉在旧值（px），DOM 更新后过渡到新内容高度，动画结束再释放回 auto。
 */
const TAB_BODY_DURATION = 300;

const tabBodyEl = ref<HTMLElement | null>(null);
const tabBodyInnerEl = ref<HTMLElement | null>(null);
/** 非 null 时表示高度被显式锁定为像素值，用于触发 CSS height 过渡 */
const tabBodyHeight = ref<number | null>(null);
let tabBodyReleaseTimer: number | null = null;

const tabBodyStyle = computed(() =>
  tabBodyHeight.value === null ? undefined : { height: `${tabBodyHeight.value}px` },
);

const clearTabBodyReleaseTimer = () => {
  if (tabBodyReleaseTimer !== null) {
    window.clearTimeout(tabBodyReleaseTimer);
    tabBodyReleaseTimer = null;
  }
};

/** 恢复为 auto 高度（弹窗打开时重置，避免沿用上次的像素锁定） */
const resetTabBodyHeight = () => {
  clearTabBodyReleaseTimer();
  tabBodyHeight.value = null;
};

watch(
  () => props.addProjectTab,
  async () => {
    const el = tabBodyEl.value;
    if (!el) return;
    clearTabBodyReleaseTimer();
    // 切换前的真实高度（pre-flush 阶段 DOM 尚未更新，读到的是旧高度）
    const from = el.offsetHeight;
    tabBodyHeight.value = from;
    await nextTick();
    const inner = tabBodyInnerEl.value;
    if (!inner) {
      tabBodyHeight.value = null;
      return;
    }
    // 量内层获得内容自然高度；这次量测同时强制布局刷新，
    // 让浏览器把 frompx 记为「变化前样式」，随后的 px→px 才会走过渡。
    const to = inner.offsetHeight;
    if (!to || to === from) {
      tabBodyHeight.value = null;
      return;
    }
    tabBodyHeight.value = to;
    tabBodyReleaseTimer = window.setTimeout(() => {
      tabBodyReleaseTimer = null;
      // 释放为 auto，后续内容变化（如预览出现/消失）不再受固定高度限制
      tabBodyHeight.value = null;
    }, TAB_BODY_DURATION + 60);
  },
);

/**
 * 粘贴 / 输入远程地址后自动识别仓库名并回填「项目名称」。
 * 只要用户没手动改过名称，就始终跟随地址联动。
 */
watch(
  () => props.newCloneUrl,
  (url) => {
    if (nameTouchedByUser.value) return;
    const derived = repositoryNameFromUrl(url);
    if (derived === props.newProjectName) return;
    emit("update:newProjectName", derived);
  },
);

// 每次打开弹窗重置标记，避免复用上一次会话的输入状态。
watch(
  () => props.showAddProject,
  (show) => {
    if (show) {
      nameTouchedByUser.value = false;
      repickDirty.value = false;
      resetTabBodyHeight();
    }
  },
);

/**
 * 冲突首次出现时把「重新指定」输入框恢复成推导值（当前最终落点），
 * 让用户直接在这条路径上改写，而不是继承上一次的残留输入。
 */
watch(
  () => props.cloneTargetConflict,
  (conflict) => {
    if (conflict) repickDirty.value = false;
  },
);

/** 外部把「重新指定」清空（例如用户改用上方「选择文件夹」）时，恢复成推导值回显 */
watch(
  () => props.newCloneTargetPath,
  (value) => {
    if (!value.trim()) repickDirty.value = false;
  },
);

/**
 * 危险确认弹窗的焦点管理。
 *
 * 交互约定：弹窗弹出后，焦点落在「删除」按钮上，按回车直接执行删除（与既有习惯一致）；
 * 想取消用 Esc，或 Tab / 点击到「取消」。
 *
 * 这里只做一件事：把焦点从「触发删除的图标按钮」稳定地交到弹窗内的「删除」按钮上，
 * 并保证关闭弹窗后焦点能回到原来的触发按钮（触发按钮可能随消息一起被删掉，故需校验）。
 */
type ConfirmDialogKey =
  | "delete-project"
  | "delete-session"
  | "clear-session-history"
  | "delete-message"
  | "delete-project-side-tab"
  | "delete-project-side-tabs";

const confirmActionRefs = ref<Record<string, HTMLButtonElement | null>>({});
/** 打开弹窗前持有焦点的元素，关闭后回收焦点 */
let confirmFocusReturnEl: HTMLElement | null = null;

/** 每个 key 的 ref 回调缓存成稳定引用，避免模板里每次都生成新函数导致 ref 反复解绑 */
const confirmActionRefSetters = new Map<
  ConfirmDialogKey,
  (el: unknown) => void
>();

function setConfirmActionRef(key: ConfirmDialogKey) {
  const existing = confirmActionRefSetters.get(key);
  if (existing) return existing;
  const setter = (el: unknown) => {
    confirmActionRefs.value[key] = (el as HTMLButtonElement | null) ?? null;
  };
  confirmActionRefSetters.set(key, setter);
  return setter;
}

/** 当前打开的危险确认弹窗（同时只会有一个） */
const openConfirmDialog = computed<ConfirmDialogKey | "">(() => {
  if (props.pendingDeleteMessageId) return "delete-message";
  if (props.pendingDeleteProjectId) return "delete-project";
  if (props.pendingDeleteSessionId) return "delete-session";
  if (props.pendingClearSessionHistory) return "clear-session-history";
  if (props.pendingDeleteProjectSideTabId) return "delete-project-side-tab";
  if (props.pendingDeleteProjectSideTabsCount > 0)
    return "delete-project-side-tabs";
  return "";
});

watch(openConfirmDialog, (key, previous) => {
  if (key) {
    // 从「无弹窗」变为「有弹窗」时记下来源元素；弹窗之间直接切换不覆盖。
    if (!previous) {
      const active = document.activeElement;
      confirmFocusReturnEl = active instanceof HTMLElement ? active : null;
    }
    void nextTick(() => {
      confirmActionRefs.value[key]?.focus({ preventScroll: true });
    });
    return;
  }
  // 关闭：触发按钮可能随消息 / 会话一起被删掉，仍挂在文档上才回收焦点。
  const target = confirmFocusReturnEl;
  confirmFocusReturnEl = null;
  if (target?.isConnected) target.focus({ preventScroll: true });
});

/**
 * 弹窗内的键盘约定：
 * - 回车 = 确认删除：不做任何拦截，交给已聚焦的「删除」按钮的默认行为。
 * - Esc = 取消（与项目里其它弹窗一致）。
 */
const confirmDialogKeydownHandler = (event: KeyboardEvent) => {
  const key = openConfirmDialog.value;
  if (!key || event.isComposing || event.keyCode === 229) return;
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  cancelConfirmDialog(key);
};

function cancelConfirmDialog(key: ConfirmDialogKey) {
  switch (key) {
    case "delete-project":
      emit("cancel-delete-project");
      break;
    case "delete-session":
      emit("cancel-delete-session");
      break;
    case "clear-session-history":
      emit("cancel-clear-session-history");
      break;
    case "delete-message":
      emit("cancel-delete-message");
      break;
    case "delete-project-side-tab":
      emit("cancel-delete-project-side-tab");
      break;
    case "delete-project-side-tabs":
      emit("cancel-delete-project-side-tabs");
      break;
  }
}

// 捕获阶段注册：焦点在弹窗内任意元素（含「删除」按钮）时，Esc 都能先被这里拿到。
onMounted(() =>
  document.addEventListener("keydown", confirmDialogKeydownHandler, true),
);

onBeforeUnmount(() => {
  document.removeEventListener("keydown", confirmDialogKeydownHandler, true);
  clearTabBodyReleaseTimer();
});
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="showAddProject" class="modal-overlay">
      <div class="modal confirm-modal" @click.stop>
        <h2>{{ t("agent.addProject") }}</h2>

        <div class="add-project-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            :aria-selected="addProjectTab === 'local'"
            :class="{ active: addProjectTab === 'local' }"
            :disabled="addProjectBusy"
            @click="addProjectTabModel = 'local'"
          >
            {{ t("agent.addProjectTabLocal") }}
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="addProjectTab === 'clone'"
            :class="{ active: addProjectTab === 'clone' }"
            :disabled="addProjectBusy"
            @click="addProjectTabModel = 'clone'"
          >
            {{ t("agent.addProjectTabClone") }}
          </button>
        </div>

        <div
          ref="tabBodyEl"
          class="add-project-body"
          :class="{ 'is-animating': tabBodyHeight !== null }"
          :style="tabBodyStyle"
        >
          <div ref="tabBodyInnerEl" class="form-fields">
            <label class="field">
              <span>{{ t("agent.projectName") }}</span>
              <input
                v-model="projectNameModel"
                class="ui-focus-ring"
                type="text"
                :disabled="addProjectBusy"
                :placeholder="t('agent.projectName')"
              />
            </label>

            <template v-if="addProjectTab === 'local'">
              <label class="field">
                <span>{{ t("agent.projectRootPath") }}</span>
                <div class="path-field-row">
                  <input
                    v-model="projectRootModel"
                    class="ui-focus-ring path-field-input"
                    type="text"
                    :disabled="addProjectBusy"
                    :placeholder="t('agent.projectRootHint')"
                  />
                  <button
                    type="button"
                    class="path-field-btn"
                    :disabled="addProjectBusy"
                    @click="emit('pick-folder')"
                  >
                    {{ t("agent.browseFolder") }}
                  </button>
                </div>
                <small>{{ t("agent.projectRootHint") }}</small>
              </label>
            </template>

            <template v-else>
              <label class="field">
                <span>{{ t("agent.cloneRemoteUrl") }}</span>
                <input
                  v-model="cloneUrlModel"
                  class="ui-focus-ring"
                  type="text"
                  spellcheck="false"
                  :disabled="addProjectBusy"
                  :placeholder="t('agent.cloneRemoteUrlHint')"
                />
                <small>{{ t("agent.cloneRemoteUrlHint") }}</small>
              </label>

              <label class="field">
                <span>{{ t("agent.cloneTargetDir") }}</span>
                <div class="path-field-row">
                  <input
                    v-model="cloneTargetModel"
                    class="ui-focus-ring path-field-input"
                    type="text"
                    :disabled="addProjectBusy"
                    :placeholder="t('agent.cloneTargetDirHintShort')"
                  />
                  <button
                    type="button"
                    class="path-field-btn"
                    :disabled="addProjectBusy"
                    @click="emit('pick-clone-target')"
                  >
                    {{ t("agent.browseFolder") }}
                  </button>
                </div>
                <small>
                  {{
                    hasCustomClonePath
                      ? t("agent.cloneTargetDirCustomHint")
                      : t("agent.cloneTargetDirHint")
                  }}
                </small>
              </label>

              <p v-if="clonePreviewPath" class="clone-preview">
                <span>{{ t("agent.cloneTargetPreview") }}</span>
                <code>{{ clonePreviewPath }}</code>
              </p>
              <p class="clone-auto-append">{{ t("agent.cloneAutoAppendHint") }}</p>
            </template>
          </div>
        </div>

        <div v-if="addProjectError" class="modal-error">
          {{ addProjectError }}
        </div>

        <!--
          克隆目标已存在且非空：在错误提示下方追加一个输入框，
          让用户重新指定「项目最终的文件夹完整路径」（含最后一级项目文件夹名，
          不是上一级目录）；仓库会直接克隆到这个文件夹里。
          与上方「克隆目标路径」联动：这里改完，上面的上一级目录与
          「将克隆到」预览会一起同步更新。
          用户改动后错误提示会消失，这里随之回到中性样式；输入框本身保留，
          避免边输入边消失（要等下一次克隆成功才随弹窗一起关闭）。
        -->
        <label
          v-if="addProjectTab === 'clone' && cloneTargetConflict"
          class="field clone-target-repick"
          :class="{ 'has-error': Boolean(addProjectError) }"
        >
          <span>{{ t("agent.cloneTargetRepickLabel") }}</span>
          <div class="path-field-row">
            <input
              v-model="cloneTargetRepickModel"
              class="ui-focus-ring path-field-input"
              type="text"
              spellcheck="false"
              :disabled="addProjectBusy"
              :placeholder="t('agent.cloneTargetRepickPlaceholder')"
            />
            <button
              type="button"
              class="path-field-btn"
              :disabled="addProjectBusy"
              @click="emit('pick-clone-target-path')"
            >
              {{ t("agent.browseFolder") }}
            </button>
          </div>
          <small>{{ t("agent.cloneTargetRepickHint") }}</small>
        </label>

        <div class="modal-actions">
          <button
            type="button"
            :disabled="addProjectBusy"
            @click="emit('cancel-add-project')"
          >
            {{ t("common.cancel") }}
          </button>
          <button
            v-if="addProjectTab === 'local'"
            type="button"
            class="btn-primary"
            :disabled="addProjectBusy"
            @click="emit('confirm-add-project')"
          >
            {{ t("agent.createProject") }}
          </button>
          <button
            v-else
            type="button"
            class="btn-primary"
            :disabled="addProjectBusy"
            @click="emit('confirm-clone-project')"
          >
            {{ addProjectBusy ? t("agent.cloningProject") : t("agent.cloneProject") }}
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <Transition name="modal-fade">
    <div v-if="pendingDeleteProjectId" class="modal-overlay">
      <div class="modal confirm-modal" @click.stop>
        <h2>{{ t("agent.deleteProjectConfirmTitle") }}</h2>
        <p class="confirm-message">
          {{
            t("agent.deleteProjectConfirmMessage", {
              name: pendingDeleteProjectName,
            })
          }}
        </p>
        <div class="modal-actions">
          <button type="button" @click="emit('cancel-delete-project')">
            {{ t("common.cancel") }}
          </button>
          <button
            :ref="setConfirmActionRef('delete-project')"
            type="button"
            class="btn-danger"
            @click="emit('confirm-delete-project')"
          >
            {{ t("common.delete") }}
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <Transition name="modal-fade">
    <div v-if="pendingDeleteSessionId" class="modal-overlay">
      <div class="modal confirm-modal" @click.stop>
        <h2>{{ t("agent.deleteSessionConfirmTitle") }}</h2>
        <p class="confirm-message">
          {{
            t("agent.deleteSessionConfirmMessage", {
              title: pendingDeleteSessionTitle,
            })
          }}
        </p>
        <div class="modal-actions">
          <button type="button" @click="emit('cancel-delete-session')">
            {{ t("common.cancel") }}
          </button>
          <button
            :ref="setConfirmActionRef('delete-session')"
            type="button"
            class="btn-danger"
            @click="emit('confirm-delete-session')"
          >
            {{ t("common.delete") }}
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <Transition name="modal-fade">
    <div v-if="pendingClearSessionHistory" class="modal-overlay" @click.self="emit('cancel-clear-session-history')">
      <div class="modal confirm-modal" @click.stop>
        <h2>{{ t("agent.clearSessionHistoryConfirmTitle") }}</h2>
        <p class="confirm-message">
          {{ t("agent.clearSessionHistoryConfirmMessage") }}
        </p>
        <div class="modal-actions">
          <button type="button" @click="emit('cancel-clear-session-history')">
            {{ t("common.cancel") }}
          </button>
          <button
            :ref="setConfirmActionRef('clear-session-history')"
            type="button"
            class="btn-danger"
            @click="emit('confirm-clear-session-history')"
          >
            {{ t("common.delete") }}
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <Transition name="modal-fade">
    <div
      v-if="pendingDeleteMessageId"
      class="modal-overlay"
      @click.self="emit('cancel-delete-message')"
    >
      <div class="modal confirm-modal" @click.stop>
        <h2>
          {{
            t(
              pendingDeleteMessageRole === "user"
                ? "agent.deleteQuestionConfirmTitle"
                : "agent.deleteAnswerConfirmTitle",
            )
          }}
        </h2>
        <p class="confirm-message">
          {{
            t(
              pendingDeleteMessageRole === "user"
                ? "agent.deleteQuestionConfirmMessage"
                : "agent.deleteAnswerConfirmMessage",
            )
          }}
        </p>
        <div class="modal-actions">
          <button type="button" @click="emit('cancel-delete-message')">
            {{ t("common.cancel") }}
          </button>
          <button
            :ref="setConfirmActionRef('delete-message')"
            type="button"
            class="btn-danger"
            @click="emit('confirm-delete-message')"
          >
            {{ t("common.delete") }}
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <Transition name="modal-fade">
    <div v-if="pendingDeleteProjectSideTabId" class="modal-overlay">
      <div class="modal confirm-modal" @click.stop>
        <h2>{{ t("agent.deleteProjectSideTabConfirmTitle") }}</h2>
        <p class="confirm-message">
          {{
            t("agent.deleteProjectSideTabConfirmMessage", {
              title: pendingDeleteProjectSideTabTitle,
            })
          }}
        </p>
        <div class="modal-actions">
          <button type="button" @click="emit('cancel-delete-project-side-tab')">
            {{ t("common.cancel") }}
          </button>
          <button
            :ref="setConfirmActionRef('delete-project-side-tab')"
            type="button"
            class="btn-danger"
            @click="emit('confirm-delete-project-side-tab')"
          >
            {{ t("common.delete") }}
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <Transition name="modal-fade">
    <div v-if="pendingDeleteProjectSideTabsCount > 0" class="modal-overlay">
      <div class="modal confirm-modal" @click.stop>
        <h2>{{ t("agent.deleteProjectSideTabsConfirmTitle") }}</h2>
        <p class="confirm-message">
          {{
            t("agent.deleteProjectSideTabsConfirmMessage", {
              count: pendingDeleteProjectSideTabsCount,
            })
          }}
        </p>
        <p
          v-if="pendingDeleteProjectSideTabsSkippedCount > 0"
          class="confirm-message"
        >
          {{
            t("agent.deleteProjectSideTabsSkipHint", {
              count: pendingDeleteProjectSideTabsSkippedCount,
            })
          }}
        </p>
        <div class="modal-actions">
          <button type="button" @click="emit('cancel-delete-project-side-tabs')">
            {{ t("common.cancel") }}
          </button>
          <button
            :ref="setConfirmActionRef('delete-project-side-tabs')"
            type="button"
            class="btn-danger"
            @click="emit('confirm-delete-project-side-tabs')"
          >
            {{ t("common.delete") }}
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.btn-primary {
  background: linear-gradient(145deg, #c9a97a 0%, #b8956a 50%, #a68458 100%);
  color: #fff;
  border: none;
  box-shadow:
    4px 4px 14px rgba(140, 115, 85, 0.35),
    inset 0 1px 0 rgba(255, 255, 255, 0.35);
}

.btn-primary:hover:not(:disabled) {
  color: #fff;
  transform: translateY(-1px);
  box-shadow:
    6px 6px 18px rgba(140, 115, 85, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.4);
}

.btn-danger {
  background: linear-gradient(145deg, #d46a6a 0%, #c75b5b 55%, #b04a4a 100%);
  color: #fff;
  border: none;
  box-shadow:
    4px 4px 14px rgba(176, 74, 74, 0.35),
    inset 0 1px 0 rgba(255, 255, 255, 0.35);
}

.btn-danger:hover:not(:disabled) {
  color: #fff;
  transform: translateY(-1px);
  box-shadow:
    6px 6px 18px rgba(176, 74, 74, 0.4),
    inset 0 1px 0 rgba(255, 255, 255, 0.4);
}

.confirm-modal h2 {
  margin: 0 0 0.75rem;
  font-size: var(--text-2xl);
  letter-spacing: -0.02em;
  color: var(--text-heading);
}

.confirm-modal .form-fields {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  margin-bottom: 0.5rem;
}

/* 添加项目弹窗：本地文件夹 / 从 URL 克隆 两个来源的切换 */
.add-project-tabs {
  display: flex;
  align-items: stretch;
  gap: 0.25rem;
  margin: 0 0 0.9rem;
  padding-bottom: 0.4rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.16);
}

/* tab 内容区：切换时高度做缓动，避免弹窗突然变大变小 */
.add-project-body {
  transition: height var(--duration-medium, 300ms) var(--ease-out);
  margin-bottom: 0.5rem;
}

/* 仅在高度被锁定（正在动画）时裁剪，其余时间不干扰焦点环等外溢内容 */
.add-project-body.is-animating {
  overflow: hidden;
}

@media (prefers-reduced-motion: reduce) {
  .add-project-body {
    transition: none;
  }
}

.add-project-body .form-fields {
  margin-bottom: 0;
}

.add-project-tabs button {
  padding: 0.35rem 0.7rem;
  border: 0;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 700;
  letter-spacing: 0.01em;
}

.add-project-tabs button:hover:not(:disabled) {
  color: var(--text);
  background: rgba(184, 149, 106, 0.08);
  transform: none;
  box-shadow: none;
}

.add-project-tabs button.active {
  color: #8a6a3f;
  border-bottom-color: #b8956a;
  background: rgba(184, 149, 106, 0.08);
}

.add-project-tabs button:disabled {
  opacity: 0.6;
}

.clone-preview {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  margin: 0;
  font-size: 12px;
  color: var(--text-muted);
}

.clone-preview code {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  color: var(--text-secondary);
  word-break: break-all;
}

.clone-auto-append {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--text-muted);
}

/* 目标目录冲突时追加的「重新指定目标文件夹」输入区：与上方错误提示连成一组 */
.clone-target-repick {
  margin: 0 0 1rem;
  padding: 0.7rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: var(--radius-sm);
  background: rgba(250, 246, 239, 0.6);
}

/* 仍在报错（用户还没改过）时转为红色告警底色，与上方错误提示连成一组 */
.clone-target-repick.has-error {
  border-color: rgba(199, 91, 91, 0.28);
  background: rgba(199, 91, 91, 0.06);
}

.clone-target-repick.has-error > span {
  color: #b04a4a;
}

.field input:disabled,
.field select:disabled {
  opacity: 0.7;
  cursor: not-allowed;
}

.path-field-row {
  display: flex;
  align-items: stretch;
  gap: 0.5rem;
}

.path-field-input {
  flex: 1;
  min-width: 0;
}

.path-field-btn {
  flex-shrink: 0;
  padding: 0.45rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-weight: 500;
  box-shadow: none;
  white-space: nowrap;
}

.path-field-btn:hover:not(:disabled) {
  color: var(--text);
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(255, 255, 255, 0.85);
  transform: none;
  box-shadow: none;
}

.confirm-message {
  margin: 0 0 1.25rem;
  font-size: var(--text-base);
  line-height: 1.6;
  color: var(--text-secondary);
}

.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(58, 54, 50, 0.35);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 0.22s var(--ease-out);
}

.modal-fade-enter-active .modal,
.modal-fade-leave-active .modal {
  transition:
    opacity 0.22s var(--ease-out),
    transform 0.22s var(--ease-spring);
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}

.modal-fade-enter-from .modal,
.modal-fade-leave-to .modal {
  opacity: 0;
  transform: translateY(12px) scale(0.96);
}

.modal {
  width: min(480px, 90vw);
  padding: 1.5rem;
  background: var(--surface);
  border-radius: var(--radius-xl);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-float);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-bottom: 1rem;
  font-size: var(--text-base);
}

.field > span {
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--text-secondary);
}

.modal-error {
  margin-bottom: 1rem;
  padding: 0.6rem 0.75rem;
  border-radius: var(--radius-sm);
  background: var(--danger-light);
  color: var(--danger);
  font-size: 13.5px;
  border: 1px solid rgba(199, 91, 91, 0.25);
}

.field input,
.field select {
  padding: 0.55rem 0.8rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: var(--text-base);
  background: var(--bg-deep);
  color: var(--text);
  box-shadow: var(--shadow-inset-sm);
}

.field input:focus,
.field select:focus {
  outline: none;
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow:
    var(--shadow-inset-sm),
    0 0 0 2px var(--primary-ring);
}

.field small {
  color: var(--text-muted);
  font-size: 12px;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: auto;
  padding-top: 1rem;
}
</style>
