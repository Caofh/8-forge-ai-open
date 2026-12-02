<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { useI18n } from "vue-i18n";
import LanguageSwitcher from "@/components/LanguageSwitcher.vue";
import PortalDocsPage from "@/components/portal/PortalDocsPage.vue";
import brandLogoUrl from "@/assets/images/logo-128*128.png";
import {
  INSTALL_SCRIPT_COMMAND,
  INSTALL_SCRIPT_URL,
  UPDATE_INFO_URL as UPDATE_INFO_ENDPOINT,
} from "@shared/config/endpoints";

const { t, tm } = useI18n({ useScope: "global" });

interface PortalItem {
  title: string;
  desc: string;
}

type DownloadArch = "apple" | "intel";
type PortalView = "home" | "docs";

interface DownloadUpdateInfo {
  downloadUrl?: string;
  downloadUrlInter?: string;
  downloadUrlQiniu?: string;
  downloadUrlInterQiniu?: string;
}

function list(key: string) {
  return computed<PortalItem[]>(() => tm(key) as PortalItem[]);
}

const metrics = computed(() => tm("portal.metrics") as string[]);
const features = list("portal.features");
const workflowSteps = list("portal.workflowSteps");
const useCases = list("portal.useCases");

const portalPageRef = ref<HTMLElement | null>(null);
const activePortalView = ref<PortalView>("home");
const pendingHomeSectionId = ref<string | null>(null);
const showDownloadModal = ref(false);
const selectedDownloadArch = ref<DownloadArch>("apple");
const copiedInstallCommand = ref(false);
const copiedQuarantineCommand = ref(false);
const installCommand = INSTALL_SCRIPT_COMMAND;
const quarantineCommand =
  "sudo xattr -d com.apple.quarantine /Applications/8-forge-ai.app";
const updateInfoUrl = UPDATE_INFO_ENDPOINT;
const installScriptUrl = INSTALL_SCRIPT_URL;

function resetPortalScroll() {
  portalPageRef.value?.scrollTo({ top: 0, behavior: "smooth" });
}

function showHome() {
  activePortalView.value = "home";
  void nextTick(resetPortalScroll);
}

function showDocs() {
  activePortalView.value = "docs";
  void nextTick(resetPortalScroll);
}

async function showHomeSection(sectionId: string) {
  if (activePortalView.value === "home") {
    await nextTick();
    scrollToSection(sectionId);
    return;
  }

  pendingHomeSectionId.value = sectionId;
  activePortalView.value = "home";
}

async function handlePortalViewEntered() {
  if (activePortalView.value !== "home" || !pendingHomeSectionId.value) return;

  const sectionId = pendingHomeSectionId.value;
  pendingHomeSectionId.value = null;
  await nextTick();
  scrollToSection(sectionId);
}

function openDownloadModal() {
  showDownloadModal.value = true;
  copiedInstallCommand.value = false;
  copiedQuarantineCommand.value = false;
}

function closeDownloadModal() {
  showDownloadModal.value = false;
}

async function copyCommand(command: string, copiedState: typeof copiedInstallCommand) {
  copiedState.value = false;
  try {
    await navigator.clipboard.writeText(command);
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = command;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    document.body.removeChild(textarea);
  }
  copiedState.value = true;
  window.setTimeout(() => {
    copiedState.value = false;
  }, 1600);
}

function copyInstallCommand() {
  void copyCommand(installCommand, copiedInstallCommand);
}

function copyQuarantineCommand() {
  void copyCommand(quarantineCommand, copiedQuarantineCommand);
}

async function openSelectedDownload() {
  try {
    const response = await fetch(updateInfoUrl);
    if (!response.ok) {
      throw new Error(`Failed to load update info: ${response.status}`);
    }
    const info = (await response.json()) as DownloadUpdateInfo;
    const downloadUrl =
      selectedDownloadArch.value === "apple"
        ? info.downloadUrl ?? info.downloadUrlQiniu
        : info.downloadUrlInter ?? info.downloadUrlInterQiniu;
    if (downloadUrl) {
      window.open(downloadUrl, "_blank", "noopener,noreferrer");
      return;
    }
  } catch {
    // Fallback to the installer script when the update metadata is unavailable.
  }
  window.open(installScriptUrl, "_blank", "noopener,noreferrer");
}

