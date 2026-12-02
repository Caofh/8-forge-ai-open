/** Agent 提示词示例（label 走 i18n，prompt 为可直接填入的值） */
export const AGENT_PROMPT_EXAMPLES = [
  {
    id: 'today',
    labelKey: 'workflow.usage.agent.examples.today.label',
    prompt: '今天几号？请直接回答日期。',
  },
  {
    id: 'summarize',
    labelKey: 'workflow.usage.agent.examples.summarize.label',
    prompt: '请用三句话总结以下内容：\n\n{{last.result}}',
  },
  {
    id: 'search',
    labelKey: 'workflow.usage.agent.examples.search.label',
    prompt: '帮我搜索武汉今天天气，并简要说明。',
  },
] as const

/** 条件分支表达式示例（label 走 i18n，expression 为可直接填入的值） */
export const CONDITION_EXPRESSION_EXAMPLES = [
  {
    id: 'inputBool',
    labelKey: 'workflow.usage.condition.examples.inputBool.label',
    expression: '{{input.value}} == true',
  },
  {
    id: 'inputString',
    labelKey: 'workflow.usage.condition.examples.inputString.label',
    expression: '{{input.command}} === "pwd"',
  },
  {
    id: 'lastOk',
    labelKey: 'workflow.usage.condition.examples.lastOk.label',
    expression: '{{last.ok}} === true',
  },
] as const

/** 循环节点示例 */
export const LOOP_ITEMS_EXPR_EXAMPLE = '{{input.items}}'

export const START_LOOP_ITEMS_INPUT_EXAMPLE = JSON.stringify({ items: [1, 2, 3, 4, 5] }, null, 2)

export const LOOP_BODY_TOOL_ARGUMENTS = JSON.stringify({
  command: 'node -e "console.log(Number({{item}})+1)"',
}, null, 2)

export const LOOP_BODY_AGENT_PROMPT = '当前元素是 {{item}}。请只回复该数字加 1 后的结果（仅数字，不要解释）。'

export const LOOP_END_OUTPUT_HINT = JSON.stringify({
  items: 'last.results',
}, null, 2)

/** 设置变量示例 */
export const SET_VARIABLE_EXAMPLES = [
  {
    id: 'saveLastResult',
    labelKey: 'workflow.usage.setVariable.examples.saveLastResult.label',
    vars: [{ key: 'toolOutput', valueExpr: '{{last.result}}' }],
  },
  {
    id: 'saveInputPath',
    labelKey: 'workflow.usage.setVariable.examples.saveInputPath.label',
    vars: [{ key: 'filePath', valueExpr: '{{input.path}}' }],
  },
  {
    id: 'saveMultiple',
    labelKey: 'workflow.usage.setVariable.examples.saveMultiple.label',
    vars: [
      { key: 'name', valueExpr: '{{input.name}}' },
      { key: 'hobby', valueExpr: '滑雪' },
    ],
  },
] as const

/** 推送节点示例 */
export const PUSH_CONTENT_EXAMPLES = [
  {
    id: 'workflowComplete',
    labelKey: 'workflow.usage.push.exampleLabel',
    content: '工作流执行完成！',
  },
] as const

export const SET_VARIABLE_REF_HINT = '{{variables.toolOutput}}'

/**
 * 开始节点「引用方传入参数」示例。
 *
 * 场景：这条工作流在本系统内被其它模块（项目预设任务、定时任务…）引用时，
 * 引用方可以在运行时传入任意 JSON 参数。写在这里的 {{last.xxx}} / {{input.xxx}}
 * 就是引用方那一刻传进来的值（两个名字等价）。
 */
export const START_INPUT_CALLER_PARAMS_EXAMPLE = JSON.stringify(
  {
    paraLast: '{{last.para}}',
  },
  null,
  2,
)

/** 并行分支 · 开始节点运行参数示例 */
export const PARALLEL_START_INPUT_EXAMPLE = JSON.stringify(
  { commandA: 'pwd', commandB: 'date +"%Y-%m-%d"' },
  null,
  2,
)

