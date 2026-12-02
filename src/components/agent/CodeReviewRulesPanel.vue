<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { bridge } from "@/bridge";
import { useToast } from "@/composables/useToast";
import type { CodeReviewRule } from "@shared/agents/code-review-rules";
import { DEFAULT_CR_RULE_ID, DEFAULT_CR_RULES } from "@shared/agents/code-review-rules";
import MessageContent from "./MessageContent.vue";

const { t } = useI18n({ useScope: "global" });
const toast = useToast();
const rules = ref<CodeReviewRule[]>([]);
const activeRuleId = ref("");
const search = ref("");
const loading = ref(false);
const saving = ref(false);
const deleting = ref(false);
const error = ref("");
const editorMode = ref<"create" | "edit">("edit");
const draftName = ref("");
const draftContent = ref("");
const savedName = ref("");
const savedContent = ref("");

const filteredRules = computed(() => {
  const query = search.value.trim().toLocaleLowerCase();
  if (!query) return rules.value;
  return rules.value.filter((rule) =>
    `${rule.name} ${rule.content}`.toLocaleLowerCase().includes(query),
  );
});
const activeRule = computed(
  () => rules.value.find((rule) => rule.id === activeRuleId.value) ?? null,
);
const hasChanges = computed(
  () => draftName.value !== savedName.value || draftContent.value !== savedContent.value,
);
const canSave = computed(
  () => Boolean(draftName.value.trim() && draftContent.value.trim() && !saving.value),
);

function localizedRuleName(rule: CodeReviewRule) {
  return rule.id === DEFAULT_CR_RULE_ID
    ? t("agent.codeReviewRuleDefaultName")
    : rule.name;
}

function defaultRuleUsesBundledContent(rule: CodeReviewRule) {
  return rule.id === DEFAULT_CR_RULE_ID && rule.content === DEFAULT_CR_RULES;
}

function localizedRuleContent(rule: CodeReviewRule) {
  return defaultRuleUsesBundledContent(rule)
    ? t("agent.codeReviewDefaultRules")
    : rule.content;
}

function applyRule(rule: CodeReviewRule) {
  editorMode.value = "edit";
  activeRuleId.value = rule.id;
  draftName.value = localizedRuleName(rule);
  draftContent.value = localizedRuleContent(rule);
  savedName.value = draftName.value;
  savedContent.value = draftContent.value;
  error.value = "";
}

async function loadRules(preferredId = activeRuleId.value) {
  loading.value = true;
  error.value = "";
  try {
    rules.value = await bridge.agent.listCodeReviewRules();
    const target =
      rules.value.find((rule) => rule.id === preferredId) ?? rules.value[0];
    if (target) applyRule(target);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    loading.value = false;
  }
}

function startCreate() {
  editorMode.value = "create";
  activeRuleId.value = "";
  draftName.value = t("agent.codeReviewRuleNewName", { index: rules.value.length + 1 });
  draftContent.value = t("agent.codeReviewDefaultRules") || DEFAULT_CR_RULES;
  savedName.value = "";
  savedContent.value = "";
  error.value = "";
}

function resetDraft() {
  if (editorMode.value === "create") {
    startCreate();
    return;
  }
  const rule = activeRule.value;
  if (rule) applyRule(rule);
}

async function saveRule() {
  if (!canSave.value) return;
  const wasCreate = editorMode.value === "create";
  saving.value = true;
  error.value = "";
  try {
    const draft = { name: draftName.value.trim(), content: draftContent.value };
    const saved = wasCreate
      ? await bridge.agent.createCodeReviewRule(draft)
      : await bridge.agent.updateCodeReviewRule(activeRuleId.value, draft);
    await loadRules(saved.id);
    toast.show(
      t(wasCreate ? "agent.codeReviewRuleCreated" : "agent.codeReviewRuleSaved"),
      "success",
    );
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    saving.value = false;
  }
}

async function removeRule() {
  const rule = activeRule.value;
  if (!rule || rules.value.length <= 1 || deleting.value) return;
  if (!window.confirm(t("agent.codeReviewRuleDeleteConfirm", { name: localizedRuleName(rule) }))) return;
  deleting.value = true;
  error.value = "";
  try {
    await bridge.agent.deleteCodeReviewRule(rule.id);
    await loadRules();
    toast.show(t("agent.codeReviewRuleDeleted"), "success");
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    deleting.value = false;
  }
}

onMounted(() => void loadRules());

defineExpose({ refresh: loadRules });
</script>

