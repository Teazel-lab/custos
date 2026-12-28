import { pastedKey, startEmailSignIn, verifyEmailCode, type EmailSession } from './billing'
import { el, field, input } from './dom'

export const EMAIL_INTRO = 'We email you a 6 digit code. There is no password. The first sign in with an address creates a free account with 25 checks each month.'

export interface EmailForm {
  node: HTMLElement
  /** The page decides: off while something is running, and before the terms are accepted. */
  setDisabled(isOff: boolean): void
  /** Back to the first step, with every field empty. */
  reset(): void
}

/**
 * Sign in with a 6 digit code, for /billing and /connect. `act` is the action runner of the page: it holds the terms
 * gate, runs one action at a time and shows what an action throws. The session goes to `signedIn` and is not kept here.
 */
export function emailForm(act: (run: () => Promise<void>) => void, signedIn: (session: EmailSession) => void): EmailForm {
  const button = (label: string, isGhost = false) => el('button', { class: isGhost ? 'button ghost' : 'button', text: label, attrs: { type: 'button' } })
  let sentTo: string | null = null

  const email = input({ placeholder: 'you@example.com' })
  for (const [name, value] of [['type', 'email'], ['inputmode', 'email'], ['autocomplete', 'email'], ['autocapitalize', 'none']] as const) email.setAttribute(name, value)
  const send = button('Email me a code')

  const code = input({ placeholder: '123456' })
  for (const [name, value] of [['inputmode', 'numeric'], ['autocomplete', 'one-time-code'], ['pattern', '[0-9]*'], ['maxlength', '6'], ['class', 'code-box']] as const) code.setAttribute(name, value)
  const existing = input({ placeholder: 'custos_... (optional)' })
  existing.setAttribute('type', 'password')
  const verify = button('Sign in')
  const again = button('Send a new code', true)
  const change = button('Use another address', true)
  const sent = el('p', { attrs: { role: 'status' } })

  const first = el('div', { class: 'stack', children: [field('Email address', email), el('div', { class: 'row', children: [send] })] })
  const second = el('div', {
    class: 'stack',
    children: [
      sent,
      field('6 digit code', code),
      el('details', {
        children: [
          el('summary', { text: 'Link an account you already have' }),
          field('Primary API key of that account', existing, 'Optional. Your address is linked to the account of this key, so the next sign in needs no key.'),
        ],
      }),
      el('div', { class: 'row', children: [verify, again, change] }),
    ],
  })

  const draw = () => {
    first.hidden = sentTo !== null
    second.hidden = sentTo === null
    sent.textContent = sentTo === null ? '' : `We sent a code to ${sentTo}. It works once and expires in 10 minutes. Check your spam folder if it does not arrive.`
  }
  const reset = () => {
    sentTo = null
    for (const box of [email, code, existing]) box.value = ''
    draw()
  }
  const request = (address: string) => act(async () => {
    if (!address) throw new Error('Enter your email address first.')
    await startEmailSignIn(address)
    sentTo = address
    code.value = ''
    draw()
    code.focus()
  })

  send.addEventListener('click', () => request(email.value.trim()))
  again.addEventListener('click', () => request(sentTo ?? ''))
  change.addEventListener('click', reset)
  verify.addEventListener('click', () => act(async () => {
    if (sentTo === null) return
    const digits = code.value.replace(/\s+/g, '')
    if (!/^\d{6}$/.test(digits)) throw new Error('Enter the 6 digits from the email.')
    const session = await verifyEmailCode(sentTo, digits, existing.value.trim() ? pastedKey(existing.value) : null)
    reset()
    signedIn(session)
  }))
  for (const [box, target] of [[email, send], [code, verify]] as const) {
    box.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !target.disabled) target.click() })
  }

  draw()
  return { node: el('div', { children: [first, second] }), setDisabled(isOff) { for (const item of [send, verify, again, change]) item.disabled = isOff }, reset }
}
