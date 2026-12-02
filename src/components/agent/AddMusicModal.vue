<script setup lang="ts">
/**
 * 「添加 / 编辑我的音乐」弹窗（曲库弹窗右栏「添加」、我的音乐行内「编辑」打开）。
 *
 * 两种添加模式（需求 3）：
 *  1. **音乐地址**：用户粘贴一个音频 URL，原样存进本机 SQLite；
 *  2. **本地文件**：用户在系统对话框里选一个音频文件，主进程把它**复制**进
 *     `<应用根目录>/music/`，库里存的是复制后的 `forge-music://local/<文件名>`。
 *
 * 编辑模式复用同一张表单（`editingMusicRecord` 非空即为编辑）：
 * 字段完全一样，只是标题 / 按钮文案与提交目标不同 —— 复制一份组件只会让
 * 后续每次改字段都要改两处。
 *
 * 为什么两种模式最终都由主进程接手：
 *  - 复制文件、建目录、算去重键都需要稳定的文件系统访问，渲染层做不到（浏览器的
 *    `File` 对象没有可靠路径）；把它们放在主进程还能保证「文件进目录」与「库里有一条
 *    记录」这两件事不会被拆成两半（复制成功但入库失败时，主进程会把刚复制的文件删掉）。
 *
 * 为什么本地文件不直接存原始路径：用户换电脑 / 从备份还原后，原始路径（`/Users/xxx/...`）
 * 就失效了；而存应用内协议 + 复制进应用目录，只要目录整体迁走音乐就还在。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useBackgroundMusic } from '@/composables/useBackgroundMusic'
import { useToast } from '@/composables/useToast'
import { isLocalMusicUrl } from '@shared/music/file-types'
import type { MyMusicOrigin, MyMusicRecord } from '@shared/music/types'

const { t } = useI18n({ useScope: 'global' })
const { show: showToast } = useToast()

const {
  addMusicOpen,
  editingMusicRecord,
  closeAddMusic,
  addMusicCustom,
  updateMusicCustom,
  pickLocalMusicFile,
} = useBackgroundMusic()

/**
 * 本次打开要编辑的记录（null = 新增）。这里存的是**快照**而不是直接读单例：
 * 关闭弹窗时单例会立刻清空 `editingMusicRecord`，但退场动画还有 0.18s，
 * 若标题直接读单例，就会看到「编辑我的音乐」在淡出途中闪成「添加我的音乐」。
 * 快照只在下次打开时被覆盖，动画期间保持不变。
 */
const editingTarget = ref<MyMusicRecord | null>(null)

/** 是否处于编辑模式（有编辑目标就是编辑，否则是新增） */
const isEditing = computed(() => Boolean(editingTarget.value))
/**
 * 编辑的是一条「本地文件」曲目时，库里存的地址是 `forge-music://local/<文件名>`。
 * 它既不是能给人看的 http 地址，也不能当新地址提交 —— 界面要把这一栏换成
 * 「当前文件：xxx（留空表示不改）」的只读提示，否则用户编辑名字时会被这个
 * 内部协议吓一跳，甚至把它删掉后提交（那就变成「地址为空」）。
 */
const editingLocalFile = computed(
  () => Boolean(editingTarget.value) && isLocalMusicUrl(editingTarget.value?.url || ''),
)

/** 当前模式：音乐地址 / 本地文件 */
const origin = ref<MyMusicOrigin>('url')
/** 曲目名称（两种模式共用） */
const name = ref('')
/** 作者 / 来源（选填） */
const artist = ref('')
/** 音频地址（url 模式） */
const url = ref('')
/** 已选中的本地文件绝对路径（file 模式） */
const pickedPath = ref('')
/** 提交中（禁用按钮，避免重复点出两条） */
const submitting = ref(false)
/** 就地错误提示（比 toast 更贴近表单，用户不用回忆刚才填了哪里） */
const errorText = ref('')

const pickedFileName = computed(() => {
  const value = pickedPath.value
  if (!value) return ''
  const parts = value.split(/[/\\]/)
  return parts[parts.length - 1] || value
})

function reset() {
  const editing = editingMusicRecord.value
  // 先记快照再回填：之后单例被清空也只影响下一次打开。
  editingTarget.value = editing ? { ...editing } : null
  if (editing) {
    // 编辑：把库里那条原样回填，用户从当前值上改，而不是面对一张空表单。
    origin.value = editing.origin
    name.value = editing.name
    artist.value = editing.artist
    // 本地文件曲目的 url 是内部协议（forge-music://local/...），不能放进地址输入框：
    // 那一栏在编辑模式下会被替换成「当前文件」提示（见 editingLocalFile）。
    url.value = editing.origin === 'url' ? editing.url : ''
    pickedPath.value = ''
  } else {
    origin.value = 'url'
    name.value = ''
    artist.value = ''
    url.value = ''
    pickedPath.value = ''
  }
  submitting.value = false
  errorText.value = ''
}

