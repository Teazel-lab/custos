import { getAddress, type Address } from 'viem'
import { usd } from '../../api/src/billing/config'
import {
  APPS_INTRO, BASE_CHAIN_ID, BASE_NETWORK, BILLING_INTRO, checksText, CLAIM_TITLE, createAccount, createKey, createPayments, day, DEPOSIT_INTRO, depositMicros, disconnectApps, dollars, EMAILS_INTRO, fetchAccount,
  fetchEmails, fetchKeys, fetchPlans, FORGET_LABEL, KEY_MEMORY_NOTE, LEAK_NOTE, logout, NO_EMAIL_NOTE, NO_GAS_NOTE, NO_KEYS_NOTE, number, PAY_AGAIN, PAY_TO, pastedKey, PLANS_INTRO, prepaidQuestion, readUsdc, RECOVER_INTRO, recoverAccount, revokeKey,
  ROTATE_NOTE, rotateKey, sendOwnerCode, SIGN_OUT_ALL_INTRO, signOutEverywhere, TERMS_CHECK_NOTE, TRANSFER_NOTE, txUrl, USDC_BASE, usdcText,
  type AccountEmail, type AccountView, type CreatedKey, type KeyView, type Method, type Order, type Outcome, type OwnerAction, type PlanView, type Progress, type Signer, type Step, type Unclaimed,
} from './billing'
import { codeStep } from './codestep'
import { el, externalLink, field, input } from './dom'
import { emailManager } from './emailmanager'
import { connectButton } from './pages'
import { routeLink } from './router'
import { EMAIL_INTRO, emailForm } from './signin'
import { createGateScope, hasAcceptedTerms } from './terms'
import {
  browserWallet, discoveredProviders, refreshWallet, sendTransaction, signPersonalMessage, signTypedData, startDiscovery, subscribeDiscovery, subscribeWallet, switchNetwork, walletError, walletState,
  type Eip1193Provider,
} from './wallet'
import { needsTransfer, readWalletKind, type WalletKind } from './walletkind'

const QUICK_AMOUNTS = [1, 5, 10, 25]

type Tone = 'muted' | 'error' | 'safe' | 'warn'
interface Note { tone: Tone; text: string; txHash?: string | null }
type Slot = 'account' | 'wallet' | 'deposit' | 'plan' | 'claim' | 'keys' | 'emails' | 'apps' | 'everywhere' | 'recover'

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
  /** What the connected address is on Base. Null while that is being read. */
  kind: { account: Address; value: WalletKind | null } | null
  /** The way to pay that was picked for an address, by its owner or because its signature was refused. */
  choice: { account: Address; method: Method } | null
  /** The order whose signature was refused, so that the page can offer a transfer for it. */
  offer: Order | null
  /** The transfer without a credit that the user was asked about before a new payment. Once is enough. */
  asked: Unclaimed | null
  /** One user action at a time, so nothing is created or paid twice. */
  isWorking: boolean
  notes: Partial<Record<Slot, Note>>
}

const emptySession = (): Session => ({
  key: null, email: null, expiresAt: null, isUnsaved: false, account: null, emails: null, created: [], plans: null, usdc: null, kind: null, choice: null, offer: null, asked: null, isWorking: false, notes: {},
})

/**
 * Lives as long as the tab, so a visit to another page of the site does not lose the key, the sign in or a payment that is being
 * confirmed. It is memory only: nothing of it is written to localStorage, sessionStorage, a cookie or a URL.
 */
let session = emptySession()
let payments = createPayments(walletSigner(), hasAcceptedTerms)
/** Draws the page that is open now. An answer can arrive after the user has left the page or come back to it. */
let paint = () => {}
let isGuarded = false

/** Test helper: a new tab. `wait` takes the place of the pauses between two questions about a transfer. */
export function resetBillingForTests(wait?: (ms: number) => Promise<void>): void {
  session = emptySession()
  payments = createPayments(walletSigner(), hasAcceptedTerms, wait)
  paint = () => {}
  isGuarded = false
}

function connectedWallet(): Eip1193Provider {
  const { provider } = walletState()
  if (!provider) throw new Error('Connect a browser wallet first.')
  return provider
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
    sign: async (account, typedData) => signTypedData(connectedWallet(), account, typedData),
    prove: async (account, message) => signPersonalMessage(connectedWallet(), account, message, true),
    send: async (account, data) => sendTransaction(connectedWallet(), account, getAddress(USDC_BASE), data, BASE_CHAIN_ID),
  }
}

