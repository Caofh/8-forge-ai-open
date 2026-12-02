<script setup lang="ts">
import { computed, ref } from "vue";

const emit = defineEmits<{
  goHome: [];
  openDownload: [];
}>();

type DocMode = "overview" | "pages" | "paths" | "tools";

interface CapabilityLayer {
  level: string;
  title: string;
  summary: string;
  items: string[];
}

interface ClickFlow {
  label: string;
  action: string;
  result: string;
}

interface PageGuide {
  id: string;
  module: string;
  title: string;
  desc: string;
  capabilities: string[];
  clickFlows: ClickFlow[];
}

interface UsageGuide {
  title: string;
  steps: string[];
}

const docPrinciples = [
  "本地优先：项目、模型配置、日志、Skill 和任务配置以本机数据为主。",
  "可审计：模型调用、工具执行、文件变更和 token 消耗都有可追踪入口。",
  "可中断：Agent 执行、工作流运行和危险 Git 操作都有停止或确认机制。",
  "可复用：把提示词沉淀为 Skill，把流程沉淀为 Workflow，把项目动作沉淀为预置任务。",
  "可扩展：通过 OpenAI/Anthropic 兼容模型、MCP 服务和本地脚本扩展系统能力。",
];

const capabilityLayers: CapabilityLayer[] = [
  {
    level: "L1",
    title: "应用工作台",
    summary: "负责窗口、语言、版本、模块切换和系统级通知，是所有功能的入口层。",
    items: [
      "窗口控制：关闭、最小化、全屏、打开新窗口、重置窗口尺寸。",
      "模块切换：Ai-agent、工作流、Git-tree 三个主工作区。",
      "页面刷新：在安全状态下刷新当前页面，模型运行中会禁用。",
      "软件更新：自动检查新版本、展示更新提示、安装更新并倒计时重启。",
      "语言切换：在门户页和应用内切换简体中文/英文。",
      "系统通知：Agent 回复完成、ask-me 卡片等待确认、版本更新完成、工作流推送等事件可触发通知。",
    ],
  },
  {
    level: "L2",
    title: "Agent 项目执行层",
    summary:
      "以本地项目为上下文，让模型读取文件、生成计划、调用工具、管理会话并推动真实任务。",
    items: [
      "项目管理：添加项目、选择文件夹、重命名、修改描述、删除、打开归档会话。",
      "会话管理：新建对话、选择对话、重命名、移动项目、归档、删除、恢复归档。",
      "对话执行：输入文本、粘贴截图、上传附件、切换模型、调整思考深度和执行权限。",
      "工具审批：在请求批准模式下，对文件编辑、联网搜索、命令执行逐项允许或拒绝。",
      "执行复盘：查看工作过程、模型轮次、token 用量、工具输出、文件变更和 diff。",
      "辅助工具：AI 翻译、复制当前会话、分享会话、生成会话海报、消息锚点导航。",
      "项目侧栏：内嵌终端、子会话、浏览器，多标签增删改和宽度拖拽。",
      "多需求隔离：按分组和需求串行执行，每个需求拥有独立目标分支与隔离子会话。",
      "项目预置任务：把常用 Shell、终端、AI 任务、工作流和 Markdown 文档保存为一键动作。",
    ],
  },
  {
    level: "L3",
    title: "Workflow 编排层",
    summary:
      "把可重复任务沉淀为可视化流程，支持节点连接、变量传递、运行记录和版本管理。",
    items: [
      "工作流列表：创建、选择、复制、删除工作流，导入示例工作流。",
      "画布编辑：添加节点、拖拽连线、框选、多选、缩放、自动排版、撤销和重做。",
      "节点类型：开始、结束、Agent、条件分支、并行、循环、工具、设置变量、推送。",
      "参数编辑：JSON 参数、提示词、表达式、工具参数、输出参数和变量引用。",
      "模板复用：把常用节点配置保存为可复用模板。",
      "版本管理：保存当前版本、保存新版本、查看历史版本并返回最新。",
      "运行控制：传入开始参数、运行、查看进度和输出、中断运行。",
    ],
  },
  {
    level: "L4",
    title: "Git-tree 版本管理层",
    summary:
      "围绕 Git 仓库提供提交历史、工作区变更、分支、拉取、推送、合并和贮藏操作。",
    items: [
      "仓库入口：读取 Ai-agent 项目，校验 Git 仓库状态，选择项目进入版本视图。",
      "工作区：查看已暂存/未暂存文件、切换暂存视图、选择文件、打开文件、查看 diff。",
      "提交：AI 生成 Commit、选择前缀和语言、填写提交信息、选择推送、绕过钩子、更正提交。",
      "历史：按分支、描述、hash、作者、日期筛选提交，查看提交详情和文件 diff。",
      "分支：创建、删除、重命名、检出远端分支、跟踪远端、复制分支名、双击切换分支。",
      "远端同步：Fetch、Pull、Push，支持选择远端和目标分支。",
      "合并与贮藏：按分支或版本合并，创建 stash、应用 stash、删除 stash。",
      "危险操作确认：丢弃文件、移除文件、批量处理和丢弃 hunk 前均进入确认弹窗。",
    ],
  },
  {
    level: "L5",
    title: "设置与扩展层",
    summary:
      "集中管理模型、提示词、日志、定时任务、Skill 和 MCP，扩展 Agent 可用能力。",
    items: [
      "首次配置：扫描 Codex、Claude、Cline、Continue、Gemini、Ollama 等本机模型配置并导入。",
      "模型配置：新增模型、选择协议、填写 Base URL/API Key/Model ID、设置上下文长度和请求参数。",
      "全局提示词：向所有会话注入统一角色、规则和偏好。",
      "联网搜索：配置百度 Cookie，减少验证码或限流影响。",
      "Token 统计与模型日志：查看 SQLite 中的用量趋势、请求、响应、轮次和复制内容。",
      "会话日志：按项目浏览历史会话，查看消息详情，跳回主界面继续对话。",
      "会话归档：系统提示会带上本项目归档会话所在的本地 SQLite（agents/sql-DB/sessions.sqlite，归档标记字段 agent_sessions.archived_at）和当前项目 id，问「本项目归档了哪些会话」时模型直接查库、默认列出全部归档会话（不截断为最新 N 条），不靠对话历史猜。",
      "定时任务：按 Cron 触发 Shell、打开 URL、系统推送、工作流或 Agent Prompt。",
      "全局 Skill：创建、查看、编辑、删除和启用 Skill，注入所有对话。",
      "项目 Skill：在项目设置里选择 .agents/skills 下的 Skill，仅注入当前项目。",
      "MCP 服务：导入 mcpServers JSON 或手动配置 stdio/HTTP/SSE 服务，启停、编辑、删除并向 Agent 暴露工具。",
    ],
  },
];

