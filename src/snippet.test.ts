/**
 * Jetti browser snippet — runtime tests.
 * Copyright (c) 2026 Navamaco LLC
 * Licensed under the MIT License. See the LICENSE file in the repository root for terms.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCopperSnippetRuntime, type CopperSnippetRuntime } from './index'
import { createBrowserSnippetSource } from './browser-snippet'

describe('browser-snippet source', () => {
  // Inline CSS data URIs that contain ' or " can silently terminate the
  // surrounding JS string literal in the snippet template, producing a
  // syntactically broken /snippet.js that fails to execute on every customer
  // page. Parse-only check so the regression surfaces without booting JSDOM.
  it('produces JS that parses without syntax errors', () => {
    expect(() => new Function(createBrowserSnippetSource())).not.toThrow()
  })
})

function installRects(document: Document) {
  const rects = new WeakMap<Element, DOMRect>()

  vi.spyOn(window, 'getComputedStyle').mockImplementation((element: Element) => {
    const style = element.getAttribute('style') ?? ''
    const hidden =
      element.hasAttribute('hidden') ||
      /display\s*:\s*none/i.test(style) ||
      /visibility\s*:\s*hidden/i.test(style)

    return {
      display: hidden ? 'none' : 'block',
      visibility: hidden ? 'hidden' : 'visible',
      opacity: /opacity\s*:\s*0(?:[; ]|$)/i.test(style) ? '0' : '1',
    } as CSSStyleDeclaration
  })

  Array.from(document.querySelectorAll('*')).forEach((element, index) => {
    rects.set(element, DOMRect.fromRect({ x: index * 2, y: index * 3, width: 120, height: 24 }))
  })

  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function getRect(this: Element) {
    return rects.get(this) ?? DOMRect.fromRect({ x: 0, y: 0, width: 80, height: 20 })
  })
}

describe('Copper snippet runtime', () => {
  const runtimes: CopperSnippetRuntime[] = []

  function trackRuntime(runtime: CopperSnippetRuntime): CopperSnippetRuntime {
    runtimes.push(runtime)
    return runtime
  }

  beforeEach(() => {
    runtimes.length = 0
  })

  afterEach(() => {
    while (runtimes.length) {
      const runtime = runtimes.pop()
      runtime?.destroy()
    }
  })

  it('scans visible text and images with stable matching hints', () => {
    document.body.innerHTML = `
      <main id="home" class="marketing page">
        <h1 class="hero-title">Launch faster with Copper</h1>
        <a class="cta primary" href="/demo">Book a demo</a>
        <button class="buy-button">Start now</button>
        <div class="lede">Trusted by product teams</div>
        <img id="hero-image" class="photo hero" src="/hero.jpg" alt="Copper dashboard" aria-label="Hero product preview">
        <div data-copper-ui="toolbar"><p>Copper overlay text</p></div>
        <script>window.__copper = true</script>
        <style>.hero { color: red; }</style>
      </main>
    `
    installRects(document)

    const runtime = trackRuntime(createCopperSnippetRuntime({ document, window }))

    const items = runtime.scan()

    expect(items.map((item) => item.kind)).toEqual(['text', 'text', 'text', 'text', 'image'])
    expect(items.map((item) => item.text ?? item.alt)).toEqual([
      'Launch faster with Copper',
      'Book a demo',
      'Start now',
      'Trusted by product teams',
      'Copper dashboard',
    ])

    const heading = items.find((item) => item.text === 'Launch faster with Copper')
    expect(heading).toMatchObject({
      tag: 'h1',
      id: expect.any(String),
      hints: expect.objectContaining({
        tag: 'h1',
        textFingerprint: expect.any(String),
        classes: ['hero-title'],
        ancestorId: 'home',
        domPath: expect.stringContaining('main#home'),
        nearbyText: expect.stringContaining('Book a demo'),
        rect: expect.objectContaining({ width: 120, height: 24 }),
        viewport: expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) }),
      }),
    })

    const image = items.find((item) => item.kind === 'image')
    expect(image).toMatchObject({
      tag: 'img',
      src: expect.stringContaining('/hero.jpg'),
      hints: expect.objectContaining({
        elementId: 'hero-image',
        src: expect.stringContaining('/hero.jpg'),
        accessibleLabel: 'Hero product preview',
        classes: ['photo', 'hero'],
      }),
    })
  })

  it('ignores hidden, empty, form, script, style, and Copper UI content', () => {
    document.body.innerHTML = `
      <section>
        <p>Visible paragraph</p>
        <p hidden>Hidden paragraph</p>
        <p style="display: none">Display none paragraph</p>
        <p style="visibility: hidden">Invisible paragraph</p>
        <p style="opacity: 0">Transparent paragraph</p>
        <p>   </p>
        <input value="Input copy">
        <textarea>Textarea copy</textarea>
        <select><option>Select copy</option></select>
        <script>Script copy</script>
        <style>.copy { content: "Style copy"; }</style>
        <div class="copper-root"><p>Toolbar copy</p><img src="/toolbar.png" alt="Toolbar"></div>
        <img src="/visible.png" alt="Visible image">
        <img hidden src="/hidden.png" alt="Hidden image">
      </section>
    `
    installRects(document)

    const runtime = trackRuntime(
      createCopperSnippetRuntime({
        document,
        window,
        copperRootSelector: '.copper-root',
      }),
    )

    expect(runtime.scan().map((item) => item.text ?? item.alt)).toEqual([
      'Visible paragraph',
      'Visible image',
    ])
  })

  it('applies text and image patches in place by fingerprint without cloning the page', () => {
    document.body.innerHTML = `
      <article>
        <h2 class="headline">Original headline</h2>
        <img class="hero" src="/before.jpg" alt="Before image">
      </article>
    `
    installRects(document)

    const runtime = trackRuntime(createCopperSnippetRuntime({ document, window }))
    const scanned = runtime.scan()
    const headline = scanned.find((item) => item.kind === 'text')
    const image = scanned.find((item) => item.kind === 'image')
    const originalArticle = document.querySelector('article')
    const originalHeading = document.querySelector('h2')
    const originalImage = document.querySelector('img')

    expect(runtime.applyTextPatch({ fingerprint: headline?.fingerprint ?? '', text: 'Edited headline' })).toBe(true)
    expect(runtime.applyImagePatch({ fingerprint: image?.fingerprint ?? '', src: '/after.jpg', alt: 'After image' })).toBe(true)

    expect(document.querySelector('article')).toBe(originalArticle)
    expect(document.querySelector('h2')).toBe(originalHeading)
    expect(document.querySelector('img')).toBe(originalImage)
    expect(originalHeading).toHaveTextContent('Edited headline')
    expect(originalImage).toHaveAttribute('src', '/after.jpg')
    expect(originalImage).toHaveAttribute('alt', 'After image')
  })

  it('refuses text edits on SVG-rooted text, icon-only links, and empty-text buttons', () => {
    document.body.innerHTML = `
      <main>
        <h1>Editable headline</h1>
        <p>Editable paragraph</p>
        <a class="icon-link" href="/"><svg width="20" height="20"><title>Logo</title></svg></a>
        <a class="logo-link" href="/"><svg><text>Brand wordmark</text></svg></a>
        <a class="link-with-text" href="/about">About<svg width="12" height="12"></svg></a>
        <button class="icon-button"><svg width="14" height="14"></svg></button>
        <button class="empty-button"></button>
        <button class="real-button">Start now</button>
        <svg width="40" height="40">
          <text>Hero SVG copy</text>
        </svg>
      </main>
    `
    installRects(document)
    const onEvent = vi.fn()

    const runtime = createCopperSnippetRuntime({ document, window, onEvent })
    const scanned = runtime.scan()
    const texts = scanned.map((item) => item.text ?? item.alt)

    expect(texts).toEqual(['Editable headline', 'Editable paragraph', 'About', 'Start now'])
    expect(texts).not.toContain('Brand wordmark')
    expect(texts).not.toContain('Hero SVG copy')

    // Try to apply patches against the rejected nodes by their textual fingerprint —
    // none should be indexed, so applyTextPatch returns false and no text_patch is emitted.
    onEvent.mockClear()
    expect(runtime.applyTextPatch({ fingerprint: 'svg-text', text: 'Hijacked' })).toBe(false)
    expect(runtime.applyTextPatch({ id: 'icon-link', text: 'Hijacked' })).toBe(false)
    expect(runtime.applyTextPatch({ id: 'empty-button', text: 'Hijacked' })).toBe(false)
    expect(onEvent.mock.calls.some(([event]) => event.type === 'text_patch')).toBe(false)
  })

  it('emits page visit, patch, comment, and heartbeat events through callbacks', () => {
    document.body.innerHTML = `
      <main>
        <p>Original copy</p>
        <img src="/before.jpg" alt="Before image">
      </main>
    `
    window.history.replaceState(null, '', '/pricing')
    installRects(document)
    const onEvent = vi.fn()

    const runtime = trackRuntime(
      createCopperSnippetRuntime({
        document,
        window,
        onEvent,
        heartbeatMs: 0,
        now: () => 12345,
      }),
    )
    const [text, image] = runtime.scan()

    runtime.applyTextPatch({ id: text.id, text: 'Updated copy' })
    runtime.applyImagePatch({ id: image.id, src: '/after.jpg' })
    runtime.comment({ id: text.id, message: 'This should mention pricing.' })
    runtime.heartbeat()

    expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual([
      'install_ping',
      'page_visit',
      'text_patch',
      'image_patch',
      'comment',
      'heartbeat',
    ])
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'install_ping',
        timestamp: 12345,
        payload: expect.objectContaining({
          installContext: expect.objectContaining({
            snippetVersion: expect.any(String),
            documentReadyState: expect.any(String),
          }),
        }),
      }),
    )
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'page_visit',
        timestamp: 12345,
        url: expect.stringContaining('/pricing'),
      }),
    )
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'text_patch',
        targetId: text.id,
        fingerprint: text.fingerprint,
        payload: expect.objectContaining({
          text: 'Updated copy',
          patch: expect.objectContaining({
            kind: 'text',
            text: 'Updated copy',
            fingerprint: text.fingerprint,
            hints: expect.objectContaining({ domPath: expect.any(String) }),
          }),
        }),
      }),
    )
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'image_patch',
        targetId: image.id,
        fingerprint: image.fingerprint,
        payload: expect.objectContaining({
          src: '/after.jpg',
          patch: expect.objectContaining({
            kind: 'image',
            src: '/after.jpg',
            fingerprint: image.fingerprint,
            hints: expect.objectContaining({ domPath: expect.any(String) }),
          }),
        }),
      }),
    )
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'comment',
        targetId: text.id,
        payload: expect.objectContaining({ message: 'This should mention pricing.' }),
      }),
    )
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'heartbeat' }))
  })

  it('strips srcset and removes <picture> sources when applying an image patch so logos actually swap', () => {
    // Logos almost always carry a retina srcset or sit inside a <picture>
    // with avif/webp <source> siblings. The browser's resource-selection
    // picks from those before falling back to <img src>, so assigning src
    // alone leaves the original logo visible. This locks the fix in.
    document.body.innerHTML = `
      <main>
        <header>
          <img id="retina-logo" src="/logo.png" srcset="/logo.png 1x, /logo@2x.png 2x" alt="Brand">
        </header>
        <picture>
          <source id="hero-source" srcset="/hero.avif" type="image/avif">
          <img id="hero-img" src="/hero.png" alt="Hero">
        </picture>
      </main>
    `
    installRects(document)
    const runtime = trackRuntime(createCopperSnippetRuntime({ document, window, onEvent: vi.fn() }))
    const scanned = runtime.scan()
    const retinaSnapshot = scanned.find((item) => item.kind === 'image' && item.tag === 'img' && item.alt === 'Brand')
    const heroSnapshot = scanned.find((item) => item.kind === 'image' && item.tag === 'img' && item.alt === 'Hero')
    expect(retinaSnapshot).toBeTruthy()
    expect(heroSnapshot).toBeTruthy()

    expect(runtime.applyImagePatch({ id: retinaSnapshot!.id, src: '/uploads/assets/asset_1/replacement.png' })).toBe(true)
    expect(runtime.applyImagePatch({ id: heroSnapshot!.id, src: '/uploads/assets/asset_2/replacement.jpg' })).toBe(true)

    const retina = document.getElementById('retina-logo') as HTMLImageElement
    expect(retina.getAttribute('src')).toBe('/uploads/assets/asset_1/replacement.png')
    expect(retina.hasAttribute('srcset')).toBe(false)

    const hero = document.getElementById('hero-img') as HTMLImageElement
    expect(hero.getAttribute('src')).toBe('/uploads/assets/asset_2/replacement.jpg')
    expect(document.getElementById('hero-source')).toBeNull()
    const remainingSources = (hero.parentElement as HTMLElement).querySelectorAll('source')
    expect(remainingSources.length).toBe(0)
  })

  it('emits a fresh page_visit when an SPA pushState changes the URL', () => {
    document.body.innerHTML = '<main><p>SPA root</p></main>'
    window.history.replaceState(null, '', '/spa-base')
    installRects(document)
    const onEvent = vi.fn()
    let clock = 1000
    const runtime = trackRuntime(
      createCopperSnippetRuntime({
        document,
        window,
        onEvent,
        heartbeatMs: 0,
        now: () => clock,
      }),
    )

    // Init emits install_ping then page_visit (Pass 1 + base behavior).
    expect(onEvent).toHaveBeenCalledTimes(2)
    expect(onEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: 'install_ping' }),
    )
    expect(onEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'page_visit', url: expect.stringContaining('/spa-base') }),
    )

    clock += 200
    window.history.pushState({}, '', '/dashboard')

    expect(onEvent).toHaveBeenCalledTimes(3)
    expect(onEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'page_visit',
        url: expect.stringContaining('/dashboard'),
        payload: expect.objectContaining({ source: 'spa-pushstate' }),
      }),
    )
    runtime.heartbeat()
    expect(onEvent).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'heartbeat' }))
  })

  it('debounces duplicate SPA emissions for the same URL within 50ms', () => {
    document.body.innerHTML = '<main></main>'
    window.history.replaceState(null, '', '/spa-debounce')
    installRects(document)
    const onEvent = vi.fn()
    let clock = 5_000
    trackRuntime(
      createCopperSnippetRuntime({
        document,
        window,
        onEvent,
        heartbeatMs: 0,
        now: () => clock,
      }),
    )

    onEvent.mockClear()

    // Two rapid pushState calls within 50ms for the same href should
    // dedupe to a single page_visit.
    clock += 5
    window.history.pushState({}, '', '/spa-debounced-target')
    clock += 10
    window.history.pushState({}, '', '/spa-debounced-target')

    const spaCalls = onEvent.mock.calls.filter(([event]) => event.type === 'page_visit')
    expect(spaCalls).toHaveLength(1)
    expect(spaCalls[0][0].payload).toMatchObject({ source: 'spa-pushstate' })

    // After the debounce window, a fresh emission for a different URL fires.
    clock += 100
    window.history.pushState({}, '', '/spa-next')
    const allSpaCalls = onEvent.mock.calls.filter(([event]) => event.type === 'page_visit')
    expect(allSpaCalls).toHaveLength(2)
    expect(allSpaCalls[1][0].url).toContain('/spa-next')
  })

  it('emits page_visit on popstate', () => {
    document.body.innerHTML = '<main></main>'
    window.history.replaceState(null, '', '/popstate-base')
    installRects(document)
    const onEvent = vi.fn()
    let clock = 9_000
    trackRuntime(
      createCopperSnippetRuntime({
        document,
        window,
        onEvent,
        heartbeatMs: 0,
        now: () => clock,
      }),
    )

    onEvent.mockClear()

    clock += 100
    // Simulate user back/forward navigation: jsdom doesn't auto-fire
    // popstate for history method calls, so we change the URL underneath
    // (to model the browser updating it) and then dispatch the event.
    window.history.replaceState(null, '', '/popstate-target')
    onEvent.mockClear()
    clock += 200
    window.dispatchEvent(new PopStateEvent('popstate'))

    const popstateCalls = onEvent.mock.calls.filter(
      ([event]) => event.type === 'page_visit' && event.payload?.source === 'spa-popstate',
    )
    expect(popstateCalls).toHaveLength(1)
    expect(popstateCalls[0][0].url).toContain('/popstate-target')
  })

  // Note: the typed runtime here exposes onEvent as the only side-effect
  // hook, so retry/backoff lives in the production browser-snippet.ts
  // string template and is exercised end-to-end by the JSDOM tests in
  // src/server/copper-api.test.ts plus npm run smoke:snippet-events.
  // We keep this comment so future readers know where retry coverage
  // sits in case they expect a typed-runtime test here.
})