const say = (slot: Slot, tone: Tone, text: string, txHash?: string | null) => { session.notes[slot] = { tone, text, txHash } }
const messageOf = (err: unknown): string => walletError(err).replace('Nothing was sent.', 'Nothing was charged.')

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

/** Reads what the connected address is on Base. A read that fails does not take away what was known. */
async function reloadKind(): Promise<void> {
  const { provider, account, chainId } = walletState()
  if (!provider || !account) return
  if (session.kind?.account !== account) session.kind = { account, value: null }
  const value = await readWalletKind(provider, account, chainId === BASE_CHAIN_ID)
  if (session.kind?.account === account && (value !== 'unknown' || session.kind.value === null)) session.kind = { account, value }
}

/** Null while it is being read. */
function walletKind(): WalletKind | null {
  const { account } = walletState()
  return account && session.kind?.account === account ? session.kind.value : null
}

/** How the connected wallet pays. A smart wallet has only one way. */
function payMethod(): Method {
  const { account } = walletState()
  if (needsTransfer(walletKind())) return 'transfer'
  return account && session.choice?.account === account ? session.choice.method : 'signed'
}

function choose(method: Method): void {
  const { account } = walletState()
  if (account) session.choice = { account, method }
}

const quietly = (work: Promise<void>): Promise<void> => work.catch(() => {})

const STEPS: Record<Exclude<Step, 'confirm'>, string> = {
  wallet: 'Checking the wallet and its USDC balance on Base.',
  terms: 'Getting the payment terms and comparing them.',
  sign: 'Confirm the signature in your wallet. If no window opens, open the wallet yourself.',
  settle: 'Payment sent. Waiting for Base to confirm it. Keep this page open.',
  prove: 'Sign the message in your wallet. It proves that this wallet is yours, and it moves nothing. If no window opens, open the wallet yourself.',
  ready: 'Custos checks the message and the payment terms.',
  send: 'Now confirm the USDC transfer in your wallet. Send it once.',
  recheck: 'Asking Base about this transfer once more.',
}
const stepText = (step: Step, progress?: Progress): string =>
  step === 'confirm' ? `Transfer sent. Base has confirmed it ${progress?.confirmations ?? 0} of ${progress?.needed ?? 0} times. Keep this page open until your checks are here.` : STEPS[step]

type OnStep = (step: Step, progress?: Progress) => void

const FALLBACK_NOTE = 'This wallet cannot use the signed payment. You can pay with a normal USDC transfer instead, and this page now does that for this wallet.'

function payment(slot: 'deposit' | 'plan' | 'claim', run: (onStep: OnStep) => Promise<Outcome>): Promise<void> {
  return act(slot, async () => {
    session.offer = null
    const outcome = await run((step, progress) => {
      say(slot, 'muted', stepText(step, progress), progress?.txHash)
      paint()
    })
    if (outcome.state === 'paid') {
      const { order, checks, txHash } = outcome
      const added = checks === null ? 'Your checks were added.' : `${number(checks)} checks were added.`
      // A claim can be for a transfer that was credited long ago. Then nothing was added now.
      say(slot, 'safe', slot === 'claim' && outcome.isOld
        ? `This transfer was credited before${checks === null ? '' : `, with ${number(checks)} checks`}. It counts once.`
        : `Payment confirmed. ${order.kind === 'plan' ? `The ${order.plan.name} plan is active. ` : ''}${added}`, txHash)
    } else {
      const isFallback = outcome.state === 'refused' && outcome.isSignature === true
      say(slot, outcome.state === 'refused' ? 'error' : 'warn', isFallback ? `${outcome.message} ${FALLBACK_NOTE}` : outcome.message, 'txHash' in outcome ? outcome.txHash : null)
      if (outcome.state === 'open' && session.account) session.account = { ...session.account, openDeposit: outcome.openDeposit }
      if (isFallback) {
        choose('transfer')
        session.offer = outcome.order
      }
    }
    paint()
    await Promise.all([quietly(reloadAccount()), quietly(reloadUsdc())])
  })
}

