import fs from 'node:fs'
import path from 'node:path'
import { WorkflowErrors } from '../../shared/workflow/errors'
import { getWorkflowNodeTemplatesDir, getWorkflowsDir } from '../app/paths'
import type {
  WorkflowDefinition,
  WorkflowMeta,
  WorkflowNodeTemplate,
  WorkflowRun,
} from '../../shared/workflow/types'
import { createDefaultWorkflow } from '../../shared/workflow/types'

function now() {
  return new Date().toISOString()
}

function workflowDir(id: string) {
  return path.join(getWorkflowsDir(), id)
}

function workflowFile(id: string) {
  return path.join(workflowDir(id), 'current.json')
}

function versionsDir(id: string) {
  return path.join(workflowDir(id), 'versions')
}

function versionFile(workflowId: string, version: number) {
  return path.join(versionsDir(workflowId), `v${version}.json`)
}

function runsDir(workflowId: string) {
  const dir = path.join(workflowDir(workflowId), 'runs')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function runFile(workflowId: string, runId: string) {
  return path.join(runsDir(workflowId), `${runId}.json`)
}

function readJson<T>(file: string): T | null {
  try {
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as T
  } catch {
    return null
  }
}

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8')
}

function toMeta(workflow: WorkflowDefinition): WorkflowMeta {
  return {
    id: workflow.id,
    name: workflow.name,
    description: workflow.description,
    version: workflow.version,
    updatedAt: workflow.updatedAt,
  }
}