function scrollToSection(sectionId: string) {
  const container = portalPageRef.value;
  const section = document.getElementById(sectionId);
  if (!container || !section) return;

  const navOffset = 110;
  const containerTop = container.getBoundingClientRect().top;
  const sectionTop = section.getBoundingClientRect().top;
  container.scrollTo({
    top: container.scrollTop + sectionTop - containerTop - navOffset,
    behavior: "smooth",
  });
}
</script>

<template>
  <main ref="portalPageRef" class="portal-page">
    <header class="portal-header">
      <div class="portal-nav">
        <button
          type="button"
          class="portal-brand portal-brand-button"
          :aria-label="t('common.appName')"
          @click="showHome"
        >
          <img :src="brandLogoUrl" alt="" aria-hidden="true" />
          <span>{{ t("common.appName") }}</span>
        </button>
        <nav class="portal-links" :aria-label="t('portal.navLabel')">
          <button type="button" class="portal-nav-link" @click="showHomeSection('features')">
            {{ t("portal.navFeatures") }}
          </button>
          <button type="button" class="portal-nav-link" @click="showHomeSection('workflow')">
            {{ t("portal.navWorkflow") }}
          </button>
          <button type="button" class="portal-nav-link" @click="showHomeSection('use-cases')">
            {{ t("portal.navUseCases") }}
          </button>
          <button
            type="button"
            class="portal-nav-link"
            :class="{ active: activePortalView === 'docs' }"
            @click="showDocs"
          >
            功能文档
          </button>
        </nav>
        <div class="portal-actions">
          <LanguageSwitcher />
          <button
            type="button"
            class="portal-open-app"
            @click="openDownloadModal"
          >
            {{ t("portal.downloadApp") }}
          </button>
        </div>
      </div>
    </header>

    <Transition name="portal-view" mode="out-in" @after-enter="handlePortalViewEntered">
      <div v-if="activePortalView === 'home'" key="home" class="portal-home-view">
        <section class="portal-hero">
          <div class="portal-hero-grid">
            <div class="portal-hero-copy">
              <p class="portal-kicker">{{ t("portal.kicker") }}</p>
              <h1>{{ t("portal.title") }}</h1>
              <p class="portal-subtitle">{{ t("portal.subtitle") }}</p>
              <div class="portal-cta-row">
                <button
                  type="button"
                  class="portal-primary"
                  @click="openDownloadModal"
                >
                  {{ t("portal.primaryCta") }}
                </button>
                <a
                  class="portal-secondary"
                  href="#workflow"
                  @click.prevent="showHomeSection('workflow')"
                  >{{ t("portal.secondaryCta") }}</a
                >
              </div>
              <div class="portal-metrics" aria-label="highlights">
                <span v-for="metric in metrics" :key="metric">{{ metric }}</span>
              </div>
            </div>

            <div class="portal-demo-card" aria-hidden="true">
              <div class="portal-window-bar">
                <span />
                <span />
                <span />
              </div>
              <div class="portal-demo-path">8-forge-ai / Agent workspace</div>
              <div class="portal-demo-message portal-demo-message-user">
                {{ t("portal.demoUser") }}
              </div>
              <div class="portal-demo-message portal-demo-message-agent">
                <small>{{ t("portal.demoProcess") }}</small>
                <strong>{{ t("portal.demoAgentTitle") }}</strong>
                <p>{{ t("portal.demoAgentBody") }}</p>
              </div>
              <div class="portal-demo-tools">
                <span>run_command</span>
                <span>read_file</span>
                <span>workflow</span>
              </div>
            </div>
          </div>
        </section>

        <section id="features" class="portal-section">
          <div class="portal-section-heading">
            <p>{{ t("portal.featuresEyebrow") }}</p>
            <h2>{{ t("portal.featuresTitle") }}</h2>
          </div>
          <div class="portal-card-grid">
            <article
              v-for="feature in features"
              :key="feature.title"
              class="portal-card"
            >
              <span class="portal-card-icon">✦</span>
              <h3>{{ feature.title }}</h3>
              <p>{{ feature.desc }}</p>
            </article>
          </div>
        </section>

        <section id="workflow" class="portal-section portal-workflow-section">
          <div class="portal-section-heading">
            <p>{{ t("portal.workflowEyebrow") }}</p>
            <h2>{{ t("portal.workflowTitle") }}</h2>
          </div>
          <div class="portal-workflow-list">
            <article
              v-for="(step, index) in workflowSteps"
              :key="step.title"
              class="portal-workflow-step"
            >
              <span>{{ String(index + 1).padStart(2, "0") }}</span>
              <div>
                <h3>{{ step.title }}</h3>
                <p>{{ step.desc }}</p>
              </div>
            </article>
          </div>
        </section>

        <section id="use-cases" class="portal-section">
          <div class="portal-section-heading">
            <p>{{ t("portal.useCasesEyebrow") }}</p>
            <h2>{{ t("portal.useCasesTitle") }}</h2>
          </div>
          <div class="portal-use-case-grid">
            <article
              v-for="item in useCases"
              :key="item.title"
              class="portal-use-case"
            >
              <h3>{{ item.title }}</h3>
              <p>{{ item.desc }}</p>
            </article>
          </div>
        </section>

        <section class="portal-final-cta">
          <p>{{ t("portal.finalEyebrow") }}</p>
          <h2>{{ t("portal.finalTitle") }}</h2>
          <button type="button" class="portal-primary" @click="openDownloadModal">
            {{ t("portal.downloadApp") }}
          </button>
        </section>
      </div>

      <PortalDocsPage
        v-else
        key="docs"
        @go-home="showHome"
        @open-download="openDownloadModal"
      />
    </Transition>

    <footer class="portal-footer">
      <a
        href="https://beian.miit.gov.cn/"
        target="_blank"
        rel="noopener noreferrer"
        >京ICP备18013531号</a
      >
    </footer>

    <Teleport to="body">
      <Transition name="download-modal-fade">
        <div
          v-if="showDownloadModal"
          class="download-modal-backdrop"
          role="presentation"
        >
          <section
            class="download-modal"
            role="dialog"
            aria-modal="true"
            :aria-label="t('portal.downloadModalTitle')"
          >
            <button
              type="button"
              class="download-modal-close"
              :aria-label="t('common.close')"
              @click="closeDownloadModal"
            >
              ×
            </button>
            <p class="download-modal-kicker">{{ t("common.appName") }}</p>
            <h2>{{ t("portal.downloadModalTitle") }}</h2>
            <p class="download-modal-subtitle">
              {{ t("portal.downloadModalSubtitle") }}
            </p>

            <div
              class="download-arch-tabs"
              role="tablist"
              :aria-label="t('portal.downloadArchLabel')"
            >
              <button
                type="button"
                :class="{ active: selectedDownloadArch === 'apple' }"
                @click="selectedDownloadArch = 'apple'"
              >
                <span class="download-arch-icon"></span>
                <strong>{{ t("portal.downloadApple") }}</strong>
              </button>
              <button
                type="button"
                :class="{ active: selectedDownloadArch === 'intel' }"
                @click="selectedDownloadArch = 'intel'"
              >
                <span class="download-arch-icon">▰</span>
                <strong>{{ t("portal.downloadIntel") }}</strong>
              </button>
            </div>

            <div class="download-command-row">
              <code>{{ installCommand }}</code>
              <button
                type="button"
                :aria-label="t('portal.copyCommand')"
                @click="copyInstallCommand"
              >
                {{ copiedInstallCommand ? t("portal.copied") : t("portal.copy") }}
              </button>
            </div>
            <p class="download-hint download-command-hint">
              <span>{{ t("portal.commandHint") }}</span>
              <strong class="download-recommend-badge">
                <span class="download-recommend-badge-icon" aria-hidden="true">⚡</span>
                <span>{{ t("portal.recommended") }}</span>
                <span class="download-recommend-badge-divider" aria-hidden="true" />
                <span>{{ t("portal.fastDownload") }}</span>
              </strong>
            </p>

            <!-- <div class="download-divider">
              <span>{{ t("portal.or") }}</span>
            </div>

            <div
              class="download-main-tooltip-wrap"
              :data-tooltip="
                selectedDownloadArch === 'apple'
                  ? t('portal.downloadAppleTooltip')
                  : t('portal.downloadIntelTooltip')
              "
            >
              <button
                type="button"
                class="download-main-button"
                @click="openSelectedDownload"
              >
                {{
                  selectedDownloadArch === "apple"
                    ? t("portal.downloadMacApple")
                    : t("portal.downloadMacIntel")
                }}
              </button>
            </div>
            <p class="download-hint">
              {{
                selectedDownloadArch === "apple"
                  ? t("portal.downloadAppleHint")
                  : t("portal.downloadIntelHint")
              }}
            </p>

            <div v-if="selectedDownloadArch === 'apple'" class="download-quarantine">
              <p>{{ t("portal.quarantineTitle") }}</p>
              <div class="download-command-row download-command-row-small">
                <code>{{ quarantineCommand }}</code>
                <button
                  type="button"
                  :aria-label="t('portal.copyCommand')"
                  @click="copyQuarantineCommand"
                >
                  {{ copiedQuarantineCommand ? t("portal.copied") : t("portal.copy") }}
                </button>
              </div>
            </div>
            <p v-else class="download-settings-tip">
              {{ t("portal.downloadSettingsHint") }}
            </p> -->
          </section>
        </div>
      </Transition>
    </Teleport>
  </main>
