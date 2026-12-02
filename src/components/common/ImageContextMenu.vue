<script setup lang="ts">
/**
 * 图片右键菜单浮层：与 Ai-agent 的「复制图片」同款，文档模块多了「放大图片」。
 *
 * 只负责视图，状态由 useImageContextMenu 持有；Teleport 到 body，
 * 避免被编辑器的 overflow 裁掉（与项目内其它浮层做法一致）。
 */
import { useI18n } from 'vue-i18n'
import type { ImageContextMenuState } from '@/composables/useImageContextMenu'

const props = defineProps<{ menu: ImageContextMenuState }>()
const emit = defineEmits<{ copy: []; preview: [] }>()

const { t } = useI18n({ useScope: 'global' })
</script>

<template>
  <Teleport to="body">
    <div
      v-if="props.menu.visible"
      class="image-context-menu"
      :style="{ left: `${props.menu.left}px`, top: `${props.menu.top}px` }"
      @click.stop
      @mousedown.stop
      @contextmenu.prevent.stop
    >
      <!--
        顺序：「放大图片」在前。
        截图里的坐标是「右键点在哪，菜单就从哪长出来」，两项都在同一列，
        没有触发面之类的几何约束 —— 按「看大图」是主操作、复制是次要操作排列。
      -->
      <button v-if="props.menu.canPreview" type="button" @click="emit('preview')">
        {{ t('document.previewImage') }}
      </button>
      <button type="button" @click="emit('copy')">
        {{ t('document.copyImage') }}
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.image-context-menu {
  position: fixed;
  /* 高于放大弹层（ImagePreviewModal 为 5999），否则弹层里右键菜单会被盖住。 */
  z-index: 6000;
  min-width: 136px;
  padding: 0.35rem;
  border: 1px solid rgba(184, 149, 106, 0.22);
  border-radius: var(--radius-sm);
  background: rgba(255, 252, 247, 0.98);
  /* --shadow-raised-md 在本项目 style.css 中并**未**定义（Ai-agent 那份同样引用了它，
     实际是无效值），这里改用真实存在的浮层投影 token。 */
  box-shadow: var(--shadow-float);
  backdrop-filter: blur(12px);
}

.image-context-menu button {
  width: 100%;
  padding: 0.45rem 0.65rem;
  border: none;
  border-radius: calc(var(--radius-sm) - 4px);
  background: transparent;
  color: var(--text);
  cursor: pointer;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  font-weight: 650;
  text-align: left;
}

.image-context-menu button:hover {
  background: var(--primary-light);
  color: var(--primary-hover);
}
</style>
