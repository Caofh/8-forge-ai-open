<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ElMessage, type FormInstance, type FormRules } from 'element-plus'
import {
  createSkillMarketItem,
  fetchSkillMarketList,
  updateSkillMarketItem,
} from '@/api/skill-market'
import type { SkillInstallType, SkillMarketItem, SkillMarketPayload } from '@/types/market'

/**
 * 技能的新增 / 编辑弹窗。
 *
 * 校验规则逐条对齐服务端约束（服务端的 skillMarket 控制器），
 * 目的不是「好看」，而是让运营在本地就把错误挡掉：
 *   - skill_key 会被客户端当作安装目录名，必须 ^[a-z0-9]+(-[a-z0-9]+)*$；
 *   - version 形如 1.0.0，允许 1 / 1.0 / 1.0.0.1 与 -beta.1 后缀；
 *   - download_url 上限 1000 字符；usage_guide 上限 20000 字符；
 *   - install_type=cmd 时必须填 install_command，zip 时必须填 download_url。
 *
 * 服务端校验依然会做一遍（它才是最终裁判），这里只负责提前拦，
 * 拿到服务端的中文报错时原样展示，不做二次包装。
 *
 * 一个实现上的注意点：条件字段用**扁平的 `v-if` / `v-else` 写在 el-form-item 上**，
 * 不要用 `<template v-if>` 去包一组 form-item —— vue-tsc 遇到这种包裹会丢失
 * `$setup` 的类型推导，把 `form.xxx` 误判成 `.value` 访问（整段模板都报错）。
 */
const props = defineProps<{
  modelValue: boolean
  /** null 表示新增 */
  item: SkillMarketItem | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'saved', row: SkillMarketItem): void
  /** 保存成功但拿不到新记录（insertId 缺失）时，让父组件重新拉列表 */
  (e: 'reload'): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const formRef = ref<FormInstance>()
const submitting = ref(false)

const isEdit = computed(() => Boolean(props.item?.id))

const SKILL_KEY_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/
const VERSION_PATTERN = /^\d+(\.\d+){0,3}([-+][0-9A-Za-z.-]+)?$/

/** 主入口路径的默认值：skill 目录根下的 SKILL.md */
const SKILL_ENTRY_DEFAULT = 'SKILL.md'

/**
 * 规范化主入口路径，返回空串表示非法。
 *
 * 与服务端的 skillMarket 控制器 的 entry_path 校验、
 * 以及客户端 skill-storage 的 normalizeSkillEntryPath 保持同一套口径：
 * 只允许 skill 目录内的相对路径，必须以 SKILL.md 结尾。
 */
