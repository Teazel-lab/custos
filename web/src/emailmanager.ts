import { changeAccountEmail, day, pastedKey, removeAccountEmail, sendEmailCodes, type AccountEmail } from './billing'
import { el, field, input } from './dom'

/** What the page knows and does. The credential is asked for at each request and is not kept here. */
export interface EmailHost {
  /** The action runner of the page: it holds the terms gate, runs one action at a time and shows what an action throws. */
  act(run: () => Promise<void>): void
  credential(): string
  /** The address of a sign in with email, or null for an API key. */
  signedInAs(): string | null
  /** `next` takes the place of `email`, or null when it was removed. */
  done(emails: AccountEmail[], email: string, next: string | null): void
}

export interface EmailManager {
  node: HTMLElement
  /** Null while the addresses are not known. */
  draw(emails: AccountEmail[] | null, isOff: boolean): void
  /** Back to the list, with every field empty. */
  reset(): void
}

interface Work { email: string; isRemoval: boolean; /** Set once the codes are sent. */ sent: { codeTo: string; newEmail: string } | null }

/**
 * The email addresses of the account on /billing: change one or remove one, each with a code from a mailbox that is on
 * the account already. The last address goes only with the primary API key, which is then the only way in.
 */
export function emailManager(host: EmailHost): EmailManager {
  const button = (label: string, isGhost = true) => el('button', { class: isGhost ? 'button ghost' : 'button', text: label, attrs: { type: 'button' } })
  const codeBox = (placeholder: string) => {
    const box = input({ placeholder })
    for (const [name, value] of [['inputmode', 'numeric'], ['autocomplete', 'one-time-code'], ['pattern', '[0-9]*'], ['maxlength', '6'], ['class', 'code-box']] as const) box.setAttribute(name, value)
    return box
  }
  let emails: AccountEmail[] | null = null
  let work: Work | null = null
  let isOff = false
  let rowButtons: HTMLButtonElement[] = []

  const list = el('ul', { class: 'contracts' })
  const title = el('h3')
  const about = el('p')
  const newEmail = input({ placeholder: 'new@example.com' })
  for (const [name, value] of [['type', 'email'], ['inputmode', 'email'], ['autocomplete', 'email'], ['autocapitalize', 'none']] as const) newEmail.setAttribute(name, value)
  const newEmailField = field('New email address', newEmail)
  const codeTo = el('select')
  const codeToField = field('Send the code to', codeTo, 'Use another address of the account if you cannot read the mailbox of this one.')
  const send = button('Send code', false)
  const first = el('div', { class: 'stack', children: [newEmailField, codeToField] })
  const sentText = el('p', { attrs: { role: 'status' } })
  const code = codeBox('6 digits')
  const codeLabel = el('span')
  const newCode = codeBox('654321')
  const newCodeLabel = el('span')
  const newCodeField = el('label', { class: 'field', children: [newCodeLabel, newCode] })
  const key = input({ placeholder: 'custos_... (primary key)' })
  key.setAttribute('type', 'password')
  const keyField = field('Your primary API key', key, 'This is the only address of the account, so the primary API key will be the only way in. If you do not have it, press Cancel and rotate the primary key first.')
  const confirm = button('', false)
  const second = el('div', { class: 'stack', children: [sentText, el('label', { class: 'field', children: [codeLabel, code] }), newCodeField, keyField] })
  const cancel = button('Cancel')
  const form = el('div', { class: 'stack', children: [title, about, first, second, el('div', { class: 'row', children: [send, confirm, cancel] })] })

  /** The key is asked for only when it will be the only way in, and this page is not open with it already. */
  const needsKey = () => work !== null && work.isRemoval && emails?.length === 1 && host.signedInAs() !== null

  const drawForm = () => {
    form.hidden = work === null
    list.hidden = work !== null
    for (const item of [...rowButtons, send, confirm, cancel]) item.disabled = isOff
    if (!work) return
    const { email, isRemoval, sent } = work
    title.textContent = isRemoval ? `Remove ${email}` : `Change ${email}`
    about.textContent = isRemoval
      ? 'After this, nobody can sign in to this account with this address. Signing in with it again would create a new, empty account.'
      : 'The new address takes the place of the old one. We send one code to an address you have now, and one to the new address.'
    first.hidden = sent !== null
    newEmailField.hidden = isRemoval
    codeToField.hidden = codeTo.children.length < 2
    send.hidden = sent !== null
    send.textContent = isRemoval ? 'Send code' : 'Send both codes'
    second.hidden = sent === null
    confirm.hidden = sent === null
    confirm.textContent = isRemoval ? 'Remove address' : 'Change address'
    newCodeField.hidden = isRemoval
    keyField.hidden = !needsKey()
    if (!sent) return
    sentText.textContent = `${isRemoval ? `We sent a code to ${sent.codeTo}. It works` : `We sent a code to ${sent.codeTo} and another one to ${sent.newEmail}. Each works`} once and expires in 10 minutes.`
    codeLabel.textContent = `Code sent to ${sent.codeTo}`
    newCodeLabel.textContent = `Code sent to ${sent.newEmail}`
  }

  const reset = () => {
    work = null
    for (const box of [newEmail, code, newCode, key]) box.value = ''
    drawForm()
  }

  const open = (email: string, isRemoval: boolean) => {
    if (isOff || !emails) return
    reset()
    work = { email, isRemoval, sent: null }
    // The API takes the address itself, or one that is on the account at least as long.
    const mine = host.signedInAs()
    const allowed = emails.slice(0, emails.findIndex((item) => item.email === email) + 1).map((item) => item.email)
    codeTo.replaceChildren(...allowed.map((address) => el('option', { text: address, attrs: { value: address } })))
    codeTo.value = mine !== null && allowed.includes(mine) ? mine : email
    drawForm()
  }

  const digits = (box: HTMLInputElement): string => {
    const value = box.value.replace(/\s+/g, '')
    if (!/^\d{6}$/.test(value)) throw new Error('Enter the 6 digits from each email.')
    return value
  }

  send.addEventListener('click', () => host.act(async () => {
    if (!work) return
    const mine = work
    const next = mine.isRemoval ? null : newEmail.value.trim().toLowerCase()
    if (next === '') throw new Error('Enter the new email address first.')
    await sendEmailCodes(host.credential(), { email: mine.email, newEmail: next, codeTo: codeTo.value })
    mine.sent = { codeTo: codeTo.value, newEmail: next ?? '' }
    drawForm()
    code.focus()
  }))

  confirm.addEventListener('click', () => {
    if (!work?.sent) return
    const { email, isRemoval, sent } = work
    const isLast = emails?.length === 1
    const question = isRemoval
      ? `Remove ${email} from this account? Other sign ins made with it end at once.${isLast ? ' It is the only address, so after this only the primary API key opens the account. If you lose that key, nobody can open the account again.' : ''}`
      : `Change ${email} to ${sent.newEmail}? The old address stops working for sign in at once, and other sign ins made with it end.`
    if (!window.confirm(question)) return
    host.act(async () => {
      const credential = host.credential()
      const left = isRemoval
        ? await removeAccountEmail(credential, { email, codeTo: sent.codeTo, code: digits(code), existingKey: needsKey() ? pastedKey(key.value) : null })
        : await changeAccountEmail(credential, { email, codeTo: sent.codeTo, newEmail: sent.newEmail, code: digits(code), newCode: digits(newCode) })
      reset()
      host.done(left, email, isRemoval ? null : sent.newEmail)
    })
  })

  cancel.addEventListener('click', reset)

  let drawn: AccountEmail[] | null | undefined
  return {
    node: el('div', { children: [list, form] }),
    reset,
    draw(next, off) {
      emails = next
      isOff = off
      // Only for a new list, so a repaint keeps the focus.
      if (drawn !== next) {
        drawn = next
        rowButtons = []
        list.replaceChildren(...(next ?? []).map(({ email, addedAt }) => {
          const [change, remove] = [button('Change'), button('Remove')]
          change.setAttribute('aria-label', `Change ${email}`)
          remove.setAttribute('aria-label', `Remove ${email}`)
          change.addEventListener('click', () => open(email, false))
          remove.addEventListener('click', () => open(email, true))
          rowButtons.push(change, remove)
          return el('li', { children: [el('strong', { text: email }), el('span', { class: 'muted', text: addedAt ? `Added ${day(addedAt)}` : '' }), el('div', { class: 'row', children: [change, remove] })] })
        }))
        if (work && !next?.some((item) => item.email === work?.email)) reset()
      }
      drawForm()
    },
  }
}