const pageGuides: PageGuide[] = [
  // {
  //   id: "portal",
  //   module: "门户",
  //   title: "门户文档首页",
  //   desc: "面向首次了解和下载安装的访问者，展示产品能力、工作方式、适用场景和下载入口。",
  //   capabilities: [
  //     "官网导航",
  //     "平滑滚动",
  //     "语言切换",
  //     "架构选择下载",
  //     "安装命令复制",
  //     "隔离解除命令复制",
  //   ],
  //   clickFlows: [
  //     {
  //       label: "核心能力/工作方式/适用场景",
  //       action: "点击顶部导航锚点",
  //       result: "页面平滑滚动到对应区块。",
  //     },
  //     {
  //       label: "功能文档",
  //       action: "点击顶部导航入口",
  //       result: "整个主页面切换到功能文档工作台。",
  //     },
  //     {
  //       label: "立即开始使用/下载 8-forge-ai",
  //       action: "点击下载按钮",
  //       result: "打开下载弹窗，并重置复制状态。",
  //     },
  //     {
  //       label: "Apple 芯片/Intel 芯片",
  //       action: "点击架构选项",
  //       result: "切换下载目标和安装提示。",
  //     },
  //     {
  //       label: "复制安装命令",
  //       action: "点击复制",
  //       result: "复制 curl 安装脚本，失败时自动使用 textarea 兜底复制。",
  //     },
  //     {
  //       label: "下载 macOS 版",
  //       action: "点击主下载按钮",
  //       result: "读取更新元数据并打开对应芯片安装包，失败时打开安装脚本地址。",
  //     },
  //     {
  //       label: "解除隔离命令",
  //       action: "Apple 芯片模式下点击复制",
  //       result: "复制 sudo xattr 命令，便于安装后解除 macOS 隔离。",
  //     },
  //     { label: "关闭弹窗", action: "点击右上角 ×", result: "关闭下载弹窗。" },
  //   ],
  // },
  {
    id: "app-shell",
    module: "工作台",
    title: "应用顶部工作台",
    desc: "所有主功能的固定控制区，负责窗口、模块切换、刷新、更新和语言。",
    capabilities: [
      "窗口控制",
      "新窗口",
      "重置尺寸",
      "模块切换",
      "刷新",
      "更新安装",
      "系统通知",
    ],
    clickFlows: [
      {
        label: "关闭/最小化/全屏",
        action: "点击 macOS 风格窗口按钮",
        result: "关闭、最小化或切换全屏；模型运行中关闭会出现确认。",
      },
      {
        label: "打开新窗口",
        action: "点击新窗口图标",
        result: "创建一个新的 8-forge-ai 窗口。",
      },
      {
        label: "重置窗口尺寸",
        action: "点击尺寸重置图标",
        result: "恢复默认窗口大小。",
      },
      {
        label: "Ai-agent/工作流/Git-tree",
        action: "点击顶部模块按钮",
        result: "切换到对应主面板；Agent 或多需求执行中会禁用部分切换。",
      },
      {
        label: "刷新",
        action: "点击刷新当前页面",
        result: "重新加载当前工作区；运行中禁用以避免中断。",
      },
      {
        label: "有新版本提示",
        action: "点击更新提示",
        result: "打开版本对比和安装弹窗。",
      },
      {
        label: "立即更新",
        action: "点击更新弹窗主按钮",
        result: "执行安装流程，展示进度，完成后倒计时重启。",
      },
      { label: "语言", action: "点击语言切换器", result: "切换界面语言。" },
    ],
  },
  {
    id: "agent-projects",
    module: "Agent",
    title: "Ai-agent 项目与会话",
    desc: "把本地文件夹注册为项目，在项目下管理主会话、归档会话和项目级配置。",
    capabilities: [
      "添加项目",
      "项目描述",
      "项目 Skill",
      "新建对话",
      "会话移动",
      "会话归档",
      "工作树项目",
      "预置任务",
    ],
    clickFlows: [
      {
        label: "添加项目",
        action: "点击项目栏 +，填写名称和路径或选择文件夹，再确认",
        result: "创建一个本地项目上下文。",
      },
      {
        label: "项目行",
        action: "点击项目名称",
        result: "激活项目并展开该项目会话。",
      },
      {
        label: "折叠/展开项目",
        action: "点击项目折叠按钮",
        result: "隐藏或显示项目下的会话列表。",
      },
      {
        label: "项目设置",
        action: "点击项目设置图标",
        result: "配置项目名称、路径、详细描述和项目 Skill。",
      },
      {
        label: "创建永久工作树",
        action: "点击工作树按钮，输入新项目名称并创建",
        result: "从当前 Git HEAD 创建 worktree 并保存为新项目。",
      },
      {
        label: "项目预置任务",
        action: "点击预置任务入口",
        result: "打开任务管理弹窗，可新增、编辑、执行项目常用动作。",
      },
      {
        label: "打开归档会话",
        action: "点击归档入口",
        result: "查看、预览、恢复或删除当前项目归档会话。",
      },
      {
        label: "新建对话",
        action: "点击项目旁 +",
        result: "在当前项目下创建主会话。",
      },
      {
        label: "会话卡片",
        action: "点击会话",
        result: "加载该会话消息和上下文。",
      },
      {
        label: "会话名称",
        action: "双击或点击编辑入口",
        result: "进入重命名，Enter 保存，Esc 取消。",
      },
      {
        label: "会话菜单",
        action: "点击归档、移动、删除等按钮",
        result: "执行对应操作；删除进入确认。",
      },
    ],
  },
  {
    id: "agent-chat",
    module: "Agent",
    title: "Ai-agent 对话执行",
    desc: "在当前项目上下文内与模型协作，支持附件、工具、审批、文件变更和结果复盘。",
    capabilities: [
      "文本输入",
      "附件/截图",
      "模型切换",
      "思考深度",
      "执行权限",
      "停止生成",
      "Git Commit",
      "消息工具",
      "文本选择工具",
    ],
    clickFlows: [
      {
        label: "输入框",
        action: "点击输入区或按快捷键聚焦",
        result: "开始输入需求；Enter 发送，Shift+Enter 换行。",
      },
      {
        label: "附件按钮",
        action: "点击回形针并选择文件",
        result: "添加图片或文本类附件，最多 5 个。",
      },
      {
        label: "粘贴截图",
        action: "在输入框粘贴图片",
        result: "自动加入附件预览。",
      },
      {
        label: "附件预览",
        action: "点击图片附件",
        result: "打开图片预览弹窗，可缩放、旋转、重置、下载或关闭。",
      },
      { label: "移除附件", action: "点击附件 ×", result: "从待发送列表移除。" },
      {
        label: "执行权限",
        action: "点击信任模式菜单",
        result: "在请求批准和完全访问之间切换。",
      },
      {
        label: "思考深度",
        action: "点击推理强度菜单",
        result: "选择关闭、轻量、中等、高、最大或自定义等强度。",
      },
      { label: "模型", action: "点击模型选择器", result: "切换当前会话模型。" },
      {
        label: "发送",
        action: "点击发送按钮",
        result: "发送消息并开始 Agent 执行。",
      },
      {
        label: "停止",
        action: "执行中点击停止",
        result: "中断当前生成和工具执行。",
      },
      {
        label: "审批弹窗",
        action: "点击允许执行或拒绝",
        result: "决定 Agent 是否继续执行该工具。",
      },
      {
        label: "工作过程",
        action: "点击展开/收起工作过程",
        result: "查看模型轮次、工具调用、状态和输出。",
      },
      {
        label: "文件变更面板",
        action: "点击变更条、文件、打开菜单或最大化",
        result: "查看 diff、搜索代码、复制 patch、用外部应用打开文件。",
      },
      {
        label: "消息锚点",
        action: "点击问题导航项",
        result: "跳转到对应用户问题。",
      },
      {
        label: "小工具",
        action: "点击消息区工具按钮",
        result: "可分享当前会话、AI 翻译、复制当前会话、生成会话海报。",
      },
      {
        label: "编辑提问",
        action: "悬停最近一条提问，点击编辑",
        result:
          "把原提问回填输入框，发送即覆盖重发；清空输入框并让输入框失焦后退出编辑态，之后输入的内容按新问题发送。",
      },
      {
        label: "选中文本浮层",
        action: "选中消息文本后点击翻译/加入会话/加入子会话/复制",
        result: "把片段转为翻译结果或追加到主/子会话输入。",
      },
      {
        label: "斜杠菜单",
        action: "输入 / 并点击提交 Git",
        result: "打开 Git Commit 面板。",
      },
      {
        label: "Git Commit 面板",
        action: "选择提交模式、前缀、语言、推送方式、分支并确认",
        result: "生成或执行 commit，可选择直接推送。",
      },
      {
        label: "分支菜单",
        action: "点击分支操作入口",
        result: "刷新分支、切换本地分支或新建分支。",
      },
      {
        label: "上下文限制提示",
        action: "点击新会话或继续当前动作",
        result: "在上下文接近限制时选择继续方式。",
      },
    ],
  },
  {
    id: "agent-side",
    module: "Agent",
    title: "项目侧栏与多需求隔离",
    desc: "在主对话旁打开终端、浏览器和子会话，并对多个需求进行分支隔离的串行处理。",
    capabilities: [
      "侧栏开关",
      "终端",
      "浏览器",
      "子会话",
      "多需求分组",
      "需求附件",
      "隔离子会话",
      "串行执行",
    ],
    clickFlows: [
      {
        label: "项目侧栏",
        action: "点击展开/收起侧栏",
        result: "打开或关闭右侧项目面板。",
      },
      {
        label: "新增标签页",
        action: "点击 + 并选择终端/子会话/浏览器",
        result: "创建对应项目侧栏标签页。",
      },
      {
        label: "标签页",
        action: "点击标签切换，双击子会话标签改名",
        result: "切换工具面板或编辑子会话名称。",
      },
      {
        label: "关闭标签",
        action: "点击标签 ×",
        result: "关闭终端/浏览器，子会话进入删除确认。",
      },
      {
        label: "终端",
        action: "打开终端标签后输入命令",
        result: "在项目目录中运行本机 shell。",
      },
      {
        label: "浏览器导航",
        action: "点击后退、前进、刷新、比例菜单或提交地址栏",
        result: "控制内嵌网页加载和显示比例。",
      },
      {
        label: "浏览器右键菜单",
        action: "在网页图片/页面上右键并选择菜单项",
        result: "复制图片或执行可用浏览器上下文动作。",
      },
      {
        label: "子会话",
        action: "在子会话输入内容并发送",
        result: "启动独立于主线的侧边会话。",
      },
      {
        label: "刷新/归档子会话",
        action: "点击子会话头部按钮",
        result: "重新加载或归档该子会话。",
      },
      {
        label: "多需求面板",
        action: "点击多需求分支隔离入口",
        result: "打开需求分组和详情面板。",
      },
      {
        label: "新增分组",
        action: "点击 + 分组并填写基线分支",
        result: "创建一组可串行执行的需求。",
      },
      {
        label: "新增需求",
        action: "点击 + 需求，填写标题、目标分支、内容和附件",
        result: "创建单条隔离需求。",
      },
      {
        label: "需求列表",
        action: "点击需求、编辑、完成或删除",
        result: "查看详情、改名、进入完成确认或删除确认。",
      },
      {
        label: "需求内容",
        action: "粘贴截图、添加附件、保存",
        result: "更新该需求的输入材料。",
      },
      {
        label: "隔离子会话",
        action: "点击隔离子会话标签并发送消息",
        result: "围绕该需求独立探索。",
      },
      {
        label: "开始执行",
        action: "点击分组开始执行",
        result: "按需求队列串行处理，运行期间锁定编辑。",
      },
    ],
  },
  {
    id: "preset-tasks",
    module: "Agent",
    title: "项目预置任务",
    desc: "把项目中高频动作保存为卡片，一键运行或作为项目文档管理。",
    capabilities: [
      "静默 Shell",
      "终端命令",
      "多终端",
      "AI 任务",
      "工作流",
      "Markdown 文档",
    ],
    clickFlows: [
      { label: "新增", action: "点击新增", result: "进入任务表单。" },
      {
        label: "任务卡片",
        action: "点击任务",
        result: "查看详情、脚本、文档或运行入口。",
      },
      {
        label: "执行",
        action: "点击任务执行按钮",
        result: "按任务类型运行 Shell、终端、AI 任务或工作流。",
      },
      {
        label: "类型选择",
        action: "点击静默命令/终端命令/多终端/AI 任务/工作流/文档",
        result: "切换对应配置表单。",
      },
      {
        label: "选择工作流",
        action: "打开工作流选择器并点击工作流",
        result: "绑定项目任务到某个工作流。",
      },
      {
        label: "多终端新增/删除",
        action: "点击新增终端或删除按钮",
        result: "维护一组并行打开的终端脚本。",
      },
      {
        label: "Markdown 模式",
        action: "点击源码/分栏/预览",
        result: "切换文档编辑和预览方式。",
      },
      { label: "保存", action: "点击保存", result: "持久化任务配置。" },
      { label: "删除", action: "点击删除", result: "删除当前预置任务。" },
    ],
  },
  {
    id: "settings",
    module: "设置",
    title: "设置中心",
    desc: "管理模型、全局提示词、更新、搜索 Cookie、统计日志、会话日志、定时任务、Skill、MCP 和重要数据。",
    capabilities: [
      "基本设置",
      "模型",
      "全局提示词",
      "Token 用量",
      "模型日志",
      "会话日志",
      "定时任务",
      "全局 Skill",
      "MCP 服务",
      "重要数据",
    ],
    clickFlows: [
      {
        label: "设置入口",
        action: "点击左侧底部设置",
        result: "打开设置弹窗。",
      },
      {
        label: "设置导航",
        action: "点击基本设置/模型配置/日志/定时任务/Skill/MCP 等",
        result: "切换到对应配置面板，模型运行中部分页面会禁用。",
      },
      {
        label: "软件升级",
        action: "点击检查更新/软件升级",
        result: "读取最新版本并在有更新时安装。",
      },
      {
        label: "全局提示词",
        action: "编辑文本并点击保存",
        result: "保存注入所有会话的全局规则。",
      },
      {
        label: "添加模型",
        action: "点击添加模型",
        result: "创建模型配置草稿。",
      },
      {
        label: "模型列表",
        action: "点击模型卡片",
        result: "切换正在编辑的模型。",
      },
      {
        label: "协议类型",
        action: "点击 OpenAI 兼容或 Anthropic",
        result: "切换请求协议。",
      },
      {
        label: "思考深度",
        action: "点击模型默认推理强度",
        result: "设置该模型默认 reasoning 参数。",
      },
      {
        label: "设为默认",
        action: "点击默认模型单选",
        result: "设置全局默认模型。",
      },
      {
        label: "删除模型",
        action: "点击删除模型",
        result: "移除该模型，至少保留一个模型。",
      },
      {
        label: "百度 Cookie 图示",
        action: "悬停或聚焦查看图示",
        result: "查看从浏览器 Network 复制 Cookie 的提示。",
      },
      {
        label: "保存",
        action: "点击保存",
        result: "将模型和全局提示词写入本地配置。",
      },
    ],
  },
  {
    id: "settings-records",
    module: "设置",
    title: "统计、日志与定时任务",
    desc: "用于复盘模型消耗、审计模型调用、回看历史会话，并按时间自动执行任务。",
    capabilities: [
      "Token 统计",
      "模型调用日志",
      "会话日志",
      "Cron 任务",
      "Shell/URL/推送/工作流/Agent Prompt",
    ],
    clickFlows: [
      {
        label: "Token 用量刷新",
        action: "点击刷新",
        result: "重新读取本地 SQLite 用量统计。",
      },
      {
        label: "模型日志日期",
        action: "点击日期",
        result: "筛选该日模型调用记录。",
      },
      {
        label: "模型日志轮次",
        action: "点击调用轮次",
        result: "展开或折叠请求、响应和 token 详情。",
      },
      {
        label: "模型日志复制",
        action: "点击复制",
        result: "复制请求或响应内容。",
      },
      {
        label: "模型日志翻页",
        action: "点击上一页/下一页",
        result: "浏览更多调用记录。",
      },
      {
        label: "会话日志刷新",
        action: "点击刷新",
        result: "重新加载会话列表。",
      },
      { label: "会话卡片", action: "点击会话", result: "查看消息详情。" },
      {
        label: "查看对话",
        action: "点击查看对话",
        result: "跳转到主界面继续该会话。",
      },
      {
        label: "消息折叠",
        action: "点击消息头或按 Enter/Space",
        result: "展开/收起历史消息。",
      },
      {
        label: "消息复制",
        action: "点击复制",
        result: "复制该条历史消息文本。",
      },
      {
        label: "创建定时任务",
        action: "点击创建定时任务",
        result: "打开定时任务表单。",
      },
      {
        label: "快捷时间",
        action: "展开快捷时间并点击预设",
        result: "自动填入 Cron 表达式。",
      },
      {
        label: "动作类型",
        action: "点击 Shell/打开 URL/消息推送/工作流/Agent Prompt",
        result: "切换执行动作配置。",
      },
      {
        label: "Shell 模式",
        action: "点击手写 Shell 或选择脚本",
        result: "切换执行内容来源。",
      },
      {
        label: "选择工作流/项目",
        action: "打开下拉、搜索并点击选项",
        result: "绑定定时触发的工作流或目标项目。",
      },
      {
        label: "启用/通知",
        action: "勾选立即启用或执行时推送",
        result: "控制任务是否生效以及是否发系统通知。",
      },
      {
        label: "任务列表启停",
        action: "点击启用/禁用",
        result: "立即切换任务状态。",
      },
      {
        label: "更多操作",
        action: "点击三点菜单，选择试运行/编辑/删除",
        result: "立即执行、打开编辑表单或进入删除确认。",
      },
    ],
  },
  {
    id: "skills-mcp",
    module: "扩展",
    title: "Skill 与 MCP 扩展",
    desc: "Skill 用文档化规则扩展 Agent 行为，MCP 用标准服务扩展可调用工具。",
    capabilities: [
      "全局 Skill",
      "项目 Skill",
      "SKILL.md",
      "MCP JSON",
      "stdio/HTTP/SSE",
      "服务启停",
      "工具发现",
    ],
    clickFlows: [
      {
        label: "Skill 搜索",
        action: "在搜索框输入关键词",
        result: "过滤可用 Skill。",
      },
      {
        label: "Skill 勾选",
        action: "点击复选框",
        result: "选择要启用的全局 Skill。",
      },
      {
        label: "Skill 详情",
        action: "点击查看图标",
        result: "打开 Skill 内容，支持编辑或删除。",
      },
      {
        label: "Skill 主入口路径",
        action: "在条目标题右侧的「主入口」输入框里填写相对 Skill 目录的路径（如 project/deck/SKILL.md），回车或失焦保存",
        result: "该 Skill 改用新的主入口文件；默认值为 SKILL.md，清空后恢复默认，填写的文件不存在时会提示并回退。",
      },
      {
        label: "导入 Skill 压缩包",
        action: "点击「导入 Skill 压缩包」→ 在弹窗中选择 skill 的 zip 包 → 核对基本信息后点「确认导入」",
        result: "确认后 zip 包被解到本地 skills 目录并自动启用。",
      },
      {
        label: "删除 Skill",
        action: "点击条目右侧的删除图标 → 二次确认",
        result: "直接从本地 skills 目录删除该 Skill 目录，并从启用列表移除。",
      },
      {
        label: "插件市场卸载 Skill",
        action: "打开「插件市场 · 技能」，在已安装条目上点击「卸载」→ 二次确认",
        result: "删除本地 skills 目录中的该技能目录，并从启用列表移除；需要时可重新安装。",
      },
      {
        label: "保存 Skill",
        action: "点击保存",
        result: "保存启用状态或详情修改。",
      },
      {
        label: "项目 Skill",
        action: "在项目设置中打开「Skill 配置」，切换 Skill/提示词标签",
        result: "配置仅当前项目生效的 Skill 和项目提示词。",
      },
      {
        label: "项目 Skill 目录",
        action: "点击「项目 Skill 目录」标签",
        result: "在 Finder 中打开该项目的 .agents/skills 目录（不存在时先创建）。",
      },
      {
        label: "项目新增 / 删除 Skill",
        action: "在「Skill 配置」点击「导入 Skill 压缩包」，或点击条目右侧删除图标并确认",
        result: "压缩包解到项目 .agents/skills 并立即在本项目启用；删除只影响该项目目录。",
      },
      {
        label: "MCP 市场链接",
        action: "点击 mcp.so 或 GitHub 汇总",
        result: "打开外部 MCP 资源。",
      },
      {
        label: "重新连接",
        action: "点击重新连接",
        result: "刷新 MCP 服务连接和工具列表。",
      },
      {
        label: "添加 MCP",
        action: "点击添加 MCP",
        result: "打开 MCP 编辑器。",
      },
      {
        label: "导入 MCP JSON",
        action: "粘贴 mcpServers JSON 或点击使用示例，再导入/更新",
        result: "合并或保存 MCP 服务配置。",
      },
      {
        label: "手动添加 MCP",
        action: "选择 stdio/HTTP/SSE 并填写 command、args、env、URL 或 headers",
        result: "保存为一个 MCP 服务。",
      },
      {
        label: "启停服务",
        action: "点击服务开关",
        result: "启用或停用该 MCP 服务。",
      },
      {
        label: "编辑/删除服务",
        action: "点击编辑或删除",
        result: "修改配置或移除服务。",
      },
    ],
  },
  {
    id: "workflow",
    module: "Workflow",
    title: "工作流设计器",
    desc: "用节点和连线把工具、模型、条件、循环和并行任务组织成可复用流程。",
    capabilities: [
      "工作流列表",
      "示例导入",
      "节点面板",
      "画布",
      "属性面板",
      "版本",
      "运行",
    ],
    clickFlows: [
      {
        label: "新建工作流",
        action: "点击 + 并输入名称",
        result: "创建包含开始和结束节点的新工作流。",
      },
      { label: "工作流项", action: "点击列表项", result: "打开该工作流画布。" },
      {
        label: "复制/删除",
        action: "点击工作流项上的复制或删除",
        result: "创建副本或进入删除确认。",
      },
      {
        label: "示例工作流",
        action: "展开示例区并点击使用",
        result: "导入示例流程到工作流列表。",
      },
      {
        label: "节点面板",
        action: "点击收起/展开或点击节点类型",
        result: "折叠面板或向画布添加节点。",
      },
      {
        label: "端口连线",
        action: "点击/拖拽输出端口到输入端口或空白处",
        result: "创建连线，或在落点选择新节点类型。",
      },
      {
        label: "画布工具",
        action: "点击排版、回退、前进、缩放按钮或拖动缩放条",
        result: "调整节点布局和画布缩放。",
      },
      {
        label: "节点/连线",
        action: "点击节点或连线",
        result: "右侧属性面板显示对应配置。",
      },
      {
        label: "属性面板",
        action: "编辑节点名称、提示词、表达式、工具参数、变量、输出参数",
        result: "更新节点数据。",
      },
      {
        label: "并行分支 +/−",
        action: "点击分支数量按钮",
        result: "增加或减少 branch-N 输出端口。",
      },
      {
        label: "工具选择",
        action: "打开工具下拉并点击工具",
        result: "切换 Tool 节点调用的工具。",
      },
      {
        label: "用法示例",
        action: "点击填入示例",
        result: "快速写入输入参数、提示词、表达式、工具参数或推送内容。",
      },
      {
        label: "保存为模板",
        action: "点击保存为可复用模板",
        result: "将节点配置沉淀为模板。",
      },
      {
        label: "删除节点/连线",
        action: "点击删除",
        result: "从画布移除节点或连线。",
      },
      {
        label: "版本选择",
        action: "点击版本下拉",
        result: "查看历史版本；历史版本可返回最新。",
      },
      {
        label: "保存/保存新版本",
        action: "点击保存按钮",
        result: "覆盖当前版本或创建新版本。",
      },
      {
        label: "运行",
        action: "点击运行",
        result: "执行工作流并显示进度、节点状态和输出。",
      },
      { label: "中断运行", action: "运行中点击中断", result: "取消本次执行。" },
      {
        label: "运行详情",
        action: "点击运行面板展开/收起",
        result: "查看输入、原始输出和最终结果。",
      },
    ],
  },
  {
    id: "git-tree",
    module: "Git-tree",
    title: "Git-tree 版本视图",
    desc: "以图形化方式查看仓库、提交、分支、工作区变更，并执行常见 Git 操作。",
    capabilities: [
      "仓库选择",
      "工作区文件",
      "提交历史",
      "分支管理",
      "远端同步",
      "合并",
      "贮藏",
      "AI Commit",
    ],
    clickFlows: [
      {
        label: "仓库项目",
        action: "点击左侧项目或首页进入",
        result: "切换到对应 Git 仓库。",
      },
      {
        label: "文件状态/历史/搜索",
        action: "点击左侧导航",
        result: "切换工作区、提交历史或搜索视图。",
      },
      {
        label: "Pull/Push/Fetch",
        action: "点击顶部动作按钮",
        result: "打开拉取/推送弹窗或直接抓取远端数据。",
      },
      {
        label: "分支",
        action: "点击分支按钮",
        result: "打开创建/删除分支管理弹窗，删除页可勾选多个分支一次删除。",
      },
      { label: "合并", action: "点击合并", result: "选择按分支或版本合并。" },
      { label: "贮藏", action: "点击贮藏", result: "把选中文件保存为 stash。" },
      {
        label: "Finder/终端",
        action: "点击在 Finder 中显示或终端",
        result: "用系统工具打开项目目录。",
      },
      {
        label: "刷新",
        action: "点击刷新",
        result: "重新加载仓库状态、分支和历史。",
      },
      {
        label: "本地/远端分支区",
        action: "点击区块头或分支项，双击分支",
        result: "展开/收起分支树、选择分支或切换当前分支。",
      },
      {
        label: "分支右键菜单",
        action: "在分支上打开菜单并点击操作",
        result: "创建、删除、重命名、跟踪远端或复制分支名。",
      },
      {
        label: "Stash 列表",
        action: "点击 stash 或右键菜单",
        result: "查看 stash diff、应用或删除 stash。",
      },
      {
        label: "提交筛选",
        action: "点击分支范围、日期选择、今天、清除或输入筛选项",
        result: "过滤历史提交。",
      },
      {
        label: "日期选择器",
        action: "点击上/下月和日期",
        result: "按日期过滤提交。",
      },
      {
        label: "工作区暂存视图",
        action: "点击暂存视图菜单",
        result: "在无暂存视图和分体暂存视图间切换。",
      },
      {
        label: "文件复选框",
        action: "点击文件 checkbox",
        result: "选择要批量处理、贮藏或提交的文件。",
      },
      {
        label: "文件行",
        action: "点击文件",
        result: "加载并显示该文件 diff。",
      },
      {
        label: "文件打开菜单",
        action: "点击打开按钮并选择应用",
        result: "用外部应用打开该文件。",
      },
      {
        label: "文件更多操作",
        action: "点击更多或右键",
        result: "丢弃、移除或在 Finder 中显示文件。",
      },
      {
        label: "批量操作",
        action: "点击批量丢弃或批量移除",
        result: "进入确认弹窗后执行批处理。",
      },
      {
        label: "丢弃 hunk",
        action: "在 diff 区点击放弃区块",
        result: "确认后丢弃该代码块改动。",
      },
      {
        label: "AI 生成 Commit",
        action: "点击 AI 生成 Commit 并选择设置",
        result: "根据选中文件生成提交信息。",
      },
      {
        label: "提交设置",
        action: "点击前缀、语言、立即推送、更正、绕过钩子",
        result: "配置提交行为。",
      },
      {
        label: "确认提交",
        action: "点击提交",
        result: "提交选中文件，可按设置推送远端。",
      },
      {
        label: "历史提交",
        action: "点击提交行或加载更多",
        result: "查看提交详情或追加历史记录。",
      },
      {
        label: "提交文件",
        action: "点击提交详情里的文件",
        result: "显示该版本文件 diff。",
      },
      {
        label: "跳转选中版本",
        action: "点击跳转到选中的版本",
        result: "定位到当前选中提交。",
      },
    ],
  },
];

