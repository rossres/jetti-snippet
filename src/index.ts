/**
 * Jetti browser snippet — TypeScript types and runtime contract.
 * Copyright (c) 2026 Navamaco LLC
 * Licensed under the MIT License. See the LICENSE file in the repository root for terms.
 */
export type CopperSnippetEventType = 'page_visit' | 'text_patch' | 'image_patch' | 'comment' | 'heartbeat' | 'install_ping'

const SNIPPET_VERSION = '2026.05.08'

export type CopperElementKind = 'text' | 'image'

export interface CopperSnippetEvent {
  type: CopperSnippetEventType
  timestamp: number
  url: string
  targetId?: string
  fingerprint?: string
  payload?: Record<string, unknown>
}

export interface CopperElementHints {
  tag: string
  textFingerprint?: string
  elementId?: string
  ancestorId?: string
  accessibleLabel?: string
  classes: string[]
  href?: string
  src?: string
  domPath: string
  nearbyText?: string
  rect?: {
    x: number
    y: number
    width: number
    height: number
  }
  viewport?: {
    width: number
    height: number
    scrollX: number
    scrollY: number
    devicePixelRatio: number
  }
}

export interface CopperElementSnapshot {
  id: string
  fingerprint: string
  kind: CopperElementKind
  tag: string
  text?: string
  src?: string
  alt?: string
  href?: string
  hints: CopperElementHints
}

export interface CopperSnippetRuntimeOptions {
  document?: Document
  window?: Window
  copperRootSelector?: string
  heartbeatMs?: number
  now?: () => number
  onEvent?: (event: CopperSnippetEvent) => void
  /** Debounce window for SPA navigation events. Defaults to 50ms. */
  spaDebounceMs?: number
}

export interface CopperTextPatch {
  id?: string
  fingerprint?: string
  text: string
}

export interface CopperImagePatch {
  id?: string
  fingerprint?: string
  src: string
  alt?: string
}

export interface CopperComment {
  id?: string
  fingerprint?: string
  message: string
}

export interface CopperSnippetRuntime {
  scan: () => CopperElementSnapshot[]
  applyTextPatch: (patch: CopperTextPatch) => boolean
  applyImagePatch: (patch: CopperImagePatch) => boolean
  comment: (comment: CopperComment) => boolean
  heartbeat: () => void
  destroy: () => void
}

interface IndexedElement {
  element: Element
  snapshot: CopperElementSnapshot
}

const SHOW_ELEMENT = 1
const FILTER_ACCEPT = 1
const FILTER_REJECT = 2
const TEXT_NODE = 3

const DEFAULT_COPPER_ROOT_SELECTOR = [
  '[data-copper-ui]',
  '[data-copper-root]',
  '[data-copper-snippet]',
  '.copper-root',
  '.copper-ui',
  '#copper-root',
].join(',')

const IGNORED_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'input',
  'textarea',
  'select',
  'option',
  'svg',
])

const TEXT_CONTAINER_TAGS = new Set([
  'a',
  'abbr',
  'address',
  'article',
  'aside',
  'b',
  'blockquote',
  'button',
  'caption',
  'cite',
  'code',
  'dd',
  'del',
  'details',
  'dfn',
  'div',
  'dt',
  'em',
  'figcaption',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'i',
  'label',
  'legend',
  'li',
  'main',
  'mark',
  'nav',
  'p',
  'pre',
  'q',
  's',
  'section',
  'small',
  'span',
  'strong',
  'summary',
  'td',
  'th',
  'time',
])