</template>

<style scoped>
.portal-page {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100vh;
  overflow-x: hidden;
  overflow-y: auto;
  scroll-behavior: smooth;
  color: var(--text);
  background:
    radial-gradient(
      circle at 12% 8%,
      rgba(255, 255, 255, 0.9),
      transparent 28rem
    ),
    radial-gradient(
      circle at 84% 4%,
      rgba(184, 149, 106, 0.18),
      transparent 26rem
    ),
    radial-gradient(
      circle at 50% 100%,
      rgba(210, 190, 165, 0.2),
      transparent 30rem
    ),
    var(--bg-base);
}

.portal-hero,
.portal-section,
.portal-final-cta,
.portal-footer {
  width: min(1180px, calc(100% - 2rem));
  margin: 0 auto;
}

.portal-hero {
  padding: 6.2rem 0 2.8rem;
}

.portal-header {
  position: fixed;
  top: 0;
  left: 0;
  z-index: 999;
  width: 100%;
  height: 6rem;
  backdrop-filter: blur(2px);
}

.portal-nav {
  position: absolute;
  left: 50%;
  bottom: 0;
  z-index: 50;
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 1rem;
  width: min(1180px, calc(100% - 2rem));
  padding: 0.65rem 0.8rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 999px;
  background: rgba(255, 252, 247, 0.78);
  box-shadow: var(--shadow-raised-sm);
  transform: translateX(-50%);
}

