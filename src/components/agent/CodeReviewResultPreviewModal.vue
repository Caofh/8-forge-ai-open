<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from "vue"
import { useI18n } from "vue-i18n"
import MessageContent from "./MessageContent.vue"
import type { MessageAttachment } from "@shared/agents/types"

type ReviewCommit = {
  shortHash: string
  subject: string
  author?: string
  date?: string
}

type ReviewChange = {
  status: string
  path: string
  binary?: boolean
}

const { t } = useI18n({ useScope: "global" })

type ReviewPayload = {
  sourceBranch: string
  targetBranch: string
  commits: ReviewCommit[]
  changes: ReviewChange[]
  reviewMarkdown: string
}

function formatCommitDate(date?: string) {
  if (!date) return t("agent.codeReviewUnknownTime")
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2}):(\d{2})/)
  if (match) {
    const [, year, month, day, hours, minutes, seconds] = match
    return `${year}:${month}:${day} ${hours}:${minutes}:${seconds}`
  }
  return date
}

const props = defineProps<{
  attachment: MessageAttachment | null
}>()

const emit = defineEmits<{
  close: []
}>()

function close() {
  emit("close")
}

function handleKeydown(event: KeyboardEvent) {
  if (!props.attachment || event.key !== "Escape") return
  event.preventDefault()
  close()
}

function decodePayload(attachment: MessageAttachment): ReviewPayload | null {
  if (attachment.kind !== "code-review" || !attachment.data) return null
  try {
    const binary = atob(attachment.data)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<ReviewPayload>
    if (!Array.isArray(parsed.commits) || !Array.isArray(parsed.changes) || typeof parsed.reviewMarkdown !== "string") {
      return null
    }
    return {
      sourceBranch: String(parsed.sourceBranch ?? ""),
      targetBranch: String(parsed.targetBranch ?? ""),
      commits: parsed.commits as ReviewCommit[],
      changes: parsed.changes as ReviewChange[],
      reviewMarkdown: parsed.reviewMarkdown,
    }
  } catch {
    return null
  }
}

function stripGeneratedReviewSections(markdown: string) {
  const lines = markdown.split("\n")
  const kept: string[] = []
  let skippedLevel: number | null = null

  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+)\s*$/)
    if (heading) {
      const level = heading[1].length
      const title = heading[2].replace(/[：:]\s*$/, "").trim().toLocaleLowerCase()
      const isGeneratedOverview = /^(commits?|changes?|变更全景|提交记录|文件变化)$/.test(title)
      if (skippedLevel !== null && level <= skippedLevel) skippedLevel = null
      if (isGeneratedOverview) {
        skippedLevel = level
        continue
      }
    }
    if (skippedLevel === null) kept.push(line)
  }

  return kept.join("\n").replace(/^\s*---\s*\n+/, "").trim()
}

const reviewPayload = computed(() => (props.attachment ? decodePayload(props.attachment) : null))
const conclusion = computed(() => {
  const markdown = reviewPayload.value?.reviewMarkdown
  return markdown ? stripGeneratedReviewSections(markdown) : ""
})

onMounted(() => document.addEventListener("keydown", handleKeydown))
onBeforeUnmount(() => document.removeEventListener("keydown", handleKeydown))

watch(
  () => props.attachment,
  (attachment) => {
    document.body.style.overflow = attachment ? "hidden" : ""
  },
  { immediate: true },
)
onBeforeUnmount(() => {
  document.body.style.overflow = ""
})
</script>