export const PARALLEL_BRANCH_0_TOOL_ARGS = JSON.stringify(
  { command: '{{input.commandA}}' },
  null,
  2,
)

export const PARALLEL_BRANCH_1_TOOL_ARGS = JSON.stringify(
  { command: '{{input.commandB}}' },
  null,
  2,
)

/** 文档与示例中使用的绝对路径目录（占位，需替换为真实路径） */
export const WORKFLOW_EXAMPLE_ABSOLUTE_DIR = '/Users/you/projects/my-app'

/** 打开 macOS 应用示例命令（路径含空格须加引号） */
export const OPEN_MAC_APP_COMMAND_EXAMPLE = 'open "/Applications/Another Redis Desktop Manager.app"'

export interface ToolArgumentExampleItem {
  id: string
  labelKey: string
  hintKey?: string
  arguments: Record<string, unknown>
}

/** 各工具用法示例（可多项） */
export const TOOL_ARGUMENT_EXAMPLE_ITEMS: Record<string, ToolArgumentExampleItem[]> = {
  run_command: [
    {
      id: 'date',
      labelKey: 'workflow.usage.tools.run_command.exampleLabel',
      arguments: { command: 'date +"%Y-%m-%d %H:%M"' },
    },
    {
      id: 'openApp',
      labelKey: 'workflow.usage.tools.run_command.examples.openApp.label',
      arguments: { command: OPEN_MAC_APP_COMMAND_EXAMPLE },
    },
    {
      id: 'nvmVersion',
      labelKey: 'workflow.usage.tools.run_command.examples.nvmVersion.label',
      hintKey: 'workflow.usage.tools.run_command.examples.nvmVersion.hint',
      arguments: { command: "bash -lc 'nvm -v'" },
    },
    {
      id: 'nodeLoop',
      labelKey: 'workflow.usage.tools.run_command.examples.nodeLoop.label',
      arguments: { command: 'node -e "console.log(Number({{item}})+1)"' },
    },
    {
      id: 'echoPass',
      labelKey: 'workflow.usage.tools.run_command.examples.echoPass.label',
      arguments: { command: 'echo pass' },
    },
  ],
  open_terminal: [
    {
      id: 'pwd',
      labelKey: 'workflow.usage.tools.open_terminal.exampleLabel',
      arguments: { command: 'pwd', title: '当前目录' },
    },
    {
      id: 'pwdAutoClose',
      labelKey: 'workflow.usage.tools.open_terminal.exampleLabel',
      arguments: { command: 'pwd', title: '当前目录', autoClose: true, waitForClose: true },
    },
    {
      id: 'openApp',
      labelKey: 'workflow.usage.tools.open_terminal.examples.openApp.label',
      arguments: { command: OPEN_MAC_APP_COMMAND_EXAMPLE, title: '打开应用' },
    },
  ],
  web_search: [
    {
      id: 'default',
      labelKey: 'workflow.usage.tools.web_search.exampleLabel',
      arguments: { query: 'Cursor IDE 官网', limit: 3 },
    },
  ],
  mcp_call_tool: [
    {
      id: 'minimal',
      labelKey: 'workflow.usage.tools.mcp_call_tool.examples.minimal.label',
      hintKey: 'workflow.usage.tools.mcp_call_tool.examples.minimal.hint',
      arguments: {},
    },
    {
      id: 'withArguments',
      labelKey: 'workflow.usage.tools.mcp_call_tool.examples.withArguments.label',
      hintKey: 'workflow.usage.tools.mcp_call_tool.examples.withArguments.hint',
      arguments: {
        query: '{{input.query}}',
        limit: 5,
      },
    },
    {
      id: 'upstreamResult',
      labelKey: 'workflow.usage.tools.mcp_call_tool.examples.upstreamResult.label',
      hintKey: 'workflow.usage.tools.mcp_call_tool.examples.upstreamResult.hint',
      arguments: {
        input: '{{last.result}}',
      },
    },
  ],
  read_file: [
    {
      id: 'default',
      labelKey: 'workflow.usage.tools.read_file.exampleLabel',
      arguments: { path: `${WORKFLOW_EXAMPLE_ABSOLUTE_DIR}/README.md` },
    },
  ],
  search_replace: [
    {
      id: 'default',
      labelKey: 'workflow.usage.tools.search_replace.exampleLabel',
      arguments: {
        path: `${WORKFLOW_EXAMPLE_ABSOLUTE_DIR}/README.md`,
        old_string: '# 8-forge-ai',
        new_string: '# 8-forge-ai\n\n> 由工作流自动更新',
      },
    },
  ],
  write_file: [
    {
      id: 'default',
      labelKey: 'workflow.usage.tools.write_file.exampleLabel',
      arguments: {
        path: `${WORKFLOW_EXAMPLE_ABSOLUTE_DIR}/tmp/workflow-output.txt`,
        content: 'Hello from workflow tool node',
      },
    },
  ],
  run_javascript: [
    {
      id: 'hello',
      labelKey: 'workflow.usage.tools.run_javascript.examples.hello.label',
      arguments: {
        code: 'console.log("Hello from JavaScript")',
      },
    },
    {
      id: 'transformData',
      labelKey: 'workflow.usage.tools.run_javascript.examples.transformData.label',
      arguments: {
        code: 'const data = last.result || []\nconst filtered = data.filter(x => x.age > 18)\nconsole.log(JSON.stringify(filtered, null, 2))',
      },
    },
    {
      id: 'loopItem',
      labelKey: 'workflow.usage.tools.run_javascript.examples.loopItem.label',
      arguments: {
        code: 'const result = Number(item) * 2 + 1\nconsole.log(result)',
      },
    },
    {
      id: 'spreadObject',
      labelKey: 'workflow.usage.tools.run_javascript.examples.spreadObject.label',
      hintKey: 'workflow.usage.tools.run_javascript.examples.spreadObject.hint',
      arguments: {
        code: 'console.log({ a: 1, b: 2 })',
      },
    },
  ],
  /**
   * 工具节点调用另一条工作流。
   *
   * `workflow` 填目标工作流的名字（可只写片段）或 id；`input` 会与该工作流开始节点的
   * 「运行参数」合并，同名键以这里传入的为准。下游用 `{{last.resultValue}}` 拿子工作流
   * 结束节点的 finalValue，用 `{{last.ok}}` 判成败。
   */
  run_workflow: [
    {
      id: 'byName',
      labelKey: 'workflow.usage.tools.run_workflow.examples.byName.label',
      hintKey: 'workflow.usage.tools.run_workflow.examples.byName.hint',
      arguments: {
        workflow: '子工作流名称（可直接改成已保存的工作流名或 id）',
        input: {},
      },
    },
    {
      id: 'withUpstreamInput',
      labelKey: 'workflow.usage.tools.run_workflow.examples.withUpstreamInput.label',
      hintKey: 'workflow.usage.tools.run_workflow.examples.withUpstreamInput.hint',
      arguments: {
        workflow: '子工作流名称（可直接改成已保存的工作流名或 id）',
        input: {
          query: '{{last.resultValue}}',
        },
      },
    },
  ],
  /**
   * 工具节点读取「重要数据」。
   *
   * `name` 填记录名称（忽略大小写、支持片段匹配），`id` 填记录 id（同时填写时以 id 为准）。
   */
  read_data_record: [
    {
      id: 'byName',
      labelKey: 'workflow.usage.tools.read_data_record.examples.byName.label',
      arguments: {
        name: '数据名称（可直接改成「重要数据」面板里的记录名或 id）',
      },
    },
  ],
  /**
   * 工作流库的增 / 删 / 改 / 读。
   *
   * 画布上的工具节点用它们就等于「让这一步去操作工作流库」，参数与 Ai-agent 的
   * 同名工具完全一致（同一份实现），因此这里只给最常用的一条示例。
   */
  create_workflow: [
    {
      id: 'minimal',
      labelKey: 'workflow.usage.tools.create_workflow.examples.minimal.label',
      arguments: {
        name: '新建的工作流名称',
        nodes: [
          { type: 'start', label: '开始' },
          {
            type: 'tool',
            label: '执行 pwd',
            toolName: 'run_command',
            arguments: { command: 'pwd' },
          },
          { type: 'end', label: '结束' },
        ],
      },
    },
  ],
  update_workflow: [
    {
      id: 'rename',
      labelKey: 'workflow.usage.tools.update_workflow.examples.rename.label',
      arguments: {
        workflow: '要修改的工作流名称或 id',
        newName: '新的工作流名称',
      },
    },
  ],
  read_workflow: [
    {
      id: 'byName',
      labelKey: 'workflow.usage.tools.read_workflow.examples.byName.label',
      arguments: {
        workflow: '工作流名称或 id（留空返回目录）',
      },
    },
  ],
  delete_workflow: [
    {
      id: 'byName',
      labelKey: 'workflow.usage.tools.delete_workflow.examples.byName.label',
      arguments: {
        workflow: '要删除的工作流名称或 id',
      },
    },
  ],
  /**
   * 定时任务的增 / 删 / 改 / 读。
   *
   * 与 Ai-agent 的同名工具是同一份实现，参数完全一致：工作流里也可以在
   * 「每天 10 点」这类时间点去建 / 改 / 查一条定时任务（比如按上游结果拼出提醒内容）。
   */
  create_scheduled_task: [
    {
      id: 'dailyReminder',
      labelKey: 'workflow.usage.tools.create_scheduled_task.examples.dailyReminder.label',
      hintKey: 'workflow.usage.tools.create_scheduled_task.examples.dailyReminder.hint',
      arguments: {
        name: '喝水提醒',
        schedule: '每天10:00',
        actionType: 'push',
        content: '该喝水了',
      },
    },
  ],
  update_scheduled_task: [
    {
      id: 'changeSchedule',
      labelKey: 'workflow.usage.tools.update_scheduled_task.examples.changeSchedule.label',
      arguments: {
        task: '要修改的定时任务名称或 id',
        schedule: '每天09:00',
      },
    },
  ],
  read_scheduled_task: [
    {
      id: 'listAll',
      labelKey: 'workflow.usage.tools.read_scheduled_task.examples.listAll.label',
      arguments: {},
    },
    {
      id: 'withLogs',
      labelKey: 'workflow.usage.tools.read_scheduled_task.examples.withLogs.label',
      hintKey: 'workflow.usage.tools.read_scheduled_task.examples.withLogs.hint',
      arguments: {
        task: '喝水提醒',
        logs: true,
        limit: 5,
      },
    },
  ],
  delete_scheduled_task: [
    {
      id: 'byName',
      labelKey: 'workflow.usage.tools.delete_scheduled_task.examples.byName.label',
      arguments: {
        task: '要删除的定时任务名称或 id',
      },
    },
  ],
  create_document: [
    {
      id: 'article',
      labelKey: 'workflow.usage.tools.create_document.examples.article.label',
      hintKey: 'workflow.usage.tools.create_document.examples.article.hint',
      arguments: {
        title: '如何做好一个IT程序员',
        content: `# 如何做好一个IT程序员

## 一、把基础打牢
数据结构、算法、操作系统、网络这四门是长期复利。

## 二、写可读的代码
命名、边界、错误处理，比炫技重要。

## 三、持续交付
小步提交、每步可运行、每步可回滚。`,
      },
    },
    {
      id: 'fromUpstream',
      labelKey: 'workflow.usage.tools.create_document.examples.fromUpstream.label',
      hintKey: 'workflow.usage.tools.create_document.examples.fromUpstream.hint',
      arguments: {
        title: '{{input.title}}',
        content: '{{last.result}}',
      },
    },
  ],
  update_document: [
    {
      id: 'appendSection',
      labelKey: 'workflow.usage.tools.update_document.examples.appendSection.label',
      arguments: {
        document: '要修改的文档标题或 id',
        append: '## 补充\n\n{{last.result}}',
      },
    },
  ],
  read_document: [
    {
      id: 'byTitle',
      labelKey: 'workflow.usage.tools.read_document.examples.byTitle.label',
      arguments: {
        document: '要读取的文档标题或 id',
      },
    },
    {
      id: 'listAll',
      labelKey: 'workflow.usage.tools.read_document.examples.listAll.label',
      arguments: {},
    },
  ],
  delete_document: [
    {
      id: 'byTitle',
      labelKey: 'workflow.usage.tools.delete_document.examples.byTitle.label',
      arguments: {
        document: '要删除的文档标题或 id',
      },
    },
  ],
}

