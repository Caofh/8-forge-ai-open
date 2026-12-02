<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { attachmentFileType, formatBytes, isPersistedImageAttachment } from '@shared/agents/attachments'
import type { MessageAttachment } from '@shared/agents/types'
import { imageItemFromAttachment, useImagePreview } from '@/composables/useImagePreview'

const props = defineProps<{
  attachments?: MessageAttachment[]
}>()

const emit = defineEmits<{
  'open-file': [item: MessageAttachment]
  'open-code-review': [item: MessageAttachment]
}>()

const { t } = useI18n({ useScope: 'global' })
const { open } = useImagePreview()
const items = computed(() => props.attachments ?? [])

function imageSrc(item: MessageAttachment) {
  return `data:${item.mimeType};base64,${item.data}`
}

function attachmentType(item: MessageAttachment) {
  return attachmentFileType(item.name)
}

function openImage(item: MessageAttachment) {
  if (!isPersistedImageAttachment(item)) return
  open(imageItemFromAttachment(item))
}
</script>

<template>
  <div v-if="items.length" class="message-attachments">
    <div
      v-for="item in items"
      :key="item.id"
      class="attachment-item"
      :class="[item.kind, `attachment-type-${attachmentType(item)}`]"
    >
      <img
        v-if="item.kind === 'image' && isPersistedImageAttachment(item)"
        class="attachment-image"
        data-copyable-image="true"
        :src="imageSrc(item)"
        :alt="item.name"
        :title="item.name"
        @click="openImage(item)"
      />
      <div
        v-else-if="item.kind === 'image'"
        class="attachment-file attachment-missing"
        :title="t('agent.attachmentUnavailable')"
      >
        <svg class="file-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path
            fill="currentColor"
            d="M4 1.5h5.5L13 5v9.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1zm5.5 0V5H13L9.5 1.5z"
          />
        </svg>
        <div class="file-meta">
          <span class="file-name">{{ item.name }}</span>
          <span class="file-size">{{ t('agent.attachmentUnavailable') }}</span>
        </div>
      </div>
      <button
        v-else-if="item.kind === 'code-review'"
        type="button"
        class="attachment-file code-review-attachment-file"
        :aria-label="t('agent.codeReviewResultOpen', { name: item.name })"
        @click="emit('open-code-review', item)"
      >
        <span class="file-mark code-review-file-mark" aria-hidden="true">CR</span>
        <span class="file-meta">
          <span class="file-name">{{ item.name }}</span>
          <span class="file-size">{{ t('agent.codeReviewAttachmentMeta') }}</span>
        </span>
        <span class="file-zoom" aria-hidden="true">
          <svg viewBox="0 0 16 16">
            <circle cx="6.8" cy="6.8" r="3.8" fill="none" stroke="currentColor" stroke-width="1.5" />
            <path d="m9.7 9.7 3.2 3.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          </svg>
        </span>
      </button>
      <button
        v-else
        type="button"
        class="attachment-file"
        :aria-label="`${t('agent.projectSideTabFileViewer')}: ${item.name}`"
        @click="emit('open-file', item)"
      >
        <span class="file-mark" aria-hidden="true">{{ attachmentType(item) }}</span>
        <span class="file-meta">
          <span class="file-name">{{ item.name }}</span>
          <span class="file-size">{{ attachmentType(item).toUpperCase() }} · {{ formatBytes(item.size) }}</span>
        </span>
        <span class="file-zoom" aria-hidden="true">
          <svg viewBox="0 0 16 16">
            <circle cx="6.8" cy="6.8" r="3.8" fill="none" stroke="currentColor" stroke-width="1.5" />
            <path d="m9.7 9.7 3.2 3.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          </svg>
        </span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.message-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
}

.attachment-item {
  --attachment-accent: #64748b;
  --attachment-soft: #f1f5f9;
  --attachment-border: rgba(100, 116, 139, 0.3);
  overflow: hidden;
  border: 1px solid var(--attachment-border);
  border-radius: 7px;
  background: #fff;
  box-shadow: 0 3px 10px rgba(52, 58, 68, 0.08);
  transition: transform var(--transition-fast), box-shadow var(--transition-normal);
}