const usageGuides: UsageGuide[] = [
  {
    title: "从零开始使用 Agent",
    steps: [
      "进入 Ai-agent，若尚未配置模型，先导入本机已有模型配置或在设置中手动添加模型。",
      "点击添加项目，选择一个本地项目文件夹，填写项目名称和描述。",
      "在项目下新建对话，输入目标、粘贴截图或添加相关文件。",
      "根据任务风险选择请求批准或完全访问，再选择合适模型和思考深度。",
      "发送后观察工作过程、审批弹窗和文件变更；需要中断时点击停止。",
      "完成后检查 diff、复制结果、生成会话海报或归档会话。",
    ],
  },
  {
    title: "把高频任务沉淀为 Workflow",
    steps: [
      "进入工作流，点击新建，命名流程并写入描述。",
      "从节点面板添加 Tool、Agent、条件、循环、并行、设置变量或推送节点。",
      "用端口连线组织执行顺序，在属性面板配置参数并使用 {{input.xxx}}、{{last.result}}、{{variables.xxx}} 引用数据。",
      "点击运行，查看每个节点状态和输出；需要停止时点击中断运行。",
      "确认结果稳定后点击保存，重大改动保存为新版本。",
      "在定时任务或项目预置任务中复用该工作流。",
    ],
  },
  {
    title: "用 Git-tree 完成一次提交",
    steps: [
      "进入 Git-tree，选择一个可用 Git 仓库。",
      "在文件状态中查看已暂存和未暂存文件，点击文件检查 diff。",
      "选择要提交的文件，必要时丢弃无关文件或 hunk。",
      "点击 AI 生成 Commit，选择前缀和语言，检查生成内容。",
      "按需勾选立即推送、更正上一次提交或绕过钩子。",
      "点击提交，完成后可在历史中查看新提交。",
    ],
  },
  {
    title: "配置扩展能力",
    steps: [
      "在设置中配置默认模型、上下文长度、推理强度和请求参数。",
      "写入全局提示词，约束所有对话的默认行为。",
      "在全局 Skill 中创建或启用通用工作规范；在项目设置中启用项目专属 Skill。",
      "在 MCP 服务中导入 mcpServers JSON 或手动添加服务，确认服务已连接并暴露工具。",
      "在定时任务中配置 Cron，把 Shell、URL、推送、工作流或 Agent Prompt 设为自动执行。",
      "也可以直接在对话里说「创建一个定时任务，每天10:00提醒我喝水」，AI 会调用 create_scheduled_task 建好；之后说「改成每天9点」或「删掉它」即可修改、删除。",
    ],
  },
];