/** @deprecated 使用 getToolArgumentExamples */
export const TOOL_ARGUMENT_EXAMPLES: Record<string, string> = Object.fromEntries(
  Object.entries(TOOL_ARGUMENT_EXAMPLE_ITEMS).map(([toolName, items]) => [
    toolName,
    JSON.stringify(items[0]?.arguments ?? {}, null, 2),
  ]),
)

/**
 * Windows 专用的工具示例。
 *
 * macOS 的示例里大量使用 `date +"..."`、`open -a`、`bash -lc 'nvm -v'`、`pwd`，
 * 这些在 cmd.exe 下要么不存在、要么语义完全不同（cmd 的 `date` 不带 `/t` 会进交互
 * 提示）。示例被用户点「应用」后会直接落进工作流参数，所以必须按平台分开给。
 *
 * 这里只覆盖**确实需要分叉**的工具；没列出的工具（web_search / MCP 等）两边一致，
 * 沿用 `TOOL_ARGUMENT_EXAMPLE_ITEMS`。
 */
export const WINDOWS_TOOL_ARGUMENT_EXAMPLE_ITEMS: Record<string, ToolArgumentExampleItem[]> = {
  run_command: [
    {
      id: 'windowsPwd',
      labelKey: 'workflow.usage.tools.run_command.windowsExampleLabel',
      arguments: { command: 'pwd' },
    },
    {
      /**
       * 与 macOS 一样的写法进目录。
       *
       * `~` 在 cmd 里不会展开、分隔符也是反斜杠，但从 mac 迁过来的工作流几乎都写
       * `cd ~/xxx`。`windows-command.ts` 会把 `~/` `~\` 展开成 `%USERPROFILE%`、
       * 把 `/` 换成 `\`、并补上 `/d`（否则跨盘符只换目录不换盘），因此这一条
       * 在工作流里可以照抄 macOS 的写法。
       */
      id: 'windowsCdHome',
      labelKey: 'workflow.usage.tools.run_command.examples.windowsCdHome.label',
      hintKey: 'workflow.usage.tools.run_command.examples.windowsCdHome.hint',
      arguments: { command: 'cd ~/work/projects && dir' },
    },
    {
      /**
       * 切到另一个盘符的目录（`~` 只在 C:\Users\xxx 下面，D 盘必须写盘符路径）。
       *
       * cmd 里 `cd D:\x` 只换目录不换盘，必须 `cd /d`；`buildCdCommand` 会自动补上，
       * 所以这里可以写 `cd d:/projects`（正斜杠还能避开 JSON 的 `\` 转义问题）。
       */
      id: 'windowsCdDrive',
      labelKey: 'workflow.usage.tools.run_command.examples.windowsCdDrive.label',
      hintKey: 'workflow.usage.tools.run_command.examples.windowsCdDrive.hint',
      arguments: { command: 'cd d:/projects && pwd' },
    },
    {
      id: 'windowsDir',
      labelKey: 'workflow.usage.tools.run_command.examples.windowsDir.label',
      arguments: { command: 'dir' },
    },
    {
      id: 'windowsDate',
      labelKey: 'workflow.usage.tools.run_command.examples.windowsDate.label',
      hintKey: 'workflow.usage.tools.run_command.examples.windowsDate.hint',
      arguments: { command: 'echo %date% %time%' },
    },
    {
      id: 'windowsNodeVersion',
      labelKey: 'workflow.usage.tools.run_command.examples.windowsNodeVersion.label',
      arguments: { command: 'node -v' },
    },
    {
      id: 'nodeLoop',
      labelKey: 'workflow.usage.tools.run_command.examples.nodeLoop.label',
      arguments: { command: 'node -e "console.log(Number({{item}})+1)"' },
    },
    {
      id: 'echoPass',
      labelKey: 'workflow.usage.tools.run_command.examples.echoPass.label',
      arguments: { command: 'echo pass' },
    },
  ],
  open_terminal: [
    {
      id: 'windowsOpenFolder',
      labelKey: 'workflow.usage.tools.open_terminal.windowsExampleLabel',
      // 终端里跑的是 PowerShell，`pwd` 是 Get-Location 的别名（打印当前目录）；
      // 不能写 `cd` —— PowerShell 的 Set-Location 无参时会跳回主目录。
      arguments: { command: 'pwd', title: '当前目录' },
    },
    {
      id: 'windowsNodeVersion',
      labelKey: 'workflow.usage.tools.open_terminal.examples.windowsNodeVersion.label',
      arguments: { command: 'node -v', title: 'Node 版本' },
    },
  ],
}

