<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AGENT_PROMPT_EXAMPLES,
  CONDITION_EXPRESSION_EXAMPLES,
  LOOP_BODY_AGENT_PROMPT,
  LOOP_BODY_TOOL_ARGUMENTS,
  LOOP_END_OUTPUT_HINT,
  LOOP_ITEMS_EXPR_EXAMPLE,
  PARALLEL_BRANCH_0_TOOL_ARGS,
  PARALLEL_BRANCH_1_TOOL_ARGS,
  PARALLEL_START_INPUT_EXAMPLE,
  HOME_DIR_INPUT_KEY,
  getHomeDirToolArgumentsExample,
  PUSH_CONTENT_EXAMPLES,
  SET_VARIABLE_EXAMPLES,
  SET_VARIABLE_REF_HINT,
  START_INPUT_CALLER_PARAMS_EXAMPLE,
  START_INPUT_EXAMPLE,
  START_LOOP_ITEMS_INPUT_EXAMPLE,
  getToolArgumentExamples,
  getToolInputRefExample,
  getToolLastRefExample,
  toolUsageKey,
} from '@shared/workflow/node-usage'
import type { WorkflowVariableBinding } from '@shared/workflow/set-variable'
import { usePlatformCapabilities } from '@/composables/usePlatformCapabilities'

const props = defineProps<{
  nodeType: 'agent' | 'tool' | 'start' | 'condition' | 'loop' | 'parallel' | 'set_variable' | 'push'
  toolName?: string
  readonly?: boolean
}>()

const emit = defineEmits<{
  applyPrompt: [prompt: string]
  applyArguments: [argumentsJson: string]
  applyInput: [inputJson: string]
  applyExpression: [expression: string]
  applyItemsExpr: [expression: string]
  applyValueExpr: [expression: string]
  applySetVariable: [payload: { vars: WorkflowVariableBinding[] }]
  applyContent: [content: string]
}>()

const { t, te, tm } = useI18n({ useScope: 'global' })

/**
 * 平台标识：工具示例与用法文案在 Windows 上是 cmd 语义（`echo %date% %time%`、
 * `cd`、`dir`），与 macOS 的 zsh 版本完全不同。默认 `undefined` 即沿用 macOS 的
 * 既有行为，因此 mac 上这段代码不产生任何变化。
 */
const { isWindows } = usePlatformCapabilities()
const examplePlatform = computed(() => (isWindows.value ? 'win32' : undefined))

function textFor(key: string) {
  if (!te(key)) return key
  const rawMessage = tm(key)
  return typeof rawMessage === 'string' ? rawMessage : t(key)
}

const agentExamples = computed(() =>
  AGENT_PROMPT_EXAMPLES.map((item) => ({
    id: item.id,
    label: t(item.labelKey),
    prompt: item.prompt,
  })),
)

const conditionExamples = computed(() =>
  CONDITION_EXPRESSION_EXAMPLES.map((item) => ({
    id: item.id,
    label: t(item.labelKey),
    expression: item.expression,
  })),
)

const toolUsageText = computed(() => {
  if (props.nodeType !== 'tool' || !props.toolName) return ''
  /**
   * Windows 上优先取 `windowsUsage`（cmd 语义），没有写该条目的工具回落到
   * 通用文案 —— 否则 Windows 上大部分工具会变成「没有任何用法说明」。
   */
  const platformKey = toolUsageKey(props.toolName, examplePlatform.value)
  if (te(platformKey)) return textFor(platformKey)
  const fallbackKey = toolUsageKey(props.toolName)
  return te(fallbackKey) ? textFor(fallbackKey) : ''
})

const toolExamples = computed(() => {
  if (props.nodeType !== 'tool' || !props.toolName) return []
  return getToolArgumentExamples(props.toolName, examplePlatform.value).map((item) => ({
    id: item.id,
    label: te(item.labelKey) ? t(item.labelKey) : item.labelKey,
    hint: item.hintKey && te(item.hintKey) ? textFor(item.hintKey) : '',
    argumentsJson: item.argumentsJson,
  }))
})

const toolInputRefJson = computed(() => {
  if (props.nodeType !== 'tool' || !props.toolName) return ''
  return getToolInputRefExample(props.toolName)
})

/** input.homeDir 的示例：Windows 上是 `dir C:\Users\xxx\Downloads`。 */
const homeDirExample = computed(() => getHomeDirToolArgumentsExample(examplePlatform.value))

const toolLastRefJson = computed(() => {
  if (props.nodeType !== 'tool' || !props.toolName) return ''
  return getToolLastRefExample(props.toolName)
})

const setVariableExamples = computed(() =>
  SET_VARIABLE_EXAMPLES.map((item) => ({
    id: item.id,
    label: t(item.labelKey),
    vars: [...item.vars],
  })),
)

