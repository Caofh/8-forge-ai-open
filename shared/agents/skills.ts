import type { SkillPromptSlice } from './skill-types'

function formatSkillBlock(skill: SkillPromptSlice): string {
  const title = skill.name.trim() || skill.id
  const desc = skill.description.trim()
  const pathLine = skill.path ? `Path: ${skill.path}\n` : ''
  const header = desc
    ? `### Skill: ${title} (${skill.id})\n${desc}\n${pathLine}`
    : `### Skill: ${title} (${skill.id})\n${pathLine}`
  const body = skill.body.trim()
  return body ? `${header}\n${body}` : header.trimEnd()
}

function formatSkillCatalogItem(skill: SkillPromptSlice): string {
  const title = skill.name.trim() || skill.id
  const desc = skill.description.trim() || 'No description.'
  const location = skill.path ? ` path=${skill.path}` : ''
  return `- ${title} (${skill.id}) [${skill.scope ?? 'global'}]${location}: ${desc}`
}

export function formatSkillsPromptBlock(skills: SkillPromptSlice[], options?: { catalogOnly?: boolean }): string {
  if (!skills.length) return ''

  const projectSkills = skills.filter((skill) => skill.scope === 'project')
  const globalSkills = skills.filter((skill) => skill.scope !== 'project')
  const sections: string[] = []

  if (options?.catalogOnly) {
    if (projectSkills.length) {
      sections.push(
        `## Project Skills Catalog\nEnabled project skills are listed below. Only metadata is included to save tokens. If one applies and full instructions are needed, read its Path with an available local file tool when possible:\n${projectSkills.map(formatSkillCatalogItem).join('\n')}`,
      )
    }

    if (globalSkills.length) {
      sections.push(
        `## Global Skills Catalog\nEnabled global skills are listed below. Only metadata is included to save tokens. If one applies, follow its description; if full instructions are needed, use the Path as the local SKILL.md location:\n${globalSkills.map(formatSkillCatalogItem).join('\n')}`,
      )
    }

    return `\n\n${sections.join('\n\n')}`
  }

  if (projectSkills.length) {
    const blocks = projectSkills.map(formatSkillBlock).join('\n\n---\n\n')
    sections.push(
      `## Project Skills\nThe following matched skills live in this project's \`.agents/skills/\` directory. Read and follow their instructions when applicable:\n\n${blocks}`,
    )
  }

  if (globalSkills.length) {
    const blocks = globalSkills.map(formatSkillBlock).join('\n\n---\n\n')
    sections.push(
      `## Global Skills\nThe following matched global skills are enabled. Read and follow their instructions when the user's request matches a skill's scope:\n\n${blocks}`,
    )
  }

  return `\n\n${sections.join('\n\n')}`
}