const toolDocs = [
  {
    name: "run_command",
    desc: "后台静默执行 shell 命令，适合 date、ls、git status、测试命令和打开应用。",
  },
  {
    name: "open_terminal",
    desc: "打开 macOS Terminal 并执行命令，适合需要用户看到输出的任务。",
  },
  {
    name: "web_search",
    desc: "通过百度联网搜索，适合官网、新闻、天气和实时信息。",
  },
  {
    name: "read_file",
    desc: "读取本地文本文件内容，适合让 Agent 获取项目上下文。",
  },
  {
    name: "search_replace",
    desc: "在文件中查找唯一文本并替换，适合小范围精确修改。",
  },
  {
    name: "write_file",
    desc: "创建或覆盖文件，适合生成完整文件、文档或配置。",
  },
  {
    name: "run_javascript",
    desc: "在沙箱中执行 JavaScript，可访问 input、last、item 和 variables。输出是对象或数组（以 { / [ 开头的合法 JSON）时，字段会打散进节点输出：下游直接用 {{last.a}}、{{last.items}}，不必再 JSON.parse。",
  },
  {
    name: "mcp_call_tool",
    desc: "调用已连接 MCP 服务工具，能力由 MCP 服务提供。",
  },
  {
    name: "run_workflow",
    desc: "按名字或 id 直接运行已保存的工作流，效果等同于用「工作流」标签引用后再执行；工作流的工具节点也可用它调用另一条工作流，并把子流程结束节点的 finalValue 交给下游。",
  },
  {
    name: "read_data_record",
    desc: "读取「重要数据」里保存的一条记录（服务器 IP、密码、配置、代码片段）。系统提示里只放名称 / 类型 / 说明的目录，模型按语义挑中后才会取正文；名称没对上时会返回候选清单。",
  },
  {
    name: "ask-me",
    desc: "模型需要用户拍板时停下来问一句：问题以卡片形式出现在会话里，带若干可点按钮（点下立即生效）与一行自由输入（输入后点确定才发送）。答案作为这次工具调用的结果回到同一轮，模型据此继续，不必结束回合等用户重新组织一句话。适合不可逆操作、方案二选一、需求含混这类必须由用户决定的场景。等待上限 10 分钟；真的超时会直接结束本回合而**不替用户选**，卡片留在会话里仍可点，点下去会作为一条新消息让模型接着做完。但如果用户没点卡片、自己又接着发了消息（卡片下面出现了新的对话），这张卡就转为只读、不再可点，继续需求直接在输入框里说。",
  },
  {
    name: "create_scheduled_task",
    desc: "把一句话直接落成一条定时任务：名称 + 执行时间（Cron 或「每天10:00」「每隔30分钟」这类自然语言）+ 动作（消息推送 / Shell / 打开 URL / 工作流 / Agent Prompt）。「创建一个定时任务，每天10:00提醒我喝水」即可完成，不必打开弹窗手填。",
  },
  {
    name: "update_scheduled_task",
    desc: "修改已保存的定时任务：时间、名称、启用状态、是否推送通知，以及动作内容。只传要改的字段，其余保持原样。",
  },
  {
    name: "read_scheduled_task",
    desc: "读取定时任务的完整配置与运行状态（下次触发时间、上次执行结果），不传名字则返回全部；可附带最近运行日志。",
  },
  {
    name: "delete_scheduled_task",
    desc: "删除一条已保存的定时任务，仅在用户明确要求删除时执行。",
  },
  {
    name: "create_document",
    desc: "在「文档-写作」里新建一篇文档：标题 + 完整 Markdown 正文，可选落到哪个办公空间（空间不存在会自动建）。「创建一篇文档，内容：如何做好一个IT程序员」即可完成；文档存在文档库、不在工作区，不能用 write_file 代替。",
  },
  {
    name: "update_document",
    desc: "按标题或 id 修改已有文档：改标题、整体替换正文，或在末尾追加（保留原正文）。改之前的正文可用 read_document 先读一遍。",
  },
  {
    name: "read_document",
    desc: "按标题或 id 读取一篇文档的 Markdown 正文，不传文档名则返回整个文档库的目录；标题片段命中多篇时返回候选。",
  },
  {
    name: "delete_document",
    desc: "按标题或 id 删除一篇文档（连同它的 AI 助手对话记录），仅在用户明确要求删除时执行。",
  },
];

