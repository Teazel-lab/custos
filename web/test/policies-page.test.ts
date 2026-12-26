import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderPolicies } from '../src/policies'
import { resetTermsForTests } from '../src/terms'

/** As much of an element as the page needs. The tests run without a browser. */
class Node extends EventTarget {
  children: (Node | string)[] = []
  attrs = new Map<string, string>()
  value = ''
  className = ''
  disabled = false
  hidden = false
  checked = false
  private own = ''
  constructor(readonly tag: string) { super() }
  get textContent(): string { return this.own + this.children.map((item) => (typeof item === 'string' ? item : item.textContent)).join('') }
  set textContent(text: string) { [this.own, this.children] = [text, []] }
  get placeholder(): string { return this.attrs.get('placeholder') ?? '' }
  set placeholder(text: string) { this.attrs.set('placeholder', text) }
  setAttribute(name: string, value: string): void { this.attrs.set(name, value) }
  append(...items: (Node | string)[]): void { this.children.push(...items) }
  replaceChildren(...items: (Node | string)[]): void { [this.own, this.children] = ['', items] }
  all(): Node[] { return [this, ...this.children.flatMap((item) => (typeof item === 'string' ? [] : item.all()))] }
}

beforeEach(() => {
  resetTermsForTests()
  vi.stubGlobal('document', { createElement: (tag: string) => new Node(tag), createElementNS: (_: string, tag: string) => new Node(tag) })
})
afterEach(() => vi.unstubAllGlobals())

it('clears the limits when the unit changes, and keeps them between chains that count in wei', () => {
  const root = new Node('main')
  const close = renderPolicies(root as unknown as HTMLElement)
  const field = (label: string) => root.all().find((node) => node.tag === 'label' && node.textContent.startsWith(label))!
  const box = (label: string) => field(label).all().find((node) => node.tag === 'input')!
  const pick = (name: string) => root.all().find((node) => node.tag === 'button' && node.className.includes('chain-choice') && node.textContent === name)!.dispatchEvent(new Event('click'))
  const limits = () => [box('Max value').value, box('Daily cap').value]
  const type = (value: string) => {
    for (const label of ['Max value', 'Daily cap']) {
      box(label).value = value
      box(label).dispatchEvent(new Event('input'))
    }
  }

  type('100000000000000000')
  expect(field('Max value').textContent).toContain('This is 0.1 BNB.')
  pick('Base')
  expect(limits()).toEqual(['100000000000000000', '100000000000000000'])
  expect(field('Max value').textContent).toContain('This is 0.1 ETH.')
  // In lamports the same number would be 100,000,000 SOL.
  pick('Solana')
  expect(limits()).toEqual(['', ''])
  expect(field('Max value').textContent).toContain('(lamports)')
  expect(field('Max value').textContent).not.toContain('This is')
  type('5')
  pick('Solana')
  expect(limits()).toEqual(['5', '5'])
  pick('Tron')
  expect(limits()).toEqual(['', ''])
  type('5')
  pick('Base')
  expect(limits()).toEqual(['', ''])
  close()
})
