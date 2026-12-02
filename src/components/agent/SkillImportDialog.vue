<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bridge } from '@/bridge'
import { translateError } from '@/i18n/utils/translate'
import type { SkillImportResult, SkillPackagePreview } from '@shared/agents/skill-types'

/**
 * 「导入 Skill 压缩包」弹窗（全局设置 / 项目 Skill 配置共用）。
 *
 * 流程刻意分三步，避免用户点了按钮就直接落盘：
 *  1. 先弹说明，只支持 .zip（包内需含 SKILL.md）；
 *  2. 用户点「选择 zip 压缩包」才弹系统文件框，选中后解析成预览（只读，不写盘）；
 *  3. 用户点「确认导入」才真正解包。
 *
 * 传 projectId 时解包到该项目的 `.agents/skills`，不传则是全局 `agents/skills`。
 * 组件自身不写启用列表：项目级启用的 id 存在项目记录里，由父组件决定要不要勾上。
 */
const props = defineProps<{
  open: boolean
  /** 项目级导入目标；不传 = 全局 */
  projectId?: string
}>()

const emit = defineEmits<{
  close: []
  imported: [result: SkillImportResult]
}>()

const { t, te } = useI18n({ useScope: 'global' })

const picking = ref(false)
const importing = ref(false)
const preview = ref<SkillPackagePreview | null>(null)
const error = ref('')

function reset() {
  picking.value = false
  importing.value = false
  preview.value = null
  error.value = ''
}

watch(
  () => props.open,
  (open) => {
    if (open) reset()
  },
  { immediate: true },
)

function close() {
  if (importing.value) return
  emit('close')
}

/** 弹系统文件选择框；选中后先解析成预览信息，解析失败就在弹窗里报错，允许重新选。 */
async function pickFile() {
  picking.value = true
  error.value = ''
  try {
    const filePath = await bridge.agent.pickSkillPackageFile()
    if (!filePath) return
    const result = await bridge.agent.previewSkillPackage(filePath, props.projectId)
    // 选文件 / 解析期间用户可能已经把弹窗关掉了，这时不要再把预览塞回去
    if (props.open) preview.value = result
  } catch (e) {
    preview.value = null
    if (props.open) {
      error.value = translateError({ t, te }, e instanceof Error ? e.message : String(e))
    }
  } finally {
    picking.value = false
  }
}

/** 底部的「确认导入」：这一步才真正解包。 */
async function confirm() {
  const current = preview.value
  if (!current || importing.value) return
  importing.value = true
  error.value = ''
  try {
    const result = await bridge.agent.importSkillPackage(current.filePath, props.projectId)
    emit('imported', result)
    emit('close')
  } catch (e) {
    error.value = translateError({ t, te }, e instanceof Error ? e.message : String(e))
  } finally {
    importing.value = false
  }
}

