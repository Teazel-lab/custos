import { BillingApiError, type OwnerAction } from './billing'
import { el, field, input } from './dom'

/** What the page knows and does. Like for emailmanager.ts, the credential stays with the page. */
export interface CodeHost {
  /** The action runner of the page: it holds the terms gate, runs one action at a time and shows what an action throws. */
  act(run: () => Promise<void>): void
  /** Whether the account has an email address. Reads the addresses when they are not known. */
  hasEmail(): Promise<boolean>
  /** Sends the code, and returns the address it went to. */
  send(action: OwnerAction): Promise<string>
  /** Does the action. `code` is null for an account without an email address. */
  run(code: string | null): Promise<void>
}

export interface CodeStep {
  node: HTMLElement
  /** Asks for the code, or does the action at once when the account has no email address. */
  start(): void
  draw(isOff: boolean): void
  reset(): void
}

/** The step between a button and what it does, for the actions that need a code from the mailbox of the owner. */
export function codeStep(action: OwnerAction, label: string, host: CodeHost): CodeStep {
  const button = (text: string, isGhost = false) => el('button', { class: isGhost ? 'button ghost' : 'button', text, attrs: { type: 'button' } })
  let sentTo: string | null = null

  const sent = el('p', { attrs: { role: 'status' } })
  const code = codeInput('6 digit code')
  const confirm = button(label)
  const cancel = button('Cancel', true)
  const node = el('div', { class: 'stack', children: [sent, field('6 digit code', code), el('div', { class: 'row', children: [confirm, cancel] })] })

  const show = (address: string | null) => {
    sentTo = address
    code.value = ''
    node.hidden = address === null
    sent.textContent = address === null ? '' : `We sent a code to ${address}. It works once and expires in 10 minutes. Nothing changes before you enter it.`
  }

  confirm.addEventListener('click', () => host.act(async () => {
    if (sentTo === null) return
    await host.run(sixDigits(code, 'Enter the 6 digits from the email.'))
    show(null)
  }))
  cancel.addEventListener('click', () => show(null))
  code.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !confirm.disabled) confirm.click() })

  show(null)
  return {
    node,
    start: () => host.act(async () => {
      if (!(await host.hasEmail())) {
        try {
          return await host.run(null)
        } catch (err) {
          // An address was added since the page read them.
          if (!(err instanceof BillingApiError) || err.code !== 'email_code_required') throw err
        }
      }
      show(await host.send(action))
      code.focus()
    }),
    draw(isOff) { for (const item of [confirm, cancel]) item.disabled = isOff },
    reset: () => show(null),
  }
}

/** A field for a code from an email. */
export function codeInput(placeholder: string): HTMLInputElement {
  const box = input({ placeholder })
  for (const [name, value] of [['inputmode', 'numeric'], ['autocomplete', 'one-time-code'], ['pattern', '[0-9]*'], ['maxlength', '6'], ['class', 'code-box']] as const) box.setAttribute(name, value)
  return box
}

export function sixDigits(box: HTMLInputElement, message: string): string {
  const value = box.value.replace(/\s+/g, '')
  if (!/^\d{6}$/.test(value)) throw new Error(message)
  return value
}
