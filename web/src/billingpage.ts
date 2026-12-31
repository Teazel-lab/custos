import type { Address } from 'viem'
import {
  APPS_INTRO, BASE_CHAIN_ID, BASE_NETWORK, BILLING_INTRO, checksText, createAccount, createKey, createPayments, day, DEPOSIT_INTRO, depositMicros, disconnectApps, dollars, EMAILS_INTRO, fetchAccount, fetchEmails, fetchKeys,
  fetchPlans, KEY_MEMORY_NOTE, LEAK_NOTE, logout, NO_EMAIL_NOTE, NO_GAS_NOTE, NO_KEYS_NOTE, number, PAY_TO, pastedKey, PLANS_INTRO, readUsdc, revokeKey, ROTATE_NOTE, rotateKey, SIGN_OUT_ALL_INTRO,
  signOutEverywhere, TERMS_CHECK_NOTE, txUrl, USDC_BASE, usdcText,
  type AccountEmail, type AccountView, type CreatedKey, type KeyView, type Outcome, type PlanView, type Signer, type Step,
} from './billing'
import { el, externalLink, field, input } from './dom'
import { emailManager } from './emailmanager'
import { connectButton } from './pages'
import { routeLink } from './router'
import { EMAIL_INTRO, emailForm } from './signin'
import { createGateScope, hasAcceptedTerms } from './terms'
import {
  browserWallet, discoveredProviders, refreshWallet, signTypedData, startDiscovery, subscribeDiscovery, subscribeWallet, switchNetwork, walletError, walletState,
} from './wallet'

const QUICK_AMOUNTS = [1, 5, 10, 25]

type Tone = 'muted' | 'error' | 'safe' | 'warn'
interface Note { tone: Tone; text: string; txHash?: string | null }
type Slot = 'account' | 'wallet' | 'deposit' | 'plan' | 'keys' | 'emails' | 'apps' | 'everywhere'

interface Session {
  /** What the requests carry: an API key, or the token of a sign in with email. */
  key: string | null
  /** Set for a sign in with email. */
  email: string | null
  /** When that sign in ends. */
  expiresAt: string | null
  /** The key was made on this page and its owner has not said that it is saved. */
  isUnsaved: boolean
  account: AccountView | null
  /** The email addresses of the account. Null while they are not read, and for an extra key. */
  emails: AccountEmail[] | null
  /** Keys that were made or rotated on this page. Shown until the user hides them. */
  created: CreatedKey[]
  plans: PlanView[] | null
  usdc: { account: Address; micros: bigint } | null
  /** One user action at a time, so nothing is created or paid twice. */
  isWorking: boolean
  notes: Partial<Record<Slot, Note>>
}

const emptySession = (): Session => ({ key: null, email: null, expiresAt: null, isUnsaved: false, account: null, emails: null, created: [], plans: null, usdc: null, isWorking: false, notes: {} })

/**
 * Lives as long as the tab, so a visit to another page of the site does not lose the key, the sign in or a payment that is being
 * confirmed. It is memory only: nothing of it is written to localStorage, sessionStorage, a cookie or a URL.
 */
let session = emptySession()
let payments = createPayments(walletSigner(), hasAcceptedTerms)
/** Draws the page that is open now. An answer can arrive after the user has left the page or come back to it. */
let paint = () => {}
let isGuarded = false

/** Test helper: a new tab. */
export function resetBillingForTests(): void {
  session = emptySession()
  payments = createPayments(walletSigner(), hasAcceptedTerms)
  paint = () => {}
}

function walletSigner(): Signer {
  return {
    async prepare(micros) {
      await refreshWallet()
      const { provider, account } = walletState()
      if (!provider || !account) throw new Error('Connect a browser wallet first.')
      if (walletState().chainId !== BASE_CHAIN_ID) await switchNetwork(provider, BASE_CHAIN_ID)
      if (walletState().chainId !== BASE_CHAIN_ID || walletState().account !== account) throw new Error('Switch the wallet to Base, then try again. Nothing was signed.')
      // When the wallet cannot tell, Custos and Coinbase CDP check the balance before anything is charged.
      const balance = await readUsdc(provider, account).catch(() => null)
      if (balance === null) return account
      session.usdc = { account, micros: balance }
      if (balance < BigInt(micros)) throw new Error(`This wallet has ${usdcText(balance)} on Base, and this payment needs ${dollars(micros)}. Nothing was signed.`)
      return account
    },
    sign(account, typedData) {
      const { provider } = walletState()
      if (!provider) throw new Error('Connect a browser wallet first.')
      return signTypedData(provider, account, typedData)
    },
  }
}