export function createCopperSnippetRuntime(options: CopperSnippetRuntimeOptions = {}): CopperSnippetRuntime {
  const doc = options.document ?? globalThis.document
  const win = options.window ?? globalThis.window
  const now = options.now ?? (() => Date.now())
  const spaDebounceMs = options.spaDebounceMs ?? 50
  const copperRootSelector = joinSelectors(DEFAULT_COPPER_ROOT_SELECTOR, options.copperRootSelector)
  const index = new Map<string, IndexedElement>()
  let heartbeatTimer: number | undefined
  let lastSpaHref = ''
  let lastSpaTime = 0
  let spaCleanup: (() => void) | undefined

  function emit(type: CopperSnippetEventType, details: Partial<CopperSnippetEvent> = {}) {
    options.onEvent?.({
      type,
      timestamp: now(),
      url: win.location.href,
      ...details,
    })
  }

  function emitSpaPageVisit(source: 'spa-pushstate' | 'spa-replacestate' | 'spa-popstate') {
    const href = win.location.href
    const stamp = now()
    if (href === lastSpaHref && stamp - lastSpaTime < spaDebounceMs) {
      return
    }
    lastSpaHref = href
    lastSpaTime = stamp
    emit('page_visit', {
      payload: { title: doc.title, source },
    })
  }

  function installSpaNavigationHooks() {
    const history = win.history as History & {
      pushState: History['pushState']
      replaceState: History['replaceState']
    }
    const originalPushState = history.pushState
    const originalReplaceState = history.replaceState

    function patchedPushState(this: History, ...args: Parameters<History['pushState']>) {
      const result = originalPushState.apply(this, args)
      emitSpaPageVisit('spa-pushstate')
      return result
    }
    function patchedReplaceState(this: History, ...args: Parameters<History['replaceState']>) {
      const result = originalReplaceState.apply(this, args)
      emitSpaPageVisit('spa-replacestate')
      return result
    }

    history.pushState = patchedPushState as History['pushState']
    history.replaceState = patchedReplaceState as History['replaceState']

    const onPopState = () => emitSpaPageVisit('spa-popstate')
    win.addEventListener('popstate', onPopState)

    return () => {
      // Only unpatch if we're still the active patch (defensive in case
      // userland wrapped on top).
      if (history.pushState === (patchedPushState as History['pushState'])) {
        history.pushState = originalPushState
      }
      if (history.replaceState === (patchedReplaceState as History['replaceState'])) {
        history.replaceState = originalReplaceState
      }
      win.removeEventListener('popstate', onPopState)
    }
  }

  function scan() {
    index.clear()
    const snapshots: CopperElementSnapshot[] = []
    const root = doc.body
    if (!root) {
      return snapshots
    }

    const walker = doc.createTreeWalker(root, SHOW_ELEMENT, {
      acceptNode: (node) => {
        const element = node as Element
        if (shouldSkipSubtree(element, copperRootSelector)) {
          return FILTER_REJECT
        }
        return FILTER_ACCEPT
      },
    })

    for (let current = walker.currentNode as Element | null; current; current = walker.nextNode() as Element | null) {
      if (current !== root && isImageElement(current) && isScannableImage(current, win)) {
        snapshots.push(indexSnapshot(current, createImageSnapshot(current, doc, win)))
        continue
      }

      if (current !== root && isScannableTextElement(current, win, copperRootSelector)) {
        snapshots.push(indexSnapshot(current, createTextSnapshot(current, doc, win)))
      }
    }

    return snapshots
  }

  function indexSnapshot(element: Element, snapshot: CopperElementSnapshot) {
    index.set(snapshot.id, { element, snapshot })
    index.set(snapshot.fingerprint, { element, snapshot })
    return snapshot
  }

  function findTarget(id?: string, fingerprint?: string) {
    if (id) {
      return index.get(id)
    }
    if (fingerprint) {
      return index.get(fingerprint)
    }
    return undefined
  }

  function applyTextPatch(patch: CopperTextPatch) {
    const target = findTarget(patch.id, patch.fingerprint)
    if (!target || target.snapshot.kind !== 'text') {
      return false
    }

    target.element.textContent = patch.text
    emit('text_patch', {
      targetId: target.snapshot.id,
      fingerprint: target.snapshot.fingerprint,
      payload: {
        text: patch.text,
        previousText: target.snapshot.text,
        patch: {
          kind: 'text',
          targetId: target.snapshot.id,
          fingerprint: target.snapshot.fingerprint,
          text: patch.text,
          previousText: target.snapshot.text,
          hints: target.snapshot.hints,
        },
      },
    })
    target.snapshot.text = patch.text
    return true
  }

  function applyImagePatch(patch: CopperImagePatch) {
    const target = findTarget(patch.id, patch.fingerprint)
    if (!target || target.snapshot.kind !== 'image' || !isImageElement(target.element)) {
      return false
    }

    const image = target.element
    const previousSrc = image.getAttribute('src') ?? ''
    const previousAlt = image.getAttribute('alt') ?? ''
    applyReplacementImageSrc(image, patch.src)
    if (patch.alt !== undefined) {
      image.setAttribute('alt', patch.alt)
    }

    emit('image_patch', {
      targetId: target.snapshot.id,
      fingerprint: target.snapshot.fingerprint,
      payload: {
        src: patch.src,
        alt: patch.alt,
        previousSrc,
        previousAlt,
        patch: {
          kind: 'image',
          targetId: target.snapshot.id,
          fingerprint: target.snapshot.fingerprint,
          src: patch.src,
          alt: patch.alt,
          previousSrc,
          previousAlt,
          hints: target.snapshot.hints,
        },
      },
    })
    target.snapshot.src = image.currentSrc || image.src || patch.src
    target.snapshot.alt = image.getAttribute('alt') ?? ''
    return true
  }

  function comment(commentInput: CopperComment) {
    const target = findTarget(commentInput.id, commentInput.fingerprint)
    if (!target) {
      return false
    }

    emit('comment', {
      targetId: target.snapshot.id,
      fingerprint: target.snapshot.fingerprint,
      payload: { message: commentInput.message },
    })
    return true
  }

  function heartbeat() {
    emit('heartbeat')
  }

  function destroy() {
    if (heartbeatTimer !== undefined) {
      win.clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
    if (spaCleanup) {
      spaCleanup()
      spaCleanup = undefined
    }
    index.clear()
  }

  emit('install_ping', {
    payload: {
      installContext: {
        userAgent: typeof win.navigator !== 'undefined' ? win.navigator.userAgent : undefined,
        snippetVersion: SNIPPET_VERSION,
        documentReadyState: doc.readyState,
      },
    },
  })
  emit('page_visit')
  // Seed SPA debounce with the initial URL so an immediate replaceState
  // during SPA hydration does not double-emit page_visit.
  lastSpaHref = win.location.href
  lastSpaTime = now()

  spaCleanup = installSpaNavigationHooks()

  if (options.heartbeatMs && options.heartbeatMs > 0) {
    heartbeatTimer = win.setInterval(heartbeat, options.heartbeatMs)
  }

  return {
    scan,
    applyTextPatch,
    applyImagePatch,
    comment,
    heartbeat,
    destroy,
  }
}

function joinSelectors(...selectors: Array<string | undefined>) {
  return selectors.filter(Boolean).join(',')
}

function shouldSkipSubtree(element: Element, copperRootSelector: string) {
  const tag = element.tagName.toLowerCase()
  return IGNORED_TAGS.has(tag) || Boolean(copperRootSelector && element.matches(copperRootSelector))
}

function isScannableTextElement(element: Element, win: Window, copperRootSelector: string) {
  const tag = element.tagName.toLowerCase()
  if (!TEXT_CONTAINER_TAGS.has(tag) || shouldSkipSubtree(element, copperRootSelector) || !isVisible(element, win)) {
    return false
  }

  // Refuse anything inside an inline <svg>. Framer's logo-as-SVG-link drifts under hydration,
  // so emitting a patch on a node within an SVG almost always misses replay.
  if (typeof element.closest === 'function' && element.closest('svg')) {
    return false
  }

  // Refuse icon-only anchors (no direct text node, only child elements like <svg>).
  // directVisibleText() reads only the immediate TEXT_NODE children, so an <a> wrapping
  // just an <svg> has no direct text and is rejected here. An <a> with text alongside
  // icon children still has a direct text node so stays editable. Stripe's empty-text
  // nav <button> is rejected for the same reason.
  const directText = directVisibleText(element, win)
  if (!directText) {
    return false
  }

  return !Array.from(element.children).some((child) => {
    if (shouldSkipSubtree(child, copperRootSelector) || !isVisible(child, win)) {
      return false
    }
    return directVisibleText(child, win).length > 0
  })
}

function isScannableImage(element: HTMLImageElement, win: Window) {
  const src = element.getAttribute('src') ?? element.currentSrc
  return isVisible(element, win) && Boolean(src.trim())
}

function isVisible(element: Element, win: Window): boolean {
  if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') {
    return false
  }

  const style = win.getComputedStyle(element)
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false
  }

  return !element.parentElement || isVisible(element.parentElement, win)
}