.portal-brand,
.portal-links,
.portal-actions,
.portal-cta-row,
.portal-metrics,
.portal-demo-tools {
  display: flex;
  align-items: center;
}

.portal-brand {
  gap: 0.55rem;
  color: var(--text-heading);
  font-size: var(--text-lg);
  font-weight: 800;
  text-decoration: none;
}

.portal-brand-button {
  justify-self: start;
  padding: 0;
  border: 0;
  background: transparent;
  box-shadow: none;
  padding-right: 20px;
  margin-left: 8px;
}

.portal-brand img {
  width: 2rem;
  height: 2rem;
}

.portal-links {
  gap: 0.3rem;
  padding: 0.25rem;
  border: 1px solid rgba(184, 149, 106, 0.14);
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.08);
}

.portal-links a,
.portal-nav-link,
.portal-secondary {
  color: var(--text-secondary);
  text-decoration: none;
}

.portal-links a,
.portal-nav-link {
  padding: 0.45rem 0.8rem;
  border: 0;
  border-radius: 999px;
  background: transparent;
  box-shadow: none;
  font-size: var(--text-sm);
  font-weight: 700;
}

.portal-links a:hover,
.portal-nav-link:hover,
.portal-nav-link.active {
  color: var(--primary-hover);
  background: rgba(255, 255, 255, 0.62);
}

.portal-actions {
  justify-self: end;
  gap: 0.6rem;
}

.portal-open-app,
.portal-primary,
.portal-secondary {
  border-radius: 999px;
}

.portal-open-app {
  padding: 0.48rem 0.85rem;
  font-size: var(--text-sm);
}

.portal-hero-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.02fr) minmax(320px, 0.78fr);
  gap: 2.25rem;
  align-items: center;
  padding: 1.2em 0 0;
}