/**
 * 取某个工具的参数示例。
 *
 * `platform` 传 `'win32'` 时优先返回 `WINDOWS_TOOL_ARGUMENT_EXAMPLE_ITEMS`；
 * 不传（macOS / Linux 的既有调用点）时行为与改动前完全一致。
 */
export function getToolArgumentExamples(toolName: string, platform?: string) {
  const items = (platform === 'win32' ? WINDOWS_TOOL_ARGUMENT_EXAMPLE_ITEMS[toolName] : undefined)
    ?? TOOL_ARGUMENT_EXAMPLE_ITEMS[toolName]
  if (!items?.length) return []
  return items.map((item) => {
    // 对于 run_javascript 工具，直接返回 code 字符串，而不是 JSON
    if (toolName === 'run_javascript') {
      const code = String(item.arguments.code ?? '')
      return {
        id: item.id,
        labelKey: item.labelKey,
        hintKey: item.hintKey,
        argumentsJson: code,
      }
    }
    return {
      id: item.id,
      labelKey: item.labelKey,
      hintKey: item.hintKey,
      argumentsJson: JSON.stringify(item.arguments, null, 2),
    }
  })
}

export function getToolArgumentExample(toolName: string, platform?: string) {
  return getToolArgumentExamples(toolName, platform)[0]?.argumentsJson ?? '{}'
}