<template>
  <section class="cr-rule-manager">
    <div v-if="error" class="cr-rule-error">{{ error }}</div>
    <div class="cr-rule-layout">
      <aside class="cr-rule-list-panel">
        <button type="button" class="cr-rule-add" @click="startCreate">
          <span>＋</span> {{ t("agent.codeReviewRuleAdd") }}
        </button>
        <label class="cr-rule-search">
          <span aria-hidden="true">⌕</span>
          <input v-model="search" type="search" :placeholder="t('agent.codeReviewRuleSearch')" />
        </label>
        <div v-if="loading" class="cr-rule-list-state">{{ t("agent.codeReviewRuleLoading") }}</div>
        <div v-else class="cr-rule-list">
          <button
            v-for="rule in filteredRules"
            :key="rule.id"
            type="button"
            class="cr-rule-list-item"
            :class="{ active: rule.id === activeRuleId && editorMode === 'edit' }"
            @click="applyRule(rule)"
          >
            <span class="cr-rule-list-icon">MD</span>
            <span class="cr-rule-list-copy">
              <strong>{{ localizedRuleName(rule) }}</strong>
              <small>{{ rule.content.replace(/[#*`>\n]/g, ' ').trim().slice(0, 52) || t("agent.codeReviewRuleNoContent") }}</small>
            </span>
          </button>
          <div v-if="!filteredRules.length" class="cr-rule-list-state">{{ t("agent.codeReviewRuleNoMatch") }}</div>
        </div>
      </aside>

      <div class="cr-rule-editor">
        <header class="cr-rule-editor-head">
          <div>
            <span>{{ t(editorMode === "create" ? "agent.codeReviewRuleNewKicker" : "agent.codeReviewRuleEditKicker") }}</span>
            <h3>{{ t(editorMode === "create" ? "agent.codeReviewRuleAdd" : "agent.codeReviewRuleEdit") }}</h3>
          </div>
          <div class="cr-rule-editor-actions">
            <button type="button" :disabled="!hasChanges || saving" @click="resetDraft">{{ t("agent.codeReviewRuleReset") }}</button>
            <button
              v-if="editorMode === 'edit'"
              type="button"
              class="danger"
              :disabled="rules.length <= 1 || deleting"
              :title="rules.length <= 1 ? t('agent.codeReviewRuleKeepOne') : t('agent.codeReviewRuleDeleteCurrent')"
              @click="removeRule"
            >
              {{ deleting ? t("agent.codeReviewRuleDeleting") : t("common.delete") }}
            </button>
            <button type="button" class="primary" :disabled="!canSave" @click="saveRule">
              {{ saving ? t("agent.codeReviewRuleSaving") : editorMode === "create" ? t("agent.codeReviewRuleCreate") : t("agent.codeReviewRuleSave") }}
            </button>
          </div>
        </header>

        <label class="cr-rule-name-field">
          <span>{{ t("agent.codeReviewRuleName") }}</span>
          <input v-model="draftName" type="text" maxlength="80" :placeholder="t('agent.codeReviewRuleNamePlaceholder')" />
        </label>

        <div class="cr-rule-content-grid">
          <label class="cr-rule-content-field">
            <span>{{ t("agent.codeReviewRulesSource") }}</span>
            <textarea v-model="draftContent" spellcheck="false" :placeholder="t('agent.codeReviewRuleContentPlaceholder')" />
          </label>
          <div class="cr-rule-preview">
            <span>{{ t("agent.codeReviewRulesPreview") }}</span>
            <div class="cr-rule-preview-body">
              <MessageContent :content="draftContent" />
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.cr-rule-manager { flex: 1; min-height: 0; overflow: hidden; }
.cr-rule-error { margin-bottom: .7rem; padding: .6rem .75rem; border: 1px solid rgba(199,91,91,.25); border-radius: 8px; background: var(--danger-light); color: var(--danger); font-size: 13px; }
.cr-rule-layout { display: grid; grid-template-columns: 230px minmax(0, 1fr); height: 100%; min-height: 0; overflow: hidden; }
.cr-rule-list-panel { display: flex; min-height: 0; flex-direction: column; gap: .55rem; padding: .15rem 1rem .15rem .1rem; border-right: 1px solid var(--border); }
.cr-rule-add { display: flex; align-items: center; justify-content: center; gap: .35rem; width: 100%; padding: .6rem; border: 1px solid rgba(184,149,106,.32); border-radius: 9px; background: var(--surface-raised); color: var(--text-heading); font-size: 13px; font-weight: 700; box-shadow: var(--shadow-raised-sm); }
.cr-rule-add span { color: var(--primary); font-size: 16px; }
.cr-rule-search { display: flex; align-items: center; gap: .4rem; padding: .48rem .6rem; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-deep); color: var(--text-faint); }
.cr-rule-search input { width: 100%; min-width: 0; padding: 0; border: 0; outline: 0; background: transparent; color: var(--text); font: inherit; font-size: 12.5px; }
.cr-rule-list { display: flex; min-height: 0; flex: 1; flex-direction: column; gap: .35rem; overflow-y: auto; }
.cr-rule-list-item { display: flex; align-items: center; gap: .55rem; width: 100%; padding: .58rem; border: 1px solid transparent; border-radius: 9px; background: transparent; text-align: left; box-shadow: none; }
.cr-rule-list-item:hover, .cr-rule-list-item.active { border-color: rgba(184,149,106,.28); background: var(--primary-light); transform: none; box-shadow: var(--shadow-inset-sm); }
.cr-rule-list-icon { display: grid; width: 2rem; height: 2rem; flex: 0 0 auto; place-items: center; border-radius: 7px; background: rgba(77,125,99,.1); color: #3f6f59; font-size: 10px; font-weight: 900; }
.cr-rule-list-copy { min-width: 0; }
.cr-rule-list-copy strong, .cr-rule-list-copy small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cr-rule-list-copy strong { color: var(--text-secondary); font-size: 13px; }
.cr-rule-list-copy small { margin-top: .18rem; color: var(--text-faint); font-size: 10.5px; }
.cr-rule-list-state { padding: 1.2rem .5rem; color: var(--text-muted); font-size: 12px; text-align: center; }
.cr-rule-editor { display: flex; min-width: 0; min-height: 0; flex-direction: column; gap: .7rem; padding-left: 1.05rem; }
.cr-rule-editor-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
.cr-rule-editor-head span { color: #4d7d63; font-size: 10px; font-weight: 900; letter-spacing: .12em; }
.cr-rule-editor-head h3 { margin: .1rem 0 0; color: var(--text-heading); font-size: 16px; }
.cr-rule-editor-actions { display: flex; gap: .4rem; }
.cr-rule-editor-actions button { padding: .45rem .7rem; font-size: 12px; }
.cr-rule-editor-actions .primary { border-color: #3f6f59; background: #4d7d63; color: #fff; }
.cr-rule-editor-actions .danger { border-color: rgba(199,91,91,.28); background: var(--danger-light); color: var(--danger); }
.cr-rule-name-field, .cr-rule-content-field, .cr-rule-preview { display: flex; min-height: 0; flex-direction: column; gap: .35rem; }
.cr-rule-name-field > span, .cr-rule-content-field > span, .cr-rule-preview > span { color: var(--text-secondary); font-size: 12px; font-weight: 700; }
.cr-rule-name-field input { padding: .55rem .7rem; border: 1px solid var(--border); border-radius: 8px; outline: 0; background: var(--bg-deep); color: var(--text); font: inherit; font-size: 13px; box-shadow: var(--shadow-inset-sm); }
.cr-rule-name-field input:focus { border-color: rgba(77,125,99,.55); box-shadow: var(--shadow-inset-sm), 0 0 0 2px rgba(77,125,99,.1); }
.cr-rule-content-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: .7rem; min-height: 0; flex: 1; }
.cr-rule-content-field textarea { width: 100%; min-height: 0; flex: 1; resize: none; padding: .75rem; border: 1px solid rgba(184,149,106,.25); border-radius: 10px; outline: 0; background: #2d2925; color: #f6efe5; font: 12px/1.55 var(--font-mono, ui-monospace, monospace); }
.cr-rule-content-field textarea:focus { border-color: rgba(77,125,99,.7); box-shadow: 0 0 0 3px rgba(77,125,99,.1); }
.cr-rule-preview-body { min-height: 0; flex: 1; overflow: auto; padding: .7rem .85rem; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); }
.cr-rule-preview-body :deep(.markdown-body) { font-size: 12.5px; }
@media (max-width: 980px) { .cr-rule-layout { grid-template-columns: 190px minmax(0,1fr); } .cr-rule-content-grid { grid-template-columns: 1fr; overflow-y: auto; } .cr-rule-content-field, .cr-rule-preview { min-height: 18rem; } }
</style>
