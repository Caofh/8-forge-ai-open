<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const imeComposing = ref(false)

function handleCompositionStart() {
  imeComposing.value = true
}

function handleCompositionEnd() {
  imeComposing.value = false
}

function handleCreateEnterKeydown(event: KeyboardEvent) {
  if (imeComposing.value || event.isComposing || event.keyCode === 229) return
  emit('confirm-create')
}

function handleTemplateEnterKeydown(event: KeyboardEvent) {
  if (imeComposing.value || event.isComposing || event.keyCode === 229) return
  emit('confirm-template')
}

const props = defineProps<{
  showCreate: boolean
  createName: string
  pendingDeleteId: string | null
  pendingDeleteName: string
  showTemplate: boolean
  templateName: string
}>()

const emit = defineEmits<{
  'update:createName': [value: string]
  'update:templateName': [value: string]
  'cancel-create': []
  'confirm-create': []
  'cancel-delete': []
  'confirm-delete': []
  'cancel-template': []
  'confirm-template': []
}>()

const { t } = useI18n({ useScope: 'global' })

const createNameModel = computed({
  get: () => props.createName,
  set: (value: string) => emit('update:createName', value),
})

const templateNameModel = computed({
  get: () => props.templateName,
  set: (value: string) => emit('update:templateName', value),
})
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="showCreate" class="modal-overlay">
      <div class="modal confirm-modal" @click.stop>
        <h2>{{ t('workflow.create') }}</h2>
        <label class="field">
          <span>{{ t('workflow.createPrompt') }}</span>
          <input
            v-model="createNameModel"
            class="ui-focus-ring"
            type="text"
            :placeholder="t('workflow.defaultName')"
            @compositionstart="handleCompositionStart"
            @compositionend="handleCompositionEnd"
            @keydown.enter="handleCreateEnterKeydown"
          />
        </label>
        <div class="modal-actions">
          <button type="button" @click="emit('cancel-create')">
            {{ t('common.cancel') }}
          </button>
          <button type="button" class="btn-primary" @click="emit('confirm-create')">
            {{ t('common.create') }}
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <Transition name="modal-fade">
    <div v-if="pendingDeleteId" class="modal-overlay">
      <div class="modal confirm-modal" @click.stop>
        <h2>{{ t('common.delete') }}</h2>
        <p class="confirm-message">
          {{ t('workflow.deleteConfirm') }}
          <strong v-if="pendingDeleteName">{{ pendingDeleteName }}</strong>
        </p>
        <div class="modal-actions">
          <button type="button" @click="emit('cancel-delete')">
            {{ t('common.cancel') }}
          </button>
          <button type="button" class="btn-danger" @click="emit('confirm-delete')">
            {{ t('common.delete') }}
          </button>
        </div>
      </div>
    </div>
  </Transition>

  <Transition name="modal-fade">
    <div v-if="showTemplate" class="modal-overlay">
      <div class="modal confirm-modal" @click.stop>
        <h2>{{ t('workflow.saveAsTemplate') }}</h2>
        <label class="field">
          <span>{{ t('workflow.templateNamePrompt') }}</span>
          <input
            v-model="templateNameModel"
            class="ui-focus-ring"
            type="text"
            @compositionstart="handleCompositionStart"
            @compositionend="handleCompositionEnd"
            @keydown.enter="handleTemplateEnterKeydown"
          />
        </label>
        <div class="modal-actions">
          <button type="button" @click="emit('cancel-template')">
            {{ t('common.cancel') }}
          </button>
          <button type="button" class="btn-primary" @click="emit('confirm-template')">
            {{ t('common.save') }}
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
}

.btn-danger {
  background: linear-gradient(145deg, #d46a6a 0%, #c75b5b 55%, #b04a4a 100%);
  color: #fff;
  border: none;
}
.btn-danger:hover {
  color: #fff;
}

.confirm-modal h2 {
  margin: 0 0 0.75rem;
  font-size: var(--text-2xl);
  color: var(--text-heading);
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
  z-index: 140;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 0.22s var(--ease-out);
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}

.modal {
  width: min(420px, 90vw);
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
}

.field > span {
  font-weight: 600;
  color: var(--text-secondary);
}

.field input {
  padding: 0.55rem 0.8rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: var(--text-base);
  background: var(--bg-deep);
  color: var(--text);
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}
</style>