/**
 * 工具用法说明的 i18n key。
 *
 * `platform === 'win32'` 时指向 `<tool>.windowsUsage`（文案在 Windows 上是 cmd 语义，
 * 与 macOS 的 zsh 说明完全不同）。调用方仍需自己 `te()` 判断是否存在 ——
 * 只有 run_command / open_terminal 这两个工具写了 windows 版本，其余工具两边一致。
 */
export function toolUsageKey(toolName: string, platform?: string) {
  if (platform === 'win32') return `workflow.usage.tools.${toolName}.windowsUsage`
  return `workflow.usage.tools.${toolName}.usage`
}

export function toolExampleLabelKey(toolName: string, platform?: string) {
  if (platform === 'win32') return `workflow.usage.tools.${toolName}.windowsExampleLabel`
  return `workflow.usage.tools.${toolName}.exampleLabel`
}

/** 开始节点运行参数示例 */
export const START_INPUT_EXAMPLE = JSON.stringify({ command: 'pwd' }, null, 2)

/**
 * 开始节点的内置变量名：当前电脑的～根目录（用户主目录）。
 * 由主进程在「运行」时注入（见 electron/workflow/executor.ts 的 buildRunInput），
 * 因此不要在开始节点「运行参数」里手填绝对路径。
 */
export const HOME_DIR_INPUT_KEY = 'input.homeDir'