.portal-kicker,
.portal-section-heading p,
.portal-final-cta p {
  margin: 0 0 0.7rem;
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.portal-hero h1 {
  max-width: 13ch;
  margin: 0;
  color: #211a14;
  font-family: var(--font-display);
  font-size: clamp(43px, 5.8vw, 81px);
  font-weight: 750;
  line-height: 1.08;
  letter-spacing: -0.035em;
  text-wrap: balance;
  text-shadow: 0 1px 0 rgba(255, 252, 247, 0.72), 0 18px 42px rgba(82, 68, 52, 0.1);
}

.portal-subtitle {
  max-width: 42rem;
  margin: 1.05rem 0 0;
  color: var(--text-secondary);
  font-size: clamp(15.5px, 1.35vw, 18px);
  line-height: 1.65;
}

.portal-cta-row {
  flex-wrap: wrap;
  gap: 0.8rem;
  margin-top: 1.5rem;
}

.portal-primary {
  padding: 0.72rem 1.15rem;
  border-color: rgba(154, 125, 88, 0.22);
  color: #fffaf2;
  background: linear-gradient(135deg, var(--primary) 0%, #8f6746 100%);
  box-shadow:
    0 18px 38px rgba(143, 103, 70, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.24);
}

.portal-primary:hover {
  color: #ffffffb7;
}

.portal-secondary {
  display: inline-flex;
  align-items: center;
  min-height: 2.55rem;
  padding: 0 1.1rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  background: rgba(255, 252, 247, 0.68);
  box-shadow: var(--shadow-raised-sm);
  font-weight: 800;
}

.portal-metrics {
  flex-wrap: wrap;
  gap: 0.7rem;
  margin-top: 1.45rem;
}

.portal-metrics span {
  padding: 0.55rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 999px;
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.56);
  font-size: var(--text-sm);
  font-weight: 800;
}

.portal-demo-card {
  position: relative;
  min-height: 430px;
  padding: 1rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 2rem;
  background:
    linear-gradient(
      145deg,
      rgba(255, 252, 247, 0.96),
      rgba(246, 238, 226, 0.88)
    ),
    var(--surface);
  box-shadow: var(--shadow-float);
  overflow: hidden;
}

.portal-demo-card::before {
  content: "";
  position: absolute;
  inset: auto -18% -20% 18%;
  height: 58%;
  border-radius: 50%;
  background: rgba(184, 149, 106, 0.16);
  filter: blur(32px);
}

.portal-window-bar {
  display: flex;
  gap: 0.45rem;
  padding: 0.2rem 0.1rem 0.9rem;
}

.portal-window-bar span {
  width: 0.75rem;
  height: 0.75rem;
  border-radius: 999px;
  background: #e9685a;
}

.portal-window-bar span:nth-child(2) {
  background: #e7ad3d;
}

.portal-window-bar span:nth-child(3) {
  background: #4bbb62;
}

.portal-demo-path,
.portal-demo-message,
.portal-demo-tools {
  position: relative;
  z-index: 1;
}

.portal-demo-path {
  display: inline-flex;
  padding: 0.5rem 0.75rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 999px;
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.68);
  font-size: var(--text-sm);
  font-weight: 800;
}

.portal-demo-message {
  width: 78%;
  margin-top: 1.2rem;
  padding: 0.9rem;
  border: 1px solid rgba(184, 149, 106, 0.17);
  border-radius: 1.2rem;
  background: rgba(255, 255, 255, 0.78);
  box-shadow: var(--shadow-raised-sm);
}

.portal-demo-message-user {
  margin-left: auto;
  background: rgba(184, 149, 106, 0.12);
}

.portal-demo-message-agent {
  width: 88%;
  margin-top: 2rem;
}

.portal-demo-message small {
  display: block;
  margin-bottom: 0.5rem;
  color: var(--text-faint);
  font-weight: 800;
}

.portal-demo-message strong {
  display: block;
  color: var(--text-heading);
  font-size: var(--text-lg);
}

.portal-demo-message p {
  margin: 0.7rem 0 0;
  color: var(--text-secondary);
  line-height: 1.7;
}

.portal-demo-tools {
  flex-wrap: wrap;
  gap: 0.55rem;
  margin-top: 2.2rem;
}

.portal-demo-tools span {
  padding: 0.5rem 0.7rem;
  border-radius: 999px;
  color: var(--code-text);
  background: var(--code-bg);
  font-family: var(--font-code);
  font-size: var(--text-xs);
  font-weight: 800;
}

.portal-section {
  padding: 2.7rem 0;
}

.portal-section-heading {
  max-width: 46rem;
  margin-bottom: 1.6rem;
}

.portal-section-heading h2,
.portal-final-cta h2 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-display);
  font-size: clamp(26.5px, 3vw, 41.5px);
  font-weight: 720;
  line-height: 1.1;
  letter-spacing: -0.025em;
  text-wrap: balance;
}