function directVisibleText(element: Element, win: Window) {
  return Array.from(element.childNodes)
    .filter((node) => node.nodeType === TEXT_NODE)
    .map((node) => normalizeText(node.textContent ?? ''))
    .filter(Boolean)
    .join(' ')
}

function createTextSnapshot(element: Element, doc: Document, win: Window): CopperElementSnapshot {
  const text = directVisibleText(element, win)
  const hints = createHints(element, text, doc, win)
  const fingerprint = createFingerprint(hints)

  return {
    id: targetId(fingerprint),
    fingerprint,
    kind: 'text',
    tag: hints.tag,
    text,
    href: isAnchorElement(element) ? element.href : undefined,
    hints,
  }
}

function createImageSnapshot(element: HTMLImageElement, doc: Document, win: Window): CopperElementSnapshot {
  const alt = normalizeText(element.getAttribute('alt') ?? '')
  const hints = createHints(element, alt, doc, win)
  const fingerprint = createFingerprint(hints)

  return {
    id: targetId(fingerprint),
    fingerprint,
    kind: 'image',
    tag: hints.tag,
    src: element.currentSrc || element.src || element.getAttribute('src') || '',
    alt,
    hints,
  }
}

function createHints(element: Element, text: string, doc: Document, win: Window): CopperElementHints {
  return {
    tag: element.tagName.toLowerCase(),
    textFingerprint: text ? hashString(normalizeForHash(text)) : undefined,
    elementId: element.id || undefined,
    ancestorId: nearestAncestorId(element),
    accessibleLabel: accessibleLabel(element, doc),
    classes: Array.from(element.classList),
    href: isAnchorElement(element) ? element.href : undefined,
    src: isImageElement(element) ? element.currentSrc || element.src || element.getAttribute('src') || undefined : undefined,
    domPath: domPath(element, doc),
    nearbyText: nearbyText(element, win),
    rect: rectHint(element),
    viewport: viewportHint(win),
  }
}

