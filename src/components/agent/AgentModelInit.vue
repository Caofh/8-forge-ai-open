<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { isIpcAvailable } from '@/bridge/client'
import logoUrl from '@/assets/images/logo-128*128.png'
import type {
  AgentConfig,
  ExternalModelConfigCandidate,
  ExternalModelConfigScanResult,
} from '@shared/agents/types'

const emit = defineEmits<{
  imported: [config: AgentConfig]
  'open-settings': []
}>()

const { t } = useI18n({ useScope: 'global' })
const loading = ref(true)
const importing = ref(false)
const error = ref('')
const scanResult = ref<ExternalModelConfigScanResult>({
  sources: [],
  candidates: [],
})
const selectedIds = ref<string[]>([])

const selectedCandidates = computed(() => {
  const selected = new Set(selectedIds.value)
  return scanResult.value.candidates.filter((candidate) => selected.has(candidate.id))
})

const hasCandidates = computed(() => scanResult.value.candidates.length > 0)
const detectedSourceCount = computed(
  () => scanResult.value.sources.filter((source) => source.exists).length,
)
const rawCandidateCount = computed(() =>
  scanResult.value.sources.reduce((total, source) => total + source.candidateCount, 0),
)

function maskApiKey(apiKey: string) {
  const trimmed = apiKey.trim()
  if (trimmed.length <= 10) return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`
  return `${trimmed.slice(0, 6)}••••••${trimmed.slice(-4)}`
}

function sourceStatus(source: ExternalModelConfigScanResult['sources'][number]) {
  if (!source.exists) return t('agent.initSourceMissing')
  if (!source.candidateCount) return t('agent.initSourceIncomplete')
  return t('agent.initSourceReady', { count: source.candidateCount })
}

function toggleCandidate(candidate: ExternalModelConfigCandidate, checked: boolean) {
  if (checked) {
    if (!selectedIds.value.includes(candidate.id)) selectedIds.value.push(candidate.id)
    return
  }
  selectedIds.value = selectedIds.value.filter((id) => id !== candidate.id)
}

function selectAll() {
  selectedIds.value = scanResult.value.candidates.map((candidate) => candidate.id)
}

function clearSelection() {
  selectedIds.value = []
}

async function scan() {
  if (!isIpcAvailable()) {
    loading.value = false
    error.value = ''
    scanResult.value = { sources: [], candidates: [] }
    selectedIds.value = []
    return
  }
  loading.value = true
  error.value = ''
  try {
    scanResult.value = await bridge.agent.scanExternalModelConfigs()
    selectAll()
  } catch (scanError) {
    error.value = scanError instanceof Error ? scanError.message : String(scanError)
  } finally {
    loading.value = false
  }
}

async function importSelected() {
  if (!selectedCandidates.value.length || importing.value) return
  importing.value = true
  error.value = ''
  try {
    const config = await bridge.agent.importExternalModelConfigs(selectedCandidates.value)
    emit('imported', config)
  } catch (importError) {
    error.value = importError instanceof Error ? importError.message : String(importError)
  } finally {
    importing.value = false
  }
}

onMounted(() => {
  void scan()
})
</script>

<template>
  <section class="agent-model-init">
    <div class="agent-model-init-card">
      <div class="agent-model-init-hero" aria-hidden="true">
        <img class="agent-model-init-logo" :src="logoUrl" alt="" />
      </div>
      <div class="agent-model-init-head">
        <p class="agent-model-init-kicker">{{ t('agent.initKicker') }}</p>
        <h2>{{ t('agent.initTitle') }}</h2>
        <p>{{ t('agent.initDesc') }}</p>
      </div>

      <div class="agent-model-init-sources">
        <div
          v-for="source in scanResult.sources"
          :key="source.id"
          class="agent-model-init-source"
          :class="{ ready: source.candidateCount > 0, missing: !source.exists }"
        >
          <strong>{{ source.label }}</strong>
          <span>{{ sourceStatus(source) }}</span>
        </div>
      </div>

      <div v-if="loading" class="agent-model-init-state">
        {{ t('agent.initScanning') }}
      </div>
      <div v-else-if="error" class="agent-model-init-error">
        {{ error }}
      </div>
      <div v-else-if="hasCandidates" class="agent-model-init-results">
        <div class="agent-model-init-results-head">
          <div>
            <strong>{{ t('agent.initFoundTitle', { count: scanResult.candidates.length }) }}</strong>
            <span>
              {{ t('agent.initFoundDesc', {
                count: detectedSourceCount,
                rawCount: rawCandidateCount,
                dedupedCount: scanResult.candidates.length,
              }) }}
            </span>
          </div>
          <div class="agent-model-init-selection-actions">
            <button type="button" @click="selectAll">{{ t('agent.initSelectAll') }}</button>
            <button type="button" @click="clearSelection">{{ t('agent.initClearSelection') }}</button>
          </div>
        </div>

        <div class="agent-model-init-list">
          <label
            v-for="candidate in scanResult.candidates"
            :key="candidate.id"
            class="agent-model-init-item"
          >
            <input
              type="checkbox"
              :checked="selectedIds.includes(candidate.id)"
              @change="toggleCandidate(candidate, ($event.target as HTMLInputElement).checked)"
            />
            <span class="agent-model-init-item-main">
              <span class="agent-model-init-item-title">
                <strong>{{ candidate.name }}</strong>
                <em>{{ candidate.source }}</em>
              </span>
              <span class="agent-model-init-grid">
                <span><b>{{ t('agent.baseUrl') }}</b>{{ candidate.baseUrl }}</span>
                <span><b>{{ t('agent.modelId') }}</b>{{ candidate.modelId }}</span>
                <span><b>{{ t('agent.apiKey') }}</b>{{ maskApiKey(candidate.apiKey) }}</span>
                <span><b>{{ t('agent.protocol') }}</b>{{ candidate.protocol }}</span>
              </span>
            </span>
          </label>
        </div>
      </div>
      <div v-else class="agent-model-init-empty">
        <strong>{{ t('agent.initEmptyTitle') }}</strong>
        <p>{{ t('agent.initEmptyDesc') }}</p>
      </div>

      <div class="agent-model-init-actions">
        <button type="button" class="btn-ghost" :disabled="loading || importing" @click="scan">
          {{ t('agent.initRescan') }}
        </button>
        <button type="button" class="btn-ghost" @click="emit('open-settings')">
          {{ t('agent.initManual') }}
        </button>
        <button
          type="button"
          class="btn-primary"
          :disabled="loading || importing || !selectedCandidates.length"
          @click="importSelected"
        >
          {{ importing ? t('common.loading') : t('agent.initImport', { count: selectedCandidates.length }) }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.agent-model-init {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2rem;
  overflow: hidden;
}

.agent-model-init-card {
  display: flex;
  flex-direction: column;
  min-height: 0;
  width: min(880px, 100%);
  height: 100%;
  max-height: 100%;
  padding: 1.3rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 24px;
  background:
    radial-gradient(circle at 50% 0%, rgba(255, 255, 255, 0.82), transparent 46%),
    linear-gradient(145deg, rgba(255, 255, 255, 0.74), rgba(247, 242, 234, 0.84)),
    var(--surface-raised);
  box-shadow: var(--shadow-raised), 0 18px 50px rgba(82, 68, 52, 0.12);
}

.agent-model-init-hero {
  flex-shrink: 0;
  display: flex;
  justify-content: center;
  margin-bottom: 0.85rem;
}

.agent-model-init-logo {
  display: block;
  width: 4rem;
  height: 4rem;
  object-fit: cover;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.94),
    inset 0 -10px 20px rgba(184, 149, 106, 0.1),
    0 14px 26px rgba(82, 68, 52, 0.14);
}

.agent-model-init-head {
  flex-shrink: 0;
  text-align: center;
  color: var(--text-secondary);
}

.agent-model-init-kicker {
  margin: 0 0 0.25rem;
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 800;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.agent-model-init-head h2 {
  margin: 0;
  color: var(--text);
  font-size: 23px;
}

.agent-model-init-head p {
  margin: 0.45rem auto 0;
  max-width: 34rem;
  line-height: 1.7;
  font-weight: 600;
}

.agent-model-init-sources {
  flex-shrink: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 0.55rem;
  margin: 1.1rem 0;
}

.agent-model-init-source {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.54);
  color: var(--text-faint);
}

.agent-model-init-source.ready {
  border-color: rgba(87, 157, 110, 0.24);
  background: rgba(87, 157, 110, 0.08);
  color: var(--success-text);
}

.agent-model-init-source.missing {
  opacity: 0.62;
}

.agent-model-init-source strong {
  color: var(--text-secondary);
}

.agent-model-init-source span {
  font-size: var(--text-xs);
}

.agent-model-init-state,
.agent-model-init-empty,
.agent-model-init-error {
  padding: 1rem;
  border: 1px dashed rgba(184, 149, 106, 0.26);
  border-radius: 16px;
  text-align: center;
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.44);
}

.agent-model-init-error {
  color: var(--danger);
  border-color: rgba(199, 91, 91, 0.28);
  background: var(--danger-light);
}

.agent-model-init-empty p {
  margin: 0.4rem 0 0;
}

.agent-model-init-results {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.46);
  overflow: hidden;
}

.agent-model-init-results-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.75rem 0.85rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.14);
}

.agent-model-init-results-head div:first-child {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}

.agent-model-init-results-head span {
  color: var(--text-faint);
  font-size: var(--text-xs);
}

.agent-model-init-selection-actions {
  display: inline-flex;
  gap: 0.45rem;
}

.agent-model-init-selection-actions button {
  padding: 0.25rem 0.5rem;
  font-size: var(--text-xs);
  box-shadow: none;
}

.agent-model-init-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0.65rem;
}

.agent-model-init-item {
  display: flex;
  gap: 0.65rem;
  padding: 0.65rem;
  border: 1px solid transparent;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.54);
}

.agent-model-init-item + .agent-model-init-item {
  margin-top: 0.5rem;
}

.agent-model-init-item:has(input:checked) {
  border-color: rgba(184, 149, 106, 0.28);
  background: rgba(184, 149, 106, 0.08);
}

.agent-model-init-item input {
  margin-top: 0.15rem;
}

.agent-model-init-item-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.agent-model-init-item-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.agent-model-init-item-title strong {
  color: var(--text);
}

.agent-model-init-item-title em {
  flex-shrink: 0;
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-style: normal;
}

.agent-model-init-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.35rem 0.75rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.agent-model-init-grid span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent-model-init-grid b {
  margin-right: 0.35rem;
  color: var(--text-faint);
  font-weight: 600;
}

.agent-model-init-actions {
  flex-shrink: 0;
  display: flex;
  justify-content: flex-end;
  gap: 0.65rem;
  margin-top: 1rem;
}

@media (max-width: 760px) {
  .agent-model-init {
    padding: 1rem;
  }

  .agent-model-init-results-head,
  .agent-model-init-actions {
    align-items: stretch;
    flex-direction: column;
  }

  .agent-model-init-grid {
    grid-template-columns: 1fr;
  }
}
</style>
