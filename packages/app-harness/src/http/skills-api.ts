import { failure, requestObject } from '@anybox/application-api/node'
import type { IncomingMessage } from 'node:http'
import { describeSkill, skillLimits, validSkillName } from '../core/skill/domain.js'
import type { SkillsPort } from '../core/skill/port.js'

export type SkillCommands = Pick<SkillsPort, 'list' | 'get' | 'install' | 'setEnabled' | 'remove'>

function digest(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw failure(400, 'invalid-input')
  return value
}

/** The owner supplies only SKILL.md content or a logical name, never a path on the server. */
export async function handleSkillsApi(request: IncomingMessage, url: URL, skills: SkillCommands, signal: AbortSignal): Promise<object> {
  if (url.search) throw failure(400, 'invalid-input')
  if (url.pathname === '/api/v1/skills') {
    if (request.method === 'GET') return { skills: (await skills.list(signal)).map(describeSkill) }
    if (request.method === 'POST') {
      // Allow the JSON escape overhead of a 64 KiB source. The provider validates the decoded size.
      const { source, expectedDigest } = await requestObject(request, ['source', 'expectedDigest'], 8 * skillLimits.bytes)
      if (typeof source !== 'string') throw failure(400, 'invalid-input')
      const expected = expectedDigest === undefined ? undefined : digest(expectedDigest)
      return { skill: describeSkill(await skills.install(source, expected, signal)) }
    }
  }
  const match = /^\/api\/v1\/skills\/([^/]+)(?:\/(enabled|remove))?$/.exec(url.pathname)
  if (!match) throw failure(404, 'not-found')
  const name = decodeURIComponent(match[1]), action = match[2]
  if (!validSkillName(name)) throw failure(400, 'skill-invalid')
  if (request.method === 'GET' && !action) {
    const skill = await skills.get(name, signal)
    return { skill: { ...describeSkill(skill), source: skill.source, instructions: skill.instructions } }
  }
  if (request.method === 'POST' && action === 'enabled') {
    const { enabled, expectedDigest } = await requestObject(request, ['enabled', 'expectedDigest'])
    if (typeof enabled !== 'boolean') throw failure(400, 'invalid-input')
    return { skill: describeSkill(await skills.setEnabled(name, enabled, digest(expectedDigest), signal)) }
  }
  if (request.method === 'POST' && action === 'remove') {
    const { expectedDigest } = await requestObject(request, ['expectedDigest'])
    await skills.remove(name, digest(expectedDigest), signal)
    return { removed: true }
  }
  throw failure(404, 'not-found')
}