<template>
  <Teleport to="body">
    <Transition name="modal-fade">
      <div
        v-if="attachment"
        class="code-review-result-preview-overlay"
        @mousedown.self="close"
      >
        <section
          class="code-review-result-preview-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.codeReviewResultTitle')"
        >
          <header class="code-review-result-preview-head">
            <div class="code-review-preview-heading">
              <p>{{ t("agent.codeReviewKicker") }}</p>
              <h2>{{ attachment.name }}</h2>
              <small>{{ t("agent.codeReviewStructuredReport") }}</small>
            </div>
            <button type="button" :aria-label="t('common.close')" @click="close">×</button>
          </header>

          <div v-if="reviewPayload" class="code-review-result-preview-body">
            <div class="code-review-preview-meta">
              <div>
                <span>{{ t("agent.codeReviewReviewScope") }}</span>
                <strong>{{ reviewPayload.sourceBranch }} → {{ reviewPayload.targetBranch }}</strong>
              </div>
              <div>
                <span>{{ t("agent.codeReviewReportContent") }}</span>
                <strong>{{ t("agent.codeReviewReportCounts", { commits: reviewPayload.commits.length, changes: reviewPayload.changes.length }) }}</strong>
              </div>
            </div>

            <section class="code-review-preview-section commits-section">
              <header class="code-review-preview-section-head">
                <div>
                  <span class="section-index">01</span>
                  <div>
                    <h3>{{ t("agent.codeReviewCommits") }}</h3>
                    <p>{{ t("agent.codeReviewCommitsDescription") }}</p>
                  </div>
                </div>
                <b>{{ reviewPayload.commits.length }}</b>
              </header>
              <div v-if="reviewPayload.commits.length" class="code-review-commit-list">
                <article v-for="commit in reviewPayload.commits" :key="commit.shortHash" class="code-review-commit-card">
                  <code>{{ commit.shortHash }}</code>
                  <div>
                    <strong>{{ commit.subject }}</strong>
                    <small>{{ commit.author || t("agent.codeReviewUnknownAuthor") }} · {{ formatCommitDate(commit.date) }}</small>
                  </div>
                </article>
              </div>
              <p v-else class="code-review-preview-empty">{{ t("agent.codeReviewNoVisibleCommits") }}</p>
            </section>

            <section class="code-review-preview-section changes-section">
              <header class="code-review-preview-section-head">
                <div>
                  <span class="section-index">02</span>
                  <div>
                    <h3>{{ t("agent.codeReviewChanges") }}</h3>
                    <p>{{ t("agent.codeReviewChangesDescription") }}</p>
                  </div>
                </div>
                <b>{{ reviewPayload.changes.length }}</b>
              </header>
              <div v-if="reviewPayload.changes.length" class="code-review-change-list">
                <div v-for="change in reviewPayload.changes" :key="`${change.status}-${change.path}`" class="code-review-change-row">
                  <b :class="`status-${change.status[0]?.toLowerCase() || 'm'}`">{{ change.status }}</b>
                  <span :title="change.path">{{ change.path }}</span>
                  <small v-if="change.binary">{{ t("agent.codeReviewBinaryFile") }}</small>
                </div>
              </div>
              <p v-else class="code-review-preview-empty">{{ t("agent.codeReviewNoFileChanges") }}</p>
            </section>

            <section class="code-review-preview-section conclusion-section">
              <header class="code-review-preview-section-head">
                <div>
                  <span class="section-index">03</span>
                  <div>
                    <h3>{{ t("agent.codeReviewConclusion") }}</h3>
                    <p>{{ t("agent.codeReviewConclusionDescription") }}</p>
                  </div>
                </div>
                <span class="conclusion-badge">{{ t("agent.codeReviewAiReviewBadge") }}</span>
              </header>
              <div class="code-review-conclusion-content">
                <MessageContent :content="conclusion" />
              </div>
            </section>
          </div>

          <div v-else class="code-review-result-preview-body legacy-preview-body">
            <div class="legacy-preview-notice">{{ t("agent.codeReviewLegacyNotice") }}</div>
            <MessageContent :content="attachment.textContent ?? ''" />
          </div>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.code-review-result-preview-overlay {
  position: fixed;
  inset: 0;
  z-index: 4200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.25rem;
  background: rgba(31, 27, 23, 0.42);
  backdrop-filter: blur(9px);
}

.code-review-result-preview-modal {
  display: flex;
  flex-direction: column;
  width: min(68rem, calc(100vw - 2.5rem));
  height: min(90vh, 64rem);
  overflow: hidden;
  border: 1px solid rgba(77, 125, 99, 0.24);
  border-radius: 20px;
  background: #fbfaf7;
  box-shadow: 0 30px 100px rgba(56, 44, 32, 0.34);
}

