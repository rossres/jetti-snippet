/**
 * Jetti browser snippet — the script that runs on customer websites.
 * Copyright (c) 2026 Navamaco LLC
 * Licensed under the MIT License. See the LICENSE file in the repository root for terms.
 */
export function createBrowserSnippetSource(): string {
  return `/*! Jetti browser snippet | (c) 2026 Navamaco LLC | MIT — https://github.com/rossres/jetti-snippet/blob/main/LICENSE */
(() => {
  const SNIPPET_VERSION = '2026.05.08';
  const ACTIVATION_PARAM = '__jetti';
  // URL param the Jetti app sets when redirecting the consenting reviewer to
  // the customer site (see buildSnippetReviewUrl in App.tsx). The snippet
  // reads it, scrubs it from the URL, and persists it alongside the
  // localStorage activation record so subsequent navigations on the customer
  // site keep the reviewer's identity attached. See [[Activity feed
  // mis-attributes comments to most-recent joiner — 2026-05-19]].
  const PARTICIPANT_PARAM = '__jettiParticipant';
  // Developer preview activation — uses owner_token instead of snippet_token.
  // Putting ?__jettiPreview=<own_xxx> in the URL on the customer's installed
  // site activates the snippet in read-only mode: applies the session's saved
  // patches, hides the editing chrome, and shows a "Developer preview" top bar.
  // The dev navigates the real customer site freely (no proxy iframe / opaque
  // origin), with their reviewer's edits overlaid on every page.
  const ACTIVATION_PARAM_PREVIEW = '__jettiPreview';
  // Mobile preview V3 (same-origin iframe — see [[Mobile preview V3 —
  // same-origin iframe — 2026-05-19]]). Outer takeover opens the current
  // customer URL with this flag in an iframe; the inner snippet boot
  // detects it and runs in "secondary mode" — skips own chrome render,
  // posts ready to parent, listens for parent-driven mode changes. Same
  // session continues; events flow normally via the snippet's existing
  // capture-events pipeline.
  const INNER_MOBILE_PREVIEW_PARAM = '__jettiInnerMobile';
  const IS_INNER_MOBILE_PREVIEW = (function() {
    try {
      const params = new URLSearchParams(location.search || '');
      if (params.get(INNER_MOBILE_PREVIEW_PARAM) !== '1') return false;
      // Defensive: also require that we\'re actually in an iframe under
      // a parent on the same origin. If a stray bookmark with the flag
      // somehow lands the user on a top-level customer page, fall
      // through to normal snippet boot.
      return window.parent !== window;
    } catch (_) { return false; }
  })();
  const STORAGE_PREFIX = 'jetti.review.';

  const script = document.currentScript || document.querySelector('script[data-jetti-session], script[data-copper-session]');
  function scriptAttr(primaryName, legacyName) {
    if (!script) return '';
    return script.getAttribute(primaryName) || (legacyName ? script.getAttribute(legacyName) : '') || '';
  }

  const snippetToken = scriptAttr('data-jetti-session', 'data-copper-session');
  const apiOrigin = (scriptAttr('data-jetti-api', 'data-copper-api') || window.location.origin).replace(/\\/+$/, '');
  // participantId is mutable so the reviewer-activation flow can swap in the
  // consenting reviewer's id after we read __jettiParticipant from the URL.
  // The script-tag attribute is the bake-time fallback — typically empty
  // because the customer's install code doesn't bake a participant in.
  // Without the URL-borne override, every snippet capture event landed as
  // 'capture_runtime' on the server. See [[Activity feed mis-attributes
  // comments to most-recent joiner — 2026-05-19]].
  let participantId = scriptAttr('data-jetti-participant', 'data-copper-participant') || scriptAttr('data-jetti-participant-id', 'data-copper-participant-id');
  if (!snippetToken) {
    console.warn('[Jetti] Missing data-jetti-session on snippet script. Legacy data-copper-session is still supported.');
    return;
  }

  // Optional host gating: if data-jetti-hosts or data-jetti-disabled-hosts is
  // set, the snippet only runs on matching hosts. Comma-separated. Glob: * matches
  // one or more characters. Both attributes absent = run everywhere (default
  // behavior, identical to pre-2026-05-19). See [[Env-specific snippet install
  // — dev-dependency spike — 2026-05-19]].
  function parseHostPatterns(value) {
    if (!value) return [];
    return value.split(',').map((s) => s.trim()).filter(Boolean);
  }
  function hostMatches(pattern, hostname) {
    const parts = pattern.split('*');
    const escapedParts = parts.map((p) => p.replace(/[.+?^\${}()|[\\]\\\\]/g, '\\\\$&'));
    const re = new RegExp('^' + escapedParts.join('.+') + '$', 'i');
    return re.test(hostname);
  }
  const allowHosts = parseHostPatterns(scriptAttr('data-jetti-hosts'));
  const blockHosts = parseHostPatterns(scriptAttr('data-jetti-disabled-hosts'));
  const currentHost = (typeof window !== 'undefined' && window.location && window.location.hostname) || '';
  if (blockHosts.length && blockHosts.some((p) => hostMatches(p, currentHost))) {
    console.info('[Jetti] disabled on ' + currentHost + ' (matched data-jetti-disabled-hosts).');
    return;
  }
  if (allowHosts.length && !allowHosts.some((p) => hostMatches(p, currentHost))) {
    console.info('[Jetti] disabled on ' + currentHost + ' (not in data-jetti-hosts).');
    return;
  }

  if (window.__COPPER_SNIPPET_ACTIVE__) return;
  window.__COPPER_SNIPPET_ACTIVE__ = true;

  const STORAGE_KEY = STORAGE_PREFIX + snippetToken;

  function normalizeMode(value) {
    return value === 'browse' || value === 'edit' || value === 'comment' ? value : 'edit';
  }

  const initialMode = normalizeMode(scriptAttr('data-jetti-mode', 'data-copper-mode'));
  let mode = initialMode;
  let activated = false;
  let session = null;
  let unsentChangeCount = 0;
  let captureQueue = Promise.resolve();
  let failedCaptureEvents = [];
  let isSending = false;
  let hasSent = false;
  let root = null;
  let rootStyle = null;
  let rootHostStyle = null;
  let heartbeatHandle = null;
  let sessionEnded = false;
  let teardownLogged = false;
  // Map of setTimeout-handle -> event so we can both clearTimeout and
  // re-stash the pending event on send-completion (browsers return a
  // number from setTimeout, so we can't attach properties to the handle).
  const inFlightRetries = new Map();

  let lastSpaHref = '';
  let lastSpaTime = 0;
  const SPA_DEBOUNCE_MS = 50;

  // Developer-preview walkthrough state. Populated only when activate() runs
  // with developerPreview=true. \`walkthroughChanges\` is a flat list across
  // text + photo + comment patches (creation-order sorted) so prev/next can
  // step through every edit. \`walkthroughIndex\` is null when the panel is
  // closed; a number means the side panel is open and pinned to that change.
  // \`walkthroughParticipants\` is the slim participant list the dev-preview
  // payload includes — used to resolve the "Asked by <name>" chip per step.
  // See [[Preview walkthrough — per-edit stepper idea — 2026-05-14]].
  const ACTIVATION_PARAM_EDIT = '__jettiEdit';
  let walkthroughOwnerToken = '';
  let walkthroughChanges = [];
  let walkthroughIndex = null;
  let walkthroughParticipants = [];
  let walkthroughHighlightEl = null;
  let walkthroughPanelEl = null;
  let walkthroughBarEl = null;
  let walkthroughSpotlightEl = null;
  let walkthroughScreenshotModalEl = null;

  let activePopover = null;

  // Vibe Assist usage snapshot from authorize-reviewer. Updated on every
  // suggest/upgrade-request response so the popover counter reflects the
  // server's truth (entitlement-aware, plus the 3-free-uses gate).
  let vibeAssistUsage = { freeLimit: 3, used: 0, remaining: 3, upgradeRequired: false };

  const VIBE_OPTIONS = ['Clearer', 'Shorter', 'Warmer', 'More premium', 'More playful', 'More direct', 'More conversion-focused'];

  // viewMode swaps between the reviewer's edits and the original page so they
  // can sanity-check changes before sending. We track every patched element in
  // its own Map (Map vs WeakMap because we need to iterate on toggle).
  let viewMode = 'edited';
  const patchedTextEls = new Map();
  const patchedImageEls = new Map();
  const commentedEls = new Map();
  // Page-level comment pins keyed by synthetic id (page-comment-X-Y-T). Each
  // entry carries { x, y, body, pinEl } so we can re-paint, scroll-stabilize
  // on resize, and surface the popover on hover.
  const pageCommentPins = new Map();
  let pageCommentPinsRoot = null;
  let pageCommentLayer = null;

  // Iframe embed replacement (V1, snippet-only). Each visible <iframe> in
  // edit/comment mode gets a transparent overlay div absolutely positioned
  // over its bounding rect. Clicks on the overlay route through the same
  // edit/comment popover flow that text/image patches use, but skip the
  // iframe's own document (which would otherwise eat the click in its
  // cross-origin browsing context). See
  // [[Iframe embed replacement — 2026-05-12]].
  const iframeOverlays = new Map();
  let iframeOverlayLayer = null;
  let iframeOverlayRepaintHandle = null;

  // Known-host registry. When the iframe's src host matches one of these,
  // edit-mode click opens the URL-edit popover variant; everything else
  // falls through to the comment popover (the URL is opaque, no point
  // exposing it for hand-editing). String value is the human-friendly
  // label that the popover prefix uses.
  const KNOWN_IFRAME_HOSTS = {
    'youtube.com': 'YouTube video',
    'www.youtube.com': 'YouTube video',
    'youtube-nocookie.com': 'YouTube video',
    'www.youtube-nocookie.com': 'YouTube video',
    'youtu.be': 'YouTube video',
    'player.vimeo.com': 'Vimeo video',
    'vimeo.com': 'Vimeo video',
    'calendly.com': 'Calendly scheduler',
    'www.calendly.com': 'Calendly scheduler',
    'figma.com': 'Figma embed',
    'www.figma.com': 'Figma embed',
    'embed.figma.com': 'Figma embed',
    'notion.so': 'Notion embed',
    'www.notion.so': 'Notion embed',
    'loom.com': 'Loom video',
    'www.loom.com': 'Loom video',
    'open.spotify.com': 'Spotify player',
    'w.soundcloud.com': 'SoundCloud player',
    'codepen.io': 'CodePen embed',
    'jsfiddle.net': 'JSFiddle embed'
  };

  function iframeHostFromSrc(src) {
    if (!src) return '';
    try { return new URL(src, location.href).hostname.toLowerCase(); }
    catch (_) { return ''; }
  }

  function knownIframeLabel(host) {
    if (!host) return '';
    return KNOWN_IFRAME_HOSTS[host] || '';
  }

  // Log of every patch made in THIS page-load — appended on each local edit.
  // Intentionally NOT seeded from server.patches: the reviewer who hits Send
  // only cares about what *they* contributed in this session. Hydrating prior
  // page-loads' or other reviewers' patches would inflate the modal counts
  // beyond what the reviewer made (mismatch with the top-bar "N changes not
  // sent yet" badge, which is also local-only). The email payload is
  // unaffected — the server still emails everything in session.patches.
  // Keyed by targetId for text/photo/iframe so re-edits overwrite; comments
  // are a flat array because each comment is its own entry.
  const sessionPatchLog = { text: {}, photos: {}, iframes: {}, comments: [] };

  // Page metadata (V1, snippet-only). \`originalMetadata\` caches what the
  // <head> looked like the first time the reviewer opens the meta modal, so
  // (a) we can roll back to "Original" on the view-toggle without re-reading
  // the DOM (which may have been mutated since) and (b) the patch's
  // \`previousText\` always carries the true pre-edit value across multi-edit
  // sessions. Keyed by meta-target string ('meta:title' etc.). The
  // \`unsentMetadataChanges\` set counts how many meta fields have unsent
  // edits in the current session — feeds into unsentChangeCount so the
  // top-bar pill picks them up. See
  // Copper/Engineering/Spikes/Page metadata editing — 2026-05-12.md § 5.7.
  const originalMetadata = {};
  const unsentMetadataChanges = {};

  const RATE_LIMIT_BUCKET_MAX = 20;
  const RATE_LIMIT_REFILL_MS = 100;
  const RATE_LIMIT_EXEMPT = { install_ping: true, page_visit: true, comment: true, text_patch: true, image_patch: true, send: true, heartbeat: true };
  let rateLimitTokens = RATE_LIMIT_BUCKET_MAX;
  let rateLimitLastRefill = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  let rateLimitedDrops = 0;
  let rateLimitWarned = false;

  const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  // Reviewer-side browser/device snapshot. Read on every install_ping and
  // heartbeat so the developer handoff can show "captured from <browser/OS>
  // at <viewport>" — same shape BugHerd attaches to every pin.
  function collectClientMetadata() {
    const meta = {};
    try { if (navigator && navigator.userAgent) meta.userAgent = String(navigator.userAgent); } catch (err) {}
    try {
      const w = Math.round(window.innerWidth || 0);
      const h = Math.round(window.innerHeight || 0);
      if (w > 0 && h > 0) meta.viewport = { width: w, height: h };
    } catch (err) {}
    try {
      const sw = Math.round((window.screen && window.screen.width) || 0);
      const sh = Math.round((window.screen && window.screen.height) || 0);
      if (sw > 0 && sh > 0) meta.screen = { width: sw, height: sh };
    } catch (err) {}
    try {
      const dpr = window.devicePixelRatio;
      if (typeof dpr === 'number' && isFinite(dpr) && dpr > 0) meta.devicePixelRatio = dpr;
    } catch (err) {}
    try { if (document.referrer) meta.referrer = String(document.referrer); } catch (err) {}
    try { if (navigator && navigator.language) meta.language = String(navigator.language); } catch (err) {}
    try {
      const offset = new Date().getTimezoneOffset();
      if (typeof offset === 'number' && isFinite(offset)) meta.timezoneOffsetMinutes = offset;
    } catch (err) {}
    return meta;
  }

  function refillRateLimitTokens() {
    const now = nowMs();
    const elapsed = now - rateLimitLastRefill;
    if (elapsed <= 0) return;
    const refill = Math.floor(elapsed / RATE_LIMIT_REFILL_MS);
    if (refill <= 0) return;
    rateLimitTokens = Math.min(RATE_LIMIT_BUCKET_MAX, rateLimitTokens + refill);
    rateLimitLastRefill += refill * RATE_LIMIT_REFILL_MS;
  }

  function consumeRateLimit(eventType) {
    if (RATE_LIMIT_EXEMPT[eventType]) return true;
    refillRateLimitTokens();
    if (rateLimitTokens <= 0) {
      rateLimitedDrops += 1;
      if (!rateLimitWarned) {
        rateLimitWarned = true;
        console.warn('[Jetti] Capture event rate limit hit; dropping excess events.');
      }
      return false;
    }
    rateLimitTokens -= 1;
    return true;
  }

  // ---- DLP redaction (mirrors src/shared/redact.ts) ----
  const REDACT_EMAIL_RX = /\\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+\\b/g;
  const REDACT_PHONE_RX = /\\+?\\d[\\d\\s().-]{6,18}\\d/g;
  const REDACT_CARD_RX = /\\b(?:\\d[ -]?){13,19}\\b/g;
  const REDACT_SSN_RX = /\\b\\d{3}-\\d{2}-\\d{4}\\b/g;
  const REDACT_JWT_RX = /\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b/g;
  const REDACT_API_TOKEN_RX = /\\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_]{8,}\\b/g;
  const REDACT_SLACK_RX = /\\bxox[baprs]-[A-Za-z0-9-]{8,}\\b/g;
  const REDACT_GH_RX = /\\bgh[pousr]_[A-Za-z0-9_]{16,}\\b/g;
  const REDACT_BEARER_RX = /\\bbearer\\s+[A-Za-z0-9._~+/=-]{12,}\\b/gi;
  const REDACT_KEYED_RX = /\\b(?:password|passcode|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)\\s*[:=]\\s*\\S+/gi;
  const REDACT_URL_RX = /(?:https?:\\/\\/|\\/\\/)[^\\s"'<>]+/gi;
  const REDACT_QUERY_KEYS = { token:1, access_token:1, accesstoken:1, refresh_token:1, refreshtoken:1, id_token:1, idtoken:1, code:1, auth:1, authorization:1, key:1, api_key:1, apikey:1, password:1, passcode:1, secret:1, email:1, phone:1 };

  function redactUrlValue(value) {
    if (typeof value !== 'string' || !value) return value;
    var trimmed = value.trim();
    if (!trimmed) return value;
    var parsed = null;
    var isRelative = false;
    try { parsed = new URL(trimmed); } catch (_) { parsed = null; }
    if (!parsed) {
      try { parsed = new URL(trimmed, 'https://internal.invalid/'); isRelative = true; } catch (_) { return value; }
    }
    var mutated = false;
    parsed.searchParams.forEach(function(paramValue, key) {
      if (REDACT_QUERY_KEYS[String(key).toLowerCase()] && paramValue) {
        parsed.searchParams.set(key, '[redacted]');
        mutated = true;
      }
    });
    var hash = parsed.hash;
    var scrubbedHash = hash;
    if (hash && hash.indexOf('=') !== -1) {
      var fragmentParams = new URLSearchParams(hash.charAt(0) === '#' ? hash.slice(1) : hash);
      var fragmentMutated = false;
      fragmentParams.forEach(function(paramValue, key) {
        if (REDACT_QUERY_KEYS[String(key).toLowerCase()] && paramValue) {
          fragmentParams.set(key, '[redacted]');
          fragmentMutated = true;
        }
      });
      if (fragmentMutated) { scrubbedHash = '#' + fragmentParams.toString(); mutated = true; }
    }
    if (!mutated) {
      var inline = value.replace(REDACT_EMAIL_RX, '[redacted-email]');
      inline = inline.replace(REDACT_JWT_RX, '[redacted-token]');
      inline = inline.replace(REDACT_API_TOKEN_RX, '[redacted-token]');
      inline = inline.replace(REDACT_SLACK_RX, '[redacted-token]');
      inline = inline.replace(REDACT_GH_RX, '[redacted-token]');
      return inline;
    }
    if (isRelative) return parsed.pathname + parsed.search + scrubbedHash;
    parsed.hash = scrubbedHash;
    return parsed.toString();
  }

  function redactSensitiveValue(value) {
    if (typeof value !== 'string' || !value) return value;
    var output = value.replace(REDACT_URL_RX, function(match) { return redactUrlValue(match); });
    output = output.replace(REDACT_KEYED_RX, '[redacted-secret]');
    output = output.replace(REDACT_BEARER_RX, '[redacted-token]');
    output = output.replace(REDACT_JWT_RX, '[redacted-token]');
    output = output.replace(REDACT_API_TOKEN_RX, '[redacted-token]');
    output = output.replace(REDACT_SLACK_RX, '[redacted-token]');
    output = output.replace(REDACT_GH_RX, '[redacted-token]');
    output = output.replace(REDACT_EMAIL_RX, '[redacted-email]');
    output = output.replace(REDACT_SSN_RX, '[redacted-ssn]');
    output = output.replace(REDACT_CARD_RX, '[redacted-card]');
    output = output.replace(REDACT_PHONE_RX, function(match) {
      var digits = match.replace(/\\D/g, '');
      if (digits.length < 7 || digits.length > 15) return match;
      return '[redacted-phone]';
    });
    return output;
  }

  function redactCaptureEventInPlace(event) {
    if (event && typeof event.url === 'string') event.url = redactUrlValue(event.url);
    var payload = event && event.payload;
    if (!payload || typeof payload !== 'object') return event;
    if (typeof payload.text === 'string') payload.text = redactSensitiveValue(payload.text);
    if (typeof payload.previousText === 'string') payload.previousText = redactSensitiveValue(payload.previousText);
    if (typeof payload.title === 'string') payload.title = redactSensitiveValue(payload.title);
    if (typeof payload.message === 'string') payload.message = redactSensitiveValue(payload.message);
    if (typeof payload.alt === 'string') payload.alt = redactSensitiveValue(payload.alt);
    if (typeof payload.fileName === 'string') payload.fileName = redactSensitiveValue(payload.fileName);
    if (typeof payload.src === 'string') payload.src = redactUrlValue(payload.src);
    if (typeof payload.previousSrc === 'string') payload.previousSrc = redactUrlValue(payload.previousSrc);
    if (typeof payload.assetUrl === 'string') payload.assetUrl = redactUrlValue(payload.assetUrl);
    var hints = payload.hints;
    if (hints && typeof hints === 'object' && !Array.isArray(hints)) {
      if (typeof hints.textFingerprint === 'string') hints.textFingerprint = redactSensitiveValue(hints.textFingerprint);
      if (typeof hints.nearbyText === 'string') hints.nearbyText = redactSensitiveValue(hints.nearbyText);
      if (typeof hints.accessibleLabel === 'string') hints.accessibleLabel = redactSensitiveValue(hints.accessibleLabel);
      if (typeof hints.href === 'string') hints.href = redactUrlValue(hints.href);
      if (typeof hints.src === 'string') hints.src = redactUrlValue(hints.src);
      if (typeof hints.domPath === 'string') hints.domPath = redactSensitiveValue(hints.domPath);
      if (Array.isArray(hints.classes)) hints.classes = hints.classes.map(function(c) { return typeof c === 'string' ? redactSensitiveValue(c) : c; });
    } else if (Array.isArray(hints)) {
      payload.hints = hints.map(function(h) { return typeof h === 'string' ? redactSensitiveValue(h) : h; });
    }
    return event;
  }
  // ---- end DLP redaction ----

  function isTerminalCaptureStatus(status) {
    // 404 = session does not exist, 410 = sent/archived, 403 = origin/auth
    // mismatch. None of these recover with a retry, and the snippet
    // activation flag is no longer valid against this session.
    return status === 404 || status === 410 || status === 403;
  }

  // Extract a thin set of CSS-string hints from the rich targetHints() object
  // the snippet builds at edit time. findElementForPatch walks these as
  // querySelectorAll selectors, so we only emit the load-bearing structural
  // ones (domPath, tag, classes, textFingerprint as a fallback). Matches the
  // subset that selectorHintsFromCapture in src/capture/events.ts produces
  // for the server-side patch; the snippet IIFE can't import that helper, so
  // we reproduce the shape inline.
  function liveSelectorHints(hintsObj) {
    if (!hintsObj || typeof hintsObj !== 'object') return [];
    const out = [];
    function add(value) {
      if (typeof value === 'string' && value && out.indexOf(value) === -1) out.push(value);
    }
    add(hintsObj.domPath);
    add(hintsObj.tag);
    add(hintsObj.textFingerprint);
    if (Array.isArray(hintsObj.classes)) {
      for (let i = 0; i < hintsObj.classes.length; i += 1) add('.' + hintsObj.classes[i]);
    }
    return out;
  }

  function ensureLivePatchesContainer() {
    if (!session) return null;
    if (!session.patches || typeof session.patches !== 'object') {
      session.patches = { text: {}, photos: {}, iframes: {}, comments: [] };
    }
    return session.patches;
  }

  // Push a patch-shaped capture event into session.patches so hookSpaReapply
  // re-includes it on every customer pushState/popstate. Counterpart to
  // applyPersistedPatches: same data shape, opposite direction (out instead
  // of in). Non-patch events (heartbeat, install_ping, page_visit) are
  // skipped. Does NOT touch sessionPatchLog or unsentChangeCount — those
  // stay per-page-load by design (see comment above sessionPatchLog).
  function mirrorPatchEventIntoSession(event) {
    if (!event || !event.type) return;
    if (!session || session.developerPreview) return;
    if (event.type !== 'text_patch' && event.type !== 'image_patch'
        && event.type !== 'comment' && event.type !== 'iframe_src_patch') {
      return;
    }
    const patches = ensureLivePatchesContainer();
    if (!patches) return;
    const payload = event.payload || {};
    const targetId = event.targetId || '';
    const hints = liveSelectorHints(payload.hints);
    const pageUrl = event.url || location.href;

    if (event.type === 'text_patch') {
      if (!patches.text || typeof patches.text !== 'object') patches.text = {};
      const entry = {
        pageUrl: pageUrl,
        originalValue: payload.previousText || '',
        newValue: payload.text || '',
        selectorHints: hints,
        status: 'active'
      };
      // Metadata edits carry a meta:* marker in hints.target; surface it as
      // patch.target so applyPersistedPatches routes through metaTargetFromPatch.
      if (payload.hints && typeof payload.hints === 'object' && typeof payload.hints.target === 'string') {
        entry.target = payload.hints.target;
      }
      if (typeof payload.href === 'string') {
        entry.newHref = payload.href;
        entry.originalHref = payload.previousHref || '';
      }
      patches.text[targetId || ('text_' + (Date.now()))] = entry;
      return;
    }
    if (event.type === 'image_patch') {
      if (!patches.photos || typeof patches.photos !== 'object') patches.photos = {};
      patches.photos[targetId || ('photo_' + Date.now())] = {
        pageUrl: pageUrl,
        originalValue: payload.previousSrc || '',
        newValue: payload.src || '',
        assetUrl: payload.src || '',
        selectorHints: hints,
        status: 'active'
      };
      return;
    }
    if (event.type === 'comment') {
      if (!Array.isArray(patches.comments)) patches.comments = [];
      const entry = {
        elementId: targetId,
        pageUrl: pageUrl,
        body: payload.message || '',
        kind: payload.commentKind || 'comment',
        selectorHints: hints
      };
      if (payload.coords) entry.coords = payload.coords;
      // Mobile preview V1 (see [[Mobile preview toggle for desktop reviewers —
      // 2026-05-19]]): forward renderViewport from the original capture event
      // so the mirrored patch reproduces the viewport-filter behavior on SPA
      // re-apply. Legacy events with no payload.renderViewport stay undefined.
      if (payload.renderViewport === 'mobile' || payload.renderViewport === 'desktop') {
        entry.renderViewport = payload.renderViewport;
      }
      patches.comments.push(entry);
      return;
    }
    // iframe_src_patch: customer iframe embed swaps (YouTube / Vimeo / Figma
    // /etc.). applyPersistedPatches reads originalSrc + newSrc.
    if (!patches.iframes || typeof patches.iframes !== 'object') patches.iframes = {};
    patches.iframes[targetId || ('iframe_' + Date.now())] = {
      pageUrl: pageUrl,
      originalSrc: payload.previousSrc || '',
      newSrc: payload.src || '',
      selectorHints: hints,
      status: 'active'
    };
  }

  // Snippet runs in the customer's real browser at the real viewport, so
  // window.innerWidth is the truth. Anything under 700 px is a phone-class
  // layout; the server's CopperRenderViewport enum collapses to two buckets
  // so the handoff renderer + reviewer-side pin filter can compare cleanly.
  // See [[Mobile preview toggle for desktop reviewers — 2026-05-19]].
  function currentRenderViewport() {
    var w = window.innerWidth || 0;
    return w > 0 && w < 700 ? 'mobile' : 'desktop';
  }

  function postEvent(event) {
    if (sessionEnded) return Promise.resolve();
    // Developer-preview mode is read-only: the dev is reviewing, not a reviewer
    // contributing to the session. Skip heartbeats, page_visits, etc. so the
    // session activity log stays clean.
    if (session && session.developerPreview) return Promise.resolve();
    if (!consumeRateLimit(event.type)) return Promise.resolve();
    // Tag every payload-bearing event with the viewport class at capture
    // time. The capture/events sink uses it on comment patches today (so the
    // reviewer-side pin filter can hide cross-viewport pins, and the handoff
    // renderer can label "mobile-only" feedback); persisting it on text /
    // photo / iframe-src events too is forward-compat for free.
    if (event && event.payload && event.payload.renderViewport === undefined) {
      event.payload.renderViewport = currentRenderViewport();
    }
    redactCaptureEventInPlace(event);
    // Mirror patch-shaped events into session.patches so the in-memory snapshot
    // matches what the server is about to learn. hookSpaReapply re-runs
    // applyPersistedPatches off this snapshot on every customer pushState /
    // popstate — without the mirror, customer-SPA back-nav would lose any
    // edits made in this page-load (the activation-time snapshot wouldn't
    // include them). Full reloads already work because the server returns the
    // patches on re-authorize.
    mirrorPatchEventIntoSession(event);
    const capture = captureQueue.then(() => sendCaptureEvent(event));
    captureQueue = capture.catch((error) => {
      if (error && error.terminalCaptureStatus) {
        tearDownEndedSession(error.terminalCaptureStatus);
        return;
      }
      console.warn('[Jetti] Capture failed, scheduling retry', error);
      scheduleRetry(event, 1);
    });
    return capture;
  }

  function scheduleRetry(event, attempt) {
    if (sessionEnded) return;
    if (attempt > RETRY_DELAYS_MS.length) {
      failedCaptureEvents.push(event);
      return;
    }
    const delay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
    const handle = setTimeout(() => {
      inFlightRetries.delete(handle);
      if (sessionEnded) return;
      sendCaptureEvent(event).then(undefined, (error) => {
        if (error && error.terminalCaptureStatus) {
          tearDownEndedSession(error.terminalCaptureStatus);
          return;
        }
        console.warn('[Jetti] Capture retry failed', error);
        scheduleRetry(event, attempt + 1);
      });
    }, delay);
    inFlightRetries.set(handle, event);
  }

  function clearInFlightRetries() {
    inFlightRetries.forEach((event, handle) => {
      clearTimeout(handle);
      failedCaptureEvents.push(event);
    });
    inFlightRetries.clear();
  }

  function sendCaptureEvent(event) {
    const payload = { source: 'snippet', events: [event] };
    if (participantId) payload.participantId = participantId;
    return fetch(apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/capture-events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true
    }).then((response) => {
      if (!response.ok) {
        if (isTerminalCaptureStatus(response.status)) {
          const terminalError = new Error('Capture session ended (' + response.status + ')');
          terminalError.terminalCaptureStatus = response.status;
          throw terminalError;
        }
        throw new Error('Capture failed');
      }
      return response;
    });
  }

  // Browser-tab close / hide is the failure mode the existing fetch+retry queue
  // can't cover: the queue lives in this script's memory and dies with the tab.
  // sendBeacon is fire-and-forget, survives unload, and accepts a small Blob.
  // We only flush events that haven't reached the server yet (failed retries +
  // mid-flight retries we're about to drop). Active fetches use keepalive so
  // they survive on their own.
  let unloadFlushed = false;
  function flushOnUnload() {
    if (sessionEnded || unloadFlushed) return;
    const events = [];
    inFlightRetries.forEach((event, handle) => {
      events.push(event);
      try { clearTimeout(handle); } catch (err) {}
    });
    inFlightRetries.clear();
    if (failedCaptureEvents.length) {
      for (let i = 0; i < failedCaptureEvents.length; i += 1) events.push(failedCaptureEvents[i]);
      failedCaptureEvents = [];
    }
    if (!events.length) return;
    unloadFlushed = true;
    const payload = { source: 'snippet', events: events };
    if (participantId) payload.participantId = participantId;
    const url = apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/capture-events';
    const body = JSON.stringify(payload);
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([body], { type: 'application/json' });
        if (navigator.sendBeacon(url, blob)) return;
      }
    } catch (err) {}
    try {
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body, keepalive: true });
    } catch (err) {}
  }

  function tearDownEndedSession(status) {
    if (sessionEnded) return;
    sessionEnded = true;
    if (!teardownLogged) {
      teardownLogged = true;
      console.info('[Jetti] Session ended (' + status + ') — snippet idle');
    }
    if (heartbeatHandle !== null) {
      window.clearInterval(heartbeatHandle);
      heartbeatHandle = null;
    }
    inFlightRetries.forEach((_event, handle) => clearTimeout(handle));
    inFlightRetries.clear();
    failedCaptureEvents = [];
    clearStoredActivation();
    unmountReviewerUi();
    activated = false;
    session = null;
  }

  function unmountReviewerUi() {
    closeEditPopover();
    if (root && root.parentNode) root.parentNode.removeChild(root);
    if (rootStyle && rootStyle.parentNode) rootStyle.parentNode.removeChild(rootStyle);
    clearBodyOffset();
    // Clear the mode attribute we wrote in setActiveModeButton() so the
    // host page returns to its default cursor when the snippet detaches.
    try {
      document.documentElement.removeAttribute('data-jetti-active-mode');
    } catch (_) {}
    root = null;
    rootStyle = null;
  }

  async function flushPendingCaptures() {
    await captureQueue;
    await Promise.resolve();
    clearInFlightRetries();
    const retryEvents = failedCaptureEvents;
    failedCaptureEvents = [];
    for (let index = 0; index < retryEvents.length; index += 1) {
      try {
        await sendCaptureEvent(retryEvents[index]);
      } catch (error) {
        failedCaptureEvents = retryEvents.slice(index);
        const captureError = new Error('Capture failed');
        captureError.isCaptureFailure = true;
        captureError.cause = error;
        throw captureError;
      }
    }
  }

  function heartbeatPayload() {
    const payload = { viewerMode: mode, unsentChangeCount, clientMetadata: collectClientMetadata() };
    if (rateLimitedDrops > 0) {
      payload.rateLimitedDrops = rateLimitedDrops;
      rateLimitedDrops = 0;
    }
    return payload;
  }

  function isCopperNode(element) {
    return Boolean(element && element.closest && element.closest('[data-copper-snippet]'));
  }

  function isEditableText(element) {
    if (!element || isCopperNode(element)) return false;
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'SVG'].includes(element.tagName)) return false;
    // SVG descendants are non-editable except for <text> nodes (wordmark copy).
    // The wrapping <svg> itself is still rejected as the SVG-as-image branch
    // owns it. See [[Inline SVG wordmark replacement — 2026-05-12]]: clicking
    // a <text> inside <svg> opens the text-edit popover (with a secondary
    // "Replace whole image" action wired in onClick).
    if (element.closest && element.closest('svg')) {
      const tag = element.tagName && element.tagName.toLowerCase ? element.tagName.toLowerCase() : '';
      if (tag !== 'text') return false;
    }
    const text = (element.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!text) return false;
    if (element.tagName === 'A') {
      var hasDirectText = false;
      for (var i = 0; i < element.childNodes.length; i += 1) {
        var node = element.childNodes[i];
        if (node.nodeType === 3 && (node.textContent || '').replace(/\\s+/g, ' ').trim()) {
          hasDirectText = true;
          break;
        }
      }
      if (!hasDirectText) return false;
    }
    if (element.tagName === 'BUTTON' && !text) return false;
    // Refuse wrappers whose visible text comes from block-level children.
    // Without this, a click between two adjacent block siblings — e.g.
    // \`<div><h2>Projects</h2><span>Active</span></div>\` — lands on the wrapper
    // (because the gap between siblings has no closer hit target), the popover
    // captures the wrapper as the edit target, and on save the patch's
    // selectorHints point at the container. On the next page load
    // \`applyPersistedPatches\` resolves the wrapper and does
    // \`el.textContent = newValue\`, which destroys every child. The
    // apply-time guard in applyPersistedPatches catches the disaster after
    // the fact; this rule prevents the bad patch from being captured in the
    // first place. Mirror of \`isFrameElementEditable\` in src/client/App.tsx
    // (proxy-side scanner). Inline emphasis (em/strong/span/small/a/...) does
    // not trigger this — block tags only — so \`<h1>Most wait. <em>We
    // move.</em></h1>\` stays editable as a whole. See [[Text patch wipes
    // wrapper subtree when selector resolves to a container — 2026-05-20]].
    var BLOCK_TEXT_CHILDREN = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'LI', 'BLOCKQUOTE', 'FIGCAPTION', 'DIV'];
    for (var ci = 0; ci < element.children.length; ci += 1) {
      var child = element.children[ci];
      if (BLOCK_TEXT_CHILDREN.indexOf(child.tagName) === -1) continue;
      if ((child.textContent || '').replace(/\\s+/g, ' ').trim()) return false;
    }
    return text.length > 1 && text.length < 220 && element.children.length <= 3;
  }

  // Link href editing V1 ([[Link href editing — 2026-05-12]]): returns the
  // literal href attribute value when the anchor is a "real" navigation link
  // the reviewer might want to repoint, null otherwise. Skipped prefixes:
  //   - javascript: (non-navigational)
  //   - mailto: / tel: (different patch flavor, V1.x)
  //   - #anchor-only (in-page nav, reviewers rarely want to rewrite fragment ids)
  //   - missing / empty href
  // Anchors with relative ("/pricing"), absolute ("https://..."), query-only
  // ("?utm="), and "/path#fragment" all qualify. The caller uses
  // element.closest('a') so the predicate fires even when the click landed
  // on a span inside an <a>.
  // Used to gate the popover's "Switch to Browse" affordance: only show it
  // when the reviewer clicked something that LOOKS like a navigation control,
  // because that's the case where they're most likely trying to click-through
  // and were caught by Edit mode's intercept. A plain heading / paragraph
  // click doesn't surface the hint — it would be noise.
  // Tracks <a> (any href, including javascript:/mailto:/tel:/# which we don't
  // edit but the reviewer might still have meant to follow), <button>, and
  // common ARIA / native-input button shapes.
  function isNavigableClickTarget(element) {
    if (!element || !element.closest) return false;
    if (element.closest('a, button, [role="link"], [role="button"]')) return true;
    if (element.closest('input[type="button"], input[type="submit"], input[type="reset"]')) return true;
    return false;
  }

  function editableHrefFor(anchor) {
    if (!anchor || !anchor.tagName || anchor.tagName !== 'A') return null;
    // Use getAttribute, not the resolved .href property — we want the
    // literal source string the reviewer sees (e.g. "/signup"), not the
    // browser-resolved absolute URL. Apply CLI byte-matches against the
    // original source, so the literal is what we need to capture.
    const raw = anchor.getAttribute('href');
    if (raw == null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    if (lower.indexOf('javascript:') === 0) return null;
    if (lower.indexOf('mailto:') === 0) return null;
    if (lower.indexOf('tel:') === 0) return null;
    if (trimmed.charAt(0) === '#') return null;
    return trimmed;
  }

  function targetHints(element) {
    const tagLower = element && element.tagName && element.tagName.toLowerCase();
    const isSvg = tagLower === 'svg';
    const isLottieHost = tagLower === 'lottie-player' || tagLower === 'dotlottie-player';
    const hints = {
      tag: tagLower,
      domPath: domPath(element),
      textFingerprint: (element.textContent || '').replace(/[^a-z0-9]+/gi, ' ').trim().slice(0, 80),
      nearbyText: ((element.parentElement && element.parentElement.textContent) || '').replace(/\\s+/g, ' ').trim().slice(0, 160),
      src: element.currentSrc || element.src || undefined,
      href: element.href || undefined,
      classes: Array.from(element.classList || []).slice(0, 5)
    };
    // CSS-background-image patches mark the hint set with cssBackgroundImage so
    // apps/cli can route the patch through the 'css-background' branch (no <img>
    // / no <svg>; the URL lives in computed style, not the DOM). The extracted
    // URL also rides along as backgroundUrl for apply-on-load fingerprinting.
    if (!isSvg && element.tagName && element.tagName.toLowerCase() !== 'img') {
      const bgUrl = cssBackgroundImageUrl(element);
      if (bgUrl) {
        hints.cssBackgroundImage = true;
        hints.backgroundUrl = bgUrl;
      }
    }
    if (isSvg) {
      // SVGs have no src to fingerprint by, so we lean on viewBox + first
      // path-shape + parent button text. Truncate the path d attribute so the
      // hint stays under the capture payload size budget (~200 chars).
      const viewBox = element.getAttribute('viewBox') || '';
      let firstPath = '';
      try {
        const path = element.querySelector('path, rect, circle, polygon, polyline, ellipse, line');
        if (path) {
          const d = path.getAttribute('d') || '';
          const dims = (path.getAttribute('x') || '') + ',' + (path.getAttribute('y') || '') + ',' + (path.getAttribute('width') || '') + ',' + (path.getAttribute('height') || '') + ',' + (path.getAttribute('cx') || '') + ',' + (path.getAttribute('cy') || '') + ',' + (path.getAttribute('r') || '');
          firstPath = (path.tagName.toLowerCase() + ':' + (d || dims)).slice(0, 120);
        }
      } catch (_) {}
      hints.svgViewBox = viewBox;
      hints.svgFirstPath = firstPath;
      hints.replacedSvg = true;
      // Sprite-reference detection: <svg><use href="#cake"/></svg>. The symbol
      // id is the load-bearing discriminator (a page with 30 sprite icons must
      // distinguish #cake from #computer in the fingerprint), and the
      // svgUseHref value tells apps/cli whether it is an inline sprite ("#...")
      // or an external sprite ("/sprites.svg#...") so the brake-tap can spell
      // out the right guidance. href is the modern attribute; older sprite
      // implementations use the SVG-1.1 xlink:href, so check both.
      try {
        const useEl = element.querySelector && element.querySelector('use');
        if (useEl) {
          const useHref = useEl.getAttribute('href') || useEl.getAttribute('xlink:href') || '';
          if (useHref) {
            hints.svgUseHref = useHref.slice(0, 200);
            const hashIdx = useHref.indexOf('#');
            const symbolId = hashIdx >= 0 ? useHref.slice(hashIdx + 1) : '';
            if (symbolId) hints.svgSpriteSymbol = symbolId.slice(0, 80);
          }
          hints.replacedSvgSprite = true;
        }
      } catch (_) {}
    } else if (isLottieHost) {
      // Lottie host elements are custom elements — no viewBox / first-path
      // semantics, but the marker is what apps/cli routes on. Still set
      // replacedSvg=true so apply-on-load knows this was a snippet-driven
      // replacement, not a freshly-uploaded raster. replacedAnimatedSvg is
      // set on top by the caller.
      hints.replacedSvg = true;
    }
    // Icon-font (A2): if this element matched the icon-font allowlist, record
    // the matched family (class prefix or font-family) and a discriminator
    // marker for apps/cli. SVG is rejected by isReplaceableIconFont so the
    // two branches never collide.
    if (!isSvg && isReplaceableIconFont(element, element.ownerDocument && element.ownerDocument.defaultView)) {
      const family = describeIconFontFamily(element, element.ownerDocument && element.ownerDocument.defaultView);
      if (family) hints.iconFontFamily = family.slice(0, 80);
      hints.replacedIconFont = true;
    }
    return hints;
  }

  // For page-level comment pins: walk up from the click target to the nearest
  // text-bearing ancestor and return its trimmed textContent (80-char cap).
  // The dev's handoff markdown uses this to render \`near "Hero headline"\`
  // so they can find the comment's location in source. Skip the snippet's own
  // chrome via isCopperNode. Stops at 8 levels up to bound the cost.
  function nearestTextAncestorText(startEl) {
    if (!startEl) return '';
    var node = startEl;
    var hops = 0;
    while (node && node.nodeType === 1 && hops < 8) {
      if (isCopperNode(node)) { node = node.parentElement; hops += 1; continue; }
      var raw = (node.textContent || '').replace(/\\s+/g, ' ').trim();
      if (raw && raw.length > 1) {
        if (raw.length > 80) raw = raw.slice(0, 79) + '\\u2026';
        return raw;
      }
      node = node.parentElement;
      hops += 1;
    }
    return '';
  }

  function domPath(element) {
    const parts = [];
    for (let node = element; node && node.nodeType === 1 && node !== document.body; node = node.parentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        part += '#' + node.id;
        parts.unshift(part);
        break;
      }
      const index = Array.from(node.parentElement ? node.parentElement.children : []).indexOf(node) + 1;
      parts.unshift(part + ':nth-child(' + index + ')');
    }
    return ['body'].concat(parts).join(' > ');
  }

  function fingerprint(element) {
    const tagLower = element.tagName.toLowerCase();
    if (tagLower === 'svg') {
      // No textContent (icons are path geometry) and no src — derive from
      // viewBox + class so distinct icons in the same DOM position don't
      // collide on the bare 'svg:' fingerprint.
      const viewBox = (element.getAttribute('viewBox') || '').replace(/\\s+/g, '-');
      const cls = Array.from(element.classList || []).slice(0, 3).join('.');
      // Sprite case: two adjacent <svg><use href="#cake"/></svg> wrappers share
      // viewBox and class but render different symbols. Include the symbol id
      // so a page with five <use href="#cake"/> + five <use href="#computer"/>
      // doesn't collapse to one fingerprint.
      let spriteSymbol = '';
      try {
        const useEl = element.querySelector && element.querySelector('use');
        if (useEl) {
          const useHref = useEl.getAttribute('href') || useEl.getAttribute('xlink:href') || '';
          const hashIdx = useHref.indexOf('#');
          if (hashIdx >= 0) spriteSymbol = useHref.slice(hashIdx + 1);
        }
      } catch (_) {}
      return 'svg:' + (viewBox || 'no-viewbox') + (cls ? ':' + cls : '') + (spriteSymbol ? ':#' + spriteSymbol : '');
    }
    const text = element.tagName === 'IMG' ? (element.currentSrc || element.src || '') : (element.textContent || '');
    return tagLower + ':' + text.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 80);
  }

  // CSS for the activated top bar. Selectors are scoped under
  // [data-copper-snippet] so they cannot collide with the target page.
  // .copper-highlight is intentionally global because it tags target-page
  // elements during hover. Existing data-copper-snippet="true" usage in
  // tests/fixtures continues to work via the same root element.
  function topBarStyles() {
    return [
      '[data-copper-snippet] *{box-sizing:border-box}',
      // Root container is fixed at the top of the viewport; bar + banner
      // stack inside as normal flow children so the banner pushes content
      // down without ever overlapping the bar.
      '[data-copper-snippet]{position:fixed;top:0;left:0;right:0;z-index:2147483647;font-family:Inter,system-ui,sans-serif}',
      '[data-copper-snippet] .jt-bar{display:flex;align-items:center;gap:14px;min-height:56px;padding:10px 16px;background:#1c1917;color:#fef3c7;border-bottom:3px solid #d97757;font-size:13px;line-height:1.2}',
      '[data-copper-snippet] .jt-brand{display:flex;align-items:center;gap:10px;padding-right:14px;border-right:1px solid #44403c;flex-shrink:0}',
      '[data-copper-snippet] .jt-fox{width:36px;height:36px;display:block;flex-shrink:0}',
      '[data-copper-snippet] .jt-brand-text{display:flex;flex-direction:column;line-height:1}',
      '[data-copper-snippet] .jt-brand-word{font-family:Fraunces,Georgia,serif;font-size:18px;font-weight:800;letter-spacing:-0.01em;color:#fef3c7}',
      '[data-copper-snippet] .jt-brand-word b{color:#d97757;font-weight:800}',
      '[data-copper-snippet] .jt-brand-label{font-size:10px;font-weight:700;color:#a8a29e;letter-spacing:0.05em;margin-top:3px}',
      '[data-copper-snippet] .jt-context{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 0}',
      '[data-copper-snippet] .jt-context-name{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600;color:#fef3c7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '[data-copper-snippet] .jt-context-name-text{overflow:hidden;text-overflow:ellipsis}',
      '[data-copper-snippet] .jt-context-domain{display:flex;align-items:center;gap:4px;font-size:11px;color:#a8a29e;font-family:ui-monospace,"JetBrains Mono",monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '[data-copper-snippet] .jt-history{display:flex;background:#0c0a09;border:1px solid #44403c;border-radius:8px;overflow:hidden;flex-shrink:0}',
      '[data-copper-snippet] .jt-icon-btn{display:inline-flex;align-items:center;justify-content:center;background:#0c0a09;color:#fef3c7;border:0;min-width:32px;min-height:32px;padding:6px 9px;cursor:pointer;font:inherit;font-size:14px;font-weight:600}',
      '[data-copper-snippet] .jt-history .jt-icon-btn+.jt-icon-btn{border-left:1px solid #44403c}',
      '[data-copper-snippet] .jt-icon-btn[disabled]{opacity:0.45;cursor:not-allowed;color:#44403c}',
      '[data-copper-snippet] .jt-segmented{display:flex;background:#0c0a09;border:1px solid #44403c;border-radius:999px;padding:3px;flex-shrink:0}',
      '[data-copper-snippet] .jt-segmented button{display:inline-flex;align-items:center;gap:5px;background:transparent;color:#a8a29e;border:0;border-radius:999px;font-family:inherit;font-size:12px;font-weight:600;padding:6px 14px;cursor:pointer;justify-content:center;transition:all 120ms}',
      '[data-copper-snippet] .jt-segmented button.is-active{background:#d97757;color:#1c1917}',
      '[data-copper-snippet] .jt-segmented button .jt-mode-glyph{font-size:12px;line-height:1}',
      // Standalone meta-trigger button: same dark chip as the other top-bar
      // icon buttons, with a rounded border so it reads as its own chip
      // (the undo/redo pair already shares a wrapping border via .jt-history).
      '[data-copper-snippet] .jt-meta-btn{position:relative;background:#0c0a09;border:1px solid #44403c;border-radius:8px;flex-shrink:0}',
      // Corner dot indicating unsent metadata edits. Mirrors the orange
      // accent used by the view-toggle "edited" state. Only renders when
      // the body carries data-jetti-edited-meta="true" — see
      // Copper/Engineering/Spikes/Page metadata editing — 2026-05-12.md § 5.7.
      'body[data-jetti-edited-meta="true"] [data-copper-snippet] .jt-meta-btn::after{content:"";position:absolute;top:3px;right:3px;width:6px;height:6px;border-radius:50%;background:#d97757;border:1px solid #1c1917;pointer-events:none}',
      // Mobile preview button: icon-only dark chip matching the other
      // top-bar icon buttons. Affordance comes from a hover-popover
      // ("Mobile view") styled the same as the proxy reviewer's
      // .viewport-tab-tip — cream surface, hard 3px shadow, drop-cap
      // arrow — so the snippet and proxy chrome read as one product.
      '[data-copper-snippet] .jt-mobile-preview-btn{background:#0c0a09;border:1px solid #44403c;border-radius:8px;flex-shrink:0;padding:6px 8px;justify-content:center;min-width:32px;position:relative}',
      '[data-copper-snippet] .jt-mobile-preview-btn .jt-mobile-preview-icon{flex-shrink:0}',
      '[data-copper-snippet] .jt-mobile-preview-btn:hover{background:#1c1917;color:#fbbf24}',
      '[data-copper-snippet] .jt-mobile-preview-tip{background:#fdf9f0!important;border:2px solid #1c1917!important;border-radius:8px!important;box-shadow:3px 3px 0 #1c1917!important;color:#1c1917!important;display:none!important;font-family:inherit!important;font-size:11.5px!important;font-weight:800!important;left:50%!important;letter-spacing:0.01em!important;line-height:1!important;padding:6px 10px!important;pointer-events:none!important;position:absolute!important;text-align:left!important;top:calc(100% + 10px)!important;transform:translateX(-50%)!important;white-space:nowrap!important;z-index:2147483647!important}',
      '[data-copper-snippet] .jt-mobile-preview-tip::before{border:6px solid transparent!important;border-bottom-color:#1c1917!important;bottom:100%!important;content:""!important;left:50%!important;position:absolute!important;transform:translateX(-50%)!important}',
      '[data-copper-snippet] .jt-mobile-preview-btn:hover .jt-mobile-preview-tip,[data-copper-snippet] .jt-mobile-preview-btn:focus-visible .jt-mobile-preview-tip{display:block!important}',
      '[data-copper-snippet] .jt-view-toggle{display:flex;align-items:center;gap:8px;padding:4px 10px;background:#0c0a09;border:1px solid #44403c;border-radius:8px;font-size:11px;font-weight:600;flex-shrink:0}',
      '[data-copper-snippet] .jt-view-toggle-label{transition:color 120ms;color:#78716c}',
      '[data-copper-snippet] .jt-view-toggle-label.is-active{color:#fef3c7}',
      '[data-copper-snippet] .jt-view-toggle-track{position:relative;width:32px;height:18px;border-radius:999px;background:#44403c;border:0;padding:0;cursor:pointer;transition:background 160ms}',
      '[data-copper-snippet] .jt-view-toggle[data-state="edited"] .jt-view-toggle-track{background:#d97757}',
      '[data-copper-snippet] .jt-view-toggle-thumb{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fef3c7;transition:left 160ms}',
      '[data-copper-snippet] .jt-view-toggle[data-state="edited"] .jt-view-toggle-thumb{left:16px}',
      '[data-copper-snippet] .jt-flex{flex:1 1 0;min-width:0}',
      '[data-copper-snippet] .jt-rec{display:inline-flex;align-items:center;gap:5px;color:#fca5a5;font-size:11px;font-weight:700;flex-shrink:0}',
      '[data-copper-snippet] .jt-rec::before{content:"";width:8px;height:8px;border-radius:50%;background:#ef4444;animation:jt-pulse 1.6s infinite}',
      '@keyframes jt-pulse{0%,100%{opacity:1}50%{opacity:0.4}}',
      '[data-copper-snippet] .jt-chip{display:inline-flex;align-items:center;gap:6px;background:#0c0a09;border:1px solid #44403c;color:#fef3c7;border-radius:999px;min-height:30px;max-width:140px;padding:3px 10px 3px 3px;font-size:11px;font-weight:600;flex-shrink:0}',
      '[data-copper-snippet] .jt-chip-avatar{display:inline-flex;align-items:center;justify-content:center;background:#fbbf24;color:#1c1917;border-radius:50%;width:22px;height:22px;font-size:10px;font-weight:700}',
      '[data-copper-snippet] .jt-chip-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '[data-copper-snippet] .jt-send-btn{display:inline-flex;align-items:center;gap:8px;background:#d97757;color:#1c1917;border:0;border-radius:10px;min-height:36px;padding:8px 14px;font-family:inherit;font-size:13px;font-weight:700;cursor:pointer;box-shadow:0 3px 0 #1c1917,0 0 0 1px #1c1917;transform:translateY(-1px);transition:all 120ms;flex-shrink:0}',
      '[data-copper-snippet] .jt-send-btn[disabled]{background:#44403c;color:#a8a29e;box-shadow:none;transform:none;cursor:not-allowed}',
      '[data-copper-snippet] .jt-send-btn-empty{background:#44403c;color:#a8a29e;box-shadow:none;transform:none;cursor:not-allowed}',
      '[data-copper-snippet] .jt-count-pill{display:inline-flex;align-items:center;justify-content:center;background:#1c1917;color:#fef3c7;border-radius:999px;min-width:22px;padding:2px 7px;font-size:11px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums}',
      '[data-copper-snippet] .jt-send-arrow{font-size:14px;line-height:1}',
      '[data-copper-snippet] .jt-status{display:none}',
      '[data-copper-snippet] .jt-status.is-visible{display:inline-flex;color:#fef3c7;font-size:11px;font-weight:700;padding:0 4px;flex-shrink:0}',
      '[data-copper-snippet] .jt-icon{width:14px;height:14px;display:inline-block;flex:0 0 auto}',
      // Unsent-changes nudge banner; rendered as a sibling of .jt-bar so
      // it stacks naturally below it.
      '[data-copper-snippet] .jt-banner{display:none;align-items:center;gap:8px;padding:6px 16px;background:#fef3c7;border-bottom:1px dashed #d97757;font-size:12px;color:#78350f}',
      '[data-copper-snippet] .jt-banner.is-visible{display:flex}',
      '[data-copper-snippet] .jt-banner b{font-weight:800}',
      // Inline edit popover — replaces window.prompt() for text/image/comment edits.
      // Brand-aligned: cream paper, copper header, ink outline, sticker shadow.
      '[data-copper-snippet] .jt-popover-backdrop{position:fixed;inset:0;background:rgba(28,25,23,0.18);z-index:2147483646;cursor:default}',
      '[data-copper-snippet] .jt-popover{position:fixed;z-index:2147483647;width:min(360px,calc(100vw - 24px));background:#fdf9f0;border:2.5px solid #1c1917;border-radius:14px;box-shadow:5px 5px 0 #d97757,0 24px 40px -16px rgba(28,25,23,0.45);font-family:Inter,system-ui,sans-serif;font-size:13px;color:#1c1917;overflow:hidden;animation:jt-popover-in 140ms ease-out}',
      '@keyframes jt-popover-in{from{opacity:0;transform:translateY(-4px) scale(0.98)}to{opacity:1;transform:none}}',
      '@keyframes jt-shake{0%,100%{transform:translateX(0)}25%{transform:translateX(-4px)}75%{transform:translateX(4px)}}',
      // Confetti burst — fires once when the handoff send modal flips to the
      // sent phase. Pieces are absolutely positioned at center and animate
      // outward via per-piece --end-transform CSS variable.
      '@keyframes jt-confetti{0%{transform:translate(0,0) rotate(0);opacity:1}100%{transform:var(--end-transform);opacity:0}}',
      '[data-copper-snippet] .jt-confetti-burst{position:absolute;inset:0;pointer-events:none;overflow:visible}',
      '[data-copper-snippet] .jt-confetti-burst span{position:absolute;left:50%;top:50%;width:8px;height:12px;border:1.5px solid #1c1917;animation:jt-confetti 900ms cubic-bezier(0.16,1,0.3,1) both}',
      '@media (prefers-reduced-motion: reduce){[data-copper-snippet] .jt-confetti-burst span{animation:none;opacity:0}}',
      '[data-copper-snippet] .jt-popover header{display:flex;align-items:center;justify-content:space-between;background:#d97757;border-bottom:2px solid #1c1917;padding:8px 12px;font-family:Fraunces,Georgia,serif;font-weight:900;font-size:13px;color:#1c1917}',
      '[data-copper-snippet] .jt-popover-close{display:inline-flex;align-items:center;justify-content:center;background:transparent;color:#1c1917;border:0;padding:0;font-size:18px;line-height:1;font-weight:900;cursor:pointer;width:22px;height:22px}',
      '[data-copper-snippet] .jt-popover-body{padding:12px;display:grid;gap:6px}',
      '[data-copper-snippet] .jt-popover-body small{color:#78716c;font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:0.05em}',
      '[data-copper-snippet] .jt-popover-input{width:100%;background:#fef3c7;border:2px solid #d97757;border-radius:9px;padding:9px 10px;font-family:inherit;font-size:13px;font-weight:600;color:#1c1917;resize:vertical;outline:none;line-height:1.4;margin:0;box-sizing:border-box}',
      '[data-copper-snippet] .jt-popover-input:focus{border-color:#1c1917;box-shadow:0 0 0 3px rgba(217,119,87,0.35)}',
      '[data-copper-snippet] .jt-popover-input.is-error{border-color:#fb7185;background:#fff1f2;animation:jt-shake 320ms cubic-bezier(0.16,1,0.3,1)}',
      '[data-copper-snippet] .jt-popover-hint{color:#78716c;font-size:10px;font-weight:600;margin:0}',
      '[data-copper-snippet] .jt-popover-hint.is-error{color:#9a3412;animation:jt-shake 380ms cubic-bezier(0.16,1,0.3,1)}',
      '[data-copper-snippet] .jt-popover-hint.is-loading{align-items:center;color:#b45309;display:inline-flex;gap:6px}',
      '[data-copper-snippet] .jt-popover-hint.is-loading .jt-paw-spinner{width:14px;height:14px}',
      // "Switch to Browse" affordance — sits between body and footer so reviewers
      // who pulled up the popover by mistake have a one-click escape to navigate
      // the host page instead of having to find the toolbar's Browse tab.
      // Dashed top border matches the popover's other inset rows; cream tint
      // ties it to the Vibe Assist panel so it reads as part of the modal.
      '[data-copper-snippet] .jt-popover-nav-hint{display:flex;align-items:center;justify-content:center;gap:6px;padding:8px 12px;border-top:1.5px dashed rgba(28,25,23,0.18);background:rgba(254,243,199,0.45);color:#78716c;font-family:inherit;font-size:11px;font-weight:600;line-height:1.3;flex-wrap:wrap;text-align:center}',
      '[data-copper-snippet] .jt-popover-nav-hint-icon{flex:0 0 auto;font-size:13px;color:#78716c;display:inline-flex;align-items:center;line-height:1;opacity:0.75}',
      '[data-copper-snippet] .jt-popover-nav-hint-link{background:transparent;border:0;padding:0;color:#d97757;font-family:inherit;font-size:11px;font-weight:900;cursor:pointer;text-decoration:underline;text-decoration-thickness:1.5px;text-underline-offset:2px}',
      '[data-copper-snippet] .jt-popover-nav-hint-link:hover{color:#c2410c}',
      '[data-copper-snippet] .jt-popover.is-comment .jt-popover-nav-hint-link{color:#7c3aed}',
      '[data-copper-snippet] .jt-popover.is-comment .jt-popover-nav-hint-link:hover{color:#5b21b6}',
      // Warning banner shown above the image-upload row when the target is an
      // animated SVG / Lottie player. Amber stripe so it reads as caution
      // without nuking the save affordance (reviewer can still proceed if
      // they meant to swap an animation for a still image — see § 4.2 of
      // [[Lottie and animated SVG handling — 2026-05-12]]).
      '[data-copper-snippet] .jt-popover-warning{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1.5px solid #b45309;background:#fef3c7;border-radius:9px;color:#78350f;font-size:11px;font-weight:700;line-height:1.4;margin:2px 0}',
      '[data-copper-snippet] .jt-popover-warning .jt-popover-warning-icon{flex:0 0 auto;font-size:14px;line-height:1}',
      '[data-copper-snippet] .jt-popover-or{display:flex;align-items:center;gap:8px;color:#78716c;font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;margin:2px 0}',
      '[data-copper-snippet] .jt-popover-or::before,[data-copper-snippet] .jt-popover-or::after{content:"";flex:1;height:1px;background:#e7e5e4}',
      '[data-copper-snippet] .jt-popover-upload{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:#fef3c7;color:#1c1917;border:2px dashed #d97757;border-radius:9px;padding:10px 12px;font-family:inherit;font-size:12px;font-weight:800;cursor:pointer;transition:background 120ms ease;margin:0;width:100%;box-sizing:border-box}',
      '[data-copper-snippet] .jt-popover-upload:hover{background:#fde68a}',
      '[data-copper-snippet] .jt-popover-upload[aria-disabled="true"]{opacity:0.55;cursor:not-allowed}',
      '[data-copper-snippet] .jt-popover-upload .jt-icon{width:14px;height:14px}',
      '[data-copper-snippet] .jt-popover footer{display:flex;justify-content:flex-end;align-items:center;gap:8px;padding:0 12px 12px}',
      '[data-copper-snippet] .jt-popover-cancel{background:transparent;color:#44403c;border:0;font-family:inherit;font-size:12px;font-weight:800;padding:6px 10px;cursor:pointer;border-radius:8px}',
      '[data-copper-snippet] .jt-popover-cancel:hover{color:#1c1917;background:#f5e6d3}',
      '[data-copper-snippet] .jt-popover-save{background:#1c1917;color:#fef3c7;border:2px solid #1c1917;border-radius:9px;font-family:inherit;font-size:12px;font-weight:900;padding:7px 14px;cursor:pointer;box-shadow:0 3px 0 #d97757}',
      '[data-copper-snippet] .jt-popover-save:hover{transform:translateY(-1px);box-shadow:0 4px 0 #d97757}',
      '[data-copper-snippet] .jt-popover-save:active{transform:translateY(2px);box-shadow:0 1px 0 #d97757}',
      // Tertiary button (e.g. "Replace whole image" on the SVG wordmark text-
      // edit popover). Outlined to read as subordinate to Save without
      // hiding behind Cancel. See [[Inline SVG wordmark replacement —
      // 2026-05-12]] §4.2.
      '[data-copper-snippet] .jt-popover-secondary{background:transparent;color:#1c1917;border:2px solid #1c1917;border-radius:9px;font-family:inherit;font-size:12px;font-weight:800;padding:5px 11px;cursor:pointer}',
      '[data-copper-snippet] .jt-popover-secondary:hover{background:#fde68a}',
      '[data-copper-snippet] .jt-popover-secondary:active{transform:translateY(1px)}',
      // Original/Edited overlay: shown above the popover header for the text
      // variant, displays the original copy with a strikethrough.
      '[data-copper-snippet] .jt-popover-original{background:#fef9ec;border-radius:6px;padding:6px 8px;color:#a8a29e;font-size:12px;line-height:1.35;text-decoration:line-through;text-decoration-color:rgba(168,162,158,0.7);max-height:64px;overflow:auto;word-break:break-word}',
      '[data-copper-snippet] .jt-popover-target{background:#fef9ec;border-radius:6px;padding:6px 8px;color:#57534e;font-size:12px;line-height:1.35;font-style:italic;max-height:64px;overflow:auto;word-break:break-word}',
      // Comment-variant uses purple chrome.
      // Comment-kind picker: 4 pills above the textarea so reviewers can tag
      // their note as comment / question / feature idea / bug. Pills mirror
      // the in-app reviewer treatment (.comment-kind-picker in styles.css).
      '[data-copper-snippet] .jt-kind-picker{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:4px}',
      '[data-copper-snippet] .jt-kind-option{background:#fef3c7;color:#1c1917;border:1.5px solid #1c1917;border-radius:999px;padding:4px 9px;font-family:inherit;font-size:11px;font-weight:800;cursor:pointer;line-height:1.2}',
      '[data-copper-snippet] .jt-kind-option:hover{background:#fde68a}',
      '[data-copper-snippet] .jt-kind-option.is-selected{background:#1c1917;color:#fef3c7}',
      '[data-copper-snippet] .jt-popover.is-comment header{background:#7c3aed;color:#fef3c7;border-bottom-color:#5b21b6}',
      '[data-copper-snippet] .jt-popover.is-comment .jt-popover-close{color:#fef3c7}',
      '[data-copper-snippet] .jt-popover.is-comment .jt-popover-input{border-color:#7c3aed;background:#faf5ff}',
      '[data-copper-snippet] .jt-popover.is-comment .jt-popover-input:focus{border-color:#5b21b6;box-shadow:0 0 0 3px rgba(124,58,237,0.25)}',
      '[data-copper-snippet] .jt-popover.is-comment .jt-popover-save{box-shadow:0 3px 0 #7c3aed}',
      '[data-copper-snippet] .jt-popover.is-comment .jt-popover-save:hover{box-shadow:0 4px 0 #7c3aed}',
      '[data-copper-snippet] .jt-popover.is-comment .jt-popover-save:active{box-shadow:0 1px 0 #7c3aed}',
      // Vibe Assist panel (text variant). Sits above the hint line so the
      // reviewer can pick a vibe without leaving the popover.
      '[data-copper-snippet] .jt-vibe{display:grid;gap:6px;padding:8px;border:2px solid #1c1917;border-radius:9px;background:rgba(254,243,199,0.55);margin-top:2px}',
      '[data-copper-snippet] .jt-vibe-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;font-weight:900;color:#1c1917;letter-spacing:0.01em}',
      '[data-copper-snippet] .jt-vibe-head .jt-vibe-label{display:inline-flex;align-items:center;gap:4px;font-family:Fraunces,Georgia,serif}',
      '[data-copper-snippet] .jt-vibe-head .jt-vibe-usage{color:#78716c;font-family:Inter,system-ui,sans-serif;font-weight:700;font-size:10px;text-transform:none;letter-spacing:0}',
      '[data-copper-snippet] .jt-vibe-options{display:flex;flex-wrap:wrap;gap:6px}',
      '[data-copper-snippet] .jt-vibe-option{background:#fef3c7;color:#1c1917;border:1.5px solid #1c1917;border-radius:999px;padding:4px 9px;font-family:inherit;font-size:11px;font-weight:800;cursor:pointer;line-height:1.2}',
      '[data-copper-snippet] .jt-vibe-option:hover{background:#fde68a}',
      '[data-copper-snippet] .jt-vibe-option.is-selected{background:#1c1917;color:#fef3c7}',
      '[data-copper-snippet] .jt-vibe-option[disabled]{opacity:0.55;cursor:not-allowed}',
      '[data-copper-snippet] .jt-vibe-suggestions{list-style:none;margin:0;padding:0;display:grid;gap:4px}',
      '[data-copper-snippet] .jt-vibe-suggestion{background:#fff;color:#1c1917;border:1.5px dashed #d97757;border-radius:8px;padding:6px 8px;font-family:inherit;font-size:12px;font-weight:600;cursor:pointer;text-align:left;width:100%;line-height:1.35}',
      '[data-copper-snippet] .jt-vibe-suggestion:hover{background:#fef3c7;border-style:solid}',
      '[data-copper-snippet] .jt-vibe-status{margin:0;font-size:11px;font-weight:700;color:#78716c;display:flex;align-items:center;gap:6px}',
      '[data-copper-snippet] .jt-vibe-status.is-error{color:#9a3412}',
      // Paw spinner — four trotting paw prints, fade-cycled. Mirrors PawSpinner
      // in src/client/App.tsx so the snippet popover speaks the same brand
      // language as the in-app reviewer's "Creating…" button.
      '[data-copper-snippet] .jt-paw-spinner{display:inline-block;position:relative;width:18px;height:18px;color:#d97757;flex:none}',
      '[data-copper-snippet] .jt-paw-spinner-paw{position:absolute;display:block;width:8.1px;height:8.1px;transform-origin:center;animation:jt-paw-fade 1.2s cubic-bezier(0.4,0,0.2,1) infinite}',
      '[data-copper-snippet] .jt-paw-spinner-paw ellipse{fill:currentColor;stroke:#1c1917;stroke-width:1.2px}',
      '[data-copper-snippet] .jt-paw-spinner-paw:nth-child(1){left:27%;top:0;transform:rotate(0deg)}',
      '[data-copper-snippet] .jt-paw-spinner-paw:nth-child(2){animation-delay:150ms;right:0;top:27%;transform:rotate(90deg)}',
      '[data-copper-snippet] .jt-paw-spinner-paw:nth-child(3){animation-delay:300ms;bottom:0;left:27%;transform:rotate(180deg)}',
      '[data-copper-snippet] .jt-paw-spinner-paw:nth-child(4){animation-delay:450ms;left:0;top:27%;transform:rotate(270deg)}',
      '@keyframes jt-paw-fade{0%{opacity:0.2}50%{opacity:1}100%{opacity:0.2}}',
      '@media (prefers-reduced-motion: reduce){[data-copper-snippet] .jt-paw-spinner-paw{animation:none;opacity:0.7}}',
      '[data-copper-snippet] .jt-vibe-upgrade{display:flex;flex-direction:column;gap:4px;margin-top:2px}',
      '[data-copper-snippet] .jt-vibe-upgrade-msg{margin:0;font-size:11px;color:#1c1917}',
      '[data-copper-snippet] .jt-vibe-upgrade-btn{align-self:flex-start;background:#1c1917;color:#fef3c7;border:2px solid #1c1917;border-radius:8px;padding:5px 10px;font-family:inherit;font-size:11px;font-weight:900;cursor:pointer}',
      '[data-copper-snippet] .jt-vibe-upgrade-btn[disabled]{opacity:0.65;cursor:default}',
      // Hover affordance. Color flips via the --jt-hover CSS variable on
      // <html>, which the snippet sets when the reviewer switches modes.
      ':root{--jt-hover:#c2410c}',
      '.copper-highlight{outline:2px dashed var(--jt-hover)!important;outline-offset:3px!important;cursor:pointer!important;border-radius:2px!important}',
      // Iframe overlay (V1, snippet-only): a transparent rectangle over each
      // visible <iframe> in edit/comment mode. A faint dashed outline +
      // pointer cursor signals "clickable" without obscuring the iframe's
      // own content for the reviewer to peek at. Hover state flips to the
      // brand-orange .copper-highlight class via the overlay's mouseover
      // handler. See [[Iframe embed replacement — 2026-05-12]].
      '[data-jetti-iframe-overlay]{outline:1px dashed rgba(217,119,87,0.55)!important;outline-offset:-1px!important;border-radius:2px!important;transition:outline-color 120ms}',
      ':root[data-jetti-active-mode="comment"] [data-jetti-iframe-overlay]{outline-color:rgba(124,58,237,0.55)!important}',
      // Brand cursor in Comment mode: the host page's pointer becomes the
      // copper-orange arrow from the Motion Gallery (motion-tiles.jsx:520
      // — the same SVG that lived inside the removed RemoteCursor floating
      // decoration). The floating decoration was misleading because it
      // implied multi-reviewer presence; styling the reviewer's own cursor
      // is just brand polish while commenting — no fake presence implied.
      // Why Comment mode and not Edit: Edit-mode's click-target affordance
      // is the dashed outline + per-element hover, so the cursor doesn't
      // need to carry meaning. Comment-mode lets the reviewer click anywhere
      // (page-level pins V1+), so a tool-style branded pointer reads as
      // "you're holding the annotation tool." Edit mode keeps the OS arrow.
      // Selector keys off :root[data-jetti-active-mode], which the snippet
      // writes when the reviewer switches modes (mirrors the --jt-hover
      // pattern). The chrome's own buttons keep their pointer/not-allowed
      // cursors via specificity ([data-copper-snippet] .jt-icon-btn{cursor:pointer}
      // already wins over body). Hotspot 2 2 = the arrow tip in the SVG.
      // Orange fill (#d97757) — even though Comment-mode highlights flip
      // --jt-hover to purple, the cursor stays brand-orange so it reads
      // as "Jetti pointer" not "comment color swatch."
      ':root[data-jetti-active-mode="comment"] body{cursor:url("data:image/svg+xml;utf8,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2720%27 height=%2722%27 viewBox=%270 0 20 22%27%3E%3Cpath d=%27M2 2L2 18L7 14L11 20L14 18L10 12L16 12Z%27 fill=%27%23d97757%27 stroke=%27%231c1917%27 stroke-width=%271.5%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E") 2 2,auto!important}',
      // Edited-element badge for text patches: tinted background + corner dot.
      '[data-jetti-edited="text"]{position:relative!important;background-color:rgba(194,65,12,0.10)!important;border-radius:2px!important;transition:background-color 120ms}',
      '[data-jetti-edited="text"]::after{content:""!important;position:absolute!important;top:-7px!important;right:-7px!important;width:13px!important;height:13px!important;background:#c2410c!important;border-radius:50%!important;border:2px solid #fffaf2!important;box-shadow:0 1px 3px rgba(0,0,0,0.2)!important;z-index:5!important;pointer-events:none!important}',
      // Edited image: outlined frame so the swap reads at a glance.
      '[data-jetti-edited="image"]{outline:3px solid #c2410c!important;outline-offset:0!important}',
      // Commented-element pin: chat-bubble glyph at top-right so the reviewer can see
      // where they've commented at a glance (the proxy iframe path got this in #96/#101;
      // the snippet path was missing the marker entirely — vibeycoder.ai + jetti.co dogfood,
      // 2026-05-08). Background-image carries an inline SVG of the bubble glyph so we keep
      // the snippet self-contained — no extra fetch, no host-page font dependency.
      '[data-jetti-commented]{position:relative!important}',
      '[data-jetti-commented]::after{content:""!important;position:absolute!important;top:-12px!important;right:-12px!important;width:24px!important;height:24px!important;background:#c2410c url("data:image/svg+xml;utf8,%3Csvg viewBox=%270 0 16 16%27 xmlns=%27http://www.w3.org/2000/svg%27%3E%3Cpath d=%27M3 2.5h10A1.5 1.5 0 0 1 14.5 4v6A1.5 1.5 0 0 1 13 11.5H8.2l-2.95 2.46a.5.5 0 0 1-.82-.39V11.5H3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5z%27 fill=%27%23ffffff%27/%3E%3C/svg%3E") center/12px 12px no-repeat!important;border-radius:50%!important;border:2px solid #fffaf2!important;box-shadow:0 2px 8px rgba(0,0,0,0.45),0 0 0 1px rgba(0,0,0,0.12)!important;z-index:6!important;pointer-events:none!important}',
      // Hover popover surfaces the comment body immediately — native title
      // tooltip has a ~1.5s delay which Ross hit on jetti.co dogfood. Real
      // child element so we get full styling control. pointer-events:none
      // keeps clicks falling through to the commented element.
      '.jt-comment-pop{position:absolute!important;top:-46px!important;right:-12px!important;min-width:180px!important;max-width:280px!important;padding:8px 10px!important;background:#1c1917!important;color:#fafaf9!important;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif!important;border-radius:6px!important;box-shadow:0 6px 18px rgba(0,0,0,0.25)!important;white-space:pre-wrap!important;word-break:break-word!important;display:none!important;pointer-events:none!important;z-index:7!important;text-align:left!important;font-weight:400!important}',
      '[data-jetti-commented]:hover > .jt-comment-pop{display:block!important}',
      // Page-level comment pin: a freestanding chat-bubble dot dropped at the
      // reviewer\'s click coordinates when they commented on a region (not a
      // specific element). Reuses the same glyph/colors as the element-anchored
      // dot so the UX is consistent. pointer-events:auto so hover surfaces the
      // popover; the parent layer is pointer-events:none so the pin doesn\'t
      // block clicks on the underlying page.
      '.jt-page-comment-pin{position:absolute!important;width:24px!important;height:24px!important;padding:0!important;margin:0!important;background:#c2410c url("data:image/svg+xml;utf8,%3Csvg viewBox=%270 0 16 16%27 xmlns=%27http://www.w3.org/2000/svg%27%3E%3Cpath d=%27M3 2.5h10A1.5 1.5 0 0 1 14.5 4v6A1.5 1.5 0 0 1 13 11.5H8.2l-2.95 2.46a.5.5 0 0 1-.82-.39V11.5H3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5z%27 fill=%27%23ffffff%27/%3E%3C/svg%3E") center/12px 12px no-repeat!important;border:2px solid #fffaf2!important;border-radius:50%!important;box-shadow:0 2px 8px rgba(0,0,0,0.45),0 0 0 1px rgba(0,0,0,0.12)!important;cursor:pointer!important;pointer-events:auto!important}',
      '.jt-page-comment-pin:hover > .jt-comment-pop{display:block!important}',
      '.jt-page-comment-pin > .jt-comment-pop{top:-46px!important;left:-12px!important;right:auto!important}',
      // When the reviewer flips to "Original" preview, suppress the badges so
      // the page reads exactly like the unedited target.
      '[data-jetti-view="original"] [data-jetti-edited]{background-color:transparent!important;outline:none!important}',
      '[data-jetti-view="original"] [data-jetti-edited="text"]::after{display:none!important}',
      '[data-jetti-view="original"] [data-jetti-commented]::after{display:none!important}',
      '[data-jetti-view="original"] [data-jetti-commented] > .jt-comment-pop{display:none!important}',
      '[data-jetti-view="original"] [data-jetti-page-comment-layer]{display:none!important}',
      // Send-confirm modal — opened by the top-bar Send button. Cream-card,
      // black-stroke, orange-shadow brand language matching the popover.
      '.jt-send-modal-backdrop{position:fixed;inset:0;z-index:2147483647;background:radial-gradient(circle at 14% 22%,rgba(217,119,87,0.18) 0%,transparent 40%),radial-gradient(circle at 86% 78%,rgba(21,128,61,0.16) 0%,transparent 40%),rgba(20,17,14,0.78);display:flex;align-items:center;justify-content:center;padding:24px;animation:jt-popover-in 160ms ease-out}',
      '.jt-send-modal{background:#fdf9f0;border:3px solid #1c1917;border-radius:22px;box-shadow:0 30px 80px rgba(0,0,0,0.55),8px 8px 0 rgba(28,25,23,0.9);color:#1c1917;display:flex;flex-direction:column;max-height:min(720px,calc(100vh - 48px));max-width:540px;width:min(100%,540px);padding:28px 30px 24px;position:relative;font-family:Inter,system-ui,sans-serif;font-size:13px;animation:jt-popover-in 200ms ease-out}',
      '.jt-send-modal-close{align-items:center;background:transparent;border:2px solid #1c1917;border-radius:999px;color:#1c1917;cursor:pointer;display:inline-flex;font-family:inherit;font-size:20px;font-weight:700;height:32px;justify-content:center;line-height:1;padding:0;position:absolute;right:18px;top:18px;width:32px}',
      '.jt-send-modal-close:hover{background:#fbbf24}',
      '.jt-send-modal-header{display:flex;flex-direction:column;gap:6px;padding-right:36px;margin-bottom:18px}',
      '.jt-send-modal-header h2{color:#1c1917;font-family:Fraunces,Georgia,serif;font-size:24px;font-weight:900;letter-spacing:0;line-height:1.15;margin:0}',
      '.jt-send-modal-header p{color:#57534e;font-size:14px;font-weight:500;line-height:1.5;margin:0}',
      '.jt-send-modal-header p strong{color:#1c1917;font-weight:700}',
      '.jt-send-modal-summary{border:2px solid #1c1917;border-radius:14px;background:#fff7ed;display:grid;grid-template-columns:repeat(3,1fr);margin:0 0 16px;overflow:hidden}',
      '.jt-send-modal-stat{align-items:center;display:flex;flex-direction:column;gap:2px;padding:12px 4px;text-align:center}',
      '.jt-send-modal-stat + .jt-send-modal-stat{border-left:2px solid #1c1917}',
      '.jt-send-modal-stat strong{font-family:Fraunces,Georgia,serif;font-size:26px;font-weight:900;line-height:1}',
      '.jt-send-modal-stat span{color:#57534e;font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase}',
      '.jt-send-modal-note{color:#92400e;font-size:13px;font-weight:600;line-height:1.45;margin:0 0 12px}',
      '.jt-send-modal-details{border:2px solid #1c1917;border-radius:14px;background:#fffaf0;display:flex;flex-direction:column;margin:0 0 16px;max-height:280px;overflow-y:auto}',
      '.jt-send-modal-group + .jt-send-modal-group{border-top:2px solid #1c1917}',
      '.jt-send-modal-group-header{align-items:center;background:#fff7ed;color:#1c1917;display:flex;font-size:11px;font-weight:800;gap:6px;letter-spacing:0.08em;padding:8px 12px;position:sticky;text-transform:uppercase;top:0;z-index:1}',
      '.jt-send-modal-group-header em{background:#1c1917;border-radius:999px;color:#fdf9f0;font-size:10px;font-style:normal;font-weight:800;letter-spacing:0.04em;margin-left:auto;padding:2px 8px}',
      '.jt-send-modal-group-list{display:flex;flex-direction:column;gap:0;list-style:none;margin:0;padding:0}',
      '.jt-send-modal-item{border-top:1px dashed rgba(28,25,23,0.18);display:flex;flex-direction:column;gap:6px;padding:10px 12px}',
      '.jt-send-modal-item:first-child{border-top:none}',
      '.jt-send-modal-item-body{align-items:center;color:#1c1917;display:flex;flex-wrap:wrap;font-size:13px;font-weight:500;gap:6px;line-height:1.4}',
      '.jt-send-modal-item-from{color:#78716c;flex:1 1 0;min-width:0;overflow:hidden;text-decoration:line-through;text-decoration-color:rgba(120,113,108,0.6);text-overflow:ellipsis;white-space:nowrap}',
      '.jt-send-modal-item-arrow{color:#57534e;flex:0 0 auto;font-size:14px;line-height:1}',
      '.jt-send-modal-item-to{color:#1c1917;flex:1 1 0;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.jt-send-modal-item-comment{color:#1c1917;font-style:italic;font-weight:500;line-height:1.4;overflow-wrap:anywhere}',
      '.jt-send-modal-item-thumb{border:2px solid #1c1917;border-radius:8px;flex:0 0 auto;height:32px;object-fit:cover;width:32px}',
      '.jt-send-modal-item-thumb-fallback{align-items:center;background:#fed7aa;color:#1c1917;display:inline-flex;font-size:14px;justify-content:center}',
      '.jt-send-modal-item-meta{align-items:center;display:flex;flex-wrap:wrap;gap:6px}',
      '.jt-send-modal-page-tag{background:#fefce8;border:1.5px solid #1c1917;border-radius:999px;color:#1c1917;font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;font-size:10px;font-weight:700;padding:2px 8px}',
      '.jt-send-modal-status{color:#9a3412;font-size:12px;font-weight:600;line-height:1.4;margin:0 0 10px;min-height:1em}',
      '.jt-send-modal-actions{display:flex;gap:10px;justify-content:flex-end}',
      '.jt-send-modal-cancel,.jt-send-modal-primary{align-items:center;border-radius:999px;cursor:pointer;display:inline-flex;font-family:inherit;font-size:14px;font-weight:700;gap:8px;height:40px;padding:0 18px;transition:transform 120ms ease,background-color 120ms ease}',
      '.jt-send-modal-cancel{background:transparent;border:2px solid #1c1917;color:#1c1917}',
      '.jt-send-modal-cancel:hover:not(:disabled){background:#f5f0e6}',
      '.jt-send-modal-primary{background:#1c1917;border:2px solid #1c1917;color:#fdf9f0;box-shadow:3px 3px 0 #d97757}',
      '.jt-send-modal-primary:hover:not(:disabled){background:#d97757;transform:translate(-1px,-1px);box-shadow:4px 4px 0 #1c1917}',
      '.jt-send-modal-primary:disabled,.jt-send-modal-cancel:disabled{cursor:not-allowed;opacity:0.6}',
      '.jt-send-modal.is-sent .jt-send-modal-header{align-items:center;text-align:center;padding-right:0}',
      '.jt-send-modal.is-sent .jt-send-modal-header::before{content:"";display:block;width:64px;height:64px;background:#dcfce7;border:3px solid #15803d;border-radius:999px;box-shadow:4px 4px 0 #15803d;color:#15803d;margin:6px auto 12px;background-image:url("data:image/svg+xml;utf8,<svg xmlns=\\'http://www.w3.org/2000/svg\\' width=\\'28\\' height=\\'28\\' viewBox=\\'0 0 24 24\\' fill=\\'none\\' stroke=\\'%2315803d\\' stroke-width=\\'2.5\\' stroke-linecap=\\'round\\' stroke-linejoin=\\'round\\'><polyline points=\\'20 6 9 17 4 12\\'/></svg>");background-repeat:no-repeat;background-position:center}',
      // Confetti burst for the send modal's sent-phase. Unscoped because the
      // modal renders outside [data-copper-snippet]; mirrors the scoped rules
      // above (which fire inside the snippet UI root).
      '.jt-send-modal .jt-confetti-burst{position:absolute;inset:0;pointer-events:none;overflow:visible}',
      '.jt-send-modal .jt-confetti-burst span{position:absolute;left:50%;top:50%;width:8px;height:12px;border:1.5px solid #1c1917;animation:jt-confetti 900ms cubic-bezier(0.16,1,0.3,1) both}',
      '@media (prefers-reduced-motion: reduce){.jt-send-modal .jt-confetti-burst span{animation:none;opacity:0}}',
      // ---- Page-metadata modal (V1) ----
      // Reuses .jt-send-modal-backdrop / .jt-send-modal shell. The bits below
      // are .jt-meta-* variants that style the four field cards and the
      // og:image thumbnail row. Everything else (close button, header,
      // footer actions, status line) reuses the existing send-modal classes
      // so visual identity stays consistent.
      '.jt-meta-modal{display:flex;flex-direction:column;gap:14px;margin:0 0 16px;max-height:420px;overflow-y:auto;padding-right:2px}',
      '.jt-meta-field{display:flex;flex-direction:column;gap:6px;border:2px solid #1c1917;border-radius:14px;background:#fffaf0;padding:12px 14px}',
      '.jt-meta-field-label{color:#1c1917;font-family:Fraunces,Georgia,serif;font-size:14px;font-weight:800;line-height:1.2;margin:0}',
      '.jt-meta-field-hint{color:#57534e;font-size:12px;font-weight:500;line-height:1.4;margin:0}',
      '.jt-meta-field-input,.jt-meta-field-textarea{background:#fff7ed;border:1.5px solid #1c1917;border-radius:8px;color:#1c1917;font-family:inherit;font-size:13px;font-weight:500;line-height:1.4;padding:8px 10px;width:100%}',
      '.jt-meta-field-input:focus,.jt-meta-field-textarea:focus{outline:2px solid #d97757;outline-offset:1px}',
      '.jt-meta-field-textarea{min-height:64px;resize:vertical}',
      // OG-image preview row: side-by-side thumbnail + "Edit social image" CTA.
      // The thumb falls back to a placeholder tile when no og:image is set.
      '.jt-meta-image-row{align-items:center;display:flex;gap:12px}',
      '.jt-meta-image-thumb{border:2px solid #1c1917;border-radius:10px;background:#fef3c7;flex:0 0 auto;height:60px;width:90px;object-fit:cover}',
      '.jt-meta-image-thumb-fallback{align-items:center;color:#57534e;display:inline-flex;font-size:11px;font-weight:700;justify-content:center;letter-spacing:0.04em;text-align:center;text-transform:uppercase}',
      '.jt-meta-image-meta{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 auto}',
      '.jt-meta-image-url{color:#57534e;font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.jt-meta-image-btn{align-self:flex-start;align-items:center;background:transparent;border:2px solid #1c1917;border-radius:999px;color:#1c1917;cursor:pointer;display:inline-flex;font-family:inherit;font-size:12px;font-weight:700;gap:6px;height:30px;padding:0 12px}',
      '.jt-meta-image-btn:hover{background:#fbbf24}',
      // Walkthrough chrome (developer preview only): "Walk through N edits" pill
      // in the top bar, stepper bar that drops underneath it on activation, and
      // the side panel that floats over the live customer site at bottom-right.
      // See [[Preview walkthrough — per-edit stepper idea — 2026-05-14]].
      '[data-copper-snippet] .jt-walkthrough-entry{align-items:center;background:#d97757;border:1px solid #b45a3c;border-radius:999px;color:#fef3c7;cursor:pointer;display:inline-flex;font-family:inherit;font-size:12px;font-weight:700;gap:6px;padding:6px 12px;flex-shrink:0;transition:background 120ms}',
      '[data-copper-snippet] .jt-walkthrough-entry:hover{background:#b45a3c}',
      '[data-copper-snippet] .jt-walkthrough-entry:focus-visible{outline:2px solid #fef3c7;outline-offset:2px}',
      '[data-copper-snippet] .jt-walkthrough-sparkle{display:inline-block;font-size:11px}',
      '[data-copper-snippet] .jt-walkthrough-bar{align-items:center;background:#fef3c7;border-bottom:1px solid #d97757;display:flex;flex-wrap:wrap;gap:8px 12px;padding:8px 14px;font-size:12px;color:#78350f}',
      '[data-copper-snippet] .jt-walkthrough-bar-label{font-size:11px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase}',
      '[data-copper-snippet] .jt-walkthrough-bar-controls{align-items:center;background:#fffaf2;border:1px solid #d6d3d1;border-radius:999px;display:inline-flex;gap:6px;padding:2px 4px}',
      '[data-copper-snippet] .jt-walkthrough-bar-step{align-items:center;background:transparent;border:0;border-radius:999px;color:#44403c;cursor:pointer;display:inline-flex;font-size:14px;font-weight:700;height:22px;justify-content:center;padding:0;width:22px}',
      '[data-copper-snippet] .jt-walkthrough-bar-step:hover:not([disabled]){background:#fef3c7;color:#1c1917}',
      '[data-copper-snippet] .jt-walkthrough-bar-step[disabled]{color:#d6d3d1;cursor:not-allowed}',
      '[data-copper-snippet] .jt-walkthrough-bar-progress{color:#44403c;font-size:12px;font-weight:600;padding:0 4px}',
      '[data-copper-snippet] .jt-walkthrough-bar-progress strong{color:#1c1917;font-weight:800}',
      '[data-copper-snippet] .jt-walkthrough-bar-page{color:#78716c;font-size:12px}',
      '[data-copper-snippet] .jt-walkthrough-bar-page code{background:transparent;color:#44403c;font-family:ui-monospace,"JetBrains Mono",monospace;font-size:11.5px}',
      '[data-copper-snippet] .jt-walkthrough-bar-close{background:transparent;border:1px solid #d6d3d1;border-radius:999px;color:#44403c;cursor:pointer;font-family:inherit;font-size:11.5px;font-weight:600;margin-left:auto;padding:3px 10px}',
      '[data-copper-snippet] .jt-walkthrough-bar-close:hover{background:#fef3c7;border-color:#d97757;color:#1c1917}',
      '.jt-walkthrough-panel{background:#fffaf2;border:1.5px solid #1c1917;border-radius:14px;bottom:24px;box-shadow:4px 4px 0 #1c1917;color:#1c1917;display:flex;flex-direction:column;font-family:Inter,system-ui,sans-serif;font-size:13px;gap:12px;max-height:calc(100vh - 220px);overflow:hidden;padding:14px 16px;position:fixed;right:24px;width:min(360px,calc(100vw - 48px));z-index:2147483646}',
      '.jt-walkthrough-panel-head{align-items:center;display:flex;justify-content:space-between}',
      '.jt-walkthrough-panel-eyebrow{color:#78350f;font-size:11px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase}',
      '.jt-walkthrough-panel-eyebrow strong{color:#1c1917;font-weight:800}',
      '.jt-walkthrough-panel-close{background:transparent;border:0;color:#78716c;cursor:pointer;font-size:22px;line-height:1;padding:0 4px}',
      '.jt-walkthrough-panel-close:hover{color:#1c1917}',
      '.jt-walkthrough-panel-meta{color:#44403c;display:flex;flex-direction:column;font-size:12px;gap:4px}',
      '.jt-walkthrough-panel-asked strong{color:#1c1917;font-weight:700}',
      '.jt-walkthrough-panel-page code{background:transparent;font-family:ui-monospace,"JetBrains Mono",monospace}',
      '.jt-walkthrough-panel-anchor{display:inline-flex;align-items:flex-start;gap:6px;color:#44403c;font-size:12px}',
      '.jt-walkthrough-panel-anchor-label{color:#78716c;font-size:10.5px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;flex-shrink:0;padding-top:1px}',
      '.jt-walkthrough-panel-anchor-value{color:#1c1917;word-break:break-word}',
      '.jt-walkthrough-panel-disclaimer{align-items:flex-start;background:#fef3c7;border:1px solid #b45309;border-radius:8px;color:#78350f;display:flex;font-size:11.5px;gap:8px;line-height:1.4;padding:7px 10px}',
      '.jt-walkthrough-panel-disclaimer-icon{flex:0 0 auto;font-size:13px;line-height:1.2}',
      // Per-edit screenshot thumbnail — clickable, expands to a lightbox modal.
      '.jt-walkthrough-panel-screenshot{align-items:stretch;background:#fff;border:1.5px solid #1c1917;border-radius:10px;color:inherit;cursor:pointer;display:flex;flex-direction:column;font-family:inherit;gap:0;margin:0;overflow:hidden;padding:0;text-align:left;transition:transform 120ms,box-shadow 120ms;width:100%}',
      '.jt-walkthrough-panel-screenshot:hover{box-shadow:0 4px 0 #d97757;transform:translateY(-1px)}',
      '.jt-walkthrough-panel-screenshot:focus-visible{outline:2px solid #d97757;outline-offset:2px}',
      '.jt-walkthrough-panel-screenshot img{display:block;width:100%;height:140px;object-fit:cover;object-position:top center;background:#f5f5f4}',
      '.jt-walkthrough-panel-screenshot-hint{background:#fef3c7;border-top:1px dashed #d97757;color:#78350f;font-size:11px;font-weight:600;padding:5px 10px;text-align:center}',
      // Lightbox modal overlay — fixed full-viewport, dims the page, holds the
      // full-resolution screenshot centered. Click-outside or × dismisses.
      '.jt-walkthrough-screenshot-modal{align-items:center;background:rgba(28,25,23,0.78);display:flex;inset:0;justify-content:center;padding:40px;position:fixed;z-index:2147483647}',
      '.jt-walkthrough-screenshot-modal img{max-width:100%;max-height:100%;border-radius:12px;border:2px solid #fef3c7;box-shadow:0 30px 80px -20px rgba(0,0,0,0.6);background:#fff}',
      '.jt-walkthrough-screenshot-modal-close{position:absolute;top:18px;right:22px;background:#fef3c7;border:2px solid #1c1917;border-radius:999px;color:#1c1917;cursor:pointer;font-family:inherit;font-size:22px;font-weight:800;height:36px;width:36px;display:inline-flex;align-items:center;justify-content:center;line-height:1;padding:0}',
      '.jt-walkthrough-screenshot-modal-close:hover{background:#fff}',
      // Spotlight overlay — punches a transparent disc out of a dimmed
      // full-viewport layer to draw the eye to a coord on the current page.
      // Pointer-events: none so the page underneath stays clickable.
      '.jt-walkthrough-spotlight{position:fixed;inset:0;pointer-events:none;z-index:2147483645;opacity:1;transition:opacity 400ms ease-out}',
      '.jt-walkthrough-spotlight-fading{opacity:0}',
      '@media (prefers-reduced-motion: reduce){.jt-walkthrough-spotlight{display:none}}',
      '.jt-walkthrough-panel-body{display:flex;flex-direction:column;gap:10px;overflow-y:auto;padding-right:2px}',
      '.jt-walkthrough-diff{display:flex;flex-direction:column;gap:8px}',
      '.jt-walkthrough-diff-row{border-radius:8px;display:flex;flex-direction:column;gap:4px;padding:8px 10px}',
      '.jt-walkthrough-diff-old{background:#f5f5f4;border:1px dashed #d6d3d1}',
      '.jt-walkthrough-diff-new{background:#fef3c7;border:1px solid #d97757}',
      '.jt-walkthrough-diff-label{color:#78716c;font-size:10.5px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase}',
      '.jt-walkthrough-diff-old .jt-walkthrough-diff-value{color:#78716c;font-size:13px;text-decoration:line-through;word-break:break-word}',
      '.jt-walkthrough-diff-new .jt-walkthrough-diff-value{color:#1c1917;font-size:13px;font-weight:600;word-break:break-word}',
      '.jt-walkthrough-diff-photo{display:grid;gap:10px;grid-template-columns:1fr 1fr}',
      '.jt-walkthrough-diff-photo-cell{background:#fff;border:1px solid #d6d3d1;border-radius:8px;display:flex;flex-direction:column;margin:0;overflow:hidden}',
      '.jt-walkthrough-diff-photo-cell figcaption{background:#f5f5f4;color:#78716c;font-size:10.5px;font-weight:700;letter-spacing:0.05em;padding:4px 8px;text-transform:uppercase}',
      '.jt-walkthrough-diff-photo-cell img{display:block;height:96px;object-fit:cover;width:100%}',
      '.jt-walkthrough-diff-empty{color:#78716c;font-size:12px;padding:12px 10px;text-align:center}',
      '.jt-walkthrough-diff-comment blockquote{background:#fef3c7;border-left:3px solid #d97757;border-radius:4px;color:#1c1917;font-size:13px;font-style:italic;line-height:1.45;margin:4px 0 0;padding:8px 10px;word-break:break-word}',
      '.jt-walkthrough-panel-foot{border-top:1px dashed #d6d3d1;display:flex;gap:8px;padding-top:10px}',
      '.jt-walkthrough-panel-nav{align-items:center;background:#fffaf2;border:1px solid #d6d3d1;border-radius:999px;color:#44403c;cursor:pointer;display:inline-flex;flex:1;font-family:inherit;font-size:12.5px;font-weight:600;gap:4px;justify-content:center;padding:6px 10px}',
      '.jt-walkthrough-panel-nav:hover:not([disabled]){background:#fef3c7;border-color:#d97757;color:#1c1917}',
      '.jt-walkthrough-panel-nav[disabled]{color:#d6d3d1;cursor:not-allowed}',
      '.jt-walkthrough-panel-nav.primary{background:#d97757;border-color:#b45a3c;color:#fffaf2}',
      '.jt-walkthrough-panel-nav.primary:hover:not([disabled]){background:#b45a3c}',
      // In-page highlight ring + pulse for the element the walkthrough is on.
      // Applied directly to the customer\'s DOM (same-origin), so the selector
      // is plain and the !important flags fight aggressive customer CSS.
      '.jt-walkthrough-highlight{outline:3px solid #d97757!important;outline-offset:4px!important;box-shadow:0 0 0 9px rgba(217,119,87,0.22)!important;animation:jt-walkthrough-pulse 1.6s ease-out 1!important;scroll-margin-block:96px!important}',
      '@keyframes jt-walkthrough-pulse{0%{box-shadow:0 0 0 0 rgba(217,119,87,0.55)}60%{box-shadow:0 0 0 18px rgba(217,119,87,0.10)}100%{box-shadow:0 0 0 9px rgba(217,119,87,0.22)}}'
    ].join('');
  }

  function topBarHtml(viewSession) {
    const sessionName = escapeHtml(viewSession.sessionName || 'Review session');
    const domain = escapeHtml(viewSession.domain || '');
    const reviewerFullName = (viewSession.reviewerName || 'Reviewer').trim() || 'Reviewer';
    const reviewerFirstName = escapeHtml(reviewerFullName.split(/\\s+/)[0] || 'Reviewer');
    const reviewerInitial = escapeHtml((reviewerFirstName.charAt(0) || 'R').toUpperCase());
    const reviewerTitle = escapeHtml(reviewerFullName);
    return '<div class="jt-bar">'
      + '<div class="jt-brand">'
      + copperFoxSvg()
      + '<div class="jt-brand-text"><span class="jt-brand-word">jetti<b>.</b></span><span class="jt-brand-label">edit-first review</span></div>'
      + '</div>'
      + '<div class="jt-context">'
      + '<div class="jt-context-name"><span class="jt-context-name-text">' + sessionName + '</span><span aria-hidden="true">✨</span></div>'
      + '<div class="jt-context-domain"><span aria-hidden="true">🌐</span><span>' + domain + '</span></div>'
      + '</div>'
      + '<div class="jt-history" role="group" aria-label="History">'
      + '<button type="button" class="jt-icon-btn" data-jetti-action="undo" aria-label="Undo" disabled>↶</button>'
      + '<button type="button" class="jt-icon-btn" data-jetti-action="redo" aria-label="Redo" disabled>↷</button>'
      + '</div>'
      + '<div class="jt-segmented" role="group" aria-label="Review mode">'
      + '<button type="button" data-jetti-mode="browse" aria-label="Browse mode"><span class="jt-mode-glyph" aria-hidden="true">👀</span><span>Browse</span></button>'
      + '<button type="button" data-jetti-mode="edit" class="is-active" aria-label="Edit mode"><span class="jt-mode-glyph" aria-hidden="true">✏️</span><span>Edit</span></button>'
      + '<button type="button" data-jetti-mode="comment" aria-label="Comment mode"><span class="jt-mode-glyph" aria-hidden="true">💬</span><span>Comment</span></button>'
      + '</div>'
      + '<div class="jt-view-toggle" data-state="edited" data-jetti-view-toggle role="group" aria-label="View original or edited page">'
      + '<span class="jt-view-toggle-label" data-jetti-view-label="original">Original</span>'
      + '<button type="button" class="jt-view-toggle-track" data-jetti-action="view-toggle" aria-label="Toggle between original and edited view"><span class="jt-view-toggle-thumb"></span></button>'
      + '<span class="jt-view-toggle-label is-active" data-jetti-view-label="edited">Edited</span>'
      + '</div>'
      // Page metadata editing trigger (V1, snippet-only). Opens a modal with
      // four fields covering <title>, <meta name="description">,
      // <meta property="og:title">, and <meta property="og:image"> — the
      // <head> tags the reviewer can\'t click on directly because they don\'t
      // render into <body>. See
      // Copper/Engineering/Spikes/Page metadata editing — 2026-05-12.md § 4.1.
      + '<button type="button" class="jt-icon-btn jt-meta-btn" data-jetti-action="open-meta" aria-label="Page metadata" title="Page metadata">' + metaTagSvg() + '</button>'
      // Mobile preview button (Tier 2 of the holistic V2 — see [[Mobile
      // preview toggle V2 — snippet mode — 2026-05-19]]). Opens the current
      // URL in a popup window sized to phone dimensions; the popup\'s own
      // snippet instance boots at narrow viewport, customer CSS media
      // queries fire correctly, and patches captured there flow to the same
      // session via the existing capture-events endpoint. Hidden when the
      // current window IS the mobile preview popup (currentRenderViewport
      // === \'mobile\' OR window.name matches).
      + (isJettiMobilePreviewPopup() ? '' : '<button type="button" class="jt-icon-btn jt-mobile-preview-btn" data-jetti-action="mobile-preview" aria-label="Mobile view">' + mobilePreviewSvg() + '<span class="jt-mobile-preview-tip" aria-hidden="true">Mobile view</span></button>')
      + '<div class="jt-flex"></div>'
      + '<span class="jt-rec" aria-label="Activity recording">REC</span>'
      + '<span class="jt-chip" title="' + reviewerTitle + '"><span class="jt-chip-avatar">' + reviewerInitial + '</span><span class="jt-chip-name">' + reviewerFirstName + '</span></span>'
      + '<button type="button" class="jt-send-btn jt-send-btn-empty" data-jetti-action="send" aria-label="Send to developer"><span>Send to developer</span><strong class="jt-count-pill" data-jetti-count>0</strong><span class="jt-send-arrow" aria-hidden="true">→</span></button>'
      + '<span class="jt-status" data-jetti-status></span>'
      + '</div>'
      + '<div class="jt-banner" data-jetti-banner aria-live="polite"><span aria-hidden="true">✨</span><span data-jetti-banner-text></span></div>';
  }

  function mobilePreviewSvg() {
    // Mirrors lucide-react's <Smartphone /> so the snippet's mobile-preview
    // button matches the proxy reviewer's viewport toggle glyph one-for-one.
    // 24×24 viewBox + stroke-linecap="round" reproduces the icon's home-dot
    // (path d="M12 18h.01") and rounded-corner rectangle.
    return '<svg viewBox="0 0 24 24" class="jt-mobile-preview-icon" aria-hidden="true" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
      + '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/>'
      + '<path d="M12 18h.01"/>'
      + '</svg>';
  }

  // When the mobile-preview embed iframe is open, the outer snippet's
  // Browse / Edit / Comment tabs are the user's single mode toggle.
  // PostMessage the mode change cross-origin (customer.com → jetti.co)
  // so the embed iframe\'s React app picks it up and threads through to
  // its own proxy-v2 comment-pin runtime. The embed\'s App.tsx listens
  // for { source: 'jetti-host', kind: 'set-mode', mode } on the message
  // event when isEmbeddedMobilePreview is true. No-op when no embed
  // iframe is mounted.
  function syncModeToMobileEmbed(nextMode) {
    if (!root) return;
    const modal = root.querySelector('[data-jetti-mobile-embed-modal]');
    if (!modal) return;
    const iframe = modal.querySelector('iframe');
    if (!iframe || !iframe.contentWindow) return;
    try {
      iframe.contentWindow.postMessage(
        { source: 'jetti-host', kind: 'set-mode', mode: nextMode },
        '*'
      );
    } catch (_) { /* iframe gone / cross-origin restricted — ignore */ }
  }

  // True when this window is itself the Jetti mobile-preview popup. Used by
  // bar construction (hide the Mobile-preview button) and by the popup-side
  // sanity-check banner. window.name is set by openMobilePreview() below;
  // we also fall back to a narrow-viewport check so a reviewer who lands at
  // <=600 px from any path still gets popup-style treatment.
  // See [[Mobile preview toggle V2 — snippet mode — 2026-05-19]].
  function isJettiMobilePreviewPopup() {
    try {
      if (window.name === 'jetti-mobile-preview' && window.opener) return true;
    } catch (_) { /* window.opener access can throw cross-origin */ }
    return false;
  }

  // Two-tier mobile preview entry point (see [[Mobile preview toggle V2 —
  // snippet mode — 2026-05-19]]):
  //   Tier 1 (default): open the Jetti reviewer surface in proxy-v2 mobile
  //   mode inside an in-page iframe modal. Modal shell renders SYNCHRONOUSLY
  //   on click (loading state visible immediately) so the user-activation
  //   token is consumed by the modal, not by an async popup attempt. Jetti
  //   owns the rendering, so the silent-fidelity risks (mobile-redirect,
  //   UA-SSR, Safari ignoring popup dimensions) can\'t hit.
  //   Tier 3 (failure fallback): inline modal with DevTools-toolbar
  //   keyboard-shortcut instructions when Tier 1 handshake fails or the
  //   iframe never reports ready within 5s. We deliberately don\'t attempt
  //   window.open here — async window.open is browser-blocked after the
  //   click activation has been spent on the Tier 1 modal, so a Tier 2
  //   popup attempt would always fail anyway. DevTools toolbar is the
  //   honest recovery path.
  function openMobilePreview() {
    if (isJettiMobilePreviewPopup()) return;
    if (root && root.querySelector('[data-jetti-mobile-embed-modal]')) return;
    if (root && root.querySelector('[data-jetti-mobile-blocked-modal]')) return;
    // Render the modal shell + loading state IMMEDIATELY so the user
    // activation goes into the modal (not a stale async fallback). The
    // iframe attach + tier-routing happens synchronously after.
    const modal = renderMobileEmbedModalShell();
    // V3 (Tier 0): same-origin iframe pointing at the current customer URL
    // with the __jettiInnerMobile=1 flag. No handshake needed — the inner
    // snippet boots inside the iframe with the same snippetToken and
    // attaches to the same session. If the iframe doesn\'t post
    // 'ready' within 3s (framing blocked, anti-clickjacking JS, etc.),
    // tearV3AndTryV2 falls back to the proxy-rendered V2 path.
    // See [[Mobile preview V3 — same-origin iframe — 2026-05-19]].
    const v3Url = buildInnerMobilePreviewUrl();
    modal.attachIframe(v3Url, /* tier */ 'v3', /* onTimeout */ function() {
      tearV3AndTryV2(modal);
    });
  }

  function buildInnerMobilePreviewUrl() {
    // Open the CURRENT customer URL (location.href) with the V3 flag
    // appended. Same-origin → cookies carry, customer JS state lives,
    // customer\'s React app renders natively at the iframe\'s 390-wide
    // viewport. Preserves any existing query string.
    try {
      const url = new URL(location.href);
      url.searchParams.set(INNER_MOBILE_PREVIEW_PARAM, '1');
      return url.toString();
    } catch (_) {
      // location.href un-parseable (very unusual); fall back to the bare path.
      const sep = location.search ? '&' : '?';
      return location.pathname + location.search + sep + INNER_MOBILE_PREVIEW_PARAM + '=1';
    }
  }

  // V3 → V2 fallback: tear down the same-origin iframe and try the
  // proxy-rendered V2 path. Called when V3 times out without a 'ready'
  // postMessage (framing blocked by X-Frame-Options / CSP / customer JS).
  function tearV3AndTryV2(modal) {
    if (!modal) return;
    modal.resetIframe();
    requestMobileEmbedUrl()
      .then(function(embedUrl) {
        if (!embedUrl) {
          modal.dismiss();
          showMobilePreviewBlockedModal();
          return;
        }
        modal.attachIframe(embedUrl, /* tier */ 'v2', /* onTimeout */ function() {
          modal.dismiss();
          showMobilePreviewBlockedModal();
        });
      })
      .catch(function() {
        modal.dismiss();
        showMobilePreviewBlockedModal();
      });
  }

  function requestMobileEmbedUrl() {
    const url = apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/embed-mobile-handshake';
    const headers = { 'content-type': 'application/json' };
    if (participantId) headers['x-jetti-participant-id'] = participantId;
    const body = JSON.stringify(participantId ? { participantId: participantId } : {});
    return fetch(url, { method: 'POST', headers: headers, body: body, credentials: 'omit' })
      .then(function(response) {
        if (!response.ok) return null;
        return response.json().then(function(data) {
          if (data && typeof data.embedUrl === 'string' && data.embedUrl.length > 0) {
            // Resolve to the absolute URL so the iframe doesn\'t try to load
            // the path against customer.com.
            return apiOrigin + data.embedUrl;
          }
          return null;
        });
      })
      .catch(function() { return null; });
  }

  // Renders the takeover shell synchronously and returns control handles
  // so the async handshake can either attach an iframe or dismiss +
  // escalate to Tier 3 on failure. Rendering on the click activation tick
  // is the load-bearing detail — async popup attempts after this point
  // get blocked by browsers, so the shell IS the user-visible response
  // to the click.
  //
  // Layout matches the proxy-mode reviewer surface: snippet top bar stays
  // full-width on top (z-index untouched); a browser-frame canvas slots
  // in BELOW the bar (top: 56px = the snippet bar's min-height); inside
  // the canvas, a phone-shaped bezel holds the iframe centered. No
  // separate modal header — the snippet's own chrome IS the chrome.
  function renderMobileEmbedModalShell() {
    const backdrop = document.createElement('div');
    backdrop.setAttribute('data-jetti-mobile-embed-modal', '');
    // Sit below the snippet bar (top: 56px matches .jt-bar min-height).
    // z-index 2147483646 is ONE less than the snippet bar (2147483647)
    // so the bar paints on top of the takeover backdrop.
    // Solid warm-dark fill matching .viewer-stage (#1c1917) on the proxy
    // reviewer surface. No blur, no transparency — proxy mode uses a
    // solid fill and so should we. Scroll wrapper inside.
    backdrop.style.cssText = 'position:fixed;top:56px;left:0;right:0;bottom:0;background:#1c1917;z-index:2147483646;overflow:auto';
    // Browser-frame canvas (matches the .browser-frame look on the
    // proxy reviewer surface — fake browser chrome around the iframe so
    // it reads as "this page, but at mobile width").
    // Browser-pad scroll wrapper (mirrors .browser-pad — flex:1, 16px
    // padding, center the browser-frame card).
    const canvas = document.createElement('div');
    canvas.style.cssText = 'min-height:100%;padding:16px 16px 64px;display:flex;justify-content:center;align-items:flex-start;box-sizing:border-box';
    // Browser-frame card — cream rounded card with dramatic shadow,
    // matching .browser-frame on the proxy reviewer surface. Hosts the
    // browser-bar at the top and the phone bezel below.
    const frame = document.createElement('div');
    frame.style.cssText = 'position:relative;background:#fffaf2;border:1px solid #44403c;border-radius:16px;box-shadow:0 14px 50px rgba(0,0,0,0.42);overflow:hidden;width:100%;max-width:1240px;display:flex;flex-direction:column';
    // Browser-bar — tan band with traffic dots + URL pill, matching
    // .browser-bar on the proxy reviewer surface (#f5e6d3 background,
    // 10px 14px padding, white URL pill in mono font).
    const browserBar = document.createElement('div');
    browserBar.style.cssText = 'display:flex;align-items:center;gap:10px;background:#f5e6d3;border-bottom:1px solid #e7e5e4;padding:10px 14px';
    const traffic = document.createElement('span');
    traffic.style.cssText = 'display:inline-flex;gap:6px;flex-shrink:0';
    traffic.innerHTML = '<span style="width:11px;height:11px;border-radius:50%;background:#fb7185;border:1px solid rgba(0,0,0,0.08)"></span><span style="width:11px;height:11px;border-radius:50%;background:#fbbf24;border:1px solid rgba(0,0,0,0.08)"></span><span style="width:11px;height:11px;border-radius:50%;background:#34d399;border:1px solid rgba(0,0,0,0.08)"></span>';
    // URL pill — matches .browser-bar code styling (white bg, mono font).
    const urlPill = document.createElement('code');
    urlPill.style.cssText = 'background:#fff;border-radius:8px;color:#78716c;flex:1;font-family:"JetBrains Mono","SFMono-Regular",Consolas,monospace;font-size:12px;overflow:hidden;padding:6px 10px;text-overflow:ellipsis;white-space:nowrap';
    urlPill.textContent = (function() {
      try { return location.hostname + location.pathname; }
      catch (_) { return 'mobile preview'; }
    })();
    const sizeBadge = document.createElement('span');
    sizeBadge.style.cssText = 'color:#78716c;font-size:11px;font-weight:700;letter-spacing:0.02em;flex-shrink:0;font-family:Inter,system-ui,sans-serif';
    sizeBadge.textContent = '390 × 844';
    // "Open in popup" escape hatch — for auth-walled customer pages that
    // can't be previewed through proxy (Sign In wouldn't carry session
    // through Jetti's origin even if the form worked). Opens the current
    // URL in a phone-sized window on the customer's real origin so
    // cookies carry, auth works, and the snippet inside renders at
    // mobile width via its existing currentRenderViewport() helper.
    // Synchronous on click — popup-block guards see a user-initiated
    // window.open and let it through. See [[Proxy parity with Snippet —
    // research spike — 2026-05-14]] for the proxy-can't-do-auth ceiling
    // this works around.
    const popupBtn = document.createElement('button');
    popupBtn.type = 'button';
    popupBtn.setAttribute('aria-label', 'Open this page in a phone-sized window for sign-in or full interaction');
    popupBtn.setAttribute('title', 'Open this page in a phone-sized window');
    popupBtn.style.cssText = 'background:#fff;color:#57534e;border:1.5px solid transparent;border-radius:8px;height:28px;padding:0 10px;font-family:Inter,system-ui,sans-serif;font-size:11.5px;font-weight:800;cursor:pointer;flex-shrink:0;display:inline-flex;align-items:center;gap:5px;transition:border-color 120ms ease,color 120ms ease';
    popupBtn.innerHTML = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M6 3H3v10h10V10M9 2h5v5M14 2L7 9"/></svg>Open in popup';
    popupBtn.addEventListener('mouseenter', function() {
      popupBtn.style.borderColor = '#e7e5e4';
      popupBtn.style.color = '#1c1917';
    });
    popupBtn.addEventListener('mouseleave', function() {
      popupBtn.style.borderColor = 'transparent';
      popupBtn.style.color = '#57534e';
    });
    popupBtn.addEventListener('click', function() {
      try {
        window.open(
          location.href,
          'jetti-mobile-preview',
          'width=390,height=844,resizable=yes,scrollbars=yes'
        );
      } catch (_) { /* popup blocked — user can retry */ }
    });
    // Close button — matches .browser-bar-back style: white pill, 28px
    // tall, 8px radius, transparent border that fills to #e7e5e4 on hover.
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close mobile preview');
    closeBtn.style.cssText = 'background:#fff;color:#57534e;border:1.5px solid transparent;border-radius:8px;height:28px;padding:0 10px;font-family:Inter,system-ui,sans-serif;font-size:11.5px;font-weight:800;cursor:pointer;flex-shrink:0;transition:border-color 120ms ease,color 120ms ease';
    closeBtn.textContent = '× Close';
    closeBtn.addEventListener('mouseenter', function() {
      closeBtn.style.borderColor = '#e7e5e4';
      closeBtn.style.color = '#1c1917';
    });
    closeBtn.addEventListener('mouseleave', function() {
      closeBtn.style.borderColor = 'transparent';
      closeBtn.style.color = '#57534e';
    });
    browserBar.appendChild(traffic);
    browserBar.appendChild(urlPill);
    browserBar.appendChild(sizeBadge);
    browserBar.appendChild(popupBtn);
    browserBar.appendChild(closeBtn);
    // Proxy-site-shell mirror — cream "page area" inside the browser-frame
    // where the phone bezel sits centered with air around it. Padding
    // gives the cream enough space to read as the page canvas.
    const siteShell = document.createElement('div');
    siteShell.style.cssText = 'background:#fffaf2;padding:36px 16px 48px;display:flex;justify-content:center;align-items:flex-start';
    // Phone bezel — matches .proxy-mobile-frame exactly: 390×844 with
    // 14px dark border, 40px radius, drop shadow.
    const phoneFrame = document.createElement('div');
    phoneFrame.style.cssText = 'position:relative;flex:0 0 auto;width:390px;height:844px;background:#fff;border:14px solid #1f1610;border-radius:40px;box-shadow:0 20px 60px rgba(0,0,0,0.25);overflow:hidden';
    const body = document.createElement('div');
    body.style.cssText = 'position:relative;width:100%;height:100%;display:flex;flex-direction:column;background:#fff;border-radius:26px;overflow:hidden';
    const loadingMsg = document.createElement('div');
    loadingMsg.setAttribute('data-jetti-embed-loading', '');
    loadingMsg.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#78716c;font-family:Inter,system-ui,sans-serif;font-size:13px;font-weight:700;pointer-events:none;background:#fff';
    loadingMsg.textContent = 'Loading mobile preview…';
    body.appendChild(loadingMsg);
    phoneFrame.appendChild(body);
    siteShell.appendChild(phoneFrame);
    frame.appendChild(browserBar);
    frame.appendChild(siteShell);
    canvas.appendChild(frame);
    backdrop.appendChild(canvas);
    if (root) root.appendChild(backdrop);

    let embedReady = false;
    let iframe = null;
    let currentTier = null;
    let fallbackTimer = 0;
    let currentOnTimeout = null;
    function clearFallbackTimer() {
      if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = 0; }
    }
    function dismiss() {
      clearFallbackTimer();
      try { window.removeEventListener('message', onMessage); } catch (_) {}
      try { backdrop.parentNode && backdrop.parentNode.removeChild(backdrop); } catch (_) {}
    }
    closeBtn.addEventListener('click', dismiss);
    backdrop.addEventListener('click', function(e) {
      if (e.target === backdrop) dismiss();
    });

    // Listen for ready + close-requested messages from the embedded
    // snippet (V3) or proxy reviewer surface (V2). 'ready' clears the
    // tier\'s timeout and drops the loading state. If no 'ready' fires
    // before the timeout, the tier\'s onTimeout callback runs (e.g. V3
    // falls back to V2 by tearing down and re-attaching with a new src).
    const onMessage = function(event) {
      if (!event.data || event.data.source !== 'jetti-embed-mobile') return;
      if (event.data.kind === 'ready') {
        embedReady = true;
        clearFallbackTimer();
        // Push the current snippet mode through to the freshly-booted
        // embed so it starts aligned with the outer chrome instead of
        // the inner snippet\'s default mode.
        try { syncModeToMobileEmbed(mode); } catch (_) {}
        try { loadingMsg.parentNode && loadingMsg.parentNode.removeChild(loadingMsg); } catch (_) {}
      } else if (event.data.kind === 'close-requested') {
        dismiss();
      }
    };
    window.addEventListener('message', onMessage);

    // Tier 0 (V3 same-origin) gets 3s — fast feedback that framing was
    // blocked / customer escaped clickjacking → fall to V2. Tier 1 (V2
    // proxy) gets 5s — proxy v2 Playwright render + client mount can
    // take longer.
    function timeoutForTier(tier) {
      return tier === 'v3' ? 3000 : 5000;
    }

    return {
      dismiss: dismiss,
      // Restart the iframe slot — used when V3 timed out and we want to
      // attach a V2 iframe in its place. Resets ready flag + loading UI.
      resetIframe: function() {
        embedReady = false;
        clearFallbackTimer();
        if (iframe && iframe.parentNode) {
          try { iframe.parentNode.removeChild(iframe); } catch (_) {}
        }
        iframe = null;
        currentTier = null;
        if (!body.querySelector('[data-jetti-embed-loading]')) {
          body.appendChild(loadingMsg);
        }
      },
      attachIframe: function(embedUrl, tier, onTimeout) {
        if (iframe) return;
        currentTier = tier || 'v3';
        currentOnTimeout = typeof onTimeout === 'function' ? onTimeout : null;
        iframe = document.createElement('iframe');
        iframe.setAttribute('title', 'Mobile preview');
        iframe.setAttribute('src', embedUrl);
        iframe.setAttribute('allow', 'clipboard-write; clipboard-read');
        iframe.style.cssText = 'flex:1;width:100%;border:0;background:#fff';
        body.appendChild(iframe);
        // Start the per-tier timeout. clear-on-ready in onMessage above.
        fallbackTimer = setTimeout(function() {
          if (embedReady) return;
          const onTimeoutCb = currentOnTimeout;
          currentOnTimeout = null;
          if (onTimeoutCb) {
            onTimeoutCb();
          } else {
            dismiss();
            showMobilePreviewBlockedModal();
          }
        }, timeoutForTier(currentTier));
      }
    };
  }

  // Shown when window.open returns null (popup blocked). Plain modal in the
  // snippet root with copy-paste DevTools toolbar instructions — the only
  // path that works on a browser that won\'t let us open a sized window.
  function showMobilePreviewBlockedModal() {
    if (!root || root.querySelector('[data-jetti-mobile-blocked-modal]')) return;
    const backdrop = document.createElement('div');
    backdrop.className = 'jt-popover-backdrop';
    backdrop.setAttribute('data-jetti-mobile-blocked-modal', '');
    const modal = document.createElement('div');
    modal.className = 'jt-popover is-comment';
    modal.style.maxWidth = '420px';
    modal.style.left = '50%';
    modal.style.top = '90px';
    modal.style.transform = 'translateX(-50%)';
    const isMac = /Mac/i.test(navigator.platform || '');
    const shortcut = isMac ? '⌘+⇧+M' : 'Ctrl+Shift+M';
    modal.innerHTML =
      '<header><span>Popup blocked</span><button type="button" class="jt-popover-close" aria-label="Close">×</button></header>'
      + '<div class="jt-popover-body">'
      + '<p style="margin:0;color:#1c1917;font-size:13px;line-height:1.4;">Your browser blocked the mobile preview window. To preview at phone size, use your browser\\'s built-in device toolbar:</p>'
      + '<p style="margin:0;color:#1c1917;font-size:13px;line-height:1.4;font-weight:700;">Press <kbd style="background:#fef3c7;border:1.5px solid #1c1917;border-radius:4px;padding:1px 6px;font-family:inherit;font-weight:800;">' + escapeHtml(shortcut) + '</kbd> in Chrome / Edge to open device mode, then pick iPhone 14 Pro or similar.</p>'
      + '<p style="margin:0;color:#78716c;font-size:11px;line-height:1.4;">Comments and edits you leave in device mode are captured the same as desktop.</p>'
      + '</div>';
    backdrop.appendChild(modal);
    root.appendChild(backdrop);
    function dismiss() {
      try { backdrop.parentNode.removeChild(backdrop); } catch (_) {}
    }
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) dismiss(); });
    modal.querySelector('.jt-popover-close').addEventListener('click', dismiss);
  }

  // Popup-side sanity check. Runs on snippet activation when
  // isJettiMobilePreviewPopup() is true. Catches the silent-fidelity
  // failure modes spiked out in [[Mobile preview toggle V2 — snippet mode —
  // 2026-05-19]] § Risk pass:
  //   1. Safari ignored the popup width → window is full-size, the
  //      "mobile preview" is actually desktop.
  //   2. Customer mobile-redirected to a different origin → cross-origin
  //      opener access throws OR origin mismatches.
  //   3. Customer UA-SSR returned desktop HTML → we can\'t tell from JS
  //      directly, but the body width / responsive-layout markers can give
  //      a hint. For V2.0 we only catch the obvious ones.
  // The banner is non-blocking but persistent so the reviewer knows the
  // preview may not be accurate before they leave feedback on it.
  function checkMobilePreviewSanity() {
    if (!isJettiMobilePreviewPopup()) return;
    const issues = [];
    // 1. Viewport width sanity. We asked for 390 wide; anything > 600 means
    //    the browser ignored the size.
    if ((window.innerWidth || 0) > 600) {
      issues.push('This window is wider than a phone. Your browser may have ignored the size — resize it manually to ~390 px wide, or use device-mode in DevTools for accurate preview.');
    }
    // 2. Origin redirect. window.opener.location.origin throws cross-origin
    //    if the customer redirected to a different domain (m.example.com,
    //    consent.example.com, etc). Catch + flag.
    let openerOriginMismatch = false;
    try {
      if (window.opener && window.opener.location && window.opener.location.origin !== window.location.origin) {
        openerOriginMismatch = true;
      }
    } catch (_) {
      openerOriginMismatch = true;
    }
    if (openerOriginMismatch) {
      issues.push('This page is on a different domain than your review session. Feedback here may not be captured — close this window and try previewing from the original site.');
    }
    if (issues.length === 0) return;
    showMobilePreviewSanityBanner(issues.join(' '));
  }

  function showMobilePreviewSanityBanner(message) {
    if (!root || root.querySelector('[data-jetti-mobile-sanity-banner]')) return;
    const banner = document.createElement('div');
    banner.setAttribute('data-jetti-mobile-sanity-banner', '');
    banner.setAttribute('role', 'status');
    banner.style.cssText = 'background:#fef3c7;border-bottom:2px solid #b45309;color:#78350f;font-family:Inter,system-ui,sans-serif;font-size:12px;font-weight:700;padding:8px 14px;line-height:1.4;display:flex;align-items:flex-start;gap:8px;';
    const icon = document.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = '⚠';
    icon.style.cssText = 'flex:0 0 auto;font-size:14px;';
    const text = document.createElement('span');
    text.textContent = message;
    banner.appendChild(icon);
    banner.appendChild(text);
    // Insert directly under .jt-bar — the existing .jt-banner sits below
    // .jt-bar so we mirror that placement order. Use insertBefore on the
    // root\'s second child (after .jt-bar) so the bar stays on top.
    const bar = root.querySelector('.jt-bar');
    if (bar && bar.nextSibling) {
      root.insertBefore(banner, bar.nextSibling);
    } else if (bar) {
      bar.parentNode.appendChild(banner);
    } else {
      root.appendChild(banner);
    }
  }

  function copperFoxSvg() {
    // Inline CopperFox mascot from copper-chrome.jsx — flat-illustrated
    // fox with thick ink outlines. Colors map to the brand kit (copper
    // body, honey ear-tips, cream face mask, ink details).
    return '<svg class="jt-fox" viewBox="0 0 64 64" aria-hidden="true">'
      + '<path d="M14 26 L18 12 L26 22 Z" fill="#d97757" stroke="#1c1917" stroke-width="1.8" stroke-linejoin="round"/>'
      + '<path d="M50 26 L46 12 L38 22 Z" fill="#d97757" stroke="#1c1917" stroke-width="1.8" stroke-linejoin="round"/>'
      + '<path d="M16.5 22 L18.5 15 L22 20 Z" fill="#fbbf24"/>'
      + '<path d="M47.5 22 L45.5 15 L42 20 Z" fill="#fbbf24"/>'
      + '<ellipse cx="32" cy="36" rx="20" ry="18" fill="#d97757" stroke="#1c1917" stroke-width="1.8"/>'
      + '<path d="M32 38 Q22 42 22 50 Q32 56 42 50 Q42 42 32 38 Z" fill="#fef3c7"/>'
      + '<circle cx="26" cy="34.5" r="1.6" fill="#1c1917"/>'
      + '<circle cx="38" cy="34.5" r="1.6" fill="#1c1917"/>'
      + '<circle cx="22" cy="44" r="2.4" fill="#fb923c" opacity="0.5"/>'
      + '<circle cx="42" cy="44" r="2.4" fill="#fb923c" opacity="0.5"/>'
      + '<path d="M30 44 L34 44 L32 47 Z" fill="#1c1917"/>'
      + '<path d="M28 49 Q32 52 36 49" stroke="#1c1917" stroke-width="1.4" fill="none" stroke-linecap="round"/>'
      + '</svg>';
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // The popover's upload tile is the only place we still use a Lucide
  // icon — every other glyph in the runtime is a unicode/emoji per
  // Copper Review.html (mode buttons, undo/redo, send arrow).
  function iconUpload() {
    return '<svg class="jt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
  }

  // Page-metadata trigger glyph (Lucide \`tag\` shape — the price-tag with a
  // hole punch). The top bar sits on dark ink, so the glyph uses
  // currentColor to inherit \`#fef3c7\` from .jt-icon-btn. Sized to match the
  // existing undo/redo arrows at 14px — the bar already constrains the
  // wrapping button to min-width:32px.
  function metaTagSvg() {
    return '<svg class="jt-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>';
  }

  function ensureRoot() {
    if (root) return root;
    root = document.createElement('div');
    root.setAttribute('data-copper-snippet', 'true');
    rootStyle = document.createElement('style');
    rootStyle.setAttribute('data-copper-snippet', 'true');
    rootStyle.textContent = topBarStyles();
    document.head.appendChild(rootStyle);
    return root;
  }

  function applyBodyOffset(chromeHeight) {
    const px = Math.max(chromeHeight, 56);
    if (!rootHostStyle) {
      rootHostStyle = document.createElement('style');
      rootHostStyle.setAttribute('data-copper-snippet', 'host-offset');
      document.head.appendChild(rootHostStyle);
    }
    rootHostStyle.textContent = 'body{padding-top:' + px + 'px!important}';
  }

  function refreshBodyOffset() {
    // Recomputes the body padding from the root's current rendered height
    // (bar + banner + any future stacked chrome). Called whenever the
    // banner shows/hides.
    if (!root) return;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const h = root && root.getBoundingClientRect ? root.getBoundingClientRect().height : 56;
        applyBodyOffset(Math.ceil(h || 56));
      });
    }
  }

  function clearBodyOffset() {
    if (rootHostStyle && rootHostStyle.parentNode) {
      rootHostStyle.parentNode.removeChild(rootHostStyle);
    }
    rootHostStyle = null;
  }

  function renderTopBar(viewSession) {
    ensureRoot();
    if (viewSession && viewSession.developerPreview) {
      root.innerHTML = previewTopBarHtml(viewSession);
      if (!root.parentNode) document.documentElement.appendChild(root);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          const h = root && root.getBoundingClientRect ? root.getBoundingClientRect().height : 56;
          applyBodyOffset(Math.ceil(h || 56));
        });
      } else {
        applyBodyOffset(56);
      }
      bindPreviewToolbar(viewSession);
      return;
    }
    root.innerHTML = topBarHtml(viewSession);
    if (!root.parentNode) document.documentElement.appendChild(root);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const h = root && root.getBoundingClientRect ? root.getBoundingClientRect().height : 56;
        applyBodyOffset(Math.ceil(h || 56));
      });
    } else {
      applyBodyOffset(56);
    }
    setActiveModeButton();
    updateCount();
    applyViewMode();
    bindToolbar();
  }

  function previewTopBarHtml(viewSession) {
    const sessionName = escapeHtml(viewSession.sessionName || 'Review session');
    const domain = escapeHtml(viewSession.domain || '');
    const walkthroughHtml = walkthroughChanges.length > 0
      ? '<button type="button" class="jt-walkthrough-entry" data-jetti-action="walkthrough-start" aria-label="Walk through '
          + walkthroughChanges.length + ' '
          + (walkthroughChanges.length === 1 ? 'edit' : 'edits') + '">'
          + '<span class="jt-walkthrough-sparkle" aria-hidden="true">✨</span>'
          + 'Walk through '
          + walkthroughChanges.length + ' '
          + (walkthroughChanges.length === 1 ? 'edit' : 'edits')
          + '</button>'
      : '';
    return '<div class="jt-bar jt-bar-preview">'
      + '<div class="jt-brand">'
      + copperFoxSvg()
      + '<div class="jt-brand-text"><span class="jt-brand-word">jetti<b>.</b></span><span class="jt-brand-label">developer preview</span></div>'
      + '</div>'
      + '<div class="jt-context">'
      + '<div class="jt-context-name"><span class="jt-context-name-text">' + sessionName + '</span><span aria-hidden="true">✨</span></div>'
      + '<div class="jt-context-domain"><span aria-hidden="true">🌐</span><span>' + domain + '</span></div>'
      + '</div>'
      + '<div class="jt-flex"></div>'
      + walkthroughHtml
      + '<span class="jt-rec jt-rec-preview" aria-label="Read-only preview">PREVIEW</span>'
      + '<button type="button" class="jt-icon-btn" data-jetti-action="preview-close" aria-label="Close preview">×</button>'
      + '</div>';
  }

  function bindPreviewToolbar(viewSession) {
    if (!root) return;
    const closeBtn = root.querySelector('button[data-jetti-action="preview-close"]');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        const dashboardPath = viewSession && viewSession.ownerDashboardLink ? viewSession.ownerDashboardLink : '';
        if (dashboardPath) {
          // ownerDashboardLink is a hash route ("#/owner/own_xxx") served on Jetti's app origin.
          window.location.href = apiOrigin + (dashboardPath.indexOf('/') === 0 ? dashboardPath : '/' + dashboardPath);
        } else {
          window.location.href = apiOrigin + '/';
        }
      });
    }
    const startBtn = root.querySelector('button[data-jetti-action="walkthrough-start"]');
    if (startBtn) {
      startBtn.addEventListener('click', () => {
        // Start at the first edit on the CURRENT page (so the dev doesn't get
        // bounced to another URL on the very first click). If no edits on
        // this page, jump to the first edit overall.
        const localIdx = walkthroughChanges.findIndex(function(c) {
          return walkthroughPageMatches(c.pageUrl);
        });
        startWalkthroughAt(localIdx >= 0 ? localIdx : 0);
      });
    }
  }

  function buildWalkthroughChanges(patches) {
    if (!patches || typeof patches !== 'object') return [];
    const result = [];
    const text = patches.text || {};
    Object.keys(text).forEach(function(id) {
      const p = text[id];
      if (!p || p.status === 'rejected') return;
      result.push({
        type: 'text',
        elementId: id,
        pageUrl: p.pageUrl || '/',
        originalValue: p.originalValue || '',
        newValue: p.newValue || '',
        participantId: p.participantId || '',
        selectorHints: Array.isArray(p.selectorHints) ? p.selectorHints : [],
        screenshotUrl: p.screenshot && p.screenshot.assetUrl ? p.screenshot.assetUrl : '',
        sortKey: Date.parse(p.createdAt || '') || 0
      });
    });
    const photos = patches.photos || {};
    Object.keys(photos).forEach(function(id) {
      const p = photos[id];
      if (!p || p.status === 'rejected') return;
      result.push({
        type: 'photo',
        elementId: id,
        pageUrl: p.pageUrl || '/',
        originalValue: p.originalValue || '',
        newValue: p.newValue || '',
        assetUrl: p.assetUrl || (p.newValue || ''),
        fileName: p.fileName || '',
        participantId: p.participantId || '',
        selectorHints: Array.isArray(p.selectorHints) ? p.selectorHints : [],
        screenshotUrl: p.screenshot && p.screenshot.assetUrl ? p.screenshot.assetUrl : '',
        sortKey: Date.parse(p.createdAt || '') || 0
      });
    });
    const comments = Array.isArray(patches.comments) ? patches.comments : [];
    for (var ci = 0; ci < comments.length; ci += 1) {
      const c = comments[ci];
      if (!c) continue;
      result.push({
        type: 'comment',
        elementId: c.elementId || ('comment-' + ci),
        pageUrl: c.pageUrl || '/',
        body: c.body || '',
        participantId: c.participantId || '',
        selectorHints: Array.isArray(c.selectorHints) ? c.selectorHints : [],
        coords: c.coords || null,
        // Pass the capture-time viewport through so walkthrough pin replays
        // route through the same filter as boot-time hydration. Legacy
        // comments (no renderViewport) come through as undefined and show
        // at every viewport.
        renderViewport: (c.renderViewport === 'mobile' || c.renderViewport === 'desktop') ? c.renderViewport : undefined,
        screenshotUrl: c.screenshot && c.screenshot.assetUrl ? c.screenshot.assetUrl : '',
        sortKey: Date.parse(c.createdAt || '') || 0
      });
    }
    result.sort(function(a, b) { return a.sortKey - b.sortKey; });
    return result;
  }

  function walkthroughPageMatches(pageUrl) {
    // Reuses the same path-matching heuristic the patch-applier uses to decide
    // whether a stored patch belongs to the current page (see
    // patchAppliesToCurrentPath below). Wrapping it gives us a single
    // bottleneck if we ever loosen / tighten the rules.
    if (!pageUrl) return false;
    return patchAppliesToCurrentPath(pageUrl);
  }

  function walkthroughAskedByLabel(participantId) {
    for (var i = 0; i < walkthroughParticipants.length; i += 1) {
      const p = walkthroughParticipants[i];
      if (p && p.id === participantId) {
        const name = (p.name || '').trim();
        if (name) return name;
        const email = (p.email || '').trim();
        if (email) return email;
        return 'Reviewer';
      }
    }
    return participantId ? 'Reviewer' : '';
  }

  function startWalkthroughAt(nextIndex) {
    if (!walkthroughChanges.length) return;
    if (nextIndex < 0 || nextIndex >= walkthroughChanges.length) return;
    const target = walkthroughChanges[nextIndex];
    if (!walkthroughPageMatches(target.pageUrl)) {
      walkthroughNavigateToChange(target);
      return;
    }
    walkthroughIndex = nextIndex;
    renderWalkthroughChrome();
    applyWalkthroughHighlight();
  }

  function walkthroughPrev() {
    if (walkthroughIndex === null || walkthroughIndex <= 0) return;
    startWalkthroughAt(walkthroughIndex - 1);
  }

  function walkthroughNext() {
    if (walkthroughIndex === null || walkthroughIndex >= walkthroughChanges.length - 1) return;
    startWalkthroughAt(walkthroughIndex + 1);
  }

  function walkthroughClose() {
    walkthroughIndex = null;
    clearWalkthroughHighlight();
    clearWalkthroughSpotlight();
    closeWalkthroughScreenshot();
    if (walkthroughBarEl && walkthroughBarEl.parentNode) walkthroughBarEl.parentNode.removeChild(walkthroughBarEl);
    walkthroughBarEl = null;
    if (walkthroughPanelEl && walkthroughPanelEl.parentNode) walkthroughPanelEl.parentNode.removeChild(walkthroughPanelEl);
    walkthroughPanelEl = null;
    // Strip the edit param off the URL so a reload doesn't immediately reopen.
    try {
      const url = new URL(location.href);
      if (url.searchParams.has(ACTIVATION_PARAM_EDIT)) {
        url.searchParams.delete(ACTIVATION_PARAM_EDIT);
        const next = url.pathname + (url.searchParams.toString() ? '?' + url.searchParams.toString() : '') + url.hash;
        history.replaceState(null, '', next);
      }
    } catch (_) {}
  }

  function walkthroughNavigateToChange(change) {
    if (!walkthroughOwnerToken) {
      // Can't cross-page nav without the owner token (no way to re-authorize
      // on the new page). Bail out silently — the panel keeps showing the
      // previous step. Should never hit this in practice because
      // walkthroughOwnerToken is set immediately on activation.
      return;
    }
    try {
      const url = new URL(change.pageUrl, location.origin);
      url.searchParams.set('__jettiPreview', walkthroughOwnerToken);
      url.searchParams.set(ACTIVATION_PARAM_EDIT, change.elementId);
      window.location.assign(url.toString());
    } catch (_) {}
  }

  function clearWalkthroughHighlight() {
    if (walkthroughHighlightEl) {
      try { walkthroughHighlightEl.classList.remove('jt-walkthrough-highlight'); }
      catch (_) {}
      walkthroughHighlightEl = null;
    }
  }

  function applyWalkthroughHighlight() {
    clearWalkthroughHighlight();
    clearWalkthroughSpotlight();
    if (walkthroughIndex === null) return;
    const change = walkthroughChanges[walkthroughIndex];
    if (!change) return;
    const hints = Array.isArray(change.selectorHints) ? change.selectorHints : [];
    const fallback = change.type === 'text' ? change.originalValue
      : change.type === 'photo' ? change.originalValue
      : change.body;
    const el = findElementForPatch(hints, fallback || '');
    if (el) {
      try {
        el.classList.add('jt-walkthrough-highlight');
        walkthroughHighlightEl = el;
        if (typeof el.scrollIntoView === 'function') {
          try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
          catch (_) { el.scrollIntoView(); }
        }
        // Spotlight is positioned over the element's center in viewport coords.
        // Defer slightly so smooth-scroll has a chance to settle before we
        // measure rect; if it doesn't, the spotlight lands on the pre-scroll
        // position and just looks slightly off — not a fatal regression.
        window.setTimeout(function() {
          if (!el || !el.getBoundingClientRect) return;
          const rect = el.getBoundingClientRect();
          applyWalkthroughSpotlight({ x: window.scrollX + rect.left + rect.width / 2, y: window.scrollY + rect.top + rect.height / 2 });
        }, 320);
        return;
      } catch (_) {}
    }
    // Element resolver failed — fall back to coord-anchored handling for
    // page-level comment pins. The reviewer dropped the pin at (x, y) on the
    // page they were on, so we scroll to those coords and ask the existing
    // pin-renderer to drop a dot at the same spot. Useful when the customer
    // re-renders the page (no stable selector) or when the dev landed on a
    // login page where the original element isn't in the DOM.
    if (change.type === 'comment' && change.coords && typeof change.coords.x === 'number' && typeof change.coords.y === 'number') {
      try {
        rememberPageCommentPin(change.elementId, change.coords.x, change.coords.y, change.body || '', null, change.renderViewport);
        try { window.scrollTo({ left: 0, top: Math.max(0, change.coords.y - 200), behavior: 'smooth' }); }
        catch (_) { window.scrollTo(0, Math.max(0, change.coords.y - 200)); }
        window.setTimeout(function() {
          applyWalkthroughSpotlight({ x: change.coords.x, y: change.coords.y });
        }, 320);
      } catch (_) {}
    }
  }

  function walkthroughAnchorHint(change) {
    if (!change) return '';
    // Page-level pins: surface the absolute coords. The reviewer dropped a
    // dot on the page; the most honest "where it is" is the coordinate.
    if (change.type === 'comment' && change.coords && typeof change.coords.x === 'number' && typeof change.coords.y === 'number') {
      return 'Pinned at ' + Math.round(change.coords.x) + '×' + Math.round(change.coords.y) + ' on the page';
    }
    // For element-anchored changes, try to pull a human-readable string from
    // the selectorHints array. The capture-side builder dumps a mix of CSS
    // selectors and plain-text fragments (nearbyText, accessibleLabel,
    // textFingerprint) into the array; pick the first one that reads like
    // copy rather than a selector or marker.
    const hints = Array.isArray(change.selectorHints) ? change.selectorHints : [];
    for (var i = 0; i < hints.length; i += 1) {
      const hint = hints[i];
      if (typeof hint !== 'string') continue;
      if (!hint || hint.length < 3) continue;
      if (looksLikeSelectorOrMarker(hint)) continue;
      // Truncate long fingerprints so the panel layout stays tidy.
      return hint.length > 90 ? hint.slice(0, 89).replace(/\\s+$/, '') + '…' : hint;
    }
    // Last-resort fallback: surface the original value (for text patches) or
    // the file name (for photos) so the panel always shows something.
    if (change.type === 'text' && change.originalValue) {
      const trimmed = String(change.originalValue).trim();
      return trimmed.length > 90 ? trimmed.slice(0, 89) + '…' : trimmed;
    }
    if (change.type === 'photo' && (change.fileName || change.originalValue)) {
      return change.fileName || change.originalValue;
    }
    if (change.type === 'comment' && change.body) {
      const trimmed = String(change.body).trim();
      // Comment text is usually short; truncate just in case.
      if (trimmed.length >= 3) return trimmed.length > 90 ? trimmed.slice(0, 89) + '…' : trimmed;
    }
    return 'this page';
  }

  function looksLikeSelectorOrMarker(hint) {
    // Heuristics to filter the noise out of selectorHints so the panel shows
    // human-readable text, not CSS paths or internal markers.
    if (hint.charAt(0) === '.' || hint.charAt(0) === '#' || hint.charAt(0) === '/') return true;
    // Prefix-style hints emitted by createSelectorHints in the client
    // (page:/, element_id:..., dom_path:..., text_fingerprint:..., etc.).
    if (hint.indexOf(':') >= 0 && hint.split(':')[0].match(/^[a-z_]+$/i)) return true;
    // CSS combinators / pseudo-classes that scream "this is a selector":
    // 'body > div#root', 'div:nth-child(2)', 'main > article > p'.
    if (hint.indexOf(' > ') >= 0) return true;
    if (hint.indexOf(':nth-child(') >= 0 || hint.indexOf(':nth-of-type(') >= 0) return true;
    // Known internal markers from the capture pipeline (replaced-svg, etc.).
    if (hint === 'replaced-svg' || hint === 'replaced-animated-svg' || hint === 'css-background' || hint === 'replaced-icon-font' || hint === 'replaced-svg-sprite' || hint === 'video-poster') return true;
    return false;
  }

  function hasLoginGate() {
    // Lightweight heuristic: most auth walls render an <input type=password>.
    // Misses passwordless / magic-link forms but those are rare; covers
    // ~all common SaaS login redirects (Kilo, Linear, Notion, etc.). Called
    // from the walkthrough panel renderer; cheap enough to re-run per step.
    try { return Boolean(document.querySelector('input[type="password"]')); }
    catch (_) { return false; }
  }

  function walkthroughEntryHtml() {
    return walkthroughBarHtml() + walkthroughPanelHtml();
  }

  function walkthroughBarHtml() {
    if (walkthroughIndex === null) return '';
    const total = walkthroughChanges.length;
    const change = walkthroughChanges[walkthroughIndex];
    const isFirst = walkthroughIndex === 0;
    const isLast = walkthroughIndex === total - 1;
    return '<div class="jt-walkthrough-bar">'
      + '<span class="jt-walkthrough-bar-label">Walking through edits</span>'
      + '<div class="jt-walkthrough-bar-controls" role="group" aria-label="Walkthrough navigation">'
      + '<button type="button" class="jt-walkthrough-bar-step" data-jetti-action="walkthrough-prev" aria-label="Previous edit"'
        + (isFirst ? ' disabled' : '') + '>‹</button>'
      + '<span class="jt-walkthrough-bar-progress" aria-live="polite">Edit <strong>'
        + (walkthroughIndex + 1) + '</strong> of ' + total + '</span>'
      + '<button type="button" class="jt-walkthrough-bar-step" data-jetti-action="walkthrough-next" aria-label="Next edit"'
        + (isLast ? ' disabled' : '') + '>›</button>'
      + '</div>'
      + '<span class="jt-walkthrough-bar-page" aria-label="On page">on <code>'
        + escapeHtml(change.pageUrl || '/') + '</code></span>'
      + '<button type="button" class="jt-walkthrough-bar-close" data-jetti-action="walkthrough-close" aria-label="Exit walkthrough">Exit</button>'
      + '</div>';
  }

  function walkthroughDiffCardHtml(change) {
    if (change.type === 'text') {
      return '<div class="jt-walkthrough-diff jt-walkthrough-diff-text">'
        + '<div class="jt-walkthrough-diff-row jt-walkthrough-diff-old">'
        + '<span class="jt-walkthrough-diff-label">Before</span>'
        + '<span class="jt-walkthrough-diff-value">'
        + escapeHtml((change.originalValue || '').trim() ? change.originalValue : '(empty)')
        + '</span>'
        + '</div>'
        + '<div class="jt-walkthrough-diff-row jt-walkthrough-diff-new">'
        + '<span class="jt-walkthrough-diff-label">After</span>'
        + '<span class="jt-walkthrough-diff-value">'
        + escapeHtml((change.newValue || '').trim() ? change.newValue : '(empty)')
        + '</span>'
        + '</div>'
        + '</div>';
    }
    if (change.type === 'photo') {
      const originalIsImg = isWalkthroughImageSource(change.originalValue);
      const assetIsImg = isWalkthroughImageSource(change.assetUrl);
      const afterLabel = escapeHtml(change.fileName || change.assetUrl || 'replacement');
      return '<div class="jt-walkthrough-diff jt-walkthrough-diff-photo">'
        + '<figure class="jt-walkthrough-diff-photo-cell"><figcaption>Before</figcaption>'
        + (originalIsImg
            ? '<img src="' + escapeHtml(change.originalValue) + '" alt="Original" loading="lazy">'
            : '<span class="jt-walkthrough-diff-empty">' + escapeHtml(change.originalValue || '(no image)') + '</span>')
        + '</figure>'
        + '<figure class="jt-walkthrough-diff-photo-cell"><figcaption>After</figcaption>'
        + (assetIsImg
            ? '<img src="' + escapeHtml(change.assetUrl) + '" alt="' + afterLabel + '" loading="lazy">'
            : '<span class="jt-walkthrough-diff-empty">' + afterLabel + '</span>')
        + '</figure>'
        + '</div>';
    }
    if (change.type === 'comment') {
      return '<div class="jt-walkthrough-diff jt-walkthrough-diff-comment">'
        + '<span class="jt-walkthrough-diff-label">Comment</span>'
        + '<blockquote>' + escapeHtml(change.body || '') + '</blockquote>'
        + '</div>';
    }
    return '';
  }

  function isWalkthroughImageSource(value) {
    if (!value || typeof value !== 'string') return false;
    if (value.indexOf('data:image/') === 0) return true;
    if (value.indexOf('http://') === 0 || value.indexOf('https://') === 0 || value.indexOf('/') === 0) return true;
    return /\\.(png|jpe?g|gif|svg|webp|avif)(\\?|$)/i.test(value);
  }

  function walkthroughPanelHtml() {
    if (walkthroughIndex === null) return '';
    const total = walkthroughChanges.length;
    const change = walkthroughChanges[walkthroughIndex];
    const askedBy = walkthroughAskedByLabel(change.participantId);
    const isFirst = walkthroughIndex === 0;
    const isLast = walkthroughIndex === total - 1;
    const askedHtml = askedBy
      ? '<span class="jt-walkthrough-panel-asked">Asked by <strong>' + escapeHtml(askedBy) + '</strong></span>'
      : '';
    const anchor = walkthroughAnchorHint(change);
    const anchorHtml = anchor
      ? '<span class="jt-walkthrough-panel-anchor"><span class="jt-walkthrough-panel-anchor-label">Anchored to</span><span class="jt-walkthrough-panel-anchor-value">' + escapeHtml(anchor) + '</span></span>'
      : '';
    const disclaimerHtml = hasLoginGate()
      ? '<div class="jt-walkthrough-panel-disclaimer" role="status">'
        + '<span class="jt-walkthrough-panel-disclaimer-icon" aria-hidden="true">🔒</span>'
        + '<span>Some edits live on pages that need login. Sign in to view those in context.</span>'
        + '</div>'
      : '';
    // Per-edit screenshot thumbnail. Captured at click time on the reviewer's
    // session (see [[Per-pin screenshot capture - 2026-05-08]]), it shows the
    // page state the moment the edit / comment was made — load-bearing on
    // login-walled or SPA-rerendering pages where the live DOM no longer
    // matches what the reviewer saw. Click to enlarge in a lightbox overlay.
    const screenshotHtml = change.screenshotUrl
      ? '<button type="button" class="jt-walkthrough-panel-screenshot" data-jetti-action="walkthrough-screenshot-open" aria-label="Enlarge screenshot of original page state">'
        + '<img src="' + escapeHtml(change.screenshotUrl) + '" alt="Page state when this edit was captured" loading="lazy">'
        + '<span class="jt-walkthrough-panel-screenshot-hint">Click to enlarge — where the reviewer was</span>'
        + '</button>'
      : '';
    return '<aside class="jt-walkthrough-panel" role="dialog" aria-label="Edit ' + (walkthroughIndex + 1) + ' of ' + total + '">'
      + '<header class="jt-walkthrough-panel-head">'
      + '<span class="jt-walkthrough-panel-eyebrow"><strong>Edit ' + (walkthroughIndex + 1) + '</strong> of ' + total + '</span>'
      + '<button type="button" class="jt-walkthrough-panel-close" data-jetti-action="walkthrough-close" aria-label="Exit walkthrough">×</button>'
      + '</header>'
      + '<div class="jt-walkthrough-panel-meta">'
      + askedHtml
      + '<span class="jt-walkthrough-panel-page">on <code>' + escapeHtml(change.pageUrl || '/') + '</code></span>'
      + anchorHtml
      + '</div>'
      + disclaimerHtml
      + screenshotHtml
      + '<div class="jt-walkthrough-panel-body">' + walkthroughDiffCardHtml(change) + '</div>'
      + '<footer class="jt-walkthrough-panel-foot">'
      + '<button type="button" class="jt-walkthrough-panel-nav" data-jetti-action="walkthrough-prev"' + (isFirst ? ' disabled' : '') + '>‹ Previous</button>'
      + '<button type="button" class="jt-walkthrough-panel-nav primary" data-jetti-action="walkthrough-next"' + (isLast ? ' disabled' : '') + '>Next ›</button>'
      + '</footer>'
      + '</aside>';
  }

  function openWalkthroughScreenshot() {
    if (walkthroughIndex === null) return;
    const change = walkthroughChanges[walkthroughIndex];
    if (!change || !change.screenshotUrl) return;
    // Tear down any prior modal first — defensive, modal-close should already
    // have cleared it.
    closeWalkthroughScreenshot();
    const backdrop = document.createElement('div');
    backdrop.className = 'jt-walkthrough-screenshot-modal';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-label', 'Original page state');
    backdrop.innerHTML = '<button type="button" class="jt-walkthrough-screenshot-modal-close" aria-label="Close">×</button>'
      + '<img src="' + escapeHtml(change.screenshotUrl) + '" alt="Page state when this edit was captured">';
    backdrop.addEventListener('click', function(evt) {
      // Click anywhere on the backdrop or the close button dismisses the modal;
      // click on the image itself does not (so the dev can drag-select / zoom).
      const target = evt.target;
      if (target === backdrop) {
        closeWalkthroughScreenshot();
        return;
      }
      if (target && target.closest && target.closest('.jt-walkthrough-screenshot-modal-close')) {
        closeWalkthroughScreenshot();
      }
    });
    document.body.appendChild(backdrop);
    walkthroughScreenshotModalEl = backdrop;
    // Hook Escape to dismiss while modal is open.
    document.addEventListener('keydown', walkthroughScreenshotEscapeHandler);
  }

  function closeWalkthroughScreenshot() {
    if (walkthroughScreenshotModalEl && walkthroughScreenshotModalEl.parentNode) {
      walkthroughScreenshotModalEl.parentNode.removeChild(walkthroughScreenshotModalEl);
    }
    walkthroughScreenshotModalEl = null;
    document.removeEventListener('keydown', walkthroughScreenshotEscapeHandler);
  }

  function walkthroughScreenshotEscapeHandler(evt) {
    if (evt && evt.key === 'Escape') closeWalkthroughScreenshot();
  }

  function applyWalkthroughSpotlight(coords) {
    // Visual flourish that draws the dev's eye to the saved coords. Renders a
    // fixed-position overlay with a transparent circle "punched out" of a
    // dimming layer via radial-gradient — works regardless of customer CSS
    // because we don't touch their DOM. Auto-fades after 1.6s.
    clearWalkthroughSpotlight();
    if (!coords) return;
    const cx = Math.round(coords.x - window.scrollX);
    const cy = Math.round(coords.y - window.scrollY);
    const overlay = document.createElement('div');
    overlay.className = 'jt-walkthrough-spotlight';
    overlay.style.background = 'radial-gradient(circle at ' + cx + 'px ' + cy + 'px, rgba(28,25,23,0) 0px, rgba(28,25,23,0) 70px, rgba(28,25,23,0.55) 140px, rgba(28,25,23,0.55) 100%)';
    document.body.appendChild(overlay);
    walkthroughSpotlightEl = overlay;
    // Force a reflow then add the 'fading' class so the CSS transition runs.
    if (overlay.getBoundingClientRect) overlay.getBoundingClientRect();
    window.setTimeout(function() {
      if (overlay && overlay.parentNode) overlay.classList.add('jt-walkthrough-spotlight-fading');
    }, 1200);
    window.setTimeout(function() {
      if (overlay && overlay.parentNode) {
        overlay.parentNode.removeChild(overlay);
      }
      if (walkthroughSpotlightEl === overlay) walkthroughSpotlightEl = null;
    }, 1600);
  }

  function clearWalkthroughSpotlight() {
    if (walkthroughSpotlightEl && walkthroughSpotlightEl.parentNode) {
      walkthroughSpotlightEl.parentNode.removeChild(walkthroughSpotlightEl);
    }
    walkthroughSpotlightEl = null;
  }

  function renderWalkthroughChrome() {
    if (!root) return;
    // Tear down any prior bar / panel so re-renders are idempotent.
    if (walkthroughBarEl && walkthroughBarEl.parentNode) walkthroughBarEl.parentNode.removeChild(walkthroughBarEl);
    walkthroughBarEl = null;
    if (walkthroughPanelEl && walkthroughPanelEl.parentNode) walkthroughPanelEl.parentNode.removeChild(walkthroughPanelEl);
    walkthroughPanelEl = null;
    if (walkthroughIndex === null) return;
    // Insert the bar inside the existing chrome root (stacks under the
    // PREVIEW bar so the body padding offset accounts for it).
    const barShell = document.createElement('div');
    barShell.innerHTML = walkthroughBarHtml();
    walkthroughBarEl = barShell.firstChild;
    if (walkthroughBarEl) root.appendChild(walkthroughBarEl);
    // The panel is position:fixed and rendered as a sibling of the chrome so
    // it can float over the live customer site content.
    const panelShell = document.createElement('div');
    panelShell.innerHTML = walkthroughPanelHtml();
    walkthroughPanelEl = panelShell.firstChild;
    if (walkthroughPanelEl) document.body.appendChild(walkthroughPanelEl);
    bindWalkthroughControls();
    refreshBodyOffset();
  }

  function bindWalkthroughControls() {
    const handlers = {
      'walkthrough-prev': walkthroughPrev,
      'walkthrough-next': walkthroughNext,
      'walkthrough-close': walkthroughClose,
      'walkthrough-screenshot-open': openWalkthroughScreenshot
    };
    Object.keys(handlers).forEach(function(action) {
      const fn = handlers[action];
      const sources = [];
      if (walkthroughBarEl) sources.push(walkthroughBarEl);
      if (walkthroughPanelEl) sources.push(walkthroughPanelEl);
      sources.forEach(function(host) {
        const btn = host.querySelector('button[data-jetti-action="' + action + '"]');
        if (btn) btn.addEventListener('click', fn);
      });
    });
  }

  function consumeWalkthroughDeepLink() {
    if (!walkthroughChanges.length) return;
    try {
      const url = new URL(location.href);
      const editId = url.searchParams.get(ACTIVATION_PARAM_EDIT);
      if (!editId) return;
      const idx = walkthroughChanges.findIndex(function(c) { return c.elementId === editId; });
      if (idx < 0) return;
      // If the deep-linked change is on a different URL, navigate. This guards
      // against a stale link aimed at /pricing while the dev landed on /.
      const target = walkthroughChanges[idx];
      if (!walkthroughPageMatches(target.pageUrl)) {
        walkthroughNavigateToChange(target);
        return;
      }
      walkthroughIndex = idx;
      renderWalkthroughChrome();
      applyWalkthroughHighlight();
    } catch (_) {}
  }

  function setActiveModeButton() {
    if (!root) return;
    const buttons = root.querySelectorAll('button[data-jetti-mode]');
    for (let i = 0; i < buttons.length; i += 1) {
      const btn = buttons[i];
      if (btn.getAttribute('data-jetti-mode') === mode) btn.classList.add('is-active');
      else btn.classList.remove('is-active');
    }
    // Flip the hover-color CSS variable so highlights read purple in
    // comment mode and orange everywhere else (matches Copper Review.html).
    try {
      document.documentElement.style.setProperty('--jt-hover', mode === 'comment' ? '#7c3aed' : '#c2410c');
    } catch (_) {}
    // Drive the edit-mode brand cursor (and any future mode-scoped styles)
    // off a single attribute on <html>. CSS rule lives in topBarStyles().
    try {
      document.documentElement.setAttribute('data-jetti-active-mode', mode);
    } catch (_) {}
  }

  function updateCount() {
    if (!root) return;
    const count = root.querySelector('[data-jetti-count]');
    if (count) count.textContent = String(unsentChangeCount);
    const sendBtn = root.querySelector('button[data-jetti-action="send"]');
    if (sendBtn) {
      if (unsentChangeCount > 0) sendBtn.classList.remove('jt-send-btn-empty');
      else sendBtn.classList.add('jt-send-btn-empty');
    }
    const banner = root.querySelector('[data-jetti-banner]');
    const bannerText = root.querySelector('[data-jetti-banner-text]');
    if (banner && bannerText) {
      const wasVisible = banner.classList.contains('is-visible');
      if (unsentChangeCount > 0) {
        bannerText.textContent = unsentChangeCount + ' change' + (unsentChangeCount === 1 ? '' : 's')
          + " not sent yet — Jetti's keeping track.";
        banner.classList.add('is-visible');
      } else {
        banner.classList.remove('is-visible');
      }
      const isVisible = banner.classList.contains('is-visible');
      if (wasVisible !== isVisible) refreshBodyOffset();
    }
  }

  function applyViewMode() {
    // Walk the patched-element registry and swap textContent / src to
    // reflect the active viewMode. Toggling does not mutate the underlying
    // patches sent to the server — it's a preview affordance.
    const target = viewMode === 'original' ? 'original' : 'edited';
    const targetHrefField = viewMode === 'original' ? 'originalHref' : 'editedHref';
    patchedTextEls.forEach((entry, el) => {
      if (!el || !el.isConnected) return;
      el.textContent = entry[target];
      // Link href editing V1: anchor href revert symmetric with textContent.
      // The patch tracks the anchor on the entry (not the text element
      // itself — clicks can land on inner spans whose closest('a') is the
      // load-bearing target). Only set when both originalHref/editedHref
      // are recorded (label-only patches leave hrefAnchor undefined).
      if (entry.hrefAnchor && entry.hrefAnchor.isConnected && typeof entry[targetHrefField] === 'string') {
        try { entry.hrefAnchor.setAttribute('href', entry[targetHrefField]); } catch (_) {}
      }
    });
    patchedImageEls.forEach((entry, el) => {
      if (!el || !el.isConnected) return;
      // SVG-replacement patches have an empty 'original' (there was no src
      // before — the original element was an <svg>). Toggling to original
      // view would otherwise blank the replacement <img> and show a broken
      // image icon. V1 leaves the replacement in place even in original view
      // (see Copper/Engineering/Spikes/SVG as replaceable image — 2026-05-11.md
      // section 5.2 "Original-view toggle").
      const nextSrc = entry[target];
      // CSS-background patches don't live on an <img> — the element is a
      // <div>/<section>/etc. whose inline background-image we override. Branch
      // on the entry flag so view-toggle hits the right helper.
      if (entry.cssBackground) {
        if (target === 'original') {
          // Unset the inline override so the customer's stylesheet-driven
          // background-image is reapplied. This is structurally cleaner than
          // SVG-replace (which can't revert because the element was destroyed).
          replaceBackgroundImageSrc(el, '');
        } else {
          replaceBackgroundImageSrc(el, nextSrc);
        }
        return;
      }
      if (target === 'original' && !nextSrc) return;
      // <video poster> patches: toggle the poster attribute rather than src.
      // If restoring to an empty original, removeAttribute so the browser
      // doesn't flash a broken-image icon for poster="". See section 5.4 of
      // Copper/Engineering/Spikes/Video and poster replacement — 2026-05-12.md.
      if (el.tagName === 'VIDEO') {
        if (target === 'original' && !nextSrc) {
          el.removeAttribute('poster');
        } else {
          el.setAttribute('poster', nextSrc);
        }
        return;
      }
      applyReplacementImageSrc(el, nextSrc);
    });
    // Page-metadata toggle: flip <title> / <meta> content to the cached
    // original (or back to the reviewer's edit) so the browser tab title
    // and any framework that reads document.title see the right state.
    // Skip when originalMetadata is empty (no meta edits yet this session).
    var metaKeys = Object.keys(unsentMetadataChanges);
    for (var mi = 0; mi < metaKeys.length; mi += 1) {
      var metaTarget = metaKeys[mi];
      var entry = unsentMetadataChanges[metaTarget];
      if (!entry) continue;
      var value = target === 'original' ? (originalMetadata[metaTarget] != null ? originalMetadata[metaTarget] : entry.previousValue) : entry.newValue;
      applyMetadataChangeToDom(metaTarget, value);
    }
    try {
      document.documentElement.setAttribute('data-jetti-view', viewMode);
    } catch (_) {}
    if (root) {
      const toggle = root.querySelector('[data-jetti-view-toggle]');
      if (toggle) toggle.setAttribute('data-state', viewMode);
      const labels = root.querySelectorAll('[data-jetti-view-label]');
      for (let i = 0; i < labels.length; i += 1) {
        const lab = labels[i];
        if (lab.getAttribute('data-jetti-view-label') === viewMode) lab.classList.add('is-active');
        else lab.classList.remove('is-active');
      }
    }
  }

  function setViewMode(next) {
    if (next !== 'original' && next !== 'edited') return;
    if (next === viewMode) return;
    viewMode = next;
    applyViewMode();
  }

  // hrefPatch is an optional fourth arg for link href editing V1
  // ([[Link href editing — 2026-05-12]]): when the reviewer changed the
  // anchor's href via the popover's second input row, the caller passes
  // { anchor, originalHref, editedHref } so applyViewMode can revert the
  // href symmetrically with textContent when toggling to original view.
  function rememberTextPatch(element, original, edited, hrefPatch) {
    if (!element) return;
    const existing = patchedTextEls.get(element);
    const entry = {
      original: existing ? existing.original : original,
      edited: edited
    };
    if (hrefPatch && hrefPatch.anchor) {
      // Preserve the original href the first time we touch this anchor.
      // Subsequent edits to the same anchor advance editedHref but keep
      // the original href that was in source pre-review.
      const existingHref = existing && existing.hrefAnchor === hrefPatch.anchor && existing.originalHref != null
        ? existing.originalHref
        : (typeof hrefPatch.originalHref === 'string' ? hrefPatch.originalHref : '');
      entry.hrefAnchor = hrefPatch.anchor;
      entry.originalHref = existingHref;
      entry.editedHref = typeof hrefPatch.editedHref === 'string' ? hrefPatch.editedHref : existingHref;
    } else if (existing && existing.hrefAnchor) {
      // Re-edit of label-only on an anchor we previously also href-patched —
      // keep the existing href patch state.
      entry.hrefAnchor = existing.hrefAnchor;
      entry.originalHref = existing.originalHref;
      entry.editedHref = existing.editedHref;
    }
    patchedTextEls.set(element, entry);
    element.setAttribute('data-jetti-edited', 'text');
  }

  function rememberImagePatch(element, original, edited, options) {
    if (!element) return;
    const existing = patchedImageEls.get(element);
    const cssBackground = !!(options && options.cssBackground) || !!(existing && existing.cssBackground);
    patchedImageEls.set(element, {
      original: existing ? existing.original : original,
      edited: edited,
      cssBackground: cssBackground
    });
    element.setAttribute('data-jetti-edited', 'image');
  }

  function rememberCommentPatch(element, body) {
    if (!element) return;
    const existing = commentedEls.get(element) || [];
    existing.push(body);
    commentedEls.set(element, existing);
    element.setAttribute('data-jetti-commented', 'true');
    // Custom hover popover (instant on :hover) instead of native title tooltip
    // (1.5s delay). Real child <span> so we get full styling control; appended
    // once and re-textContent'd on subsequent comments.
    if (element.tagName !== 'IMG') {
      let pop = null;
      try { pop = element.querySelector('.jt-comment-pop'); } catch (_) {}
      if (!pop) {
        pop = document.createElement('span');
        pop.className = 'jt-comment-pop';
        pop.setAttribute('aria-hidden', 'true');
        try { element.appendChild(pop); } catch (_) { pop = null; }
      }
      if (pop) pop.textContent = existing.join('\\n\\n');
    }
  }

  // ---- Page-level comment pins ----
  // Singleton layer mounted directly on <body> at position:absolute. Pins are
  // children of this layer positioned via inline left/top in document-relative
  // coords (pageX/pageY), so they scroll naturally with content. Layer itself
  // has pointer-events:none; each pin re-enables them so hover/popover works.
  let pageCommentNavHooked = false;
  function ensurePageCommentLayer() {
    if (pageCommentLayer && pageCommentLayer.isConnected) return pageCommentLayer;
    const layer = document.createElement('div');
    layer.setAttribute('data-jetti-page-comment-layer', 'true');
    layer.style.position = 'absolute';
    layer.style.top = '0';
    layer.style.left = '0';
    layer.style.width = '0';
    layer.style.height = '0';
    layer.style.pointerEvents = 'none';
    layer.style.zIndex = '2147483645';
    try {
      (document.body || document.documentElement).appendChild(layer);
    } catch (_) {}
    pageCommentLayer = layer;
    hookPageCommentPinNav();
    return layer;
  }

  // The pageCommentLayer survives SPA navigation by design (so a reviewer
  // returning to a page sees their prior pins). Each pin remembers the path
  // it was dropped on; on history push/pop/replace we re-evaluate visibility
  // so a pin from /checkout doesn't bleed onto /confirm. Idempotent — only
  // wraps history methods once.
  function hookPageCommentPinNav() {
    if (pageCommentNavHooked) return;
    pageCommentNavHooked = true;
    try {
      window.addEventListener('popstate', applyPageCommentPinPathVisibility);
      const origPush = history.pushState;
      const origReplace = history.replaceState;
      history.pushState = function() {
        const result = origPush.apply(this, arguments);
        try { applyPageCommentPinPathVisibility(); } catch (_) {}
        return result;
      };
      history.replaceState = function() {
        const result = origReplace.apply(this, arguments);
        try { applyPageCommentPinPathVisibility(); } catch (_) {}
        return result;
      };
    } catch (_) {}
  }

  // Phantom anchor used by showEditPopover to position the popover at the
  // click location for a new page-level comment. The popover positioner reads
  // anchor.getBoundingClientRect(), so we create a 1x1 absolutely-positioned
  // div at (x, y) and pass that as the anchor. Removed after submit / cancel.
  function createPageCommentAnchor(pageX, pageY) {
    const layer = ensurePageCommentLayer();
    const anchor = document.createElement('div');
    anchor.setAttribute('data-jetti-page-comment-anchor', 'true');
    anchor.style.position = 'absolute';
    anchor.style.left = Math.round(pageX) + 'px';
    anchor.style.top = Math.round(pageY) + 'px';
    anchor.style.width = '1px';
    anchor.style.height = '1px';
    anchor.style.pointerEvents = 'none';
    layer.appendChild(anchor);
    return anchor;
  }

  function removePageCommentAnchor(anchor) {
    if (!anchor || !anchor.parentNode) return;
    try { anchor.parentNode.removeChild(anchor); } catch (_) {}
  }

  // Once a page-level comment is submitted, replace the phantom anchor with a
  // real pin element that paints the chat-bubble glyph and surfaces the
  // hover popover. Pins are styled to mirror the element-anchored
  // [data-jetti-commented]::after dot so the UX is consistent.
  // \`viewport\` is the renderViewport the pin was captured at ('mobile' |
  // 'desktop' | undefined). Undefined = legacy pin captured before the V1
  // mobile-preview-toggle landed; those show everywhere for back-compat.
  function rememberPageCommentPin(pinId, pageX, pageY, body, replacementAnchor, viewport) {
    const layer = ensurePageCommentLayer();
    let pin = pageCommentPins.get(pinId);
    if (!pin) {
      pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'jt-page-comment-pin';
      pin.setAttribute('data-jetti-page-comment-pin', pinId);
      pin.setAttribute('data-jetti-page-comment-path', location.pathname);
      pin.setAttribute('aria-label', 'Page comment');
      const pop = document.createElement('span');
      pop.className = 'jt-comment-pop';
      pop.setAttribute('aria-hidden', 'true');
      pin.appendChild(pop);
      layer.appendChild(pin);
      pageCommentPins.set(pinId, { x: pageX, y: pageY, bodies: [body], el: pin, popEl: pop, path: location.pathname, viewport: viewport });
    } else {
      pin.bodies.push(body);
    }
    const entry = pageCommentPins.get(pinId);
    entry.el.style.position = 'absolute';
    entry.el.style.left = Math.round(pageX - 12) + 'px';
    entry.el.style.top = Math.round(pageY - 12) + 'px';
    entry.popEl.textContent = entry.bodies.join('\\n\\n');
    // Replace the phantom anchor with the real pin in-place — the user clicked
    // here, so the pin lives here.
    if (replacementAnchor) removePageCommentAnchor(replacementAnchor);
    applyPageCommentPinPathVisibility();
  }

  // Hide pins that either belong to a different path OR were captured at a
  // different renderViewport than we're rendering at right now. Coords are
  // document-relative, so a pin dropped at (180, 600) on a 375-wide mobile
  // layout doesn't land in the right DOM location on a 1440-wide desktop
  // layout — better to hide than to mislead. Legacy pins (viewport === undefined,
  // captured pre-V1) show at every viewport for back-compat.
  function applyPageCommentPinPathVisibility() {
    if (!pageCommentPins.size) return;
    const here = location.pathname;
    const vp = currentRenderViewport();
    pageCommentPins.forEach((entry) => {
      if (!entry || !entry.el) return;
      const pathMatches = entry.path === here;
      const viewportMatches = entry.viewport === undefined || entry.viewport === vp;
      entry.el.style.display = (pathMatches && viewportMatches) ? '' : 'none';
    });
  }

  // Debounced resize listener: when the reviewer drag-resizes their window
  // past the 700 px breakpoint, pins captured at the other viewport need to
  // disappear (or reappear) without thrashing during the drag. ~120 ms
  // matches the perceptual "settled" threshold and is short enough that the
  // final state lands before the reviewer reaches for a pin.
  let pageCommentPinResizeHandle = null;
  function schedulePageCommentPinVisibilityRefresh() {
    if (pageCommentPinResizeHandle) clearTimeout(pageCommentPinResizeHandle);
    pageCommentPinResizeHandle = window.setTimeout(function() {
      pageCommentPinResizeHandle = null;
      try { applyPageCommentPinPathVisibility(); } catch (_) {}
    }, 120);
  }
  window.addEventListener('resize', schedulePageCommentPinVisibilityRefresh);

  // ---- Iframe embed replacement ----
  // V1 of iframe-overlay click capture. The reviewer's click on an <iframe>
  // landing rect would normally be eaten by the iframe's own document (cross-
  // origin browsing context = no event leak). We mount a transparent <div>
  // overlay sibling over each visible iframe in edit/comment mode; clicks on
  // the overlay route through the same comment / URL-edit flows that text
  // and image patches use. See [[Iframe embed replacement — 2026-05-12]].
  function ensureIframeOverlayLayer() {
    if (iframeOverlayLayer && iframeOverlayLayer.isConnected) return iframeOverlayLayer;
    const layer = document.createElement('div');
    layer.setAttribute('data-jetti-iframe-overlay-layer', 'true');
    // Snippet chrome flag — onClick at the document level early-returns on
    // isCopperNode so a missed overlay click doesn't accidentally trigger a
    // page-level comment pin at the iframe's coordinates.
    layer.setAttribute('data-copper-snippet', 'true');
    layer.style.position = 'absolute';
    layer.style.top = '0';
    layer.style.left = '0';
    layer.style.width = '0';
    layer.style.height = '0';
    layer.style.pointerEvents = 'none';
    // Sit just below the snippet's own chrome (toolbar = 2147483647). The
    // overlay needs to beat the iframe's document for the click but lose to
    // the toolbar so the reviewer can always reach mode-switch buttons.
    layer.style.zIndex = '2147483640';
    try { (document.body || document.documentElement).appendChild(layer); }
    catch (_) {}
    iframeOverlayLayer = layer;
    return layer;
  }

  function iframeOverlayClickHandler(event) {
    // In browse mode the overlay should not exist at all. Belt-and-braces
    // guard if a teardown didn't catch up — let the click fall through.
    if (mode === 'browse') return;
    const overlay = event.currentTarget;
    if (!overlay) return;
    const iframe = overlay.__jettiIframeTarget;
    if (!iframe || !iframe.isConnected) {
      removeIframeOverlay(iframe);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const iframeSrc = (iframe.src || iframe.getAttribute('src') || '').trim();
    const host = iframeHostFromSrc(iframeSrc);
    const label = knownIframeLabel(host);

    // Comment mode (any host) and edit mode with unknown host both fall
    // through to the comment popover. The popover's hints carry iframeSrc
    // + iframeHost so the apps/cli handoff bundle can surface them.
    if (mode === 'comment' || (mode === 'edit' && !label)) {
      const targetLabel = label || (host ? host : 'embed');
      showEditPopover({
        variant: 'comment',
        anchor: overlay,
        targetType: 'embed',
        targetLabel: targetLabel,
        onSubmit: function(message, kind) {
          const trimmed = (message || '').trim();
          if (!trimmed) return;
          unsentChangeCount += 1;
          updateCount();
          rememberCommentPatch(iframe, trimmed);
          const commentTargetId = domPath(iframe);
          const commentFingerprint = fingerprint(iframe);
          const commentKind = (kind === 'question' || kind === 'feature_idea' || kind === 'bug') ? kind : 'comment';
          recordCommentLogEntry(trimmed, commentKind);
          const baseHints = targetHints(iframe);
          if (iframeSrc) baseHints.iframeSrc = iframeSrc;
          if (host) baseHints.iframeHost = host;
          postEvent({
            type: 'comment',
            url: location.href,
            targetId: commentTargetId,
            fingerprint: commentFingerprint,
            payload: {
              message: trimmed,
              commentKind: commentKind,
              iframeHost: host,
              hints: baseHints
            }
          });
          captureScreenshotForPatch('comment', commentTargetId, commentFingerprint, location.href);
        }
      });
      return;
    }

    // Edit mode + known host → URL-edit popover.
    const iframeTargetId = domPath(iframe);
    const iframeFingerprint = fingerprint(iframe);
    const baseHints = targetHints(iframe);
    if (iframeSrc) baseHints.iframeSrc = iframeSrc;
    if (host) baseHints.iframeHost = host;
    showEditPopover({
      variant: 'iframe-src',
      anchor: overlay,
      initialValue: iframeSrc,
      originalValue: iframeSrc,
      embedLabel: label,
      onSubmit: function(nextSrc) {
        const trimmed = (nextSrc || '').trim();
        if (!trimmed || trimmed === iframeSrc) return;
        try { iframe.setAttribute('src', trimmed); }
        catch (_) {}
        if (viewMode !== 'edited') setViewMode('edited');
        unsentChangeCount += 1;
        updateCount();
        const newHost = iframeHostFromSrc(trimmed);
        recordIframeLogEntry(iframeTargetId, iframeSrc, trimmed, host);
        postEvent({
          type: 'iframe_src_patch',
          url: location.href,
          targetId: iframeTargetId,
          fingerprint: iframeFingerprint,
          payload: {
            src: trimmed,
            previousSrc: iframeSrc,
            iframeHost: host || newHost,
            hints: baseHints
          }
        });
        captureScreenshotForPatch('iframe', iframeTargetId, iframeFingerprint, location.href);
        // The iframe may resize on its new src; reposition the overlay on
        // the next frame so the click target stays glued to the rect.
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(function() { positionIframeOverlay(iframe); });
        }
      }
    });
  }

  function iframeOverlayMouseOver(event) {
    const overlay = event.currentTarget;
    if (!overlay || mode === 'browse') return;
    overlay.classList.add('copper-highlight');
  }

  function iframeOverlayMouseOut(event) {
    const overlay = event.currentTarget;
    if (!overlay) return;
    overlay.classList.remove('copper-highlight');
  }

  function positionIframeOverlay(iframe) {
    const overlay = iframeOverlays.get(iframe);
    if (!overlay) return;
    if (!iframe.isConnected) { removeIframeOverlay(iframe); return; }
    const rect = iframe.getBoundingClientRect && iframe.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      // The iframe was hidden / detached between scans; drop the overlay so
      // we don't paint a stale ghost rectangle on the page.
      removeIframeOverlay(iframe);
      return;
    }
    const scrollX = window.scrollX || window.pageXOffset || 0;
    const scrollY = window.scrollY || window.pageYOffset || 0;
    overlay.style.left = Math.round(rect.left + scrollX) + 'px';
    overlay.style.top = Math.round(rect.top + scrollY) + 'px';
    overlay.style.width = Math.round(rect.width) + 'px';
    overlay.style.height = Math.round(rect.height) + 'px';
  }

  function createIframeOverlay(iframe) {
    const layer = ensureIframeOverlayLayer();
    const overlay = document.createElement('div');
    overlay.setAttribute('data-jetti-iframe-overlay', 'true');
    overlay.setAttribute('data-copper-snippet', 'true');
    overlay.setAttribute('data-jetti-iframe-target', domPath(iframe));
    const host = iframeHostFromSrc((iframe.src || iframe.getAttribute('src') || ''));
    if (host) overlay.setAttribute('data-jetti-iframe-host', host);
    overlay.style.position = 'absolute';
    overlay.style.background = 'transparent';
    overlay.style.pointerEvents = 'auto';
    overlay.style.cursor = 'pointer';
    overlay.style.boxSizing = 'border-box';
    // Tagged via shared --jt-hover so onMouseOver-style highlights tint
    // orange in edit and purple in comment mode. The .copper-highlight
    // class is toggled directly by the overlay's own mouseover handler.
    overlay.__jettiIframeTarget = iframe;
    overlay.addEventListener('click', iframeOverlayClickHandler);
    overlay.addEventListener('mouseover', iframeOverlayMouseOver);
    overlay.addEventListener('mouseout', iframeOverlayMouseOut);
    layer.appendChild(overlay);
    iframeOverlays.set(iframe, overlay);
    positionIframeOverlay(iframe);
    return overlay;
  }

  function removeIframeOverlay(iframe) {
    if (!iframe) return;
    const overlay = iframeOverlays.get(iframe);
    if (!overlay) return;
    overlay.removeEventListener('click', iframeOverlayClickHandler);
    overlay.removeEventListener('mouseover', iframeOverlayMouseOver);
    overlay.removeEventListener('mouseout', iframeOverlayMouseOut);
    try { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }
    catch (_) {}
    iframeOverlays.delete(iframe);
  }

  function paintIframeOverlays() {
    if (mode !== 'edit' && mode !== 'comment') {
      removeAllIframeOverlays();
      return;
    }
    let iframes = [];
    try { iframes = Array.from(document.querySelectorAll('iframe')); }
    catch (_) { iframes = []; }
    const seen = new Set();
    for (let i = 0; i < iframes.length; i += 1) {
      const iframe = iframes[i];
      if (!iframe || isCopperNode(iframe)) continue;
      // Skip nested iframes — only top-level iframes attached to the parent
      // document get overlays. We can't see into a cross-origin iframe's DOM
      // anyway, so any child <iframe> inside one is invisible to us by
      // construction.
      try {
        if (iframe.closest && iframe.closest('iframe') && iframe.closest('iframe') !== iframe) continue;
      } catch (_) {}
      const rect = iframe.getBoundingClientRect && iframe.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) continue;
      seen.add(iframe);
      if (iframeOverlays.has(iframe)) {
        positionIframeOverlay(iframe);
      } else {
        createIframeOverlay(iframe);
      }
    }
    // Strip overlays whose iframe is gone or hidden — also covers the case
    // where the customer's app navigates between pages and the iframe is
    // re-rendered as a different node.
    iframeOverlays.forEach(function(_overlay, iframe) {
      if (!seen.has(iframe)) removeIframeOverlay(iframe);
    });
  }

  function removeAllIframeOverlays() {
    iframeOverlays.forEach(function(_overlay, iframe) { removeIframeOverlay(iframe); });
    iframeOverlays.clear();
  }

  function scheduleIframeOverlayRepaint() {
    if (iframeOverlayRepaintHandle) return;
    iframeOverlayRepaintHandle = window.setTimeout(function() {
      iframeOverlayRepaintHandle = null;
      try { paintIframeOverlays(); } catch (_) {}
    }, 50);
  }

  function recordIframeLogEntry(targetId, originalSrc, newSrc, iframeHost) {
    if (!sessionPatchLog.iframes) sessionPatchLog.iframes = {};
    sessionPatchLog.iframes[targetId] = {
      pageUrl: location.href,
      originalSrc: originalSrc || '',
      newSrc: newSrc || '',
      iframeHost: iframeHost || ''
    };
  }

  // Logos and hero images almost always carry a srcset (retina) or sit inside
  // a <picture> with <source> siblings (modern format hierarchy: avif/webp
  // fallback to png). The browser's resource-selection algorithm picks from
  // those before falling back to src, so assigning src alone leaves the
  // original image visible. Strip them so the replacement actually renders.
  function applyReplacementImageSrc(image, src) {
    if (!image) return;
    image.setAttribute('src', src);
    if (image.hasAttribute && image.hasAttribute('srcset')) image.removeAttribute('srcset');
    const parent = image.parentElement;
    if (parent && parent.tagName === 'PICTURE') {
      const sources = parent.querySelectorAll('source');
      for (let i = 0; i < sources.length; i += 1) sources[i].remove();
    }
  }

  // V1 of CSS-background-image replacement. Sibling helper to
  // applyReplacementImageSrc: instead of swapping a tag-typed <img>'s src, we
  // override the element's inline background-image with !important so the
  // customer's stylesheet — or any JS re-write tick — can't blow it away. We
  // keep background-size / -position / -repeat intact because we only touch
  // the background-image property. See
  // Copper/Engineering/Spikes/CSS background images as replaceable — 2026-05-12.md
  // section 2.1. Passing an empty src clears the inline override, which
  // restores the customer's stylesheet-driven background for view-toggle.
  function replaceBackgroundImageSrc(element, src) {
    if (!element || !element.style) return;
    if (!src) {
      try {
        element.style.removeProperty('background-image');
      } catch (_) {
        element.style.backgroundImage = '';
      }
      return;
    }
    // Escape characters that would break out of the url("...") quoting (backslash
    // and double-quote). Spaces / parens / unicode survive a double-quoted url()
    // unchanged, so we don't need full encodeURI.
    const escaped = String(src).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
    try {
      element.style.setProperty('background-image', 'url("' + escaped + '")', 'important');
    } catch (_) {
      element.style.backgroundImage = 'url("' + escaped + '")';
    }
  }

  // V1 predicate for CSS-background-image replaceability. Returns the bare
  // URL when getComputedStyle(el).backgroundImage is a SINGLE url("…") token,
  // else null. The strictness here is the V1 cut: anything with commas
  // (multi-background, gradient overlay) or var()/image-set wrappers falls
  // out of the predicate so the reviewer's click drops into the page-level
  // comment-pin path instead of erroring. See section 4 of the spike for
  // each cut.
  function cssBackgroundImageUrl(element, win) {
    if (!element || isCopperNode(element)) return null;
    if (!element.style || typeof element.style.setProperty !== 'function') return null;
    const view = win || (element.ownerDocument && element.ownerDocument.defaultView) || window;
    if (!view || typeof view.getComputedStyle !== 'function') return null;
    const rect = element.getBoundingClientRect && element.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    let computed = null;
    try {
      computed = view.getComputedStyle(element);
    } catch (_) {
      return null;
    }
    if (!computed) return null;
    if (computed.display === 'none') return null;
    const bg = computed.backgroundImage;
    if (!bg || bg === 'none') return null;
    // Reject multi-background and CSS-feature wrappers (gradients, var(), image-set()).
    if (bg.indexOf(',') !== -1) return null;
    if (bg.indexOf('gradient(') !== -1) return null;
    if (bg.indexOf('var(') !== -1) return null;
    if (bg.indexOf('image-set(') !== -1) return null;
    const match = /^url\\(["']?(.+?)["']?\\)$/.exec(bg);
    if (!match) return null;
    const url = (match[1] || '').trim();
    return url || null;
  }

  // V1 of inline-SVG replacement. The reviewer clicks an icon-shaped SVG and
  // uploads an image; we swap the entire <svg> node for an <img> at the same
  // DOM position, preserving the bounding rect via inline width/height so the
  // surrounding layout doesn't reflow. The new <img> then flows through every
  // existing photo-patch pathway (apply-on-load, view-toggle, etc.) — from
  // here on it's just an <img>. See [[SVG as replaceable image — 2026-05-11]].
  function isReplaceableSvg(element) {
    if (!element || isCopperNode(element)) return false;
    const svg = element.tagName && element.tagName.toLowerCase() === 'svg'
      ? element
      : (element.closest && element.closest('svg'));
    if (!svg) return false;
    // Refuse nested SVGs — only the outermost inline SVG is replaceable, so a
    // click anywhere inside resolves to the same target.
    if (svg.parentElement && svg.parentElement.closest && svg.parentElement.closest('svg')) return false;
    // Logos that ship as <svg><text>BrandName</text></svg> already have a
    // text-edit affordance (the SVG scanner walks <text> nodes in proxy mode,
    // and the snippet's text edit flow handles it indirectly via the <text>
    // descendant). Defer to text editing for those; SVG-as-image targets
    // icon-shaped SVGs only.
    try {
      if (svg.querySelector && svg.querySelector('text')) return false;
    } catch (_) {}
    // SVG sprite references (<svg><use href="#id" /></svg>) ARE replaceable in
    // V1.1 (wrapper-replace strategy). Clicking a single <use> swaps only the
    // wrapping <svg> for an <img>; the underlying <symbol> definition is left
    // untouched. Other <use href="#id"> references on the same page keep
    // rendering the original symbol. See [[SVG sprite reference replacement —
    // 2026-05-12]] for why single-instance / wrapper-replace is the V1 default.
    const rect = svg.getBoundingClientRect && svg.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return false;
    return true;
  }

  function nearestReplaceableSvg(element) {
    if (!element) return null;
    if (element.tagName && element.tagName.toLowerCase() === 'svg') return isReplaceableSvg(element) ? element : null;
    const svg = element.closest && element.closest('svg');
    return svg && isReplaceableSvg(svg) ? svg : null;
  }

  // Wordmark variant: the wrapping SVG carries a <text> descendant so
  // isReplaceableSvg returns false (text-edit takes precedence on direct
  // click). The secondary "Replace whole image" action on the text-edit
  // popover surfaces image-replace on that same SVG. This predicate gates
  // whether to render the secondary footer button — same rules as
  // isReplaceableSvg except we *expect* a <text> descendant. <use> sprite
  // wordmarks still suppress (see [[Inline SVG wordmark replacement —
  // 2026-05-12]] §5.3).
  function isWordmarkSvgReplaceable(svg) {
    if (!svg || isCopperNode(svg)) return false;
    if (!svg.tagName || svg.tagName.toLowerCase() !== 'svg') return false;
    if (svg.parentElement && svg.parentElement.closest && svg.parentElement.closest('svg')) return false;
    try {
      if (svg.querySelector && svg.querySelector('use')) return false;
    } catch (_) {}
    const rect = svg.getBoundingClientRect && svg.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return false;
    return true;
  }

  // V1 of animated-SVG / Lottie detection. When the reviewer is about to
  // replace an animated icon with a static image, the popover surfaces a
  // warning so they don't silently nuke an intentional animation. Three
  // signals, in order of precision:
  //   1. SMIL animation children (animate, animateTransform, etc.) — high
  //      precision; these tags only exist because of animation intent.
  //   2. CSS keyframes via getComputedStyle, gated to non-zero duration so we
  //      don't false-positive on "animation: foo 0s" (the paused/hover-toggle
  //      pattern). Also checks the first child so per-element keyframe
  //      animations on inner shapes are caught.
  //   3. Lottie web-component host (lottie-player / dotlottie-player)
  //      handled separately in onClick — that case doesn't reach this
  //      function because the host element isn't an svg.
  // V1 gap: lottie-web rendered SVG without a lottie-player wrapper. Those
  // animate via per-frame JS-driven transform mutation — no animate child,
  // no CSS keyframe — so all three signals return false and we silently
  // destroy the animation. The cleanest detection (MutationObserver counting
  // descendant mutations per second) is deferred to V1.1; see
  // [[Lottie and animated SVG handling — 2026-05-12]] § 5.2.
  function isAnimatedSvg(svgEl, win) {
    if (!svgEl) return false;
    try {
      if (svgEl.querySelector && svgEl.querySelector('animate, animateTransform, animateMotion, set')) {
        return true;
      }
    } catch (_) {}
    const view = win || (svgEl.ownerDocument && svgEl.ownerDocument.defaultView) || (typeof window !== 'undefined' ? window : null);
    if (!view || typeof view.getComputedStyle !== 'function') return false;
    function elementHasCssAnimation(el) {
      try {
        const style = view.getComputedStyle(el);
        if (!style) return false;
        const name = style.animationName;
        const duration = style.animationDuration;
        if (!name || name === 'none') return false;
        if (!duration || duration === '0s' || duration === '0ms') return false;
        return true;
      } catch (_) {
        return false;
      }
    }
    if (elementHasCssAnimation(svgEl)) return true;
    try {
      const firstChild = svgEl.querySelector && svgEl.querySelector('*');
      if (firstChild && elementHasCssAnimation(firstChild)) return true;
    } catch (_) {}
    return false;
  }

  // lottie-player / dotlottie-player custom-element hosts. The rendered SVG
  // often lives inside a closed shadow root, so we never see the inner svg
  // as a click target — the click retargets to the host element. Treat the
  // host as image-replaceable directly: getBoundingClientRect drives the
  // resulting img's width/height, and the host element is swapped out
  // wholesale on save (no SVG-style attribute copy needed because the host
  // doesn't expose viewBox / class semantics we can carry over).
  function isLottiePlayerHost(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return tag === 'lottie-player' || tag === 'dotlottie-player';
  }

  // Mirror of replaceSvgWithImage, but the source is a custom element (the
  // Lottie host) rather than an svg. We key the replacement img's size off
  // getBoundingClientRect because the host doesn't expose viewBox.
  function replaceHostWithImage(hostEl, src) {
    if (!hostEl || !hostEl.parentNode) return null;
    const doc = hostEl.ownerDocument || document;
    const rect = hostEl.getBoundingClientRect && hostEl.getBoundingClientRect();
    const view = (doc.defaultView || (typeof window !== 'undefined' ? window : null));
    const computedStyle = view && view.getComputedStyle ? view.getComputedStyle(hostEl) : null;
    const cssWidth = hostEl.getAttribute('width') || (rect && rect.width) || 0;
    const cssHeight = hostEl.getAttribute('height') || (rect && rect.height) || 0;
    const img = doc.createElement('img');
    img.setAttribute('src', src);
    const cls = hostEl.getAttribute('class');
    if (cls) img.setAttribute('class', cls);
    if (cssWidth) img.style.width = (typeof cssWidth === 'number' ? cssWidth + 'px' : cssWidth);
    if (cssHeight) img.style.height = (typeof cssHeight === 'number' ? cssHeight + 'px' : cssHeight);
    img.style.objectFit = 'contain';
    if (computedStyle) {
      img.style.display = computedStyle.display === 'inline' ? 'inline-block' : (computedStyle.display || '');
      if (computedStyle.verticalAlign) img.style.verticalAlign = computedStyle.verticalAlign;
    }
    const ariaLabel = hostEl.getAttribute('aria-label');
    if (ariaLabel) img.setAttribute('alt', ariaLabel);
    hostEl.parentNode.replaceChild(img, hostEl);
    return img;
  }

  function replaceSvgWithImage(svgEl, src) {
    if (!svgEl || !svgEl.parentNode) return null;
    const doc = svgEl.ownerDocument || document;
    const rect = svgEl.getBoundingClientRect && svgEl.getBoundingClientRect();
    const computedStyle = (doc.defaultView || window).getComputedStyle
      ? (doc.defaultView || window).getComputedStyle(svgEl)
      : null;
    const cssWidth = svgEl.getAttribute('width') || (rect && rect.width) || 0;
    const cssHeight = svgEl.getAttribute('height') || (rect && rect.height) || 0;
    const img = doc.createElement('img');
    img.setAttribute('src', src);
    // Carry author-supplied sizing class so any CSS that targeted the SVG by
    // class still applies (e.g. .icon-corporate { width: 64px }).
    const cls = svgEl.getAttribute('class');
    if (cls) img.setAttribute('class', cls);
    // Inline width/height as a belt-and-braces fallback for sites where the
    // SVG was sized by attribute, not CSS.
    if (cssWidth) img.style.width = (typeof cssWidth === 'number' ? cssWidth + 'px' : cssWidth);
    if (cssHeight) img.style.height = (typeof cssHeight === 'number' ? cssHeight + 'px' : cssHeight);
    // object-fit:contain letterboxes a tall portrait into a square slot
    // instead of cropping or overflowing. Reviewer can refine later with the
    // fitMode toggle (already supported by CopperPhotoPatch).
    img.style.objectFit = 'contain';
    if (computedStyle) {
      img.style.display = computedStyle.display === 'inline' ? 'inline-block' : (computedStyle.display || '');
      if (computedStyle.verticalAlign) img.style.verticalAlign = computedStyle.verticalAlign;
    }
    // Preserve accessibility metadata when the SVG had a label or <title>.
    const ariaLabel = svgEl.getAttribute('aria-label');
    if (ariaLabel) {
      img.setAttribute('alt', ariaLabel);
    } else {
      try {
        const title = svgEl.querySelector && svgEl.querySelector('title');
        if (title && title.textContent) img.setAttribute('alt', title.textContent);
      } catch (_) {}
    }
    svgEl.parentNode.replaceChild(img, svgEl);
    return img;
  }

  // Opens the image-replace popover anchored on an SVG and wires submit to
  // replaceSvgWithImage + the standard image_patch capture event. Shared by:
  // (a) onClick when the click target is a replaceable icon SVG, and
  // (b) the secondary "Replace whole image" action on the text-edit popover
  //     for SVG <text> wordmarks. See [[Inline SVG wordmark replacement —
  //     2026-05-12]]. Fingerprint / hints / targetId captured BEFORE the swap
  //     so apply-on-load can re-find the original SVG against the customer's
  //     fresh DOM.
  function openSvgImageReplacePopover(svgEl, showBrowseSwitch) {
    if (!svgEl) return;
    const svgTargetId = domPath(svgEl);
    const svgFingerprint = fingerprint(svgEl);
    const svgHints = targetHints(svgEl);
    // Detect SVG-native (<animate>) or CSS-keyframe animation. When set, we
    // mark the hints so apps/cli emits the 'replaced-animated-svg' brake-tap
    // with the lose-the-animation framing, and show a warning banner in the
    // popover so the reviewer can think twice before swapping. They can
    // still proceed — reviewer intent for "swap this animation for a still
    // image" is valid; see [[Lottie and animated SVG handling — 2026-05-12]] § 4.
    const svgIsAnimated = isAnimatedSvg(svgEl, svgEl.ownerDocument && svgEl.ownerDocument.defaultView || window);
    if (svgIsAnimated) svgHints.replacedAnimatedSvg = true;
    showEditPopover({
      variant: 'image',
      anchor: svgEl,
      initialValue: '',
      originalValue: '',
      warningBanner: svgIsAnimated ? 'Heads up: this icon is animated. Replacing it with an image will lose the animation.' : '',
      showBrowseSwitch: Boolean(showBrowseSwitch),
      onUpload: uploadSnippetAsset,
      onSubmit: function(nextSrc) {
        const trimmed = (nextSrc || '').trim();
        if (!trimmed) return;
        const replacement = replaceSvgWithImage(svgEl, trimmed);
        if (!replacement) return;
        rememberImagePatch(replacement, '', trimmed);
        if (viewMode !== 'edited') setViewMode('edited');
        unsentChangeCount += 1;
        updateCount();
        const svgFileName = trimmed.split('/').pop() || 'replacement-image';
        recordPhotoLogEntry(svgTargetId, '', trimmed, svgFileName);
        postEvent({ type: 'image_patch', url: location.href, targetId: svgTargetId, fingerprint: svgFingerprint, payload: { src: trimmed, previousSrc: '', fileName: svgFileName, hints: svgHints } });
        captureScreenshotForPatch('image', svgTargetId, svgFingerprint, location.href);
      }
    });
  }

  // V1 of icon-font replacement (A2). Same shape as SVG-as-image V1: the
  // reviewer clicks a Font Awesome / Material Icons / Glyphicons / Bootstrap
  // Icons / etc. element and uploads an image; we swap the entire <i> /
  // <span> for an <img> at the same DOM position. Detection is a class-prefix
  // allowlist with a computed font-family fallback. The source element is an
  // <i> or <span> (not an <svg>), so it gets its own replaceIconFontWithImage
  // helper. See [[Icon fonts as replaceable — 2026-05-12]].
  // Class-prefix allowlist for the common icon-font families. Matched
  // case-insensitively against each class token: a token qualifies if it
  // starts with one of the prefixes OR equals one of the exact-match classes
  // ('material-icons' uses ligatures and is matched exactly).
  const ICON_FONT_CLASS_PREFIXES = [
    'fa-', 'glyphicon-', 'material-symbols-', 'bi-', 'ti-', 'feather-', 'lni-'
  ];
  const ICON_FONT_CLASS_EXACT = [
    'fas', 'far', 'fab', 'fal', 'fad', 'material-icons'
  ];
  // Computed font-family fallback for sites that imported an icon font under
  // a custom class name. Matched as a case-insensitive substring against
  // window.getComputedStyle(el).fontFamily (a comma-separated stack).
  const ICON_FONT_FAMILY_PATTERNS = [
    'font awesome', 'fontawesome', 'glyphicons halflings', 'material icons',
    'material symbols', 'bootstrap-icons', 'tabler-icons'
  ];

  function matchIconFontClass(element) {
    const list = element.classList;
    if (!list || !list.length) return '';
    for (let i = 0; i < list.length; i += 1) {
      const token = (list[i] || '').toLowerCase();
      if (!token) continue;
      for (let p = 0; p < ICON_FONT_CLASS_PREFIXES.length; p += 1) {
        if (token.indexOf(ICON_FONT_CLASS_PREFIXES[p]) === 0) return token;
      }
      for (let e = 0; e < ICON_FONT_CLASS_EXACT.length; e += 1) {
        if (token === ICON_FONT_CLASS_EXACT[e]) return token;
      }
    }
    return '';
  }

  function matchIconFontFamily(element, win) {
    const w = win || (element.ownerDocument && element.ownerDocument.defaultView) || window;
    if (!w || !w.getComputedStyle) return '';
    let family = '';
    try {
      family = (w.getComputedStyle(element).fontFamily || '').toLowerCase();
    } catch (_) { return ''; }
    if (!family) return '';
    for (let i = 0; i < ICON_FONT_FAMILY_PATTERNS.length; i += 1) {
      if (family.indexOf(ICON_FONT_FAMILY_PATTERNS[i]) !== -1) {
        return ICON_FONT_FAMILY_PATTERNS[i];
      }
    }
    return '';
  }

  function isReplaceableIconFont(element, win) {
    if (!element || isCopperNode(element)) return false;
    if (!element.tagName) return false;
    // Refuse SVG inners — they have their own replacement path.
    if (element.tagName.toLowerCase() === 'svg') return false;
    if (element.closest && element.closest('svg')) return false;
    const classMatch = matchIconFontClass(element);
    const familyMatch = classMatch ? '' : matchIconFontFamily(element, win);
    if (!classMatch && !familyMatch) return false;
    // Class allowlist wins over the editable-text check: Material Icons
    // ligature spans (<span class="material-icons">person</span>) have real
    // textContent ("person") that passes isEditableText, but the glyph-
    // rendering ligature semantics mean reviewers want to swap them as an
    // icon, not edit them as text. When only the computed font-family
    // fallback matched (no class), defer to text-edit so a hand-authored
    // <p style="font-family:Arial">Body copy</p> doesn't get swallowed.
    if (!classMatch && isEditableText(element)) return false;
    // Non-zero bounding rect: rejects display:none / unused-class matches
    // (theme stylesheets ship dozens of icon classes the page doesn't render).
    const rect = element.getBoundingClientRect && element.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return false;
    return true;
  }

  function describeIconFontFamily(element, win) {
    const classMatch = matchIconFontClass(element);
    if (classMatch) return classMatch;
    return matchIconFontFamily(element, win);
  }

  function replaceIconFontWithImage(iconEl, src) {
    if (!iconEl || !iconEl.parentNode) return null;
    const doc = iconEl.ownerDocument || document;
    const win = doc.defaultView || window;
    const rect = iconEl.getBoundingClientRect && iconEl.getBoundingClientRect();
    const computedStyle = win.getComputedStyle ? win.getComputedStyle(iconEl) : null;
    const cssWidth = (rect && rect.width) || 0;
    const cssHeight = (rect && rect.height) || 0;
    const img = doc.createElement('img');
    img.setAttribute('src', src);
    // Copy class list verbatim so sizing CSS (e.g. .card i.fa { ... }) keeps
    // applying in spirit. Per the spike: theme-side selectors targeting the
    // tag stop matching (the rule references <i>/<span>, not <img>), but
    // class-based sizing still works.
    const cls = iconEl.getAttribute('class');
    if (cls) img.setAttribute('class', cls);
    // Inline width/height from the measured rect so the swap doesn't reflow
    // the surrounding layout.
    if (cssWidth) img.style.width = cssWidth + 'px';
    if (cssHeight) img.style.height = cssHeight + 'px';
    img.style.objectFit = 'contain';
    if (computedStyle) {
      // Icon-font wrappers are almost always inline; flip to inline-block so
      // width/height take effect (same trick replaceSvgWithImage uses).
      img.style.display = computedStyle.display === 'inline' ? 'inline-block' : (computedStyle.display || '');
      if (computedStyle.verticalAlign) img.style.verticalAlign = computedStyle.verticalAlign;
    }
    const ariaLabel = iconEl.getAttribute('aria-label');
    if (ariaLabel) img.setAttribute('alt', ariaLabel);
    iconEl.parentNode.replaceChild(img, iconEl);
    return img;
  }

  function setStatus(message) {
    if (!root) return;
    const status = root.querySelector('[data-jetti-status]');
    if (!status) return;
    if (!message) {
      status.textContent = '';
      status.classList.remove('is-visible');
      return;
    }
    status.textContent = message;
    status.classList.add('is-visible');
  }

  function bindToolbar() {
    if (!root || root.__copperBound) return;
    root.__copperBound = true;
    root.addEventListener('click', (event) => {
      const modeButton = event.target && event.target.closest ? event.target.closest('button[data-jetti-mode]') : null;
      if (modeButton) {
        const next = modeButton.getAttribute('data-jetti-mode') || 'edit';
        if (next === 'browse' || next === 'edit' || next === 'comment') {
          mode = next;
          setActiveModeButton();
          // Paint iframe overlays in edit/comment, strip them in browse so
          // the reviewer can actually interact with the YouTube/Calendly
          // embed. See [[Iframe embed replacement — 2026-05-12]] § 2.3.
          try { paintIframeOverlays(); } catch (_) {}
          postEvent({ type: 'heartbeat', url: location.href, payload: heartbeatPayload() });
          // Mobile-preview embed runs the proxy v2 comment-pin runtime in
          // its own context — without this postMessage hop the outer
          // snippet's Browse/Comment tabs would visually update but the
          // runtime inside the embed iframe stays in its default mode and
          // every click in the phone drops a pin regardless. See
          // [[Mobile preview toggle V2 — snippet mode — 2026-05-19]].
          syncModeToMobileEmbed(next);
        }
        return;
      }
      const viewToggleBtn = event.target && event.target.closest ? event.target.closest('[data-jetti-action="view-toggle"]') : null;
      if (viewToggleBtn) {
        event.preventDefault();
        setViewMode(viewMode === 'edited' ? 'original' : 'edited');
        return;
      }
      const metaBtn = event.target && event.target.closest ? event.target.closest('[data-jetti-action="open-meta"]') : null;
      if (metaBtn) {
        event.preventDefault();
        showMetaModal();
        return;
      }
      const mobilePreviewBtn = event.target && event.target.closest ? event.target.closest('[data-jetti-action="mobile-preview"]') : null;
      if (mobilePreviewBtn) {
        event.preventDefault();
        openMobilePreview();
        return;
      }
      const sendButton = event.target && event.target.closest ? event.target.closest('button[data-jetti-action="send"]') : null;
      if (sendButton) {
        showSendConfirmModal();
        return;
      }
    });
  }

  // Reviewer-friendly upgrade copy mirrors REPEAT_HANDOFF_UPGRADE_REVIEWER_MESSAGE
  // in src/client/App.tsx. Reviewer is not the buyer; the developer/session
  // owner is. The owner dashboard polls session.handoffGate and surfaces the
  // upgrade ask on their side, so we don't try to do checkout from inside the
  // snippet (which lives on the customer's origin).
  const REPEAT_HANDOFF_REVIEWER_MESSAGE = 'Your review is saved. Ask the developer to upgrade Jetti for repeat handoffs.';
  const REVIEW_ENDED_MESSAGE = 'This review was ended by the developer.';

  let activeSendConfirmModal = null;

  function getCreatorEmailLabel() {
    const raw = session && session.creatorEmail ? String(session.creatorEmail).trim() : '';
    return raw || 'your developer';
  }

  function buildSendConfirmStatRow(textCount, photoCount, commentCount) {
    const summary = document.createElement('div');
    summary.className = 'jt-send-modal-summary';
    summary.setAttribute('aria-label', 'Edits in this handoff');
    const stats = [
      { value: textCount, label: 'Copy edits' },
      { value: photoCount, label: 'Photos' },
      { value: commentCount, label: 'Comments' }
    ];
    stats.forEach(function(stat) {
      const cell = document.createElement('div');
      cell.className = 'jt-send-modal-stat';
      const value = document.createElement('strong');
      value.textContent = String(stat.value);
      const label = document.createElement('span');
      label.textContent = stat.label;
      cell.appendChild(value);
      cell.appendChild(label);
      summary.appendChild(cell);
    });
    return summary;
  }

  function buildSendConfirmDetailGroup(label, entries, renderItem) {
    if (!entries.length) return null;
    const section = document.createElement('section');
    section.className = 'jt-send-modal-group';
    const header = document.createElement('header');
    header.className = 'jt-send-modal-group-header';
    const labelEl = document.createElement('span');
    labelEl.textContent = label;
    const countEl = document.createElement('em');
    countEl.textContent = String(entries.length);
    header.appendChild(labelEl);
    header.appendChild(countEl);
    const list = document.createElement('ul');
    list.className = 'jt-send-modal-group-list';
    entries.forEach(function(entry) {
      const item = document.createElement('li');
      item.className = 'jt-send-modal-item';
      renderItem(item, entry);
      list.appendChild(item);
    });
    section.appendChild(header);
    section.appendChild(list);
    return section;
  }

  function appendPageTag(item, pageUrl) {
    const meta = document.createElement('div');
    meta.className = 'jt-send-modal-item-meta';
    const pageTag = document.createElement('span');
    pageTag.className = 'jt-send-modal-page-tag';
    pageTag.textContent = shortPathFromUrl(pageUrl);
    meta.appendChild(pageTag);
    item.appendChild(meta);
  }

  function showSendConfirmModal() {
    if (isSending || hasSent) return;
    if (activeSendConfirmModal) return;
    const textEntries = Object.keys(sessionPatchLog.text).map(function(id) { return sessionPatchLog.text[id]; });
    const photoEntries = Object.keys(sessionPatchLog.photos).map(function(id) { return sessionPatchLog.photos[id]; });
    const commentEntries = sessionPatchLog.comments.slice();
    const textCount = textEntries.length;
    const photoCount = photoEntries.length;
    const commentCount = commentEntries.length;
    const totalCount = textCount + photoCount + commentCount;

    const backdrop = document.createElement('div');
    backdrop.className = 'jt-send-modal-backdrop';
    // Mark as snippet chrome so onClick's isCopperNode check returns true for
    // clicks inside the modal. Without this the modal lives outside the root
    // (inserted as a sibling) so Comment-mode clicks on its text or buttons
    // would open a comment popover ON the modal instead of letting the modal's
    // own button handlers run.
    backdrop.setAttribute('data-copper-snippet', 'true');

    const modal = document.createElement('section');
    modal.className = 'jt-send-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Send handoff to developer');

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'jt-send-modal-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';

    const header = document.createElement('header');
    header.className = 'jt-send-modal-header';
    const headerText = document.createElement('div');
    const headline = document.createElement('h2');
    headline.textContent = 'Send and finish your review?';
    const subtitle = document.createElement('p');
    subtitle.appendChild(document.createTextNode('This wraps up your review session. We’ll email '));
    const recipient = document.createElement('strong');
    recipient.textContent = getCreatorEmailLabel();
    subtitle.appendChild(recipient);
    subtitle.appendChild(document.createTextNode(' every edit, photo, and comment below.'));
    headerText.appendChild(headline);
    headerText.appendChild(subtitle);
    header.appendChild(headerText);

    modal.appendChild(closeBtn);
    modal.appendChild(header);
    modal.appendChild(buildSendConfirmStatRow(textCount, photoCount, commentCount));

    if (totalCount === 0) {
      const note = document.createElement('p');
      note.className = 'jt-send-modal-note';
      note.textContent = 'No edits yet — sending will hand off an empty review.';
      modal.appendChild(note);
    } else {
      const details = document.createElement('div');
      details.className = 'jt-send-modal-details';
      details.setAttribute('aria-label', "Everything you're sending");

      const textGroup = buildSendConfirmDetailGroup('Copy edits', textEntries, function(item, entry) {
        const body = document.createElement('div');
        body.className = 'jt-send-modal-item-body';
        const fromSpan = document.createElement('span');
        fromSpan.className = 'jt-send-modal-item-from';
        fromSpan.textContent = truncateForSummary(entry.originalValue, 80);
        const arrow = document.createElement('span');
        arrow.className = 'jt-send-modal-item-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '→';
        const toSpan = document.createElement('span');
        toSpan.className = 'jt-send-modal-item-to';
        toSpan.textContent = truncateForSummary(entry.newValue, 80);
        body.appendChild(fromSpan);
        body.appendChild(arrow);
        body.appendChild(toSpan);
        item.appendChild(body);
        appendPageTag(item, entry.pageUrl);
      });
      if (textGroup) details.appendChild(textGroup);

      const photoGroup = buildSendConfirmDetailGroup('Photo replacements', photoEntries, function(item, entry) {
        const body = document.createElement('div');
        body.className = 'jt-send-modal-item-body';
        if (entry.assetUrl) {
          const thumb = document.createElement('img');
          thumb.className = 'jt-send-modal-item-thumb';
          thumb.src = entry.assetUrl;
          thumb.alt = '';
          thumb.loading = 'lazy';
          body.appendChild(thumb);
        } else {
          const thumbFallback = document.createElement('span');
          thumbFallback.className = 'jt-send-modal-item-thumb jt-send-modal-item-thumb-fallback';
          thumbFallback.setAttribute('aria-hidden', 'true');
          thumbFallback.textContent = '📷';
          body.appendChild(thumbFallback);
        }
        const label = document.createElement('span');
        label.className = 'jt-send-modal-item-to';
        label.textContent = 'Replaced with ' + (entry.fileName || 'new image');
        body.appendChild(label);
        item.appendChild(body);
        appendPageTag(item, entry.pageUrl);
      });
      if (photoGroup) details.appendChild(photoGroup);

      const commentGroup = buildSendConfirmDetailGroup('Comments', commentEntries, function(item, entry) {
        const body = document.createElement('div');
        body.className = 'jt-send-modal-item-body';
        const text = document.createElement('span');
        text.className = 'jt-send-modal-item-comment';
        text.textContent = '“' + truncateForSummary(entry.body, 90) + '”';
        body.appendChild(text);
        item.appendChild(body);
        appendPageTag(item, entry.pageUrl);
      });
      if (commentGroup) details.appendChild(commentGroup);

      modal.appendChild(details);
    }

    const status = document.createElement('p');
    status.className = 'jt-send-modal-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    const actions = document.createElement('div');
    actions.className = 'jt-send-modal-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'jt-send-modal-cancel';
    cancelBtn.textContent = 'Cancel';
    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'jt-send-modal-primary';
    sendBtn.textContent = 'Send';
    actions.appendChild(cancelBtn);
    actions.appendChild(sendBtn);

    modal.appendChild(status);
    modal.appendChild(actions);

    function teardown() {
      if (!activeSendConfirmModal) return;
      activeSendConfirmModal = null;
      try { backdrop.parentNode && backdrop.parentNode.removeChild(backdrop); } catch (_) {}
    }

    function showSentPhase() {
      header.innerHTML = '';
      const sentHeadline = document.createElement('h2');
      sentHeadline.textContent = "Review sent — you're done";
      const sentBody = document.createElement('p');
      sentBody.appendChild(document.createTextNode(getCreatorEmailLabel() + ' just got an email with everything you reviewed. You can close this tab — they’ll take it from here.'));
      header.appendChild(sentHeadline);
      header.appendChild(sentBody);
      modal.classList.add('is-sent');
      const detailsEl = modal.querySelector('.jt-send-modal-details');
      const summaryEl = modal.querySelector('.jt-send-modal-summary');
      const noteEl = modal.querySelector('.jt-send-modal-note');
      if (detailsEl) detailsEl.remove();
      if (summaryEl) summaryEl.remove();
      if (noteEl) noteEl.remove();
      actions.innerHTML = '';
      status.textContent = '';
      // Confetti burst — the gallery's signature delight moment for the
      // handoff send. Self-cleans when the modal tears down at +1800ms.
      // innerHTML is safe here: buildConfettiBurstHtml is a static template
      // built from local constants, no user input.
      try {
        const burstWrap = document.createElement('div');
        burstWrap.innerHTML = buildConfettiBurstHtml();
        const burstEl = burstWrap.firstChild;
        if (burstEl && modal && typeof modal.appendChild === 'function') {
          modal.appendChild(burstEl);
        }
      } catch (_) { /* confetti is decorative; never block the sent phase */ }
      window.setTimeout(teardown, 1800);
    }

    closeBtn.addEventListener('click', function() {
      if (isSending) return;
      teardown();
    });
    cancelBtn.addEventListener('click', function() {
      if (isSending) return;
      teardown();
    });
    backdrop.addEventListener('click', function(event) {
      if (event.target !== backdrop) return;
      if (isSending) return;
      teardown();
    });
    sendBtn.addEventListener('click', function() {
      if (isSending) return;
      cancelBtn.setAttribute('disabled', 'disabled');
      sendBtn.setAttribute('disabled', 'disabled');
      // Hard-coded HTML: pawSpinnerHtml is a static SVG template, no user input.
      sendBtn.innerHTML = pawSpinnerHtml() + '<span>Sending…</span>';
      status.textContent = '';
      sendToDeveloper().then(function(result) {
        if (result && result.ok) {
          showSentPhase();
          return;
        }
        cancelBtn.removeAttribute('disabled');
        sendBtn.removeAttribute('disabled');
        sendBtn.textContent = 'Send';
        status.textContent = (result && result.message) || 'Send failed. Try again.';
      });
    });

    backdrop.appendChild(modal);
    if (root && root.parentNode) {
      root.parentNode.insertBefore(backdrop, root);
    } else {
      document.documentElement.appendChild(backdrop);
    }
    activeSendConfirmModal = { backdrop: backdrop };
  }

  // ---- Page-metadata modal (V1) ----
  //
  // Opens a modal listing the current page's <title>, <meta name="description">,
  // <meta property="og:title">, and <meta property="og:image"> as editable
  // fields. The reviewer has no way to click these directly because they
  // live in <head>, not <body>. Saving:
  //   1. mutates the DOM so the title flips immediately and persisted
  //      patches re-apply across reloads (applyPersistedPatches branch).
  //   2. posts one text_patch per changed text field with a synthetic
  //      targetId === target ('meta:title' / 'meta:description' / 'meta:og:title').
  //   3. for og:image, fires an image_patch (the field uses the existing
  //      image-replace popover for asset upload; the patch lands in the
  //      photo bag with a 'meta:og:image' selector-hint marker).
  // Original values are cached the first time we open the modal so the
  // view-toggle can restore them.
  //
  // See Copper/Engineering/Spikes/Page metadata editing — 2026-05-12.md.
  let activeMetaModal = null;

  function readCurrentMetadata() {
    var titleEl = document.querySelector('title');
    var descEl = document.querySelector('meta[name="description"], meta[name=\\'description\\']');
    var ogTitleEl = document.querySelector('meta[property="og:title"], meta[property=\\'og:title\\']');
    var ogImageEl = document.querySelector('meta[property="og:image"], meta[property=\\'og:image\\']');
    return {
      'meta:title': (document.title || (titleEl && titleEl.textContent) || '').trim(),
      'meta:description': (descEl && descEl.getAttribute('content')) || '',
      'meta:og:title': (ogTitleEl && ogTitleEl.getAttribute('content')) || '',
      'meta:og:image': (ogImageEl && ogImageEl.getAttribute('content')) || ''
    };
  }

  // Snapshot the current <head> state into originalMetadata the first time
  // the reviewer opens the modal. Subsequent opens read the live DOM (so
  // they see their own pending edits), but \`previousText\` on the wire and
  // the view-toggle restore both pull from the snapshot.
  function captureOriginalMetadataIfNeeded() {
    if (Object.keys(originalMetadata).length > 0) return;
    var current = readCurrentMetadata();
    var keys = ['meta:title', 'meta:description', 'meta:og:title', 'meta:og:image'];
    for (var i = 0; i < keys.length; i += 1) {
      originalMetadata[keys[i]] = current[keys[i]];
    }
  }

  // Upsert a <meta> tag's \`content\`. Creates the tag at the end of <head>
  // when it doesn't already exist (sites that don't ship an og:image yet
  // can have one added by the snippet save). Matches the spike § 4.3.
  function upsertMetaTag(selector, attrName, attrValue, content) {
    var el = document.querySelector(selector);
    if (!el) {
      el = document.createElement('meta');
      el.setAttribute(attrName, attrValue);
      try {
        (document.head || document.getElementsByTagName('head')[0]).appendChild(el);
      } catch (_) {
        // No <head> — vanishingly rare; the patch still posts.
      }
    }
    el.setAttribute('content', content);
    return el;
  }

  function applyMetadataChangeToDom(target, newValue) {
    if (target === 'meta:title') {
      try { document.title = newValue; } catch (_) {}
      return;
    }
    if (target === 'meta:description') {
      upsertMetaTag('meta[name="description"]', 'name', 'description', newValue);
      return;
    }
    if (target === 'meta:og:title') {
      upsertMetaTag('meta[property="og:title"]', 'property', 'og:title', newValue);
      return;
    }
    if (target === 'meta:og:image') {
      upsertMetaTag('meta[property="og:image"]', 'property', 'og:image', newValue);
      return;
    }
  }

  function markMetadataEditedFlag() {
    var anyEdits = false;
    var keys = Object.keys(unsentMetadataChanges);
    for (var i = 0; i < keys.length; i += 1) {
      if (unsentMetadataChanges[keys[i]]) { anyEdits = true; break; }
    }
    try {
      if (anyEdits) {
        document.body && document.body.setAttribute('data-jetti-edited-meta', 'true');
      } else {
        document.body && document.body.removeAttribute('data-jetti-edited-meta');
      }
    } catch (_) {}
  }

  function recordMetadataEdit(target, previousValue, newValue) {
    if (previousValue === newValue) return false;
    var alreadyCounted = Boolean(unsentMetadataChanges[target]);
    unsentMetadataChanges[target] = { previousValue: previousValue, newValue: newValue };
    markMetadataEditedFlag();
    if (!alreadyCounted) {
      unsentChangeCount += 1;
      updateCount();
    }
    var logKey = target;
    sessionPatchLog.text[logKey] = {
      pageUrl: location.href,
      originalValue: previousValue || '',
      newValue: newValue || '',
      vibe: '',
      target: target
    };
    return true;
  }

  function dispatchMetadataPatch(target, previousValue, newValue) {
    // og:image rides the image_patch event so the existing asset pipeline
    // (uploadSnippetAsset -> resolved URL) is reused. Text fields ride
    // text_patch. Both shapes carry hints.tag='meta' + hints.target=<target>
    // so the capture layer can persist target onto the stored patch
    // (text) or surface the marker via selectorHints (image), and the
    // apply CLI routes off either.
    var hints = { tag: 'meta', target: target, domPath: target };
    if (target === 'meta:og:image') {
      var imageFileName = (newValue && String(newValue).split('/').pop()) || 'og-image';
      // Reuse the photo log so the send-confirm modal lists the og:image
      // change alongside other photo swaps — the reviewer expects images
      // to be in the photos section.
      sessionPatchLog.photos[target] = {
        pageUrl: location.href,
        originalValue: previousValue || '',
        newValue: newValue || '',
        fileName: imageFileName,
        assetUrl: newValue || ''
      };
      // We already counted this on recordMetadataEdit's first call; the
      // text-log line we wrote there is now stale, so reclaim it.
      try { delete sessionPatchLog.text[target]; } catch (_) {}
      postEvent({
        type: 'image_patch',
        url: location.href,
        targetId: target,
        fingerprint: target,
        payload: {
          src: newValue,
          previousSrc: previousValue || '',
          fileName: imageFileName,
          hints: hints
        }
      });
      return;
    }
    postEvent({
      type: 'text_patch',
      url: location.href,
      targetId: target,
      fingerprint: target,
      payload: {
        text: newValue,
        previousText: previousValue || '',
        hints: hints
      }
    });
  }

  function clearMetaModal() {
    if (!activeMetaModal) return;
    var backdrop = activeMetaModal.backdrop;
    if (backdrop && backdrop.parentNode) {
      try { backdrop.parentNode.removeChild(backdrop); } catch (_) {}
    }
    activeMetaModal = null;
  }

  function showMetaModal() {
    if (isSending || hasSent) return;
    if (activeMetaModal) return;
    captureOriginalMetadataIfNeeded();
    var current = readCurrentMetadata();
    var path = shortPathFromUrl(location.href);

    var backdrop = document.createElement('div');
    backdrop.className = 'jt-send-modal-backdrop';
    // Snippet chrome marker so the global onClick capture-phase handler
    // bails out of comment-popover handling for clicks inside the modal.
    // Matches the same fix applied to .jt-send-modal-backdrop.
    backdrop.setAttribute('data-copper-snippet', 'true');

    var modal = document.createElement('section');
    modal.className = 'jt-send-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Edit page metadata');
    modal.setAttribute('data-jetti-meta-modal', 'true');

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'jt-send-modal-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';

    var header = document.createElement('header');
    header.className = 'jt-send-modal-header';
    var headerText = document.createElement('div');
    var headline = document.createElement('h2');
    headline.textContent = 'Edit page metadata';
    var subtitle = document.createElement('p');
    subtitle.appendChild(document.createTextNode('Changes to '));
    var pathStrong = document.createElement('strong');
    pathStrong.textContent = path;
    subtitle.appendChild(pathStrong);
    subtitle.appendChild(document.createTextNode(' — affect search and social previews, not the page body.'));
    headerText.appendChild(headline);
    headerText.appendChild(subtitle);
    header.appendChild(headerText);

    var fields = document.createElement('div');
    fields.className = 'jt-meta-modal';

    // Field 1 — <title>
    var titleField = document.createElement('div');
    titleField.className = 'jt-meta-field';
    var titleLabel = document.createElement('label');
    titleLabel.className = 'jt-meta-field-label';
    titleLabel.textContent = 'Page title';
    var titleHint = document.createElement('p');
    titleHint.className = 'jt-meta-field-hint';
    titleHint.textContent = 'Shows in the browser tab and bookmarks.';
    var titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'jt-meta-field-input';
    titleInput.setAttribute('data-jetti-meta-input', 'meta:title');
    titleInput.value = current['meta:title'];
    titleLabel.setAttribute('for', 'jt-meta-input-title');
    titleInput.id = 'jt-meta-input-title';
    titleField.appendChild(titleLabel);
    titleField.appendChild(titleHint);
    titleField.appendChild(titleInput);

    // Field 2 — <meta name="description">
    var descField = document.createElement('div');
    descField.className = 'jt-meta-field';
    var descLabel = document.createElement('label');
    descLabel.className = 'jt-meta-field-label';
    descLabel.textContent = 'Description';
    var descHint = document.createElement('p');
    descHint.className = 'jt-meta-field-hint';
    descHint.textContent = 'Shows in Google and Bing under the page title. ~155 characters.';
    var descTextarea = document.createElement('textarea');
    descTextarea.className = 'jt-meta-field-textarea';
    descTextarea.rows = 3;
    descTextarea.setAttribute('data-jetti-meta-input', 'meta:description');
    descTextarea.value = current['meta:description'];
    descLabel.setAttribute('for', 'jt-meta-input-description');
    descTextarea.id = 'jt-meta-input-description';
    descField.appendChild(descLabel);
    descField.appendChild(descHint);
    descField.appendChild(descTextarea);

    // Field 3 — <meta property="og:title">
    var ogTitleField = document.createElement('div');
    ogTitleField.className = 'jt-meta-field';
    var ogTitleLabel = document.createElement('label');
    ogTitleLabel.className = 'jt-meta-field-label';
    ogTitleLabel.textContent = 'Social title (og:title)';
    var ogTitleHint = document.createElement('p');
    ogTitleHint.className = 'jt-meta-field-hint';
    ogTitleHint.textContent = 'Shown when the page is shared on Twitter, LinkedIn, iMessage, Slack.';
    var ogTitleInput = document.createElement('input');
    ogTitleInput.type = 'text';
    ogTitleInput.className = 'jt-meta-field-input';
    ogTitleInput.setAttribute('data-jetti-meta-input', 'meta:og:title');
    ogTitleInput.value = current['meta:og:title'];
    ogTitleInput.setAttribute('placeholder', 'Falls back to the page title above when empty.');
    ogTitleLabel.setAttribute('for', 'jt-meta-input-og-title');
    ogTitleInput.id = 'jt-meta-input-og-title';
    ogTitleField.appendChild(ogTitleLabel);
    ogTitleField.appendChild(ogTitleHint);
    ogTitleField.appendChild(ogTitleInput);

    // Field 4 — <meta property="og:image"> with thumbnail + popover trigger.
    var ogImageField = document.createElement('div');
    ogImageField.className = 'jt-meta-field';
    var ogImageLabel = document.createElement('label');
    ogImageLabel.className = 'jt-meta-field-label';
    ogImageLabel.textContent = 'Social image (og:image)';
    var ogImageHint = document.createElement('p');
    ogImageHint.className = 'jt-meta-field-hint';
    ogImageHint.textContent = 'Shown as the share card on Twitter, LinkedIn, iMessage, Slack.';
    var ogImageRow = document.createElement('div');
    ogImageRow.className = 'jt-meta-image-row';
    var ogImageCurrentUrl = current['meta:og:image'];
    var ogImageState = { value: ogImageCurrentUrl };
    var ogImageThumb;
    if (ogImageCurrentUrl) {
      ogImageThumb = document.createElement('img');
      ogImageThumb.className = 'jt-meta-image-thumb';
      ogImageThumb.setAttribute('alt', '');
      ogImageThumb.setAttribute('data-jetti-meta-image-thumb', 'true');
      ogImageThumb.src = ogImageCurrentUrl;
    } else {
      ogImageThumb = document.createElement('span');
      ogImageThumb.className = 'jt-meta-image-thumb jt-meta-image-thumb-fallback';
      ogImageThumb.setAttribute('data-jetti-meta-image-thumb', 'true');
      ogImageThumb.textContent = '(none set)';
    }
    var ogImageMeta = document.createElement('div');
    ogImageMeta.className = 'jt-meta-image-meta';
    var ogImageUrl = document.createElement('span');
    ogImageUrl.className = 'jt-meta-image-url';
    ogImageUrl.setAttribute('data-jetti-meta-image-url', 'true');
    ogImageUrl.textContent = ogImageCurrentUrl || '(no og:image set on this page)';
    var ogImageBtn = document.createElement('button');
    ogImageBtn.type = 'button';
    ogImageBtn.className = 'jt-meta-image-btn';
    ogImageBtn.setAttribute('data-jetti-meta-image-trigger', 'true');
    ogImageBtn.textContent = ogImageCurrentUrl ? 'Replace social image' : 'Upload social image';
    ogImageMeta.appendChild(ogImageUrl);
    ogImageMeta.appendChild(ogImageBtn);
    ogImageRow.appendChild(ogImageThumb);
    ogImageRow.appendChild(ogImageMeta);
    ogImageField.appendChild(ogImageLabel);
    ogImageField.appendChild(ogImageHint);
    ogImageField.appendChild(ogImageRow);

    function refreshOgImagePreview(newUrl) {
      ogImageState.value = newUrl || '';
      ogImageUrl.textContent = newUrl || '(no og:image set on this page)';
      var thumb = ogImageRow.querySelector('[data-jetti-meta-image-thumb]');
      if (thumb && thumb.parentNode) thumb.parentNode.removeChild(thumb);
      var nextThumb;
      if (newUrl) {
        nextThumb = document.createElement('img');
        nextThumb.className = 'jt-meta-image-thumb';
        nextThumb.setAttribute('alt', '');
        nextThumb.setAttribute('data-jetti-meta-image-thumb', 'true');
        nextThumb.src = newUrl;
      } else {
        nextThumb = document.createElement('span');
        nextThumb.className = 'jt-meta-image-thumb jt-meta-image-thumb-fallback';
        nextThumb.setAttribute('data-jetti-meta-image-thumb', 'true');
        nextThumb.textContent = '(none set)';
      }
      ogImageRow.insertBefore(nextThumb, ogImageMeta);
      ogImageBtn.textContent = newUrl ? 'Replace social image' : 'Upload social image';
    }

    ogImageBtn.addEventListener('click', function() {
      // Reuse the existing image-replace popover for asset upload. The
      // popover anchors to the button; on submit we update the field state
      // (the actual DOM mutation + patch dispatch waits for Save).
      showEditPopover({
        variant: 'image',
        anchor: ogImageBtn,
        initialValue: ogImageState.value || '',
        originalValue: originalMetadata['meta:og:image'] || '',
        onUpload: uploadSnippetAsset,
        onSubmit: function(nextSrc) {
          var trimmed = (nextSrc || '').trim();
          if (!trimmed) return;
          refreshOgImagePreview(trimmed);
        }
      });
    });

    fields.appendChild(titleField);
    fields.appendChild(descField);
    fields.appendChild(ogTitleField);
    fields.appendChild(ogImageField);

    var actions = document.createElement('div');
    actions.className = 'jt-send-modal-actions';
    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'jt-send-modal-cancel';
    cancelBtn.textContent = 'Cancel';
    var saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'jt-send-modal-primary';
    saveBtn.textContent = 'Save';
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);

    modal.appendChild(closeBtn);
    modal.appendChild(header);
    modal.appendChild(fields);
    modal.appendChild(actions);

    function teardown() { clearMetaModal(); }

    closeBtn.addEventListener('click', teardown);
    cancelBtn.addEventListener('click', teardown);
    backdrop.addEventListener('click', function(event) {
      if (event.target !== backdrop) return;
      teardown();
    });

    saveBtn.addEventListener('click', function() {
      var inputs = {
        'meta:title': titleInput.value,
        'meta:description': descTextarea.value,
        'meta:og:title': ogTitleInput.value,
        'meta:og:image': ogImageState.value
      };
      var keys = ['meta:title', 'meta:description', 'meta:og:title', 'meta:og:image'];
      for (var i = 0; i < keys.length; i += 1) {
        var target = keys[i];
        var newValue = (inputs[target] == null ? '' : String(inputs[target]));
        if (target === 'meta:title' || target === 'meta:og:title' || target === 'meta:og:image') {
          newValue = newValue.trim();
        }
        var previousValue = (current[target] == null ? '' : String(current[target]));
        if (newValue === previousValue) continue;
        // \`previousText\` on the wire is the true session-original (cached on
        // first open), not the value we just diffed against. This way a
        // reviewer who edits twice still tells the dev what the page
        // originally said, not "the value I just changed it from."
        var originalForPatch = (originalMetadata[target] == null ? previousValue : originalMetadata[target]);
        applyMetadataChangeToDom(target, newValue);
        if (viewMode !== 'edited') setViewMode('edited');
        var counted = recordMetadataEdit(target, originalForPatch, newValue);
        if (counted || originalForPatch !== newValue) {
          dispatchMetadataPatch(target, originalForPatch, newValue);
        }
      }
      teardown();
    });

    backdrop.appendChild(modal);
    if (root && root.parentNode) {
      root.parentNode.insertBefore(backdrop, root);
    } else {
      document.documentElement.appendChild(backdrop);
    }
    activeMetaModal = { backdrop: backdrop };
  }

  function sendToDeveloper() {
    if (isSending || hasSent) return Promise.resolve({ ok: false, message: 'Already sending' });
    const sendBtn = root && root.querySelector('button[data-jetti-action="send"]');
    isSending = true;
    if (sendBtn) sendBtn.setAttribute('disabled', 'disabled');
    setStatus('Saving changes...');
    return flushPendingCaptures().then(() => fetch(apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/send', {
      method: 'POST',
      // Pass the snippet's known participantId so the server-side completion
      // email can name the right reviewer and skip re-sending the email when
      // the reviewer has nothing new since their last Send. Body is optional;
      // the server reads participantId when present, otherwise falls back to
      // the generic single-reviewer subject.
      // See: Multi-reviewer cumulative handoff design discussion 2026-05-20.
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(participantId ? { participantId: participantId } : {})
    })).then(async (response) => {
      if (response.ok) {
        hasSent = true;
        unsentChangeCount = 0;
        updateCount();
        setStatus('Sent to developer');
        // Local-only teardown. Server-side session stays active so other
        // reviewers on the same magic link keep working; retiring just this
        // reviewer's activation so their next visit lands dormant instead of
        // re-mounting the toolbar. Sent confirm modal is a sibling backdrop
        // and self-tears down at +1800ms, so the unmount here is safe.
        clearStoredActivation();
        unmountReviewerUi();
        activated = false;
        return { ok: true };
      }
      // Decode body for status-specific messaging. 402 / 410 are sticky —
      // retrying won't help, so leave the button disabled. Other failures
      // re-enable so the reviewer can try again.
      let body = null;
      try { body = await response.json(); } catch (_) { /* body not JSON */ }
      const handoffReason = body && body.handoffGate && body.handoffGate.reason;
      if (response.status === 402 && handoffReason === 'repeat_snippet_handoff') {
        setStatus(REPEAT_HANDOFF_REVIEWER_MESSAGE);
        return { ok: false, message: REPEAT_HANDOFF_REVIEWER_MESSAGE, sticky: true };
      }
      if (response.status === 410) {
        const endedMessage = (body && body.error) || REVIEW_ENDED_MESSAGE;
        setStatus(endedMessage);
        return { ok: false, message: endedMessage, sticky: true };
      }
      setStatus('Send failed. Try again.');
      if (sendBtn) sendBtn.removeAttribute('disabled');
      console.warn('[Jetti] Send rejected', response.status, body);
      return { ok: false, message: 'Send failed. Try again.' };
    }).catch((error) => {
      const captureFail = error && error.isCaptureFailure;
      const failMsg = captureFail ? 'Capture failed. Try again.' : 'Send failed. Try again.';
      setStatus(failMsg);
      console.warn('[Jetti] Failed to send review', error);
      if (sendBtn) sendBtn.removeAttribute('disabled');
      return { ok: false, message: failMsg };
    }).finally(() => {
      isSending = false;
    });
  }

  // ---- Edit popover (replaces window.prompt for text/image/comment) ----
  function readFileAsDataUrl(file) {
    return new Promise(function(resolve, reject) {
      try {
        const reader = new FileReader();
        reader.onload = function() {
          const result = reader.result;
          if (typeof result === 'string') resolve(result);
          else reject(new Error('Could not read file'));
        };
        reader.onerror = function() { reject(new Error('Could not read file')); };
        reader.readAsDataURL(file);
      } catch (error) {
        reject(error);
      }
    });
  }

  function uploadSnippetAsset(file) {
    if (!file) return Promise.reject(new Error('No file selected'));
    // Match the server's 10 MB limit so the user gets an immediate error
    // instead of a 413 round trip.
    if (file.size > 10 * 1024 * 1024) {
      return Promise.reject(new Error('Image is larger than 10 MB. Pick a smaller file.'));
    }
    return readFileAsDataUrl(file).then(function(dataUrl) {
      return fetch(apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/assets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: file.name || 'replacement-image',
          contentType: file.type || 'application/octet-stream',
          dataUrl: dataUrl
        })
      }).then(function(response) {
        if (response.ok) return response.json();
        return response.json().catch(function() { return null; }).then(function(body) {
          const message = (body && body.error) || 'Upload failed (' + response.status + ')';
          throw new Error(message);
        });
      }).then(function(asset) {
        if (!asset || !asset.url) throw new Error('Upload response missing url');
        // Asset URLs are relative ("/uploads/..."); resolve against apiOrigin
        // so the customer page can load the image cross-origin.
        return apiOrigin + asset.url;
      });
    });
  }

  // ---- Vibe Assist (in-popover AI rewrite suggestions)
  //
  // Mirrors the React TextEditDialog flow on the in-app reviewer surface, but
  // hits the snippet-token endpoints (same shared session quota). Sensitive-
  // content patterns are inlined here because the snippet is a JS string
  // template and can't import shared/sensitiveContent.ts.
  const VIBE_SECRET_LABEL_RX = /\\b(?:password|passcode|api\\s*key|access\\s*token|auth\\s*token|bearer\\s+token|client\\s*secret|private\\s*key|secret)\\b\\s*[:=]/i;
  const VIBE_TOKEN_VALUE_RX = /\\b(?:sk_(?:live|test)_[a-z0-9_]+|pk_(?:live|test)_[a-z0-9_]+|xox[baprs]-[a-z0-9-]+|gh[pousr]_[a-z0-9_]+)\\b/i;
  const VIBE_BEARER_VALUE_RX = /\\bbearer\\s+[a-z0-9._~+/-]{12,}/i;
  const VIBE_CC_RX = /\\b(?:\\d[ -]?){13,19}\\b/;
  function vibeContentLooksSensitive(value) {
    const trimmed = (value || '').trim();
    if (!trimmed) return false;
    return VIBE_SECRET_LABEL_RX.test(trimmed)
      || VIBE_TOKEN_VALUE_RX.test(trimmed)
      || VIBE_BEARER_VALUE_RX.test(trimmed)
      || VIBE_CC_RX.test(trimmed);
  }

  function applyVibeAssistFromBody(body) {
    if (body && typeof body === 'object' && body.vibeAssist && typeof body.vibeAssist === 'object') {
      vibeAssistUsage = body.vibeAssist;
    }
    return body;
  }

  function requestVibeSuggestions(input) {
    return fetch(apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/vibe-suggestions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input)
    }).then(function(response) {
      return response.json().catch(function() { return null; }).then(function(body) {
        if (!response.ok) {
          applyVibeAssistFromBody(body);
          const message = (body && body.error) || 'Vibe Assist failed (' + response.status + ')';
          const err = new Error(message);
          err.status = response.status;
          err.vibeAssist = body && body.vibeAssist;
          throw err;
        }
        return applyVibeAssistFromBody(body);
      });
    });
  }

  function requestVibeUpgrade() {
    return fetch(apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/vibe-upgrade-request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    }).then(function(response) {
      return response.json().catch(function() { return null; }).then(function(body) {
        if (!response.ok) throw new Error((body && body.error) || 'Upgrade request failed (' + response.status + ')');
        return applyVibeAssistFromBody(body);
      });
    });
  }

  // ---- Per-patch screenshot capture (PR C: BugHerd-spike item 1).
  //
  // On every text_patch / image_patch / comment we kick off a fire-and-forget
  // screenshot of the visible page, upload it through the existing
  // /api/snippet/:token/assets pipeline, then attach it to the patch via a
  // patch_screenshot capture event. modern-screenshot is lazy-loaded from our
  // origin so visitors who never edit don't pay for it.
  //
  // Visual sensitive-content guard: if the viewport contains password / credit
  // card / OTP / SSN inputs with non-empty values, we skip capture. Text-based
  // PII (e.g. an SSN displayed as static text) is not detectable here and
  // remains the reviewer's responsibility, disclosed in the consent gate that
  // the magic-link landing routes every reviewer through (proxy AND snippet)
  // before activating the toolbar.
  let modernScreenshotPromise = null;
  const SENSITIVE_INPUT_SELECTORS = [
    'input[type="password"]',
    'input[autocomplete*="cc-number"]',
    'input[autocomplete*="cc-name"]',
    'input[autocomplete*="cc-exp"]',
    'input[autocomplete*="cc-csc"]',
    'input[autocomplete*="one-time-code"]',
    '[data-jetti-sensitive]'
  ];
  const SENSITIVE_NAME_RX = /(?:password|passwd|pwd|cardnumber|card[-_ ]?number|cc[-_ ]?(?:number|num|cvc|csc|cvv)|cvv|cvc|csc|otp|one[-_ ]?time|ssn|sin|tax[-_ ]?id)/i;

  function loadModernScreenshot() {
    if (modernScreenshotPromise) return modernScreenshotPromise;
    modernScreenshotPromise = new Promise(function(resolve, reject) {
      if (window.modernScreenshot && typeof window.modernScreenshot.domToJpeg === 'function') {
        resolve(window.modernScreenshot);
        return;
      }
      const script = document.createElement('script');
      script.src = apiOrigin + '/snippet-assets/modern-screenshot.js';
      script.async = true;
      script.crossOrigin = 'anonymous';
      script.onload = function() {
        if (window.modernScreenshot && typeof window.modernScreenshot.domToJpeg === 'function') {
          resolve(window.modernScreenshot);
        } else {
          reject(new Error('modern-screenshot did not initialize'));
        }
      };
      script.onerror = function() { reject(new Error('Failed to load /snippet-assets/modern-screenshot.js')); };
      document.head.appendChild(script);
    });
    // If the load fails, allow a retry on a later patch.
    modernScreenshotPromise.catch(function() { modernScreenshotPromise = null; });
    return modernScreenshotPromise;
  }

  function rectIntersectsViewport(rect) {
    if (!rect || rect.width === 0 || rect.height === 0) return false;
    const vh = window.innerHeight || 0;
    const vw = window.innerWidth || 0;
    return rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw;
  }

  function viewportContainsSensitiveContent() {
    try {
      const nodes = document.querySelectorAll(SENSITIVE_INPUT_SELECTORS.join(','));
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i];
        // Empty password/cc fields are common (the reviewer hasn't typed yet);
        // an empty value contains no sensitive data, so let it through.
        const tag = node.tagName;
        const value = (tag === 'INPUT' || tag === 'TEXTAREA') ? (node.value || '') : '';
        if ((tag === 'INPUT' || tag === 'TEXTAREA') && !value) continue;
        if (rectIntersectsViewport(node.getBoundingClientRect())) return true;
      }
    } catch (err) { /* selector list malformed in some browsers — fail open */ }
    try {
      const inputs = document.querySelectorAll('input, textarea');
      for (let i = 0; i < inputs.length; i += 1) {
        const inp = inputs[i];
        if (!inp.value) continue;
        const id = inp.id || '';
        const name = inp.getAttribute('name') || '';
        const label = inp.getAttribute('aria-label') || '';
        if (SENSITIVE_NAME_RX.test(id) || SENSITIVE_NAME_RX.test(name) || SENSITIVE_NAME_RX.test(label)) {
          if (rectIntersectsViewport(inp.getBoundingClientRect())) return true;
        }
      }
    } catch (err) {}
    return false;
  }

  function screenshotFilter(node) {
    if (!node || node.nodeType !== 1) return true;
    if (node.dataset && (node.dataset.copperSnippet || node.dataset.jettiSnippet)) return false;
    if (node.classList && (node.classList.contains('copper-highlight') || node.classList.contains('jt-popover'))) return false;
    return true;
  }

  function captureScreenshotForPatch(patchType, targetId, fingerprint, pageUrl) {
    if (sessionEnded) return;
    if (viewportContainsSensitiveContent()) {
      console.info('[Jetti] Screenshot skipped: viewport contains password / cc / otp / ssn fields.');
      return;
    }
    // Defer one frame so the patched DOM settles and the popover unmount runs.
    setTimeout(function() {
      if (sessionEnded) return;
      loadModernScreenshot().then(function(ms) {
        return ms.domToJpeg(document.body, {
          scale: 1,
          quality: 0.6,
          filter: screenshotFilter
        });
      }).then(function(dataUrl) {
        if (!dataUrl || typeof dataUrl !== 'string') return null;
        // 7 MB base64 ≈ 5 MB binary, well under the 10 MB asset cap and the
        // 15 MB JSON body cap. Silently drop oversize captures.
        if (dataUrl.length > 7 * 1024 * 1024) {
          console.info('[Jetti] Screenshot too large, dropping.');
          return null;
        }
        return fetch(apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/assets', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            fileName: 'screenshot-' + Date.now() + '.jpg',
            contentType: 'image/jpeg',
            dataUrl: dataUrl
          })
        });
      }).then(function(response) {
        if (!response) return null;
        if (!response.ok) throw new Error('Screenshot upload failed (' + response.status + ')');
        return response.json();
      }).then(function(asset) {
        if (!asset || !asset.id || !asset.url) return;
        postEvent({
          type: 'patch_screenshot',
          url: location.href,
          targetId: targetId,
          fingerprint: fingerprint,
          payload: {
            patchType: patchType,
            patchTargetId: targetId,
            screenshot: {
              assetId: asset.id,
              assetUrl: asset.url,
              contentType: asset.contentType || 'image/jpeg',
              viewport: { width: Math.round(window.innerWidth || 0), height: Math.round(window.innerHeight || 0) }
            }
          }
        });
      }).catch(function(err) {
        console.info('[Jetti] Screenshot capture failed', err && err.message ? err.message : err);
      });
    }, 80);
  }

  function closeEditPopover() {
    if (!activePopover) return;
    const node = activePopover;
    activePopover = null;
    if (node.handleKeydown) document.removeEventListener('keydown', node.handleKeydown, true);
    if (node.handleReposition) {
      window.removeEventListener('scroll', node.handleReposition, true);
      window.removeEventListener('resize', node.handleReposition);
    }
    if (node.element && node.element.parentNode) node.element.parentNode.removeChild(node.element);
  }

  function popoverConfig(variant, opts) {
    if (variant === 'image') return { title: '🖼  Replace image', label: 'New image URL', save: 'Replace image', hint: 'Press Enter to save, Esc to cancel.' };
    if (variant === 'comment') return { title: '💬  Add comment', label: 'Note', save: 'Post comment', hint: 'Cmd/Ctrl + Enter to post, Esc to cancel.' };
    if (variant === 'iframe-src') {
      // Title uses the friendly host label when known ("Replace YouTube
      // video URL"); falls back to a generic "Replace embed URL" prompt
      // when the registry doesn't have a match (but the only call site
      // currently only invokes this variant on known hosts, so the
      // generic branch is defensive).
      const labelText = opts && opts.embedLabel ? opts.embedLabel : 'embed URL';
      return {
        title: '🔗  Replace ' + labelText,
        label: 'Embed URL',
        save: 'Replace embed',
        hint: 'Press Enter to save, Esc to cancel.'
      };
    }
    return { title: '✏️  Edit text', label: 'New', save: 'Save edit', hint: 'Cmd/Ctrl + Enter to save, Esc to cancel.' };
  }

  function popoverContextHtml(opts) {
    if (opts.variant === 'text' && opts.originalValue != null && String(opts.originalValue).trim()) {
      return '<small>ORIGINAL</small>'
        + '<div class="jt-popover-original">' + escapeHtml(opts.originalValue) + '</div>';
    }
    if (opts.variant === 'image' && opts.originalValue != null && String(opts.originalValue).trim()) {
      const display = String(opts.originalValue).split(':').slice(-1)[0] || String(opts.originalValue);
      return '<small>ORIGINAL</small>'
        + '<div class="jt-popover-original">' + escapeHtml(display) + '</div>';
    }
    if (opts.variant === 'iframe-src' && opts.originalValue != null && String(opts.originalValue).trim()) {
      const raw = String(opts.originalValue);
      // Truncate to ~80 chars so a long YouTube-with-query URL doesn't
      // blow out the popover's width budget; pre-host prefix keeps the
      // meaningful part of the URL visible.
      const display = raw.length > 80 ? raw.slice(0, 79) + '…' : raw;
      return '<small>ORIGINAL</small>'
        + '<div class="jt-popover-original">' + escapeHtml(display) + '</div>';
    }
    if (opts.variant === 'comment' && opts.targetLabel != null) {
      const targetType = (opts.targetType || 'element').toString().toUpperCase();
      const trimmed = String(opts.targetLabel).trim();
      const truncated = trimmed.length > 80 ? trimmed.slice(0, 79) + '…' : trimmed;
      return '<small>ON ' + escapeHtml(targetType) + '</small>'
        + '<div class="jt-popover-target">"' + escapeHtml(truncated) + '"</div>';
    }
    return '';
  }

  // Comment-kind picker. Reviewer-tagged flavor is an optional hint; the
  // Pass 3 handoff agent (#97) classifies flavor at read time too.
  const COMMENT_KIND_OPTIONS = [
    { kind: 'comment', label: 'Comment' },
    { kind: 'question', label: 'Question' },
    { kind: 'feature_idea', label: 'Feature idea' },
    { kind: 'bug', label: 'Bug' },
  ];

  function buildCommentKindPickerHtml() {
    var html = '<div class="jt-kind-picker" role="radiogroup" aria-label="Comment type" data-jetti-kind-picker="true">';
    for (var i = 0; i < COMMENT_KIND_OPTIONS.length; i += 1) {
      const option = COMMENT_KIND_OPTIONS[i];
      const cls = option.kind === 'comment' ? 'jt-kind-option is-selected' : 'jt-kind-option';
      html += '<button type="button" class="' + cls + '" role="radio" aria-checked="' + (option.kind === 'comment' ? 'true' : 'false') + '" data-jetti-kind-option="' + option.kind + '">' + escapeHtml(option.label) + '</button>';
    }
    html += '</div>';
    return html;
  }

  function buildPopoverInputHtml(variant, hasUpload) {
    if (variant === 'image') {
      var html = '<input type="url" class="jt-popover-input" data-jetti-popover-input="true" placeholder="https://..." spellcheck="false" autocomplete="off">';
      if (hasUpload) {
        html += '<div class="jt-popover-or"><span>or</span></div>'
          + '<label class="jt-popover-upload" data-jetti-popover-upload="true">'
          + '<input type="file" accept="image/*" data-jetti-popover-file="true" hidden>'
          + iconUpload()
          + '<span data-jetti-popover-upload-label>Upload from your device</span>'
          + '</label>';
      }
      return html;
    }
    if (variant === 'iframe-src') {
      // Same shape as image's URL-input variant minus the upload affordance
      // (an iframe-src swap is always a URL paste — uploads don't apply).
      return '<input type="url" class="jt-popover-input" data-jetti-popover-input="true" placeholder="https://..." spellcheck="false" autocomplete="off">';
    }
    const rows = variant === 'comment' ? '3' : '4';
    return '<textarea class="jt-popover-input" data-jetti-popover-input="true" rows="' + rows + '" spellcheck="true"></textarea>';
  }

  // Link href editing V1 ([[Link href editing — 2026-05-12]]): second input
  // row rendered below the text textarea when the click target's closest <a>
  // has an editable href. Label is "Link goes to". The ORIGINAL block above
  // the input surfaces the literal href the reviewer is repointing so they
  // can match existing source style (relative vs absolute).
  function buildPopoverHrefRowHtml(originalHref) {
    const hasOriginal = typeof originalHref === 'string' && originalHref.trim();
    return '<small class="jt-popover-href-label">Link goes to</small>'
      + (hasOriginal
        ? '<div class="jt-popover-original jt-popover-href-original">' + escapeHtml(originalHref) + '</div>'
        : '')
      + '<input type="url" class="jt-popover-input jt-popover-input-href" data-jetti-popover-input-href="true" placeholder="https://..." spellcheck="false" autocomplete="off">';
  }

  function vibeUsageMessage(usage) {
    if (!usage) return '';
    if (usage.upgradeRequired) return 'This review used its 3 free AI rewrites.';
    const remaining = typeof usage.remaining === 'number' ? usage.remaining : Math.max(0, (usage.freeLimit || 3) - (usage.used || 0));
    const limit = typeof usage.freeLimit === 'number' ? usage.freeLimit : 3;
    return remaining + ' of ' + limit + ' free AI rewrites left.';
  }

  // Paw spinner SVG — one paw print, repeated 4× via the keyframe stagger.
  // Mirrors PawSpinner in src/client/App.tsx (5-ellipse paw shape).
  function pawSpinnerSvg() {
    return '<svg class="jt-paw-spinner-paw" viewBox="0 0 20 20" aria-hidden="true">'
      + '<ellipse cx="10" cy="13" rx="5" ry="4"></ellipse>'
      + '<ellipse cx="5" cy="7" rx="2" ry="2.5"></ellipse>'
      + '<ellipse cx="15" cy="7" rx="2" ry="2.5"></ellipse>'
      + '<ellipse cx="2.6" cy="11" rx="1.5" ry="2"></ellipse>'
      + '<ellipse cx="17.4" cy="11" rx="1.5" ry="2"></ellipse>'
      + '</svg>';
  }

  function pawSpinnerHtml() {
    return '<span class="jt-paw-spinner" data-jetti-paw-spinner="true" aria-hidden="true">'
      + pawSpinnerSvg() + pawSpinnerSvg() + pawSpinnerSvg() + pawSpinnerSvg()
      + '</span>';
  }

  // Confetti burst — 16 small rectangles fanning outward from center. All
  // values are computed locally (no user input), so the inline style is safe.
  // Honors prefers-reduced-motion via the CSS rule that disables the keyframe.
  function buildConfettiBurstHtml() {
    var colors = ['#d97757', '#fbbf24', '#15803d', '#fb7185', '#7cf0c2'];
    var pieces = 16;
    var html = '<span class="jt-confetti-burst" aria-hidden="true">';
    for (var i = 0; i < pieces; i += 1) {
      var angle = (i / pieces) * Math.PI * 2 + 0.2;
      var dist = 60 + (i % 3) * 22;
      var x = Math.cos(angle) * dist;
      var y = Math.sin(angle) * dist;
      var color = colors[i % colors.length];
      var rot = i * 60;
      var delay = (i * 20) + 'ms';
      html += '<span style="background:' + color + ';--end-transform:translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px) rotate(' + rot + 'deg);animation-delay:' + delay + '"></span>';
    }
    html += '</span>';
    return html;
  }

  function buildVibeAssistHtml() {
    var optionsHtml = '';
    for (var i = 0; i < VIBE_OPTIONS.length; i += 1) {
      const option = VIBE_OPTIONS[i];
      optionsHtml += '<button type="button" class="jt-vibe-option" data-jetti-vibe-option="' + escapeHtml(option) + '">' + escapeHtml(option) + '</button>';
    }
    return '<div class="jt-vibe" data-jetti-vibe="true">'
      + '<div class="jt-vibe-head">'
      + '<span class="jt-vibe-label">✨ Vibe Assist</span>'
      + '<span class="jt-vibe-usage" data-jetti-vibe-usage="true">' + escapeHtml(vibeUsageMessage(vibeAssistUsage)) + '</span>'
      + '</div>'
      + '<div class="jt-vibe-options" data-jetti-vibe-options="true">' + optionsHtml + '</div>'
      + '<p class="jt-vibe-status" data-jetti-vibe-status="true" hidden></p>'
      + '<ul class="jt-vibe-suggestions" data-jetti-vibe-suggestions="true" hidden></ul>'
      + '<div class="jt-vibe-upgrade" data-jetti-vibe-upgrade="true" hidden>'
      + '<p class="jt-vibe-upgrade-msg">Ask the developer to upgrade Jetti to keep using Vibe Assist.</p>'
      + '<button type="button" class="jt-vibe-upgrade-btn" data-jetti-vibe-upgrade-btn="true">Ask developer to upgrade</button>'
      + '</div>'
      + '</div>';
  }

  function showEditPopover(opts) {
    closeEditPopover();
    ensureRoot();
    if (!root.parentNode) document.documentElement.appendChild(root);

    const variant = opts.variant;
    const config = popoverConfig(variant, opts);
    // titleOverride lets callers (e.g. the <video poster> branch) reuse the
    // image popover with a different header ("Replace poster" vs the default
    // "Replace image") without forking the variant or duplicating chrome.
    const titleText = opts.titleOverride ? String(opts.titleOverride) : config.title;
    const hasUpload = variant === 'image' && typeof opts.onUpload === 'function';
    // Link href editing V1: only the text variant carries an optional href
    // row. Skipped for image (URL is the primary input there) and comment.
    const hasHrefRow = variant === 'text' && typeof opts.hrefInitialValue === 'string';
    // Animated-SVG / Lottie warning banner ([[Lottie and animated SVG
    // handling — 2026-05-12]]). Optional, image-variant only. Renders an
    // amber alert above the file/url input so the reviewer can think twice
    // before swapping an animated icon for a still image.
    const warningBannerText = (variant === 'image' && typeof opts.warningBanner === 'string' && opts.warningBanner.trim())
      ? opts.warningBanner.trim()
      : '';
    const warningBannerHtml = warningBannerText
      ? '<div class="jt-popover-warning" data-jetti-popover-warning="true" role="status">'
        + '<span class="jt-popover-warning-icon" aria-hidden="true">⚠</span>'
        + '<span>' + escapeHtml(warningBannerText) + '</span>'
        + '</div>'
      : '';
    const wrap = document.createElement('div');
    wrap.setAttribute('data-jetti-popover', 'true');
    const popoverClass = variant === 'comment' ? 'jt-popover is-comment' : 'jt-popover';
    const showVibeAssist = variant === 'text';
    wrap.innerHTML = '<div class="jt-popover-backdrop" data-jetti-popover-backdrop="true"></div>'
      + '<div class="' + popoverClass + '" role="dialog" aria-label="' + escapeHtml(titleText) + '">'
      + '<header><span>' + escapeHtml(titleText) + '</span><button type="button" class="jt-popover-close" data-jetti-popover-action="cancel" aria-label="Cancel">×</button></header>'
      + '<div class="jt-popover-body">'
      + popoverContextHtml(opts)
      + warningBannerHtml
      + '<small>' + escapeHtml(config.label) + '</small>'
      + (variant === 'comment' ? buildCommentKindPickerHtml() : '')
      + buildPopoverInputHtml(variant, hasUpload)
      + (hasHrefRow ? buildPopoverHrefRowHtml(opts.hrefOriginalValue) : '')
      + (showVibeAssist ? buildVibeAssistHtml() : '')
      + '<p class="jt-popover-hint" data-jetti-popover-hint="true">' + escapeHtml(config.hint) + '</p>'
      + '</div>'
      + (opts.showBrowseSwitch
          ? '<div class="jt-popover-nav-hint" data-jetti-popover-nav-hint="true">'
            + '<span class="jt-popover-nav-hint-icon" aria-hidden="true">≡</span>'
            + '<span>Looking to navigate the site?</span>'
            + '<button type="button" class="jt-popover-nav-hint-link" data-jetti-popover-action="browse">Switch to Browse</button>'
            + '</div>'
          : '')
      + '<footer>'
      + '<button type="button" class="jt-popover-cancel" data-jetti-popover-action="cancel">Cancel</button>'
      // Secondary action (e.g. "Replace whole image" when text-editing a <text>
      // node inside an <svg> wordmark). Renders as a tertiary outlined button
      // between Cancel and Save. See [[Inline SVG wordmark replacement —
      // 2026-05-12]] §4.2.
      + (opts.secondaryAction && opts.secondaryAction.label
          ? '<button type="button" class="jt-popover-secondary" data-jetti-popover-action="secondary">' + escapeHtml(opts.secondaryAction.label) + '</button>'
          : '')
      + '<button type="button" class="jt-popover-save" data-jetti-popover-action="save">' + escapeHtml(config.save) + '</button>'
      + '</footer>'
      + '</div>';

    root.appendChild(wrap);
    const popoverEl = wrap.querySelector('.jt-popover');
    const input = wrap.querySelector('[data-jetti-popover-input]');
    const hrefInput = hasHrefRow ? wrap.querySelector('[data-jetti-popover-input-href]') : null;
    const fileInput = wrap.querySelector('[data-jetti-popover-file]');
    const uploadLabel = wrap.querySelector('[data-jetti-popover-upload]');
    const uploadLabelText = wrap.querySelector('[data-jetti-popover-upload-label]');
    const hintEl = wrap.querySelector('[data-jetti-popover-hint]');
    const saveBtn = wrap.querySelector('[data-jetti-popover-action="save"]');
    if (input && opts.initialValue != null) input.value = opts.initialValue;
    if (hrefInput && typeof opts.hrefInitialValue === 'string') hrefInput.value = opts.hrefInitialValue;
    let uploading = false;

    function setHint(message, isError, isLoading) {
      if (!hintEl) return;
      if (isLoading && message) {
        // innerHTML is safe here: pawSpinnerHtml is a static SVG template,
        // and message is escaped via escapeHtml.
        hintEl.innerHTML = pawSpinnerHtml() + '<span>' + escapeHtml(message) + '</span>';
        hintEl.classList.add('is-loading');
      } else {
        hintEl.textContent = message || config.hint;
        hintEl.classList.remove('is-loading');
      }
      if (isError) hintEl.classList.add('is-error');
      else hintEl.classList.remove('is-error');
    }

    function setUploading(state) {
      uploading = state;
      if (saveBtn) {
        if (state) saveBtn.setAttribute('disabled', 'disabled');
        else saveBtn.removeAttribute('disabled');
      }
      if (uploadLabel) {
        if (state) uploadLabel.setAttribute('aria-disabled', 'true');
        else uploadLabel.removeAttribute('aria-disabled');
      }
    }

    let selectedCommentKind = 'comment';

    // Flag the input as invalid and re-trigger the shake animation. Force a
    // reflow between remove + add so a second empty-submit re-fires the
    // keyframe instead of doing nothing.
    function flashInputError(message) {
      if (input) {
        input.classList.remove('is-error');
        void input.offsetWidth;
        input.classList.add('is-error');
        try { input.focus(); } catch (_) {}
      }
      setHint(message, true);
    }

    function commit() {
      if (uploading) return;
      const value = input ? String(input.value || '') : '';
      // Empty submits are clearly nonsense for text/comment/iframe-src
      // variants — flag and shake the input instead of committing. Image
      // variant skips the check because the file-upload path may set the
      // URL out of band.
      if ((variant === 'text' || variant === 'comment' || variant === 'iframe-src') && !value.trim()) {
        if (variant === 'comment') flashInputError('Add a note before posting.');
        else if (variant === 'iframe-src') flashInputError('Paste a URL before saving.');
        else flashInputError('Add some text before saving.');
        return;
      }
      // Link href editing V1: if the href row is rendered, read the value
      // and pass it through to onSubmit as a third arg. The caller decides
      // whether to actually apply the href change (no-op if unchanged or
      // empty). Empty-href on submit is treated as "didn't edit" per the
      // spike's open-question answer (2).
      const hrefValue = hrefInput ? String(hrefInput.value || '') : undefined;
      const submit = opts.onSubmit;
      const kindForSubmit = selectedCommentKind;
      closeEditPopover();
      if (typeof submit === 'function') submit(value, kindForSubmit, hrefValue);
    }

    function cancel() {
      const onCancel = opts.onCancel;
      closeEditPopover();
      if (typeof onCancel === 'function') onCancel();
    }

    wrap.addEventListener('click', (event) => {
      const target = event.target;
      if (!target || !target.closest) return;
      const action = target.closest('[data-jetti-popover-action]');
      if (action) {
        event.preventDefault();
        event.stopPropagation();
        const kind = action.getAttribute('data-jetti-popover-action');
        if (kind === 'save') commit();
        else if (kind === 'secondary') {
          // Tertiary "Replace whole image" path on text-edit popover for SVG
          // <text> nodes. Close the popover (no text patch committed) and let
          // the caller open the image-replace flow against the wrapping <svg>.
          const secondary = opts.secondaryAction;
          closeEditPopover();
          if (secondary && typeof secondary.onClick === 'function') {
            try { secondary.onClick(); } catch (_) {}
          }
        }
        else if (kind === 'browse') {
          // Mirror the toolbar's browse-tab handler in bindToolbar(): flip the
          // mode flag, refresh button states + brand cursor, strip iframe
          // overlays so embeds become interactive again, and emit a heartbeat
          // so the dashboard sees the mode change. Then drop the popover
          // through cancel() so any caller-side cleanup runs.
          mode = 'browse';
          setActiveModeButton();
          try { paintIframeOverlays(); } catch (_) {}
          postEvent({ type: 'heartbeat', url: location.href, payload: heartbeatPayload() });
          cancel();
        }
        else cancel();
        return;
      }
      const kindOption = target.closest('[data-jetti-kind-option]');
      if (kindOption) {
        event.preventDefault();
        event.stopPropagation();
        const nextKind = kindOption.getAttribute('data-jetti-kind-option') || 'comment';
        selectedCommentKind = nextKind;
        const allOptions = wrap.querySelectorAll('[data-jetti-kind-option]');
        for (var i = 0; i < allOptions.length; i += 1) {
          const opt = allOptions[i];
          const isMatch = opt.getAttribute('data-jetti-kind-option') === nextKind;
          if (isMatch) opt.classList.add('is-selected');
          else opt.classList.remove('is-selected');
          opt.setAttribute('aria-checked', isMatch ? 'true' : 'false');
        }
        return;
      }
      if (target.closest('[data-jetti-popover-backdrop]')) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    });

    if (hasUpload && fileInput) {
      fileInput.addEventListener('change', function() {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        if (uploadLabelText) uploadLabelText.textContent = file.name;
        setUploading(true);
        setHint('Uploading…', false, true);
        Promise.resolve()
          .then(function() { return opts.onUpload(file); })
          .then(function(uploadedUrl) {
            if (!uploadedUrl) throw new Error('Upload returned no URL');
            if (input) input.value = uploadedUrl;
            setHint('Uploaded — applying.', false);
            setUploading(false);
            commit();
          })
          .catch(function(error) {
            setUploading(false);
            const message = (error && error.message) ? error.message : 'Upload failed. Try again.';
            setHint(message, true);
            if (uploadLabelText) uploadLabelText.textContent = 'Upload from your device';
            try { fileInput.value = ''; } catch (_) {}
          });
      });
    }

    if (showVibeAssist) {
      const vibeRoot = wrap.querySelector('[data-jetti-vibe="true"]');
      const vibeOptionsEl = wrap.querySelector('[data-jetti-vibe-options="true"]');
      const vibeStatusEl = wrap.querySelector('[data-jetti-vibe-status="true"]');
      const vibeSuggestionsEl = wrap.querySelector('[data-jetti-vibe-suggestions="true"]');
      const vibeUsageEl = wrap.querySelector('[data-jetti-vibe-usage="true"]');
      const vibeUpgradeEl = wrap.querySelector('[data-jetti-vibe-upgrade="true"]');
      const vibeUpgradeBtn = wrap.querySelector('[data-jetti-vibe-upgrade-btn="true"]');
      let vibeLoading = false;
      let upgradeRequested = Boolean(vibeAssistUsage && vibeAssistUsage.upgradeRequestedAt);

      function setVibeStatus(message, isError, isLoading) {
        if (!vibeStatusEl) return;
        if (!message) {
          vibeStatusEl.setAttribute('hidden', '');
          vibeStatusEl.textContent = '';
          vibeStatusEl.classList.remove('is-error');
          return;
        }
        vibeStatusEl.removeAttribute('hidden');
        if (isLoading) {
          // innerHTML is safe here: the spinner SVG is hard-coded and the
          // message comes from constants in this template (no user input).
          vibeStatusEl.innerHTML = pawSpinnerHtml() + '<span>' + escapeHtml(message) + '</span>';
        } else {
          vibeStatusEl.textContent = message;
        }
        if (isError) vibeStatusEl.classList.add('is-error');
        else vibeStatusEl.classList.remove('is-error');
      }

      function refreshVibeUi() {
        if (vibeUsageEl) vibeUsageEl.textContent = vibeUsageMessage(vibeAssistUsage);
        const locked = Boolean(vibeAssistUsage && vibeAssistUsage.upgradeRequired);
        if (vibeOptionsEl) {
          const optionBtns = vibeOptionsEl.querySelectorAll('[data-jetti-vibe-option]');
          for (let i = 0; i < optionBtns.length; i += 1) {
            const btn = optionBtns[i];
            if (locked || vibeLoading) btn.setAttribute('disabled', 'disabled');
            else btn.removeAttribute('disabled');
          }
        }
        if (vibeUpgradeEl) {
          if (locked) vibeUpgradeEl.removeAttribute('hidden');
          else vibeUpgradeEl.setAttribute('hidden', '');
        }
        if (vibeUpgradeBtn) {
          if (upgradeRequested) {
            vibeUpgradeBtn.textContent = 'Upgrade request sent';
            vibeUpgradeBtn.setAttribute('disabled', 'disabled');
          } else {
            vibeUpgradeBtn.textContent = 'Ask developer to upgrade';
            vibeUpgradeBtn.removeAttribute('disabled');
          }
        }
      }

      function renderVibeSuggestions(items) {
        if (!vibeSuggestionsEl) return;
        vibeSuggestionsEl.innerHTML = '';
        if (!items || !items.length) {
          vibeSuggestionsEl.setAttribute('hidden', '');
          return;
        }
        vibeSuggestionsEl.removeAttribute('hidden');
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          const li = document.createElement('li');
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'jt-vibe-suggestion';
          btn.setAttribute('data-jetti-vibe-suggestion', 'true');
          btn.textContent = item;
          li.appendChild(btn);
          vibeSuggestionsEl.appendChild(li);
        }
      }

      function applyVibe(option) {
        if (vibeLoading) return;
        if (vibeAssistUsage && vibeAssistUsage.upgradeRequired) return;
        const sourceText = (input && input.value) ? String(input.value) : (opts.initialValue || '');
        if (vibeContentLooksSensitive(sourceText)) {
          setVibeStatus('Remove sensitive information before asking for AI rewrites.', true);
          return;
        }
        vibeLoading = true;
        setVibeStatus('Generating…', false, true);
        renderVibeSuggestions([]);
        if (vibeOptionsEl) {
          const optionBtns = vibeOptionsEl.querySelectorAll('[data-jetti-vibe-option]');
          for (let i = 0; i < optionBtns.length; i += 1) {
            const btn = optionBtns[i];
            if (btn.getAttribute('data-jetti-vibe-option') === option) btn.classList.add('is-selected');
            else btn.classList.remove('is-selected');
          }
        }
        refreshVibeUi();
        const payload = { text: sourceText, vibe: option };
        if (opts.surroundingText) payload.surroundingText = opts.surroundingText;
        if (opts.label) payload.label = opts.label;
        if (typeof location !== 'undefined' && location && location.pathname) payload.page = location.pathname + (location.search || '');
        if (typeof location !== 'undefined' && location && location.href) payload.targetUrl = location.href;
        requestVibeSuggestions(payload)
          .then(function(result) {
            const suggestions = (result && Array.isArray(result.suggestions)) ? result.suggestions : [];
            renderVibeSuggestions(suggestions);
            if (suggestions.length && input) input.value = suggestions[0];
            setVibeStatus(suggestions.length ? '' : 'No suggestions returned. Try a different vibe.', !suggestions.length);
          })
          .catch(function(error) {
            renderVibeSuggestions([]);
            const message = (error && error.message) ? error.message : 'Vibe Assist failed. Try again.';
            setVibeStatus(message, true);
          })
          .finally(function() {
            vibeLoading = false;
            refreshVibeUi();
          });
      }

      function askForUpgrade() {
        if (upgradeRequested) return;
        upgradeRequested = true;
        refreshVibeUi();
        requestVibeUpgrade()
          .then(function() { refreshVibeUi(); })
          .catch(function(error) {
            upgradeRequested = false;
            const message = (error && error.message) ? error.message : 'Upgrade request failed. Try again.';
            setVibeStatus(message, true);
            refreshVibeUi();
          });
      }

      if (vibeRoot) {
        vibeRoot.addEventListener('click', function(event) {
          const target = event.target;
          if (!target || !target.closest) return;
          const optionBtn = target.closest('[data-jetti-vibe-option]');
          if (optionBtn) {
            event.preventDefault();
            event.stopPropagation();
            applyVibe(optionBtn.getAttribute('data-jetti-vibe-option') || '');
            return;
          }
          const suggestionBtn = target.closest('[data-jetti-vibe-suggestion]');
          if (suggestionBtn && input) {
            event.preventDefault();
            event.stopPropagation();
            input.value = suggestionBtn.textContent || '';
            try { input.focus(); } catch (_) {}
            return;
          }
          if (target.closest('[data-jetti-vibe-upgrade-btn]')) {
            event.preventDefault();
            event.stopPropagation();
            askForUpgrade();
          }
        });
      }

      refreshVibeUi();
    }

    function handleKeydown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        commit();
        return;
      }
      if (event.key === 'Enter' && (variant === 'image' || variant === 'iframe-src')) {
        event.preventDefault();
        event.stopPropagation();
        commit();
      }
    }
    document.addEventListener('keydown', handleKeydown, true);

    function reposition() {
      if (popoverEl) positionEditPopover(popoverEl, opts.anchor);
    }
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);

    activePopover = { element: wrap, handleKeydown: handleKeydown, handleReposition: reposition };

    // Position after layout so getBoundingClientRect on the popover is meaningful.
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (popoverEl) positionEditPopover(popoverEl, opts.anchor);
        if (input && typeof input.focus === 'function') {
          try { input.focus(); } catch (_) {}
          if (variant !== 'comment' && typeof input.select === 'function') {
            try { input.select(); } catch (_) {}
          }
        }
      });
    } else {
      positionEditPopover(popoverEl, opts.anchor);
      if (input && typeof input.focus === 'function') {
        try { input.focus(); } catch (_) {}
      }
    }
  }

  function positionEditPopover(popoverEl, anchor) {
    if (!popoverEl) return;
    const margin = 12;
    const topBarHeight = 64;
    const viewW = window.innerWidth || document.documentElement.clientWidth || 1024;
    const viewH = window.innerHeight || document.documentElement.clientHeight || 768;
    const popRect = popoverEl.getBoundingClientRect();
    const anchorRect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;

    if (!anchorRect || (anchorRect.width === 0 && anchorRect.height === 0 && anchorRect.left === 0 && anchorRect.top === 0)) {
      // No usable anchor (or JSDOM zeros) — center horizontally just below the top bar.
      const top = topBarHeight + margin;
      const left = Math.max(margin, (viewW - popRect.width) / 2);
      popoverEl.style.top = top + 'px';
      popoverEl.style.left = left + 'px';
      return;
    }

    let top = anchorRect.top - popRect.height - margin;
    let placeAbove = true;
    if (top < topBarHeight + margin) {
      top = anchorRect.bottom + margin;
      placeAbove = false;
    }
    if (top + popRect.height > viewH - margin) {
      top = Math.max(topBarHeight + margin, viewH - popRect.height - margin);
    }

    let left = anchorRect.left;
    if (left + popRect.width > viewW - margin) left = viewW - popRect.width - margin;
    if (left < margin) left = margin;

    popoverEl.style.top = top + 'px';
    popoverEl.style.left = left + 'px';
    popoverEl.setAttribute('data-jetti-popover-side', placeAbove ? 'above' : 'below');
  }

  function attachEditingHandlers() {
    document.addEventListener('mouseover', onMouseOver, true);
    document.addEventListener('mouseout', onMouseOut, true);
    document.addEventListener('click', onClick, true);
    // Iframe overlays follow the same lifetime as the editing handlers:
    // mount on activate, paint on each mode flip into edit/comment, strip
    // on browse. Resize repaints are throttled via scheduleIframeOverlayRepaint.
    window.addEventListener('resize', scheduleIframeOverlayRepaint);
    window.addEventListener('scroll', scheduleIframeOverlayRepaint, true);
    try { paintIframeOverlays(); } catch (_) {}
  }

  function onMouseOver(event) {
    const element = event.target;
    if (mode === 'browse' || !element || isCopperNode(element)) return;
    if (isEditableText(element) || element.tagName === 'IMG') {
      element.classList.add('copper-highlight');
      return;
    }
    // Lottie host elements register the same hover affordance as inline SVGs
    // so the reviewer perceives them as edit targets. The click handler
    // dispatches into a separate Lottie branch.
    if (isLottiePlayerHost(element)) {
      element.classList.add('copper-highlight');
      return;
    }
    const svg = nearestReplaceableSvg(element);
    if (svg) {
      svg.classList.add('copper-highlight');
      return;
    }
    // CSS-background highlight. Skip <body> / <html> so a page-wide background
    // texture doesn't paint the entire viewport orange on every mouseover (see
    // spike section 2.1 "Hover heuristic — overdraw risk").
    if (element === document.body || element === document.documentElement) return;
    if (cssBackgroundImageUrl(element)) {
      element.classList.add('copper-highlight');
      return;
    }
    // Icon-font (A2): the reviewer needs the same orange outline on
    // <i class="fa fa-cog"> / <span class="material-icons">person</span> so
    // they know it's clickable. Icon-font elements are leaves (no inner
    // traversal needed).
    if (isReplaceableIconFont(element, element.ownerDocument && element.ownerDocument.defaultView)) {
      element.classList.add('copper-highlight');
    }
  }

  function onMouseOut(event) {
    const element = event.target;
    if (element && element.classList) element.classList.remove('copper-highlight');
    // SVG highlight is on the outer <svg>, but a mouseout fires per inner
    // element (path/rect/etc.). Strip the class from the wrapping SVG too so
    // the orange outline doesn't linger when the cursor leaves the icon.
    if (element && element.closest) {
      const svg = element.closest('svg');
      if (svg && svg.classList) svg.classList.remove('copper-highlight');
    }
  }

  function onClick(event) {
    const element = event.target;
    if (!element || mode === 'browse' || isCopperNode(element)) return;
    // Original-view is a preview of the unedited page. Suppress new edits
    // until the reviewer flips back to Edited so they don't mistakenly
    // overwrite their own work.
    if (viewMode === 'original') return;

    if (mode === 'comment') {
      const svgForComment = nearestReplaceableSvg(element);
      const commentTarget = (isEditableText(element) || element.tagName === 'IMG')
        ? element
        : svgForComment;
      if (commentTarget) {
        event.preventDefault();
        event.stopPropagation();
        const targetType = commentTarget.tagName === 'IMG'
          ? 'image'
          : (commentTarget.tagName && commentTarget.tagName.toLowerCase() === 'svg' ? 'image' : 'text');
        const targetLabel = commentTarget.tagName === 'IMG'
          ? (commentTarget.alt || commentTarget.currentSrc || commentTarget.src || 'image')
          : (commentTarget.tagName && commentTarget.tagName.toLowerCase() === 'svg'
              ? (commentTarget.getAttribute('aria-label') || 'icon')
              : (commentTarget.textContent || '').replace(/\\s+/g, ' ').trim());
        showEditPopover({
          variant: 'comment',
          anchor: commentTarget,
          targetType: targetType,
          targetLabel: targetLabel,
          showBrowseSwitch: isNavigableClickTarget(commentTarget),
          onSubmit: function(message, kind) {
            const trimmed = (message || '').trim();
            if (!trimmed) return;
            unsentChangeCount += 1;
            updateCount();
            rememberCommentPatch(commentTarget, trimmed);
            const commentTargetId = domPath(commentTarget);
            const commentFingerprint = fingerprint(commentTarget);
            const commentKind = (kind === 'question' || kind === 'feature_idea' || kind === 'bug') ? kind : 'comment';
            recordCommentLogEntry(trimmed, commentKind);
            postEvent({ type: 'comment', url: location.href, targetId: commentTargetId, fingerprint: commentFingerprint, payload: { message: trimmed, commentKind: commentKind, hints: targetHints(commentTarget) } });
            captureScreenshotForPatch('comment', commentTargetId, commentFingerprint, location.href);
          }
        });
        return;
      }
      // Canvas content commenting (V1, snippet-only). A <canvas> is a pixel
      // buffer the customer's JS owns; we can't safely replace it (their JS
      // holds the element reference and will redraw into a now-detached node),
      // and the bitmap is opaque to the DOM. Treat it as a feedback surface
      // instead: open the comment popover anchored to the canvas, plus a
      // synchronous toDataURL snapshot to freeze the exact frame the reviewer
      // saw — animated canvases drift after click. See
      // Engineering/Spikes/Canvas content replacement — 2026-05-12.md.
      const canvasTarget = (element.tagName === 'CANVAS')
        ? element
        : (element.closest ? element.closest('canvas') : null);
      if (canvasTarget) {
        const canvasRect = (typeof canvasTarget.getBoundingClientRect === 'function')
          ? canvasTarget.getBoundingClientRect()
          : null;
        // Skip tiny / decorative canvases (fingerprinting pixels, 1x1 alignment
        // tricks) — they fall through to the page-level pin path so the
        // reviewer can still leave region-level feedback.
        if (!canvasRect || (canvasRect.width > 8 && canvasRect.height > 8)) {
          event.preventDefault();
          event.stopPropagation();
          // Synchronous frame freeze at click time. Cross-origin pixel data
          // (e.g. ctx.drawImage(externalImg) without CORS headers) taints the
          // canvas and toDataURL throws SecurityError. WebGL canvases without
          // preserveDrawingBuffer:true return a blank buffer. Catch both
          // silently and fall back to no per-canvas snapshot — the full-page
          // patch_screenshot still runs from captureScreenshotForPatch.
          var canvasSnapshotDataUrl = null;
          try {
            if (typeof canvasTarget.toDataURL === 'function') {
              canvasSnapshotDataUrl = canvasTarget.toDataURL('image/png');
            }
          } catch (_) {
            canvasSnapshotDataUrl = null;
          }
          const canvasLabel = canvasTarget.getAttribute('aria-label') || 'chart';
          showEditPopover({
            variant: 'comment',
            anchor: canvasTarget,
            targetType: 'image',
            targetLabel: canvasLabel,
            onSubmit: function(message, kind) {
              const trimmed = (message || '').trim();
              if (!trimmed) return;
              unsentChangeCount += 1;
              updateCount();
              rememberCommentPatch(canvasTarget, trimmed);
              const canvasTargetId = domPath(canvasTarget);
              const canvasFingerprint = fingerprint(canvasTarget);
              const commentKind = (kind === 'question' || kind === 'feature_idea' || kind === 'bug') ? kind : 'comment';
              recordCommentLogEntry(trimmed, commentKind);
              const canvasHints = targetHints(canvasTarget);
              canvasHints.tag = 'canvas';
              const canvasPayload = {
                message: trimmed,
                commentKind: commentKind,
                hints: canvasHints
              };
              if (canvasSnapshotDataUrl) {
                canvasPayload.canvasSnapshot = canvasSnapshotDataUrl;
              }
              postEvent({ type: 'comment', url: location.href, targetId: canvasTargetId, fingerprint: canvasFingerprint, payload: canvasPayload });
              captureScreenshotForPatch('comment', canvasTargetId, canvasFingerprint, location.href);
            }
          });
          return;
        }
      }
      // Page-level comment: reviewer clicked somewhere that isn't an editable
      // element (background whitespace, decorative div, anywhere). Drop a pin
      // at the click coordinates so they can leave region-level feedback like
      // "this hero feels too tall" or "we should add a CTA between these
      // sections." The pin is document-anchored (pageX/pageY) so it stays
      // attached to the same spot as the page scrolls / re-renders.
      event.preventDefault();
      event.stopPropagation();
      const pageX = (typeof event.pageX === 'number' && event.pageX >= 0) ? event.pageX : (event.clientX + (window.scrollX || 0));
      const pageY = (typeof event.pageY === 'number' && event.pageY >= 0) ? event.pageY : (event.clientY + (window.scrollY || 0));
      const pinId = 'page-comment-' + Math.round(pageX) + '-' + Math.round(pageY) + '-' + Date.now().toString(36);
      // Capture nearby context at click time so apps/cli's handoff markdown
      // can render \`(at x,y on /path, near "Hero headline")\` — without this
      // the dev sees the body with no idea which part of the page it was
      // about. See Copper/To-do/Page-level comment pins V1.1.md item #2.
      const clickTargetDomPath = (element && typeof domPath === 'function') ? domPath(element) : ('page:' + pinId);
      const nearbyTextSnippet = nearestTextAncestorText(element);
      const anchor = createPageCommentAnchor(pageX, pageY);
      showEditPopover({
        variant: 'comment',
        anchor: anchor,
        targetType: 'page',
        targetLabel: 'this spot on the page',
        onSubmit: function(message, kind) {
          const trimmed = (message || '').trim();
          if (!trimmed) {
            removePageCommentAnchor(anchor);
            return;
          }
          unsentChangeCount += 1;
          updateCount();
          rememberPageCommentPin(pinId, pageX, pageY, trimmed, anchor, currentRenderViewport());
          const commentKind = (kind === 'question' || kind === 'feature_idea' || kind === 'bug') ? kind : 'comment';
          recordCommentLogEntry(trimmed, commentKind);
          postEvent({
            type: 'comment',
            url: location.href,
            targetId: pinId,
            fingerprint: 'page-comment',
            payload: {
              message: trimmed,
              commentKind: commentKind,
              coords: { x: pageX, y: pageY },
              hints: { tag: 'page', domPath: clickTargetDomPath, nearbyText: nearbyTextSnippet }
            }
          });
          captureScreenshotForPatch('comment', pinId, 'page-comment', location.href);
        },
        onCancel: function() { removePageCommentAnchor(anchor); }
      });
      return;
    }

    if (element.tagName === 'IMG') {
      event.preventDefault();
      event.stopPropagation();
      const previousSrc = element.currentSrc || element.src || '';
      const existing = patchedImageEls.get(element);
      const originalSrc = existing ? existing.original : previousSrc;
      showEditPopover({
        variant: 'image',
        anchor: element,
        initialValue: previousSrc,
        originalValue: originalSrc,
        showBrowseSwitch: isNavigableClickTarget(element),
        onUpload: uploadSnippetAsset,
        onSubmit: function(nextSrc) {
          const trimmed = (nextSrc || '').trim();
          if (!trimmed || trimmed === previousSrc) return;
          applyReplacementImageSrc(element, trimmed);
          rememberImagePatch(element, originalSrc, trimmed);
          if (viewMode !== 'edited') setViewMode('edited');
          unsentChangeCount += 1;
          updateCount();
          const imageTargetId = domPath(element);
          const imageFingerprint = fingerprint(element);
          const imageFileName = trimmed.split('/').pop() || 'replacement-image';
          recordPhotoLogEntry(imageTargetId, originalSrc, trimmed, imageFileName);
          postEvent({ type: 'image_patch', url: location.href, targetId: imageTargetId, fingerprint: imageFingerprint, payload: { src: trimmed, previousSrc: originalSrc, fileName: imageFileName, hints: targetHints(element) } });
          captureScreenshotForPatch('image', imageTargetId, imageFingerprint, location.href);
        }
      });
      return;
    }

    // <lottie-player> / <dotlottie-player> host — separate dispatch because
    // the host isn't an <svg> (so nearestReplaceableSvg returns null) but the
    // reviewer perceives it as an editable icon. Open the same image-replace
    // popover anchored on the host element, warn that animation will be lost,
    // and on save swap the host wholesale for an <img>.
    const lottieHost = (function() {
      var node = element;
      var hops = 0;
      while (node && node.nodeType === 1 && hops < 4) {
        if (isLottiePlayerHost(node)) return node;
        node = node.parentElement;
        hops += 1;
      }
      return null;
    })();
    if (lottieHost) {
      event.preventDefault();
      event.stopPropagation();
      const hostTargetId = domPath(lottieHost);
      const hostFingerprint = fingerprint(lottieHost);
      const hostHints = targetHints(lottieHost);
      hostHints.replacedAnimatedSvg = true;
      showEditPopover({
        variant: 'image',
        anchor: lottieHost,
        initialValue: '',
        originalValue: '',
        warningBanner: 'Heads up: this icon is animated. Replacing it with an image will lose the animation.',
        showBrowseSwitch: isNavigableClickTarget(lottieHost),
        onUpload: uploadSnippetAsset,
        onSubmit: function(nextSrc) {
          const trimmed = (nextSrc || '').trim();
          if (!trimmed) return;
          const replacement = replaceHostWithImage(lottieHost, trimmed);
          if (!replacement) return;
          rememberImagePatch(replacement, '', trimmed);
          if (viewMode !== 'edited') setViewMode('edited');
          unsentChangeCount += 1;
          updateCount();
          const hostFileName = trimmed.split('/').pop() || 'replacement-image';
          recordPhotoLogEntry(hostTargetId, '', trimmed, hostFileName);
          postEvent({ type: 'image_patch', url: location.href, targetId: hostTargetId, fingerprint: hostFingerprint, payload: { src: trimmed, previousSrc: '', fileName: hostFileName, hints: hostHints } });
          captureScreenshotForPatch('image', hostTargetId, hostFingerprint, location.href);
        }
      });
      return;
    }

    const replaceableSvg = nearestReplaceableSvg(element);
    if (replaceableSvg) {
      event.preventDefault();
      event.stopPropagation();
      openSvgImageReplacePopover(replaceableSvg, isNavigableClickTarget(element));
      return;
    }

    // <video poster="..."> — V1 of video-and-poster replacement. The poster
    // attribute is a literal URL on the <video> element; functionally it's
    // the same shape as <img src="..."> and rides 100% on the existing
    // image-upload pipeline. The apply CLI can byte-rewrite poster="<old>"
    // in source on single match (same safety profile as text patches). A
    // <video> with no poster attribute falls through to the swallow at the
    // bottom (or to the comment-mode path above) — we don't silently add a
    // poster the reviewer didn't ask for. Replacing the video file itself
    // is out of V1 scope (server allowlist is image-only by magic-byte
    // check). See Copper/Engineering/Spikes/Video and poster replacement — 2026-05-12.md.
    if (element.tagName === 'VIDEO') {
      const currentPoster = element.getAttribute('poster') || '';
      if (currentPoster) {
        event.preventDefault();
        event.stopPropagation();
        const existingVideo = patchedImageEls.get(element);
        const originalPoster = existingVideo ? existingVideo.original : currentPoster;
        // Capture fingerprint + hints at click time. The hints flow through
        // capture serialization which adds the 'video-poster' marker string
        // the apply CLI greps for.
        const videoTargetId = domPath(element);
        const videoFingerprint = fingerprint(element);
        const videoHints = targetHints(element);
        videoHints.videoPoster = true;
        showEditPopover({
          variant: 'image',
          anchor: element,
          initialValue: currentPoster,
          originalValue: originalPoster,
          titleOverride: '🖼  Replace poster',
          showBrowseSwitch: isNavigableClickTarget(element),
          onUpload: uploadSnippetAsset,
          onSubmit: function(nextSrc) {
            const trimmed = (nextSrc || '').trim();
            if (!trimmed || trimmed === currentPoster) return;
            element.setAttribute('poster', trimmed);
            rememberImagePatch(element, originalPoster, trimmed);
            if (viewMode !== 'edited') setViewMode('edited');
            unsentChangeCount += 1;
            updateCount();
            const videoFileName = trimmed.split('/').pop() || 'replacement-poster';
            recordPhotoLogEntry(videoTargetId, originalPoster, trimmed, videoFileName);
            postEvent({ type: 'image_patch', url: location.href, targetId: videoTargetId, fingerprint: videoFingerprint, payload: { src: trimmed, previousSrc: originalPoster, fileName: videoFileName, hints: videoHints } });
            captureScreenshotForPatch('image', videoTargetId, videoFingerprint, location.href);
          }
        });
        return;
      }
      // No poster — fall through. The only edit affordance V1 offers on a
      // <video> is poster replacement; if there is no poster, drop into the
      // bottom "swallow" branch. Reviewer who wants to leave feedback on a
      // poster-less video can switch to comment mode.
    }

    // CSS-background-image replacement (V1, snippet-only). The reviewer clicked
    // an element whose visual content comes from a single-url() computed
    // background-image — typically a <section class="hero"> or card thumbnail.
    // Open the image popover, swap the inline background-image on save, and
    // post an image_patch with cssBackgroundImage=true so apps/cli routes it
    // through the 'css-background' branch (rather than the 'replaced-svg' or
    // tag-typed <img> path). See
    // Copper/Engineering/Spikes/CSS background images as replaceable — 2026-05-12.md.
    const bgUrl = cssBackgroundImageUrl(element);
    if (bgUrl) {
      event.preventDefault();
      event.stopPropagation();
      const existingBgEntry = patchedImageEls.get(element);
      const originalBgUrl = (existingBgEntry && existingBgEntry.cssBackground)
        ? existingBgEntry.original
        : bgUrl;
      const bgTargetId = domPath(element);
      const bgFingerprint = fingerprint(element);
      const bgHints = targetHints(element);
      showEditPopover({
        variant: 'image',
        anchor: element,
        initialValue: bgUrl,
        originalValue: originalBgUrl,
        showBrowseSwitch: isNavigableClickTarget(element),
        onUpload: uploadSnippetAsset,
        onSubmit: function(nextSrc) {
          const trimmed = (nextSrc || '').trim();
          if (!trimmed || trimmed === bgUrl) return;
          replaceBackgroundImageSrc(element, trimmed);
          rememberImagePatch(element, originalBgUrl, trimmed, { cssBackground: true });
          if (viewMode !== 'edited') setViewMode('edited');
          unsentChangeCount += 1;
          updateCount();
          const bgFileName = trimmed.split('/').pop() || 'replacement-image';
          recordPhotoLogEntry(bgTargetId, originalBgUrl, trimmed, bgFileName);
          postEvent({ type: 'image_patch', url: location.href, targetId: bgTargetId, fingerprint: bgFingerprint, payload: { src: trimmed, previousSrc: originalBgUrl, fileName: bgFileName, hints: bgHints } });
          captureScreenshotForPatch('image', bgTargetId, bgFingerprint, location.href);
        }
      });
      return;
    }

    // Icon-font (A2): same shape as the SVG branch. Capture fingerprint +
    // hints BEFORE the swap (the class names are how apply-on-load and the
    // dev-side brake-tap re-find the element — once we replace the <i> with
    // an <img>, those class tokens are gone).
    if (isReplaceableIconFont(element, element.ownerDocument && element.ownerDocument.defaultView)) {
      event.preventDefault();
      event.stopPropagation();
      const iconTargetId = domPath(element);
      const iconFingerprint = fingerprint(element);
      const iconHints = targetHints(element);
      const iconEl = element;
      showEditPopover({
        variant: 'image',
        anchor: iconEl,
        initialValue: '',
        originalValue: '',
        showBrowseSwitch: isNavigableClickTarget(iconEl),
        onUpload: uploadSnippetAsset,
        onSubmit: function(nextSrc) {
          const trimmed = (nextSrc || '').trim();
          if (!trimmed) return;
          const replacement = replaceIconFontWithImage(iconEl, trimmed);
          if (!replacement) return;
          rememberImagePatch(replacement, '', trimmed);
          if (viewMode !== 'edited') setViewMode('edited');
          unsentChangeCount += 1;
          updateCount();
          const iconFileName = trimmed.split('/').pop() || 'replacement-image';
          recordPhotoLogEntry(iconTargetId, '', trimmed, iconFileName);
          postEvent({ type: 'image_patch', url: location.href, targetId: iconTargetId, fingerprint: iconFingerprint, payload: { src: trimmed, previousSrc: '', fileName: iconFileName, hints: iconHints } });
          captureScreenshotForPatch('image', iconTargetId, iconFingerprint, location.href);
        }
      });
      return;
    }

    if (isEditableText(element)) {
      event.preventDefault();
      event.stopPropagation();
      const previousText = (element.textContent || '').replace(/\\s+/g, ' ').trim();
      const existing = patchedTextEls.get(element);
      const originalText = existing ? existing.original : previousText;
      // Link href editing V1 ([[Link href editing — 2026-05-12]]): resolve the
      // click target's closest <a>. closest('a') so clicking on a span
      // inside <a><span>label</span></a> still surfaces the href row.
      const anchorEl = element.closest ? element.closest('a') : null;
      const previousHref = editableHrefFor(anchorEl);
      // Existing href patch on the SAME anchor — keep the original captured
      // pre-review so view-toggle reverts all the way back, not just to the
      // last edit.
      const originalHref = (existing && existing.hrefAnchor === anchorEl && existing.originalHref != null)
        ? existing.originalHref
        : (previousHref || '');
      const showHrefRow = anchorEl && previousHref != null;
      // SVG wordmark sub-case: clicked element is a <text> inside an <svg>.
      // isReplaceableSvg rejected the wrapping <svg> because of the <text>
      // descendant, so the direct image-replace branch above didn't fire.
      // Offer the reviewer a "Replace whole image" secondary action that
      // bypasses that rejection and opens the image-replace popover on the
      // wrapping <svg>. See [[Inline SVG wordmark replacement — 2026-05-12]].
      let secondaryAction = null;
      const elementTag = element.tagName && element.tagName.toLowerCase ? element.tagName.toLowerCase() : '';
      if (elementTag === 'text' && element.closest) {
        const wrappingSvg = element.closest('svg');
        if (wrappingSvg && isWordmarkSvgReplaceable(wrappingSvg)) {
          secondaryAction = {
            label: 'Replace whole image',
            onClick: function() { openSvgImageReplacePopover(wrappingSvg, isNavigableClickTarget(element)); }
          };
        }
      }
      showEditPopover({
        variant: 'text',
        anchor: element,
        initialValue: previousText,
        originalValue: originalText,
        hrefInitialValue: showHrefRow ? previousHref : undefined,
        hrefOriginalValue: showHrefRow ? originalHref : undefined,
        secondaryAction: secondaryAction,
        showBrowseSwitch: isNavigableClickTarget(element),
        onSubmit: function(text, _kind, hrefValue) {
          const trimmed = (text || '').trim();
          const textChanged = trimmed && trimmed !== previousText;
          // Empty href on submit is treated as "didn't edit" per spike § 5.2.
          const submittedHref = typeof hrefValue === 'string' ? hrefValue.trim() : '';
          const hrefChanged = Boolean(showHrefRow && submittedHref && submittedHref !== previousHref);
          if (!textChanged && !hrefChanged) return;
          // Apply text and href deltas independently.
          const finalText = textChanged ? trimmed : previousText;
          if (textChanged) element.textContent = trimmed;
          if (hrefChanged) {
            try { anchorEl.setAttribute('href', submittedHref); } catch (_) {}
          }
          const hrefPatch = hrefChanged
            ? { anchor: anchorEl, originalHref: originalHref, editedHref: submittedHref }
            : null;
          rememberTextPatch(element, originalText, finalText, hrefPatch);
          if (viewMode !== 'edited') setViewMode('edited');
          unsentChangeCount += 1;
          updateCount();
          const textTargetId = domPath(element);
          const textFingerprint = fingerprint(element);
          recordTextLogEntry(textTargetId, originalText, finalText);
          const payload = { text: finalText, previousText: originalText, hints: targetHints(element) };
          if (hrefChanged) {
            // Hint to previousHref is the literal value at click time, NOT
            // a normalized URL — apply CLI byte-matches against source.
            payload.href = submittedHref;
            payload.previousHref = previousHref || '';
          }
          postEvent({ type: 'text_patch', url: location.href, targetId: textTargetId, fingerprint: textFingerprint, payload: payload });
          captureScreenshotForPatch('text', textTargetId, textFingerprint, location.href);
        }
      });
      return;
    }

    // No editable target matched (typical case: an inline <svg> icon inside a
    // <button> or <a> wrapping clickable card). The reviewer is in Edit/Comment
    // mode marking up the page, not operating it — swallow the click so the
    // customer's onClick handlers don't navigate or advance the page behind us.
    // Browse mode and Original-view both early-returned above and are unaffected.
    event.preventDefault();
    event.stopPropagation();
  }

  // ---- Activation handshake ----
  function readActivationTokenFromLocation() {
    const search = location.search || '';
    if (search.length > 1) {
      const queryParams = new URLSearchParams(search.slice(1));
      const queryToken = queryParams.get(ACTIVATION_PARAM);
      if (queryToken) return { source: 'query', token: queryToken };
    }
    // Hash forms: '#__jetti=token' (bare) or '#/path?__jetti=token' (after route).
    const hash = location.hash || '';
    if (hash.length > 1) {
      const fragment = hash.slice(1);
      const idx = fragment.indexOf('?');
      const tail = idx >= 0 ? fragment.slice(idx + 1) : fragment.indexOf('=') >= 0 ? fragment : '';
      if (tail) {
        const hashParams = new URLSearchParams(tail);
        const hashToken = hashParams.get(ACTIVATION_PARAM);
        if (hashToken) return { source: 'hash', token: hashToken };
      }
    }
    return null;
  }

  function readPreviewTokenFromLocation() {
    // Developer preview is activated by ?__jettiPreview=<own_xxx> on the customer's
    // installed site. Mirrors readActivationTokenFromLocation but for the preview
    // path so reviewer activation and dev preview can't collide on a single URL.
    const search = location.search || '';
    if (search.length > 1) {
      const queryParams = new URLSearchParams(search.slice(1));
      const queryToken = queryParams.get(ACTIVATION_PARAM_PREVIEW);
      if (queryToken) return queryToken;
    }
    const hash = location.hash || '';
    if (hash.length > 1) {
      const fragment = hash.slice(1);
      const idx = fragment.indexOf('?');
      const tail = idx >= 0 ? fragment.slice(idx + 1) : fragment.indexOf('=') >= 0 ? fragment : '';
      if (tail) {
        const hashParams = new URLSearchParams(tail);
        const hashToken = hashParams.get(ACTIVATION_PARAM_PREVIEW);
        if (hashToken) return hashToken;
      }
    }
    return null;
  }

  function scrubPreviewTokenFromUrl() {
    try {
      const url = new URL(location.href);
      let mutated = false;
      if (url.searchParams.has(ACTIVATION_PARAM_PREVIEW)) {
        url.searchParams.delete(ACTIVATION_PARAM_PREVIEW);
        mutated = true;
      }
      if (url.hash && url.hash.indexOf(ACTIVATION_PARAM_PREVIEW) !== -1) {
        const fragment = url.hash.slice(1);
        const idx = fragment.indexOf('?');
        if (idx >= 0) {
          const beforeQuery = fragment.slice(0, idx);
          const params = new URLSearchParams(fragment.slice(idx + 1));
          if (params.has(ACTIVATION_PARAM_PREVIEW)) {
            params.delete(ACTIVATION_PARAM_PREVIEW);
            const tail = params.toString();
            url.hash = '#' + beforeQuery + (tail ? '?' + tail : '');
            mutated = true;
          }
        } else if (fragment.indexOf('=') >= 0) {
          const params = new URLSearchParams(fragment);
          if (params.has(ACTIVATION_PARAM_PREVIEW)) {
            params.delete(ACTIVATION_PARAM_PREVIEW);
            const remaining = params.toString();
            url.hash = remaining ? '#' + remaining : '';
            mutated = true;
          }
        }
      }
      if (mutated) {
        history.replaceState(history.state, document.title, url.pathname + url.search + url.hash);
      }
    } catch (_) {}
  }

  function readParticipantFromLocation() {
    const search = location.search || '';
    if (search.length > 1) {
      const queryParams = new URLSearchParams(search.slice(1));
      const value = queryParams.get(PARTICIPANT_PARAM);
      if (value) return value;
    }
    const hash = location.hash || '';
    if (hash.length > 1) {
      const fragment = hash.slice(1);
      const idx = fragment.indexOf('?');
      const tail = idx >= 0 ? fragment.slice(idx + 1) : fragment.indexOf('=') >= 0 ? fragment : '';
      if (tail) {
        const hashParams = new URLSearchParams(tail);
        const value = hashParams.get(PARTICIPANT_PARAM);
        if (value) return value;
      }
    }
    return null;
  }

  function scrubParticipantFromUrl() {
    try {
      const url = new URL(location.href);
      let mutated = false;
      if (url.searchParams.has(PARTICIPANT_PARAM)) {
        url.searchParams.delete(PARTICIPANT_PARAM);
        mutated = true;
      }
      if (url.hash && url.hash.indexOf(PARTICIPANT_PARAM) !== -1) {
        const fragment = url.hash.slice(1);
        const idx = fragment.indexOf('?');
        if (idx >= 0) {
          const beforeQuery = fragment.slice(0, idx);
          const params = new URLSearchParams(fragment.slice(idx + 1));
          if (params.has(PARTICIPANT_PARAM)) {
            params.delete(PARTICIPANT_PARAM);
            const tail = params.toString();
            url.hash = '#' + beforeQuery + (tail ? '?' + tail : '');
            mutated = true;
          }
        } else if (fragment.indexOf('=') >= 0) {
          const params = new URLSearchParams(fragment);
          if (params.has(PARTICIPANT_PARAM)) {
            params.delete(PARTICIPANT_PARAM);
            const remaining = params.toString();
            url.hash = remaining ? '#' + remaining : '';
            mutated = true;
          }
        }
      }
      if (mutated) {
        history.replaceState(history.state, document.title, url.pathname + url.search + url.hash);
      }
    } catch (_) {
      // best-effort URL scrub
    }
  }

  function scrubActivationFromUrl() {
    try {
      const url = new URL(location.href);
      let mutated = false;
      if (url.searchParams.has(ACTIVATION_PARAM)) {
        url.searchParams.delete(ACTIVATION_PARAM);
        mutated = true;
      }
      if (url.hash && url.hash.indexOf(ACTIVATION_PARAM) !== -1) {
        const fragment = url.hash.slice(1);
        const idx = fragment.indexOf('?');
        if (idx >= 0) {
          const beforeQuery = fragment.slice(0, idx);
          const params = new URLSearchParams(fragment.slice(idx + 1));
          if (params.has(ACTIVATION_PARAM)) {
            params.delete(ACTIVATION_PARAM);
            const tail = params.toString();
            url.hash = '#' + beforeQuery + (tail ? '?' + tail : '');
            mutated = true;
          }
        } else if (fragment.indexOf('=') >= 0) {
          const params = new URLSearchParams(fragment);
          if (params.has(ACTIVATION_PARAM)) {
            params.delete(ACTIVATION_PARAM);
            const remaining = params.toString();
            url.hash = remaining ? '#' + remaining : '';
            mutated = true;
          }
        }
      }
      if (mutated) {
        history.replaceState(history.state, document.title, url.pathname + url.search + url.hash);
      }
    } catch (_) {
      // best-effort URL scrub
    }
  }

  function readStoredActivation() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function persistActivation(record) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
    } catch (_) {
      // ignore storage failures
    }
  }

  function clearStoredActivation() {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch (_) {
      // ignore
    }
  }

  async function authorizeReviewer() {
    let response;
    try {
      response = await fetch(apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/authorize-reviewer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
    } catch (error) {
      console.warn('[Jetti] activation request failed', error);
      return null;
    }
    if (!response.ok) {
      console.warn('[Jetti] activation rejected', response.status);
      return null;
    }
    try {
      const body = await response.json();
      applyVibeAssistFromBody(body);
      return body;
    } catch (_) {
      return null;
    }
  }

  function activate(viewSession) {
    if (activated) return;
    activated = true;
    session = viewSession;
    if (viewSession && viewSession.developerPreview) {
      // Build the walkthrough's flat-list view of patches BEFORE the top bar
      // renders so the "Walk through N edits" button can include the count.
      walkthroughChanges = buildWalkthroughChanges(viewSession.patches);
    } else {
      walkthroughChanges = [];
    }
    // V3 inner-mobile-preview mode (same-origin iframe): the snippet is
    // running inside the parent snippet's mobile preview takeover iframe.
    // Suppress own chrome (parent renders it), suppress own heartbeats
    // (parent is the presence source), but still attach editing/comment
    // handlers and replay patches so the reviewer can actually leave
    // feedback. Announce ready so the parent drops its loading state.
    // See [[Mobile preview V3 — same-origin iframe — 2026-05-19]].
    if (!IS_INNER_MOBILE_PREVIEW) {
      renderTopBar(viewSession);
    } else {
      try {
        window.parent.postMessage(
          { source: 'jetti-embed-mobile', kind: 'ready' },
          '*'
        );
      } catch (_) { /* parent gone or cross-origin restricted */ }
    }
    // Replay server-side patches on every activation so the reviewer (and the
    // dev-preview path) sees prior edits after a full page reload or SPA nav.
    // Without this, a reviewer hitting browser back to a page they had edited
    // earlier in the session saw the customer's untouched original — patches
    // lived on the server but the DOM wasn't replayed. Intentionally does NOT
    // seed sessionPatchLog or unsentChangeCount; see the comment above
    // sessionPatchLog for why the send modal must only reflect this page-load.
    applyPersistedPatches(viewSession.patches);
    hookSpaReapply(viewSession.patches);
    // If this window is the Jetti mobile-preview popup, surface a banner if
    // any silent-fidelity signals are present (Safari ignored popup size,
    // customer redirected to a different origin, etc.). Non-blocking — the
    // reviewer can still leave comments, but they know the preview may not
    // be accurate. See [[Mobile preview toggle V2 — snippet mode —
    // 2026-05-19]] § Risk pass.
    try { checkMobilePreviewSanity(); } catch (_) { /* boot-time check is best-effort */ }
    if (viewSession && viewSession.developerPreview) {
      // Read-only mode: skip the editor click handler, popovers, send button.
      // If we landed on this page via a dashboard "View →" deep link (or
      // mid-walkthrough cross-page navigation), pick up the editId and pop
      // the side panel on that step. Defer to a microtask so applyPersisted
      // has finished overwriting nodes and the selector resolves to the
      // patched element, not a stale pre-patch one.
      if (typeof Promise === 'function') {
        Promise.resolve().then(consumeWalkthroughDeepLink);
      } else {
        consumeWalkthroughDeepLink();
      }
      return;
    }
    attachEditingHandlers();
  }

  function recordTextLogEntry(targetId, original, value) {
    sessionPatchLog.text[targetId] = {
      pageUrl: location.href,
      originalValue: original || '',
      newValue: value || '',
      vibe: ''
    };
  }

  function recordPhotoLogEntry(targetId, original, value, fileName) {
    sessionPatchLog.photos[targetId] = {
      pageUrl: location.href,
      originalValue: original || '',
      newValue: value || '',
      fileName: fileName || (value ? String(value).split('/').pop() : '') || '',
      assetUrl: value || ''
    };
  }

  function recordCommentLogEntry(body, kind) {
    sessionPatchLog.comments.push({
      pageUrl: location.href,
      body: body || '',
      kind: kind || 'comment'
    });
  }

  function shortPathFromUrl(rawUrl) {
    if (!rawUrl) return '/';
    try {
      const parsed = new URL(rawUrl, location.origin);
      const path = parsed.pathname || '/';
      return path === '' ? '/' : path;
    } catch (_) {
      return rawUrl;
    }
  }

  function truncateForSummary(input, limit) {
    const trimmed = (input == null ? '' : String(input)).trim();
    const max = typeof limit === 'number' ? limit : 90;
    if (!trimmed) return '';
    if (trimmed.length <= max) return trimmed;
    return trimmed.slice(0, max - 1).replace(/\s+$/, '') + '…';
  }

  async function authorizeDeveloperPreview(ownerToken) {
    let response;
    try {
      response = await fetch(apiOrigin + '/api/snippet/' + encodeURIComponent(snippetToken) + '/authorize-developer-preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ownerToken: ownerToken })
      });
    } catch (error) {
      console.warn('[Jetti] dev preview activation failed', error);
      return null;
    }
    if (!response.ok) {
      console.warn('[Jetti] dev preview rejected', response.status);
      return null;
    }
    try { return await response.json(); }
    catch (_) { return null; }
  }

  function findElementForPatch(hints, fallbackText) {
    // Walk selectorHints in order. Each hint is either a CSS selector that the
    // capture pipeline emitted at edit-time, or a verbatim text snippet (older
    // hint format). Return the first element that resolves; prefer
    // unique-textContent matches over ambiguous selectors.
    if (!Array.isArray(hints)) return null;
    const fallback = (fallbackText || '').trim();
    for (let i = 0; i < hints.length; i += 1) {
      const hint = hints[i];
      if (typeof hint !== 'string' || !hint || hint.length > 400) continue;
      let els = null;
      try { els = document.querySelectorAll(hint); }
      catch (_) { els = null; }
      if (els && els.length > 0) {
        if (els.length === 1) return els[0];
        if (fallback) {
          for (let j = 0; j < els.length; j += 1) {
            if ((els[j].textContent || '').trim() === fallback) return els[j];
          }
        }
        return els[0];
      }
      // Hint was a verbatim text snippet — sweep leaf elements for an exact match.
      if (hint === fallback && fallback) {
        const candidates = document.querySelectorAll(
          'h1,h2,h3,h4,h5,h6,p,span,a,button,li,strong,em,td,th,label,div,small'
        );
        for (let j = 0; j < candidates.length; j += 1) {
          const c = candidates[j];
          if (c.children.length === 0 && (c.textContent || '').trim() === fallback) return c;
        }
      }
    }
    return null;
  }

  function patchAppliesToCurrentPath(pageUrl) {
    if (!pageUrl) return false;
    let candidatePath = pageUrl;
    try { candidatePath = new URL(pageUrl, location.origin).pathname; }
    catch (_) {}
    return candidatePath === location.pathname;
  }

  // Detect meta-target patches via either the explicit "target" field
  // (stored on text patches by the capture layer) or the "meta:*" marker
  // string the server surfaces in selectorHints. We need both because
  // photo patches do not carry a "target" field — their meta-ness only
  // shows up in selectorHints (see capture/events.ts selectorHintsFromCapture).
  function metaTargetFromPatch(patch) {
    if (!patch) return '';
    if (typeof patch.target === 'string' && patch.target.indexOf('meta:') === 0) return patch.target;
    var hints = Array.isArray(patch.selectorHints) ? patch.selectorHints : [];
    for (var hi = 0; hi < hints.length; hi += 1) {
      var raw = hints[hi];
      if (typeof raw === 'string' && raw.indexOf('meta:') === 0) return raw;
    }
    return '';
  }

  function applyPersistedPatches(patches) {
    if (!patches || typeof patches !== 'object') return;
    const textPatches = patches.text || {};
    Object.keys(textPatches).forEach((id) => {
      const p = textPatches[id];
      if (!p || p.status !== 'active') return;
      if (!patchAppliesToCurrentPath(p.pageUrl)) return;
      var metaTarget = metaTargetFromPatch(p);
      if (metaTarget) {
        // Cache the original before the very first overwrite so the
        // view-toggle can flip back. Skip if we already have a cached
        // value (re-application from SPA nav must not clobber the cache).
        if (originalMetadata[metaTarget] == null) {
          originalMetadata[metaTarget] = readCurrentMetadata()[metaTarget] || '';
        }
        applyMetadataChangeToDom(metaTarget, p.newValue || '');
        // Reapply doesn't re-count toward unsent (the server already has
        // this patch); but we record the entry so the view-toggle can
        // restore it.
        unsentMetadataChanges[metaTarget] = {
          previousValue: p.originalValue || originalMetadata[metaTarget] || '',
          newValue: p.newValue || ''
        };
        markMetadataEditedFlag();
        return;
      }
      const el = findElementForPatch(p.selectorHints || [], p.originalValue);
      if (el) {
        // Refuse to apply a text patch to an element that has child elements —
        // \`el.textContent = ...\` would destroy the entire subtree. This catches
        // capture-time bugs where selectorHints landed on a wrapper instead of
        // the leaf the reviewer actually clicked. Symptom of the unguarded
        // version: a long edit replaces the page header / dashboard wrapper
        // and the visible body collapses to a single text node. See
        // [[Text patch wipes wrapper subtree when selector resolves to a container — 2026-05-20]].
        if (el.children.length > 0) {
          console.warn('[Jetti] skipping text patch ' + id + ' — selector resolved to a container with ' + el.children.length + ' child elements; applying would wipe nested DOM');
          return;
        }
        // Link href editing V1 ([[Link href editing — 2026-05-12]]): when the
        // persisted patch carries originalHref/newHref, re-apply the href on
        // the resolved element's closest <a> so reviewer view-toggle and the
        // browser display reflect the prior session's link change.
        const anchorEl = (typeof p.newHref === 'string' && typeof p.originalHref === 'string' && el.closest)
          ? el.closest('a')
          : null;
        const hrefPatch = anchorEl
          ? { anchor: anchorEl, originalHref: p.originalHref, editedHref: p.newHref }
          : null;
        rememberTextPatch(el, p.originalValue || el.textContent || '', p.newValue || '', hrefPatch);
        el.textContent = p.newValue || '';
        if (anchorEl && typeof p.newHref === 'string') {
          try { anchorEl.setAttribute('href', p.newHref); } catch (_) {}
        }
      }
    });
    const photoPatches = patches.photos || {};
    Object.keys(photoPatches).forEach((id) => {
      const p = photoPatches[id];
      if (!p || p.status !== 'active') return;
      if (!patchAppliesToCurrentPath(p.pageUrl)) return;
      const replacementUrl = p.assetUrl || p.newValue;
      if (!replacementUrl) return;
      var metaTarget = metaTargetFromPatch(p);
      if (metaTarget === 'meta:og:image') {
        if (originalMetadata[metaTarget] == null) {
          originalMetadata[metaTarget] = readCurrentMetadata()[metaTarget] || '';
        }
        applyMetadataChangeToDom(metaTarget, replacementUrl);
        unsentMetadataChanges[metaTarget] = {
          previousValue: p.originalValue || originalMetadata[metaTarget] || '',
          newValue: replacementUrl
        };
        markMetadataEditedFlag();
        return;
      }
      const el = findElementForPatch(p.selectorHints || [], p.originalValue);
      if (!el) return;
      if (el.tagName === 'IMG') {
        rememberImagePatch(el, p.originalValue || el.getAttribute('src') || '', replacementUrl);
        applyReplacementImageSrc(el, replacementUrl);
        return;
      }
      // Reviewer replaced an inline <svg> last session; on this page load the
      // customer's app re-rendered the original SVG. Re-do the swap so the
      // edited view sticks across reloads and SPA route changes.
      if (el.tagName && el.tagName.toLowerCase() === 'svg' && isReplaceableSvg(el)) {
        const replacement = replaceSvgWithImage(el, replacementUrl);
        if (replacement) rememberImagePatch(replacement, '', replacementUrl);
        return;
      }
      // <video poster> patches: replay the poster attribute swap. Same shape
      // as <img> but on a <video> — the originalValue is the previous poster
      // URL so apply-on-load can re-resolve across SPA navigations.
      if (el.tagName === 'VIDEO') {
        rememberImagePatch(el, p.originalValue || el.getAttribute('poster') || '', replacementUrl);
        el.setAttribute('poster', replacementUrl);
        return;
      }
      // Reviewer replaced a CSS background-image last session. Selector hints
      // are the authoritative marker (the runtime check on the resolved
      // element's getComputedStyle could match a different element that also
      // happens to paint a background). Replay via replaceBackgroundImageSrc
      // so view-toggle picks it up the same way as a fresh edit.
      const hintsList = Array.isArray(p.selectorHints) ? p.selectorHints : [];
      const isCssBg = hintsList.some(function(h) { return typeof h === 'string' && h === 'css-background'; });
      if (isCssBg) {
        replaceBackgroundImageSrc(el, replacementUrl);
        rememberImagePatch(el, p.originalValue || '', replacementUrl, { cssBackground: true });
        return;
      }
      // Same for icon-font swaps (A2): the customer's framework re-rendered
      // the original <i class="fa fa-cog"> / <span class="material-icons">,
      // so re-run replaceIconFontWithImage to restore the reviewer's swap.
      if (el.tagName && el.tagName.toLowerCase() !== 'svg' && isReplaceableIconFont(el, el.ownerDocument && el.ownerDocument.defaultView)) {
        const replacement = replaceIconFontWithImage(el, replacementUrl);
        if (replacement) rememberImagePatch(replacement, '', replacementUrl);
      }
    });
    // Iframe-src patches (V1, snippet-only). Replay reviewer URL swaps so
    // the right embed is showing on reload / SPA navigation, just like text
    // and image patches above. Skip if the page doesn't match — multi-page
    // SPAs may persist patches that belong to a different route.
    const iframePatches = patches.iframes || {};
    Object.keys(iframePatches).forEach((id) => {
      const p = iframePatches[id];
      if (!p || p.status !== 'active') return;
      if (!patchAppliesToCurrentPath(p.pageUrl)) return;
      const el = findElementForPatch(p.selectorHints || [], p.originalSrc);
      if (!el || el.tagName !== 'IFRAME') return;
      if (p.newSrc) {
        try { el.setAttribute('src', p.newSrc); }
        catch (_) {}
      }
    });
    // Page-level comment pins: replay any persisted page-level comments (coord-
    // anchored, not element-anchored) so their pins reappear across reloads /
    // SPA navigation, scoped to the current page. \`renderViewport\` (optional —
    // legacy pins don't carry it) feeds the viewport filter inside
    // applyPageCommentPinPathVisibility; undefined = show everywhere.
    const commentPatches = Array.isArray(patches.comments) ? patches.comments : [];
    for (var ci = 0; ci < commentPatches.length; ci += 1) {
      const c = commentPatches[ci];
      if (!c || !c.coords) continue;
      if (!patchAppliesToCurrentPath(c.pageUrl)) continue;
      if (pageCommentPins.has(c.elementId)) continue;
      const pinViewport = (c.renderViewport === 'mobile' || c.renderViewport === 'desktop') ? c.renderViewport : undefined;
      rememberPageCommentPin(c.elementId, c.coords.x, c.coords.y, c.body || '', null, pinViewport);
    }
    applyPageCommentPinPathVisibility();
  }

  let spaReapplyHandle = null;
  function hookSpaReapply(patches) {
    // Customer SPAs unmount/remount components on internal nav, dropping our
    // text/image overrides. Re-apply on every nav signal with a small delay so
    // the framework's render cycle settles first. The 50ms then 250ms cascade
    // catches both same-tick router transitions and slower hydration repaints.
    function reapply() {
      try { applyPersistedPatches(patches); } catch (_) {}
      // Same hydration window: iframe overlays anchor to bounding rects that
      // shift when the customer's app rebuilds the page. Repaint after the
      // patches re-apply so the overlay's coords match the new iframe rect.
      try { paintIframeOverlays(); } catch (_) {}
    }
    function schedule() {
      if (spaReapplyHandle) clearTimeout(spaReapplyHandle);
      spaReapplyHandle = window.setTimeout(() => {
        reapply();
        window.setTimeout(reapply, 250);
      }, 50);
    }
    window.addEventListener('popstate', schedule);
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function() {
      const result = origPush.apply(this, arguments);
      schedule();
      return result;
    };
    history.replaceState = function() {
      const result = origReplace.apply(this, arguments);
      schedule();
      return result;
    };
  }

  async function tryActivate() {
    // Developer preview takes precedence over reviewer activation: if the URL
    // carries an ownerToken, we're in read-only preview mode regardless of any
    // stored reviewer activation. Stale reviewer activation is not cleared so
    // the dev can flip back to the reviewer link without losing state.
    const previewToken = readPreviewTokenFromLocation();
    if (previewToken) {
      const auth = await authorizeDeveloperPreview(previewToken);
      if (auth) {
        // Remember the owner token before scrubbing so the walkthrough can
        // build cross-page navigation URLs (?__jettiPreview=<token>).
        walkthroughOwnerToken = previewToken;
        walkthroughParticipants = Array.isArray(auth.participants) ? auth.participants : [];
        scrubPreviewTokenFromUrl();
        activate({
          sessionName: auth.sessionName || '',
          domain: auth.domain || '',
          ownerDashboardLink: auth.ownerDashboardLink || '',
          patches: auth.patches,
          developerPreview: true,
          mode: 'developer-preview'
        });
      }
      return;
    }

    const fromUrl = readActivationTokenFromLocation();
    if (fromUrl && fromUrl.token === snippetToken) {
      // Capture the participant id from the URL BEFORE the authorize-reviewer
      // POST so subsequent capture events ride out with the right stamp.
      const urlParticipantId = readParticipantFromLocation();
      if (urlParticipantId) participantId = urlParticipantId;
      const result = await authorizeReviewer();
      if (result) {
        const record = {
          activatedAt: new Date().toISOString(),
          sessionToken: snippetToken,
          sessionName: result.sessionName || '',
          domain: result.domain || '',
          reviewerName: result.reviewerName || '',
          mode: result.mode || 'snippet',
          creatorEmail: result.creatorEmail || '',
          patches: result.patches || null,
          participantId: participantId || ''
        };
        persistActivation(record);
        scrubActivationFromUrl();
        scrubParticipantFromUrl();
        activate(record);
      }
      return;
    }

    const stored = readStoredActivation();
    if (stored && stored.sessionToken === snippetToken) {
      // Re-hydrate the participant id from the prior activation so a navigation
      // on the customer site keeps the reviewer's identity attached.
      if (stored.participantId && !participantId) participantId = stored.participantId;
      const result = await authorizeReviewer();
      if (result) {
        const record = {
          activatedAt: stored.activatedAt || new Date().toISOString(),
          sessionToken: snippetToken,
          sessionName: result.sessionName || stored.sessionName || '',
          domain: result.domain || stored.domain || '',
          reviewerName: result.reviewerName || stored.reviewerName || '',
          mode: result.mode || stored.mode || 'snippet',
          creatorEmail: result.creatorEmail || '',
          patches: result.patches || null,
          participantId: participantId || stored.participantId || ''
        };
        persistActivation(record);
        activate(record);
      } else {
        clearStoredActivation();
      }
    }
  }

  // ---- Diagnostic posts (always-on, even when dormant). The owner monitor
  // depends on these even for unauthenticated visitors so the install proof
  // and SPA visit tracking keep working without leaking the editing UI.
  postEvent({ type: 'install_ping', url: location.href, payload: { installContext: Object.assign({}, collectClientMetadata(), { snippetVersion: SNIPPET_VERSION, documentReadyState: document.readyState }) } });

  function emitSpaPageVisit(source) {
    const href = location.href;
    const now = nowMs();
    if (href === lastSpaHref && now - lastSpaTime < SPA_DEBOUNCE_MS) return;
    lastSpaHref = href;
    lastSpaTime = now;
    postEvent({ type: 'page_visit', url: href, payload: { title: document.title, source: source } });
  }

  const originalPushState = history.pushState;
  const originalReplaceState = history.replaceState;
  history.pushState = function() {
    const result = originalPushState.apply(this, arguments);
    emitSpaPageVisit('spa-pushstate');
    return result;
  };
  history.replaceState = function() {
    const result = originalReplaceState.apply(this, arguments);
    emitSpaPageVisit('spa-replacestate');
    return result;
  };
  window.addEventListener('popstate', () => {
    emitSpaPageVisit('spa-popstate');
  });

  window.addEventListener('pagehide', flushOnUnload);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushOnUnload();
  });

  // Inner mobile preview: skip page_visit + heartbeats. The parent snippet
  // is the single presence source for the session; firing duplicate
  // page_visit / heartbeat from inside the iframe would double-count
  // presence on the owner dashboard. The inner still tryActivate()'s so
  // editing handlers attach.
  if (!IS_INNER_MOBILE_PREVIEW) {
    postEvent({ type: 'page_visit', url: location.href, payload: { title: document.title } });
    lastSpaHref = location.href;
    lastSpaTime = nowMs();
    heartbeatHandle = window.setInterval(() => postEvent({ type: 'heartbeat', url: location.href, payload: heartbeatPayload() }), 20000);
  }

  // Inner-mode mode propagation: outer snippet's Browse/Edit/Comment tabs
  // postMessage { source: 'jetti-host', kind: 'set-mode', mode } across
  // the same-origin iframe boundary. Without this listener the inner
  // snippet stays in the default mode (edit) and clicks behave wrong
  // for what the user selected in the outer chrome.
  if (IS_INNER_MOBILE_PREVIEW) {
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data || data.source !== 'jetti-host' || data.kind !== 'set-mode') return;
      const next = data.mode;
      if (next === 'browse' || next === 'edit' || next === 'comment') {
        mode = next;
        try { setActiveModeButton(); } catch (_) { /* chrome suppressed in inner mode */ }
        try { paintIframeOverlays(); } catch (_) {}
      }
    });
  }

  tryActivate();
})();`
}