.attachment-type-csv { --attachment-accent: #0f766e; --attachment-soft: #e6f6f3; --attachment-border: rgba(15, 118, 110, 0.28); }
.attachment-type-docx { --attachment-accent: #2563a9; --attachment-soft: #eaf2fb; --attachment-border: rgba(37, 99, 169, 0.28); }
.attachment-type-html { --attachment-accent: #c2410c; --attachment-soft: #fff0e8; --attachment-border: rgba(194, 65, 12, 0.28); }
.attachment-type-js { --attachment-accent: #8a6800; --attachment-soft: #fff7cf; --attachment-border: rgba(138, 104, 0, 0.3); }
.attachment-type-json { --attachment-accent: #6d4bb8; --attachment-soft: #f2edfc; --attachment-border: rgba(109, 75, 184, 0.28); }
.attachment-type-md { --attachment-accent: #176b87; --attachment-soft: #e9f6fa; --attachment-border: rgba(23, 107, 135, 0.28); }
.attachment-type-pdf { --attachment-accent: #c9363e; --attachment-soft: #fff0f1; --attachment-border: rgba(201, 54, 62, 0.28); }
.attachment-type-png { --attachment-accent: #a23b72; --attachment-soft: #fbeef5; --attachment-border: rgba(162, 59, 114, 0.28); }
.attachment-type-txt { --attachment-accent: #596579; --attachment-soft: #eef1f5; --attachment-border: rgba(89, 101, 121, 0.28); }
.attachment-type-xlsx { --attachment-accent: #287647; --attachment-soft: #e9f5ed; --attachment-border: rgba(40, 118, 71, 0.28); }

.attachment-item:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-raised-sm);
}

.attachment-image {
  display: block;
  max-width: 200px;
  max-height: 140px;
  object-fit: cover;
  cursor: zoom-in;
  transition: transform 0.6s var(--ease-out);
}

.attachment-image:hover {
  transform: scale(1.06);
}

.attachment-file {
  position: relative;
  display: grid;
  grid-template-columns: 2.25rem minmax(0, 1fr);
  align-items: center;
  gap: 0.58rem;
  width: 190px;
  min-height: 64px;
  padding: 0.5rem 0.62rem;
  overflow: hidden;
  border: 0;
  border-radius: 0;
  background: linear-gradient(135deg, #fff 52%, var(--attachment-soft));
  box-shadow: none;
  color: inherit;
  cursor: zoom-in;
  text-align: left;
}

.attachment-file:hover {
  transform: none;
}

.file-zoom {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(28, 34, 43, 0.5);
  color: #fff;
  opacity: 0;
  transition: opacity var(--transition-fast);
}

.attachment-file:hover .file-zoom,
.attachment-file:focus-visible .file-zoom {
  opacity: 1;
}

.file-zoom svg {
  width: 1.5rem;
  height: 1.5rem;
  filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.28));
}

.attachment-missing {
  opacity: 0.72;
  border-style: dashed;
}

.file-icon {
  flex-shrink: 0;
  width: 1.25rem;
  height: 1.25rem;
  color: var(--attachment-accent);
}

.file-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.25rem;
  height: 2.7rem;
  border: 1px solid var(--attachment-border);
  border-radius: 5px;
  background: var(--attachment-soft);
  color: var(--attachment-accent);
  font-size: 8.5px;
  font-weight: 950;
  text-transform: uppercase;
}

.file-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.file-name {
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-size {
  color: var(--attachment-accent);
  font-size: var(--text-xs);
  font-weight: 750;
}

.code-review-attachment-file {
  width: 218px;
  border: 0;
  background: linear-gradient(135deg, #f8fffb 0%, #e8f5ed 100%);
}

.code-review-file-mark {
  border-color: rgba(77, 125, 99, 0.28);
  background: rgba(77, 125, 99, 0.12);
  color: #3f6f59;
  font-size: 10px;
  letter-spacing: 0.04em;
}

.code-review-attachment-file .file-size {
  color: #3f6f59;
  font-weight: 850;
}
</style>