export function listWorkflowDefinitions(): WorkflowDefinition[] {
  const root = getWorkflowsDir()
  if (!fs.existsSync(root)) return []

  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'node-templates')
    .map((entry) => readJson<WorkflowDefinition>(workflowFile(entry.name)))
    .filter((workflow): workflow is WorkflowDefinition => workflow !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function listWorkflows(): WorkflowMeta[] {
  return listWorkflowDefinitions().map(toMeta)
}

export function getWorkflow(id: string): WorkflowDefinition | null {
  return readJson<WorkflowDefinition>(workflowFile(id))
}

export function saveWorkflow(workflow: WorkflowDefinition, bumpVersion = false): WorkflowDefinition {
  const trimmedName = workflow.name.trim()
  if (!trimmedName) throw new Error(WorkflowErrors.NAME_EMPTY)

  const existing = getWorkflow(workflow.id)
  const nextVersion = bumpVersion
    ? (existing?.version ?? workflow.version) + 1
    : workflow.version

  const next: WorkflowDefinition = {
    ...workflow,
    name: trimmedName,
    version: nextVersion,
    updatedAt: now(),
    createdAt: existing?.createdAt ?? workflow.createdAt ?? now(),
  }

  fs.mkdirSync(workflowDir(next.id), { recursive: true })
  writeJson(workflowFile(next.id), next)
  writeJson(versionFile(next.id, next.version), next)
  return next
}

export function createWorkflow(name: string): WorkflowDefinition {
  const workflow = createDefaultWorkflow(name.trim() || '未命名工作流')
  return saveWorkflow(workflow, false)
}

export function duplicateWorkflow(sourceId: string, name: string): WorkflowDefinition {
  const source = getWorkflow(sourceId)
  if (!source) throw new Error(WorkflowErrors.NOT_FOUND)

  const trimmedName = name.trim()
  if (!trimmedName) throw new Error(WorkflowErrors.NAME_EMPTY)

  const timestamp = now()
  const duplicate: WorkflowDefinition = {
    id: crypto.randomUUID(),
    name: trimmedName,
    description: source.description,
    version: 1,
    nodes: JSON.parse(JSON.stringify(source.nodes)) as WorkflowDefinition['nodes'],
    edges: JSON.parse(JSON.stringify(source.edges)) as WorkflowDefinition['edges'],
    variables: JSON.parse(JSON.stringify(source.variables)) as WorkflowDefinition['variables'],
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  return saveWorkflow(duplicate, false)
}

/**
 * 从外部（「接收朋友的分享」）导入一份工作流。
 *
 * 与 `duplicateWorkflow` 的区别只在**称呼与来源**：这里是「外面拿进来的一整个对象」，
 * 而 duplicate 是「本机已有的一条」。两者都要做同一件必须做的事 —— **换 id**：
 *
 *  - 线上那份内容里的 id 是**分享方的本地 id**，直接落库会与本机已有工作流撞车
 *    （同一台机器上「先分享再接收」必然撞），后果是把本机那条覆盖成朋友的内容；
 *  - 版本从 1 重新开始：本机的版本号与分享方的那条记录没有任何关系，
 *    沿用对方的 version 只会让人误以为「我这边也有那些历史版本」（实际一个都没有）；
 *  - `createdAt` 重置为当前时间（它是本机这条记录被创建的时刻）。
 *
 * `nodes` / `edges` / `variables` 走深拷贝而不是引用：入参是刚 parse 出来的对象，
 * 但拷贝一次能让「调用方手上的那份」与「落库的那份」彻底分开，后续任何一侧的改动
 * 都不会串味（与 `duplicateWorkflow` 同款理由）。
 */
export function createWorkflowFromImport(source: WorkflowDefinition, name: string): WorkflowDefinition {
  const trimmedName = name.trim()
  if (!trimmedName) throw new Error(WorkflowErrors.NAME_EMPTY)

  const timestamp = now()
  const workflow: WorkflowDefinition = {
    id: crypto.randomUUID(),
    name: trimmedName,
    description: typeof source.description === 'string' ? source.description : '',
    version: 1,
    nodes: JSON.parse(JSON.stringify(source.nodes ?? [])) as WorkflowDefinition['nodes'],
    edges: JSON.parse(JSON.stringify(source.edges ?? [])) as WorkflowDefinition['edges'],
    variables: JSON.parse(JSON.stringify(source.variables ?? {})) as WorkflowDefinition['variables'],
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  return saveWorkflow(workflow, false)
}

/**
 * 让名字在「本机已有工作流」范围内保持唯一。
 *
 * 用于「接收朋友的分享」：接收的语义是**多一条**，不是替换 —— 若把朋友传来的 `未命名工作流`
 * 直接落库，列表里就会并排出现两条同名工作流，用户根本分不清哪条是自己原来的。
 * 不做静默覆盖（那是最不可接受的失败方式），而是加后缀共存；`names` 传入即按它判断，
 * 不传则现读一次列表。
 */
export function ensureUniqueWorkflowName(name: string, names?: string[]): string {
  const base = name.trim() || '未命名工作流'
  const existing = new Set(
    (names ?? listWorkflows().map((item) => item.name)).map((item) => item.trim()),
  )
  if (!existing.has(base)) return base

  // 从 2 开始试到第一个空位：`名字 2`、`名字 3`… 与「复制工作流」的命名习惯一致，
  // 用户一眼能看出这是同名多份。上限只是防御（避免异常数据下死循环）。
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base} ${index}`
    if (!existing.has(candidate)) return candidate
  }
  return `${base} ${Date.now()}`
}

export function deleteWorkflow(id: string) {
  const dir = workflowDir(id)
  if (!fs.existsSync(dir)) throw new Error(WorkflowErrors.NOT_FOUND)
  fs.rmSync(dir, { recursive: true, force: true })
}

export function listWorkflowVersions(id: string): number[] {
  const dir = versionsDir(id)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter((name) => /^v\d+\.json$/.test(name))
    .map((name) => Number(name.slice(1, -5)))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => b - a)
}

export function getWorkflowVersion(id: string, version: number): WorkflowDefinition | null {
  return readJson<WorkflowDefinition>(versionFile(id, version))
}

function snapshotRun(run: WorkflowRun): WorkflowRun {
  return JSON.parse(JSON.stringify(run)) as WorkflowRun
}

export { snapshotRun }

export function saveWorkflowRun(run: WorkflowRun) {
  writeJson(runFile(run.workflowId, run.id), snapshotRun(run))
}

export function getWorkflowRun(workflowId: string, runId: string): WorkflowRun | null {
  return readJson<WorkflowRun>(runFile(workflowId, runId))
}

export function listNodeTemplates(): WorkflowNodeTemplate[] {
  const dir = getWorkflowNodeTemplatesDir()
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => readJson<WorkflowNodeTemplate>(path.join(dir, entry.name)))
    .filter((item): item is WorkflowNodeTemplate => item !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function saveNodeTemplate(template: WorkflowNodeTemplate): WorkflowNodeTemplate {
  const file = path.join(getWorkflowNodeTemplatesDir(), `${template.id}.json`)
  const next = { ...template, updatedAt: now() }
  writeJson(file, next)
  return next
}

export function getNodeTemplate(id: string): WorkflowNodeTemplate | null {
  return readJson<WorkflowNodeTemplate>(path.join(getWorkflowNodeTemplatesDir(), `${id}.json`))
}