const activeMode = ref<DocMode>("overview");
const selectedGuideId = ref(pageGuides[2]?.id ?? pageGuides[0].id);
const selectedModule = ref<string>("all");
const searchQuery = ref("");

const modeCards = computed(() => [
  {
    mode: "overview" as const,
    title: "系统总览",
    desc: `${capabilityLayers.length} 个能力层级`,
  },
  {
    mode: "pages" as const,
    title: "页面文档",
    desc: `${pageGuides.length} 个页面模块`,
  },
  {
    mode: "paths" as const,
    title: "使用路径",
    desc: `${usageGuides.length} 条实战流程`,
  },
  {
    mode: "tools" as const,
    title: "工具扩展",
    desc: `${toolDocs.length} 个工具入口`,
  },
]);

const filteredGuides = computed(() => {
  const keyword = searchQuery.value.trim().toLowerCase();
  if (!keyword) return pageGuides;
  return pageGuides.filter((guide) => {
    const target = [
      guide.module,
      guide.title,
      guide.desc,
      ...guide.capabilities,
      ...guide.clickFlows.flatMap((flow) => [
        flow.label,
        flow.action,
        flow.result,
      ]),
    ]
      .join(" ")
      .toLowerCase();
    return target.includes(keyword);
  });
});

const totalClickFlows = computed(() =>
  pageGuides.reduce((total, guide) => guide.clickFlows.length + total, 0),
);

const moduleGroups = computed(() => {
  const groups = new Map<string, number>();
  pageGuides.forEach((guide) => {
    groups.set(guide.module, (groups.get(guide.module) ?? 0) + 1);
  });
  return Array.from(groups, ([module, count]) => ({ module, count }));
});

