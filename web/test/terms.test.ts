import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  TERMS_KEY, TERMS_VERSION, acceptTerms, createGateScope, gateButton, hasAcceptedTerms, isAcceptedRecord, isLegalPath,
  resetTermsForTests, setButtonBusy, subscribeTerms, termsModalNeeded,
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
    for (const path of ['/', '/activate', '/report', '/scanner', '/dashboard', '/stats', '/policies', '/revoke', '/billing', '/docs', '/wallet/0xabc']) {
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

describe('listener cleanup', () => {
  it('gateButton returns an unsubscribe that stops updates', () => {
    const button = { disabled: false }
    let refreshed = 0
    const stop = gateButton(button, () => { refreshed += 1 })
    stop()
    acceptTerms()
    expect(refreshed).toBe(0)
  })

  it('a gate scope releases rebuilt buttons so listeners do not grow', () => {
    const scope = createGateScope()
    let refreshed = 0
    for (let i = 0; i < 50; i += 1) {
      scope.release()
      scope.gate({ disabled: false }, () => { refreshed += 1 })
    }
    acceptTerms()
    expect(refreshed).toBe(1)
  })

  it('a disposed scope releases listeners and refuses new ones', () => {
    const scope = createGateScope()
    let refreshed = 0
    scope.gate({ disabled: false }, () => { refreshed += 1 })
    scope.dispose()
    const late = scope.gate({ disabled: false }, () => { refreshed += 1 })
    expect(late.disabled).toBe(true)
    acceptTerms()
    expect(refreshed).toBe(0)
  })
})

describe('busy buttons', () => {
  it('stay disabled while mid-flight when terms state changes', () => {
    acceptTerms()
    const button = { disabled: false }
    gateButton(button)
    setButtonBusy(button, true)
    expect(button.disabled).toBe(true)
    storage.data.clear()
    acceptTerms()
    expect(button.disabled).toBe(true)
    setButtonBusy(button, false)
    expect(button.disabled).toBe(false)
  })
})

describe('stale record with failing setItem', () => {
  it('accepts via the in-memory record when the stored one is an old version', () => {
    storage.data.set(TERMS_KEY, JSON.stringify({ version: '2020-01' }))
    storage.setItem = () => { throw new Error('quota') }
    expect(hasAcceptedTerms()).toBe(false)
    acceptTerms()
    expect(hasAcceptedTerms()).toBe(true)
  })
})
