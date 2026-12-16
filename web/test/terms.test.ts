import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  TERMS_KEY, TERMS_VERSION, acceptTerms, gateButton, hasAcceptedTerms, isAcceptedRecord, isLegalPath,
  resetTermsForTests, subscribeTerms, termsModalNeeded,
} from '../src/terms'

class MemoryStorage {
  data = new Map<string, string>()
  getItem(key: string) { return this.data.get(key) ?? null }
  setItem(key: string, value: string) { this.data.set(key, value) }
}

const g = globalThis as unknown as { localStorage?: unknown }
let storage: MemoryStorage

beforeEach(() => {
  resetTermsForTests()
  storage = new MemoryStorage()
  g.localStorage = storage
})
afterEach(() => { delete g.localStorage })

describe('terms acceptance record', () => {
  it('is not accepted by default', () => {
    expect(hasAcceptedTerms()).toBe(false)
  })

  it('persists version and timestamp on accept', () => {
    acceptTerms()
    const stored = JSON.parse(storage.data.get(TERMS_KEY) ?? '{}') as { version: string; acceptedAt: string }
    expect(stored.version).toBe(TERMS_VERSION)
    expect(Number.isNaN(Date.parse(stored.acceptedAt))).toBe(false)
    expect(hasAcceptedTerms()).toBe(true)
  })

  it('re-prompts on a different version', () => {
    storage.setItem(TERMS_KEY, JSON.stringify({ version: '2025-01', acceptedAt: new Date().toISOString() }))
    expect(hasAcceptedTerms()).toBe(false)
  })

  it('re-prompts on a corrupt value', () => {
    for (const bad of ['not json', '"2026-12"', 'null', '[]', '{}', '']) {
      storage.setItem(TERMS_KEY, bad)
      expect(hasAcceptedTerms()).toBe(false)
    }
    expect(isAcceptedRecord(null)).toBe(false)
  })

  it('keeps acceptance in memory when storage throws', () => {
    g.localStorage = {
      getItem() { throw new Error('blocked') },
      setItem() { throw new Error('blocked') },
    }
    expect(hasAcceptedTerms()).toBe(false)
    acceptTerms()
    expect(hasAcceptedTerms()).toBe(true)
  })

  it('notifies subscribers and supports unsubscribe', () => {
    let calls = 0
    const stop = subscribeTerms(() => { calls += 1 })
    acceptTerms()
    expect(calls).toBe(1)
    stop()
    acceptTerms()
    expect(calls).toBe(1)
  })
})

describe('modal decision', () => {
  it('is skipped on /terms and /privacy', () => {
    expect(isLegalPath('/terms')).toBe(true)
    expect(termsModalNeeded('/terms', false)).toBe(false)
    expect(termsModalNeeded('/privacy', false)).toBe(false)
  })

  it('shows on every other page until accepted', () => {
    for (const path of ['/', '/activate', '/report', '/scanner', '/dashboard', '/policies', '/revoke', '/docs', '/wallet/0xabc']) {
      expect(termsModalNeeded(path, false)).toBe(true)
      expect(termsModalNeeded(path, true)).toBe(false)
    }
  })
})

describe('wallet button gate', () => {
  it('is disabled without acceptance and enabled after', () => {
    const button = { disabled: false }
    gateButton(button)
    expect(button.disabled).toBe(true)
    acceptTerms()
    expect(button.disabled).toBe(false)
  })

  it('stays enabled when already accepted, and runs a custom refresh', () => {
    acceptTerms()
    const button = { disabled: false }
    gateButton(button)
    expect(button.disabled).toBe(false)

    resetTermsForTests()
    g.localStorage = new MemoryStorage()
    const other = { disabled: false }
    let refreshed = 0
    gateButton(other, () => { refreshed += 1 })
    expect(other.disabled).toBe(true)
    acceptTerms()
    expect(refreshed).toBe(1)
  })
})