.portal-card-grid,
.portal-use-case-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1rem;
}

.portal-card,
.portal-use-case,
.portal-workflow-step,
.portal-final-cta {
  border: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 252, 247, 0.76);
  box-shadow: var(--shadow-raised-sm);
  backdrop-filter: blur(16px);
}

.portal-card,
.portal-use-case {
  min-height: 11.5rem;
  padding: 1rem;
  border-radius: var(--radius-xl);
}

.portal-card-icon {
  display: inline-grid;
  place-items: center;
  width: 2.3rem;
  height: 2.3rem;
  border-radius: 0.85rem;
  color: #fffaf2;
  background: linear-gradient(135deg, var(--primary), #8f6746);
  box-shadow: 0 10px 24px rgba(143, 103, 70, 0.22);
}

.portal-card h3,
.portal-use-case h3,
.portal-workflow-step h3 {
  margin: 0.85rem 0 0.45rem;
  color: var(--text-heading);
  font-size: var(--text-lg);
}

.portal-card p,
.portal-use-case p,
.portal-workflow-step p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.7;
}

.portal-workflow-section {
  position: relative;
}

.portal-workflow-list {
  display: grid;
  gap: 0.85rem;
}

.portal-workflow-step {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 1rem;
  align-items: start;
  padding: 1.1rem;
  border-radius: var(--radius-xl);
}

.portal-workflow-step > span {
  display: inline-grid;
  place-items: center;
  width: 3rem;
  height: 3rem;
  border-radius: 1rem;
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.12);
  font-family: var(--font-code);
  font-weight: 900;
}

.portal-workflow-step h3 {
  margin-top: 0;
}

.portal-final-cta {
  margin-bottom: 3rem;
  padding: 1.7rem;
  border-radius: 2rem;
  text-align: center;
}

.portal-final-cta .portal-primary {
  margin-top: 1.4rem;
}

.portal-footer {
  padding: 0 0 2.2rem;
  text-align: center;
}

.portal-footer a {
  color: var(--text-faint);
  font-size: var(--text-sm);
  font-weight: 600;
  text-decoration: none;
}

.portal-footer a:hover {
  color: var(--primary-hover);
}

.portal-view-enter-active,
.portal-view-leave-active {
  transition:
    opacity 0.2s var(--ease-out),
    transform 0.2s var(--ease-out);
}

.portal-view-enter-from,
.portal-view-leave-to {
  opacity: 0;
  transform: translateY(0.55rem);
}

.download-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: grid;
  place-items: center;
  padding: 1.5rem;
  background:
    radial-gradient(
      circle at 50% 38%,
      rgba(184, 149, 106, 0.28),
      transparent 25rem
    ),
    rgba(32, 27, 22, 0.48);
  backdrop-filter: blur(14px);
}

.download-modal-fade-enter-active,
.download-modal-fade-leave-active {
  transition:
    opacity 0.26s var(--ease-out),
    backdrop-filter 0.26s var(--ease-out);
}

.download-modal-fade-enter-active .download-modal {
  transition:
    opacity 0.32s var(--ease-spring),
    transform 0.32s var(--ease-spring);
}

.download-modal-fade-leave-active .download-modal {
  transition:
    opacity 0.2s var(--ease-out),
    transform 0.2s var(--ease-out);
}

.download-modal-fade-enter-from,
.download-modal-fade-leave-to {
  opacity: 0;
  backdrop-filter: blur(0);
}

.download-modal-fade-enter-from .download-modal {
  opacity: 0;
  transform: translateY(1.1rem) scale(0.96);
}

.download-modal-fade-leave-to .download-modal {
  opacity: 0;
  transform: translateY(0.7rem) scale(0.97);
}

.download-modal {
  position: relative;
  width: min(31rem, 100%);
  padding: 1.55rem 1.4rem 1.35rem;
  border: 1px solid rgba(255, 252, 247, 0.12);
  border-radius: 1.35rem;
  color: #f7efe5;
  background:
    radial-gradient(
      circle at 50% 0%,
      rgba(184, 149, 106, 0.22),
      transparent 18rem
    ),
    #211a28;
  box-shadow: 0 28px 80px rgba(45, 32, 22, 0.38);
  text-align: center;
}