function createFingerprint(hints: CopperElementHints) {
  return hashString(
    [
      hints.tag,
      hints.textFingerprint ?? '',
      hints.elementId ?? '',
      hints.ancestorId ?? '',
      hints.accessibleLabel ?? '',
      hints.classes.join('.'),
      hints.href ?? '',
      hints.src ?? '',
      hints.domPath,
      hints.nearbyText ?? '',
      rectFingerprint(hints.rect),
      viewportFingerprint(hints.viewport),
    ].join('|'),
  )
}

function targetId(fingerprint: string) {
  return `copper-${fingerprint.slice(0, 12)}`
}

function nearestAncestorId(element: Element) {
  for (let current = element.parentElement; current; current = current.parentElement) {
    if (current.id) {
      return current.id
    }
  }
  return undefined
}

function domPath(element: Element, doc: Document) {
  const parts: string[] = []
  for (let current: Element | null = element; current && current !== doc.body; current = current.parentElement) {
    const tag = current.tagName.toLowerCase()
    const id = current.id ? `#${cssSafe(current.id)}` : ''
    const classes = Array.from(current.classList)
      .slice(0, 3)
      .map((className) => `.${cssSafe(className)}`)
      .join('')
    const nth = nthOfType(current)
    parts.unshift(`${tag}${id}${classes}:nth-of-type(${nth})`)
  }
  return parts.join(' > ')
}