const say = (slot: Slot, tone: Tone, text: string, txHash?: string | null) => { session.notes[slot] = { tone, text, txHash } }
const messageOf = (err: unknown): string => walletError(err).replace('Nothing was sent.', 'Nothing was signed or charged.')

async function act(slot: Slot, run: () => Promise<void>): Promise<void> {
  if (session.isWorking || !hasAcceptedTerms()) return
  const mine = session
  session.isWorking = true
  delete session.notes[slot]
  paint()
  try {
    await run()
  } catch (err) {
    say(slot, 'error', messageOf(err))
  } finally {
    mine.isWorking = false
    paint()
  }
}

/** Reads the account again. A failure here must not hide the result of what came before it. */
async function reloadAccount(): Promise<void> {
  const { key } = session
  if (!key) return
  const account = await fetchAccount(key)
  if (session.key === key) session.account = account
}

/** For the owner only. The page works without the list, so a failure shows as a note in its section. */
async function reloadEmails(): Promise<void> {
  const mine = session
  const { key } = mine
  if (!key || !mine.account?.primary) return
  try {
    const emails = await fetchEmails(key)
    if (session === mine && mine.key === key) mine.emails = emails
  } catch (err) {
    if (session === mine && mine.key === key) say('emails', 'error', messageOf(err))
  }
  paint()
}

async function reloadUsdc(): Promise<void> {
  const { provider, account, chainId } = walletState()
  if (!provider || !account || chainId !== BASE_CHAIN_ID) return
  const micros = await readUsdc(provider, account)
  if (walletState().account === account) session.usdc = { account, micros }
}

const quietly = (work: Promise<void>): Promise<void> => work.catch(() => {})

const STEPS: Record<Step, string> = {
  wallet: 'Checking the wallet and its USDC balance on Base.',
  terms: 'Getting the payment terms and comparing them.',
  sign: 'Confirm the signature in your wallet. If no window opens, open the wallet yourself.',
  settle: 'Payment sent. Waiting for Base to confirm it. Keep this page open.',
}

function payment(slot: 'deposit' | 'plan', run: (onStep: (step: Step) => void) => Promise<Outcome>): Promise<void> {
  return act(slot, async () => {
    const outcome = await run((step) => {
      say(slot, 'muted', STEPS[step])
      paint()
    })
    if (outcome.state === 'paid') {
      const { order, checks, txHash } = outcome
      const added = checks === null ? 'Your checks were added.' : `${number(checks)} checks were added.`
      say(slot, 'safe', `Payment confirmed. ${order.kind === 'plan' ? `The ${order.plan.name} plan is active. ` : ''}${added}`, txHash)
    } else {
      say(slot, outcome.state === 'refused' ? 'error' : 'warn', outcome.message)
      if (outcome.state === 'open' && session.account) session.account = { ...session.account, openDeposit: outcome.openDeposit }
    }
    paint()
    await Promise.all([quietly(reloadAccount()), quietly(reloadUsdc())])
  })
}

/** Why no payment can start now, or null. The page shows it next to the pay buttons. */
export function paymentHold(): string | null {
  if (!hasAcceptedTerms()) return 'Accept the Terms of Use and the Privacy Policy to continue.'
  if (!session.key) return 'Create an account, sign in with email or load your API key first.'
  if (session.isUnsaved) return 'Save your new API key first, then press "I saved this key". Without the key, nobody can reach what you pay for.'
  if (payments.pending() || session.account?.openDeposit) return 'An earlier payment is still being confirmed. Do not sign a new one yet.'
  if (!session.account) return 'Your account is not loaded yet. Press "Refresh account".'
  if (!session.account.primary) return 'This is an extra API key. Only the primary key, the one from when the account was created, can pay.'
  if (!walletState().account) return 'Connect a browser wallet first.'
  return null
}

const rateText = (plan: PlanView): string => `${number(plan.checksPerMinute)} checks a minute per ${plan.perAccount ? 'account' : 'IP address'}`

function currentRate(account: AccountView): string {
  if (!account.plan) return '60 checks a minute per IP address'
  const plan = session.plans?.find((item) => item.id === account.plan?.id)
  return plan ? rateText(plan) : 'Load the plans below to see it'
}