const pushContentExamples = computed(() =>
  PUSH_CONTENT_EXAMPLES.map((item) => ({
    id: item.id,
    label: t(item.labelKey),
    content: item.content,
  })),
)

/** 示例预览：每行「变量名: 取值」 */
function formatExampleVars(vars: WorkflowVariableBinding[]) {
  return vars
    .map((row) => `${row.key}: ${row.valueExpr}`)
    .join('\n')
}

/** 开始节点内置变量 input.homeDir 的展示文案（含变量名，走插值避免文案漂移） */
const homeDirName = computed(() => `{{${HOME_DIR_INPUT_KEY}}}`)
</script>

<template>
  <section class="usage-guide">
    <h4>{{ t('workflow.usage.title') }}</h4>

    <template v-if="nodeType === 'start'">
      <p class="usage-text">{{ textFor('workflow.usage.start.usage') }}</p>
      <p class="usage-hint">{{ t('workflow.usage.start.paramHint') }}</p>

      <div class="usage-variable-diff">
        <span class="usage-examples-label">{{ t('workflow.usage.start.builtinTitle') }}</span>
        <p class="usage-text">{{ t('workflow.usage.start.builtinHomeDirDesc', { name: homeDirName }) }}</p>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.start.exampleLabel') }}</span>
        <pre class="usage-example-code">{{ START_INPUT_EXAMPLE }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applyInput', START_INPUT_EXAMPLE)"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">
          {{ t('workflow.usage.start.builtinExampleLabel', { name: homeDirName }) }}
        </span>
        <p class="usage-hint">{{ t('workflow.usage.start.builtinExampleHint') }}</p>
        <pre class="usage-example-code">{{ homeDirExample }}</pre>
      </div>

      <div class="usage-variable-diff">
        <span class="usage-examples-label">{{ t('workflow.usage.start.externalParamsTitle') }}</span>
        <p class="usage-text">{{ textFor('workflow.usage.start.externalParamsDesc') }}</p>
        <p class="usage-hint">{{ textFor('workflow.usage.start.externalParamsHint') }}</p>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.start.externalParamsLabel') }}</span>
        <pre class="usage-example-code">{{ START_INPUT_CALLER_PARAMS_EXAMPLE }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applyInput', START_INPUT_CALLER_PARAMS_EXAMPLE)"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>
    </template>

    <template v-else-if="nodeType === 'agent'">
      <p class="usage-text">{{ t('workflow.usage.agent.usage') }}</p>
      <p class="usage-hint">{{ textFor('workflow.usage.templateHint') }}</p>

      <div class="usage-examples">
        <span class="usage-examples-label">{{ t('workflow.usage.examples') }}</span>
        <div class="usage-example-list">
          <button
            v-for="example in agentExamples"
            :key="example.id"
            type="button"
            class="usage-example-btn"
            :disabled="readonly"
            @click="emit('applyPrompt', example.prompt)"
          >
            {{ example.label }}
          </button>
        </div>
      </div>

      <div
        v-for="example in agentExamples"
        :key="`preview-${example.id}`"
        class="usage-example-block"
      >
        <span class="usage-example-name">{{ example.label }}</span>
        <pre class="usage-example-code">{{ example.prompt }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applyPrompt', example.prompt)"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>
    </template>

    <template v-else-if="nodeType === 'condition'">
      <p class="usage-text">{{ textFor('workflow.usage.condition.usage') }}</p>
      <p class="usage-hint">{{ t('workflow.usage.condition.branchHint') }}</p>

      <div class="usage-variable-diff">
        <span class="usage-examples-label">{{ t('workflow.usage.variableDiffTitle') }}</span>
        <p class="usage-text">{{ textFor('workflow.usage.variableDiffInput') }}</p>
        <p class="usage-text">{{ textFor('workflow.usage.variableDiffLast') }}</p>
      </div>

      <div class="usage-examples">
        <span class="usage-examples-label">{{ t('workflow.usage.examples') }}</span>
        <div class="usage-example-list">
          <button
            v-for="example in conditionExamples"
            :key="example.id"
            type="button"
            class="usage-example-btn"
            :disabled="readonly"
            @click="emit('applyExpression', example.expression)"
          >
            {{ example.label }}
          </button>
        </div>
      </div>

      <div
        v-for="example in conditionExamples"
        :key="`preview-${example.id}`"
        class="usage-example-block"
      >
        <span class="usage-example-name">{{ example.label }}</span>
        <pre class="usage-example-code">{{ example.expression }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applyExpression', example.expression)"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>
    </template>

    <template v-else-if="nodeType === 'loop'">
      <p class="usage-text">{{ t('workflow.usage.loop.usage') }}</p>
      <p class="usage-hint">{{ t('workflow.usage.loop.portHint') }}</p>
      <p class="usage-hint">{{ t('workflow.usage.loop.wiringHint') }}</p>
      <p class="usage-hint">{{ textFor('workflow.usage.loop.itemHint') }}</p>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.loop.startInputLabel') }}</span>
        <p class="usage-hint">{{ t('workflow.usage.loop.startInputDesc') }}</p>
        <pre class="usage-example-code">{{ START_LOOP_ITEMS_INPUT_EXAMPLE }}</pre>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.loop.itemsExprLabel') }}</span>
        <pre class="usage-example-code">{{ LOOP_ITEMS_EXPR_EXAMPLE }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applyItemsExpr', LOOP_ITEMS_EXPR_EXAMPLE)"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.loop.bodyToolLabel') }}</span>
        <p class="usage-hint">{{ textFor('workflow.usage.loop.bodyToolExplain1') }}</p>
        <p class="usage-hint">{{ textFor('workflow.usage.loop.bodyToolExplain2') }}</p>
        <p class="usage-hint">{{ t('workflow.usage.loop.bodyToolExplain3') }}</p>
        <pre class="usage-example-code">{{ LOOP_BODY_TOOL_ARGUMENTS }}</pre>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.loop.bodyAgentLabel') }}</span>
        <pre class="usage-example-code">{{ LOOP_BODY_AGENT_PROMPT }}</pre>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.loop.endOutputLabel') }}</span>
        <p class="usage-hint">{{ t('workflow.usage.loop.endOutputDesc') }}</p>
        <pre class="usage-example-code">{{ LOOP_END_OUTPUT_HINT }}</pre>
      </div>
    </template>

    <template v-else-if="nodeType === 'parallel'">
      <p class="usage-text">{{ t('workflow.usage.parallel.usage') }}</p>
      <p class="usage-hint">{{ t('workflow.usage.parallel.portHint') }}</p>
      <p class="usage-hint">{{ t('workflow.usage.parallel.wiringHint') }}</p>
      <p class="usage-hint">{{ textFor('workflow.usage.parallel.branchHint') }}</p>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.parallel.startInputLabel') }}</span>
        <p class="usage-hint">{{ textFor('workflow.usage.parallel.startInputDesc') }}</p>
        <pre class="usage-example-code">{{ PARALLEL_START_INPUT_EXAMPLE }}</pre>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.parallel.toolBranch0Label') }}</span>
        <pre class="usage-example-code">{{ PARALLEL_BRANCH_0_TOOL_ARGS }}</pre>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.parallel.toolBranch1Label') }}</span>
        <pre class="usage-example-code">{{ PARALLEL_BRANCH_1_TOOL_ARGS }}</pre>
      </div>
    </template>

    <template v-else-if="nodeType === 'set_variable'">
      <p class="usage-text">{{ t('workflow.usage.setVariable.usage') }}</p>
      <p class="usage-hint">{{ textFor('workflow.usage.setVariable.multiHint') }}</p>
      <p class="usage-hint">{{ textFor('workflow.usage.setVariable.refHint') }}</p>
      <p class="usage-hint">{{ textFor('workflow.usage.setVariable.valueExprHint') }}</p>

      <div class="usage-examples">
        <span class="usage-examples-label">{{ t('workflow.usage.examples') }}</span>
        <div class="usage-example-list">
          <button
            v-for="example in setVariableExamples"
            :key="example.id"
            type="button"
            class="usage-example-btn"
            :disabled="readonly"
            @click="emit('applySetVariable', { vars: example.vars })"
          >
            {{ example.label }}
          </button>
        </div>
      </div>

      <div
        v-for="example in setVariableExamples"
        :key="`preview-${example.id}`"
        class="usage-example-block"
      >
        <span class="usage-example-name">{{ example.label }}</span>
        <pre class="usage-example-code">{{ formatExampleVars(example.vars) }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applySetVariable', { vars: example.vars })"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ t('workflow.usage.setVariable.refExampleLabel') }}</span>
        <p class="usage-hint">{{ textFor('workflow.usage.setVariable.refExampleDesc') }}</p>
        <pre class="usage-example-code">{{ SET_VARIABLE_REF_HINT }}</pre>
      </div>
    </template>

    <template v-else-if="nodeType === 'push'">
      <p class="usage-text">{{ t('workflow.usage.push.usage') }}</p>
      <p class="usage-hint">{{ textFor('workflow.usage.push.hint') }}</p>

      <div v-if="pushContentExamples.length" class="usage-examples">
        <span class="usage-examples-label">{{ t('workflow.usage.examples') }}</span>
        <div class="usage-example-list">
          <button
            v-for="example in pushContentExamples"
            :key="example.id"
            type="button"
            class="usage-example-btn"
            :disabled="readonly"
            @click="emit('applyContent', example.content)"
          >
            {{ example.label }}
          </button>
        </div>
      </div>

      <div
        v-for="example in pushContentExamples"
        :key="`preview-${example.id}`"
        class="usage-example-block"
      >
        <span class="usage-example-name">{{ example.label }}</span>
        <pre class="usage-example-code">{{ example.content }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applyContent', example.content)"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>
    </template>

    <template v-else-if="nodeType === 'tool' && toolName">
      <p v-if="toolUsageText" class="usage-text">{{ toolUsageText }}</p>

      <div class="usage-variable-diff">
        <span class="usage-examples-label">{{ t('workflow.usage.variableDiffTitle') }}</span>
        <p class="usage-text">{{ textFor('workflow.usage.variableDiffInput') }}</p>
        <p class="usage-text">{{ textFor('workflow.usage.variableDiffLast') }}</p>
      </div>

      <div v-if="toolExamples.length" class="usage-examples">
        <span class="usage-examples-label">{{ t('workflow.usage.examples') }}</span>
        <div class="usage-example-list">
          <button
            v-for="example in toolExamples"
            :key="example.id"
            type="button"
            class="usage-example-btn"
            :disabled="readonly"
            @click="emit('applyArguments', example.argumentsJson)"
          >
            {{ example.label }}
          </button>
        </div>
      </div>

      <div
        v-for="example in toolExamples"
        :key="`preview-${example.id}`"
        class="usage-example-block"
      >
        <span class="usage-example-name">{{ example.label }}</span>
        <p v-if="example.hint" class="usage-hint">{{ example.hint }}</p>
        <pre class="usage-example-code">{{ example.argumentsJson }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applyArguments', example.argumentsJson)"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ textFor('workflow.usage.variableExamples.input.label') }}</span>
        <p class="usage-hint">{{ t('workflow.usage.variableExamples.input.desc') }}</p>
        <pre class="usage-example-code">{{ toolInputRefJson }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applyArguments', toolInputRefJson)"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>

      <div class="usage-example-block">
        <span class="usage-example-name">{{ textFor('workflow.usage.variableExamples.last.label') }}</span>
        <p class="usage-hint">{{ t('workflow.usage.variableExamples.last.desc') }}</p>
        <pre class="usage-example-code">{{ toolLastRefJson }}</pre>
        <button
          v-if="!readonly"
          type="button"
          class="usage-apply-btn"
          @click="emit('applyArguments', toolLastRefJson)"
        >
          {{ t('workflow.usage.applyExample') }}
        </button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.usage-guide {
  margin: 0.25rem 0 1rem;
  padding: 0.65rem 0.6rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.06);
  user-select: text;
  -webkit-user-select: text;
}

.usage-guide h4 {
  margin: 0 0 0.5rem;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-muted);
}

.usage-text {
  margin: 0 0 0.45rem;
  font-size: var(--text-xs);
  line-height: 1.5;
  color: var(--text-secondary);
}

.usage-hint {
  margin: 0 0 0.65rem;
  font-size: var(--text-xs);
  line-height: 1.45;
  color: var(--text-faint);
}

.usage-variable-diff {
  margin-bottom: 0.65rem;
  padding: 0.45rem 0.5rem;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.45);
}

.usage-variable-diff .usage-text:last-child {
  margin-bottom: 0;
}

.usage-examples {
  margin-bottom: 0.65rem;
}

.usage-examples-label {
  display: block;
  margin-bottom: 0.35rem;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-muted);
}

.usage-example-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.usage-example-btn {
  padding: 0.2rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  box-shadow: none;
  cursor: pointer;
  user-select: none;
}

.usage-example-btn:hover:not(:disabled) {
  border-color: rgba(184, 149, 106, 0.45);
  background: rgba(184, 149, 106, 0.1);
}

.usage-example-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.usage-example-block {
  margin-top: 0.55rem;
  padding-top: 0.55rem;
  border-top: 1px dashed rgba(184, 149, 106, 0.25);
}

.usage-example-block:first-of-type {
  margin-top: 0;
  padding-top: 0;
  border-top: none;
}

.usage-example-name {
  display: block;
  margin-bottom: 0.3rem;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-muted);
}

.usage-example-code {
  margin: 0 0 0.4rem;
  padding: 0.45rem 0.5rem;
  border-radius: 6px;
  background: var(--bg-deep);
  font-size: var(--text-xs);
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-secondary);
  max-height: 120px;
  overflow-y: auto;
  user-select: text;
  -webkit-user-select: text;
}

.usage-apply-btn {
  padding: 0.2rem 0.5rem;
  font-size: var(--text-xs);
  box-shadow: none;
  user-select: none;
}
</style>
