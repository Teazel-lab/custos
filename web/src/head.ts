import type { PageMeta } from './routes'

function meta(attr: 'name' | 'property', key: string): HTMLMetaElement {
  let node = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`)
  if (!node) {
    node = document.createElement('meta')
    node.setAttribute(attr, key)
    document.head.append(node)
  }
  return node
}

function setMeta(attr: 'name' | 'property', key: string, content: string | null): void {
  if (content === null) document.head.querySelector(`meta[${attr}="${key}"]`)?.remove()
  else meta(attr, key).content = content
}

/** Title, description, canonical link, robots and the Open Graph / Twitter text for the current route. */
export function applyHead(page: PageMeta): void {
  document.title = page.title
  setMeta('name', 'description', page.description)
  setMeta('property', 'og:title', page.title)
  setMeta('property', 'og:description', page.description)
  setMeta('name', 'twitter:title', page.title)
  setMeta('name', 'twitter:description', page.description)
  setMeta('property', 'og:url', page.canonical)
  setMeta('name', 'robots', page.robots)
  let link = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]')
  if (page.canonical === null) {
    link?.remove()
    return
  }
  if (!link) {
    link = document.createElement('link')
    link.rel = 'canonical'
    document.head.append(link)
  }
  link.href = page.canonical
}