/** 字节数转成弹窗里好读的大小文案。 */
function formatFileSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="open" class="skills-detail-overlay" @click.self="close">
      <div class="skills-detail-modal skills-import-modal">
        <header class="skills-detail-header">
          <div>
            <h3>{{ t('agent.skillsImportTitle') }}</h3>
            <p class="skills-import-hint">{{ t('agent.skillsImportHint') }}</p>
          </div>
          <button type="button" class="skills-close-btn" @click="close">×</button>
        </header>

        <div v-if="error" class="skills-inline-error">{{ error }}</div>

        <div v-if="!preview" class="skills-import-picker">
          <button
            type="button"
            class="skills-import-pick-btn"
            :disabled="picking"
            @click="pickFile"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path
                fill="currentColor"
                d="M8 1.5 11.5 5H9.25v4.5h-2.5V5H4.5L8 1.5ZM2.75 11h1.5v1.5h7.5V11h1.5v2a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1v-2Z"
              />
            </svg>
            {{ picking ? t('agent.skillsImportPicking') : t('agent.skillsImportChooseFile') }}
          </button>
          <p class="skills-import-picker-tip">{{ t('agent.skillsImportChooseFileTip') }}</p>
        </div>

        <template v-else>
          <dl class="skills-import-preview">
            <div class="skills-import-preview-row">
              <dt>{{ t('agent.skillId') }}</dt>
              <dd class="is-mono">{{ preview.skill.id }}</dd>
            </div>
            <div class="skills-import-preview-row">
              <dt>{{ t('agent.skillName') }}</dt>
              <dd>{{ preview.skill.name || preview.skill.id }}</dd>
            </div>
            <div class="skills-import-preview-row">
              <dt>{{ t('agent.skillDescription') }}</dt>
              <dd>{{ preview.skill.description || t('agent.skillsImportNoDescription') }}</dd>
            </div>
            <div class="skills-import-preview-row">
              <dt>{{ t('agent.skillEntryLabel') }}</dt>
              <dd class="is-mono">{{ preview.skill.entryPath || 'SKILL.md' }}</dd>
            </div>
            <div class="skills-import-preview-row">
              <dt>{{ t('agent.skillsImportPackage') }}</dt>
              <dd class="is-mono">
                {{ preview.fileName }}
                <span class="skills-import-file-meta">
                  {{ t('agent.skillsImportFileMeta', {
                    size: formatFileSize(preview.fileSize),
                    count: preview.fileCount,
                  }) }}
                </span>
              </dd>
            </div>
          </dl>

          <p v-if="preview.replaced" class="skills-import-warn">
            {{ t('agent.skillsImportReplaceWarn', { id: preview.skill.id }) }}
          </p>

          <div class="skills-import-actions">
            <button type="button" :disabled="importing" @click="pickFile">
              {{ t('agent.skillsImportReselect') }}
            </button>
          </div>
        </template>

        <div class="skills-import-footer">
          <button type="button" :disabled="importing" @click="close">
            {{ t('common.cancel') }}
          </button>
          <button
            type="button"
            class="btn-primary"
            :disabled="!preview || importing"
            @click="confirm"
          >
            {{ importing ? t('agent.skillsImporting') : t('agent.skillsImportConfirm') }}
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
/* 与 GlobalSkillsPanel 的详情弹窗共用同一套视觉；本组件自带样式，便于两处复用。 */
.skills-detail-overlay {
  position: fixed;
  inset: 0;
  z-index: 140;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(58, 54, 50, 0.35);
  backdrop-filter: blur(4px);
  padding: 1rem;
}

.skills-detail-modal {
  width: min(640px, 92vw);
  max-height: min(78vh, 720px);
  display: flex;
  flex-direction: column;
  padding: 1rem 1.1rem;
  border-radius: var(--radius-xl);
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.skills-detail-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.75rem;
}

.skills-detail-header h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}

.skills-close-btn {
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  border: none;
  background: transparent;
  font-size: 20px;
  line-height: 1;
  color: var(--text-muted);
  box-shadow: none;
}

.skills-import-modal {
  width: min(520px, 92vw);
  max-height: min(82vh, 640px);
}

.skills-import-hint {
  margin: 0.35rem 0 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--text-muted);
}

.skills-import-picker {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.6rem;
  padding: 1.5rem 1rem;
  border: 1px dashed rgba(184, 149, 106, 0.45);
  border-radius: var(--radius-md);
  background: var(--primary-light);
}

.skills-import-pick-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 13.5px;
}

.skills-import-pick-btn svg {
  width: 0.95rem;
  height: 0.95rem;
  flex-shrink: 0;
}

.skills-import-picker-tip {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
  text-align: center;
}

.skills-import-preview {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  overflow-y: auto;
}

.skills-import-preview-row {
  display: grid;
  grid-template-columns: 84px 1fr;
  gap: 0.6rem;
  align-items: start;
}

.skills-import-preview-row dt {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.6;
  color: var(--text-muted);
}

.skills-import-preview-row dd {
  margin: 0;
  min-width: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text);
  word-break: break-word;
}

.skills-import-preview-row dd.is-mono {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12.5px;
}

.skills-import-file-meta {
  margin-left: 0.35rem;
  font-family: inherit;
  font-size: 11.5px;
  color: var(--text-faint);
}

.skills-import-warn {
  margin: 0.75rem 0 0;
  padding: 0.5rem 0.65rem;
  border-radius: var(--radius-sm);
  border: 1px solid rgba(199, 91, 91, 0.28);
  background: var(--danger-light);
  color: var(--danger);
  font-size: 12.5px;
  line-height: 1.5;
}

.skills-import-actions {
  display: flex;
  justify-content: flex-start;
  margin-top: 0.75rem;
}

.skills-import-footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 1rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--border);
}

.skills-inline-error {
  margin-bottom: 0.75rem;
  padding: 0.55rem 0.7rem;
  border-radius: var(--radius-sm);
  background: var(--danger-light);
  color: var(--danger);
  font-size: 13px;
}

.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: opacity 0.2s ease;
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;
}
</style>