const visiblePageGuides = computed(() => {
  if (selectedModule.value === "all") return filteredGuides.value;
  return filteredGuides.value.filter(
    (guide) => guide.module === selectedModule.value,
  );
});

const activeGuide = computed(() => {
  return (
    visiblePageGuides.value.find(
      (guide) => guide.id === selectedGuideId.value,
    ) ??
    visiblePageGuides.value[0] ??
    filteredGuides.value[0] ??
    pageGuides[0]
  );
});

function selectMode(mode: DocMode) {
  activeMode.value = mode;
  selectedGuideId.value = 'app-shell'
}

function selectModule(module: string) {
  selectedModule.value = module;
  activeMode.value = "pages";
  const nextGuide =
    filteredGuides.value.find(
      (guide) => module === "all" || guide.module === module,
    ) ??
    pageGuides.find((guide) => module === "all" || guide.module === module);
  if (nextGuide) selectedGuideId.value = nextGuide.id;
}

function selectGuide(id: string) {
  selectedGuideId.value = id;
  activeMode.value = "pages";
  const guide = pageGuides.find((item) => item.id === id);
  if (guide && selectedModule.value !== "all") {
    selectedModule.value = guide.module;
  }
}
</script>

<template>
  <section class="portal-doc-workspace" aria-label="8-forge-ai 功能文档">
    <div class="doc-hero">
      <div class="doc-hero-copy">
        <p class="doc-kicker">功能文档中心</p>
        <!-- <h1>按模块进入，按点击动作查阅</h1> -->
        <p>
          文档从系统层级、页面职责、细颗粒度点击事件、典型使用路径和工具扩展五个维度组织，适合产品介绍、上手培训和日常查阅。
        </p>
      </div>
      <div class="doc-hero-actions">
        <button
          type="button"
          class="doc-secondary-action"
          @click="emit('goHome')"
        >
          返回首页
        </button>
        <button
          type="button"
          class="doc-primary-action"
          @click="emit('openDownload')"
        >
          下载应用
        </button>
      </div>
    </div>

    <div class="doc-stats" aria-label="文档覆盖范围">
      <div>
        <strong>{{ capabilityLayers.length }}</strong>
        <span>能力层级</span>
      </div>
      <div>
        <strong>{{ pageGuides.length }}</strong>
        <span>页面模块</span>
      </div>
      <div>
        <strong>{{ usageGuides.length }}</strong>
        <span>使用路径</span>
      </div>
      <div>
        <strong>{{ toolDocs.length }}</strong>
        <span>工具扩展</span>
      </div>
    </div>

    <div class="doc-shell">
      <aside class="doc-sidebar" aria-label="文档导航">
        <nav class="doc-section-switcher" aria-label="文档分区">
          <button
            v-for="(card, index) in modeCards"
            :key="card.mode"
            type="button"
            :class="{ active: activeMode === card.mode }"
            @click="selectMode(card.mode)"
          >
            <i aria-hidden="true">{{ String(index + 1).padStart(2, "0") }}</i>
            <span>
              <strong>{{ card.title }}</strong>
              <small>{{ card.desc }}</small>
            </span>
          </button>
        </nav>
      </aside>

      <div class="doc-content">
        <div class="doc-content-control" aria-label="文档定位与筛选">
          <!-- <div class="doc-sidebar-card doc-search-card">
            <div class="doc-sidebar-title">
              <span>快速定位</span>
              <strong>{{ filteredGuides.length }}</strong>
            </div>
            <label class="doc-search-box">
              <span>搜索页面、按钮或能力</span>
              <input v-model="searchQuery" type="search" placeholder="例如：Git Commit、MCP、停止" />
            </label>
          </div>

          <div class="doc-sidebar-card doc-module-card">
            <div class="doc-sidebar-title">
              <span>模块筛选</span>
              <strong>{{ selectedModule === "all" ? "全部" : selectedModule }}</strong>
            </div>
            <div class="doc-module-grid" role="listbox" aria-label="选择页面模块">
              <button
                type="button"
                :class="{ active: selectedModule === 'all' }"
                @click="selectModule('all')"
              >
                <span>全部</span>
                <strong>{{ pageGuides.length }}</strong>
              </button>
              <button
                v-for="group in moduleGroups"
                :key="group.module"
                type="button"
                :class="{ active: selectedModule === group.module }"
                @click="selectModule(group.module)"
              >
                <span>{{ group.module }}</span>
                <strong>{{ group.count }}</strong>
              </button>
            </div>
          </div> -->

          <Transition name="doc-panel" mode="out-in">
            <div
              v-if="activeMode === 'pages'"
              class="doc-sidebar-card doc-page-picker"
            >
              <div class="doc-sidebar-title">
                <span>页面卡片</span>
                <strong>{{ visiblePageGuides.length }}</strong>
              </div>
              <div class="doc-page-card-list">
                <button
                  v-for="guide in visiblePageGuides"
                  :key="guide.id"
                  type="button"
                  :class="{
                    active:
                      activeGuide.id === guide.id && activeMode === 'pages',
                  }"
                  @click="selectGuide(guide.id)"
                >
                  <span class="doc-page-module">{{ guide.module }}</span>
                  <strong>{{ guide.title }}</strong>
                  <small>{{ guide.clickFlows.length }} 个点击动作</small>
                </button>
                <p v-if="visiblePageGuides.length === 0" class="doc-empty">
                  没有匹配的文档项。
                </p>
              </div>
            </div>
          </Transition>
        </div>

        <Transition name="doc-panel" mode="out-in">
          <section
            v-if="activeMode === 'overview'"
            key="overview"
            class="doc-panel"
          >
            <div class="doc-panel-head">
              <p>系统能力分级</p>
              <h2>从入口层到扩展层的完整功能地图</h2>
            </div>

            <div class="doc-principles">
              <span v-for="principle in docPrinciples" :key="principle">{{
                principle
              }}</span>
            </div>

            <div class="doc-layer-grid">
              <article
                v-for="layer in capabilityLayers"
                :key="layer.level"
                class="doc-layer-item"
              >
                <div class="doc-layer-index">{{ layer.level }}</div>
                <h3>{{ layer.title }}</h3>
                <p>{{ layer.summary }}</p>
                <ul>
                  <li v-for="item in layer.items" :key="item">{{ item }}</li>
                </ul>
              </article>
            </div>
          </section>

          <section
            v-else-if="activeMode === 'pages'"
            :key="activeGuide.id"
            class="doc-panel doc-page-panel"
          >
            <div class="doc-page-header">
              <div>
                <span class="doc-module-pill">{{ activeGuide.module }}</span>
                <h2>{{ activeGuide.title }}</h2>
                <p>{{ activeGuide.desc }}</p>
              </div>
              <div class="doc-capabilities">
                <span v-for="cap in activeGuide.capabilities" :key="cap">{{
                  cap
                }}</span>
              </div>
            </div>

            <div class="doc-flow-table" role="table" aria-label="点击动作说明">
              <div class="doc-flow-row doc-flow-row-head" role="row">
                <span role="columnheader">点击项</span>
                <span role="columnheader">操作方式</span>
                <span role="columnheader">结果说明</span>
              </div>
              <div
                v-for="flow in activeGuide.clickFlows"
                :key="flow.label"
                class="doc-flow-row"
                role="row"
              >
                <strong role="cell">{{ flow.label }}</strong>
                <span role="cell">{{ flow.action }}</span>
                <span role="cell">{{ flow.result }}</span>
              </div>
            </div>
          </section>

          <section
            v-else-if="activeMode === 'paths'"
            key="paths"
            class="doc-panel"
          >
            <div class="doc-panel-head">
              <p>典型使用路径</p>
              <h2>把功能串成可执行流程</h2>
            </div>
            <div class="doc-usage-list">
              <article
                v-for="usage in usageGuides"
                :key="usage.title"
                class="doc-usage-item"
              >
                <h3>{{ usage.title }}</h3>
                <ol>
                  <li v-for="step in usage.steps" :key="step">{{ step }}</li>
                </ol>
              </article>
            </div>
          </section>

          <section v-else key="tools" class="doc-panel">
            <div class="doc-panel-head">
              <p>工具与扩展</p>
              <h2>Agent 可调用能力说明</h2>
            </div>
            <div class="doc-tool-grid">
              <article
                v-for="tool in toolDocs"
                :key="tool.name"
                class="doc-tool-item"
              >
                <strong>{{ tool.name }}</strong>
                <p>{{ tool.desc }}</p>
              </article>
            </div>
            <div class="doc-tool-note">
              <span>覆盖范围</span>
              <strong>系统级功能 + 页面级操作 + 点击级动作</strong>
              <p>
                这份文档按真实页面入口组织。需要查某个按钮时，先在左侧搜索按钮名、页面名或模块名，再进入对应页面文档查看操作和结果。
              </p>
            </div>
          </section>
        </Transition>
      </div>
    </div>
  </section>