const planName = (id: string): string => session.plans?.find((plan) => plan.id === id)?.name ?? id

function accountFacts(account: AccountView): HTMLElement {
  const { plan } = account
  const rows: [string, string][] = [
    ['Checks left', number(account.totalChecks)],
    ['Free checks this month', `${number(account.freeRemaining)} of ${number(account.freeLimit)}, back to ${number(account.freeLimit)} on ${day(account.freeResetsAt)}`],
    ['Prepaid checks', `${number(account.prepaidChecks)} ($${account.prepaidUsd})`],
    ['Plan', plan ? `${planName(plan.id)}, ${number(plan.checksRemaining)} checks left, ends ${day(plan.expiresAt)}` : 'No active plan'],
    ['Rate limit', currentRate(account)],
    ['API keys allowed', number(account.maxKeys)],
    ['Account id', account.accountId],
  ]
  return el('dl', { class: 'billing-facts', children: rows.flatMap(([name, value]) => [el('dt', { text: name }), el('dd', { text: value })]) })
}

function button(label: string, ghost = false): HTMLButtonElement {
  return el('button', { class: ghost ? 'button ghost' : 'button', text: label, attrs: { type: 'button' } })
}

/** A secret with its copy button. The text stays selectable for browsers that refuse the clipboard. */
function secret(label: string, value: string, extra: HTMLElement[] = []): HTMLElement {
  const copy = button('Copy key')
  const done = el('span', { class: 'muted', attrs: { role: 'status' } })
  copy.addEventListener('click', () => {
    void (async () => navigator.clipboard.writeText(value))().then(
      () => { done.textContent = 'Copied.' },
      () => { done.textContent = 'Your browser did not allow the copy. Select the key and copy it yourself.' },
    )
  })
  return el('div', {
    class: 'callout warn stack',
    children: [
      el('strong', { text: label }),
      el('code', { class: 'billing-secret', text: value }),
      el('p', { text: 'Save this key now, it is only shown once.' }),
      el('div', { class: 'row', children: [copy, ...extra, done] }),
    ],
  })
}

function drawNote(slot: HTMLElement, note: Note | undefined): void {
  slot.replaceChildren()
  if (!note) return
  const boxed = note.tone === 'safe' || note.tone === 'warn'
  const line = el('p', { class: boxed ? '' : note.tone, text: note.text })
  const link = note.txHash ? [externalLink(txUrl(note.txHash), 'View the transaction on BaseScan')] : []
  slot.append(boxed ? el('div', { class: `callout ${note.tone}`, children: [line, ...link] }) : line)
}

/** Runs `draw` only when `value` is not the one of last time, so a repaint keeps the focus and the text selection. */
function onChange<T>(draw: (value: T) => void): (value: T) => void {
  let last: { value: T } | null = null
  return (value) => {
    if (last && last.value === value) return
    last = { value }
    draw(value)
  }
}

