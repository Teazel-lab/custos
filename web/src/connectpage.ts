import { fetchAccount, logout, number, pastedKey, type AccountView } from './billing'
import {
  approveApp, cancelUrl, CONNECT_ALLOWS, CONNECT_EMPTY, CONNECT_ENDS, CONNECT_INTRO, CONNECT_MEMORY, CONNECT_NEVER, confirmApp, destination, parseRequest,
  type ConfirmedApp, type ConnectRequest,
} from './connect'
import { el, field, input } from './dom'
import { routeLink } from './router'
import { EMAIL_INTRO, emailForm } from './signin'
import { MCP_REMOTE_URL } from './snippets'
import { createGateScope, hasAcceptedTerms } from './terms'

/** A web session or an API key, with what the page shows about it. It lives in this page only and is never stored. */
interface Credential { token: string; email: string | null; account: AccountView }

/**
 * /connect, the authorization page of the Custos OAuth server. Approve and Cancel are the only ways out to the app, and
 * both need a ConfirmedApp, which exists only after the API confirmed the return address.
 */
export function renderConnect(root: HTMLElement): () => void {
  const gates = createGateScope()
  let app: ConfirmedApp | null = null
  let credential: Credential | null = null
  let isWorking = false
  /** The user is on the way back to the app. */
  let isDone = false
  let isClosed = false

  const button = (label: string, isGhost = false) => el('button', { class: isGhost ? 'button ghost' : 'button', text: label, attrs: { type: 'button' } })
  const facts = (rows: [string, string][]) =>
    el('dl', { class: 'billing-facts', children: rows.flatMap(([name, value]) => [el('dt', { text: name }), el('dd', { text: value })]) })
  const list = (items: readonly string[]) => el('ul', { children: items.map((item) => el('li', { text: item })) })
  const section = (title: string, children: HTMLElement[]) => el('section', { class: 'panel stack', children: [el('h2', { text: title }), ...children] })
  const page = (children: HTMLElement[]) => root.append(el('div', {
    class: 'billing connect',
    children: [el('section', { class: 'page-head', children: [el('h1', { text: 'Connect an app' }), el('p', { text: CONNECT_INTRO })] }), ...children],
  }))
  const dispose = () => {
    isClosed = true
    forget()
    gates.dispose()
  }

  let request: ConnectRequest | null = null
  let problem = ''
  try {
    request = parseRequest(location.search)
  } catch (err) {
    problem = messageOf(err)
  }
  if (!request) {
    page([problem
      ? section('This link does not work', [el('p', { class: 'error', attrs: { role: 'alert' }, text: problem })])
      : section('Start in your app', [el('p', { text: CONNECT_EMPTY }), el('pre', { text: MCP_REMOTE_URL }), el('p', { children: ['Read more in the ', routeLink('/docs', 'Docs'), '.'] })])])
    return dispose
  }

  const appFacts = el('div', { class: 'stack' })
  const status = el('div', { attrs: { 'aria-live': 'polite' } })
  const reload = button('Try again', true)

  const email = emailForm((run) => void act(run), (session) => { credential = { token: session.token, email: session.email, account: session.account } })
  const keyBox = input({ placeholder: 'custos_...' })
  keyBox.setAttribute('type', 'password')
  const useKey = button('Use this key', true)
  const signedOut = el('div', {
    class: 'stack',
    children: [
      el('h3', { text: 'With your email' }), el('p', { text: EMAIL_INTRO }), email.node,
      el('h3', { text: 'Or with an API key' }), field('Primary API key', keyBox, 'Never paste a wallet key or a seed phrase here.'), el('div', { class: 'row', children: [useKey] }),
    ],
  })
  const accountFacts = el('div')
  const switchAccount = button('Use another account', true)
  const signedIn = el('div', { class: 'stack', children: [accountFacts, el('div', { class: 'row', children: [switchAccount] })] })

  const approve = button('Approve')
  const cancel = button('Cancel', true)
  const hint = el('p', { class: 'muted' })

  const say = (tone: 'error' | 'muted', message: string) => status.replaceChildren(el('p', { class: tone, text: message }))

  function draw(): void {
    const isOff = isWorking || isDone || !hasAcceptedTerms()
    signedOut.hidden = credential !== null
    signedIn.hidden = credential === null
    if (credential) {
      const { account, email: address } = credential
      accountFacts.replaceChildren(facts([['Signed in', address ?? 'With an API key'], ['Account id', account.accountId], ['Checks left', number(account.totalChecks)]]))
    }
    email.setDisabled(isOff)
    for (const item of [useKey, switchAccount, reload]) item.disabled = isOff
    reload.hidden = app !== null
    approve.disabled = isOff || !app || !credential
    cancel.disabled = isOff || !app
    hint.textContent = !hasAcceptedTerms() ? 'Accept the Terms of Use and the Privacy Policy to continue.' : !app ? 'Waiting for the details of the app.' : !credential ? 'Sign in first, then approve.' : ''
    hint.hidden = hint.textContent === ''
  }

  async function act(run: () => Promise<void>): Promise<void> {
    if (isWorking || isDone || !hasAcceptedTerms()) return
    isWorking = true
    status.replaceChildren()
    draw()
    try {
      await run()
    } catch (err) {
      say('error', messageOf(err))
    } finally {
      isWorking = false
      // An answer that comes after the user left must not leave a sign in behind.
      if (isClosed) forget()
      draw()
    }
  }

  /** The app has its own access, so the sign in of this page is of no use to anybody after it. */
  function forget(): void {
    if (credential?.email) void logout(credential.token, true).catch(() => {})
    credential = null
  }

  /** Public details, so they show before the terms are accepted. */
  async function load(): Promise<void> {
    appFacts.replaceChildren(el('p', { class: 'muted', text: 'Loading the details of the app.' }))
    try {
      app = await confirmApp(request!)
      appFacts.replaceChildren(
        facts([['App', app.name], ['Returns to', destination(app)]]),
        el('p', { class: 'muted', text: 'The app chose this name itself, and Custos has not verified it. Approve only if you started this from the app just now, and the address is the one you expect.' }),
      )
    } catch (err) {
      appFacts.replaceChildren(el('p', { class: 'error', attrs: { role: 'alert' }, text: messageOf(err) }))
    }
    draw()
  }

  useKey.addEventListener('click', () => void act(async () => {
    const token = pastedKey(keyBox.value)
    const account = await fetchAccount(token)
    if (!account.primary) throw new Error('This is an extra API key. Only the primary key, the one from when the account was created, can connect an app.')
    credential = { token, email: null, account }
    keyBox.value = ''
  }))
  switchAccount.addEventListener('click', () => {
    if (isWorking || isDone) return
    forget()
    draw()
  })
  reload.addEventListener('click', () => void act(load))
  approve.addEventListener('click', () => void act(async () => {
    if (!app || !credential) return
    const url = await approveApp(app, credential.token)
    if (isClosed) return
    leave(url, `Approved. Taking you back to ${app.name}.`)
  }))
  cancel.addEventListener('click', () => void act(async () => {
    if (app) leave(cancelUrl(app), `Cancelled. Taking you back to ${app.name}.`)
  }))

  function leave(url: string, message: string): void {
    isDone = true
    forget()
    say('muted', message)
    location.assign(url)
  }

  page([
    section('The app', [appFacts, el('div', { class: 'row', children: [reload] })]),
    section('What it gets', [el('p', { text: 'If you approve, the app can:' }), list(CONNECT_ALLOWS), el('p', { text: 'It never gets:' }), list(CONNECT_NEVER), el('p', { class: 'muted', text: CONNECT_ENDS })]),
    section('Your account', [signedOut, signedIn, el('p', { class: 'muted', text: CONNECT_MEMORY })]),
    section('Your decision', [hint, el('div', { class: 'row connect-actions', children: [approve, cancel] }), status]),
  ])
  gates.gate(approve, draw)
  draw()
  void load()
  return dispose
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : 'Something went wrong. Try again.')