/**
 * 每次打开都是一张「干净」的表单：新增是空白，编辑是原文回填。
 * 依赖 editingMusicRecord 与 addMusicOpen 一起判断 —— 打开编辑时两者同一拍生效。
 */
watch([addMusicOpen, editingMusicRecord], ([open]) => {
  if (open) reset()
})

/** 切换模式时清掉上一次的就地错误，避免「切到文件模式还显示地址为空」。 */
function switchOrigin(next: MyMusicOrigin) {
  if (submitting.value) return
  origin.value = next
  errorText.value = ''
}

/**
 * 选本地文件。
 *
 * 选中后如果名称还空着，就用文件名（去后缀）填上 —— 大多数情况下用户想要的就是这个名字，
 * 少填一个必填项。已经填过的名称不覆盖（那是用户自己写的）。
 */
async function chooseFile() {
  const picked = await pickLocalMusicFile()
  if (!picked) return
  pickedPath.value = picked
  errorText.value = ''
  if (!name.value.trim()) {
    const fileName = picked.split(/[/\\]/).pop() || ''
    const dot = fileName.lastIndexOf('.')
    name.value = dot > 0 ? fileName.slice(0, dot) : fileName
  }
}

async function submit() {
  if (submitting.value) return
  const trimmedName = name.value.trim()
  if (!trimmedName) {
    errorText.value = t('agent.addMusicNameRequired')
    return
  }
  const editing = editingTarget.value

  if (origin.value === 'url') {
    // 编辑本地文件曲目时切到「音乐地址」也走这里：那一栏是空的（内部协议不回填），
    // 因此「必须填一个 http(s) 地址」的校验对它同样成立，不需要单独分支。
    const trimmedUrl = url.value.trim()
    if (!trimmedUrl) {
      errorText.value = t('agent.addMusicUrlRequired')
      return
    }
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      errorText.value = t('agent.addMusicUrlInvalid')
      return
    }
  } else if (origin.value === 'file' && !pickedPath.value) {
    // 编辑「本地文件」曲目时允许不重选文件：那就是「只改名称 / 作者」，文件不动。
    // 新增、以及从地址模式切到文件模式，都必须真的选一个文件。
    const keepExistingFile = Boolean(editing) && editingLocalFile.value
    if (!keepExistingFile) {
      errorText.value = t('agent.addMusicFileRequired')
      return
    }
  }

  submitting.value = true
  errorText.value = ''
  const payload = {
    name: trimmedName,
    artist: artist.value.trim(),
    url: origin.value === 'url' ? url.value.trim() : '',
    sourcePath: origin.value === 'file' ? pickedPath.value : '',
  }
  // 编辑模式下 origin 是「用户此刻选的模式」：允许把地址曲目改成文件曲目，反之亦然。
  // 新增时不传 origin，交给主进程按默认处理（与字段本身一致）。
  const result = editing
    ? await updateMusicCustom(editing.id, { ...payload, origin: origin.value })
    : await addMusicCustom({ ...payload, origin: origin.value })
  submitting.value = false

  if (!result.ok) {
    // 主进程回来的原因已经是可直接展示的中文（地址非法 / 文件不存在 / 已在列表里）。
    errorText.value = result.message || t('agent.addMusicFailed')
    return
  }
  // 提交成功：弹窗立刻关掉，用户视线回到列表看这一条。
  showToast(
    isEditing.value
      ? t('agent.editMusicSuccess', { name: trimmedName })
      : t('agent.addMusicSuccess', { name: trimmedName }),
    'success',
  )
  closeAddMusic()
}

/**
 * Esc 关闭。
 *
 * 之所以绑在 document 而不是弹窗元素上：弹窗刚打开时焦点还在触发它的那颗按钮上，
 * 只在元素上监听 `@keydown` 需要先点一下弹窗才生效 —— 用户按 Esc 会以为坏了。
 * 曲库弹窗自己也有一个 Esc 监听，这里用 stopPropagation 挡住：
 * 添加弹窗盖在曲库之上，Esc 应该只关最上面这一层。
 */
function handleKeydown(event: KeyboardEvent) {
  if (!addMusicOpen.value) return
  if (event.key === 'Escape') {
    event.stopPropagation()
    closeAddMusic()
  }
}

