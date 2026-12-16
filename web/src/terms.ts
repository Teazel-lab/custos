import { el } from './dom'
import { routeLink } from './router'

export const TERMS_KEY = 'custos_terms_v1'
export const TERMS_VERSION = '2026-12'

type Listener = () => void

const listeners = new Set<Listener>()
/** Used only when localStorage is blocked, so acceptance lasts for this page session. */
let memoryRecord: string | null = null
let storageListening = false

function readRaw(): string | null {
  let stored: string | null = null
  try {
    stored = localStorage.getItem(TERMS_KEY)
  } catch {
    // storage blocked: fall back to memory below
  }
  // An accepted in-memory record wins over a stale stored one, so a failed write cannot trap the user.
  if (memoryRecord !== null && isAcceptedRecord(memoryRecord) && !isAcceptedRecord(stored)) return memoryRecord
  return stored !== null ? stored : memoryRecord
}

/** True only for a stored record whose version equals the current terms version. */
export function isAcceptedRecord(raw: string | null): boolean {
  if (!raw) return false
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return false
    return (parsed as { version?: unknown }).version === TERMS_VERSION
  } catch {
    return false
  }
}

export function hasAcceptedTerms(): boolean {
  return isAcceptedRecord(readRaw())
}

export function acceptTerms(): void {
  const raw = JSON.stringify({ version: TERMS_VERSION, acceptedAt: new Date().toISOString() })
  memoryRecord = raw
  try {
    localStorage.setItem(TERMS_KEY, raw)
  } catch {
    // keep the in-memory record only
  }
  notify()
}

function notify(): void {
  for (const listener of [...listeners]) listener()
}

export function subscribeTerms(listener: Listener): () => void {
  listeners.add(listener)
  if (!storageListening && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    storageListening = true
    window.addEventListener('storage', (event) => {
      if (event.key === null || event.key === TERMS_KEY) notify()
    })
  }
  return () => { listeners.delete(listener) }
}

/** Test helper: forget the in-memory record and all listeners. */
export function resetTermsForTests(): void {
  memoryRecord = null
  listeners.clear()
}

/** The modal shows on every page except the two legal pages, until terms are accepted. */
export function isLegalPath(path: string): boolean {
  return path === '/terms' || path === '/privacy'
}

export function termsModalNeeded(path: string, accepted: boolean): boolean {
  return !accepted && !isLegalPath(path)
}

const busyButtons = new WeakSet<object>()

/** Marks a button as mid-flight so a terms change does not re-enable it; the final state respects it. */
export function setButtonBusy<T extends { disabled: boolean }>(button: T, busy: boolean): void {
  if (busy) busyButtons.add(button)
  else busyButtons.delete(button)
  button.disabled = busy || !hasAcceptedTerms()
}

export function isButtonBusy(button: object): boolean {
  return busyButtons.has(button)
}

/**
 * Keeps a wallet button disabled until terms are accepted. `refresh` lets a page that computes its own
 * disabled state recompute it on acceptance; without it the button is enabled unless it is busy.
 * Returns the unsubscribe function; call it when the button or its page goes away.
 */
export function gateButton<T extends { disabled: boolean }>(button: T, refresh?: () => void): () => void {
  if (!hasAcceptedTerms()) button.disabled = true
  return subscribeTerms(() => {
    if (refresh) refresh()
    else button.disabled = busyButtons.has(button) || !hasAcceptedTerms()
  })
}

export type GateScope = {
  gate: <T extends { disabled: boolean }>(button: T, refresh?: () => void) => T
  /** Drop every subscription made so far (buttons are about to be rebuilt). */
  release: () => void
  /** Release and refuse later subscriptions (the page unmounted). */
  dispose: () => void
}

/** Groups gateButton subscriptions so rebuilt buttons and unmounted pages do not leak listeners. */
export function createGateScope(): GateScope {
  let stops: Array<() => void> = []
  let closed = false
  const release = () => {
    for (const stop of stops) stop()
    stops = []
  }
  return {
    gate(button, refresh) {
      if (closed) {
        if (!hasAcceptedTerms()) button.disabled = true
        return button
      }
      stops.push(gateButton(button, refresh))
      return button
    },
    release,
    dispose() {
      closed = true
      release()
    },
  }
}

