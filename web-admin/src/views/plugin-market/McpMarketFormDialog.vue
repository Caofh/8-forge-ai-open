<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ElMessage, type FormInstance, type FormRules } from 'element-plus'
import { createMcpMarketItem, updateMcpMarketItem } from '@/api/mcp-market'
import type { McpMarketItem, McpMarketPayload, McpTransportType } from '@/types/market'
import StringListEditor from '@/components/common/StringListEditor.vue'
import KeyValueEditor from '@/components/common/KeyValueEditor.vue'

/**
 * MCP 的新增 / 编辑弹窗。
 *
 * 表单结构完全跟着服务端（app/controller/8ForgeAi/mcpMarket.js）的必填规则走：
 *   - mcp_key 会被客户端当作全局 MCP 的 server id → ^[a-z0-9]+([_-][a-z0-9]+)*$
 *   - stdio 必须有 command；http / sse 必须有 url
 *   - args 存 JSON 数组（整串上限 2000 字符），headers / env 存 JSON 对象
 *   - command 上限 255，url / doc_url 上限 1000
 *
 * 这一页填的东西会在用户机器上真正被执行（stdio 的 command + args），
 * 所以后台只对 role=1 的超级管理员开放，这一层权限由路由守卫统一把关。
 */
const props = defineProps<{
  modelValue: boolean
  item: McpMarketItem | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'saved', row: McpMarketItem): void
  (e: 'reload'): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const formRef = ref<FormInstance>()
const submitting = ref(false)
const isEdit = computed(() => Boolean(props.item?.id))

const MCP_KEY_PATTERN = /^[a-z0-9]+([_-][a-z0-9]+)*$/

function emptyForm(): McpMarketPayload {
  return {
    mcp_key: '',
    mcp_name: '',
    mcp_desc: '',
    usage_guide: '',
    type: 'stdio',
    command: 'npx',
    args: [],
    url: '',
    headers: {},
    env: {},
    doc_url: '',
    sort_num: 0,
    status: '1',
  }
}

function fromItem(item: McpMarketItem): McpMarketPayload {
  return {
    mcp_key: item.mcp_key || '',
    mcp_name: item.mcp_name || '',
    mcp_desc: item.mcp_desc || '',
    usage_guide: item.usage_guide || '',
    type: item.type === 'http' || item.type === 'sse' ? item.type : 'stdio',
    command: item.command || '',
    args: Array.isArray(item.args) ? [...item.args] : [],
    url: item.url || '',
    headers: { ...(item.headers || {}) },
    env: { ...(item.env || {}) },
    doc_url: item.doc_url || '',
    sort_num: Number(item.sort_num || 0),
    status: item.status === '0' ? '0' : '1',
  }
}

const form = reactive<McpMarketPayload>(emptyForm())

const isStdio = computed(() => form.type === 'stdio')

const rules: FormRules<McpMarketPayload> = {
  mcp_key: [
    { required: true, message: '请填写 mcp_key', trigger: 'blur' },
    {
      validator: (_rule, value: string, callback) => {
        const text = String(value || '').trim()
        if (!text) return callback()
        if (!MCP_KEY_PATTERN.test(text)) {
          return callback(new Error('只能由小写字母、数字、连字符或下划线组成，如 howtocook-mcp'))
        }
        return callback()
      },
      trigger: 'blur',
    },
  ],
  type: [{ required: true, message: '请选择连接方式', trigger: 'change' }],
  command: [
    {
      validator: (_rule, value: string, callback) => {
        if (form.type !== 'stdio') return callback()
        if (!String(value || '').trim()) return callback(new Error('stdio 类型必须填写启动命令'))
        if (String(value).length > 255) return callback(new Error('启动命令最多 255 个字符'))
        return callback()
      },
      trigger: 'blur',
    },
  ],
  url: [
    {
      validator: (_rule, value: string, callback) => {
        if (form.type === 'stdio') return callback()
        if (!String(value || '').trim()) return callback(new Error(`${form.type} 类型必须填写服务地址`))
        if (String(value).length > 1000) return callback(new Error('服务地址最多 1000 个字符'))
        return callback()
      },
      trigger: 'blur',
    },
  ],
  doc_url: [
    {
      validator: (_rule, value: string, callback) => {
        if (String(value || '').length > 1000) return callback(new Error('文档地址最多 1000 个字符'))
        return callback()
      },
      trigger: 'blur',
    },
  ],
  mcp_desc: [
    {
      validator: (_rule, value: string, callback) => {
        if (String(value || '').length > 1000) return callback(new Error('描述最多 1000 个字符'))
        return callback()
      },
      trigger: 'blur',
    },
  ],
  usage_guide: [
    {
      validator: (_rule, value: string, callback) => {
        if (String(value || '').length > 20000) return callback(new Error('详情最多 20000 个字符'))
        return callback()
      },
      trigger: 'blur',
    },
  ],
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    Object.assign(form, props.item ? fromItem(props.item) : emptyForm())
    formRef.value?.clearValidate()
  },
)