</template>

<style scoped>
.portal-doc-workspace {
  width: min(1180px, calc(100% - 2rem));
  margin: 0 auto;
  padding: 7.25rem 0 3rem;
}

.doc-hero {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 1.5rem;
  align-items: end;
  padding: 1.45rem;
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 1.7rem;
  background:
    linear-gradient(
      145deg,
      rgba(255, 252, 247, 0.92),
      rgba(248, 241, 231, 0.74)
    ),
    var(--surface);
  box-shadow: var(--shadow-raised-sm);
  backdrop-filter: blur(18px);
}

.doc-kicker,
.doc-panel-head p {
  margin: 0 0 0.65rem;
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 900;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.doc-hero h1,
.doc-panel h2 {
  margin: 0;
  color: var(--text-heading);
  font-family: var(--font-display);
  font-weight: 740;
  line-height: 1.08;
}

.doc-hero h1 {
  max-width: 15ch;
  font-size: clamp(33.5px, 4vw, 60px);
}

.doc-hero p:not(.doc-kicker),
.doc-panel-head + p,
.doc-page-header p,
.doc-tool-note p {
  margin: 0.85rem 0 0;
  color: var(--text-secondary);
  line-height: 1.7;
}

.doc-hero-copy > p:not(.doc-kicker) {
  max-width: 45rem;
}

.doc-hero-actions {
  display: flex;
  gap: 0.7rem;
  align-items: center;
}

.doc-primary-action,
.doc-secondary-action {
  min-height: 2.6rem;
  padding: 0 1.05rem;
  border-radius: 999px;
  font-weight: 900;
  transition:
    transform var(--transition-fast),
    box-shadow var(--transition-fast),
    border-color var(--transition-fast),
    background var(--transition-fast);
}

.doc-primary-action {
  color: #fffaf2;
  border-color: rgba(154, 125, 88, 0.22);
  background: linear-gradient(135deg, var(--primary), #8f6746);
  box-shadow: 0 16px 34px rgba(143, 103, 70, 0.2);
}

.doc-secondary-action {
  color: var(--text-secondary);
  border: 1px solid rgba(184, 149, 106, 0.18);
  background: rgba(255, 255, 255, 0.64);
}

.doc-primary-action:hover,
.doc-secondary-action:hover,
.doc-section-switcher button:hover,
.doc-module-grid button:hover,
.doc-page-card-list button:hover,
.doc-layer-item:hover,
.doc-usage-item:hover,
.doc-tool-item:hover {
  transform: translateY(-2px);
}

.doc-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.85rem;
  margin: 1rem 0;
}

.doc-stats div,
.doc-panel,
.doc-layer-item,
.doc-usage-item,
.doc-tool-item,
.doc-tool-note {
  border: 1px solid rgba(184, 149, 106, 0.16);
  background: rgba(255, 252, 247, 0.74);
  box-shadow: var(--shadow-raised-sm);
  backdrop-filter: blur(16px);
}

.doc-stats div {
  display: grid;
  gap: 0.2rem;
  min-height: 5rem;
  padding: 0.9rem;
  border-radius: 1.1rem;
}

.doc-stats strong {
  color: var(--text-heading);
  font-family: var(--font-code);
  font-size: 24px;
  font-weight: 900;
}

.doc-stats span {
  color: var(--text-muted);
  font-size: var(--text-sm);
  font-weight: 800;
}

.doc-shell {
  display: grid;
  grid-template-columns: minmax(12.5rem, 0.18fr) minmax(0, 1fr);
  gap: 1rem;
  align-items: start;
}

.doc-sidebar {
  position: sticky;
  top: 6.5rem;
  display: grid;
  max-width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  backdrop-filter: none;
  overflow: visible;
}

.doc-sidebar > * {
  min-width: 0;
}

.doc-content-control {
  /* display: grid;
  grid-template-columns: minmax(15rem, 0.28fr) minmax(18rem, 0.32fr) minmax(0, 1fr);
  gap: 0.85rem;
  align-items: stretch; */
  margin-bottom: 0.95rem;
}

.doc-sidebar-card,
.doc-section-switcher {
  border: 1px solid rgba(184, 149, 106, 0.15);
  border-radius: 1.15rem;
  background:
    linear-gradient(
      145deg,
      rgba(255, 252, 247, 0.86),
      rgba(255, 255, 255, 0.56)
    ),
    rgba(255, 252, 247, 0.72);
  box-shadow: var(--shadow-raised-sm);
  backdrop-filter: blur(16px);
}

.doc-sidebar-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 0.72rem;
}

.doc-sidebar-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.62rem;
}

.doc-sidebar-title span {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 950;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.doc-sidebar-title strong {
  display: inline-grid;
  place-items: center;
  min-width: 1.75rem;
  height: 1.35rem;
  padding: 0 0.45rem;
  border-radius: 999px;
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.12);
  font-family: var(--font-code);
  font-size: var(--text-xs);
  font-weight: 950;
}

.doc-search-box {
  display: grid;
  gap: 0.45rem;
}

.doc-search-box span {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 850;
}

.doc-search-box input {
  width: 100%;
  min-height: 2.7rem;
  padding: 0 0.85rem;
  border: 1px solid rgba(184, 149, 106, 0.18);
  border-radius: 0.9rem;
  outline: none;
  color: var(--text-heading);
  background: rgba(255, 255, 255, 0.7);
  font-size: var(--text-sm);
  transition:
    border-color var(--transition-fast),
    box-shadow var(--transition-fast),
    background var(--transition-fast);
}

.doc-search-box input:focus {
  border-color: rgba(184, 149, 106, 0.42);
  background: rgba(255, 255, 255, 0.95);
  box-shadow: 0 0 0 3px rgba(184, 149, 106, 0.12);
}

.doc-section-switcher {
  display: grid;
  gap: 0.5rem;
  padding: 0.58rem;
}

.doc-content-control .doc-search-card,
.doc-content-control .doc-module-card,
.doc-content-control .doc-page-picker {
  min-height: 8.5rem;
}

.doc-content-control .doc-page-picker {
  /* max-height: 16.5rem; */
  width: 100%;
}

.doc-section-switcher button,
.doc-module-grid button,
.doc-page-card-list button {
  min-width: 0;
  border: 1px solid rgba(184, 149, 106, 0.13);
  background: rgba(255, 255, 255, 0.58);
  box-shadow: none;
  transition:
    transform var(--transition-fast),
    border-color var(--transition-fast),
    background var(--transition-fast),
    color var(--transition-fast),
    box-shadow var(--transition-fast);
}

.doc-section-switcher button {
  display: grid;
  grid-template-columns: 2.15rem minmax(0, 1fr);
  gap: 0.62rem;
  align-items: center;
  min-height: 3.65rem;
  padding: 0.62rem;
  border-radius: 0.96rem;
  text-align: left;
}

.doc-section-switcher i {
  display: inline-grid;
  place-items: center;
  width: 2.05rem;
  height: 2.05rem;
  border-radius: 0.72rem;
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.1);
  font-family: var(--font-code);
  font-size: var(--text-xs);
  font-style: normal;
  font-weight: 950;
}

.doc-section-switcher button > span {
  display: grid;
  gap: 0.18rem;
  min-width: 0;
}

.doc-section-switcher strong,
.doc-page-card-list strong {
  color: var(--text-heading);
  font-size: var(--text-sm);
  font-weight: 950;
  line-height: 1.25;
}

.doc-section-switcher small,
.doc-page-card-list small {
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 800;
  line-height: 1.3;
  overflow-wrap: anywhere;
}

.doc-section-switcher button.active,
.doc-module-grid button.active,
.doc-page-card-list button.active {
  color: #fffaf2;
  border-color: rgba(154, 125, 88, 0.2);
  background:
    radial-gradient(
      circle at 16% 8%,
      rgba(255, 255, 255, 0.22),
      transparent 2.6rem
    ),
    linear-gradient(135deg, var(--primary), #8f6746);
  box-shadow: 0 14px 30px rgba(143, 103, 70, 0.16);
}

.doc-section-switcher button.active i {
  color: #8f6746;
  background: rgba(255, 250, 242, 0.86);
}

.doc-section-switcher button.active strong,
.doc-section-switcher button.active small,
.doc-module-grid button.active span,
.doc-module-grid button.active strong,
.doc-page-card-list button.active span,
.doc-page-card-list button.active strong,
.doc-page-card-list button.active small {
  color: #fffaf2;
}

.doc-module-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.48rem;
  overflow: hidden;
}

.doc-module-grid button {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 0.4rem;
  align-items: center;
  min-height: 2.35rem;
  padding: 0 0.62rem;
  border-radius: 0.88rem;
}