.code-review-result-preview-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  flex-shrink: 0;
  padding: 1.15rem 1.45rem 1rem;
  border-bottom: 1px solid rgba(77, 125, 99, 0.16);
  background: linear-gradient(135deg, rgba(77, 125, 99, 0.1), rgba(103, 165, 212, 0.06));
}

.code-review-preview-heading p {
  margin: 0;
  color: #4d7d63;
  font-size: 11px;
  font-weight: 900;
  letter-spacing: 0.14em;
}

.code-review-result-preview-head h2 {
  max-width: min(56rem, 74vw);
  margin: 0.22rem 0 0;
  overflow: hidden;
  color: var(--text);
  font-size: 16.5px;
  font-weight: 900;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.code-review-preview-heading small {
  display: block;
  margin-top: 0.28rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
}

.code-review-result-preview-head button {
  width: 2.1rem;
  height: 2.1rem;
  padding: 0;
  border: 1px solid rgba(184, 149, 106, 0.24);
  border-radius: 50%;
  background: #fff;
  color: var(--text-muted);
  font-size: 21px;
  line-height: 1;
}

.code-review-result-preview-head button:hover {
  background: rgba(77, 125, 99, 0.1);
  color: var(--text);
  transform: none;
}

.code-review-result-preview-body {
  min-height: 0;
  flex: 1;
  overflow: auto;
  padding: 1.15rem 1.4rem 2rem;
}

.code-review-preview-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.7rem;
  margin: 0 auto 1rem;
  max-width: 60rem;
}

.code-review-preview-meta > div {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  padding: 0.7rem 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 11px;
  background: rgba(255, 255, 255, 0.74);
}

.code-review-preview-meta span {
  color: var(--text-faint);
  font-size: 11px;
  font-weight: 800;
}

.code-review-preview-meta strong {
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.code-review-preview-section {
  max-width: 60rem;
  margin: 0 auto 0.9rem;
  overflow: hidden;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.86);
  box-shadow: 0 5px 16px rgba(66, 56, 45, 0.045);
}

.code-review-preview-section.conclusion-section {
  border-color: rgba(77, 125, 99, 0.25);
  background: #fff;
}

.code-review-preview-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.8rem;
  padding: 0.78rem 0.95rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.15);
  background: linear-gradient(90deg, rgba(250, 246, 239, 0.78), rgba(255, 255, 255, 0.5));
}

.conclusion-section .code-review-preview-section-head {
  background: linear-gradient(90deg, rgba(77, 125, 99, 0.08), rgba(103, 165, 212, 0.04));
}

.code-review-preview-section-head > div {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  min-width: 0;
}

.section-index {
  display: inline-grid;
  flex: 0 0 auto;
  width: 1.8rem;
  height: 1.8rem;
  place-items: center;
  border-radius: 8px;
  background: rgba(184, 149, 106, 0.14);
  color: #9a754d;
  font-size: 10px;
  font-weight: 900;
}

.conclusion-section .section-index {
  background: rgba(77, 125, 99, 0.13);
  color: #3f6f59;
}

.code-review-preview-section h3 {
  margin: 0;
  color: var(--text);
  font-size: var(--text-sm);
  font-weight: 900;
}

.code-review-preview-section-head p {
  margin: 0.14rem 0 0;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 650;
}

.code-review-preview-section-head > b {
  display: inline-grid;
  min-width: 1.55rem;
  height: 1.55rem;
  padding: 0 0.3rem;
  place-items: center;
  border-radius: 999px;
  background: rgba(77, 125, 99, 0.1);
  color: #3f6f59;
  font-size: 11px;
}

.conclusion-badge {
  flex: 0 0 auto;
  padding: 0.28rem 0.5rem;
  border: 1px solid rgba(77, 125, 99, 0.22);
  border-radius: 999px;
  background: rgba(77, 125, 99, 0.08);
  color: #3f6f59;
  font-size: 10px;
  font-weight: 900;
  letter-spacing: 0.06em;
}