/**
 * 内置变量 input.homeDir 的用法示例（下游工具参数）：
 * 路径由运行所在电脑决定，换机不用改工作流。
 */
export const HOME_DIR_TOOL_ARGUMENTS_EXAMPLE = JSON.stringify(
  { command: `ls {{${HOME_DIR_INPUT_KEY}}}/Downloads` },
  null,
  2,
)

/**
 * Windows 版的 input.homeDir 示例。
 *
 * `ls <路径>` 不会被翻译（带参数的形式一律原样透传，见 `windows-command.ts`），
 * 而 homeDir 在 Windows 上是 `C:\Users\xxx` 形式，所以这里直接给 cmd 的 `dir`。
 */
export const WINDOWS_HOME_DIR_TOOL_ARGUMENTS_EXAMPLE = JSON.stringify(
  { command: `dir {{${HOME_DIR_INPUT_KEY}}}\\Downloads` },
  null,
  2,
)

/** 按平台取 input.homeDir 的示例；不传 platform 时与既有行为一致。 */
export function getHomeDirToolArgumentsExample(platform?: string) {
  return platform === 'win32' ? WINDOWS_HOME_DIR_TOOL_ARGUMENTS_EXAMPLE : HOME_DIR_TOOL_ARGUMENTS_EXAMPLE
}

