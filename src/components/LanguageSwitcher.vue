<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { SUPPORT_LOCALES, type AppLocale } from '@/i18n'
import { useLocale } from '@/i18n/composables/useLocale'

const { t } = useI18n({ useScope: 'global' })
const { locale, setLocale } = useLocale()

const showMenu = ref(false)
const menuRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)

const currentLabel = computed(() => {
  const item = SUPPORT_LOCALES.find((entry) => entry.value === locale.value)
  return item ? t(item.labelKey) : locale.value
})

function blurTrigger() {
  triggerRef.value?.blur()
}

function toggleMenu() {
  showMenu.value = !showMenu.value
  if (!showMenu.value) blurTrigger()
}

function selectLocale(value: AppLocale) {
  setLocale(value)
  showMenu.value = false
  blurTrigger()
}

function handleDocumentClick(event: MouseEvent) {
  if (!showMenu.value) return
  const target = event.target as Node | null
  if (menuRef.value && target && !menuRef.value.contains(target)) {
    showMenu.value = false
    blurTrigger()
  }
}

onMounted(() => {
  document.addEventListener('click', handleDocumentClick)
})

onUnmounted(() => {
  document.removeEventListener('click', handleDocumentClick)
})
</script>

<template>
  <div ref="menuRef" class="lang-switcher">
    <span class="lang-label">{{ t('common.language') }}</span>
    <div class="lang-dropdown">
      <button
        ref="triggerRef"
        type="button"
        class="lang-trigger"
        :aria-expanded="showMenu"
        aria-haspopup="listbox"
        @click.stop="toggleMenu"
      >
        <svg class="lang-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path
            fill="currentColor"
            d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zM2.1 7h1.9a12.5 12.5 0 0 1 .8-3.2A5.9 5.9 0 0 0 2.1 7zm1.9 2H2.1a5.9 5.9 0 0 0 2.7 3.2A12.5 12.5 0 0 1 4 9zm2.8 0h3.4a11.2 11.2 0 0 0 .8-3.2H6.2A11.2 11.2 0 0 0 5.4 9zm5.2 0a11.2 11.2 0 0 1-.8 3.2 5.9 5.9 0 0 0 2.7-3.2H10.6zM11 7h1.9a5.9 5.9 0 0 0-2.7-3.2A12.5 12.5 0 0 1 11 7zM8 2.1c.9 1 1.5 2.3 1.8 3.9H6.2C6.5 4.4 7.1 3.1 8 2.1zM6.2 11h3.6c-.3 1.6-.9 2.9-1.8 3.9-.9-1-1.5-2.3-1.8-3.9z"
          />
        </svg>
        <span class="lang-current">{{ currentLabel }}</span>
        <svg class="lang-chevron" :class="{ open: showMenu }" viewBox="0 0 16 16" aria-hidden="true">
          <path fill="currentColor" d="M4 6l4 4 4-4H4z" />
        </svg>
      </button>

      <Transition name="lang-menu">
        <div v-if="showMenu" class="lang-menu" role="listbox">
          <button
            v-for="item in SUPPORT_LOCALES"
            :key="item.value"
            type="button"
            class="lang-menu-item"
            :class="{ active: locale === item.value }"
            role="option"
            :aria-selected="locale === item.value"
            @click="selectLocale(item.value)"
          >
            <span class="lang-menu-label">{{ t(item.labelKey) }}</span>
            <svg
              v-if="locale === item.value"
              class="lang-menu-check"
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <path
                fill="currentColor"
                d="M6.2 11.1 3.4 8.3l1-1 1.8 1.8 4.4-4.4 1 1-5.4 5.4z"
              />
            </svg>
          </button>
        </div>
      </Transition>
    </div>
  </div>
</template>

<style scoped>
.lang-switcher {
  display: flex;
  align-items: center;
  gap: 0.55rem;
}

.lang-label {
  font-size: var(--text-sm);
  font-weight: 500;
  letter-spacing: 0.02em;
  color: var(--text-muted);
}

.lang-dropdown {
  position: relative;
}

.lang-trigger {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  min-width: 8.5rem;
  padding: 0.42rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: linear-gradient(145deg, var(--surface-raised) 0%, var(--bg) 100%);
  color: var(--text);
  font-size: var(--text-md);
  font-weight: 500;
  cursor: pointer;
  box-shadow: var(--shadow-raised-sm);
  transition:
    transform var(--transition-fast),
    box-shadow var(--transition-normal),
    border-color var(--transition-fast);
}

.lang-trigger:hover {
  transform: translateY(-1px);
  border-color: var(--border-strong);
}

.lang-trigger:focus {
  outline: none;
}

.lang-trigger:focus:not(:focus-visible) {
  border-color: var(--border);
  box-shadow: var(--shadow-raised-sm);
  transform: none;
}

.lang-trigger:focus-visible {
  border-color: rgba(184, 149, 106, 0.5);
  box-shadow: var(--shadow-inset-sm), 0 0 0 2px var(--primary-ring);
}

.lang-icon {
  flex-shrink: 0;
  width: 0.95rem;
  height: 0.95rem;
  color: var(--primary);
}

.lang-current {
  flex: 1;
  text-align: left;
  white-space: nowrap;
}

.lang-chevron {
  flex-shrink: 0;
  width: 0.75rem;
  height: 0.75rem;
  color: var(--text-muted);
  transition: transform 0.2s var(--ease-out);
}

.lang-chevron.open {
  transform: rotate(180deg);
}

.lang-menu {
  position: absolute;
  top: calc(100% + 0.4rem);
  right: 0;
  z-index: 50;
  min-width: 100%;
  padding: 0.35rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  box-shadow: var(--shadow-float);
}

.lang-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  width: 100%;
  padding: 0.55rem 0.65rem;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-size: var(--text-md);
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s var(--ease-out), color 0.15s var(--ease-out);
}

.lang-menu-item:hover {
  background: var(--primary-light);
  color: var(--text-heading);
}

.lang-menu-item.active {
  background: var(--primary-light);
  color: var(--primary-hover);
}

.lang-menu-label {
  flex: 1;
}

.lang-menu-check {
  flex-shrink: 0;
  width: 0.9rem;
  height: 0.9rem;
  color: var(--primary);
}

.lang-menu-enter-active,
.lang-menu-leave-active {
  transition:
    opacity 0.18s var(--ease-out),
    transform 0.18s var(--ease-spring);
}

.lang-menu-enter-from,
.lang-menu-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.97);
}
</style>