function normalizeEntryPath(raw: string): string {
  const unified = String(raw || '').trim().replace(/\\/g, '/')
  if (!unified) return ''
  if (unified.startsWith('/') || /^[a-zA-Z]:\//.test(unified)) return ''
  const segments = unified
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.')
  if (!segments.length || segments.includes('..')) return ''
  if (segments[segments.length - 1] !== 'SKILL.md') return ''
  return segments.join('/')
}

/** 指令里的目录占位符（客户端会替换成本机 skills 目录） */
const DIR_TOKEN = '{dir}'

/**
 * 表单里的 URL 样例只能通过绑定传入。
 * 静态属性里直接写 `https://…` 会被模板解析器当成新的属性绑定（`:` 前缀），
 * 从这里开始后面的属性与节点全被解析歪掉，类型检查会报一串莫名其妙的 `.value` 错误。
 */
const ZIP_URL_PLACEHOLDER = 'https://…/xxx.zip'
const DOC_URL_PLACEHOLDER = '可选，如 https://github.com/xxx/yyy（展示在详情里）'

function emptyForm(): SkillMarketPayload {
  return {
    skill_key: '',
    skill_name: '',
    skill_desc: '',
    usage_guide: '',
    download_url: '',
    install_type: 'zip',
    install_command: '',
    entry_path: SKILL_ENTRY_DEFAULT,
    version: '1.0.0',
    sort_num: 0,
    status: '1',
  }
}

function fromItem(item: SkillMarketItem): SkillMarketPayload {
  return {
    skill_key: item.skill_key || '',
    skill_name: item.skill_name || '',
    skill_desc: item.skill_desc || '',
    usage_guide: item.usage_guide || '',
    download_url: item.download_url || '',
    install_type: item.install_type === 'cmd' ? 'cmd' : 'zip',
    install_command: item.install_command || '',
    // 老数据没有这一列时按默认值展示，避免输入框空着让人以为「没配置」
    entry_path: item.entry_path || SKILL_ENTRY_DEFAULT,
    version: item.version || '1.0.0',
    sort_num: Number(item.sort_num || 0),
    status: item.status === '0' ? '0' : '1',
  }
}

const form = reactive<SkillMarketPayload>(emptyForm())

const isCmdInstall = computed(() => form.install_type === 'cmd')

const rules: FormRules<SkillMarketPayload> = {
  skill_key: [
    { required: true, message: '请填写 skill_key', trigger: 'blur' },
    {
      validator: (_rule, value: string, callback) => {
        const text = String(value || '').trim()
        if (!text) return callback()
        if (!SKILL_KEY_PATTERN.test(text)) {
          return callback(new Error('只能由小写字母、数字、连字符组成，如 dashi-ppt'))
        }
        return callback()
      },
      trigger: 'blur',
    },
  ],
  version: [
    { required: true, message: '请填写版本号', trigger: 'blur' },
    {
      validator: (_rule, value: string, callback) => {
        const text = String(value || '').trim()
        if (!text) return callback()
        if (!VERSION_PATTERN.test(text)) return callback(new Error('版本号格式应形如 1.0.0'))
        return callback()
      },
      trigger: 'blur',
    },
  ],
  sort_num: [{ required: true, message: '请填写排序', trigger: 'change' }],
  install_type: [{ required: true, message: '请选择安装方式', trigger: 'change' }],
  entry_path: [
    {
      validator: (_rule, value: string, callback) => {
        const text = String(value || '').trim()
        // 留空 = 用默认的根目录 SKILL.md，不拦
        if (!text) return callback()
        if (!normalizeEntryPath(text)) {
          return callback(new Error('请填写相对 skill 目录的路径，且以 SKILL.md 结尾，如 project/deck/SKILL.md'))
        }
        return callback()
      },
      trigger: 'blur',
    },
  ],
  download_url: [
    {
      validator: (_rule, value: string, callback) => {
        if (form.install_type === 'zip' && !String(value || '').trim()) {
          return callback(new Error('Zip 安装必须填写资源地址'))
        }
        if (String(value || '').length > 1000) return callback(new Error('地址最多 1000 个字符'))
        return callback()
      },
      trigger: 'blur',
    },
  ],
  install_command: [
    {
      validator: (_rule, value: string, callback) => {
        if (form.install_type === 'cmd' && !String(value || '').trim()) {
          return callback(new Error('指令安装必须填写安装指令'))
        }
        if (String(value || '').length > 1000) return callback(new Error('安装指令最多 1000 个字符'))
        return callback()
      },
      trigger: 'blur',
    },
  ],
  skill_desc: [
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

// 打开弹窗时重置表单：编辑填现有值，新增给默认值
watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    Object.assign(form, props.item ? fromItem(props.item) : emptyForm())
    formRef.value?.clearValidate()
  },
)

/** 切换安装方式时清掉另一方式的校验提示，避免残留红字 */
watch(
  () => form.install_type,
  () => {
    formRef.value?.clearValidate(['download_url', 'install_command'])
  },
)

function close() {
  visible.value = false
}

async function submit() {
  const instance = formRef.value
  if (!instance) return

  const valid = await instance.validate().catch(() => false)
  if (!valid) return

  const payload: SkillMarketPayload = {
    skill_key: form.skill_key.trim(),
    skill_name: form.skill_name.trim(),
    skill_desc: form.skill_desc.trim(),
    usage_guide: form.usage_guide,
    download_url: form.download_url.trim(),
    install_type: form.install_type,
    // 非 cmd 方式把指令清空：服务端会存下来，客户端只在 cmd 时读它
    install_command: form.install_type === 'cmd' ? form.install_command.trim() : '',
    // 主入口：规范化后提交，留空表示根目录 SKILL.md（服务端会写成默认值）
    entry_path: normalizeEntryPath(form.entry_path) || SKILL_ENTRY_DEFAULT,
    version: form.version.trim(),
    sort_num: Number(form.sort_num),
    status: form.status,
  }

  submitting.value = true
  try {
    if (props.item?.id) {
      await updateSkillMarketItem(props.item.id, payload)
      emit('saved', {
        ...props.item,
        ...payload,
        update_time: new Date().toISOString().slice(0, 19).replace('T', ' '),
      })
      ElMessage.success('已保存')
      close()
    } else {
      const insertId = await createSkillMarketItem(payload)
      if (insertId) {
        const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
        emit('saved', { ...payload, id: insertId, create_time: now, update_time: now })
      } else {
        // 服务端没返回 insertId（不同 mysql 驱动的返回结构差异）：退回重新拉列表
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

/** 保存前顺手核对线上条目数（避免表单填一半就想对照现有数据） */
async function showOnlineCount() {
  try {
    const result = await fetchSkillMarketList()
    ElMessage.info(`线上技能共 ${result.total} 条（含下架）`)
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '读取失败')
  }
}

const installTypeLabel = computed<SkillInstallType>(() => form.install_type)
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="isEdit ? '编辑技能' : '新增技能'"
    width="720px"
    top="6vh"
    :close-on-click-modal="false"
    destroy-on-close
  >
    <el-form ref="formRef" :model="form" :rules="rules" label-width="104px" label-position="right">
      <el-form-item label="skill_key" prop="skill_key">
        <el-input
          v-model="form.skill_key"
          :disabled="isEdit"
          placeholder="如 dashi-ppt（小写字母 + 连字符）"
          maxlength="64"
          show-word-limit
        />
        <div class="form-tip">
          客户端用它作为安装目录名（<code>agents/skills/&lt;skill_key&gt;/</code>）。
          {{ isEdit ? '为保证已安装用户能正确匹配更新，编辑时不允许修改。' : '创建后也不建议修改。' }}
        </div>
      </el-form-item>

      <el-form-item label="技能名称" prop="skill_name">
        <el-input v-model="form.skill_name" placeholder="如 Dashi PPT" maxlength="255" show-word-limit />
      </el-form-item>

      <el-form-item label="一句话描述" prop="skill_desc">
        <el-input
          v-model="form.skill_desc"
          type="textarea"
          :rows="2"
          placeholder="列表里展示的一句话说明"
          maxlength="1000"
          show-word-limit
        />
      </el-form-item>

      <el-form-item label="安装方式" prop="install_type">
        <el-radio-group v-model="form.install_type">
          <el-radio-button value="zip">Zip 包下载</el-radio-button>
          <el-radio-button value="cmd">指令安装（npx 等）</el-radio-button>
        </el-radio-group>
      </el-form-item>

      <el-form-item v-show="!isCmdInstall" label="资源地址" prop="download_url">
        <el-input
          v-model="form.download_url"
          :placeholder="ZIP_URL_PLACEHOLDER"
          maxlength="1000"
          show-word-limit
        />
        <div class="form-tip">客户端下载该 zip 并解包到本地 skills 目录，这是 zip 方式的唯一安装来源。</div>
      </el-form-item>

      <el-form-item v-show="isCmdInstall" label="安装指令" prop="install_command">
        <el-input
          v-model="form.install_command"
          :placeholder="`npx dashi-ppt-skill@latest --dir ${DIR_TOKEN}`"
          maxlength="1000"
          show-word-limit
        />
        <div class="form-tip">
          <code>{{ DIR_TOKEN }}</code> 由客户端替换成本机 skills 目录，<strong>不要写绝对路径</strong>；
          指令会在客户端后台直接执行，只允许单行。
        </div>
      </el-form-item>

      <el-form-item v-show="isCmdInstall" label="文档地址" prop="download_url">
        <el-input
          v-model="form.download_url"
          :placeholder="DOC_URL_PLACEHOLDER"
          maxlength="1000"
          show-word-limit
        />
        <div class="form-tip">指令安装时这一栏只用于展示，可以留空。</div>
      </el-form-item>

      <el-form-item label="主入口" prop="entry_path">
        <el-input
          v-model="form.entry_path"
          :placeholder="SKILL_ENTRY_DEFAULT"
          maxlength="500"
          show-word-limit
        />
        <div class="form-tip">
          相对 skill 目录的主入口文件路径，默认 <code>{{ SKILL_ENTRY_DEFAULT }}</code>。
          主入口不在根目录时按实际位置填，如 <code>project/deck/SKILL.md</code>；
          客户端安装后会把它记进本机 <code>skills/.skill-entries.json</code>，
          列表与提示注入都读这一份。留空按默认值处理。
        </div>
      </el-form-item>

      <div class="form-row">
        <el-form-item label="版本号" prop="version" class="form-row__item">
          <el-input v-model="form.version" placeholder="1.0.0" maxlength="32" />
        </el-form-item>

        <el-form-item label="排序" prop="sort_num" class="form-row__item form-row__item--sort">
          <el-input-number v-model="form.sort_num" :min="0" :max="999999" controls-position="right" />
          <div class="form-tip">越小越靠前</div>
        </el-form-item>

        <el-form-item label="状态" prop="status" class="form-row__item form-row__item--sort">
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
          :rows="10"
          resize="vertical"
          placeholder="Markdown：能做什么 / 使用方式 / 示例。客户端「详情」弹窗直接渲染这段内容。"
          maxlength="20000"
          show-word-limit
        />
        <div class="form-tip">
          支持 Markdown（标题、列表、代码块、表格）。
          <el-button link type="primary" size="small" @click="showOnlineCount">看看线上现有条目数</el-button>
        </div>
      </el-form-item>
    </el-form>

    <template #footer>
      <div class="dialog-footer">
        <span class="dialog-footer__hint">
          {{ isEdit ? `记录 ID：${props.item?.id}（安装方式：${installTypeLabel}）` : '新增后客户端刷新插件市场即可看到' }}
        </span>
        <div>
          <el-button @click="close">取消</el-button>
          <el-button type="primary" :loading="submitting" @click="submit">
            {{ isEdit ? '保存' : '新增' }}
          </el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.form-tip {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-muted);
}

.form-tip code {
  font-family: var(--font-mono);
  font-size: 11.5px;
  padding: 1px 4px;
  border-radius: 4px;
  background: rgba(158, 142, 122, 0.14);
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

.form-row__item--sort {
  flex: 0 0 168px;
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
