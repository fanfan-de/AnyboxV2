import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { modelsError, normalizeError } from './errors.js';

type DefinitionKind = 'providers' | 'models';
const whitespace = (char: string) => char === ' ' || char === '\t' || char === '\r' || char === '\n';
const invalid = (): never => { throw modelsError('invalid-config'); };

/**
 * Only the envelope and its record arrays are parsed here. Hash raw bytes
 * before decoding, and delegate each individual JSON value to JSON.parse.
 * Callers must stage callbacks until the entire document has been validated.
 */
export async function readModelsJsonFile(
  path: string, onDefinitionVersion: (kind: DefinitionKind, record: unknown) => void,
): Promise<{ document: unknown; digest: string }> {
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const file = await open(path, 'r').catch(() => { throw modelsError('storage-unavailable'); });
  let chunk = '', offset = 0, ended = false;

  async function refill(): Promise<void> {
    while (offset === chunk.length && !ended) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      const bytes = buffer.subarray(0, bytesRead);
      ended = bytesRead === 0;
      hash.update(bytes);
      try { chunk = decoder.decode(bytes, { stream: !ended }); } catch { invalid(); }
      offset = 0;
    }
  }
  async function peek(): Promise<string | undefined> {
    for (;;) {
      if (offset === chunk.length) await refill();
      if (offset === chunk.length) return undefined;
      if (!whitespace(chunk[offset])) return chunk[offset];
      offset++;
    }
  }
  async function consume(char: string): Promise<void> {
    if (await peek() !== char) invalid();
    offset++;
  }

  // Scan once to the next envelope separator. A partial record can span many
  // chunks, including splits inside escapes and multibyte UTF-8 sequences.
  async function value(): Promise<unknown> {
    await peek();
    const parts: string[] = [];
    let depth = 0, quoted = false, escaped = false;
    for (;;) {
      const start = offset;
      for (; offset < chunk.length; offset++) {
        const char = chunk[offset];
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if (char === '[' || char === '{') depth++;
        else if (depth === 0 && (char === ',' || char === ':' || char === ']' || char === '}' || whitespace(char))) break;
        else if (char === ']' || char === '}') depth--;
      }
      parts.push(chunk.slice(start, offset));
      if (offset < chunk.length || ended) break;
      await refill();
    }
    try { return JSON.parse(parts.join('')) as unknown; } catch { invalid(); }
  }

  async function array(kind?: DefinitionKind): Promise<unknown[]> {
    const records: unknown[] = [];
    await consume('[');
    if (await peek() !== ']') {
      for (;;) {
        const record = await value();
        if (kind) onDefinitionVersion(kind, record);
        else records.push(record);
        if (await peek() !== ',') break;
        offset++;
      }
    }
    await consume(']');
    return records;
  }

  async function object(section: 'root' | 'history' | 'tombstones'): Promise<unknown> {
    const fields = new Map<string, unknown>();
    await consume('{');
    if (await peek() !== '}') {
      for (;;) {
        const key = await value();
        if (typeof key !== 'string' || fields.has(key)) return invalid();
        await consume(':');
        const first = await peek();
        if (first === '[') {
          const kind = section === 'history' && (key === 'providers' || key === 'models') ? key : undefined;
          fields.set(key, await array(kind));
        } else if (first === '{' && section === 'root' && (key === 'history' || key === 'tombstones')) {
          fields.set(key, await object(key));
        } else fields.set(key, await value());
        if (await peek() !== ',') break;
        offset++;
      }
    }
    await consume('}');
    return Object.fromEntries(fields);
  }

  try {
    const document = await object('root');
    if (await peek() !== undefined) invalid();
    return { document, digest: hash.digest('hex') };
  } catch (error) { throw normalizeError(error, 'storage-unavailable'); }
  finally { await file.close().catch(() => { throw modelsError('cleanup-failure'); }); }
}
