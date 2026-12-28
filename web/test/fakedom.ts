/** As much of an element as a page needs. The tests run without a browser. */
export class Node extends EventTarget {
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
  focus(): void {}
  append(...items: (Node | string)[]): void { this.children.push(...items) }
  replaceChildren(...items: (Node | string)[]): void { [this.own, this.children] = ['', items] }
  all(): Node[] { return [this, ...this.children.flatMap((item) => (typeof item === 'string' ? [] : item.all()))] }
}

export const fakeDocument = { createElement: (tag: string) => new Node(tag), createElementNS: (_: string, tag: string) => new Node(tag) }