onMounted(() => document.addEventListener('keydown', handleKeydown, true))
onBeforeUnmount(() => document.removeEventListener('keydown', handleKeydown, true))
</script>

<template>
  <Teleport to="body">
    <Transition name="add-music">
      <div
        v-if="addMusicOpen"
        class="add-music-overlay"
        @click.self="closeAddMusic"
      >
        <section
          class="add-music-card"
          role="dialog"
          aria-modal="true"
          :aria-label="isEditing ? t('agent.editMusicTitle') : t('agent.addMusicTitle')"
        >
          <header class="add-music-head">
            <div>
              <h3>{{ isEditing ? t('agent.editMusicTitle') : t('agent.addMusicTitle') }}</h3>
              <p>{{ isEditing ? t('agent.editMusicSubtitle') : t('agent.addMusicSubtitle') }}</p>
            </div>
            <button
              type="button"
              class="add-music-close"
              :aria-label="t('common.close')"
              @click="closeAddMusic"
            >
              ×
            </button>
          </header>

          <div class="add-music-body">
            <!-- 模式切换：两种模式互斥，用平铺 tab 而不是下拉（只有两个选项） -->
            <div class="add-music-modes" role="tablist">
              <button
                type="button"
                role="tab"
                class="add-music-mode"
                :class="{ 'is-active': origin === 'url' }"
                :aria-selected="origin === 'url'"
                @click="switchOrigin('url')"
              >
                {{ t('agent.addMusicModeUrl') }}
              </button>
              <button
                type="button"
                role="tab"
                class="add-music-mode"
                :class="{ 'is-active': origin === 'file' }"
                :aria-selected="origin === 'file'"
                @click="switchOrigin('file')"
              >
                {{ t('agent.addMusicModeFile') }}
              </button>
            </div>

            <label class="add-music-field">
              <span class="add-music-label">{{ t('agent.addMusicName') }}</span>
              <input
                v-model="name"
                type="text"
                class="add-music-input"
                :placeholder="t('agent.addMusicNamePlaceholder')"
                maxlength="120"
              />
            </label>

            <label class="add-music-field">
              <span class="add-music-label">{{ t('agent.addMusicArtist') }}</span>
              <input
                v-model="artist"
                type="text"
                class="add-music-input"
                :placeholder="t('agent.addMusicArtistPlaceholder')"
                maxlength="120"
              />
            </label>

            <label v-if="origin === 'url'" class="add-music-field">
              <span class="add-music-label">{{ t('agent.addMusicUrl') }}</span>
              <input
                v-model="url"
                type="url"
                class="add-music-input"
                :placeholder="t('agent.addMusicUrlPlaceholder')"
                spellcheck="false"
                maxlength="500"
              />
            </label>

            <div v-else class="add-music-field">
              <span class="add-music-label">{{ t('agent.addMusicLocalFile') }}</span>
              <!--
                编辑一条「本地文件」曲目、又没重新选文件时，这里要说明「会继续用手里这份」：
                否则用户会以为必须再选一次，或者以为现在选中的是别的东西。
              -->
              <p
                v-if="isEditing && editingLocalFile && !pickedFileName"
                class="add-music-picked"
              >
                {{ t('agent.editMusicKeepFile', { name: editingTarget?.originName || '—' }) }}
              </p>
              <button type="button" class="add-music-pick" @click="chooseFile">
                {{ pickedFileName ? t('agent.addMusicRepick') : t('agent.addMusicPickFile') }}
              </button>
              <p v-if="pickedFileName" class="add-music-picked" :title="pickedPath">
                {{ t('agent.addMusicPicked', { name: pickedFileName }) }}
              </p>
              <p class="add-music-hint">{{ t('agent.addMusicFileHint') }}</p>
            </div>

            <p v-if="errorText" class="add-music-error">{{ errorText }}</p>
          </div>

          <footer class="add-music-foot">
            <button type="button" class="add-music-cancel" @click="closeAddMusic">
              {{ t('common.cancel') }}
            </button>
            <button
              type="button"
              class="add-music-submit"
              :disabled="submitting"
              @click="submit"
            >
              {{ submitting
                ? (isEditing ? t('agent.editMusicSubmitting') : t('agent.addMusicSubmitting'))
                : (isEditing ? t('agent.editMusicSubmit') : t('agent.addMusicSubmit')) }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/*
  层级比曲库弹窗（5800）高一档：添加弹窗是从曲库弹窗里点出来的，
  必须盖在它上面；两者都挂在 body 下，靠 z-index 决定前后。
*/
.add-music-overlay {
  position: fixed;
  inset: 0;
  z-index: 5900;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  background: rgba(46, 41, 36, 0.34);
  backdrop-filter: blur(4px);
  -webkit-app-region: no-drag;
}

.add-music-card {
  width: min(460px, 100%);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: 0 24px 60px rgba(62, 50, 38, 0.26);
  overflow: hidden;
}

.add-music-head {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  padding: 1rem 1.2rem 0.85rem;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}

.add-music-head > div {
  flex: 1;
  min-width: 0;
}

.add-music-head h3 {
  margin: 0;
  color: var(--text-heading);
  font-size: var(--text-lg);
  font-weight: 850;
}

.add-music-head p {
  margin: 0.25rem 0 0;
  color: var(--text-faint);
  font-size: var(--text-xs);
  font-weight: 700;
  line-height: 1.6;
}

.add-music-close {
  flex: 0 0 auto;
  width: 1.8rem;
  height: 1.8rem;
  display: grid;
  place-items: center;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: 20px;
  line-height: 1;
}

.add-music-close:hover {
  border-color: rgba(184, 149, 106, 0.2);
  background: rgba(184, 149, 106, 0.1);
  color: var(--text);
}

.add-music-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  padding: 1rem 1.2rem;
  overflow-y: auto;
}