let checkboxCount = 0

export type TermsCheckbox = {
  wrapper: HTMLElement
  checkbox: HTMLInputElement
  isChecked: () => boolean
  onChange: (listener: (checked: boolean) => void) => void
}

export function createTermsCheckbox(): TermsCheckbox {
  const id = `terms-check-${++checkboxCount}`
  const checkbox = el('input', { attrs: { type: 'checkbox', id } })
  checkbox.checked = false
  const label = el('label', { attrs: { for: id }, text: 'I agree to the Terms of Use and Privacy Policy' })
  const links = el('span', {
    class: 'muted',
    children: ['(read: ', routeLink('/terms', 'Terms of Use'), ', ', routeLink('/privacy', 'Privacy Policy'), ')'],
  })
  const wrapper = el('div', { class: 'terms-check', children: [checkbox, label, links] })
  return {
    wrapper,
    checkbox,
    isChecked: () => checkbox.checked,
    onChange: (listener) => checkbox.addEventListener('change', () => listener(checkbox.checked)),
  }
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Overlay shown above the page. The page content stays in the DOM (crawlers still read it); it is only
 * made inert while the modal is open. `shell` returns the elements to make inert.
 */
export function createTermsModal(shell: () => HTMLElement[], fallbackFocus: () => HTMLElement | null) {
  let overlay: HTMLElement | null = null
  let returnTo: HTMLElement | null = null
  let inerted: HTMLElement[] = []

  const close = () => {
    if (!overlay) return
    overlay.remove()
    overlay = null
    for (const node of inerted) node.removeAttribute('inert')
    inerted = []
    document.body.classList.remove('terms-open')
    const target = returnTo && returnTo.isConnected ? returnTo : fallbackFocus()
    returnTo = null
    target?.focus({ preventScroll: true })
  }

  const open = () => {
    if (overlay) {
      // Already open (SPA navigation moved focus to the inert outlet): bring focus back into the dialog.
      if (!overlay.contains(document.activeElement)) overlay.querySelector<HTMLElement>('input')?.focus()
      return
    }
    const active = document.activeElement
    returnTo = active instanceof HTMLElement && active !== document.body ? active : null
    const heading = el('h2', { text: 'Before you continue', attrs: { id: 'terms-modal-title' } })
    const check = createTermsCheckbox()
    const proceed = el('button', { class: 'button', text: 'Continue', attrs: { type: 'button' } })
    proceed.disabled = true
    check.onChange((checked) => { proceed.disabled = !checked })
    proceed.addEventListener('click', () => {
      if (check.isChecked()) acceptTerms()
    })
    const dialog = el('div', {
      class: 'terms-dialog panel stack',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'terms-modal-title', 'aria-describedby': 'terms-modal-desc', tabindex: '-1' },
      children: [
        heading,
        el('p', { attrs: { id: 'terms-modal-desc' }, text: 'Using Custos means you agree to the Terms of Use and the Privacy Policy. You can read both first; the links open the full text.' }),
        check.wrapper,
        proceed,
      ],
    })
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        return
      }
      if (event.key !== 'Tab') return
      const items = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)]
      if (items.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const current = document.activeElement
      if (event.shiftKey && (current === first || current === dialog)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && current === last) {
        event.preventDefault()
        first.focus()
      }
    })
    overlay = el('div', { class: 'terms-overlay', children: [dialog] })
    inerted = shell()
    for (const node of inerted) node.setAttribute('inert', '')
    document.body.classList.add('terms-open')
    document.body.append(overlay)
    check.checkbox.focus()
  }

  return {
    /** Show or hide the modal for the current path. */
    evaluate(path: string): void {
      if (termsModalNeeded(path, hasAcceptedTerms())) open()
      else close()
    },
  }
}
