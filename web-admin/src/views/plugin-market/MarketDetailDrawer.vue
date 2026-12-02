<script setup lang="ts">
import { computed } from 'vue'
import { CopyDocument, Link } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import type { McpMarketItem, SkillMarketItem } from '@/types/market'
import MarkdownView from '@/components/common/MarkdownView.vue'

/**
 * 详情抽屉（技能 / MCP 共用）。
 *
 * 为什么详情要单独做一个只读视图：运营最常确认的两件事是
 *   1. 客户端「详情」弹窗里到底会显示成什么样（= usage_guide 的渲染效果）；
 *   2. 安装参数到底对不对（skill 的指令 / MCP 的 command+args+env）。
 * 这两件事在编辑表单里都看不清楚（表单里是原始文本、字段是散开的）。
 */
const props = defineProps<{
  modelValue: boolean
  kind: 'skill' | 'mcp'
  skill?: SkillMarketItem | null
  mcp?: McpMarketItem | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const title = computed(() =>
  props.kind === 'skill'
    ? props.skill?.skill_name || props.skill?.skill_key || '技能详情'
    : props.mcp?.mcp_name || props.mcp?.mcp_key || 'MCP 详情',
)

const subtitle = computed(() => (props.kind === 'skill' ? props.skill?.skill_key : props.mcp?.mcp_key) || '')

const usageGuide = computed(() =>
  props.kind === 'skill' ? props.skill?.usage_guide : props.mcp?.usage_guide,
)

/** skill 的安装来源：zip 给资源地址，cmd 给安装指令 */
const skillInstallCommand = computed(() => {
  const row = props.skill
  if (!row) return ''
  if (row.install_type === 'cmd') return row.install_command || ''
  return row.download_url ? `下载并解包：${row.download_url}` : ''
})

/** MCP 的连接摘要，按 JSON 结构展示（与客户端写入 mcp-servers.json 的形状一致） */
const mcpConfigText = computed(() => {
  const row = props.mcp
  if (!row) return ''

  const config: Record<string, unknown> = { type: row.type }
  if (row.type === 'stdio') {
    config.command = row.command
    if (row.args?.length) config.args = row.args
  } else {
    config.url = row.url
    if (Object.keys(row.headers || {}).length) config.headers = row.headers
  }
  if (Object.keys(row.env || {}).length) config.env = row.env

  return JSON.stringify({ [row.mcp_key]: config }, null, 2)
})

async function copyText(text: string, label: string) {
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    ElMessage.success(`${label}已复制`)
  } catch {
    ElMessage.error('复制失败，请手动选中复制')
  }
}

function openDocUrl(url: string) {
  if (!url) return
  window.open(url, '_blank', 'noopener,noreferrer')
}

const docUrl = computed(() => (props.kind === 'skill' ? props.skill?.download_url : props.mcp?.doc_url) || '')
const docLabel = computed(() => (props.kind === 'skill' ? '资源 / 文档地址' : '使用文档'))
</script>

<template>
  <el-drawer v-model="visible" size="620px" :with-header="false" class="detail-drawer">
    <div class="detail">
      <header class="detail__head">
        <div class="detail__title-row">
          <h2 class="detail__title">{{ title }}</h2>
          <el-tag
            size="small"
            :type="(kind === 'skill' ? skill?.status : mcp?.status) === '1' ? 'success' : 'info'"
            effect="light"
          >
            {{ (kind === 'skill' ? skill?.status : mcp?.status) === '1' ? '已上架' : '已下架' }}
          </el-tag>
        </div>
        <p class="detail__sub code-text">{{ subtitle }}</p>
      </header>

      <!-- 技能：安装信息 -->
      <section v-if="kind === 'skill' && skill" class="detail__section">
        <h3 class="detail__section-title">安装信息</h3>
        <dl class="detail__grid">
          <dt>安装方式</dt>
          <dd>{{ skill.install_type === 'cmd' ? '指令安装' : 'Zip 包下载' }}</dd>
          <dt>主入口</dt>
          <dd class="code-text">{{ skill.entry_path || 'SKILL.md' }}</dd>
          <dt>版本号</dt>
          <dd class="code-text">{{ skill.version || '—' }}</dd>
          <dt>排序</dt>
          <dd>{{ skill.sort_num }}</dd>
        </dl>

        <div v-if="skillInstallCommand" class="detail__block">
          <div class="detail__block-head">
            <span>{{ skill.install_type === 'cmd' ? '安装指令' : '资源地址' }}</span>
            <el-button link :icon="CopyDocument" size="small" @click="copyText(skillInstallCommand, '内容')">
              复制
            </el-button>
          </div>
          <pre class="detail__code">{{ skillInstallCommand }}</pre>
        </div>
      </section>

      <!-- MCP：连接配置 -->
      <section v-if="kind === 'mcp' && mcp" class="detail__section">
        <h3 class="detail__section-title">连接配置</h3>
        <dl class="detail__grid">
          <dt>连接方式</dt>
          <dd class="code-text">{{ mcp.type }}</dd>
          <dt>排序</dt>
          <dd>{{ mcp.sort_num }}</dd>
        </dl>

        <div class="detail__block">
          <div class="detail__block-head">
            <span>写入客户端的配置（等价于「导入 MCP JSON」）</span>
            <el-button link :icon="CopyDocument" size="small" @click="copyText(mcpConfigText, '配置')">
              复制
            </el-button>
          </div>
          <pre class="detail__code">{{ mcpConfigText }}</pre>
        </div>
      </section>

      <!-- 文档地址 -->
      <section v-if="docUrl" class="detail__section">
        <h3 class="detail__section-title">{{ docLabel }}</h3>
        <el-button link :icon="Link" @click="openDocUrl(docUrl)">{{ docUrl }}</el-button>
      </section>

      <!-- 详情正文 -->
      <section class="detail__section">
        <h3 class="detail__section-title">使用详情（客户端「详情」弹窗的效果）</h3>
        <MarkdownView :content="usageGuide" empty-text="这条记录还没有填写使用详情，客户端详情弹窗会是空的" />
      </section>

      <footer v-if="kind === 'skill' ? skill : mcp" class="detail__foot">
        <span>记录 ID：{{ kind === 'skill' ? skill?.id : mcp?.id }}</span>
        <span>更新于 {{ (kind === 'skill' ? skill?.update_time : mcp?.update_time) || '—' }}</span>
      </footer>
    </div>
  </el-drawer>
</template>

<style scoped>
.detail {
  padding: 4px 2px 20px;
}

.detail__head {
  padding-bottom: 16px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 20px;
}

.detail__title-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.detail__title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--text-heading);
  line-height: 1.4;
}

.detail__sub {
  margin: 6px 0 0;
  font-size: 12.5px;
}

.detail__section {
  margin-bottom: 24px;
}

.detail__section-title {
  margin: 0 0 10px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-heading);
  letter-spacing: 0.2px;
}

.detail__grid {
  display: grid;
  grid-template-columns: 88px 1fr;
  gap: 8px 12px;
  margin: 0 0 12px;
  font-size: 13px;
}

.detail__grid dt {
  color: var(--text-muted);
}

.detail__grid dd {
  margin: 0;
  color: var(--text);
}

.detail__block {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  overflow: hidden;
  background: var(--bg-elevated);
}

.detail__block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 12px;
  font-size: 12px;
  color: var(--text-muted);
  border-bottom: 1px solid var(--border);
}

.detail__code {
  margin: 0;
  padding: 12px 14px;
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 320px;
  overflow: auto;
}

.detail__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  color: var(--text-muted);
}
</style>