.doc-module-grid span,
.doc-module-grid strong,
.doc-page-card-list span {
  min-width: 0;
  color: var(--text-muted);
  font-size: var(--text-xs);
  font-weight: 900;
}

.doc-module-grid span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-module-grid strong {
  color: var(--text-heading);
  font-family: var(--font-code);
}

.doc-page-card-list {
  display: flex;
  /* grid-template-columns: repeat(2, minmax(0, 1fr)); */
  gap: 0.5rem;
  flex-wrap: wrap;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding-right: 0.12rem;
  scrollbar-width: thin;
  scrollbar-color: rgba(184, 149, 106, 0.35) transparent;
}

.doc-page-card-list::-webkit-scrollbar {
  width: 0.38rem;
}

.doc-page-card-list::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.32);
}

.doc-page-card-list button {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 0.22rem 0.58rem;
  width: calc((100% - 2rem) / 5);
  min-height: 5.2rem;
  padding: 0.72rem 0.76rem 0.72rem 0.96rem;
  border-radius: 0.95rem;
  text-align: left;
  overflow: hidden;
}

.doc-page-card-list .doc-page-module {
  width: fit-content;
  max-width: 100%;
  padding: 0.15rem 0.42rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.09);
}

.doc-page-card-list strong,
.doc-page-card-list small {
  grid-column: 1 / -1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.doc-page-card-list button::before {
  content: "";
  position: absolute;
  top: 0.72rem;
  bottom: 0.72rem;
  left: 0.48rem;
  width: 0.18rem;
  border-radius: 999px;
  background: rgba(184, 149, 106, 0.22);
  transition:
    background var(--transition-fast),
    transform var(--transition-fast);
}

.doc-page-card-list button.active::before {
  background: rgba(255, 250, 242, 0.78);
  transform: scaleY(1.15);
}

.doc-empty {
  margin: 0;
  padding: 0.7rem;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.doc-content {
  display: grid;
  gap: 0;
  min-width: 0;
}

.doc-panel {
  min-height: 43rem;
  padding: 1.1rem;
  border-radius: 1.45rem;
  overflow: hidden;
}

.doc-panel h2 {
  font-size: clamp(25px, 2.7vw, 36px);
}

.doc-panel-head {
  max-width: 52rem;
}

.doc-principles,
.doc-capabilities {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.doc-principles {
  margin: 1rem 0;
}

.doc-principles span,
.doc-capabilities span,
.doc-module-pill {
  border: 1px solid rgba(184, 149, 106, 0.16);
  border-radius: 999px;
  color: var(--text-muted);
  background: rgba(255, 255, 255, 0.58);
  font-size: var(--text-xs);
  font-weight: 850;
}

.doc-principles span,
.doc-capabilities span {
  padding: 0.46rem 0.66rem;
}

.doc-layer-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.85rem;
}

.doc-layer-item,
.doc-usage-item,
.doc-tool-item,
.doc-tool-note {
  border-radius: 1rem;
  transition:
    transform var(--transition-fast),
    border-color var(--transition-fast),
    box-shadow var(--transition-fast),
    background var(--transition-fast);
}

.doc-layer-item {
  padding: 1rem;
}

.doc-layer-item:hover,
.doc-usage-item:hover,
.doc-tool-item:hover {
  border-color: rgba(184, 149, 106, 0.28);
  background: rgba(255, 255, 255, 0.7);
  box-shadow: var(--shadow-float);
}

.doc-layer-index {
  display: inline-grid;
  place-items: center;
  width: 2.5rem;
  height: 2.5rem;
  border-radius: 0.85rem;
  color: #fffaf2;
  background: linear-gradient(135deg, var(--primary), #8f6746);
  font-family: var(--font-code);
  font-size: var(--text-xs);
  font-weight: 900;
}

.doc-layer-item h3,
.doc-usage-item h3 {
  margin: 0.85rem 0 0.4rem;
  color: var(--text-heading);
  font-size: var(--text-lg);
}

.doc-layer-item p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.7;
}

.doc-layer-item ul,
.doc-usage-item ol {
  display: grid;
  gap: 0.45rem;
  margin: 0.8rem 0 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.65;
}

.doc-layer-item ul {
  padding: 0;
  list-style: none;
}

.doc-layer-item li {
  position: relative;
  padding-left: 1rem;
}

.doc-layer-item li::before {
  content: "";
  position: absolute;
  top: 0.58rem;
  left: 0;
  width: 0.34rem;
  height: 0.34rem;
  border-radius: 999px;
  background: var(--primary-hover);
  box-shadow: 0 0 0 4px rgba(184, 149, 106, 0.1);
}

.doc-page-header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(16rem, 0.34fr);
  gap: 1rem;
  align-items: start;
  padding-bottom: 1rem;
  border-bottom: 1px solid rgba(184, 149, 106, 0.12);
}

.doc-module-pill {
  display: inline-flex;
  width: fit-content;
  margin-bottom: 0.55rem;
  padding: 0.28rem 0.6rem;
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.08);
}

.doc-page-header h2 {
  margin: 0;
}

.doc-capabilities {
  justify-content: flex-end;
}

.doc-flow-table {
  display: grid;
  gap: 0.5rem;
  margin-top: 1rem;
}

.doc-flow-row {
  display: grid;
  grid-template-columns: minmax(8rem, 0.22fr) minmax(10rem, 0.38fr) minmax(
      0,
      0.4fr
    );
  gap: 0.75rem;
  align-items: start;
  padding: 0.72rem;
  border: 1px solid rgba(184, 149, 106, 0.12);
  border-radius: 0.85rem;
  background: rgba(255, 255, 255, 0.52);
  transition:
    transform var(--transition-fast),
    background var(--transition-fast),
    border-color var(--transition-fast);
}

.doc-flow-row:not(.doc-flow-row-head):hover {
  transform: translateY(-1px);
  border-color: rgba(184, 149, 106, 0.24);
  background: rgba(255, 255, 255, 0.78);
}

.doc-flow-row-head {
  color: var(--primary-hover);
  background: rgba(184, 149, 106, 0.1);
  font-size: var(--text-xs);
  font-weight: 900;
  letter-spacing: 0.06em;
}

.doc-flow-row strong,
.doc-flow-row span {
  min-width: 0;
  font-size: var(--text-sm);
  line-height: 1.6;
}

.doc-flow-row strong {
  color: var(--text-heading);
}

.doc-flow-row span {
  color: var(--text-secondary);
}

.doc-usage-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.85rem;
  margin-top: 1rem;
}

.doc-usage-item {
  padding: 1rem;
}

.doc-usage-item ol {
  padding-left: 1.2rem;
  font-weight: 650;
}

.doc-tool-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
  margin-top: 1rem;
}

.doc-tool-item {
  padding: 0.9rem;
}

.doc-tool-item strong {
  display: block;
  margin-bottom: 0.35rem;
  color: var(--code-text);
  font-family: var(--font-code);
  font-size: var(--text-sm);
}

.doc-tool-item p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.65;
}

.doc-tool-note {
  display: grid;
  gap: 0.3rem;
  margin-top: 0.85rem;
  padding: 1rem;
  background: rgba(184, 149, 106, 0.1);
}

.doc-tool-note span {
  color: var(--primary-hover);
  font-size: var(--text-xs);
  font-weight: 900;
  letter-spacing: 0.08em;
}

.doc-tool-note strong {
  color: var(--text-heading);
  font-size: var(--text-lg);
}

.doc-panel-enter-active,
.doc-panel-leave-active {
  transition:
    opacity 0.18s var(--ease-out),
    transform 0.18s var(--ease-out);
}

.doc-panel-enter-from,
.doc-panel-leave-to {
  opacity: 0;
  transform: translateY(0.45rem);
}

@media (max-width: 1180px) {
  .doc-content-control {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .doc-content-control .doc-page-picker {
    grid-column: 1 / -1;
  }

  .doc-page-card-list {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@media (max-width: 980px) {
  .doc-hero,
  .doc-shell,
  .doc-page-header,
  .doc-layer-grid,
  .doc-usage-list,
  .doc-tool-grid {
    grid-template-columns: 1fr;
  }

  .doc-sidebar {
    position: relative;
    top: auto;
    max-height: none;
    overflow: visible;
  }

  .doc-section-switcher {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .doc-content-control {
    grid-template-columns: 1fr;
  }

  .doc-page-card-list {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .doc-capabilities {
    justify-content: flex-start;
  }

  .doc-flow-row {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 620px) {
  .portal-doc-workspace {
    width: min(100% - 1rem, 1180px);
    padding-top: 9rem;
  }

  .doc-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .doc-hero-actions {
    flex-direction: column;
    align-items: stretch;
  }

  .doc-section-switcher,
  .doc-module-grid {
    grid-template-columns: 1fr;
  }
}
</style>