/** The newest transfer that is not credited, for the claim form. */
const lastUnclaimed = (): Unclaimed | null => payments.unclaimed().at(-1) ?? null

/** Whether the user still has to be asked about that one before a new payment. It may have been sent. */
const isOwed = (): boolean => lastUnclaimed() !== null && lastUnclaimed() !== session.asked

/** Pays for `order` the way this wallet can, or the way that was picked. */
function pay(slot: 'deposit' | 'plan', order: Order, method = payMethod()): void {
  const { key, account } = session
  if (session.isWorking || paymentHold() !== null || !key || !account) return
  if (isOwed()) {
    if (!window.confirm(PAY_AGAIN)) return
    session.asked = lastUnclaimed()
  }
  void payment(slot, (onStep) => (method === 'transfer' ? payments.transfer(order, key, account.accountId, onStep) : payments.pay(order, key, onStep)))
}

/**
 * Why no payment can start now, or null. The page shows it next to the pay buttons. `isClaim` asks about a transfer that
 * was sent already: it counts also while another payment of the account is open, and takes the place of a pending transfer.
 */
export function paymentHold(isClaim = false): string | null {
  const pending = payments.pending()
  if (!hasAcceptedTerms()) return 'Accept the Terms of Use and the Privacy Policy to continue.'
  if (!session.key) return 'Create an account, sign in with email or load your API key first.'
  if (session.isUnsaved) return 'Save your new API key first, then press "I saved this key". Without the key, nobody can reach what you pay for.'
  if (isClaim ? pending && pending.txHash === undefined : pending || session.account?.openDeposit) return 'An earlier payment is still being confirmed. Do not sign a new one yet.'
  if (!session.account) return 'Your account is not loaded yet. Press "Refresh account".'
  if (!session.account.primary) return 'This is an extra API key. Only the primary key, the one from when the account was created, can pay.'
  if (!walletState().account) return 'Connect a browser wallet first.'
  if (!isClaim && walletKind() === null) return 'Checking how this wallet can pay.'
  return null
}

const rateText = (plan: PlanView): string => `${number(plan.checksPerMinute)} checks a minute per ${plan.perAccount ? 'account' : 'IP address'}`

function currentRate(account: AccountView): string {
  if (account.internal) return '3,000 checks a minute for this account'
  if (!account.plan) return '60 checks a minute per IP address'
  const plan = session.plans?.find((item) => item.id === account.plan?.id)
  return plan ? rateText(plan) : 'Load the plans below to see it'
}

const planName = (id: string): string => session.plans?.find((plan) => plan.id === id)?.name ?? id

