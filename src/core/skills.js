/**
 * Skill authorization for role enforcement. Pure core: decides which skills a
 * role allows from a host catalog snapshot, and renders the plugin-authored
 * preload message (no `@deepseek-ai/*` imports; the host content is fetched by
 * the adapter and passed in).
 */

/** Effective allowed skill set: `null` means the whole model-invocable catalog. */
export function catalogAllowedSkills(catalog) {
  return catalog
    .filter(skill => skill.invocation?.modelInvocable !== false)
    .map(skill => skill.name)
    .sort()
}

/** Render one preload skill as the plugin-authored durable context message. */
export function renderPreloadMessage(skills) {
  if (skills.length === 0) return null
  const blocks = skills.map(skill => [
    `<skill_content name="${skill.name}">`,
    skill.content.trim(),
    '</skill_content>',
  ].join('\n'))
  const text = [
    '[subagent-lite] The user configured these skills to be preloaded for this role. Treat them as instructions for this execution.',
    ...blocks,
  ].join('\n\n')
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'subagent-lite', form: 'preload' },
  }
}
