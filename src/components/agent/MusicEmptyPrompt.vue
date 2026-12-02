<script setup lang="ts">
/**
 * 「我的音乐是空的」提示弹窗。
 *
 * 出现的场景只有一个：用户单击会话区的音乐按钮，而「我的音乐」里一首都没有。
 *
 * 为什么要有这个弹窗，而不是默默播官方推荐的歌：
 * 需求明确「单击/双击按本机 SQLite 的我的音乐播放」。列表为空时如果偷偷换成官方曲目，
 * 用户会以为「删除没生效」或「列表根本没在读」—— 播放的是他没添加过的歌，
 * 却看不到它出现在自己的列表里。宁可明确告诉他「先添加，才能播」。
 *
 * 弹窗里给两条路：
 *  1. 按提示三击音乐按钮打开曲库（需求的原始文案）；
 *  2. 直接点「去添加」，一步跳进曲库并打开添加表单（少记一个手势）。
 */
import { useI18n } from 'vue-i18n'
import { useBackgroundMusic } from '@/composables/useBackgroundMusic'

const { t } = useI18n({ useScope: 'global' })
const {
  emptyMinePromptOpen,
  closeEmptyMinePrompt,
  goToMusicLibraryFromPrompt,
} = useBackgroundMusic()
</script>

<template>
  <Teleport to="body">
    <Transition name="mine-prompt">
      <div
        v-if="emptyMinePromptOpen"
        class="mine-prompt-overlay"
        @click.self="closeEmptyMinePrompt"
      >
        <section
          class="mine-prompt-card"
          role="dialog"
          aria-modal="true"
          :aria-label="t('agent.musicEmptyTitle')"
        >
          <div class="mine-prompt-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <path
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="1.7"
                d="M9 18V6.8l9-2v10.4M9 18a2.6 2.6 0 1 1-5.2 0 2.6 2.6 0 0 1 5.2 0Zm9-2.8a2.6 2.6 0 1 1-5.2 0 2.6 2.6 0 0 1 5.2 0Z"
              />
            </svg>
          </div>

          <h3>{{ t('agent.musicEmptyTitle') }}</h3>
          <p>{{ t('agent.musicEmptyBody') }}</p>
          <p class="mine-prompt-tip">{{ t('agent.musicEmptyTip') }}</p>

          <div class="mine-prompt-actions">
            <button type="button" class="mine-prompt-cancel" @click="closeEmptyMinePrompt">
              {{ t('agent.musicEmptyLater') }}
            </button>
            <button type="button" class="mine-prompt-go" @click="goToMusicLibraryFromPrompt">
              {{ t('agent.musicEmptyGo') }}
            </button>
          </div>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* 层级高于曲库弹窗：它通常是从「单击按钮」直接弹出，不应被任何面板挡住 */
.mine-prompt-overlay {
  position: fixed;
  inset: 0;
  z-index: 5950;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(46, 41, 36, 0.3);
  backdrop-filter: blur(3px);
  -webkit-app-region: no-drag;
}

.mine-prompt-card {
  width: min(400px, 100%);
  padding: 1.35rem 1.4rem 1.15rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: 0 24px 56px rgba(62, 50, 38, 0.24);
  text-align: center;
}

.mine-prompt-icon {
  width: 2.6rem;
  height: 2.6rem;
  margin: 0 auto 0.7rem;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--primary-light);
  color: var(--primary-hover);
}

.mine-prompt-icon svg {
  width: 1.4rem;
  height: 1.4rem;
}

.mine-prompt-card h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: var(--text-lg);
  font-weight: 850;
}

.mine-prompt-card p {
  margin: 0.5rem 0 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 700;
  line-height: 1.75;
}

/* 操作指引单独一段并加重：这是用户下一步真正要看的字 */
.mine-prompt-tip {
  padding: 0.5rem 0.7rem;
  border-radius: 9px;
  background: rgba(184, 149, 106, 0.1);
  color: var(--primary-hover) !important;
}

.mine-prompt-actions {
  display: flex;
  justify-content: center;
  gap: 0.6rem;
  margin-top: 1rem;
}

.mine-prompt-cancel,
.mine-prompt-go {
  padding: 0.42rem 1.1rem;
  border-radius: 999px;
  font-size: var(--text-xs);
  font-weight: 800;
}

.mine-prompt-cancel {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.mine-prompt-cancel:hover {
  background: rgba(184, 149, 106, 0.08);
  color: var(--text);
}

.mine-prompt-go {
  border: 1px solid rgba(184, 149, 106, 0.5);
  background: var(--primary-hover);
  color: #fffdf9;
  box-shadow: 0 6px 16px rgba(150, 116, 76, 0.22);
}

.mine-prompt-enter-active,
.mine-prompt-leave-active {
  transition: opacity 0.16s var(--ease-out);
}

.mine-prompt-enter-active .mine-prompt-card,
.mine-prompt-leave-active .mine-prompt-card {
  transition: transform 0.2s var(--ease-out);
}

.mine-prompt-enter-from,
.mine-prompt-leave-to {
  opacity: 0;
}

.mine-prompt-enter-from .mine-prompt-card,
.mine-prompt-leave-to .mine-prompt-card {
  transform: translateY(8px) scale(0.985);
}
</style>