/** 工具参数中引用 {{input.xxx}} 的示例 */
export function getToolInputRefExample(toolName: string) {
  switch (toolName) {
    case 'read_file':
      return JSON.stringify({ path: '{{input.path}}' }, null, 2)
    case 'write_file':
      return JSON.stringify({ path: '{{input.path}}', content: '{{input.content}}' }, null, 2)
    case 'web_search':
      return JSON.stringify({ query: '{{input.query}}', limit: 5 }, null, 2)
    case 'mcp_call_tool':
      return JSON.stringify({
        query: '{{input.query}}',
        limit: 5,
      }, null, 2)
    case 'search_replace':
      return JSON.stringify({
        path: '{{input.path}}',
        old_string: '{{input.old_string}}',
        new_string: '{{input.new_string}}',
      }, null, 2)
    case 'open_terminal':
      return JSON.stringify({
        command: '{{input.command}}',
        title: '{{input.title}}',
        autoClose: '{{input.autoClose}}',
        waitForClose: '{{input.waitForClose}}',
      }, null, 2)
    case 'run_javascript':
      return 'console.log("Input data:", JSON.stringify(input))'
    case 'run_workflow':
      return JSON.stringify({ workflow: '{{input.workflow}}', input: { ip: '{{input.ip}}' } }, null, 2)
    case 'read_data_record':
      return JSON.stringify({ name: '{{input.dataRecordName}}' }, null, 2)
    // 工作流库 / 定时任务库：这几个工具没有 command 参数，不能落到下面的 run_command 兜底
    case 'create_workflow':
      return JSON.stringify({ name: '{{input.workflowName}}' }, null, 2)
    case 'update_workflow':
      return JSON.stringify({ workflow: '{{input.workflowName}}', newName: '{{input.newName}}' }, null, 2)
    case 'read_workflow':
      return JSON.stringify({ workflow: '{{input.workflowName}}' }, null, 2)
    case 'delete_workflow':
      return JSON.stringify({ workflow: '{{input.workflowName}}' }, null, 2)
    case 'create_scheduled_task':
      return JSON.stringify({
        name: '{{input.taskName}}',
        schedule: '{{input.schedule}}',
        content: '{{input.content}}',
      }, null, 2)
    case 'update_scheduled_task':
      return JSON.stringify({ task: '{{input.taskName}}', schedule: '{{input.schedule}}' }, null, 2)
    case 'read_scheduled_task':
      return JSON.stringify({ task: '{{input.taskName}}', logs: true, limit: 10 }, null, 2)
    case 'delete_scheduled_task':
      return JSON.stringify({ task: '{{input.taskName}}' }, null, 2)
    case 'create_document':
      return JSON.stringify({ title: '{{input.title}}', content: '{{input.content}}' }, null, 2)
    case 'update_document':
      return JSON.stringify({ document: '{{input.document}}', append: '{{input.append}}' }, null, 2)
    case 'read_document':
      return JSON.stringify({ document: '{{input.document}}' }, null, 2)
    case 'delete_document':
      return JSON.stringify({ document: '{{input.document}}' }, null, 2)
    default:
      return JSON.stringify({ command: '{{input.command}}' }, null, 2)
  }
}