function close() {
  visible.value = false
}

watch(
  () => form.type,
  () => {
    formRef.value?.clearValidate(['command', 'url'])
  },
)

/* -------- 批量粘贴：args 用命令行 / JSON 数组，headers / env 用 JSON 对象 -------- */

const argsImportVisible = ref(false)
const argsImportText = ref('')
const headersImportVisible = ref(false)
const headersImportText = ref('')
const envImportVisible = ref(false)
const envImportText = ref('')

function applyArgsImport() {
  const raw = argsImportText.value.trim()
  if (!raw) {
    form.args = []
    argsImportVisible.value = false
    return
  }

  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) throw new Error('not array')
      form.args = parsed.map((item) => String(item))
      argsImportVisible.value = false
      return
    } catch {
      ElMessage.error('JSON 数组格式不正确，例如 ["-y","howtocook-mcp"]')
      return
    }
  }

  // 命令行形态：按空白切分
  form.args = raw.split(/\s+/).filter(Boolean)
  argsImportVisible.value = false
}

function applyMapImport(kind: 'headers' | 'env', text: string): boolean {
  const raw = text.trim()
  if (!raw) {
    form[kind] = {}
    return true
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      ElMessage.error('需要一个 JSON 对象，例如 {"Authorization":"Bearer xxx"}')
      return false
    }
    form[kind] = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]))
    return true
  } catch {
    ElMessage.error('JSON 格式不正确，请检查引号与逗号')
    return false
  }
}

function applyHeadersImport() {
  if (applyMapImport('headers', headersImportText.value)) headersImportVisible.value = false
}

function applyEnvImport() {
  if (applyMapImport('env', envImportText.value)) envImportVisible.value = false
}

/* ---------------------------------- 提交 ---------------------------------- */

async function submit() {
  const instance = formRef.value
  if (!instance) return

  const valid = await instance.validate().catch(() => false)
  if (!valid) return

  // 空行过滤：args 去掉空串，headers / env 去掉空 key（服务端也会过滤，这里保持发送内容干净）
  const args = form.args.map((item) => String(item).trim()).filter(Boolean)
  const headers = Object.fromEntries(Object.entries(form.headers).filter(([key]) => key.trim()))
  const env = Object.fromEntries(Object.entries(form.env).filter(([key]) => key.trim()))

  const payload: McpMarketPayload = {
    mcp_key: form.mcp_key.trim(),
    mcp_name: form.mcp_name.trim() || form.mcp_key.trim(),
    mcp_desc: form.mcp_desc.trim(),
    usage_guide: form.usage_guide,
    type: form.type,
    command: isStdio.value ? form.command.trim() : '',
    args: isStdio.value ? args : [],
    url: isStdio.value ? '' : form.url.trim(),
    headers: isStdio.value ? {} : headers,
    env,
    doc_url: form.doc_url.trim(),
    sort_num: Number(form.sort_num),
    status: form.status,
  }

  submitting.value = true
  try {
    if (props.item?.id) {
      await updateMcpMarketItem(props.item.id, payload)
      emit('saved', {
        ...props.item,
        ...payload,
        update_time: new Date().toISOString().slice(0, 19).replace('T', ' '),
      })
      ElMessage.success('已保存')
      close()
    } else {
      const insertId = await createMcpMarketItem(payload)
      if (insertId) {
        const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
        emit('saved', { ...payload, id: insertId, create_time: now, update_time: now })
      } else {
        emit('reload')
      }
      ElMessage.success('已新增')
      close()
    }
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '保存失败')
  } finally {
    submitting.value = false
  }
}

