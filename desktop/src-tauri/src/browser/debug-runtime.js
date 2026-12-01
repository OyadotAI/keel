// Browser-owned WK diagnostic runtime. Regenerate with desktop/scripts/browser-debug/generate.mjs <Oya checkout>.
"use strict";
(() => {
  // ../../agentchrome/browser/src/shared/browser-debug.ts
  var BROWSER_DEBUG = {
    REGISTER: "oya-debug-document",
    REQUEST: "oya-debug-request",
    RESPONSE: "oya-debug-response",
    MESSAGE: "oya-debug-owner",
    MAX_EXPRESSION: 32768,
    MAX_JSON: 65536,
    MAX_REPLY_BYTES: 262144,
    MAX_URL: 4096,
    MAX_FRAMES: 128,
    MAX_DEPTH: 16,
    MAX_ELEMENTS: 300,
    MAX_TEXT: 12e3,
    REQUEST_MS: 1500,
    EVAL_MS: 5e3,
    OWNER_MS: 1e3,
    OPERATION_MS: 13e3,
    MAX_PENDING: 128,
    MAX_LABEL: 120,
    MAX_OPTIONS: 8,
    PROFILE_ID_CHARS: 20,
    MAX_ERROR: 1e3,
    TOKEN_WORDS: 4,
    CENTRE: 2,
    MAX_ELEMENT_ID: 4294967295,
    LINE_RESERVE: 32,
    UTF8_MASK: 192,
    UTF8_CONTINUATION: 128
  };

  // ../../agentchrome/browser/src/preload/debug-geometry.ts
  function debugRect(rect) {
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  }
  function debugHit(x, y) {
    let hit = document.elementFromPoint(x, y);
    for (let depth = 0; hit?.shadowRoot && depth < BROWSER_DEBUG.MAX_DEPTH; depth++) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }
  function debugOwners() {
    const roots = [document], owners = [];
    for (let index = 0; index < roots.length && index < BROWSER_DEBUG.MAX_FRAMES; index++) scanOwners(roots[index], roots, owners);
    return owners;
  }
  function scanOwners(root, roots, owners) {
    for (const node of root.querySelectorAll("*")) {
      if (node.shadowRoot) roots.push(node.shadowRoot);
      if (node.matches("iframe,frame")) owners.push(node);
    }
  }
  function debugPoint(node) {
    for (const rect of node.getClientRects()) {
      const point = centre(rect);
      if (point && reaches(node, point)) return point;
    }
    throw Error("The element is covered or outside its viewport. No click was sent; use browser_hit_test.");
  }
  function centre(rect) {
    const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    const right = Math.min(innerWidth, rect.right), bottom = Math.min(innerHeight, rect.bottom);
    return right <= left || bottom <= top ? null : { x: (left + right) / BROWSER_DEBUG.CENTRE, y: (top + bottom) / BROWSER_DEBUG.CENTRE };
  }
  function reaches(node, point) {
    let hit = debugHit(point.x, point.y);
    for (let depth = 0; hit && depth < BROWSER_DEBUG.MAX_DEPTH; depth++) {
      if (hit === node || node.contains(hit)) return true;
      const root = hit.getRootNode();
      hit = root instanceof ShadowRoot ? root.host : null;
    }
    return false;
  }
  function requireAxisAligned(owner) {
    for (let node = owner; node; node = node.parentElement) requireTransform(node);
  }
  function requireTransform(node) {
    const transform = getComputedStyle(node).transform;
    if (transform === "none") return;
    const matrix = new DOMMatrix(transform);
    if (!matrix.is2D || matrix.b || matrix.c || matrix.a <= 0 || matrix.d <= 0)
      throw Error("Rotated or perspective frame geometry is unsupported");
  }
  function frameBox(owner) {
    const rect = owner.getBoundingClientRect(), style = getComputedStyle(owner);
    const sx = rect.width / owner.offsetWidth, sy = rect.height / owner.offsetHeight;
    const left = rect.left + (owner.clientLeft + parseFloat(style.paddingLeft)) * sx;
    const top = rect.top + (owner.clientTop + parseFloat(style.paddingTop)) * sy;
    if (![left, top, sx, sy].every(Number.isFinite) || !sx || !sy) throw Error("Frame geometry unavailable");
    return { sx, sy, left, top };
  }
  function debugProject(owner, point, inverse = false) {
    if (!owner.isConnected) throw Error("Frame owner was detached");
    requireAxisAligned(owner);
    const box = frameBox(owner);
    return inverse ? { x: (point.x - box.left) / box.sx, y: (point.y - box.top) / box.sy } : { x: box.left + point.x * box.sx, y: box.top + point.y * box.sy };
  }

  // ../../agentchrome/browser/scripts/analyzer.js
  (function() {
    "use strict";
    const semanticsOnly = true;
    if (semanticsOnly && window.__acDiagnosticSemantics) return;
    if (!semanticsOnly) {
      if (window.__acAnalyzerLoaded) return;
      window.__acAnalyzerLoaded = true;
    }
    const ATTR = "__OYA_ATTR__";
    const MAX_BLOCKS = 5e3;
    const MAX_WRAPPED_TEXT = 600;
    const POINTER_MAX_HEIGHT = 120;
    const POINTER_MAX_WIDTH = 400;
    const BLOCK_DISPLAY = /^(block|flex|grid|list-item|table|table-row|flow-root)$/;
    const SPACED_DISPLAY = /^(inline-block|inline-flex|inline-grid|table-cell)$/;
    const MODAL_SELECTOR = '[aria-modal="true"], .artdeco-modal__content, [data-testid="sheetDialog"]';
    const MODAL_MIN_SHARE = 0.5;
    const DIALOG_BOX_SELECTOR = '[role="dialog"], [role="alertdialog"], dialog, [aria-modal="true"], .artdeco-modal';
    const PANEL_MIN_SHARE = 0.25;
    const PANEL_MIN_OVERFLOW_PX = 50;
    const HEADER_MAX_SHARE = 0.25;
    const PINNED_MAX_SHARE = 0.5;
    const STICKY_EDGE_PX = 1;
    const COLORS = {
      link: "#22c55e",
      button: "#3b82f6",
      input: "#a855f7",
      select: "#f59e0b",
      textarea: "#06b6d4",
      editable: "#ec4899"
    };
    const SKIP_TAGS = /* @__PURE__ */ new Set([
      "SCRIPT",
      "STYLE",
      "NOSCRIPT",
      "SVG",
      "PATH",
      "LINK",
      "META",
      "HEAD",
      "OBJECT",
      "EMBED",
      "CANVAS",
      "MAP",
      "TEMPLATE",
      "PICTURE"
      // skip <picture>, the <img> inside will be caught
    ]);
    const LANDMARK_TAGS = {
      HEADER: "header",
      FOOTER: "footer",
      NAV: "nav",
      MAIN: "main",
      ASIDE: "aside",
      FORM: "form",
      SECTION: "section",
      ARTICLE: "article"
    };
    const INTERACTIVE_ROLES = /* @__PURE__ */ new Set([
      "button",
      "link",
      "textbox",
      "combobox",
      "tab",
      "menuitem",
      "menuitemcheckbox",
      "menuitemradio",
      "option",
      "checkbox",
      "radio",
      "switch",
      "slider",
      "spinbutton",
      "searchbox",
      "gridcell",
      "treeitem"
    ]);
    const INTERACTIVE_CHILD_SELECTOR = [
      "a[href]",
      "button",
      'input:not([type="hidden"])',
      "select",
      "textarea",
      "summary",
      '[role="button"]',
      '[role="link"]',
      '[role="textbox"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="switch"]',
      '[role="tab"]',
      '[role="menuitem"]',
      '[role="combobox"]',
      '[role="option"]',
      '[role="treeitem"]',
      "[onclick]",
      "[oncontextmenu]",
      '[draggable="true"]',
      "[ng-click]",
      "[data-action]",
      "[jsaction]",
      "[data-control-name]",
      "[data-click]",
      // Site-specific
      "[data-testid]",
      // X/Twitter
      "[data-click-id]",
      // Reddit
      "[data-tracking-control-name]"
      // LinkedIn
    ].join(", ");
    let analysisTextMatches = null;
    let analyzing = false;
    let elementCounter = 0;
    let elementMap = [];
    const elementRefs = /* @__PURE__ */ new Map();
    if (!semanticsOnly) window.analyzePage = function(options = {}) {
      analyzing = true;
      analysisTextMatches = null;
      try {
        return _analyzePageInner(options);
      } finally {
        analyzing = false;
        analysisTextMatches = null;
        pinnedCache.clear();
        clipCache.clear();
        pageBoxCache.clear();
        frameOffsetCache.clear();
        rootChain.clear();
        analysisRoot = null;
      }
    };
    function _analyzePageInner(options = {}) {
      cleanup();
      elementCounter = 0;
      elementMap = [];
      elementRefs.clear();
      let root;
      let activeModal = null;
      if (options.selector) {
        root = document.querySelector(options.selector);
      } else {
        const modals = document.querySelectorAll(
          '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], dialog[open], [role="dialog"]:not([aria-modal="false"]), .artdeco-modal__content, [data-testid="sheetDialog"]'
          // X/Twitter sheets
        );
        for (let i = modals.length - 1; i >= 0; i--) {
          const m = modals[i];
          const rect = m.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && !isHardHidden(m) && isShownOnTop(m, rect) && isModal(m, rect)) {
            activeModal = wholeDialog(m);
            break;
          }
        }
        root = activeModal || document.body || document.documentElement;
      }
      if (!root) return { ok: false, error: `Root not found: ${options.selector}` };
      for (let n = root; n; n = ancestorOf(n)) rootChain.add(n);
      analysisRoot = root;
      const vw = window.innerWidth, vh = window.innerHeight;
      const scrollX = window.scrollX, scrollY = window.scrollY;
      const pageH = document.documentElement.scrollHeight;
      const scrollPct = pageH > vh ? Math.round(scrollY / (pageH - vh) * 100) : 0;
      let focusedId = null;
      const focused2 = document.activeElement;
      if (focused2 && focused2 !== document.body) {
        const aid = focused2.getAttribute(ATTR);
        if (aid) focusedId = parseInt(aid, 10);
      }
      blocks = [];
      buffer = "";
      textFirst = null;
      textLast = null;
      pinnedCache = /* @__PURE__ */ new Map();
      clipCache = /* @__PURE__ */ new Map();
      const top = { region: "" };
      walk(root, top);
      flush(top);
      const onScreenIds = /* @__PURE__ */ new Set();
      for (const el of elementMap) {
        const ref = elementRefs.get(el.id);
        const dom = ref?.isConnected ? ref : queryShadow(el.selector);
        if (dom) {
          const rect = dom.getBoundingClientRect();
          el.visible = inViewport(rect, getIframeOffset(dom));
          if (el.visible && !pinnedAt(dom) && rectOnScreen(rect, dom)) onScreenIds.add(el.id);
          if (el.visible && isCovered(dom)) {
            el.covered = true;
            el.state = el.state ? el.state + " covered" : "covered";
          }
        } else {
          el.visible = false;
        }
      }
      if (!focusedId && focused2 && focused2 !== document.body) {
        const aid = focused2.getAttribute(ATTR);
        if (aid) focusedId = parseInt(aid, 10);
      }
      const visibleCount = elementMap.filter((e) => e.visible).length;
      const coveredCount = elementMap.filter((e) => e.covered).length;
      for (const [index, row] of blocks.entries()) {
        row.index = index;
        if (row.entry) {
          row.state = stateWords(row.entry);
          if (onScreenIds.has(row.id)) row.screen = true;
          delete row.entry;
        }
      }
      const panel = scrollPanel(vw, vh);
      const facts = {
        url: location.href,
        title: document.title,
        viewport: `${vw}x${vh}`,
        scroll: `${scrollPct}% (${scrollY}px of ${pageH}px)`,
        panelScroll: panel ? `${Math.round(panel.scrollTop / (panel.scrollHeight - panel.clientHeight) * 100)}% (${Math.round(panel.scrollTop)}px of ${panel.scrollHeight}px); the content scrolls inside a panel` : "",
        elements: `${elementMap.length} total, ${visibleCount} visible`,
        modal: activeModal ? `${ariaName(activeModal) || "unnamed"} (only this dialog was read)` : "",
        covered: coveredCount ? `${coveredCount} visible elements could not be reached at any sampled point` : "",
        focused: focusedId || ""
      };
      const { rows, anchored } = capRows(blocks);
      const truncated = blocks.length > MAX_BLOCKS;
      if (truncated)
        facts.truncated = `showing ${rows.length} of ${blocks.length} blocks ${anchored ? "around what is on screen" : "from the top"}; scroll and analyze again for the rest`;
      if (options.highlight === true) addHighlights();
      return {
        ok: true,
        data: {
          url: location.href,
          title: document.title,
          viewport: { width: vw, height: vh },
          scroll: { x: scrollX, y: scrollY, percent: scrollPct, pageHeight: pageH },
          focusedElement: focusedId,
          modal: activeModal ? activeModal.getAttribute("aria-label") || true : null,
          truncated,
          totalBlocks: blocks.length,
          facts,
          blocks: rows,
          elements: elementMap
        }
      };
    }
    function screenDistances(shown2) {
      const gaps = (flags) => {
        let last = -Infinity;
        return flags.map((flag, i) => {
          if (flag) last = i;
          return i - last;
        });
      };
      const above = gaps(shown2);
      const below = gaps([...shown2].reverse()).reverse();
      return {
        dist: above.map((gap, i) => Math.min(gap, below[i])),
        belowAnchor: above.map((gap, i) => gap <= below[i])
      };
    }
    function capOrder(rows) {
      const shown2 = rows.map((row) => row.screen === true);
      if (!shown2.includes(true)) return rows.map((_, i) => i);
      const { dist, belowAnchor } = screenDistances(shown2);
      return rows.map((_, i) => i).sort((a, b) => dist[a] - dist[b] || Number(belowAnchor[b]) - Number(belowAnchor[a]) || a - b);
    }
    function capRows(rows) {
      const anchored = rows.some((row) => row.screen === true);
      if (rows.length <= MAX_BLOCKS) return { rows, anchored };
      const kept = capOrder(rows).slice(0, MAX_BLOCKS).sort((a, b) => a - b);
      return { rows: kept.map((i) => rows[i]), anchored };
    }
    function isCovered(dom) {
      const win = dom.ownerDocument.defaultView;
      const onScreen = [...dom.getClientRects()].some(
        (r) => r.width !== 0 && r.height !== 0 && r.right > 0 && r.bottom > 0 && r.left < win.innerWidth && r.top < win.innerHeight
      );
      return onScreen && reachablePoint(dom) === null;
    }
    function reachablePoint(dom) {
      const win = dom.ownerDocument.defaultView;
      for (const rect of dom.getClientRects()) {
        const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
        const right = Math.min(win.innerWidth, rect.right), bottom = Math.min(win.innerHeight, rect.bottom);
        if (right <= left || bottom <= top) continue;
        const point = { x: (left + right) / 2, y: (top + bottom) / 2 };
        const reached = pointReaches(dom, point.x, point.y);
        if (reached) return reached;
      }
      return null;
    }
    function pointReaches(dom, x, y) {
      for (let target = dom; target; ) {
        const root = target.getRootNode();
        const hit = root.elementFromPoint?.(x, y);
        if (!hit || hit !== target && !target.contains(hit)) return null;
        if (root.host) {
          target = root.host;
          continue;
        }
        if (target.ownerDocument === document) return { x, y };
        const frame = target.ownerDocument.defaultView?.frameElement;
        if (!frame) return null;
        const r = frame.getBoundingClientRect();
        x = r.left + (x + frame.clientLeft) * (frame.offsetWidth ? r.width / frame.offsetWidth : 1);
        y = r.top + (y + frame.clientTop) * (frame.offsetHeight ? r.height / frame.offsetHeight : 1);
        target = frame;
      }
      return null;
    }
    if (!semanticsOnly) window.__acReachablePoint = reachablePoint;
    function isStickyHeader(el) {
      for (let n = el; n && n.nodeType === Node.ELEMENT_NODE; n = n.parentElement) {
        const position = window.getComputedStyle(n).position;
        if (position !== "fixed" && position !== "sticky") continue;
        const r = n.getBoundingClientRect();
        return r.top <= 0 && r.bottom <= window.innerHeight * HEADER_MAX_SHARE;
      }
      return false;
    }
    function isShownOnTop(m, rect) {
      for (let n = m; n && n.nodeType === Node.ELEMENT_NODE; n = n.parentElement) {
        if (n.getAttribute("aria-hidden") === "true" || getComputedStyle(n).opacity === "0") return false;
      }
      const x = Math.min(Math.max(rect.left + rect.width / 2, 0), window.innerWidth - 1);
      const y = Math.min(Math.max(rect.top + rect.height / 2, 0), window.innerHeight - 1);
      if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth)
        return false;
      const hit = document.elementFromPoint(x, y);
      return !!hit && (m.contains(hit) || hit.contains(m));
    }
    function wholeDialog(m) {
      if (m.matches(DIALOG_BOX_SELECTOR)) return m;
      return m.parentElement && m.parentElement.closest(DIALOG_BOX_SELECTOR) || m;
    }
    function isModal(m, rect) {
      if (m.matches(MODAL_SELECTOR)) return true;
      try {
        if (m.matches(":modal")) return true;
      } catch {
      }
      return rect.width * rect.height >= window.innerWidth * window.innerHeight * MODAL_MIN_SHARE;
    }
    function scrollPanel(vw, vh) {
      let best = null, bestArea = vw * vh * PANEL_MIN_SHARE;
      for (const el of document.querySelectorAll("*")) {
        if (el === document.documentElement || el === document.body) continue;
        if (el.scrollHeight - el.clientHeight < PANEL_MIN_OVERFLOW_PX) continue;
        const area = el.clientWidth * el.clientHeight;
        if (area < bestArea) continue;
        const overflow = window.getComputedStyle(el).overflowY;
        if (overflow === "auto" || overflow === "scroll" || overflow === "overlay") {
          best = el;
          bestArea = area;
        }
      }
      return best;
    }
    function isHackerNews() {
      return location.hostname === "news.ycombinator.com";
    }
    const HEADINGS = { H1: "h1", H2: "h2", H3: "h3", H4: "h4", H5: "h5", H6: "h6" };
    const TEXT_KINDS = { LI: "item", BLOCKQUOTE: "quote", FIGCAPTION: "caption", CAPTION: "caption", DT: "term" };
    const TRACKING_PARAM = /^(utm_\w+|trk\w*|ref|ref_src|fbclid|gclid|mc_cid|mc_eid|_ga|igshid|si)$/i;
    let blocks = [];
    let buffer = "";
    let textFirst = null;
    let textLast = null;
    let pinnedCache = /* @__PURE__ */ new Map();
    let clipCache = /* @__PURE__ */ new Map();
    const pageBoxCache = /* @__PURE__ */ new Map();
    const frameOffsetCache = /* @__PURE__ */ new Map();
    const rootChain = /* @__PURE__ */ new Set();
    let analysisRoot = null;
    function flush(ctx) {
      const text2 = buffer.replace(/\s+/g, " ").trim();
      const first = textFirst;
      const last = textLast;
      buffer = "";
      textFirst = null;
      textLast = null;
      if (!text2 || ctx.mute || !/[\p{L}\p{N}]/u.test(text2)) return;
      const row = { region: ctx.region, kind: ctx.kind || "text", text: text2 };
      if (spanOnScreen(first, last)) row.screen = true;
      blocks.push(row);
    }
    function inViewport(rect, off) {
      const top = rect.top + off.y, bottom = rect.bottom + off.y;
      const left = rect.left + off.x, right = rect.right + off.x;
      return bottom > 0 && top < window.innerHeight && right > 0 && left < window.innerWidth && rect.width > 0 && rect.height > 0;
    }
    const shifted = (rect, off) => ({
      top: rect.top + off.y,
      bottom: rect.bottom + off.y,
      left: rect.left + off.x,
      right: rect.right + off.x
    });
    const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    function rectOnScreen(rect, el) {
      const off = frameOffset(el);
      const box = shifted(rect, off);
      return inViewport(rect, off) && clippersOf(el).every((clip) => overlaps(box, pageBox(clip)));
    }
    function frameOffset(el) {
      if (!frameOffsetCache.has(el)) frameOffsetCache.set(el, getIframeOffset(el));
      return frameOffsetCache.get(el);
    }
    function pageBox(el) {
      if (!pageBoxCache.has(el)) pageBoxCache.set(el, shifted(el.getBoundingClientRect(), frameOffset(el)));
      return pageBoxCache.get(el);
    }
    function rangeOnScreen(range, el) {
      return [...range.getClientRects()].some((rect) => rectOnScreen(rect, el));
    }
    const endOffset = (node) => node.nodeType === Node.TEXT_NODE ? node.length : node.childNodes.length;
    const inDocumentOrder = (first, last) => first.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING ? [first, last] : [last, first];
    function spanOnScreen(first, last) {
      if (!first) return false;
      const [start, end] = inDocumentOrder(first, last);
      const range = start.ownerDocument.createRange();
      if (start.getRootNode() !== end.getRootNode())
        return [start, end].some((node) => {
          range.selectNodeContents(node);
          return textOnScreen(range, node.parentElement);
        });
      range.setStart(start, 0);
      range.setEnd(end, endOffset(end));
      return textOnScreen(range, start.parentElement);
    }
    function textOnScreen(range, holder) {
      return !!holder && !pinnedAt(holder) && rangeOnScreen(range, holder);
    }
    function nodeRow(row, node) {
      if (rectOnScreen(node.getBoundingClientRect(), node) && !pinnedAt(node)) row.screen = true;
      blocks.push(row);
    }
    function pinnedAt(el) {
      if (!el) return false;
      if (!pinnedCache.has(el)) {
        const own = !rootChain.has(el) && isPinnedBox(el);
        pinnedCache.set(el, own || pinnedAt(ancestorOf(el)));
      }
      return pinnedCache.get(el);
    }
    function isPinnedBox(el) {
      const style = window.getComputedStyle(el);
      if (style.position === "fixed") return isSmallBox(el);
      return style.position === "sticky" && isSmallBox(el) && isStuck(el, style);
    }
    function isStuck(el, style) {
      const box = el.getBoundingClientRect();
      const top = style.top !== "auto" && Math.abs(box.top - parseFloat(style.top)) <= STICKY_EDGE_PX;
      const bottom = style.bottom !== "auto" && Math.abs(box.bottom - (window.innerHeight - parseFloat(style.bottom))) <= STICKY_EDGE_PX;
      return top || bottom;
    }
    function ancestorOf(el) {
      return el.parentElement || el.getRootNode().host || el.ownerDocument.defaultView?.frameElement || null;
    }
    function clippersOf(el) {
      if (!el) return [];
      if (!clipCache.has(el)) {
        const { overflowX, overflowY } = window.getComputedStyle(el);
        const pageRoot = el === document.body || el === document.documentElement;
        const clips = overflowX !== "visible" || overflowY !== "visible";
        const above = rootChain.has(el) && el !== analysisRoot;
        const own = clips && !pageRoot && !above ? [el] : [];
        clipCache.set(el, own.concat(clippersOf(ancestorOf(el))));
      }
      return clipCache.get(el);
    }
    function isSmallBox(el) {
      const box = el.getBoundingClientRect();
      return box.width * box.height < window.innerWidth * window.innerHeight * PINNED_MAX_SHARE;
    }
    function trackSpan(node) {
      textFirst = textFirst || node;
      textLast = node;
    }
    function skipped(node) {
      if (SKIP_TAGS.has(node.tagName) || isHardHidden(node)) return true;
      if (node.id === "ac-labels" || node.id === "ac-highlight-style") return true;
      if (node.getAttribute("aria-hidden") !== "true") return false;
      const r = node.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return true;
      try {
        return window.getComputedStyle(node).opacity === "0";
      } catch {
        return false;
      }
    }
    const childrenOf = (node) => (node.shadowRoot || node).childNodes;
    const isLeafField = (tag) => tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
    function regionOf(node, ctx) {
      const landmark = LANDMARK_TAGS[node.tagName] || landmarkFromRole(node);
      const label = (node.getAttribute("aria-label") || node.getAttribute("name") || "").trim().slice(0, 40);
      if (!landmark || landmark === "section" && !label) return ctx;
      return { ...ctx, region: label ? `${landmark}/${label}` : landmark };
    }
    function walk(node, ctx) {
      if (node.nodeType === Node.TEXT_NODE) {
        buffer += node.textContent;
        if (node.textContent.trim()) trackSpan(node);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || skipped(node)) return;
      const tag = node.tagName;
      const type = getInteractiveType(node);
      if (type && (isLeafField(tag) || !hasInteractiveChild(node))) return addElement(node, type, ctx);
      const inner = regionOf(node, ctx);
      if (Object.hasOwn(SPECIAL, tag) && SPECIAL[tag](node, inner, ctx)) return;
      walkBlock(node, inner, ctx);
    }
    function walkBlock(node, inner, ctx) {
      const kind = HEADINGS[node.tagName] || TEXT_KINDS[node.tagName];
      let display = "";
      try {
        display = window.getComputedStyle(node).display;
      } catch {
      }
      const block = !!kind || inner !== ctx || BLOCK_DISPLAY.test(display);
      const spaced = SPACED_DISPLAY.test(display);
      if (block) flush(ctx);
      if (spaced) buffer += " ";
      const within = kind ? { ...inner, kind } : inner;
      for (const c of childrenOf(node)) walk(c, within);
      if (block) flush(within);
      else if (spaced) buffer += " ";
    }
    const SPECIAL = {
      IFRAME: (node, ctx) => walkFrame(node, ctx),
      FRAME: (node, ctx) => walkFrame(node, ctx),
      PRE: (node, ctx) => {
        flush(ctx);
        const text2 = (node.innerText || node.textContent).trim();
        if (text2) nodeRow({ region: ctx.region, kind: "code", text: text2 }, node);
        return true;
      },
      IMG: (node, ctx) => {
        const alt = (node.getAttribute("alt") || "").trim();
        if (alt) {
          flush(ctx);
          nodeRow({ region: ctx.region, kind: "image", text: alt }, node);
        }
        return true;
      },
      TABLE: (node, ctx) => !isHackerNews() && !isLayoutTable(node) && !isPickerGrid(node) && tableBlocks(node, ctx),
      DETAILS: (node, ctx) => detailsBlocks(node, ctx),
      SUMMARY: () => true,
      LABEL: (node, ctx) => labelBlocks(node, ctx),
      BR: () => {
        buffer += " ";
        return true;
      },
      HR: (node, ctx) => {
        flush(ctx);
        return true;
      },
      TIME: (node) => {
        trackSpan(node);
        buffer += " " + (node.getAttribute("datetime") || node.getAttribute("title") || node.textContent.trim()) + " ";
        return true;
      },
      SLOT: (node, ctx) => {
        for (const c of node.assignedNodes ? node.assignedNodes({ flatten: true }) : []) walk(c, ctx);
        return true;
      }
    };
    function walkFrame(node, ctx) {
      flush(ctx);
      let doc = null;
      try {
        doc = node.contentDocument;
      } catch {
      }
      if (doc?.body) {
        const inner = { ...ctx, region: "iframe" };
        if (getInteractiveType(doc.body) === "editable") addElement(doc.body, "editable", inner);
        else for (const c of doc.body.childNodes) walk(c, inner);
        flush(inner);
      } else if (node.src) {
        nodeRow({ region: ctx.region, kind: "iframe", target: node.src.slice(0, 120) }, node);
      }
      return true;
    }
    function tableBlocks(el, ctx) {
      flush(ctx);
      for (const tr of el.querySelectorAll(
        ":scope > tr, :scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr"
      )) {
        if (isHardHidden(tr)) continue;
        const cells = [...tr.querySelectorAll(":scope > th, :scope > td")].filter((c) => !isHardHidden(c));
        const row = { ...ctx, kind: cells.every((c) => c.tagName === "TH") ? "header" : "row" };
        cells.forEach((cell, i) => {
          if (i) buffer += " | ";
          const start = buffer.length;
          const type = getInteractiveType(cell) || (cell.tagName === "TH" ? cell.getAttribute("scope") === "row" ? "rowheader" : "columnheader" : null);
          if (type && !hasInteractiveChild(cell)) addElement(cell, type, row);
          else for (const c of childrenOf(cell)) walk(c, row);
          buffer = buffer.slice(0, start) + buffer.slice(start).replace(/\|/g, "\\|");
        });
        flush(row);
      }
      return true;
    }
    function detailsBlocks(node, ctx) {
      flush(ctx);
      const summary = node.querySelector(":scope > summary");
      if (summary) addElement(summary, "button", ctx, node.hasAttribute("open") ? "expanded" : "collapsed");
      if (!node.hasAttribute("open")) return true;
      for (const c of node.childNodes) if (c !== summary) walk(c, ctx);
      flush(ctx);
      return true;
    }
    function labelBlocks(node, ctx) {
      const control = node.control;
      const named = control && (control.hasAttribute("aria-label") || control.hasAttribute("aria-labelledby"));
      if (!control || named) return false;
      if (!node.contains(control)) return !isHardHidden(control);
      flush(ctx);
      const muted = { ...ctx, mute: true };
      for (const c of childrenOf(node)) walk(c, muted);
      flush(muted);
      return true;
    }
    function addElement(node, type, ctx, state) {
      flush(ctx);
      const entry = registerElement(node, type);
      if (state) entry.state = [entry.state, state].filter(Boolean).join(" ");
      blocks.push({
        id: entry.id,
        region: ctx.region,
        kind: elementKind(node, type),
        text: elementText(node, entry),
        target: elementTarget(node, type),
        entry
      });
      if (type !== "editable" && !isLeafField(node.tagName)) cardText(node, entry, ctx);
    }
    const elementKind = (node, type) => type === "input" ? `input:${(node.type || "text").toLowerCase()}` : type;
    function elementText(node, entry) {
      const label = entry.text || "";
      if (!isHackerNews()) return label;
      if (label === "reply") {
        const user = node.closest(".athing")?.querySelector(".hnuser")?.textContent;
        if (user) return `reply to ${user}`;
      }
      if (/^\d+\s*comment/.test(label)) {
        const title = node.closest("tr")?.previousElementSibling?.querySelector(".titleline a")?.textContent?.slice(0, 40);
        if (title) return `${label} on "${title}"`;
      }
      return label;
    }
    function elementTarget(node, type) {
      if (type === "link") {
        try {
          const u = new URL(node.href || "", location.origin);
          for (const key of [...u.searchParams.keys()]) if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
          return (u.hostname === location.hostname ? u.pathname + u.search : u.hostname + u.pathname + u.search).slice(
            0,
            80
          );
        } catch {
          return "";
        }
      }
      if (type === "select") return node.options?.[node.selectedIndex]?.text?.trim() || "";
      if (type === "editable") {
        const val = node.innerText?.replace(/\s+/g, " ").trim() || "";
        return val.length > 200 ? val.slice(0, 197) + "..." : val;
      }
      if (type !== "input" && type !== "textarea" || !node.value) return "";
      return node.type === "password" ? "\u2022\u2022\u2022\u2022" : String(node.value).slice(0, 80);
    }
    function cardText(node, entry, ctx) {
      const label = entry.text || "";
      const lines = (node.innerText || "").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
      const full = lines.join(" ");
      if (full.length <= label.length || label.includes(full)) return;
      nodeRow(
        {
          region: ctx.region,
          kind: "text",
          text: full.slice(0, MAX_WRAPPED_TEXT) + (full.length > MAX_WRAPPED_TEXT ? "\u2026" : "")
        },
        node
      );
    }
    function stateWords(entry) {
      const words = [];
      if (entry.checked !== void 0 && ["checkbox", "radio"].includes(entry.type))
        words.push(entry.checked ? "checked" : "unchecked");
      if (entry.choiceOf) words.push(entry.choiceOf);
      if (entry.disabled) words.push("disabled");
      if (entry.required) words.push("required");
      if (entry.readOnly) words.push("readonly");
      if (entry.invalid || entry.error) words.push(entry.error ? `invalid: ${entry.error}` : "invalid");
      if (entry.state) words.push(entry.state);
      const hint = entry.options || (entry.placeholder && entry.placeholder !== entry.text ? entry.placeholder : "");
      if (hint) words.push(`hint: ${String(hint).slice(0, 120)}`);
      if (!entry.visible) words.push("off-screen");
      return words.join("; ");
    }
    function hasClickHandler(node) {
      if (node.hasAttribute("onclick")) return true;
      if (node.hasAttribute("onmousedown")) return true;
      if (node.hasAttribute("ng-click")) return true;
      if (node.hasAttribute("data-action")) return true;
      if (node.hasAttribute("jsaction")) return true;
      if (node.hasAttribute("data-control-name")) return true;
      if (node.hasAttribute("data-click")) return true;
      if (node.hasAttribute("data-urn")) return true;
      if (node.hasAttribute("data-tracking-control-name")) return true;
      if (node.hasAttribute("data-testid")) {
        const tid = node.getAttribute("data-testid");
        if (/like|retweet|reply|bookmark|share|follow|tweet/i.test(tid)) return true;
      }
      if (node.tagName === "SHREDDIT-POST" || node.tagName === "FACEPLATE-TRACKER") return true;
      if (node.hasAttribute("data-click-id")) return true;
      if (node.hasAttribute("data-faceplate-tracking-context")) return true;
      if (node.hasAttribute("data-action")) return true;
      if (node.hasAttribute("data-cel-widget")) return true;
      if (node.hasAttribute("data-asin")) return true;
      return false;
    }
    function pointerControl(node) {
      if (window.getComputedStyle(node).cursor !== "pointer" || !node.textContent?.trim()) return false;
      const r = node.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0 && r.height < POINTER_MAX_HEIGHT)) return false;
      if (r.width < POINTER_MAX_WIDTH) return true;
      const parent2 = node.parentElement;
      return !!parent2 && window.getComputedStyle(parent2).cursor !== "pointer";
    }
    function getInteractiveType(node, allowPointer = true) {
      const tag = node.tagName;
      const hidden = hiddenControl(node);
      if (hidden) return hidden.type.toLowerCase();
      if (tag === "A") return "link";
      if (tag === "BUTTON") return "button";
      if (tag === "SUMMARY") return "button";
      if (tag === "SELECT") return "select";
      if (tag === "TEXTAREA") return "textarea";
      if (node.getAttribute("draggable") === "true") return "draggable";
      if (node.hasAttribute("oncontextmenu")) return "contextmenu";
      if (tag === "INPUT") {
        const t = (node.type || "text").toLowerCase();
        if (t === "hidden") return null;
        if (t === "submit" || t === "button" || t === "reset" || t === "image") return "button";
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        return "input";
      }
      if (node.hasAttribute("contenteditable") && node.isContentEditable) {
        return "editable";
      }
      const role = node.getAttribute("role");
      if (role && INTERACTIVE_ROLES.has(role)) {
        if (role === "link") return "link";
        if (role === "textbox" || role === "searchbox") return "input";
        if (role === "combobox" || role === "listbox") return "select";
        if (role === "checkbox" || role === "switch") return "checkbox";
        if (role === "radio") return "radio";
        return "button";
      }
      if (hasClickHandler(node)) return "button";
      if (isPickerDay(node)) return "button";
      const tabindex = node.getAttribute("tabindex");
      if (tabindex !== null && tabindex !== "-1") {
        try {
          if (window.getComputedStyle(node).cursor === "pointer") return "button";
        } catch {
        }
      }
      try {
        if (allowPointer && pointerControl(node)) return "button";
      } catch {
      }
      const cls = node.className || "";
      if (typeof cls === "string") {
        if (cls.includes("feed-shared-social-action") || cls.includes("artdeco-button") || cls.includes("social-actions-button") || cls.includes("msg-conversation-card"))
          return "button";
        if (cls.includes("voteButton") || cls.includes("_1rZYMD_4xY3gRcSS3p8ODO")) return "button";
        if (cls.includes("a-button") || cls.includes("s-product-image-container")) return "button";
      }
      if (tag === "A" && !node.href && node.id?.startsWith("up_")) return "button";
      return null;
    }
    function hasInteractiveChild(node) {
      for (const c of node.querySelectorAll(INTERACTIVE_CHILD_SELECTOR))
        if (!SKIP_TAGS.has(c.tagName) && !isHardHidden(c) && getInteractiveType(c, false)) return true;
      return false;
    }
    function stableOf(node, type, text2 = getLabel(node, type)) {
      const el = { type, tag: node.tagName.toLowerCase(), text: text2 };
      const role = node.getAttribute("role") || (node.tagName === "BUTTON" ? "button" : node.tagName === "A" ? "link" : void 0);
      if (role) el.role = role;
      if (node.href) el.href = node.href;
      const rawHref = node.getAttribute("href");
      if (rawHref) el.rawHref = rawHref;
      if (node.placeholder) el.placeholder = node.placeholder;
      if (node.id) el.domId = node.id;
      if (node.name) el.name = node.name;
      if ((node.type === "checkbox" || node.type === "radio") && node.getAttribute("value"))
        el.choice = node.getAttribute("value");
      const ariaLabel = node.getAttribute("aria-label");
      if (ariaLabel) el.ariaLabel = ariaLabel;
      const testId = node.getAttribute("data-testid");
      if (testId) el.testId = testId;
      if (testId && node.getRootNode().querySelectorAll?.(`[data-testid="${CSS.escape(testId)}"]`).length > 1)
        el.testIdRepeats = "true";
      if (rawHref && node.getRootNode().querySelectorAll?.(`a[href="${CSS.escape(rawHref)}"]`).length > 1)
        el.hrefRepeats = "true";
      const host = node.getRootNode().host;
      if (host) el.host = cssPath(host);
      el.path = cssPath(node);
      const stable = stableName(node);
      if (stable && stable !== text2) el.stableText = stable;
      const { selector, repeats } = scopedText(node, text2);
      if (selector) el.scoped = selector;
      if (repeats) el.repeats = "true";
      return el;
    }
    function stableName(node) {
      const parts = [];
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const value = t.textContent.replace(/\s+/g, " ").trim();
        if (!value || /^\d+\+?$/.test(value) || screenReaderOnly(t.parentElement, node)) continue;
        parts.push(value);
      }
      return parts.join(" ").slice(0, 80);
    }
    function screenReaderOnly(el, root) {
      for (let n = el; n && n !== root.parentElement; n = n.parentElement) {
        const s = getComputedStyle(n);
        if (s.display === "none" || s.visibility === "hidden") return true;
        const clipped = s.clip && s.clip !== "auto" || s.clipPath && s.clipPath !== "none";
        const r = n.getBoundingClientRect();
        if (s.position === "absolute" && (clipped || r.width <= 1 && r.height <= 1)) return true;
      }
      return false;
    }
    const ANCHOR_ATTRS = ["id", "data-testid", "data-index", "data-role", "name", "aria-label"];
    const SCOPE_WALK = 12;
    function anchorOf(node) {
      for (const attr of ANCHOR_ATTRS) {
        const value = node.getAttribute(attr);
        if (!value || attr === "id" && GENERATED_ID.test(value)) continue;
        const selector = `[${attr}=${JSON.stringify(value)}]`;
        if (document.querySelectorAll(selector).length === 1) return selector;
      }
      return null;
    }
    const normalizedText = (node) => (node.textContent || "").replace(/\s+/g, " ").trim();
    function exactTextMatches() {
      if (analyzing && analysisTextMatches) return analysisTextMatches;
      const nodes = [...document.getElementsByTagName("*")];
      const labels = new Map(nodes.map((node) => [node, normalizedText(node)]));
      const matches = /* @__PURE__ */ new Map();
      for (const node of nodes) {
        const text2 = labels.get(node);
        if (!text2 || text2.length > 80 || [...node.children].some((child) => labels.get(child) === text2)) continue;
        if (!matches.has(text2)) matches.set(text2, []);
        matches.get(text2).push(node);
      }
      if (analyzing) analysisTextMatches = matches;
      return matches;
    }
    function scopedText(node, text2) {
      if (!text2 || text2.length > 80 || !node.isConnected || node.getRootNode() !== document) return {};
      const tag = node.localName;
      const matches = exactTextMatches().get(text2) || [];
      if (matches.length <= 1) return {};
      if (normalizedText(node) !== text2) return { repeats: true };
      for (let a = node.parentElement, i = 0; a && a !== document.body && i < SCOPE_WALK; a = a.parentElement, i++) {
        const anchor = anchorOf(a);
        if (anchor && matches.filter((match) => match !== a && a.contains(match)).length === 1)
          return { repeats: true, selector: `${anchor} ${tag}:text-is(${JSON.stringify(text2)})` };
      }
      return { repeats: true };
    }
    const GENERATED_ID = /^(mw[\w-]{1,4}|:r[0-9a-z]+:|_r_[0-9a-z]+_|a-(autoid|popover)-\d+|ember\d+|ext-gen\d+|radix-[\w:-]+|headlessui-[\w-]+|mui-\d+|react-select-\d+|downshift-\d+|[a-f0-9]{8}-[a-f0-9]{4}-)|[0-9]{6,}/i;
    function cssPath(node) {
      const root = node.getRootNode();
      const inner = pathWithin(node, root);
      return root.host ? cssPath(root.host) + " " + inner : inner;
    }
    function pathWithin(node, root) {
      const parts = [];
      const uniqueId = (n) => n.id && !GENERATED_ID.test(n.id) && root.querySelectorAll?.(`[id="${CSS.escape(n.id)}"]`).length === 1;
      for (let n = node; n && n.nodeType === Node.ELEMENT_NODE && n !== document.body; n = n.parentElement) {
        if (uniqueId(n)) return [`[id="${CSS.escape(n.id)}"]`, ...parts].join(" > ");
        const same = [...(n.parentElement || root).children].filter((c) => c.tagName === n.tagName);
        const tag = root.host ? classed(n) : n.localName;
        parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(n) + 1})` : tag);
      }
      return root.host ? parts.join(" > ") : ["body", ...parts].join(" > ");
    }
    function classed(node) {
      const first = [...node.classList].find((c) => /^[A-Za-z][\w-]{0,40}$/.test(c) && !/\d{3,}|^css-|^sc-/.test(c));
      return first ? `${node.localName}.${CSS.escape(first)}` : node.localName;
    }
    function registerElement(node, type) {
      elementCounter++;
      const id = elementCounter;
      node.setAttribute(ATTR, String(id));
      elementRefs.set(id, node);
      const text2 = getLabel(node, type);
      const entry = { id, ...stableOf(node, type, text2), selector: `[${ATTR}="${id}"]` };
      if (node.value !== void 0 && node.value !== "") entry.value = node.type === "password" ? "\u2022\u2022\u2022\u2022" : node.value;
      if (node.disabled) entry.disabled = true;
      if (["input", "textarea", "select"].includes(type)) Object.assign(entry, fieldEntry(node));
      const checked = isChecked(node);
      if (checked !== void 0) entry.checked = checked;
      const place = choiceOf(node);
      if (place) entry.choiceOf = place;
      if (node.getAttribute("aria-disabled") === "true") entry.disabled = true;
      const state = ariaState(node);
      if (state) entry.state = state;
      const form = node.closest("form");
      if (form)
        entry.formName = form.getAttribute("aria-label") || form.getAttribute("name") || form.getAttribute("action") || "";
      elementMap.push(entry);
      return entry;
    }
    function hiddenControl(node) {
      const control = node.tagName === "LABEL" ? node.control : null;
      if (!control || !isHardHidden(control)) return null;
      const type = (control.type || "").toLowerCase();
      return type === "checkbox" || type === "radio" ? control : null;
    }
    function choiceOf(node) {
      const control = hiddenControl(node) || node;
      if ((control.type || "").toLowerCase() !== "radio" || !control.name) return "";
      const group = [...document.getElementsByName(control.name)];
      const at = group.indexOf(control);
      return group.length > 1 && at >= 0 ? `choice ${at + 1} of ${group.length}` : "";
    }
    function isChecked(node) {
      const control = hiddenControl(node) || node;
      if (control.checked !== void 0) return control.checked;
      const aria = node.getAttribute("aria-checked");
      return aria === null ? void 0 : aria === "true" || aria === "mixed";
    }
    function ariaState(node) {
      const attr = (name) => node.getAttribute(name);
      const parts = [];
      if (attr("aria-expanded") !== null) parts.push(attr("aria-expanded") === "true" ? "expanded" : "collapsed");
      if (attr("aria-selected") === "true") parts.push("selected");
      if (attr("aria-current") && attr("aria-current") !== "false") parts.push("current");
      if (attr("aria-pressed") === "true" || attr("aria-pressed") === "mixed") parts.push("pressed");
      return parts.join(" ");
    }
    function fieldName(node, text2) {
      return text2 && text2 !== node.placeholder && text2 !== node.name ? ` "${text2}"` : "";
    }
    function fieldError(node) {
      const doc = node.ownerDocument || document;
      const ids = (node.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
      const described = ids.map((i) => doc.getElementById(i)).filter((e) => e && !isHardHidden(e)).map((e) => e.textContent).join(" ");
      const group = node.closest('.form-group, [class*="form-field"], [class*="FormField"], fieldset');
      const shown2 = group && [
        ...group.querySelectorAll('[role="alert"], .help-block, .invalid-feedback, .error-message, [class*="error"]')
      ].find((e) => e !== node && !e.contains(node) && !isHardHidden(e) && e.textContent.trim());
      return (described.trim() || shown2?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
    }
    function fieldEntry(node) {
      const facts = {};
      if (node.tagName === "INPUT") facts.inputType = (node.type || "text").toLowerCase();
      if (node.required || node.getAttribute("aria-required") === "true") facts.required = true;
      if (node.readOnly) facts.readOnly = true;
      const error = fieldError(node);
      if (error) facts.error = error;
      if (error || node.getAttribute("aria-invalid") === "true" || node.value && node.validity && !node.validity.valid)
        facts.invalid = true;
      const options = optionPreview(node);
      if (options) facts.options = options.slice(2);
      return facts;
    }
    function fieldState(node) {
      const facts = fieldEntry(node);
      const parts = [];
      if (facts.required) parts.push("required");
      if (node.disabled) parts.push("disabled");
      if (facts.readOnly) parts.push("readonly");
      if (facts.invalid) parts.push(facts.error ? `invalid: "${facts.error}"` : "invalid");
      return parts.length ? " " + parts.join(" ") : "";
    }
    function fieldFacts(node, text2) {
      const parts = [fieldName(node, text2)];
      if (node.value) parts.push(` value="${node.type === "password" ? "\u2022\u2022\u2022\u2022" : node.value.slice(0, 80)}"`);
      if (node.placeholder && node.placeholder !== text2) parts.push(` placeholder="${node.placeholder.slice(0, 40)}"`);
      if (node.maxLength > 0 && node.maxLength <= 100) parts.push(` maxlength=${node.maxLength}`);
      return parts.join("") + fieldState(node);
    }
    function optionPreview(node) {
      const texts = [...node.options || []].map((o) => o.text.trim()).filter(Boolean);
      if (!texts.length) return "";
      const shown2 = texts.slice(0, 8).map((t) => t.slice(0, 30)).join(" | ");
      return `: ${shown2}${texts.length > 8 ? " | \u2026" : ""}`;
    }
    function ariaName(node) {
      const aria = node.getAttribute("aria-label");
      if (aria) return aria.trim().slice(0, 80);
      const labelledBy = node.getAttribute("aria-labelledby");
      if (!labelledBy) return "";
      return labelledBy.split(/\s+/).map((id) => (node.ownerDocument || document).getElementById(id)?.textContent?.replace(/\s+/g, " ").trim()).filter(Boolean).join(" ").slice(0, 80);
    }
    function getLabel(node, type) {
      const named = ariaName(node);
      if (named) return named;
      if (node.id && ["input", "checkbox", "radio", "select", "textarea"].includes(type)) {
        const l = (node.ownerDocument || document).querySelector(`label[for="${CSS.escape(node.id)}"]`);
        const labelText = l?.textContent?.replace(/\s+/g, " ").trim();
        if (labelText) return labelText.slice(0, 80);
      }
      const parentLabel = node.closest("label");
      if (parentLabel) {
        const labelText = parentLabel.textContent.replace(node.textContent || "", "").trim();
        if (labelText) return labelText.slice(0, 80);
      }
      if (node.tagName === "INPUT" && ["submit", "reset", "button"].includes(node.type) && node.value)
        return node.value.trim().slice(0, 80);
      const testId = node.getAttribute("data-testid");
      if (testId && !node.textContent?.trim()) return testId.replace(/[-_]/g, " ").slice(0, 80);
      const controlName = node.getAttribute("data-control-name");
      if (controlName && !node.textContent?.trim()) return controlName.replace(/[_-]/g, " ").slice(0, 80);
      const direct = [];
      for (const c of node.childNodes)
        if (c.nodeType === Node.TEXT_NODE && c.textContent.trim()) direct.push(c.textContent.trim());
      if (direct.length && inlineOnly(node) && shownText(node)) return shownText(node).slice(0, 80);
      if (direct.length && /[\p{L}\p{N}]/u.test(direct.join(""))) return direct.join(" ").slice(0, 80);
      const t = shownText(node);
      if (t) return t.slice(0, 80);
      const title = node.getAttribute("title")?.trim();
      if (title) return title.slice(0, 80);
      const childTitle = node.querySelector("[title]");
      if (childTitle) return childTitle.getAttribute("title").trim().slice(0, 80);
      return iconName(node) || nearbyName(node) || node.placeholder?.slice(0, 80) || node.name || "";
    }
    const INLINE_NAME_TAGS = /* @__PURE__ */ new Set([
      "MARK",
      "STRONG",
      "B",
      "EM",
      "I",
      "SPAN",
      "SMALL",
      "U",
      "SUP",
      "SUB",
      "CODE",
      "ABBR",
      "FONT",
      "BDI",
      "S",
      "INS",
      "DEL"
    ]);
    const inlineOnly = (node) => [...node.children].every((c) => INLINE_NAME_TAGS.has(c.tagName));
    function iconWord(node) {
      for (const kid of node.querySelectorAll("[class]")) {
        const cls = String(kid.className?.baseVal ?? kid.className ?? "");
        const found = /(?:^|\s)(?:fa|fas|far|fal|fab|icon|glyphicon|material-icons)[-\s]([a-z0-9-]{2,30})/i.exec(cls);
        if (found) return found[1];
      }
      return "";
    }
    function iconName(node) {
      const titled = node.querySelector("svg title, [data-icon]");
      const title = titled?.textContent?.trim() || titled?.getAttribute?.("data-icon") || "";
      if (title) return title.replace(/[-_]/g, " ").slice(0, 80);
      const use = node.querySelector("use");
      const sprite = (use?.getAttribute("href") || use?.getAttribute("xlink:href") || "").split("#")[1] || "";
      return (sprite || iconWord(node)).replace(/[-_]/g, " ").slice(0, 80);
    }
    function nearbyName(node) {
      const box = node.closest('tr, li, [role="row"], [class*="card"], [class*="result"]');
      if (!box || box === node) return "";
      const text2 = (box.innerText || box.textContent || "").replace(/\s+/g, " ").trim();
      return /[\p{L}\p{N}]/u.test(text2) ? text2.slice(0, 80) : "";
    }
    function shownText(node) {
      const shown2 = node.innerText?.replace(/\s+/g, " ").trim() || "";
      const written = node.textContent?.replace(/\s+/g, " ").trim() || "";
      return written && shown2.toLowerCase() === written.toLowerCase() ? written : shown2;
    }
    function isPickerGrid(table) {
      return !!table.closest(
        '[class*="datepicker"], [class*="date-picker"], [class*="calendar"], [role="dialog"][class*="picker"]'
      ) && !!table.querySelector('td[class*="day"], td[class*="date"]');
    }
    function isPickerDay(node) {
      if (!/^\d{1,2}$/.test((node.textContent || "").trim())) return false;
      const cls = typeof node.className === "string" ? node.className : "";
      if (!/(^|\s)(day|date)(\s|$)|-day(\s|$)|-date(\s|$)/.test(cls)) return false;
      return !!node.closest(
        '[class*="datepicker"], [class*="date-picker"], [class*="calendar"], [role="dialog"][class*="picker"]'
      );
    }
    function isLayoutTable(table) {
      if (table.querySelector("th")) return false;
      if (table.getAttribute("role") === "presentation" || table.getAttribute("role") === "none") return true;
      const rows = table.querySelectorAll(":scope > tbody > tr, :scope > tr");
      if (rows.length === 0) return false;
      let layoutScore = 0;
      for (const row of rows) {
        const cells = row.querySelectorAll(":scope > td");
        if (cells.length <= 2) layoutScore++;
        for (const cell of cells) {
          if (cell.querySelector("a, button, input, img")) layoutScore++;
        }
      }
      return layoutScore > rows.length;
    }
    function landmarkFromRole(node) {
      const r = node.getAttribute("role");
      return r ? {
        banner: "header",
        navigation: "nav",
        main: "main",
        complementary: "aside",
        contentinfo: "footer",
        form: "form",
        region: "section",
        search: "search"
      }[r] || null : null;
    }
    function isHardHidden(node) {
      try {
        const s = window.getComputedStyle(node);
        if (s.display === "none" || s.visibility === "hidden") return true;
        if (s.position === "absolute" || s.position === "fixed") {
          const r = node.getBoundingClientRect();
          if (r.right < -100 || r.bottom < -100 || r.left > window.innerWidth + 100) return true;
        }
        return false;
      } catch {
        return false;
      }
    }
    function getIframeOffset(el) {
      let owner = el.ownerDocument;
      let x = 0;
      let y = 0;
      while (owner !== document) {
        const frame = owner.defaultView?.frameElement;
        if (!frame) throw new Error("Frame owner is unavailable");
        const rect = frame.getBoundingClientRect();
        x += rect.left + frame.clientLeft;
        y += rect.top + frame.clientTop;
        owner = frame.ownerDocument;
      }
      return { x, y };
    }
    if (semanticsOnly) {
      Object.defineProperty(window, "__acDiagnosticSemantics", { value: Object.freeze({
        type: getInteractiveType,
        name: getLabel,
        control: (node) => hiddenControl(node) || node,
        checked: isChecked,
        choice: choiceOf,
        state: ariaState,
        facts: fieldEntry,
        begin: () => {
          analyzing = true;
          analysisTextMatches = null;
        },
        finish: () => {
          analyzing = false;
          analysisTextMatches = null;
          pinnedCache.clear();
          clipCache.clear();
          pageBoxCache.clear();
          frameOffsetCache.clear();
          rootChain.clear();
          analysisRoot = null;
        }
      }), configurable: false, writable: false });
      return;
    }
    window.__acFrameOffset = getIframeOffset;
    function queryShadow(selector, root = document) {
      const el = root.querySelector(selector);
      if (el) return el;
      for (const h of root.querySelectorAll("*")) {
        if (h.shadowRoot) {
          const f = queryShadow(selector, h.shadowRoot);
          if (f) return f;
        }
        if (h.tagName === "IFRAME" || h.tagName === "FRAME") {
          try {
            const iframeDoc = h.contentDocument;
            if (iframeDoc) {
              const f = queryShadow(selector, iframeDoc);
              if (f) return f;
            }
          } catch {
          }
        }
      }
      return null;
    }
    window.__acQueryShadow = queryShadow;
    window.__acCssPath = cssPath;
    window.__acFindElement = function(selector) {
      const reference = String(selector).trim();
      const match = reference.match(/^([1-9]\d*)$/) || reference.match(/^\[data-[\w-]+=(["'])([1-9]\d*)\1\]$/);
      if (!match) return null;
      const id = Number(match[2] || match[1]);
      if (!Number.isSafeInteger(id)) return null;
      const ref = elementRefs.get(id);
      if (ref && ref.isConnected) return ref;
      const byAttr = document.querySelector(`[${ATTR}="${id}"]`);
      if (byAttr) {
        elementRefs.set(id, byAttr);
        return byAttr;
      }
      const byShadow = queryShadow(`[${ATTR}="${id}"]`);
      if (byShadow) {
        elementRefs.set(id, byShadow);
        return byShadow;
      }
      const replacement = findReplacementElement(id);
      if (replacement) {
        replacement.setAttribute(ATTR, String(id));
        elementRefs.set(id, replacement);
        return replacement;
      }
      const entry = elementMap.find((e) => e.id === id);
      if (entry?.domId) {
        const byDomId = document.getElementById(entry.domId);
        if (byDomId) {
          byDomId.setAttribute(ATTR, String(id));
          elementRefs.set(id, byDomId);
          return byDomId;
        }
      }
      return null;
    };
    const HIGHLIGHT_CSS = `[${ATTR}]{outline:2px solid var(--ac-hl-color,#3b82f6)!important;outline-offset:1px!important}`;
    const LABEL_CSS = `.ac-label{position:absolute;font-family:ui-monospace,monospace;font-size:11px;font-weight:700;line-height:16px;padding:0 5px;border-radius:4px;color:#fff;z-index:2147483646;pointer-events:none;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.5)}`;
    function addHighlights() {
      let style = document.getElementById("ac-highlight-style");
      if (!style) {
        style = document.createElement("style");
        style.id = "ac-highlight-style";
        style.textContent = HIGHLIGHT_CSS + LABEL_CSS;
        document.head.appendChild(style);
      }
      for (const iframe of document.querySelectorAll("iframe")) {
        try {
          const iframeDoc = iframe.contentDocument;
          if (iframeDoc && iframeDoc.head && !iframeDoc.getElementById("ac-highlight-style")) {
            const s = iframeDoc.createElement("style");
            s.id = "ac-highlight-style";
            s.textContent = HIGHLIGHT_CSS;
            iframeDoc.head.appendChild(s);
          }
        } catch {
        }
      }
      let c = document.getElementById("ac-labels");
      if (c) c.remove();
      c = document.createElement("div");
      c.id = "ac-labels";
      c.style.cssText = "position:absolute;top:0;left:0;width:0;height:0;overflow:visible;z-index:2147483646;pointer-events:none";
      document.body.appendChild(c);
      const sx = window.scrollX, sy = window.scrollY;
      for (const el of elementMap) {
        const dom = queryShadow(el.selector);
        if (!dom) continue;
        const color = COLORS[el.type] || COLORS.button;
        dom.style.setProperty("--ac-hl-color", color);
        const rect = dom.getBoundingClientRect();
        if (!rect.width && !rect.height) continue;
        const off = getIframeOffset(dom);
        const lbl = document.createElement("div");
        lbl.className = "ac-label";
        lbl.style.background = color;
        lbl.style.left = `${rect.left + off.x + sx - 2}px`;
        lbl.style.top = `${rect.top + off.y + sy - 18}px`;
        lbl.textContent = `${el.id} ${el.type}`;
        c.appendChild(lbl);
      }
    }
    function cleanup() {
      const c = document.getElementById("ac-labels");
      if (c) c.remove();
      const s = document.getElementById("ac-highlight-style");
      if (s) s.remove();
      document.querySelectorAll(`[${ATTR}]`).forEach((el) => {
        el.removeAttribute(ATTR);
        el.style.removeProperty("--ac-hl-color");
      });
      document.querySelectorAll("iframe").forEach((iframe) => {
        try {
          const iframeDoc = iframe.contentDocument;
          if (!iframeDoc) return;
          const iframeStyle = iframeDoc.getElementById("ac-highlight-style");
          if (iframeStyle) iframeStyle.remove();
          iframeDoc.querySelectorAll(`[${ATTR}]`).forEach((el) => {
            el.removeAttribute(ATTR);
            el.style.removeProperty("--ac-hl-color");
          });
        } catch {
        }
      });
    }
    window.__acHideHighlights = function() {
      const hide = (doc) => {
        doc.getElementById("ac-labels")?.remove();
        doc.getElementById("ac-highlight-style")?.remove();
        for (const frame of doc.querySelectorAll("iframe")) {
          try {
            if (frame.contentDocument) hide(frame.contentDocument);
          } catch {
          }
        }
      };
      hide(document);
    };
    window.__acCleanup = cleanup;
    let observerTimer = null;
    const pendingNodes = /* @__PURE__ */ new Set();
    function processNewNodes() {
      observerTimer = null;
      if (!elementMap.length) return;
      const labelContainer = document.getElementById("ac-labels");
      const sx = window.scrollX, sy = window.scrollY;
      const vw = window.innerWidth, vh = window.innerHeight;
      for (const node of pendingNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (!node.isConnected) continue;
        if (node.id === "ac-labels" || node.id === "ac-highlight-style") continue;
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
        let el = node;
        while (el) {
          if (!el.hasAttribute(ATTR) && !SKIP_TAGS.has(el.tagName) && !isHardHidden(el)) {
            const type = getInteractiveType(el);
            if (type) {
              const isLeaf = el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA";
              if (isLeaf || !hasInteractiveChild(el)) {
                elementCounter++;
                const id = elementCounter;
                el.setAttribute(ATTR, String(id));
                elementRefs.set(id, el);
                const text2 = getLabel(el, type);
                const entry = { id, type, tag: el.tagName.toLowerCase(), selector: `[${ATTR}="${id}"]`, text: text2 };
                if (el.href) entry.href = el.href;
                if (el.disabled) entry.disabled = true;
                if (el.id) entry.domId = el.id;
                const rect = el.getBoundingClientRect();
                const off = getIframeOffset(el);
                const top = rect.top + off.y, bottom = rect.bottom + off.y;
                const left = rect.left + off.x, right = rect.right + off.x;
                entry.visible = bottom > 0 && top < vh && right > 0 && left < vw && rect.width > 0 && rect.height > 0;
                elementMap.push(entry);
                if (labelContainer) {
                  const color = COLORS[type] || COLORS.button;
                  el.style.setProperty("--ac-hl-color", color);
                  if (rect.width > 0 && rect.height > 0) {
                    const lbl = document.createElement("div");
                    lbl.className = "ac-label";
                    lbl.style.background = color;
                    lbl.style.left = `${left + sx - 2}px`;
                    lbl.style.top = `${top + sy - 18}px`;
                    lbl.textContent = `${id} ${type}`;
                    labelContainer.appendChild(lbl);
                  }
                }
              }
            }
          }
          el = walker.nextNode();
        }
      }
      pendingNodes.clear();
    }
    function findReplacementElement(id) {
      const entry = elementMap.find((e) => e.id === id);
      if (!entry) return null;
      if (entry.domId) {
        const byId = document.getElementById(entry.domId);
        if (byId && !byId.hasAttribute(ATTR)) return byId;
      }
      if (entry.name) {
        const byName = document.querySelector(`${entry.tag}[name="${CSS.escape(entry.name)}"]`);
        if (byName && !byName.hasAttribute(ATTR)) return byName;
      }
      if (entry.testId) {
        const byTestId = document.querySelector(`[data-testid="${CSS.escape(entry.testId)}"]`);
        if (byTestId && !byTestId.hasAttribute(ATTR)) return byTestId;
      }
      if (entry.ariaLabel) {
        const byAria = document.querySelector(`${entry.tag}[aria-label="${CSS.escape(entry.ariaLabel)}"]`);
        if (byAria && !byAria.hasAttribute(ATTR)) return byAria;
      }
      if (entry.text) {
        const candidates = document.querySelectorAll(entry.tag);
        for (const c of candidates) {
          if (c.hasAttribute(ATTR)) continue;
          const cText = getLabel(c, entry.type);
          if (cText === entry.text) return c;
        }
      }
      return null;
    }
    function reattachElement(id) {
      const ref = elementRefs.get(id);
      if (ref && ref.isConnected) return;
      const existing = document.querySelector(`[${ATTR}="${id}"]`);
      if (existing) {
        elementRefs.set(id, existing);
        return;
      }
      const replacement = findReplacementElement(id);
      if (replacement) {
        replacement.setAttribute(ATTR, String(id));
        elementRefs.set(id, replacement);
      }
    }
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "childList") {
          for (const node of m.removedNodes) {
            if (node.nodeType !== Node.ELEMENT_NODE) continue;
            const removed = node.querySelectorAll ? [node, ...node.querySelectorAll(`[${ATTR}]`)] : [node];
            for (const oldEl of removed) {
              const aid = oldEl.getAttribute?.(ATTR);
              if (!aid) continue;
              const id = parseInt(aid, 10);
              const ref = elementRefs.get(id);
              if (ref && !ref.isConnected) {
                setTimeout(() => reattachElement(id), 100);
              }
            }
          }
          for (const node of m.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE) pendingNodes.add(node);
          }
        }
      }
      if (pendingNodes.size > 0 && !observerTimer) {
        observerTimer = setTimeout(processNewNodes, 200);
      }
    });
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
    const RECORD_ON = false;
    const RECORD_KEYS = /* @__PURE__ */ new Set(["Enter", "Tab", "Escape"]);
    const NAV_KEYS = /* @__PURE__ */ new Set([
      " ",
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
      "PageUp",
      "PageDown"
    ]);
    const RECORD_WALK = 10;
    const PRESS_CLICK_MS = 300;
    const PRESS_SLOP_PX = 10;
    const TEXTUAL = /* @__PURE__ */ new Set(["input", "textarea", "editable"]);
    const SCROLL_SETTLE_MS = 400;
    const SCROLL_MIN_PX = 100;
    const HOVER_MEMORY_MS = 1e4;
    const HOVER_DEPTH = 3;
    const SECRET_AUTOCOMPLETE = /current-password|new-password|one-time-code/i;
    const MAX_RECORDED = 500;
    let recording = false;
    let recorded = [];
    let sequence = 0;
    let lastKey = null;
    const documentId = Math.random().toString(36).slice(2);
    const recordedSecrets = /* @__PURE__ */ new Set();
    let typing = null;
    let focused = null;
    function recordVisible(node, transparentOk = false) {
      if (!node || node.nodeType !== Node.ELEMENT_NODE || !node.isConnected) return false;
      if (node.tagName === "INPUT" && node.type === "hidden") return false;
      for (let el = node; el; el = el.parentElement || el.getRootNode()?.host) {
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0" && !transparentOk || style.contentVisibility === "hidden")
          return false;
      }
      return [...node.getClientRects()].some((r) => r.width > 0 && r.height > 0);
    }
    const parentOf = (node) => node.parentElement || node.getRootNode()?.host || null;
    const SEMANTIC = 'a, button, input, select, textarea, summary, [contenteditable="true"], [role]';
    function semanticTarget(start) {
      for (let node = start, i = 0; node && node.nodeType === Node.ELEMENT_NODE && i < RECORD_WALK; i++, node = parentOf(node)) {
        if (!node.matches(SEMANTIC)) continue;
        if (node.hasAttribute("role") && !INTERACTIVE_ROLES.has(node.getAttribute("role"))) continue;
        const type = getInteractiveType(node);
        if (type) return { node: coveredToggleLabel(node, type) || node, type };
      }
      return null;
    }
    function coveredToggleLabel(node, type) {
      if (type !== "checkbox" && type !== "radio" || node.tagName !== "INPUT") return null;
      const label = node.labels?.[0];
      if (!label || !recordVisible(label, true)) return null;
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) return label;
      const hit = node.getRootNode().elementFromPoint?.(r.x + r.width / 2, r.y + r.height / 2);
      return hit && hit !== node ? label : null;
    }
    function recordTarget(event) {
      if (!event.isTrusted) return null;
      const start = event.composedPath && event.composedPath()[0] || event.target;
      const choice = ["click", "pointerdown", "change"].includes(event.type);
      if (!recordVisible(start, choice)) return null;
      const semantic = semanticTarget(start);
      if (semantic && !(event.type === "click" && hiddenControlLabel(start, semantic.node))) return semantic;
      for (let node = start, i = 0; node && node.nodeType === Node.ELEMENT_NODE && i < RECORD_WALK; i++, node = parentOf(node)) {
        if (event.type === "click" && node.tagName === "LABEL" && node.control && !recordVisible(node.control))
          return { node, type: "button" };
        const type = getInteractiveType(node);
        if (type) return { node, type };
      }
      return pointerTarget(start);
    }
    function pointerTarget(start) {
      let found = null;
      for (let node = start, i = 0; node && node.nodeType === Node.ELEMENT_NODE && i < RECORD_WALK; i++, node = parentOf(node)) {
        if (getComputedStyle(node).cursor === "pointer") found = node;
        else if (found) break;
      }
      return found ? { node: found, type: "button" } : null;
    }
    function hiddenControlLabel(start, until) {
      for (let node = start; node && node !== until; node = parentOf(node)) {
        if (node.tagName === "LABEL" && node.control && !recordVisible(node.control)) return node;
      }
      return null;
    }
    function fileTarget(event) {
      const node = event.target;
      return event.isTrusted && node?.tagName === "INPUT" && node.type === "file" ? { node, type: "input" } : null;
    }
    const isSecretField = (node) => String(node.type || "").toLowerCase() === "password" || SECRET_AUTOCOMPLETE.test(node.getAttribute("autocomplete") || "") || /password|passwd|secret|token|otp|verification.?code|security.?code/i.test(
      [node.name, node.id, node.getAttribute("aria-label")].join(" ")
    );
    function secretPlaceholder(node) {
      const raw = node.getAttribute("name") || node.id || "";
      const name = /^[A-Za-z_]\w{0,39}$/.test(raw) && !["__proto__", "constructor", "prototype"].includes(raw) ? raw : "password";
      recordedSecrets.add(name);
      return "{{" + name + "}}";
    }
    function pushStep(step) {
      if (!recording || recorded.length >= MAX_RECORDED) return;
      const entry = { ...step, t: step.t || Date.now(), id: documentId + ":" + ++sequence };
      recorded.push(entry);
      if (window.__acRecordSink) {
        try {
          window.__acRecordSink({ steps: [entry], secrets: [...recordedSecrets] });
          recorded.pop();
        } catch {
        }
      }
    }
    function flushTyping() {
      if (!typing) return;
      const { node, el, value, t } = typing;
      typing = null;
      pushStep({ action: "type", el, t, text: value !== "" && isSecretField(node) ? secretPlaceholder(node) : value });
    }
    const typedInto = (hit) => hit && TEXTUAL.has(hit.type) && hit.node.type !== "file";
    function recordedEl(node, type) {
      const el = stableOf(node, type);
      const squeeze = (text2) => String(text2 || "").replace(/\s+/g, "");
      const ownText = el.text && squeeze(node.textContent).includes(squeeze(el.text));
      if ((type === "select" || type === "editable" || node.isContentEditable) && ownText) forgetName(el);
      if (el.testId && el.text === el.testId.replace(/[-_]/g, " ")) forgetName(el);
      return el;
    }
    function forgetName(el) {
      el.text = "";
      delete el.stableText;
      delete el.scoped;
      delete el.repeats;
    }
    function onRecordFocus(e) {
      if (!recording) return;
      const hit = recordTarget(e);
      if (!typedInto(hit)) return;
      if (typing && typing.node !== hit.node) flushTyping();
      focused = { node: hit.node, el: recordedEl(hit.node, hit.type) };
    }
    function onRecordInput(e) {
      if (!recording) return;
      const hit = recordTarget(e);
      if (!typedInto(hit)) return;
      if (typing && typing.node !== hit.node) flushTyping();
      const raw = hit.type === "editable" ? hit.node.innerText || "" : hit.node.value || "";
      const el = typing && typing.node === hit.node && typing.el || focused && focused.node === hit.node && focused.el || recordedEl(hit.node, hit.type);
      typing = { node: hit.node, el, value: String(raw).slice(0, 2e3), t: Date.now() };
    }
    let pressed = null;
    function onRecordPointerDown(e) {
      if (!recording || e.button !== 0) return;
      const hit = recordTarget(e);
      pressed = hit ? { hit, el: recordedEl(hit.node, hit.type), x: e.clientX, y: e.clientY, clicked: false } : null;
    }
    function onRecordPointerUp(e) {
      const press = pressed;
      if (!recording || !press || Math.hypot(e.clientX - press.x, e.clientY - press.y) > PRESS_SLOP_PX) return;
      setTimeout(() => {
        if (press.clicked || pressed !== press) return;
        pressed = null;
        recordClick(press.hit, press.el, 1);
      }, PRESS_CLICK_MS);
    }
    function clickHit(e) {
      const hit = recordTarget(e);
      const press = pressed;
      pressed = null;
      if (!press) return hit && { hit, el: null };
      press.clicked = true;
      const lost = !press.hit.node.isConnected || !hit || hit.node !== press.hit.node && hit.node.contains(press.hit.node);
      return lost ? { hit: press.hit, el: press.el } : { hit, el: null };
    }
    function labelOfVisibleToggle(e) {
      const label = (e.composedPath?.() || []).find((n) => n.tagName === "LABEL");
      const control = label?.control;
      return !!control && control !== e.target && ["checkbox", "radio"].includes(control.type) && recordVisible(control, true);
    }
    function onRecordClick(e) {
      if (!recording || labelOfVisibleToggle(e)) return;
      const found = clickHit(e);
      if (found) recordClick(found.hit, found.el, e.detail);
    }
    function recordClick(hit, el, detail) {
      if (typing && typing.node === hit.node) return;
      flushTyping();
      if (hit.node.tagName === "SELECT") return;
      if (detail === 0 && lastKey && ["Enter", " "].includes(lastKey.key) && Date.now() - lastKey.t < 1e3) return;
      lastKey = null;
      flushWheel();
      for (const host of hoversFor(hit.node)) pushStep({ action: "hover", el: hoverEl(host, hit.node) });
      noteClickedTrigger(hit.node);
      pushStep({ action: "click", el: el || recordedEl(hit.node, hit.type) });
    }
    function plainTarget(e) {
      const start = e.composedPath?.()[0] || e.target;
      return e.isTrusted && recordVisible(start) ? { node: start, type: "button" } : null;
    }
    function onRecordDoubleClick(e) {
      if (!recording) return;
      const hit = recordTarget(e) || plainTarget(e);
      if (!hit || TEXTUAL.has(hit.type) || hit.node.tagName === "SELECT") return;
      flushTyping();
      pushStep({ action: "double_click", el: recordedEl(hit.node, hit.type) });
    }
    let clickedTriggers = /* @__PURE__ */ new WeakSet();
    let restedOn = null;
    let hoverRules = null;
    function noteClickedTrigger(node) {
      const trigger = restedOn?.node;
      if (trigger && (trigger.contains(node) || node.contains(trigger))) clickedTriggers.add(trigger);
    }
    function onRecordPointerOver(e) {
      if (!recording || !e.isTrusted) return;
      const start = e.composedPath?.()[0] || e.target;
      const trigger = start?.closest?.('[aria-haspopup]:not([aria-haspopup="false"]), [aria-expanded]');
      if (trigger) restedOn = { node: trigger, t: Date.now() };
    }
    function styleRules(list, out = []) {
      for (const rule of list) {
        if (rule.selectorText?.includes(":hover")) out.push(rule);
        if (rule.cssRules?.length) styleRules(rule.cssRules, out);
      }
      return out;
    }
    function revealingRules() {
      const sheets = [...document.styleSheets];
      if (hoverRules?.count === sheets.length) return hoverRules.rules;
      const rules = [];
      for (const sheet of sheets) {
        let list;
        try {
          list = sheet.cssRules;
        } catch {
          continue;
        }
        for (const rule of styleRules(list || [])) rules.push(...revealsOf(rule));
      }
      hoverRules = { count: sheets.length, rules };
      return rules;
    }
    function revealsOf(rule) {
      const s = rule.style;
      if (!s.display && !s.visibility && !s.opacity && !s.pointerEvents) return [];
      return rule.selectorText.split(",").flatMap((selector) => {
        const at = selector.lastIndexOf(":hover");
        const rest = selector.slice(at + ":hover".length).trim();
        if (!rest) return [];
        const plain = (text2) => text2.replace(/:hover/g, "").trim();
        return [{ host: plain(selector.slice(0, at)) || "*", revealed: plain(selector) }];
      });
    }
    const safely = (fn) => {
      try {
        return fn();
      } catch {
        return null;
      }
    };
    function cssHoverHost(node) {
      for (const { host, revealed } of revealingRules()) {
        const shown2 = safely(() => node.closest(revealed));
        const owner = shown2 && safely(() => shown2.parentElement?.closest(host));
        if (owner && owner !== node && owner.contains(shown2)) return owner;
      }
      return null;
    }
    function menuHoverHost(node) {
      const rested = restedOn;
      if (!rested || Date.now() - rested.t > HOVER_MEMORY_MS || !rested.node.isConnected) return null;
      if (clickedTriggers.has(rested.node) || rested.node.contains(node)) return null;
      return rested.node.getAttribute("aria-expanded") === "true" ? rested.node : null;
    }
    function hoverEl(host, clicked) {
      if (!host.contains(clicked)) return stableOf(host, "button");
      const el = stableOf(host, "button", "");
      delete el.stableText;
      return el;
    }
    function hoversFor(node) {
      const hosts = [];
      let host = cssHoverHost(node) || menuHoverHost(node);
      while (host && hosts.length < HOVER_DEPTH && !hosts.includes(host)) {
        hosts.unshift(host);
        host = cssHoverHost(host);
      }
      return hosts;
    }
    let wheel = null;
    function onRecordWheel(e) {
      if (!recording || !e.isTrusted) return;
      const lines = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? innerHeight : 1;
      wheel ||= { dy: 0, t: Date.now() };
      wheel.dy += e.deltaY * lines;
      clearTimeout(wheel.timer);
      wheel.timer = setTimeout(flushWheel, SCROLL_SETTLE_MS);
    }
    function flushWheel() {
      const done = wheel;
      wheel = null;
      if (!done) return;
      clearTimeout(done.timer);
      if (Math.abs(done.dy) < SCROLL_MIN_PX) return;
      flushTyping();
      const direction = done.dy < 0 ? "up" : "down";
      pushStep({ action: "scroll", direction, amount: Math.round(Math.abs(done.dy)), t: done.t });
    }
    function onRecordChange(e) {
      if (!recording) return;
      const hit = fileTarget(e) || recordTarget(e);
      if (!hit) return;
      if (hit.node.type === "file") {
        flushTyping();
        pushStep({ action: "upload_file", el: stableOf(hit.node, hit.type), file: "{{upload_file}}" });
      } else if (hit.type === "select") {
        flushTyping();
        const opt = hit.node.selectedOptions && hit.node.selectedOptions[0];
        if (opt)
          pushStep({
            action: "select_option",
            el: recordedEl(hit.node, hit.type),
            option: String(opt.label || opt.textContent || "").trim()
          });
      } else if (TEXTUAL.has(hit.type)) {
        flushTyping();
      }
    }
    const KEY_WIDGETS = '[role="listbox"], [role="option"], [role="menu"], [role="menubar"], [role="menuitem"], [role="grid"], [role="gridcell"], [role="tree"], [role="treeitem"], [role="tablist"], [role="tab"], [role="radiogroup"], [role="slider"], [role="spinbutton"], [role="combobox"], input[type="radio"], input[type="range"]';
    function navKeyCounts(e, target) {
      if (target.isContentEditable || target.tagName === "SELECT") return false;
      const type = getInteractiveType(target);
      if (TEXTUAL.has(type) || !target.closest?.(KEY_WIDGETS)) return false;
      return e.key !== " " || !["button", "link", "checkbox"].includes(type);
    }
    function activeOption(target) {
      const id = TEXTUAL.has(getInteractiveType(target)) && target.getAttribute?.("aria-activedescendant");
      const option = id && target.getRootNode().getElementById?.(id);
      return option && recordVisible(option) ? option : null;
    }
    function onRecordKey(e) {
      if (!recording || !e.isTrusted) return;
      const target = e.composedPath?.()[0] || e.target;
      const option = e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey && activeOption(target);
      if (option) {
        flushTyping();
        lastKey = { key: e.key, t: Date.now() };
        pushStep({ action: "click", el: recordedEl(option, getInteractiveType(option) || "button") });
        return;
      }
      const nav = NAV_KEYS.has(e.key);
      if (!RECORD_KEYS.has(e.key) && !(nav && navKeyCounts(e, target))) return;
      if (e.key === "Tab" && (target === document.body || target === document.documentElement)) return;
      if (!recordVisible(target)) return;
      flushTyping();
      lastKey = { key: e.key, t: Date.now() };
      const name = e.key === " " ? "Space" : e.key;
      const key = [e.ctrlKey && "Control", e.metaKey && "Meta", e.altKey && "Alt", e.shiftKey && "Shift", name].filter(Boolean).join("+");
      pushStep({ action: "press_key", key });
    }
    function onRecordLeave() {
      if (document.visibilityState === "hidden") flushTyping();
    }
    function onUnsupportedInteraction(event) {
      if (!recording || !event.isTrusted || !recordVisible(event.composedPath?.()[0] || event.target)) return;
      flushTyping();
      pushStep({
        action: "unsupported_" + event.type,
        captureIssue: "This " + event.type + " interaction needs a manual step before replay."
      });
    }
    document.addEventListener("drop", onUnsupportedInteraction, true);
    document.addEventListener(
      "click",
      (event) => {
        if (event.target?.tagName === "CANVAS") onUnsupportedInteraction(event);
      },
      true
    );
    document.addEventListener("focusin", onRecordFocus, true);
    document.addEventListener("input", onRecordInput, true);
    document.addEventListener("change", onRecordChange, true);
    document.addEventListener("click", onRecordClick, true);
    document.addEventListener("dblclick", onRecordDoubleClick, true);
    document.addEventListener("pointerover", onRecordPointerOver, true);
    document.addEventListener("wheel", onRecordWheel, { capture: true, passive: true });
    document.addEventListener("pointerdown", onRecordPointerDown, true);
    document.addEventListener("pointerup", onRecordPointerUp, true);
    document.addEventListener("keydown", onRecordKey, true);
    document.addEventListener("visibilitychange", onRecordLeave, true);
    window.addEventListener("pagehide", flushTyping, true);
    window.__acRecordStart = function() {
      if (!recording) {
        recorded = [];
        recordedSecrets.clear();
        typing = null;
        focused = null;
        lastKey = null;
        pressed = null;
        wheel = null;
        restedOn = null;
        clickedTriggers = /* @__PURE__ */ new WeakSet();
      }
      recording = true;
      return true;
    };
    window.__acRecordClear = function() {
      recorded = [];
      recordedSecrets.clear();
      typing = null;
      focused = null;
      lastKey = null;
      pressed = null;
      wheel = null;
      restedOn = null;
      clickedTriggers = /* @__PURE__ */ new WeakSet();
    };
    window.__acRecordStop = function() {
      flushWheel();
      flushTyping();
      recording = false;
      return true;
    };
    window.__acRecordDrain = function(final) {
      if (final) {
        flushWheel();
        flushTyping();
      }
      const steps = recorded;
      recorded = [];
      return { steps, secrets: [...recordedSecrets] };
    };
    if (RECORD_ON) recording = true;
  })();

  // ../../agentchrome/browser/src/preload/debug-controls.ts
  var semantics = window.__acDiagnosticSemantics;
  function beginDebugSemantics() {
    if (!semantics) throw Error("Diagnostic control semantics unavailable");
    semantics.begin();
  }
  function finishDebugSemantics() {
    semantics?.finish();
  }
  function debugInteractive(node) {
    return semantics.type(node) !== null;
  }
  function debugLabel(node) {
    return semantics.name(node, semantics.type(node) ?? "").slice(0, BROWSER_DEBUG.MAX_LABEL);
  }
  function debugControlRole(node) {
    const kind = semantics.type(node) ?? node.localName;
    const roles = {
      input: "textbox",
      textarea: "textbox",
      editable: "textbox",
      select: "combobox"
    };
    return node.getAttribute("role") || roles[kind] || kind;
  }
  function canonicalFacts(node) {
    const facts = semantics.facts(semantics.control(node)), checked = semantics.checked(node);
    if (checked !== void 0) facts.checked = checked;
    for (const [key, value] of [
      ["choice", semantics.choice(node)],
      ["state", semantics.state(node)]
    ])
      if (value) facts[key] = value;
    return facts;
  }
  function text(value) {
    return value.replace(/\s+/g, " ").trim().slice(0, BROWSER_DEBUG.MAX_LABEL);
  }
  function debugFieldFacts(node) {
    const facts = canonicalFacts(node);
    node = semantics.control(node);
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
      facts.value = node.type === "password" ? "\u2022\u2022\u2022\u2022" : text(node.value);
      if (node.placeholder) facts.placeholder = text(node.placeholder);
      if (node.readOnly) facts.readonly = true;
    }
    if (node instanceof HTMLInputElement && ["checkbox", "radio"].includes(node.type)) facts.checked = node.checked;
    if (node instanceof HTMLSelectElement) {
      facts.value = text(node.value);
      facts.options = [...node.options].slice(0, BROWSER_DEBUG.MAX_OPTIONS).map((option) => text(option.text));
      facts.optionsOmitted = Math.max(0, node.options.length - BROWSER_DEBUG.MAX_OPTIONS);
    }
    if ("disabled" in node && node.disabled || node.getAttribute("aria-disabled") === "true") facts.disabled = true;
    if ("required" in node && node.required) facts.required = true;
    if (node.hasAttribute("aria-checked")) facts.checked = node.getAttribute("aria-checked");
    return facts;
  }

  // ../../agentchrome/browser/src/preload/debug-nodes.ts
  var DebugNodes = class {
    /** A new read invalidates the old nodes; references never retarget matching replacement markup. */
    nodes = /* @__PURE__ */ new Map();
    /** Never reuse a number within a document. */
    next = 0;
    /** Trusted receipt belongs to this exact selected document. */
    pointer = false;
    /** A new arm removes its preceding acknowledgement listener. */
    stopPointer;
    /** Require native trusted movement before any button press. */
    armPointer(id) {
      this.releasePointer();
      const node = this.get(id);
      this.stopPointer = observeDebugPointer(node, () => {
        this.pointer = true;
      });
    }
    /** Read isolated acknowledgement, never a page-owned status variable. */
    pointerReached() {
      return this.pointer;
    }
    /** Every terminal path retires the acknowledgement listener. */
    releasePointer() {
      this.stopPointer?.();
      this.stopPointer = void 0;
      this.pointer = false;
    }
    /** Read local content only; native main enumerates and labels descendant documents separately. */
    read() {
      this.releasePointer();
      this.nodes.clear();
      beginDebugSemantics();
      try {
        const rows = this.controls().map((node) => this.row(node));
        return {
          title: document.title.slice(0, BROWSER_DEBUG.MAX_LABEL),
          url: location.href,
          text: (document.body?.innerText ?? "").slice(0, BROWSER_DEBUG.MAX_TEXT),
          elements: rows
        };
      } finally {
        finishDebugSemantics();
      }
    }
    /** Bounded author controls from light and open shadow roots. */
    controls() {
      const roots = [document], found = [];
      for (let index = 0; index < roots.length && index < BROWSER_DEBUG.MAX_FRAMES; index++) {
        scanDebugControls(roots[index], roots, found);
      }
      return found;
    }
    /** Private node identities retain baseline names and redact password field contents. */
    row(node) {
      const id = ++this.next;
      this.nodes.set(id, node);
      return {
        id,
        tag: node.localName,
        role: debugControlRole(node),
        name: debugLabel(node),
        facts: debugFieldFacts(node),
        href: node instanceof HTMLAnchorElement ? node.href : null,
        bounds: debugRect(node.getBoundingClientRect()),
        covered: covered(node)
      };
    }
    /** A disconnected node cannot be replaced by a selector with the same id. */
    get(id) {
      const node = this.nodes.get(id);
      if (!node?.isConnected) throw Error("Element is no longer valid. Read the page again before retrying.");
      return node;
    }
    /** Scroll only for an admitted action, then return a real reachable client-rect centre. */
    point(id, scroll) {
      const node = this.get(id);
      if (scroll) node.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      return { ...debugPoint(node), bounds: debugRect(node.getBoundingClientRect()) };
    }
    /** Frame typing retains the existing explicit DOM value contract and reports its actual method. */
    type(id, text2, submit) {
      const node = this.get(id);
      if (node instanceof HTMLSelectElement) return choose(node, text2);
      if (node.isContentEditable) node.textContent = text2;
      else setInput(node, text2);
      node.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      node.dispatchEvent(new Event("change", { bubbles: true }));
      if (submit) node.closest("form")?.requestSubmit();
    }
  };
  function shown(node) {
    const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  }
  function covered(node) {
    if (!hasDebugVisibleRect(node)) return false;
    try {
      debugPoint(node);
      return false;
    } catch {
      return true;
    }
  }
  function setInput(node, value) {
    if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement))
      throw Error("Element is not an editable field");
    if (node.disabled || node.readOnly) throw Error("Field is disabled or read-only");
    const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(node, value);
  }
  function choose(node, value) {
    const match = [...node.options].find(
      (o) => o.value === value || o.text.trim().toLowerCase() === value.trim().toLowerCase()
    );
    if (!match || node.disabled || match.disabled) throw Error("No enabled option matches that value");
    node.value = match.value;
    node.dispatchEvent(new Event("input", { bubbles: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function debugElement(x, y) {
    if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight)
      throw Error("Point is outside the viewport");
    const node = debugHit(x, y);
    return node ? { node, data: debugElementData(node) } : null;
  }
  function debugElementData(node) {
    return {
      tag: node.localName,
      id: node.id || null,
      classes: [...node.classList],
      pointerEvents: getComputedStyle(node).pointerEvents,
      bounds: debugRect(node.getBoundingClientRect())
    };
  }
  function hasDebugVisibleRect(node) {
    return [...node.getClientRects()].some(
      (r) => r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight
    );
  }
  function scanDebugControls(root, roots, found) {
    for (const node of root.querySelectorAll("*")) {
      if (node.shadowRoot) roots.push(node.shadowRoot);
      if (found.length < BROWSER_DEBUG.MAX_ELEMENTS && debugInteractive(node) && shown(node)) found.push(node);
    }
  }
  function observeDebugPointer(node, reached) {
    const listener = (event) => {
      if (event.isTrusted && event.composedPath().some((target) => target instanceof Node && (target === node || node.contains(target))))
        reached();
    };
    const stop = () => {
      document.removeEventListener("mousemove", listener, true);
      clearTimeout(timer);
    };
    const timer = setTimeout(stop, BROWSER_DEBUG.OPERATION_MS);
    document.addEventListener("mousemove", listener, true);
    return stop;
  }

  // ../../agentchrome/browser/src/preload/debug-owners.ts
  var DebugOwners = class {
    /** Exact nodes, never URL/name selectors. */
    nodes = /* @__PURE__ */ new Map();
    /** A child challenge is consumed synchronously before page listeners can replay it. */
    pending = /* @__PURE__ */ new Map();
    /** One-use results await native collection. */
    results = /* @__PURE__ */ new Map();
    /** Monotonic document-local owner identities. */
    next = 0;
    /** Resolved owner observations are consumed without waiting on unrelated candidate parents. */
    ready = /* @__PURE__ */ new Map();
    /** Install before author scripts; late installation is never used as a fallback. */
    constructor() {
      addEventListener("message", (event) => this.receive(event), { capture: true });
    }
    /** Native main arms a single-use challenge before instructing the exact child to send it. */
    arm(nonce) {
      if (!nonce || this.results.size >= BROWSER_DEBUG.MAX_PENDING || this.results.has(nonce))
        throw Error("Frame challenge capacity exceeded");
      const result = new Promise((resolve, reject) => this.start(nonce, resolve, reject));
      this.results.set(nonce, result);
      void result.catch(() => {
      });
    }
    /** Expiration cleans abandoned requests even when native collection never arrives. */
    start(nonce, resolve, reject) {
      const timer = setTimeout(() => this.cancel(nonce), BROWSER_DEBUG.OWNER_MS);
      this.pending.set(nonce, { resolve, reject, timer });
    }
    /** Separate collection lets native main await arming before the child is signalled. */
    async collect(nonce) {
      const result = this.results.get(nonce);
      if (!result) throw Error("Frame challenge is missing or already consumed");
      try {
        return await result;
      } finally {
        this.results.delete(nonce);
        this.ready.delete(nonce);
      }
    }
    /** Only trusted native postMessage delivery from the real child window can consume a challenge. */
    receive(event) {
      if (!event.isTrusted || event.data?.type !== BROWSER_DEBUG.MESSAGE || typeof event.data.nonce !== "string") return;
      const challenge = this.pending.get(event.data.nonce);
      if (!challenge) return;
      this.pending.delete(event.data.nonce);
      const owners = debugOwners().filter((node) => node.contentWindow === event.source);
      if (owners.length !== 1) return challenge.reject(Error("Frame owner is missing or ambiguous"));
      event.stopImmediatePropagation();
      const owner = this.remember(owners[0]);
      this.ready.set(event.data.nonce, owner);
      challenge.resolve(owner);
    }
    /** Nonblocking native discovery never waits on every unrelated candidate parent. */
    peek(nonce) {
      return this.ready.get(nonce) ?? null;
    }
    /** Retire unused candidate challenges after exact owner discovery or navigation. */
    cancel(nonce) {
      const pending = this.pending.get(nonce);
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(Error("Frame challenge retired"));
      }
      this.pending.delete(nonce);
      this.results.delete(nonce);
      this.ready.delete(nonce);
    }
    /** An owner reference stays attached to this exact connected DOM node. */
    remember(node) {
      for (const [id2, known] of this.nodes) {
        if (!known.isConnected) this.nodes.delete(id2);
        else if (known === node) return id2;
      }
      if (this.nodes.size >= BROWSER_DEBUG.MAX_FRAMES) throw Error("Frame owner limit exceeded");
      const id = `o-${++this.next}`;
      this.nodes.set(id, node);
      return id;
    }
    /** No selector or origin fallback can retarget an old owner reference. */
    get(id) {
      const node = this.nodes.get(id);
      if (!node?.isConnected) throw Error("Frame owner changed or closed");
      return node;
    }
  };

  // ../../agentchrome/browser/src/preload/debug-runtime.ts
  var randomValues = crypto.getRandomValues.bind(crypto);
  function generation() {
    return Array.from(randomValues(new Uint32Array(BROWSER_DEBUG.TOKEN_WORDS))).join("-");
  }
  var DebugDocument = class {
    /** Changes on trusted navigation, even when BFCache restores the same realm. */
    document = generation();
    /** Node capabilities never leave the isolated world. */
    nodes = new DebugNodes();
    /** The earliest capture listener owns parent/child association. */
    owners = new DebugOwners();
    /** Fixed operation map cannot expose arbitrary preload execution. */
    operations;
    /** Install during native document-start initialization, never as a late page-script fallback. */
    /** Browser-owned evaluator. */
    evaluate;
    /** Registration transport. */
    registration;
    constructor(evaluate, registration) {
      this.evaluate = evaluate;
      this.registration = registration;
      this.operations = this.operationMap();
      addEventListener("pagehide", (event) => this.retire(event), { capture: true });
      addEventListener(
        "pageshow",
        (event) => {
          if (event.isTrusted) this.register();
        },
        { capture: true }
      );
    }
    /** A registration contains no page-controlled native frame identity. */
    register() {
      this.registration({ kind: "register", document: this.document });
    }
    /** A stale document reference stays stale after navigation and BFCache restoration. */
    retire(event) {
      if (!event.isTrusted) return;
      this.registration({ kind: "retire", document: this.document });
      this.document = generation();
      this.nodes.releasePointer();
    }
    /** Requests validate their document before evaluating anything, within the same renderer turn. */
    async execute(request) {
      try {
        this.admit(request);
        return boundedDebugResponse({
          id: request.id,
          document: this.document,
          ok: true,
          data: await this.operations[request.kind](request.params ?? {})
        });
      } catch (why) {
        return {
          id: request.id,
          document: this.document,
          ok: false,
          error: String(why?.message ?? why).slice(0, BROWSER_DEBUG.MAX_ERROR)
        };
      }
    }
    /** Only initial metadata can omit a document capability. */
    admit(request) {
      if (request.document !== this.document && (request.document !== void 0 || request.kind !== "metadata"))
        throw Error("Frame changed or closed. Read the page again with frames:true.");
      if (!Object.hasOwn(this.operations, request.kind)) throw Error("Unsupported diagnostic operation");
    }
    /** The native boundary invokes named trusted handlers, never a caller-selected function. */
    operationMap() {
      return { ...this.documentOperations(), ...this.nodeOperations(), ...this.ownerOperations() };
    }
    /** Metadata is measured in the exact isolated document. */
    documentOperations() {
      return {
        metadata: () => ({
          document: this.document,
          url: location.href.length > BROWSER_DEBUG.MAX_URL ? location.href.slice(0, BROWSER_DEBUG.MAX_URL) + "\u2026 [URL shortened]" : location.href,
          width: innerWidth,
          height: innerHeight,
          dpr: devicePixelRatio
        }),
        read: () => this.nodes.read(),
        eval: (p) => this.evaluate(p.expression)
      };
    }
    /** Native main alone supplies node capability numbers issued by a read. */
    nodeOperations() {
      return {
        point: (p) => this.nodes.point(Number(p.element), p.scroll === true),
        type: (p) => this.nodes.type(Number(p.element), String(p.text ?? ""), p.submit === true),
        arm_pointer: (p) => this.nodes.armPointer(Number(p.element)),
        pointer_reached: () => this.nodes.pointerReached(),
        release_pointer: () => this.nodes.releasePointer()
      };
    }
    /** A one-use challenge associates actual WindowProxy sources with parent-private owner nodes. */
    ownerOperations() {
      return {
        owner_peek: (p) => this.owners.peek(String(p.nonce)),
        cancel_owner: (p) => this.owners.cancel(String(p.nonce)),
        arm: (p) => this.owners.arm(String(p.nonce)),
        owner_result: (p) => this.owners.collect(String(p.nonce)),
        challenge: (p) => parent.postMessage({ type: BROWSER_DEBUG.MESSAGE, nonce: p.nonce }, "*"),
        hit: (p) => this.hit(Number(p.x), Number(p.y)),
        project: (p) => this.project(p)
      };
    }
    /** Only actual browser hits can produce a private frame-owner reference. */
    hit(x, y) {
      const hit = debugElement(x, y);
      if (!hit) return { element: null };
      return {
        element: hit.data,
        owner: hit.node.matches("iframe,frame") ? this.owners.remember(hit.node) : null
      };
    }
    /** Projection checks actual interception unless the caller asks only for geometry. */
    project(p) {
      const owner = this.owners.get(String(p.owner));
      if (p.scroll === true) owner.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      const point = debugProject(owner, { x: Number(p.x), y: Number(p.y) }, p.inverse === true);
      const hit = p.inverse === true ? debugHit(Number(p.x), Number(p.y)) : debugHit(point.x, point.y);
      if (p.geometry !== true && hit !== owner)
        throw Error("Frame is covered at the requested point. No click was sent.");
      return point;
    }
  };
  function boundedDebugResponse(response) {
    if (new TextEncoder().encode(JSON.stringify(response)).length > BROWSER_DEBUG.MAX_REPLY_BYTES)
      return {
        id: response.id,
        document: response.document,
        ok: false,
        error: "Frame diagnostic result exceeded 256 KiB."
      };
    return response;
  }

  // ../../agentchrome/browser/src/preload/debug-webkit.ts
  var runtime = new DebugDocument(
    () => {
      throw Error("Page-world eval must use the native WK adapter");
    },
    (event) => window.webkit.messageHandlers.keel_debug.postMessage(JSON.stringify(event))
  );
  Object.defineProperty(globalThis, "__keelDebug", { value: runtime, configurable: false, writable: false });
  runtime.register();
})();