/** Asks before the tab closes while a key is not saved or a payment has no clear answer. */
function guardUnload(): void {
  if (isGuarded || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  isGuarded = true
  window.addEventListener('beforeunload', (event) => {
    if (session.isUnsaved || session.created.length > 0 || payments.busy() || payments.pending()) event.preventDefault()
  })
}

export function renderBilling(root: HTMLElement): () => void {
  const gates = createGateScope()
  const connectGates = createGateScope()
  const live = () => el('div', { attrs: { 'aria-live': 'polite' } })
  const slots: Record<Slot, HTMLElement> = { account: live(), wallet: live(), deposit: live(), plan: live(), keys: live(), emails: live(), apps: live(), everywhere: live() }

  const drawSlots = (Object.keys(slots) as Slot[]).map((slot) => [slot, onChange((note: Note | undefined) => drawNote(slots[slot], note))] as const)

  // Account
  const create = button('Create Free Account')
  const keyBox = input({ placeholder: 'custos_...' })
  keyBox.setAttribute('type', 'password')
  const loadKey = button('Load account', true)
  const email = emailForm((run) => void act('account', run), ({ token, email: address, expiresAt, account }) => {
    // The same object, because the running action still holds it.
    Object.assign(session, { key: token, email: address, expiresAt, account })
    void reloadEmails()
  })
  const signedOut = el('div', {
    class: 'stack',
    children: [
      el('h3', { text: 'Sign in with email' }),
      el('p', { text: EMAIL_INTRO }),
      email.node,
      el('h3', { text: 'Or create an account without email' }),
      el('p', { text: 'A free account has 25 checks each month. It needs no email address and no wallet.' }),
      el('div', { class: 'row', children: [create] }),
      el('h3', { text: 'Or use an API key' }),
      field('Already have an API key?', keyBox, KEY_MEMORY_NOTE),
      el('div', { class: 'row', children: [loadKey] }),
    ],
  })
  const newKeySlot = el('div')
  const saved = button('I saved this key', true)
  const who = el('p')
  const facts = el('div')
  const openNote = el('p', { class: 'callout warn' })
  const reminder = el('p', { class: 'callout' })
  const refresh = button('Refresh account', true)
  const signOut = button('Sign out and clear key', true)
  const signedIn = el('div', { class: 'stack', children: [who, newKeySlot, openNote, reminder, facts, el('p', { class: 'muted', text: KEY_MEMORY_NOTE }), el('div', { class: 'row', children: [refresh, signOut] })] })

  // Wallet
  const connectSlot = el('div', { class: 'row' })
  const connectError = el('p', { class: 'error', attrs: { role: 'status' } })
  const walletFacts = el('div')
  const toBase = button('Switch to Base', true)
  const readBalance = button('Refresh balance', true)
  const walletRow = el('div', { class: 'row', children: [toBase, readBalance] })

  // Prepaid checks
  const amount = input({ value: '1' })
  amount.setAttribute('inputmode', 'decimal')
  const amountHint = el('small', { attrs: { 'aria-live': 'polite' } })
  const quick = QUICK_AMOUNTS.map((dollarsEach) => {
    const pick = button(`$${dollarsEach}`, true)
    pick.addEventListener('click', () => {
      amount.value = String(dollarsEach)
      paint()
    })
    return pick
  })
  const deposit = button('Deposit')
  const depositHold = el('p', { class: 'muted' })
  const resendDeposit = button('Check payment status')

  // Plans
  const planGrid = el('div', { class: 'grid-3' })
  const planHold = el('p', { class: 'muted' })
  const resendPlan = button('Check payment status')
  const loadPlans = button('Load plans', true)
  let subscribeButtons: HTMLButtonElement[] = []

  // API keys
  const keysNote = el('p', { class: 'muted' })
  const disconnect = button('Disconnect all apps', true)
  const createdSlot = el('div', { class: 'stack' })
  const keyList = el('ul', { class: 'contracts' })
  const keyName = input({ placeholder: 'agent 1' })
  const addKey = button('Create key')
  const addForm = el('div', { class: 'stack', children: [field('Name of the new key', keyName, '1 to 40 letters, digits, spaces, dots or underscores. Do not put personal information in it.'), el('div', { class: 'row', children: [addKey] })] })
  let keyButtons: HTMLButtonElement[] = []
  const rotateNote = el('p', { text: ROTATE_NOTE })
  const leakNote = el('p', { class: 'muted', text: LEAK_NOTE })

  // Email addresses
  const emailsNote = el('p', { class: 'muted' })
  const emails = emailManager({
    act: (run) => void act('emails', run),
    credential: () => session.key!,
    signedInAs: () => session.email,
    done(left, address, next) {
      session.emails = left
      if (next !== null && session.email === address) session.email = next
      say('emails', 'safe', next !== null
        ? `The address is changed. Sign in with ${next} from now on.`
        : left.length > 0 ? `${address} is removed.` : `${address} is removed. Only the primary API key opens this account now, so keep it safe.`)
    },
  })

  // Every sign in
  const endAll = button('Sign out everywhere', true)

  const drawNewKey = onChange((key: string | null) => {
    newKeySlot.replaceChildren(...(key ? [secret('Your new API key', key, [saved])] : []))
  })
  const drawFacts = (account: AccountView | null) => facts.replaceChildren(...(account ? [accountFacts(account)] : []))

  const drawPlans = onChange((plans: PlanView[] | null) => {
    subscribeButtons = []
    planGrid.replaceChildren(...(plans ?? []).map((plan) => {
      const subscribe = button(`Subscribe to ${plan.name}`)
      subscribe.addEventListener('click', () => {
        if (paymentHold() === null) void payment('plan', (onStep) => payments.pay({ kind: 'plan', plan }, session.key!, onStep))
      })
      subscribeButtons.push(subscribe)
      return el('article', {
        class: 'panel stack billing-plan',
        children: [
          el('h3', { text: plan.name }),
          el('p', { class: 'stat-value', text: dollars(plan.priceMicros) }),
          el('p', { class: 'muted', text: `Paid once for ${plan.periodDays} days` }),
          el('p', { text: plan.description }),
          el('ul', {
            children: [
              el('li', { text: `${number(plan.checks)} checks` }),
              el('li', { text: plan.maxKeys === 1 ? '1 API key' : `Up to ${number(plan.maxKeys)} API keys` }),
              el('li', { text: rateText(plan) }),
            ],
          }),
          subscribe,
        ],
      })
    }))
  })

  const drawKeys = onChange((keys: KeyView[] | null) => {
    keyButtons = []
    keyList.replaceChildren(...(keys ?? []).map((item) => {
      const facts = [el('strong', { text: item.name }), el('span', { class: `pill ${item.status === 'active' ? 'safe' : 'warn'}`, text: item.status })]
      if (item.createdAt) facts.push(el('span', { class: 'muted', text: `Created ${day(item.createdAt)}` }))
      const rotate = button('Rotate', true)
      rotate.setAttribute('aria-label', `Rotate ${item.name}`)
      rotate.addEventListener('click', () => rotateAfterQuestion(item))
      keyButtons.push(rotate)
      if (item.primary) return el('li', { children: [...facts, rotate] })
      const revoke = button('Revoke', true)
      revoke.setAttribute('aria-label', `Revoke ${item.name}`)
      revoke.addEventListener('click', () => {
        if (!window.confirm(`Revoke the key "${item.name}"? It stops working at once, and this cannot be undone.`)) return
        void act('keys', async () => {
          await revokeKey(session.key!, item.id)
          say('keys', 'safe', `The key "${item.name}" is revoked.`)
          await reloadKeys()
        })
      })
      keyButtons.push(revoke)
      return el('li', { children: [...facts, el('div', { class: 'row', children: [rotate, revoke] })] })
    }))
  })

  const drawCreated = onChange((created: Session['created']) => {
    createdSlot.replaceChildren(...created.map((item) => {
      const hide = button('I saved this key', true)
      hide.addEventListener('click', () => {
        session.created = session.created.filter((other) => other !== item)
        paint()
      })
      return secret(`New key: ${item.name}`, item.apiKey, [hide])
    }))
  })

  const drawConnect = () => {
    connectGates.release()
    connectSlot.replaceChildren()
    const found = discoveredProviders()
    const injected = browserWallet()
    if (found.length === 0 && !injected) {
      connectSlot.append(el('p', { text: 'No browser wallet was found. Install MetaMask, Rabby, Phantom or Coinbase Wallet in this browser, then reload.' }))
      return
    }
    const options = found.length > 0 ? found.map((item) => ({ name: item.info.name, provider: item.provider })) : [{ name: 'Browser wallet', provider: injected! }]
    for (const { name, provider } of options) connectSlot.append(connectButton(name, provider, connectError, () => {}, connectGates))
  }

  const drawWallet = () => {
    const { account, chainId, name } = walletState()
    const onBase = chainId === BASE_CHAIN_ID
    walletRow.hidden = !account
    toBase.hidden = onBase
    readBalance.hidden = !onBase
    if (!account) {
      walletFacts.replaceChildren()
      return
    }
    const usdc = session.usdc?.account === account && onBase ? usdcText(session.usdc.micros) : onBase ? 'Not read yet' : 'Switch to Base to see it'
    const rows: [string, string][] = [['Wallet', name || 'Browser wallet'], ['Address', account], ['Network', onBase ? 'Base' : 'Another network'], ['USDC on Base', usdc]]
    walletFacts.replaceChildren(el('dl', { class: 'billing-facts', children: rows.flatMap(([label, value]) => [el('dt', { text: label }), el('dd', { text: value })]) }))
  }

  /** What the amount field holds, in micro USD, or null when it is not a deposit the API takes. */
  const chosenAmount = (): number | null => {
    try {
      const micros = depositMicros(amount.value)
      amountHint.textContent = checksText(micros)
      amountHint.className = ''
      deposit.textContent = `Deposit ${dollars(micros)}`
      return micros
    } catch (err) {
      amountHint.textContent = messageOf(err)
      amountHint.className = 'error'
      deposit.textContent = 'Deposit'
      return null
    }
  }

  const draw = () => {
    const { account, key, notes, plans } = session
    const busy = session.isWorking || !hasAcceptedTerms()
    const hold = paymentHold()
    const pending = payments.pending()

    signedOut.hidden = key !== null
    signedIn.hidden = key === null
    who.hidden = session.email === null
    who.textContent = session.email === null ? '' : `Signed in as ${session.email}. The sign in ends on ${day(session.expiresAt ?? '')}.`
    signOut.textContent = session.email === null ? 'Sign out and clear key' : 'Sign out'
    drawNewKey(session.isUnsaved ? key : null)
    drawFacts(account)
    openNote.hidden = !account?.openDeposit
    openNote.textContent = account?.openDeposit?.message ?? ''
    reminder.hidden = !account?.reminder
    reminder.textContent = account?.reminder ?? ''

    drawWallet()

    const micros = chosenAmount()
    deposit.disabled = busy || hold !== null || micros === null
    for (const text of [depositHold, planHold]) {
      text.hidden = hold === null
      text.textContent = hold ?? ''
    }
    resendDeposit.hidden = pending?.order.kind !== 'deposit'
    resendPlan.hidden = pending?.order.kind !== 'plan'

    drawPlans(plans)
    loadPlans.hidden = plans !== null
    for (const item of subscribeButtons) item.disabled = busy || hold !== null

    const isOwner = account !== null && account.primary
    const isFull = account !== null && account.keys.length >= account.maxKeys
    drawKeys(isOwner ? account.keys : null)
    drawCreated(session.created)
    addForm.hidden = !isOwner || account.maxKeys <= 1
    addKey.disabled = busy || isFull
    keysNote.textContent = !account
      ? 'Create an account or load a key to see its API keys.'
      : !isOwner
        ? 'This is an extra API key. Only the primary key can list, add or revoke keys.'
        : account.maxKeys <= 1
          ? `Your account allows 1 API key. ${moreKeysText(plans)}`
          : `${number(account.keys.length)} of ${number(account.maxKeys)} API keys in use, with the primary key counted. All keys share the checks of the account.${isFull ? ' Revoke one to add another.' : ''}`
    if (isOwner && session.email !== null) keysNote.textContent += ' A key is shown once, when it is made, so this page cannot show the primary key again. Rotate it to get a new one. An app that supports MCP sign in needs no key.'

    rotateNote.hidden = !isOwner
    leakNote.hidden = !isOwner
    emailsNote.hidden = isOwner && session.emails !== null && session.emails.length > 0
    emailsNote.textContent = !account
      ? 'Create an account or load a key to see its email addresses.'
      : !isOwner
        ? 'This is an extra API key. Only the primary key can see or change the email addresses.'
        : session.emails === null ? 'The addresses are not loaded yet. Press "Refresh account" if they do not appear.' : NO_EMAIL_NOTE
    emails.draw(isOwner ? session.emails : null, busy)

    disconnect.disabled = busy || !isOwner
    endAll.disabled = busy || !isOwner
    email.setDisabled(busy)
    for (const item of [create, loadKey, saved, refresh, signOut, toBase, readBalance, resendDeposit, resendPlan, loadPlans, ...keyButtons]) item.disabled = busy
    for (const [slot, drawSlot] of drawSlots) drawSlot(notes[slot])
  }
  paint = draw

  const reloadKeys = async () => {
    const { key } = session
    if (!key) return
    const { keys, maxKeys } = await fetchKeys(key)
    if (session.key === key && session.account) session.account = { ...session.account, keys, maxKeys }
  }

  function rotateAfterQuestion(item: KeyView): void {
    const isOwnKey = item.primary && session.email === null
    const onlyWayIn = !item.primary || (session.emails?.length ?? 0) > 0
      ? ''
      : session.emails === null
        ? ' If this account has no email address, the new key is the only way in: do not close this page before you saved it.'
        : ' This account has no email address, so the new key is the only way in: do not close this page before you saved it.'
    if (!window.confirm(`Rotate the key "${item.name}"? The old secret stops working at once, in every agent and program that uses it. The new one is shown once.${onlyWayIn}`)) return
    void act('keys', async () => {
      // The pending payment is sent again with the key it was made with.
      if (isOwnKey && payments.pending()) throw new Error('Your last payment is not confirmed yet. Press "Check payment status" first, then rotate the key.')
      const rotated = await rotateKey(session.key!, item.id)
      if (isOwnKey) {
        session.key = rotated.apiKey
        session.isUnsaved = true
      } else {
        session.created = [...session.created.filter((other) => other.id !== rotated.id), rotated]
      }
      say('keys', 'safe', `The key "${item.name}" is rotated, and the old secret no longer works. ${isOwnKey ? 'Save the new key, shown under Account.' : 'Save the new key, shown here.'}`)
    })
  }

  create.addEventListener('click', () => void act('account', async () => {
    if (session.key) return
    session.key = await createAccount()
    session.isUnsaved = true
    session.emails = []
    paint()
    await reloadAccount()
  }))
  loadKey.addEventListener('click', () => void act('account', async () => {
    const key = pastedKey(keyBox.value)
    const account = await fetchAccount(key)
    session.key = key
    session.account = account
    keyBox.value = ''
    void reloadEmails()
  }))
  saved.addEventListener('click', () => {
    session.isUnsaved = false
    paint()
  })
  refresh.addEventListener('click', () => void act('account', async () => {
    await reloadAccount()
    delete session.notes.emails
    await reloadEmails()
  }))
  /** Forgets everything about the account. The plans and the wallet balance are not part of it. */
  const forgetAccount = () => {
    payments.forget()
    session = { ...emptySession(), plans: session.plans, usdc: session.usdc }
    keyBox.value = ''
    keyName.value = ''
    email.reset()
    emails.reset()
  }
  signOut.addEventListener('click', () => {
    if (session.isWorking) return
    const warning = payments.pending()
      ? 'Your last payment is not confirmed yet. If you sign out, this page forgets the signed payment and cannot check it again. Sign out anyway?'
      : session.isUnsaved || session.created.length > 0
        ? 'You have a new API key that is not marked as saved. It cannot be shown again. Sign out anyway?'
        : null
    if (warning && !window.confirm(warning)) return
    const { key, email: address, expiresAt } = session
    forgetAccount()
    paint()
    if (!key || address === null) return
    // Gone from this page either way. The API has to end it too, or the token would work until it expires.
    const mine = session
    const report = (tone: Tone, text: string) => {
      if (session === mine && !mine.key) say('account', tone, text)
      paint()
    }
    void logout(key).then(
      () => report('muted', 'You are signed out.'),
      () => report('warn', `You are signed out on this page, but the Custos API did not confirm it. The sign in ends by itself on ${day(expiresAt ?? '')}.`),
    )
  })
  toBase.addEventListener('click', () => void act('wallet', async () => {
    const { provider } = walletState()
    if (!provider) return
    await switchNetwork(provider, BASE_CHAIN_ID)
    await reloadUsdc()
  }))
  readBalance.addEventListener('click', () => void act('wallet', reloadUsdc))
  amount.addEventListener('input', () => paint())
  deposit.addEventListener('click', () => {
    const micros = chosenAmount()
    if (micros === null || paymentHold() !== null) return
    void payment('deposit', (onStep) => payments.pay({ kind: 'deposit', micros }, session.key!, onStep))
  })
  resendDeposit.addEventListener('click', () => void payment('deposit', (onStep) => payments.resend(onStep)))
  resendPlan.addEventListener('click', () => void payment('plan', (onStep) => payments.resend(onStep)))
  addKey.addEventListener('click', () => void act('keys', async () => {
    const created = await createKey(session.key!, keyName.value)
    session.created = [...session.created, created]
    keyName.value = ''
    paint()
    await reloadKeys()
  }))

  disconnect.addEventListener('click', () => {
    if (!window.confirm('Disconnect every app from this account? Each one stops working at once, until you approve it again.')) return
    void act('apps', async () => {
      const ended = await disconnectApps(session.key!)
      say('apps', 'safe', ended === 0 ? 'No app was connected.' : `Disconnected ${number(ended)} ${ended === 1 ? 'app' : 'apps'}.`)
    })
  })

  endAll.addEventListener('click', () => {
    const isEmailSession = session.email !== null
    const loss = !isEmailSession
      ? ''
      : payments.pending()
        ? ' Your last payment is not confirmed yet, and this page forgets it when you sign out, so check its status first.'
        : session.created.length > 0 ? ' You have a new API key on this page that is not marked as saved. It cannot be shown again.' : ''
    if (!window.confirm(`Sign out everywhere? Every website sign in ends${isEmailSession ? ', this one too' : ''}, and every connected app stops working until you approve it again. API keys keep working.${loss}`)) return
    void act('everywhere', async () => {
      const { sessions, apps } = await signOutEverywhere(session.key!)
      const result = `Signed out everywhere. Ended ${number(sessions)} website ${sessions === 1 ? 'sign in' : 'sign ins'} and disconnected ${number(apps)} ${apps === 1 ? 'app' : 'apps'}. API keys still work.`
      // An API key is not a sign in, so a page that was opened with one stays open.
      if (isEmailSession) forgetAccount()
      say(isEmailSession ? 'account' : 'everywhere', 'safe', result)
    })
  })

  const readPlans = async () => { session.plans = await fetchPlans() }
  loadPlans.addEventListener('click', () => void act('plan', readPlans))

  /** A new account or network. The old balance is not shown for it, because it carries its account. */
  function onWallet(): void {
    paint()
    void quietly(reloadUsdc()).then(() => paint())
  }

  const section = (title: string, children: HTMLElement[]) => el('section', { class: 'panel stack', children: [el('h2', { text: title }), ...children] })
  root.append(el('div', {
    class: 'billing',
    children: [
      el('section', { class: 'page-head', children: [el('h1', { text: 'Billing' }), el('p', { text: BILLING_INTRO })] }),
      section('Account', [signedOut, signedIn, slots.account]),
      section('Wallet', [el('p', { text: 'Payments are in USDC on Base mainnet. Connect the browser wallet that holds it.' }), connectSlot, connectError, walletFacts, walletRow, slots.wallet]),
      section('Prepaid checks', [
        el('p', { text: DEPOSIT_INTRO }),
        el('div', { class: 'row', attrs: { role: 'group', 'aria-label': 'Quick amounts' }, children: quick }),
        el('label', { class: 'field billing-amount', children: [el('span', { text: 'Amount in dollars' }), amount, amountHint] }),
        el('div', { class: 'row', children: [deposit, resendDeposit] }),
        depositHold,
        slots.deposit,
      ]),
      section('30 day plans', [el('p', { text: PLANS_INTRO }), planGrid, el('div', { class: 'row', children: [loadPlans, resendPlan] }), planHold, slots.plan]),
      section('API keys', [keysNote, rotateNote, createdSlot, keyList, addForm, slots.keys, leakNote]),
      section('Email addresses', [el('p', { text: EMAILS_INTRO }), emailsNote, emails.node, slots.emails]),
      section('Connected apps', [el('p', { text: APPS_INTRO }), el('div', { class: 'row', children: [disconnect] }), slots.apps]),
      section('Sign out everywhere', [el('p', { text: SIGN_OUT_ALL_INTRO }), el('div', { class: 'row', children: [endAll] }), slots.everywhere]),
      section('Security and gas', [
        el('p', { text: NO_GAS_NOTE }),
        el('p', { text: NO_KEYS_NOTE }),
        el('p', { text: TERMS_CHECK_NOTE }),
        el('dl', {
          class: 'billing-facts',
          children: ([['Recipient', PAY_TO], ['Token', `USDC, ${USDC_BASE}`], ['Network', `Base, ${BASE_NETWORK}`]] as const)
            .flatMap(([name, value]) => [el('dt', { text: name }), el('dd', { text: value })]),
        }),
        el('p', { children: ['A plain transfer to that address is not credited. Read the ', routeLink('/terms', 'Terms of Use'), ' and the ', routeLink('/docs', 'Docs'), '.'] }),
      ]),
    ],
  }))

  // One subscription for all of them: draw() decides about every button, and none works before the terms are accepted.
  gates.gate(refresh, () => paint())
  guardUnload()
  startDiscovery()
  drawConnect()
  draw()
  if (walletState().account) onWallet()
  // Public prices, so they show before the terms are accepted, like the numbers on /stats.
  if (!session.plans) void readPlans().catch((err: unknown) => say('plan', 'error', messageOf(err))).then(() => paint())
  const stops = [subscribeDiscovery(drawConnect), subscribeWallet(onWallet)]
  return () => {
    for (const stop of stops) stop()
    gates.dispose()
    connectGates.dispose()
    if (paint === draw) paint = () => {}
  }
}

function moreKeysText(plans: PlanView[] | null): string {
  const larger = (plans ?? []).filter((plan) => plan.maxKeys > 1)
  if (larger.length === 0) return 'A larger plan allows more.'
  return `${larger.map((plan) => `The ${plan.name} plan allows up to ${number(plan.maxKeys)}.`).join(' ')}`
}
