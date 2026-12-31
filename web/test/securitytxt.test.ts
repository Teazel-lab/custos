import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from 'vite'
import { describe, expect, it } from 'vitest'
import { decide } from '../worker'
import { SITE_ORIGIN } from '../src/routes'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const PATHS = ['/.well-known/security.txt', '/security.txt']
const read = (path: string) => readFileSync(join(root, 'public', path), 'utf8')

describe('security.txt (RFC 9116)', () => {
  it('has the agreed fields, one per line, and the same text at both paths', () => {
    const expected = [
      'Contact: mailto:hello@custosprotocol.com',
      'Expires: 2027-12-31T23:00:00.000Z',
      'Preferred-Languages: en',
      `Canonical: ${SITE_ORIGIN}/.well-known/security.txt`,
      '',
    ].join('\n')
    for (const path of PATHS) expect(read(path), path).toBe(expected)
  })

  it('is copied from public/ into the folder that the Worker publishes', async () => {
    const config = await resolveConfig({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'silent' }, 'build')
    expect(config.publicDir).toBe(join(root, 'public'))
    expect(config.build.copyPublicDir).toBe(true)
    expect(config.build.outDir).toBe('dist')
    expect(readFileSync(join(root, 'wrangler.jsonc'), 'utf8')).toContain('"directory": "./dist"')
  })

  it('never gets the HTML shell, even if the file is missing', () => {
    for (const path of PATHS) expect(decide('GET', path), path).toEqual({ action: 'file-not-found' })
  })
})