/* 模式切换：两个等宽小块，选中态用主色描边 + 浅底 */
.add-music-modes {
  display: flex;
  gap: 0.4rem;
  padding: 0.2rem;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg);
}

.add-music-mode {
  flex: 1;
  padding: 0.36rem 0.5rem;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 800;
}

.add-music-mode.is-active {
  border-color: rgba(184, 149, 106, 0.42);
  background: var(--primary-light);
  color: var(--primary-hover);
}

.add-music-field {
  display: flex;
  flex-direction: column;
  gap: 0.32rem;
}

.add-music-label {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
}

.add-music-input {
  width: 100%;
  padding: 0.42rem 0.62rem;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  font-weight: 650;
  outline: none;
}

.add-music-input:focus {
  border-color: rgba(184, 149, 106, 0.6);
  background: var(--surface);
}

.add-music-pick {
  align-self: flex-start;
  padding: 0.34rem 0.8rem;
  border: 1px dashed rgba(184, 149, 106, 0.55);
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.6);
  color: var(--primary-hover);
  box-shadow: none;
  font-size: var(--text-xs);
  font-weight: 800;
}

.add-music-pick:hover {
  background: var(--primary-light);
}

.add-music-picked {
  margin: 0;
  color: var(--text);
  font-size: var(--text-2xs);
  font-weight: 750;
  word-break: break-all;
}

.add-music-hint {
  margin: 0;
  color: var(--text-faint);
  font-size: var(--text-2xs);
  font-weight: 650;
  line-height: 1.6;
}

/* 就地错误：比 toast 更靠近表单，用户不必回忆「刚才哪儿错了」 */
.add-music-error {
  margin: 0;
  padding: 0.42rem 0.6rem;
  border-radius: 8px;
  background: rgba(178, 92, 76, 0.1);
  color: #a8513f;
  font-size: var(--text-xs);
  font-weight: 750;
  line-height: 1.6;
}

.add-music-foot {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  padding: 0.8rem 1.2rem 1rem;
  border-top: 1px solid var(--border);
  background: var(--bg);
}

.add-music-cancel,
.add-music-submit {
  padding: 0.4rem 1rem;
  border-radius: 999px;
  font-size: var(--text-xs);
  font-weight: 800;
}

.add-music-cancel {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.add-music-cancel:hover {
  background: rgba(184, 149, 106, 0.08);
  color: var(--text);
}

.add-music-submit {
  border: 1px solid rgba(184, 149, 106, 0.5);
  background: var(--primary-hover);
  color: #fffdf9;
  box-shadow: 0 6px 16px rgba(150, 116, 76, 0.24);
}

.add-music-submit:disabled {
  cursor: not-allowed;
  opacity: 0.6;
  box-shadow: none;
}

/* 入场：蒙层淡入 + 卡片轻微上浮（与曲库弹窗的「从下往上」不是同一语义，这里更轻） */
.add-music-enter-active,
.add-music-leave-active {
  transition: opacity 0.18s var(--ease-out);
}

.add-music-enter-active .add-music-card,
.add-music-leave-active .add-music-card {
  transition: transform 0.22s var(--ease-out);
}

.add-music-enter-from,
.add-music-leave-to {
  opacity: 0;
}

.add-music-enter-from .add-music-card,
.add-music-leave-to .add-music-card {
  transform: translateY(10px) scale(0.985);
}
</style>