function cssSafe(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, '\\$&')
}

function nthOfType(element: Element) {
  let index = 1
  for (let sibling = element.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
    if (sibling.tagName === element.tagName) {
      index += 1
    }
  }
  return index
}

function nearbyText(element: Element, win: Window) {
  const textParts: string[] = []
  const previous = element.previousElementSibling
  const next = element.nextElementSibling

  if (previous) {
    textParts.push(normalizeText(previous.textContent ?? ''))
  }
  if (next) {
    textParts.push(normalizeText(next.textContent ?? ''))
  }
  if (element.parentElement) {
    textParts.push(directVisibleText(element.parentElement, win))
  }

  const joined = normalizeText(textParts.filter(Boolean).join(' '))
  return joined ? joined.slice(0, 160) : undefined
}

function accessibleLabel(element: Element, doc: Document) {
  const ariaLabel = normalizeText(element.getAttribute('aria-label') ?? '')
  if (ariaLabel) {
    return ariaLabel
  }

  const labelledBy = normalizeText(element.getAttribute('aria-labelledby') ?? '')
  if (labelledBy) {
    const label = labelledBy
      .split(/\s+/)
      .map((id) => normalizeText(doc.getElementById(id)?.textContent ?? ''))
      .filter(Boolean)
      .join(' ')
    if (label) {
      return label
    }
  }

  const title = normalizeText(element.getAttribute('title') ?? '')
  if (title) {
    return title
  }

  if (isImageElement(element)) {
    return normalizeText(element.getAttribute('alt') ?? '') || undefined
  }

  return undefined
}

function isAnchorElement(element: Element): element is HTMLAnchorElement {
  return element.tagName.toLowerCase() === 'a'
}

function isImageElement(element: Element): element is HTMLImageElement {
  return element.tagName.toLowerCase() === 'img'
}

// Logos and hero images almost always carry a `srcset` (retina) or sit inside
// a `<picture>` with `<source>` siblings (modern format hierarchy: avif/webp
// fallback to png). The browser's resource-selection algorithm picks from
// those before falling back to `src`, so assigning `src` alone leaves the
// original image visible. Strip them so the replacement actually renders.
function applyReplacementImageSrc(image: HTMLImageElement, src: string): void {
  image.setAttribute('src', src)
  if (image.hasAttribute('srcset')) image.removeAttribute('srcset')
  const parent = image.parentElement
  if (parent && parent.tagName.toLowerCase() === 'picture') {
    Array.from(parent.querySelectorAll('source')).forEach((source) => source.remove())
  }
}

function rectHint(element: Element) {
  if (!('getBoundingClientRect' in element)) {
    return undefined
  }

  const rect = element.getBoundingClientRect()
  return {
    x: roundRectNumber(rect.x),
    y: roundRectNumber(rect.y),
    width: roundRectNumber(rect.width),
    height: roundRectNumber(rect.height),
  }
}

function rectFingerprint(rect?: CopperElementHints['rect']) {
  if (!rect) {
    return ''
  }
  return [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value / 10) * 10).join(',')
}

function viewportHint(win: Window) {
  return {
    width: win.innerWidth,
    height: win.innerHeight,
    scrollX: win.scrollX,
    scrollY: win.scrollY,
    devicePixelRatio: win.devicePixelRatio || 1,
  }
}

function viewportFingerprint(viewport?: CopperElementHints['viewport']) {
  if (!viewport) {
    return ''
  }
  return [
    Math.round(viewport.width / 100) * 100,
    Math.round(viewport.height / 100) * 100,
    Math.round(viewport.scrollX / 100) * 100,
    Math.round(viewport.scrollY / 100) * 100,
  ].join(',')
}

function roundRectNumber(value: number) {
  return Math.round(value * 100) / 100
}

function normalizeText(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

function normalizeForHash(text: string) {
  return normalizeText(text).toLowerCase()
}

function hashString(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}
