import { createHash } from 'node:crypto'
import { isMap, parseDocument } from 'yaml'
import { skillError, type SkillDescriptor, type SkillDocument } from './port.js'

export const skillLimits = Object.freeze({ bytes: 64 * 1024, frontmatterBytes: 16 * 1024, skills: 128, directoryEntries: 4096 })

export function validSkillName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value)
}

export function describeSkill({ name, description, digest, enabled }: SkillDescriptor): SkillDescriptor {
  return Object.freeze({ name, description, digest, enabled })
}

const controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]/u
// Reject literal authentication headers and recognizable private material before publication or projection.
const sensitive = /\b(?:authorization|x-api-key)\s*:\s*\S|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[a-z\d_-]{20,}|gh[pousr]_[a-z\d]{30,})\b/i

export function parseSkill(source: string, enabled: boolean): SkillDocument {
  if (typeof source !== 'string') throw skillError('skill-invalid')
  if (Buffer.byteLength(source) > skillLimits.bytes) throw skillError('skill-too-large')
  const header = /^\ufeff?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(source)
  if (!header || header.index !== 0 || controls.test(source) || sensitive.test(source)) throw skillError('skill-invalid')
  if (Buffer.byteLength(header[1]) > skillLimits.frontmatterBytes) throw skillError('skill-too-large')
  const instructions = source.slice(header[0].length).trim()
  if (!instructions) throw skillError('skill-invalid')

  // Read only scalar metadata. Do not construct JS objects or resolve YAML aliases from third-party text.
  let name: unknown, description: unknown
  try {
    const doc = parseDocument(header[1], { logLevel: 'silent', prettyErrors: false, stringKeys: true, resolveKnownTags: false })
    if (!isMap(doc.contents) || doc.errors.length || doc.warnings.length) throw skillError('skill-invalid')
    name = doc.get('name')
    description = doc.get('description')
  } catch { throw skillError('skill-invalid') }
  if (!validSkillName(name) || typeof description !== 'string' || !description.trim() ||
    Array.from(description).length > 1024 || controls.test(description) || sensitive.test(description)) throw skillError('skill-invalid')
  return Object.freeze({ name, description: description.trim(), digest: createHash('sha256').update(source).digest('hex'),
    enabled, source, instructions })
}
