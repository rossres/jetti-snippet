# Jetti browser snippet

The script that runs on customer websites during a [Jetti](https://jetti.co) review session.

**MIT-licensed.** Read it, audit it, fork it.

## What this is

When a developer signs up at [jetti.co](https://jetti.co) and sends a review link to a non-technical stakeholder (a client, a designer, a founder), the stakeholder opens the developer's live site and edits it directly — rewrites copy, swaps photos, drops pinned comments where they mean them. The developer gets a clean Markdown writeup they can paste into Claude or Codex.

The thing that makes that work on the customer's site is **this snippet**. It's a single `<script>` tag the developer installs once. The snippet handles:

- Element fingerprinting (so edits survive page changes)
- Inline text editing UI
- Image replacement with uploaded files
- Pinned comments with coordinates + nearby-text capture
- A reviewer chrome that gates the editing UI on consent + activation
- Activation handshake against the Jetti backend
- Patch application on subsequent page loads (so edits persist)

Because the snippet runs on someone else's website and reads the DOM, **trust matters**. This repo exists so anyone pasting it onto their site can audit what it's doing.

## How to use it

The easiest path: install Jetti as an agent skill via Claude or Codex:

```
install jetti from https://jetti.co/install.md
```

The agent will drop the snippet onto your site for you. The script tag it generates loads from `https://jetti.co/snippet.js` — the same code in this repo, served from Jetti's infrastructure with the activation backend wired up.

The harder path: self-host. The snippet calls back to a server for session state, activation tokens, patch storage, and Vibe Assist copy suggestions. That backend is proprietary and not in this repo. If you want to run the snippet without Jetti's backend, you'd need to build your own — what's here is the browser runtime only.

## Build + test

```
npm install
npm test
```

The snippet is a TypeScript module that exports a function returning the snippet source as a string. The function `createBrowserSnippetSource()` in `src/browser-snippet.ts` is what Jetti's server calls when a request comes in for `/snippet.js`. The returned string is the JavaScript that runs in the customer's browser.

`src/index.ts` contains the TypeScript types and runtime contract that's shared between the snippet and the backend.

## Contributing

Open an issue or a PR. Things we'd particularly value help on:

- **Framework auto-install adapters.** The snippet itself is framework-agnostic, but the agent install flow has to know how to inject a script tag into different stacks. Today Vite and plain HTML auto-detect. Next.js, Webflow, Shopify, GTM, and others need adapter logic — manual paste works as a fallback.
- **Edge-case capture coverage.** Editable-type gaps (Shadow DOM, SVG sprites, canvas-rendered text, Lottie, icon fonts) — see `Editable-type coverage gaps` for the current list of what works and what doesn't.
- **Reliability hardening.** Race conditions, CORS edge cases, framework rerender survival, ad blocker behavior.

## License

MIT. See [LICENSE](./LICENSE).

Copyright (c) 2026 Navamaco LLC.

## About the boundary

This repo contains the snippet only. The Jetti backend (session management, billing, Vibe Assist prompts, patch apply pipeline, comment pin coordinate system, handoff Markdown formatting) lives in a separate proprietary repo. The snippet is MIT-licensed because it runs on customer websites and needs to be auditable. The backend is the hosted-service business and stays closed.

Questions: ross@jetti.co.