.download-modal-close {
  position: absolute;
  top: 0.75rem;
  right: 0.75rem;
  display: inline-grid;
  place-items: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border-radius: 999px;
  color: rgba(247, 239, 229, 0.78);
  background: rgba(255, 255, 255, 0.08);
  box-shadow: none;
}

.download-modal-kicker {
  margin: 0 0 0.25rem;
  color: rgba(247, 239, 229, 0.62);
  font-size: var(--text-sm);
  font-weight: 800;
}

.download-modal h2 {
  margin: 0;
  color: #fffaf2;
  font-size: clamp(25px, 4vw, 32px);
  letter-spacing: -0.04em;
}

.download-modal-subtitle,
.download-hint,
.download-quarantine p {
  color: rgba(247, 239, 229, 0.68);
}

.download-modal-subtitle {
  margin: 0.65rem auto 1rem;
  max-width: 24rem;
  line-height: 1.6;
}

.download-arch-tabs {
  display: flex;
  justify-content: center;
  gap: 0.7rem;
  margin-bottom: 1rem;
}

.download-arch-tabs button {
  display: grid;
  gap: 0.35rem;
  min-width: 6.4rem;
  padding: 0.85rem 0.9rem;
  border: 1px solid transparent;
  border-radius: 0.8rem;
  color: rgba(247, 239, 229, 0.72);
  background: rgba(255, 255, 255, 0.08);
  box-shadow: none;
}

.download-arch-tabs button.active {
  color: #fffaf2;
  background: rgba(255, 255, 255, 0.14);
  border-color: rgba(255, 252, 247, 0.12);
}

.download-arch-icon {
  font-size: 21.5px;
  line-height: 1;
}

.download-command-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem;
  border: 1px solid rgba(255, 252, 247, 0.1);
  border-radius: 0.72rem;
  background: rgba(255, 255, 255, 0.08);
  text-align: left;
}

.download-command-row code {
  min-width: 0;
  overflow: hidden;
  overflow-x: auto;
  color: #fffaf2;
  font-family: var(--font-code);
  font-size: var(--text-sm);
  font-weight: 700;
  white-space: nowrap;
  scrollbar-width: none;
  -ms-overflow-style: none;
}

.download-command-row code::-webkit-scrollbar {
  display: none;
}

.download-command-row button {
  padding: 0.35rem 0.55rem;
  border-radius: 0.55rem;
  color: #fffaf2;
  background: rgba(255, 255, 255, 0.1);
  box-shadow: none;
  font-size: var(--text-xs);
}

.download-hint {
  margin: 0.6rem 0 0;
  font-size: var(--text-sm);
}

.download-command-hint {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  width: 100%;
}

.download-recommend-badge {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.32rem;
  padding: 0.22rem 0.62rem 0.24rem 0.38rem;
  border: 1px solid rgba(255, 232, 185, 0.32);
  border-radius: 999px;
  color: #fff3d9;
  background:
    linear-gradient(135deg, rgba(255, 214, 133, 0.28), rgba(184, 149, 106, 0.12) 48%, rgba(255, 255, 255, 0.09)),
    rgba(255, 255, 255, 0.08);
  box-shadow:
    inset 0 1px 0 rgba(255, 252, 247, 0.2),
    0 0 0 1px rgba(215, 173, 114, 0.08),
    0 8px 22px rgba(0, 0, 0, 0.16),
    0 0 24px rgba(215, 173, 114, 0.12);
  font-size: 11px;
  font-weight: 900;
  letter-spacing: 0.035em;
  line-height: 1;
  overflow: hidden;
}

.download-recommend-badge::before {
  content: "";
  position: absolute;
  inset: -60% auto -60% -45%;
  width: 48%;
  background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.32), transparent);
  transform: rotate(18deg);
  animation: download-badge-shine 3.2s ease-in-out infinite;
}