function accountFacts(account: AccountView): HTMLElement {
  const { plan } = account
  const rows: [string, string][] = [
    ['Checks left', account.internal ? 'Unlimited. This is an internal account, and its checks are not charged.' : number(account.totalChecks)],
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
  slot.append(...(boxed ? [el('div', { class: `callout ${note.tone}`, children: [line, ...link] })] : [line, ...link]))
}

const KIND_NAMES: Record<WalletKind, string> = { plain: 'Standard wallet', delegated: 'Smart wallet', contract: 'Smart contract wallet', unknown: 'Could not be read' }
const SMART_NOTE = 'This is a smart wallet. The signed payment does not work with every smart wallet, so here you pay with a normal USDC transfer instead: you confirm it in this wallet, and Custos adds your checks when Base has confirmed it.'
const UNKNOWN_NOTE = 'This page could not read whether this is a smart wallet. If its signature is refused, nothing is charged, and you can pay with a USDC transfer instead.'
const WAYS: Record<Method, { name: string; text: string }> = {
  signed: { name: 'Signed payment', text: 'You sign one message and need no Base ETH. Coinbase CDP sends the USDC and pays the gas.' },
  transfer: { name: 'USDC transfer', text: 'Your wallet asks twice: first to sign a message that proves the wallet is yours, then to confirm a normal USDC transfer. You pay a small network fee in ETH on Base.' },
}
const TRANSFER_LINE = 'You pay with a normal USDC transfer from this wallet.'
const CLAIM_INTRO = 'Use this when your wallet sent the transfer and your checks or your plan are not here, for example because this page was closed. Connect the wallet that sent it. This works for 7 days after the transfer.'
const LINK_NOTE = 'Open the transfer in your wallet, view it on BaseScan and copy the link of that page. This page does not take the hash alone, because a private key looks the same. Never paste a private key here.'
const PAID_FOR_NOTE = 'A claim cannot be changed later. If you paid for a plan, choose that plan. Claimed as prepaid checks, the transfer gives you no plan.'
const CHOOSE = 'Choose what the transfer paid for.'

/** Runs `draw` only when `value` is not the one of last time, so a repaint keeps the focus and the text selection. */
function onChange<T>(draw: (value: T) => void): (value: T) => void {
  let last: { value: T } | null = null
  return (value) => {
    if (last && last.value === value) return
    last = { value }
    draw(value)
  }
}

/** Asks before the tab closes while a key is not saved, a payment has no clear answer or a transfer is not credited. */
function guardUnload(): void {
  if (isGuarded || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  isGuarded = true
  window.addEventListener('beforeunload', (event) => {
    if (session.isUnsaved || session.created.length > 0 || payments.busy() || payments.pending() || isOwed()) event.preventDefault()
  })
}

export function renderBilling(root: HTMLElement): () => void {
  const gates = createGateScope()
  const connectGates = createGateScope()
  const live = () => el('div', { attrs: { 'aria-live': 'polite' } })
  const slots: Record<Slot, HTMLElement> = { account: live(), wallet: live(), deposit: live(), plan: live(), claim: live(), keys: live(), emails: live(), apps: live(), everywhere: live(), recover: live() }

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
  const ways = (Object.keys(WAYS) as Method[]).map((method) => {
    const pick = button(WAYS[method].name)
    pick.addEventListener('click', () => {
      choose(method)
      paint()
    })
    return [method, pick] as const
  })
  const wayRow = el('div', { class: 'row', attrs: { role: 'group', 'aria-label': 'How to pay' }, children: ways.map(([, pick]) => pick) })
  const smartNote = el('p', { class: 'callout', text: SMART_NOTE })
  const wayNote = el('p', { class: 'muted' })
  const wayBox = el('div', { class: 'stack', children: [el('h3', { text: 'How to pay' }), smartNote, wayRow, wayNote] })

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
  /** What can be done about a payment that is pending, next to the line about it. */
  const waitButtons = (slot: 'deposit' | 'plan' | 'claim') => {
    const [resend, forget] = [button('Check payment status'), button(FORGET_LABEL, true)]
    resend.addEventListener('click', () => void payment(slot, (onStep) => payments.resend(onStep)))
    forget.addEventListener('click', () => void payment(slot, (onStep) => payments.drop(onStep)))
    return { resend, forget }
  }
  const waits = { deposit: waitButtons('deposit'), plan: waitButtons('plan'), claim: waitButtons('claim') }
  /** Shown when the signature of the wallet was refused, for the same order. */
  const offerButton = (slot: 'deposit' | 'plan') => {
    const offer = button('Pay with a USDC transfer instead')
    offer.addEventListener('click', () => { if (session.offer) pay(slot, session.offer, 'transfer') })
    return offer
  }
  const offerDeposit = offerButton('deposit')

  // Plans
  const planGrid = el('div', { class: 'grid-3' })
  const planHold = el('p', { class: 'muted' })
  const offerPlan = offerButton('plan')
  const loadPlans = button('Load plans', true)
  let subscribeButtons: HTMLButtonElement[] = []

  // A transfer that was sent before. It has a panel of its own, because it can have paid for either.
  const linkBox = input({ placeholder: 'https://basescan.org/tx/...' })
  // The first option is no product, and it can be chosen: a claim is final, so the form never starts with a guess.
  const paidBasics = [el('option', { text: 'Choose what it paid for', attrs: { value: '' } }), el('option', { text: 'Prepaid checks', attrs: { value: 'deposit' } })]
  const paidFor = el('select', { children: paidBasics })
  const sentAmount = input({ placeholder: '25.00' })
  sentAmount.setAttribute('inputmode', 'decimal')
  const sentField = field('Amount that you sent, in dollars', sentAmount, 'It has to be exactly the amount of the transfer.')
  const claimTransfer = button('Claim transfer', true)
  const claimHold = el('p', { class: 'muted' })
  const claimBox = el('details', {
    children: [
      el('summary', { text: CLAIM_TITLE }),
      el('div', {
        class: 'stack billing-claim',
        children: [
          el('p', { text: CLAIM_INTRO }), field('BaseScan link of the transfer', linkBox, LINK_NOTE), field('What it paid for', paidFor, PAID_FOR_NOTE), sentField,
          el('div', { class: 'row', children: [claimTransfer, waits.claim.resend, waits.claim.forget] }), claimHold, slots.claim,
        ],
      }),
    ],
  })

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
    act(run) {
      for (const step of ownerSteps) step.reset()
      void act('emails', run)
    },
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

  /** The steps that ask for a code from the mailbox of the owner. One at a time, so that no code is entered in the wrong place. */
  const ownerStep = (action: OwnerAction, label: string, slot: Slot, run: (code: string | null) => Promise<void>) => codeStep(action, label, {
    act: (work) => void act(slot, work),
    async hasEmail() {
      session.emails ??= await fetchEmails(session.key!)
      return session.emails.length > 0
    },
    send: (name) => sendOwnerCode(session.key!, name),
    run,
  })
  /** For a new primary key. An account without an address has nothing else. */
  const onlyWayIn = () => ((session.emails?.length ?? 0) > 0
    ? ''
    : session.emails === null
      ? ' If this account has no email address, the new key is the only way in: do not close this page before you saved it.'
      : ' This account has no email address, so the new key is the only way in: do not close this page before you saved it.')
  const rotateStep = ownerStep('rotate', 'Rotate primary key', 'keys', async (code) => {
    const rotated = await rotateKey(session.key!, 'primary', code)
    const isOwnKey = session.email === null
    if (isOwnKey) {
      session.key = rotated.apiKey
      session.isUnsaved = true
      payments.rekey(rotated.apiKey)
    } else keepCreated(rotated)
    sayRotated(rotated.name, isOwnKey)
  })

  // Every sign in
  const endAll = button('Sign out everywhere', true)
  const endAllStep = ownerStep('sign_out', 'Confirm sign out', 'everywhere', async (code) => {
    const isEmailSession = session.email !== null
    const { sessions, apps } = await signOutEverywhere(session.key!, code)
    const result = `Signed out everywhere. Ended ${number(sessions)} website ${sessions === 1 ? 'sign in' : 'sign ins'} and disconnected ${number(apps)} ${apps === 1 ? 'app' : 'apps'}. API keys still work.`
    // An API key is not a sign in, so a page that was opened with one stays open.
    if (isEmailSession) forgetAccount()
    say(isEmailSession ? 'account' : 'everywhere', 'safe', result)
  })

  // After a leak
  const recover = button('Recover account')
  const recoverStep = ownerStep('recover', 'Confirm recovery', 'recover', async (code) => {
    const { apiKey, emailsRemoved, sessions, apps } = await recoverAccount(session.key!, code)
    // The sign in of this page has ended too, so it goes on with the new key.
    Object.assign(session, { key: apiKey, email: null, expiresAt: null, isUnsaved: true, emails: session.emails?.slice(0, 1) ?? null })
    payments.rekey(apiKey)
    emails.reset()
    const done = `The account is recovered. Removed ${number(emailsRemoved)} email ${emailsRemoved === 1 ? 'address' : 'addresses'}, ended ${number(sessions)} website ${sessions === 1 ? 'sign in' : 'sign ins'} and disconnected ${number(apps)} ${apps === 1 ? 'app' : 'apps'}. Save the new primary key, shown under Account.`
    say('recover', 'safe', done)
    paint()
    try {
      await reloadAccount()
    } catch {
      return say('recover', 'warn', `${done} This page could not read the account again. Press "Refresh account" to check that the new key works, then look at the extra API keys.`)
    }
    const extra = (session.account?.keys ?? []).filter((item) => !item.primary).length
    say('recover', 'safe', `${done} It works.${extra > 0 ? ` Now look at the ${number(extra)} extra API ${extra === 1 ? 'key' : 'keys'} under API keys: revoke what you do not know, and rotate the rest.` : ''}`)
  })
  const ownerSteps = [rotateStep, endAllStep, recoverStep]
  const startOwnerStep = (step: (typeof ownerSteps)[number]) => {
    // A new code takes the place of the one before it, so no other form may wait for one.
    emails.reset()
    for (const other of ownerSteps) other.reset()
    step.start()
  }

  const drawNewKey = onChange((key: string | null) => {
    newKeySlot.replaceChildren(...(key ? [secret('Your new API key', key, [saved])] : []))
  })
  const drawFacts = (account: AccountView | null) => facts.replaceChildren(...(account ? [accountFacts(account)] : []))

  /** Starts the claim form with what is known about a transfer. What it paid for stays open when this page does not know it. */
  const fillClaim = (item: Unclaimed | null) => {
    const order = item?.order ?? null
    linkBox.value = item?.txHash ? txUrl(item.txHash) : ''
    paidFor.value = order === null ? '' : order.kind === 'plan' ? order.plan.id : 'deposit'
    sentAmount.value = order?.kind === 'deposit' ? usd(order.micros) : ''
    if (item) claimBox.open = true
  }
  const drawUnclaimed = onChange(fillClaim)

  const drawPlans = onChange((plans: PlanView[] | null) => {
    subscribeButtons = []
    const chosen = paidFor.value
    paidFor.replaceChildren(...paidBasics, ...(plans ?? []).map((plan) => el('option', { text: `The ${plan.name} plan for ${dollars(plan.priceMicros)}`, attrs: { value: plan.id } })))
    paidFor.value = chosen
    planGrid.replaceChildren(...(plans ?? []).map((plan) => {
      const subscribe = button(`Subscribe to ${plan.name}`)
      subscribe.addEventListener('click', () => pay('plan', { kind: 'plan', plan }))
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
    const kind = walletKind()
    const rows: [string, string][] = [
      ['Wallet', name || 'Browser wallet'], ['Address', account], ['Wallet type', kind ? KIND_NAMES[kind] : 'Checking'], ['Network', onBase ? 'Base' : 'Another network'], ['USDC on Base', usdc],
    ]
    walletFacts.replaceChildren(el('dl', { class: 'billing-facts', children: rows.flatMap(([label, value]) => [el('dt', { text: label }), el('dd', { text: value })]) }))
  }

  const drawWays = () => {
    const [kind, method] = [walletKind(), payMethod()]
    const isSmart = needsTransfer(kind)
    wayBox.hidden = kind === null
    smartNote.hidden = !isSmart
    wayRow.hidden = isSmart
    wayNote.textContent = kind === 'unknown' && method === 'signed' ? UNKNOWN_NOTE : WAYS[method].text
    for (const [way, pick] of ways) {
      pick.className = way === method ? 'button chain-choice' : 'button ghost chain-choice'
      pick.setAttribute('aria-pressed', String(way === method))
    }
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

  /** What the claim form says the transfer paid for, or what is missing. Only what was chosen counts, and nothing stands in for it. */
  const claimed = (): { order: Order } | { missing: string } => {
    if (paidFor.value === 'deposit') {
      try {
        return { order: { kind: 'deposit', micros: depositMicros(sentAmount.value) } }
      } catch (err) {
        return { missing: messageOf(err) }
      }
    }
    const plan = session.plans?.find((item) => item.id === paidFor.value)
    if (plan) return { order: { kind: 'plan', plan } }
    return { missing: session.plans ? CHOOSE : `${CHOOSE} The plans are not loaded. If it paid for a plan, press "Load plans" first.` }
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
    drawWays()
    drawPlans(plans)
    // After the plans, because it chooses one of them. Not while a payment runs, which can be the claim in the form.
    if (!payments.busy()) drawUnclaimed(lastUnclaimed())

    const micros = chosenAmount()
    deposit.disabled = busy || hold !== null || micros === null
    // While a payment runs, its own line says how far it is.
    const line = payments.busy() ? '' : hold ?? (payMethod() === 'transfer' ? TRANSFER_LINE : '')
    for (const text of [depositHold, planHold]) {
      text.hidden = line === ''
      text.textContent = line
    }
    for (const [slot, { resend, forget }] of Object.entries(waits)) {
      resend.hidden = slot !== (pending?.isClaim ? 'claim' : pending?.order.kind)
      // Only a transfer can be cancelled in the wallet. A signed payment is out of its hands.
      forget.hidden = resend.hidden || pending?.txHash === undefined
    }
    offerDeposit.hidden = session.offer?.kind !== 'deposit'
    offerPlan.hidden = session.offer?.kind !== 'plan'

    const claim = claimed()
    const claimLine = paymentHold(true) ?? ('missing' in claim ? claim.missing : null)
    sentField.hidden = paidFor.value !== 'deposit'
    claimTransfer.disabled = busy || claimLine !== null
    claimHold.hidden = claimLine === null || payments.busy()
    claimHold.textContent = claimLine ?? ''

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
        ? 'This is an extra API key. Only the primary key can list, add, rotate or revoke keys.'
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

    for (const item of [disconnect, endAll, recover]) item.disabled = busy || !isOwner
    for (const step of ownerSteps) step.draw(busy)
    email.setDisabled(busy)
    for (const item of [create, loadKey, saved, refresh, signOut, toBase, readBalance, loadPlans, ...Object.values(waits).flatMap(({ resend, forget }) => [resend, forget]), ...ways.map(([, pick]) => pick), ...keyButtons]) item.disabled = busy
    for (const item of [offerDeposit, offerPlan]) item.disabled = busy || hold !== null
    for (const [slot, drawSlot] of drawSlots) drawSlot(notes[slot])
  }
  paint = draw

  const reloadKeys = async () => {
    const { key } = session
    if (!key) return
    const { keys, maxKeys } = await fetchKeys(key)
    if (session.key === key && session.account) session.account = { ...session.account, keys, maxKeys }
  }

  function keepCreated(key: CreatedKey): void {
    session.created = [...session.created.filter((other) => other.id !== key.id), key]
  }
  function sayRotated(name: string, isOwnKey: boolean): void {
    say('keys', 'safe', `The key "${name}" is rotated, and the old secret no longer works. ${isOwnKey ? 'Save the new key, shown under Account.' : 'Save the new key, shown here.'}`)
  }

  function rotateAfterQuestion(item: KeyView): void {
    if (session.isWorking) return
    if (!window.confirm(`Rotate the key "${item.name}"? The old secret stops working at once, in every agent and program that uses it. The new one is shown once.${item.primary ? onlyWayIn() : ''}`)) return
    if (item.primary) return startOwnerStep(rotateStep)
    void act('keys', async () => {
      keepCreated(await rotateKey(session.key!, item.id))
      sayRotated(item.name, false)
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
  /** Forgets everything about the account. The plans are not part of it. */
  const forgetAccount = () => {
    payments.forget()
    // What is about the wallet stays: it is still connected. So do the transfers without a credit, which are in `payments`.
    const { plans, usdc, kind, choice } = session
    session = { ...emptySession(), plans, usdc, kind, choice }
    keyBox.value = ''
    keyName.value = ''
    email.reset()
    emails.reset()
    for (const step of ownerSteps) step.reset()
  }
  signOut.addEventListener('click', () => {
    if (session.isWorking) return
    const pending = payments.pending()
    const warning = pending
      ? pending.txHash
        ? 'Your transfer is not credited yet. If you sign out, this page stops asking for it. You can claim it later with its BaseScan link. Sign out anyway?'
        : 'Your last payment is not confirmed yet. If you sign out, this page forgets the signed payment and cannot check it again. Sign out anyway?'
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
    if (micros !== null) pay('deposit', { kind: 'deposit', micros })
  })
  paidFor.addEventListener('change', () => paint())
  sentAmount.addEventListener('input', () => paint())
  claimTransfer.addEventListener('click', () => {
    const { key, account } = session
    const claim = claimed()
    if (session.isWorking || paymentHold(true) !== null || 'missing' in claim || !key || !account) return
    const { order } = claim
    const question = prepaidQuestion(order, session.plans)
    if (question !== null && !window.confirm(question)) return
    void payment('claim', (onStep) => payments.claim(order, key, account.accountId, linkBox.value, onStep)).then(() => {
      if (session.notes.claim?.tone !== 'safe') return
      fillClaim(lastUnclaimed())
      paint()
    })
  })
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
    const pending = payments.pending()
    const loss = !isEmailSession
      ? ''
      : pending
        ? pending.txHash
          ? ' Your transfer is not credited yet, and this page stops asking for it when you sign out. You can claim it later with its BaseScan link.'
          : ' Your last payment is not confirmed yet, and this page forgets it when you sign out, so check its status first.'
        : session.created.length > 0 ? ' You have a new API key on this page that is not marked as saved. It cannot be shown again.' : ''
    if (!window.confirm(`Sign out everywhere? Every website sign in ends${isEmailSession ? ', this one too' : ''}, and every connected app stops working until you approve it again. API keys keep working.${loss}`)) return
    startOwnerStep(endAllStep)
  })

  recover.addEventListener('click', () => {
    if (session.isWorking) return
    const others = (session.emails ?? []).slice(1).map((item) => item.email)
    const removed = others.length === 0 ? '' : ` These email addresses are removed: ${others.slice(0, 5).join(', ')}${others.length > 5 ? ` and ${number(others.length - 5)} more` : ''}.`
    if (!window.confirm(`Recover this account? The primary key stops working at once, in every agent and program that uses it, and you get a new one that is shown once. Every website sign in ends, and every app is disconnected.${removed}${onlyWayIn()}`)) return
    startOwnerStep(recoverStep)
  })

  const readPlans = async () => { session.plans = await fetchPlans() }
  loadPlans.addEventListener('click', () => void act('plan', readPlans))

  /** A new account or network. The old balance is not shown for it, because it carries its account. So does the wallet type. */
  function onWallet(): void {
    paint()
    void quietly(reloadUsdc()).then(() => paint())
    void reloadKind().then(() => paint())
  }

  const section = (title: string, children: HTMLElement[]) => el('section', { class: 'panel stack', children: [el('h2', { text: title }), ...children] })
  root.append(el('div', {
    class: 'billing',
    children: [
      el('section', { class: 'page-head', children: [el('h1', { text: 'Billing' }), el('p', { text: BILLING_INTRO })] }),
      section('Account', [signedOut, signedIn, slots.account]),
      section('Wallet', [el('p', { text: 'Payments are in USDC on Base mainnet. Connect the browser wallet that holds it.' }), connectSlot, connectError, walletFacts, walletRow, slots.wallet, wayBox]),
      section('Prepaid checks', [
        el('p', { text: DEPOSIT_INTRO }),
        el('div', { class: 'row', attrs: { role: 'group', 'aria-label': 'Quick amounts' }, children: quick }),
        el('label', { class: 'field billing-amount', children: [el('span', { text: 'Amount in dollars' }), amount, amountHint] }),
        el('div', { class: 'row', children: [deposit, waits.deposit.resend, waits.deposit.forget, offerDeposit] }),
        depositHold,
        slots.deposit,
      ]),
      section('30 day plans', [el('p', { text: PLANS_INTRO }), planGrid, el('div', { class: 'row', children: [loadPlans, waits.plan.resend, waits.plan.forget, offerPlan] }), planHold, slots.plan]),
      el('section', { class: 'panel stack', children: [claimBox] }),
      section('API keys', [keysNote, rotateNote, createdSlot, keyList, rotateStep.node, addForm, slots.keys, leakNote]),
      section('Email addresses', [el('p', { text: EMAILS_INTRO }), emailsNote, emails.node, slots.emails]),
      section('Connected apps', [el('p', { text: APPS_INTRO }), el('div', { class: 'row', children: [disconnect] }), slots.apps]),
      section('Sign out everywhere', [el('p', { text: SIGN_OUT_ALL_INTRO }), el('div', { class: 'row', children: [endAll] }), endAllStep.node, slots.everywhere]),
      section('Recover account', [el('p', { text: RECOVER_INTRO }), el('div', { class: 'row', children: [recover] }), recoverStep.node, slots.recover]),
      section('Security and gas', [
        el('p', { text: NO_GAS_NOTE }),
        el('p', { text: TRANSFER_NOTE }),
        el('p', { text: NO_KEYS_NOTE }),
        el('p', { text: TERMS_CHECK_NOTE }),
        el('dl', {
          class: 'billing-facts',
          children: ([['Recipient', PAY_TO], ['Token', `USDC, ${USDC_BASE}`], ['Network', `Base, ${BASE_NETWORK}`]] as const)
            .flatMap(([name, value]) => [el('dt', { text: name }), el('dd', { text: value })]),
        }),
        el('p', { children: [`A USDC transfer that was sent outside this page is not credited by itself. The wallet that sent it can claim it under "${CLAIM_TITLE}". Read the `, routeLink('/terms', 'Terms of Use'), ' and the ', routeLink('/docs', 'Docs'), '.'] }),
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