.code-review-commit-list,
.code-review-change-list {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  padding: 0.78rem 0.95rem 0.95rem;
}

.code-review-commit-card {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 0.6rem;
  padding: 0.58rem 0.65rem;
  border: 1px solid rgba(184, 149, 106, 0.14);
  border-radius: 9px;
  background: rgba(250, 246, 239, 0.62);
}

.code-review-commit-card code {
  align-self: start;
  padding: 0.16rem 0.32rem;
  border-radius: 4px;
  background: rgba(77, 125, 99, 0.1);
  color: #3f6f59;
  font-size: 11px;
  font-weight: 850;
}

.code-review-commit-card strong {
  display: block;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  line-height: 1.45;
}

.code-review-commit-card small {
  display: block;
  margin-top: 0.18rem;
  color: var(--text-faint);
  font-size: 11px;
}

.code-review-change-row {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  min-width: 0;
  padding: 0.48rem 0.6rem;
  border-radius: 8px;
  background: rgba(250, 246, 239, 0.62);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-weight: 700;
}

.code-review-change-row > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.code-review-change-row > b {
  display: inline-grid;
  flex: 0 0 auto;
  width: 1.5rem;
  height: 1.25rem;
  place-items: center;
  border-radius: 4px;
  background: rgba(184, 149, 106, 0.16);
  color: #9a754d;
  font-size: 10px;
}

.code-review-change-row > b.status-a {
  background: rgba(77, 125, 99, 0.13);
  color: #3f6f59;
}

.code-review-change-row > b.status-d {
  background: rgba(190, 80, 70, 0.12);
  color: #a33f38;
}

.code-review-change-row small {
  flex: 0 0 auto;
  color: var(--text-faint);
  font-size: 10px;
}

.code-review-conclusion-content {
  padding: 1.05rem 1.15rem 1.35rem;
}

.code-review-conclusion-content :deep(.markdown-body) {
  max-width: none;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.72;
}
.code-review-conclusion-content :deep(.markdown-body input:disabled) {
  display: none;
}

.code-review-conclusion-content :deep(.markdown-body > :first-child) {
  margin-top: 0;
}

.code-review-conclusion-content :deep(.markdown-body h1),
.code-review-conclusion-content :deep(.markdown-body h2),
.code-review-conclusion-content :deep(.markdown-body h3) {
  padding-top: 0.55rem;
  border-top: 1px solid rgba(77, 125, 99, 0.13);
}

.code-review-conclusion-content :deep(.markdown-body h1:first-child),
.code-review-conclusion-content :deep(.markdown-body h2:first-child),
.code-review-conclusion-content :deep(.markdown-body h3:first-child) {
  padding-top: 0;
  border-top: 0;
}

.code-review-conclusion-content :deep(.markdown-body blockquote) {
  border-left: 3px solid #b8956a;
  border-radius: 0 8px 8px 0;
  background: rgba(184, 149, 106, 0.09);
}

.code-review-conclusion-content :deep(.markdown-body pre) {
  border: 1px solid rgba(77, 125, 99, 0.14);
  border-radius: 10px;
}

.code-review-preview-empty,
.legacy-preview-notice {
  margin: 0;
  padding: 1rem;
  color: var(--text-muted);
  font-size: var(--text-xs);
}

.legacy-preview-body {
  padding-top: 1rem;
}

.legacy-preview-notice {
  margin-bottom: 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.2);
  border-radius: 10px;
  background: rgba(250, 246, 239, 0.78);
}

.legacy-preview-body :deep(.markdown-body) {
  max-width: 60rem;
  margin: 0 auto;
  font-size: var(--text-sm);
  line-height: 1.65;
}

@media (max-width: 680px) {
  .code-review-result-preview-overlay {
    padding: 0;
  }

  .code-review-result-preview-modal {
    width: 100vw;
    height: 100vh;
    border-radius: 0;
  }

  .code-review-preview-meta {
    grid-template-columns: 1fr;
  }

  .code-review-result-preview-body {
    padding: 0.85rem 0.8rem 1.5rem;
  }
}
</style>