.download-recommend-badge-icon {
  position: relative;
  z-index: 1;
  display: inline-grid;
  place-items: center;
  width: 1rem;
  height: 1rem;
  border-radius: 999px;
  color: #2a1f18;
  background: linear-gradient(135deg, #ffe4a8, #d7ad72);
  box-shadow: 0 0 0 3px rgba(215, 173, 114, 0.14);
  font-size: 9.5px;
  line-height: 1;
}

.download-recommend-badge span:not(.download-recommend-badge-divider) {
  position: relative;
  z-index: 1;
}

.download-recommend-badge-divider {
  position: relative;
  z-index: 1;
  width: 1px;
  height: 0.72rem;
  background: rgba(255, 232, 185, 0.32);
}

@keyframes download-badge-shine {
  0%,
  46% {
    transform: translateX(0) rotate(18deg);
  }

  76%,
  100% {
    transform: translateX(340%) rotate(18deg);
  }
}

.download-divider {
  display: flex;
  align-items: center;
  gap: 0.8rem;
  margin: 1rem 0;
  color: rgba(247, 239, 229, 0.58);
  font-weight: 800;
}

.download-divider::before,
.download-divider::after {
  content: "";
  flex: 1;
  height: 1px;
  background: rgba(255, 252, 247, 0.1);
}

.download-main-button {
  width: 100%;
  padding: 0.85rem 1rem;
  border-radius: 999px;
  color: #211a28;
  background: #fffaf2;
  box-shadow: none;
  font-weight: 900;
}

.download-main-tooltip-wrap {
  position: relative;
}

.download-main-tooltip-wrap::before,
.download-main-tooltip-wrap::after {
  position: absolute;
  left: 50%;
  z-index: 2;
  opacity: 0;
  pointer-events: none;
  transform: translate(-50%, 0.35rem);
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}

.download-main-tooltip-wrap::before {
  content: attr(data-tooltip);
  bottom: calc(100% + 0.7rem);
  width: max-content;
  max-width: min(24rem, calc(100vw - 3rem));
  padding: 0.55rem 0.75rem;
  border: 1px solid rgba(255, 252, 247, 0.14);
  border-radius: 0.7rem;
  color: #fffaf2;
  background: rgba(30, 22, 35, 0.94);
  box-shadow: 0 16px 36px rgba(0, 0, 0, 0.28);
  font-size: var(--text-sm);
  font-weight: 700;
  line-height: 1.45;
  white-space: normal;
}

.download-main-tooltip-wrap::after {
  content: "";
  bottom: calc(100% + 0.35rem);
  width: 0.7rem;
  height: 0.7rem;
  background: rgba(30, 22, 35, 0.94);
  transform: translate(-50%, 0.35rem) rotate(45deg);
}

.download-main-tooltip-wrap:hover::before,
.download-main-tooltip-wrap:hover::after,
.download-main-tooltip-wrap:focus-within::before,
.download-main-tooltip-wrap:focus-within::after {
  opacity: 1;
  transform: translate(-50%, 0) rotate(0deg);
}

.download-main-tooltip-wrap:hover::after,
.download-main-tooltip-wrap:focus-within::after {
  transform: translate(-50%, 0) rotate(45deg);
}

.download-quarantine {
  margin-top: 1.2rem;
  padding-top: 1rem;
  border-top: 1px solid rgba(255, 252, 247, 0.1);
}

.download-quarantine p {
  margin: 0 0 0.65rem;
  font-size: var(--text-sm);
  font-weight: 700;
}

.download-settings-tip {
  margin: 1.2rem 0 0;
  padding-top: 1rem;
  border-top: 1px solid rgba(255, 252, 247, 0.1);
  color: rgba(247, 239, 229, 0.72);
  font-size: var(--text-sm);
  font-weight: 800;
}

.download-command-row-small code {
  font-size: var(--text-xs);
}

@media (max-width: 920px) {
  .portal-nav {
    grid-template-columns: 1fr auto;
    border-radius: var(--radius-xl);
  }

  .portal-links {
    display: none;
  }

  .portal-hero-grid,
  .portal-card-grid,
  .portal-use-case-grid {
    grid-template-columns: 1fr;
  }

  .portal-hero-grid {
    padding-top: 2.4rem;
  }

  .portal-demo-card {
    min-height: 390px;
  }
}

@media (max-width: 620px) {
  .portal-hero,
  .portal-section,
  .portal-final-cta {
    width: min(100% - 1rem, 1180px);
  }

  .portal-nav,
  .portal-actions {
    align-items: stretch;
  }

  .portal-nav {
    position: fixed;
    top: 0.5rem;
    grid-template-columns: 1fr;
    width: calc(100% - 1rem);
  }

  .portal-hero {
    padding-top: 8.8rem;
  }

  .portal-actions {
    justify-self: stretch;
  }

  .portal-actions > * {
    flex: 1;
  }

  .portal-demo-message,
  .portal-demo-message-agent {
    width: 100%;
  }
}
</style>