/** 工具参数中引用 {{last.result}} 的示例 */
export function getToolLastRefExample(toolName: string) {
  switch (toolName) {
    case 'write_file':
      return JSON.stringify({
        path: `${WORKFLOW_EXAMPLE_ABSOLUTE_DIR}/tmp/upstream-output.txt`,
        content: '{{last.result}}',
      }, null, 2)
    case 'read_file':
      return JSON.stringify({ path: `${WORKFLOW_EXAMPLE_ABSOLUTE_DIR}/README.md` }, null, 2)
    case 'web_search':
      return JSON.stringify({ query: '{{last.result}}', limit: 3 }, null, 2)
    case 'mcp_call_tool':
      return JSON.stringify({
        input: '{{last.result}}',
      }, null, 2)
    case 'search_replace':
      // search_replace 没有 command 参数：把上游输出当成新的文件内容
      return JSON.stringify({
        path: `${WORKFLOW_EXAMPLE_ABSOLUTE_DIR}/README.md`,
        old_string: '# 8-forge-ai',
        new_string: '{{last.result}}',
      }, null, 2)
    case 'run_javascript':
      return 'const data = last.result\nconsole.log("Upstream output:", JSON.stringify(data))'
    case 'run_workflow':
      return JSON.stringify({ workflow: '子流程名字或 id', input: { query: '{{last.resultValue}}' } }, null, 2)
    // 工作流库 / 定时任务库 / 文档库：都没有 command 参数，不能落到下面的 run_command 兜底
    case 'create_workflow':
      return JSON.stringify({ name: '{{last.result}}' }, null, 2)
    case 'update_workflow':
      return JSON.stringify({ workflow: '要修改的工作流名字或 id', newName: '{{last.result}}' }, null, 2)
    case 'read_workflow':
      // 上游输出正好是工作流名字 / id 时，直接把它当查询词（留空则返回目录）
      return JSON.stringify({ workflow: '{{last.result}}' }, null, 2)
    case 'delete_workflow':
      return JSON.stringify({ workflow: '{{last.result}}' }, null, 2)
    case 'create_scheduled_task':
      return JSON.stringify({ name: '喝水提醒', schedule: '每天10:00', actionType: 'push', content: '{{last.result}}' }, null, 2)
    case 'update_scheduled_task':
      return JSON.stringify({ task: '要修改的定时任务名字或 id', content: '{{last.result}}' }, null, 2)
    case 'read_scheduled_task':
      // 上游输出正好是任务名字 / id 时，直接把它当查询词，并带上运行记录
      return JSON.stringify({ task: '{{last.result}}', logs: true, limit: 5 }, null, 2)
    case 'delete_scheduled_task':
      return JSON.stringify({ task: '{{last.result}}' }, null, 2)
    case 'read_document':
      return JSON.stringify({ document: '{{last.result}}' }, null, 2)
    case 'delete_document':
      return JSON.stringify({ document: '{{last.result}}' }, null, 2)
    case 'read_data_record':
      return JSON.stringify({ name: '{{last.result}}' }, null, 2)
    case 'create_document':
      return JSON.stringify({ title: '上游生成的标题', content: '{{last.result}}' }, null, 2)
    case 'update_document':
      return JSON.stringify({ document: '要修改的文档标题或 id', append: '{{last.result}}' }, null, 2)
    default:
      return JSON.stringify({ command: 'echo {{last.result}}' }, null, 2)
  }
}