const typeOptions: Array<{ value: McpTransportType; label: string; desc: string }> = [
  { value: 'stdio', label: 'stdio', desc: '本机进程：npx / uvx / 可执行文件，通过标准输入输出通信' },
  { value: 'http', label: 'http', desc: '远程服务：客户端用 Streamable HTTP 连接' },
  { value: 'sse', label: 'sse', desc: '远程服务：Server-Sent Events（旧版协议）' },
]

const typeDesc = computed(() => typeOptions.find((item) => item.value === form.type)?.desc || '')

/** 提示文案里要展示的占位符样例（避免在模板里写 $ + { 被当成插值） */
const ENV_REF_SAMPLE = '${MY_KEY}'
const ENV_PLACEHOLDER = '如 MY_KEY 对应的值'

/**
 * URL 样例必须用绑定传入：静态属性里写 `https://…` 会被模板解析器当成
 * 新的属性绑定（`:` 前缀），后面的属性与节点全部解析错位。
 */
const MCP_URL_PLACEHOLDER = 'https://example.com/mcp'
const MCP_DOC_PLACEHOLDER = '可选，如 https://mcp.so/zh/servers/xxx'
const ENV_JSON_SAMPLE = '例如 {"API_KEY":"值或 ${VAR} 引用"}'
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="isEdit ? '编辑 MCP' : '新增 MCP'"
    width="760px"
    top="5vh"
    :close-on-click-modal="false"
    destroy-on-close
  >
    <el-form ref="formRef" :model="form" :rules="rules" label-width="104px">
      <el-form-item label="mcp_key" prop="mcp_key">
        <el-input
          v-model="form.mcp_key"
          :disabled="isEdit"
          placeholder="如 howtocook-mcp（小写字母 + 连字符/下划线）"
          maxlength="64"
          show-word-limit
        />
        <div class="form-tip">
          安装后直接作为全局 MCP 的 server id（写进 <code>mcp-servers.json</code>，也是
          <code>mcp_call_tool</code> 的 server 参数）。{{ isEdit ? '编辑时不允许修改。' : '创建后不建议修改。' }}
        </div>
      </el-form-item>

      <el-form-item label="显示名称" prop="mcp_name">
        <el-input v-model="form.mcp_name" placeholder="留空则与 mcp_key 相同" maxlength="255" show-word-limit />
      </el-form-item>

      <el-form-item label="一句话描述" prop="mcp_desc">
        <el-input
          v-model="form.mcp_desc"
          type="textarea"
          :rows="2"
          placeholder="列表里展示的一句话说明"
          maxlength="1000"
          show-word-limit
        />
      </el-form-item>

      <el-form-item label="连接方式" prop="type">
        <el-radio-group v-model="form.type">
          <el-radio-button v-for="option in typeOptions" :key="option.value" :value="option.value">
            {{ option.label }}
          </el-radio-button>
        </el-radio-group>
        <div class="form-tip">{{ typeDesc }}</div>
      </el-form-item>

      <template v-if="isStdio">
        <el-form-item label="启动命令" prop="command">
          <el-input v-model="form.command" placeholder="npx / uvx / 绝对路径可执行文件" maxlength="255" />
          <div class="form-tip">只填「可执行程序」本身，参数放到下面的启动参数里。</div>
        </el-form-item>

        <el-form-item label="启动参数">
          <StringListEditor v-model="form.args" placeholder="如 -y" />
          <div class="form-tip">
            按顺序拼在启动命令后面，整体存成 JSON 数组（上限 2000 字符）。
            <el-button link type="primary" size="small" @click="argsImportVisible = true">批量粘贴</el-button>
            <span v-if="form.args.length" class="count-hint">当前 {{ form.args.length }} 项</span>
          </div>
        </el-form-item>
      </template>

      <template v-else>
        <el-form-item label="服务地址" prop="url">
          <el-input v-model="form.url" :placeholder="MCP_URL_PLACEHOLDER" maxlength="1000" show-word-limit />
        </el-form-item>

        <el-form-item label="请求头">
          <KeyValueEditor
            v-model="form.headers"
            key-placeholder="如 Authorization"
            value-placeholder="如 Bearer xxx"
          />
          <div class="form-tip">
            会原样写进客户端配置，同样会下发给所有客户端，别放长期有效的密钥。
            <el-button link type="primary" size="small" @click="headersImportVisible = true">粘贴 JSON</el-button>
          </div>
        </el-form-item>
      </template>

      <el-form-item label="环境变量">
        <KeyValueEditor
          v-model="form.env"
          key-placeholder="如 API_KEY"
          :value-placeholder="ENV_PLACEHOLDER"
        />
        <div class="form-tip">
          值可以写成 <code>{{ ENV_REF_SAMPLE }}</code> 引用客户端自己的进程环境变量，由客户端展开。
          <strong>不要把真实密钥直接写在这里</strong> —— 它会下发给所有客户端。
          <el-button link type="primary" size="small" @click="envImportVisible = true">粘贴 JSON</el-button>
        </div>
      </el-form-item>

      <el-form-item label="文档地址" prop="doc_url">
        <el-input
          v-model="form.doc_url"
          :placeholder="MCP_DOC_PLACEHOLDER"
          maxlength="1000"
          show-word-limit
        />
      </el-form-item>

      <div class="form-row">
        <el-form-item label="排序" prop="sort_num" class="form-row__item">
          <el-input-number v-model="form.sort_num" :min="0" :max="999999" controls-position="right" />
          <div class="form-tip">越小越靠前</div>
        </el-form-item>

        <el-form-item label="状态" prop="status" class="form-row__item">
          <el-switch
            v-model="form.status"
            active-value="1"
            inactive-value="0"
            active-text="上架"
            inactive-text="下架"
            inline-prompt
          />
        </el-form-item>
      </div>

      <el-form-item label="使用详情" prop="usage_guide">
        <el-input
          v-model="form.usage_guide"
          type="textarea"
          :rows="8"
          resize="vertical"
          placeholder="Markdown：简单介绍 / 使用方式 / 示例。客户端「详情」弹窗直接渲染这段内容。"
          maxlength="20000"
          show-word-limit
        />
      </el-form-item>
    </el-form>

    <template #footer>
      <div class="dialog-footer">
        <span class="dialog-footer__hint">
          {{ isEdit ? `记录 ID：${props.item?.id}` : '新增后客户端刷新插件市场即可看到' }}
        </span>
        <div>
          <el-button @click="close">取消</el-button>
          <el-button type="primary" :loading="submitting" @click="submit">
            {{ isEdit ? '保存' : '新增' }}
          </el-button>
        </div>
      </div>
    </template>

    <!-- args 批量粘贴 -->
    <el-dialog v-model="argsImportVisible" title="批量粘贴参数" width="520px" append-to-body>
      <el-input
        v-model="argsImportText"
        type="textarea"
        :rows="5"
        placeholder='两种写法都可以：JSON 数组 ["-y","howtocook-mcp"]，或空格分隔 -y howtocook-mcp'
      />
      <template #footer>
        <el-button @click="argsImportVisible = false">取消</el-button>
        <el-button type="primary" @click="applyArgsImport">应用</el-button>
      </template>
    </el-dialog>

    <!-- headers 批量粘贴 -->
    <el-dialog v-model="headersImportVisible" title="粘贴请求头 JSON" width="520px" append-to-body>
      <el-input
        v-model="headersImportText"
        type="textarea"
        :rows="5"
        placeholder='例如 {"Authorization":"Bearer xxx"}'
      />
      <template #footer>
        <el-button @click="headersImportVisible = false">取消</el-button>
        <el-button type="primary" @click="applyHeadersImport">应用</el-button>
      </template>
    </el-dialog>

    <!-- env 批量粘贴 -->
    <el-dialog v-model="envImportVisible" title="粘贴环境变量 JSON" width="520px" append-to-body>
      <el-input
        v-model="envImportText"
        type="textarea"
        :rows="5"
        :placeholder="ENV_JSON_SAMPLE"
      />
      <template #footer>
        <el-button @click="envImportVisible = false">取消</el-button>
        <el-button type="primary" @click="applyEnvImport">应用</el-button>
      </template>
    </el-dialog>
  </el-dialog>
</template>

<style scoped>
.form-tip {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.65;
  color: var(--text-muted);
}

.form-tip code {
  font-family: var(--font-mono);
  font-size: 11.5px;
  padding: 1px 4px;
  border-radius: 4px;
  background: rgba(158, 142, 122, 0.14);
}

.count-hint {
  margin-left: 8px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.form-row {
  display: flex;
  gap: 8px;
  align-items: flex-start;
}

.form-row__item {
  flex: 1;
  min-width: 0;
}

.dialog-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.dialog-footer__hint {
  font-size: 12px;
  color: var(--text-muted);
}
</style>
