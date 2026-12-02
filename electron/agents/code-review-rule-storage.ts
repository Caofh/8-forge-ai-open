import fs from 'node:fs'
import path from 'node:path'
import { getAgentsDir } from '../app/paths'
import {
  createDefaultCodeReviewRule,
  type CodeReviewRule,
} from '../../shared/agents/code-review-rules'

const RULES_FILE = 'cr-rules.json'

type RuleDraft = { name: string; content: string }

function rulesPath() {
  return path.join(getAgentsDir(), RULES_FILE)
}

function readRulesFile(): unknown {
  try {
    if (!fs.existsSync(rulesPath())) return null
    return JSON.parse(fs.readFileSync(rulesPath(), 'utf8'))
  } catch {
    return null
  }
}

function normalizeRule(value: unknown): CodeReviewRule | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Partial<CodeReviewRule>
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const content = typeof raw.content === 'string' ? raw.content : ''
  if (!name || !content.trim()) return null
  const timestamp = new Date().toISOString()
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id : crypto.randomUUID(),
    name,
    content,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : timestamp,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : timestamp,
  }
}

function writeRules(rules: CodeReviewRule[]) {
  fs.mkdirSync(getAgentsDir(), { recursive: true })
  fs.writeFileSync(rulesPath(), `${JSON.stringify(rules, null, 2)}\n`, 'utf8')
}

export function listCodeReviewRules(): CodeReviewRule[] {
  const raw = readRulesFile()
  const values = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { rules?: unknown }).rules)
      ? (raw as { rules: unknown[] }).rules
      : []
  const rules = values.map(normalizeRule).filter((rule): rule is CodeReviewRule => Boolean(rule))
  if (rules.length) return rules
  const defaultRule = createDefaultCodeReviewRule()
  writeRules([defaultRule])
  return [defaultRule]
}

export function createCodeReviewRule(draft: RuleDraft): CodeReviewRule {
  const name = draft.name.trim()
  const content = draft.content
  if (!name) throw new Error('CR 规则名称不能为空')
  if (!content.trim()) throw new Error('CR 规则内容不能为空')
  const timestamp = new Date().toISOString()
  const rule: CodeReviewRule = {
    id: crypto.randomUUID(),
    name,
    content,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  writeRules([...listCodeReviewRules(), rule])
  return rule
}

export function updateCodeReviewRule(id: string, draft: RuleDraft): CodeReviewRule {
  const name = draft.name.trim()
  const content = draft.content
  if (!name) throw new Error('CR 规则名称不能为空')
  if (!content.trim()) throw new Error('CR 规则内容不能为空')
  const rules = listCodeReviewRules()
  const index = rules.findIndex((rule) => rule.id === id)
  if (index < 0) throw new Error('CR 规则不存在')
  const updated: CodeReviewRule = {
    ...rules[index],
    name,
    content,
    updatedAt: new Date().toISOString(),
  }
  rules[index] = updated
  writeRules(rules)
  return updated
}

export function deleteCodeReviewRule(id: string) {
  const rules = listCodeReviewRules()
  if (rules.length <= 1) throw new Error('至少保留一条 CR 规则')
  if (!rules.some((rule) => rule.id === id)) throw new Error('CR 规则不存在')
  writeRules(rules.filter((rule) => rule.id !== id))
}
