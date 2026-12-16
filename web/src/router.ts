import { normalizePath } from './routes'

type Listener = (path: string) => void

let listener: Listener | null = null

export function onRoute(next: Listener): void {
  listener = next
  window.addEventListener('popstate', () => listener?.(currentPath()))
}

export function navigate(path: string): void {
  const url = new URL(path, location.origin)
  const next = `${normalizePath(url.pathname)}${url.hash}`
  const current = `${normalizePath(location.pathname)}${location.hash}`
  if (current !== next) history.pushState(null, '', next)
  listener?.(currentPath())
}

/** Same normalisation as the Worker (routes.ts normalizePath): every trailing slash goes, so /docs// is /docs. */
export function currentPath(): string {
  return normalizePath(location.pathname)
}

export function routeLink(href: string, text: string, className?: string): HTMLAnchorElement {
  const link = document.createElement('a')
  link.href = href
  link.textContent = text
  if (className) link.className = className
  link.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
    event.preventDefault()
    navigate(href)
  })
  return link
}
