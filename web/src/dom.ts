export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: {
    class?: string
    text?: string
    attrs?: Record<string, string>
    children?: Array<Node | string>
  } = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (options.class) node.className = options.class
  if (options.attrs) {
    for (const [key, value] of Object.entries(options.attrs)) node.setAttribute(key, value)
  }
  if (options.children) node.append(...options.children)
  else if (options.text !== undefined) node.textContent = options.text
  return node
}

export function externalLink(href: string, text: string, className?: string): HTMLAnchorElement {
  return el('a', {
    class: className,
    text,
    attrs: { href, target: '_blank', rel: 'noreferrer' },
  })
}

export function field(label: string, control: HTMLElement, hint?: string): HTMLLabelElement {
  const children: Array<Node | string> = [el('span', { text: label }), control]
  if (hint) children.push(el('small', { text: hint }))
  return el('label', { class: 'field', children })
}

export function input(options: { id?: string; value?: string; placeholder?: string; spellcheck?: boolean }): HTMLInputElement {
  const node = el('input', {
    attrs: {
      ...(options.id ? { id: options.id } : {}),
      ...(options.placeholder ? { placeholder: options.placeholder } : {}),
      spellcheck: 'false',
      autocomplete: 'off',
    },
  })
  if (options.value !== undefined) node.value = options.value
  return node
}

export function shortAddress(address: string): string {
  if (address.length < 12) return address
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/**
 * A code block in a Mac terminal window. The title is the shell that runs it, or the file it goes in. The three lights
 * of the window are drawn in styles.css.
 */
export function terminal(title: string, code: string): HTMLElement {
  return el('figure', { class: 'term', children: [el('figcaption', { class: 'term-bar', text: title }), el('pre', { text: code })] })
}

/** The Custos eye, the one thing on the site that keeps its own colour. Each copy on a page needs its own gradient id. */
export function logoMark(id = 'custos-mark'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 32 32')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'logo-mark')
  const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs')
  const grad = document.createElementNS('http://www.w3.org/2000/svg', 'linearGradient')
  grad.setAttribute('id', id)
  grad.setAttribute('x1', '0')
  grad.setAttribute('y1', '0')
  grad.setAttribute('x2', '1')
  grad.setAttribute('y2', '1')
  for (const [offset, color] of [['0%', '#ff4d5e'], ['100%', '#ff9a5a']] as const) {
    const stop = document.createElementNS('http://www.w3.org/2000/svg', 'stop')
    stop.setAttribute('offset', offset)
    stop.setAttribute('stop-color', color)
    grad.append(stop)
  }
  defs.append(grad)
  const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  circle.setAttribute('cx', '16')
  circle.setAttribute('cy', '16')
  circle.setAttribute('r', '14')
  circle.setAttribute('fill', `url(#${id})`)
  const eye = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  eye.setAttribute('cx', '16')
  eye.setAttribute('cy', '15')
  eye.setAttribute('r', '4.2')
  eye.setAttribute('fill', '#1a060c')
  const glint = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  glint.setAttribute('cx', '17.4')
  glint.setAttribute('cy', '13.6')
  glint.setAttribute('r', '1.3')
  glint.setAttribute('fill', '#fff6f4')
  svg.append(defs, circle, eye, glint)
  return svg
}
