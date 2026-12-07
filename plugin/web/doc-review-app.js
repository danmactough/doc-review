// doc-review-app.js — Browser-side logic for document review.

const reviewData = JSON.parse(document.getElementById("doc-review-data").textContent || "{}");

const state = {
  originalContent: reviewData.originalContent || "",
  editedContent: null,
  docPath: reviewData.docPath || "",
  filename: reviewData.filename || "",
  theme: reviewData.settings?.theme || "system",

  overallComments: [],
  selectionComments: [],

  editing: false,
  showingDiff: false,
};

const docTitleEl = document.getElementById("doc-title");
const docPathEl = document.getElementById("doc-path");
const renderedContentEl = document.getElementById("rendered-content");
const docContentEl = document.getElementById("doc-content");
const editRawButton = document.getElementById("edit-raw-button");
const showDiffButton = document.getElementById("show-diff-button");
const submitButton = document.getElementById("submit-button");
const cancelButton = document.getElementById("cancel-button");
const overallCommentsBar = document.getElementById("overall-comments-bar");
const overallCommentsList = document.getElementById("overall-comments-list");
const addOverallButton = document.getElementById("add-overall-button");
const selectionPopup = document.getElementById("selection-popup");
const selectionCommentInput = document.getElementById("selection-comment-input");
const addSelectionCommentButton = document.getElementById("add-selection-comment-button");
const cancelSelectionButton = document.getElementById("cancel-selection-button");
const overallCommentButton = document.getElementById("overall-comment-button");
const monacoEditorContainer = document.getElementById("monaco-editor-container");
const commentsSidebar = document.getElementById("comments-sidebar");
const commentsList = document.getElementById("comments-list");
const commentCountEl = document.getElementById("comment-count");
const diffModal = document.getElementById("diff-modal");
const diffContent = document.getElementById("diff-content");
const closeDiffModal = document.getElementById("close-diff-modal");
const settingsButton = document.getElementById("settings-button");
const settingsModal = document.getElementById("settings-modal");
const closeSettingsModal = document.getElementById("close-settings-modal");
const linkMenu = document.getElementById("link-menu");
const copyLinkButton = document.getElementById("copy-link-button");
const linkStatus = document.getElementById("link-status");
const themeInputs = document.querySelectorAll('input[name="theme"]');

let monacoApi = null;
let monacoEditor = null;
const darkSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
let pendingSelectionContext = null;
let pendingHighlightText = null;
let contextMenuHref = "";
let hoveredHref = "";
let copiedMessage = "";
let copiedTimeout = null;

// --------------------------------------------------------------------------
// Markdown rendering
// --------------------------------------------------------------------------

function renderMarkdown(md) {
  if (!window.markdownit) return `<pre class="text-review-text">${escapeHtml(md)}</pre>`;
  const mdInstance = window.markdownit({
    html: Boolean(window.DOMPurify),
    linkify: true,
    breaks: false,
    // An empty string tells markdown-it to render the block as plain escaped text.
    highlight: (code, language) =>
      window.hljs?.getLanguage(language) ? window.hljs.highlight(code, { language }).value : "",
  });
  let html = mdInstance.render(md);
  if (window.DOMPurify) {
    html = window.DOMPurify.sanitize(html, {
      ALLOWED_TAGS: ["h1","h2","h3","h4","h5","h6","p","ul","ol","li","pre","code","blockquote","table","thead","tbody","tr","th","td","a","img","hr","br","strong","em","del","ins","sup","sub","span","div","dl","dt","dd","figure","figcaption","mark","small","s","u","abbr","b","i","q","cite","kbd","samp","var","dfn","details","summary","input"],
    });
  }
  return html;
}

function currentContent() {
  return state.editedContent ?? state.originalContent;
}

function renderDocument() {
  const content = currentContent();
  renderedContentEl.innerHTML = renderMarkdown(content);
  applyCommentHighlights();
  renderMermaidDiagrams();
}

// Rendering is cached because the document is re-rendered on every text selection,
// and queued because Mermaid's theme is global configuration.
const mermaidSvgs = new Map();
let mermaidQueue = Promise.resolve();
let mermaidRenderCount = 0;

function renderMermaidDiagrams() {
  if (!window.mermaid) return;
  const theme = isDarkTheme() ? "dark" : "default";

  for (const code of renderedContentEl.querySelectorAll("pre > code.language-mermaid")) {
    const pre = code.parentElement;
    const source = code.textContent;
    const key = `${theme}\n${source}`;
    const show = () => {
      const diagram = document.createElement("div");
      diagram.className = `mermaid-diagram ${pre.className}`;
      diagram.innerHTML = mermaidSvgs.get(key);
      pre.replaceWith(diagram);
    };

    if (mermaidSvgs.has(key)) { show(); continue; }

    mermaidQueue = mermaidQueue
      .then(async () => {
        if (!mermaidSvgs.has(key)) {
          window.mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme });
          const { svg } = await window.mermaid.render(`mermaid-${++mermaidRenderCount}`, source);
          mermaidSvgs.set(key, svg);
        }
        if (pre.isConnected) show();
      })
      // An invalid diagram stays on screen as its source.
      .catch((error) => console.warn("Mermaid rendering failed", error));
  }
}

function applyCommentHighlights() {
  for (const c of state.selectionComments) {
    if (c.anchorStatus === "attached" && c.anchor?.selectedText) {
      highlightTextInDOM({ root: renderedContentEl, text: c.anchor.selectedText, occurrence: c.anchor.occurrence });
    }
  }
  if (pendingHighlightText) {
    highlightTextInDOM({ root: renderedContentEl, text: pendingHighlightText, occurrence: pendingSelectionContext?.occurrence, className: "comment-highlight-pending" });
  }
}

function textNodesOutsideDiagrams(root) {
  // Wrapping text inside a diagram's SVG in a span would make that text disappear.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, (node) =>
    node.parentElement?.closest("svg") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT);
  const nodes = [];
  let fullText = "";
  while (walker.nextNode()) {
    const node = walker.currentNode;
    nodes.push({ node, start: fullText.length });
    fullText += node.textContent;
  }
  return { nodes, fullText };
}

function stripWhitespace(text) {
  return text.replace(/\s/g, "");
}

// A selection's line breaks and tabs between blocks differ from the DOM's whitespace,
// so matching ignores whitespace and maps each match back to offsets in fullText.
function findMatches(fullText, text) {
  const offsets = [];
  let compact = "";
  for (let i = 0; i < fullText.length; i++) {
    if (/\s/.test(fullText[i])) continue;
    for (const char of fullText[i].toLowerCase()) {
      compact += char;
      offsets.push(i);
    }
  }
  const needle = stripWhitespace(text).toLowerCase();
  const matches = [];
  if (!needle) return matches;
  for (let i = compact.indexOf(needle); i !== -1; i = compact.indexOf(needle, i + 1)) {
    matches.push({ start: offsets[i], end: offsets[i + needle.length - 1] + 1 });
  }
  return matches;
}

function highlightTextInDOM({ root, text, occurrence = 0, className = "comment-highlight" }) {
  if (!root || !text) return;
  // Syntax highlighting splits code into many text nodes, so a match can span several.
  const { nodes, fullText } = textNodesOutsideDiagrams(root);
  const matches = findMatches(fullText, text);
  // Edits can remove earlier occurrences.
  const match = matches[occurrence] ?? matches[0];
  if (!match) return;

  for (const { node, start } of nodes) {
    const from = Math.max(match.start - start, 0);
    const to = Math.min(match.end - start, node.textContent.length);
    if (from >= to) continue;
    // The line breaks between blocks, list items and table rows are not worth marking.
    const part = node.textContent.slice(from, to);
    if (part.includes("\n") && !part.trim()) continue;

    const frag = document.createDocumentFragment();
    if (from > 0) frag.appendChild(document.createTextNode(node.textContent.slice(0, from)));
    const span = document.createElement("span");
    span.className = className;
    span.textContent = node.textContent.slice(from, to);
    frag.appendChild(span);
    const after = node.textContent.slice(to);
    if (after) frag.appendChild(document.createTextNode(after));
    node.parentElement.replaceChild(frag, node);
  }
}

// --------------------------------------------------------------------------
// Tracked changes rendering
// --------------------------------------------------------------------------

function renderTrackedChanges() {
  if (state.editedContent === null) { renderDocument(); return; }

  const origHtml = renderMarkdown(state.originalContent);
  const editHtml = renderMarkdown(state.editedContent);
  const origBlocks = extractBlockTexts(origHtml);
  const editBlocks = extractBlockTexts(editHtml);
  const changes = computeBlockChanges(origBlocks, editBlocks);

  const container = document.createElement("div");
  container.innerHTML = editHtml;

  const blockNodes = container.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, table, dl, dd");
  let blockIndex = 0;
  for (const node of blockNodes) {
    const change = changes.find((c) => c.type !== "unchanged" && c.editBlockIndex === blockIndex);
    if (change) {
      if (change.type === "insert" || change.type === "replace") {
        if (["PRE", "TABLE"].includes(node.tagName)) {
          node.classList.add("changed-block-marker");
          const badge = document.createElement("div");
          badge.className = "text-xs text-review-warning font-medium mb-1";
          badge.textContent = change.type === "insert" ? "▲ Added" : "◉ Changed";
          node.parentNode.insertBefore(badge, node);
        } else {
          wrapChanges(node);
        }
      }
    }
    blockIndex++;
  }

  // Render deletions
  const origContainer = document.createElement("div");
  origContainer.innerHTML = origHtml;
  const origBlockNodes = origContainer.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, table, dl, dd");

  const deletions = [];
  for (const change of changes) {
    if (change.type === "delete") {
      const origNode = origBlockNodes[change.origBlockIndex];
      if (!origNode) continue;
      const wrapper = document.createElement("div");
      wrapper.className = "opacity-60";
      const label = document.createElement("div");
      label.className = "text-xs text-review-danger font-medium mb-1";
      label.textContent = "▼ Removed";
      wrapper.appendChild(label);
      const del = document.createElement("del");
      del.style.textDecoration = "line-through";
      del.style.color = "var(--color-review-danger)";
      del.appendChild(origNode.cloneNode(true));
      wrapper.appendChild(del);
      deletions.push({ insertAfter: change.origBlockIndex, el: wrapper });
    }
  }

  deletions.sort((a, b) => a.insertAfter - b.insertAfter);
  for (const item of deletions) {
    const target = changes.find((c) => c.origBlockIndex >= item.insertAfter && c.type !== "delete");
    if (target && target.editBlockIndex !== undefined && blockNodes[target.editBlockIndex]) {
      blockNodes[target.editBlockIndex].parentNode.insertBefore(item.el, blockNodes[target.editBlockIndex]);
    } else {
      container.appendChild(item.el);
    }
  }

  renderedContentEl.innerHTML = container.innerHTML;
  applyCommentHighlights();
  renderMermaidDiagrams();
}

function extractBlockTexts(html) {
  const container = document.createElement("div");
  container.innerHTML = html;
  return Array.from(container.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, table, dl, dd"), (node) => node.textContent.trim());
}

function computeBlockChanges(orig, edit) {
  const changes = [];
  const lcs = computeLCS(orig, edit);
  let oi = 0, ei = 0, lcsi = 0;
  while (oi < orig.length || ei < edit.length) {
    if (lcsi < lcs.length && oi < orig.length && ei < edit.length && orig[oi] === lcs[lcsi] && edit[ei] === lcs[lcsi]) {
      changes.push({ type: "unchanged", origBlockIndex: oi, editBlockIndex: ei });
      oi++; ei++; lcsi++;
    } else {
      const origStart = oi;
      while (oi < orig.length && (lcsi >= lcs.length || orig[oi] !== lcs[lcsi])) oi++;
      const editStart = ei;
      while (ei < edit.length && (lcsi >= lcs.length || edit[ei] !== lcs[lcsi])) ei++;
      for (let i = origStart; i < oi; i++) changes.push({ type: "delete", origBlockIndex: i });
      for (let i = editStart; i < ei; i++) changes.push({ type: i < editStart + (oi - origStart) ? "replace" : "insert", editBlockIndex: i });
    }
  }
  return changes;
}

function wrapChanges(node) {
  if (node.childNodes.length === 1 && node.childNodes[0].nodeType === Node.TEXT_NODE) {
    const ins = document.createElement("ins");
    ins.textContent = node.textContent;
    node.textContent = "";
    node.appendChild(ins);
  } else {
    node.style.borderLeft = "3px solid #2ea043";
    node.style.paddingLeft = "12px";
    node.style.background = "rgba(46, 160, 67, 0.06)";
    node.style.borderRadius = "4px";
  }
}

// --------------------------------------------------------------------------
// Selection comments
// --------------------------------------------------------------------------

function getHeadingPath(node) {
  const path = [];
  for (const heading of renderedContentEl.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const precedes = heading.contains(node) || heading.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING;
    if (!precedes || heading.closest("del")) continue;
    const level = Number(heading.tagName[1]);
    while (path.length && path.at(-1).level >= level) path.pop();
    path.push({ level, text: heading.textContent.trim() });
  }
  return path.map((h) => h.text).join(" > ");
}

function getOccurrence(range, text) {
  const { nodes, fullText } = textNodesOutsideDiagrams(renderedContentEl);
  // A selection can start on an element, so look for the first text node it reaches.
  const first = nodes.find(({ node }) => range.comparePoint(node, node.length) > 0);
  if (!first) return 0;
  const selectionStart = first.start + (first.node === range.startContainer ? range.startOffset : 0);
  const matches = findMatches(fullText, text);
  const index = matches.findIndex((match) => match.end > selectionStart);
  return Math.max(index, 0);
}

function getNearestBlockText(node) {
  let current = node;
  while (current && current !== renderedContentEl && current !== document.body) {
    if (/^(P|H[1-6]|LI|BLOCKQUOTE|PRE|TD)$/.test(current.tagName)) return current.textContent.trim().slice(0, 100);
    current = current.parentElement;
  }
  return "";
}

function getSelectionContext() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const text = sel.toString().trim();
  if (!text) return null;

  const fullText = range.startContainer.textContent || "";
  return {
    selectedText: text,
    occurrence: getOccurrence(range, text),
    beforeText: fullText.slice(Math.max(0, range.startOffset - 60), range.startOffset).trim(),
    afterText: fullText.slice(range.endOffset, range.endOffset + 60).trim(),
    headingPath: getHeadingPath(range.startContainer),
    nearestBlockText: getNearestBlockText(range.startContainer),
  };
}

function wouldOverlap({ selectedText, headingPath, occurrence }) {
  const text = selectedText.toLowerCase();
  return state.selectionComments.some(({ anchor }) => {
    const other = anchor.selectedText.toLowerCase();
    if (anchor.headingPath !== headingPath) return false;
    if (other === text) return anchor.occurrence === occurrence;
    return text.includes(other) || other.includes(text);
  });
}

function addSelectionComment() {
  if (!pendingSelectionContext) return;
  const ctx = pendingSelectionContext;

  if (wouldOverlap(ctx)) {
    const btn = addSelectionCommentButton;
    btn.textContent = "Overlaps!";
    btn.style.background = "#da3633";
    setTimeout(() => { btn.textContent = "Add"; btn.style.background = ""; }, 1500);
    return;
  }

  state.selectionComments.push({
    id: generateId(),
    body: selectionCommentInput ? selectionCommentInput.value.trim() : "",
    anchor: ctx,
    anchorStatus: "attached",
  });
  pendingHighlightText = null;
  hideSelectionPopup();
  renderTrackedChanges();
  renderCommentsSidebar();
}

// --------------------------------------------------------------------------
// Overall comments
// --------------------------------------------------------------------------

function addOverallComment() {
  state.overallComments.push({ id: generateId(), body: "" });
  renderOverallComments();
  renderCommentsSidebar();
}

function renderOverallComments() {
  overallCommentsBar.classList.toggle("hidden", state.overallComments.length === 0);
  overallCommentsList.innerHTML = "";
  for (const comment of state.overallComments) {
    const card = document.createElement("div");
    card.className = "flex items-start gap-2 bg-review-bg rounded-md border border-review-border p-2";
    const ta = document.createElement("textarea");
    ta.className = "scrollbar-thin flex-1 resize-none rounded border border-review-border bg-review-input px-2 py-1 text-xs text-review-text outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500";
    ta.rows = 2;
    ta.placeholder = "Add a note about the document...";
    ta.value = comment.body;
    ta.addEventListener("input", () => { comment.body = ta.value; });
    const del = document.createElement("button");
    del.className = "cursor-pointer rounded-md border border-transparent bg-transparent px-2 py-1 text-xs text-review-muted hover:bg-red-500/10 hover:text-review-danger shrink-0";
    del.textContent = "×";
    del.title = "Delete note";
    del.addEventListener("click", () => {
      state.overallComments = state.overallComments.filter((c) => c.id !== comment.id);
      renderOverallComments();
      renderCommentsSidebar();
    });
    card.appendChild(ta);
    card.appendChild(del);
    overallCommentsList.appendChild(card);
  }
}

// --------------------------------------------------------------------------
// Selection popup
// --------------------------------------------------------------------------

function showSelectionPopup(x, y) {
  selectionPopup.classList.remove("hidden");
  const { offsetWidth, offsetHeight } = selectionPopup;
  selectionPopup.style.left = `${Math.max(8, Math.min(x, window.innerWidth - offsetWidth - 8))}px`;
  selectionPopup.style.top = `${Math.max(8, Math.min(y, window.innerHeight - offsetHeight - 8))}px`;
}

function hideSelectionPopup() {
  selectionPopup.classList.add("hidden");
  if (selectionCommentInput) selectionCommentInput.value = "";
  pendingSelectionContext = null;
  pendingHighlightText = null;
  renderTrackedChanges();
}

// --------------------------------------------------------------------------
// Comments sidebar
// --------------------------------------------------------------------------

function renderCommentsSidebar() {
  if (state.selectionComments.length === 0) { commentsSidebar.classList.add("hidden"); return; }
  commentsSidebar.classList.remove("hidden");
  commentsList.innerHTML = "";
  commentCountEl.textContent = state.selectionComments.length;

  for (const c of state.selectionComments) {
    const item = document.createElement("div");
    const isDetached = c.anchorStatus === "detached";
    item.className = `px-3 py-2 ${isDetached ? "detached-comment" : ""}`;
    const anchor = c.anchor || {};
    const heading = anchor.headingPath ? escapeHtml(anchor.headingPath) : "";
    const quote = anchor.selectedText ? `"${escapeHtml(anchor.selectedText.slice(0, 80))}"` : "";
    const statusLabel = isDetached ? ' <span class="text-review-danger">(detached)</span>' : "";
    item.innerHTML = `
      <div class="flex items-center justify-between">
        <span class="text-xs font-medium text-review-text">Selection comment${statusLabel}</span>
        <button data-id="${escapeHtml(c.id)}" class="delete-comment cursor-pointer text-xs text-review-muted hover:text-review-danger">×</button>
      </div>
      ${heading ? `<div class="mt-0.5 text-[10px] text-review-muted">${heading}</div>` : ""}
      ${quote ? `<div class="mt-0.5 text-[10px] text-review-muted italic">${quote}</div>` : ""}
      <textarea data-comment-id="${escapeHtml(c.id)}" class="mt-1 scrollbar-thin w-full resize-none rounded border border-review-border bg-review-input px-2 py-1 text-xs text-review-text outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500" rows="2" placeholder="Write a comment...">${escapeHtml(c.body)}</textarea>
    `;
    item.querySelector(".delete-comment").addEventListener("click", () => {
      state.selectionComments = state.selectionComments.filter((sc) => sc.id !== c.id);
      renderTrackedChanges();
      renderCommentsSidebar();
    });
    item.querySelector("textarea").addEventListener("input", (e) => { c.body = e.target.value; });
    commentsList.appendChild(item);
  }
}

// --------------------------------------------------------------------------
// Raw Markdown editing (Monaco)
// --------------------------------------------------------------------------

function setupMonacoEditor() {
  if (monacoApi && monacoEditor) {
    monacoEditor.setValue(currentContent());
    monacoEditor.focus();
    return;
  }

  window.require.config({ paths: { vs: "https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.52.2/min/vs" } });
  window.require(["vs/editor/editor.main"], function () {
    monacoApi = window.monaco;
    monacoApi.editor.defineTheme("review-dark", { base: "vs-dark", inherit: true, rules: [], colors: { "editor.background": "#0d1117" } });
    applyMonacoTheme();
    monacoEditor = monacoApi.editor.create(monacoEditorContainer, {
      value: currentContent(),
      language: "markdown",
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: "on",
      fontSize: 13,
      lineNumbers: "on",
      renderWhitespace: "selection",
    });
    monacoEditor.focus();
  });
}

function isDarkTheme() {
  return state.theme === "system" ? darkSchemeQuery.matches : state.theme === "dark";
}

function applyMonacoTheme() {
  monacoApi?.editor.setTheme(isDarkTheme() ? "review-dark" : "vs");
}

function applyTheme() {
  document.documentElement.style.colorScheme = state.theme === "system" ? "light dark" : state.theme;
  applyMonacoTheme();
}

darkSchemeQuery.addEventListener("change", () => {
  applyMonacoTheme();
  renderTrackedChanges();
});

function saveRawEdits() {
  const newContent = monacoEditor ? monacoEditor.getValue() : currentContent();
  state.editedContent = newContent === state.originalContent ? null : newContent;
  exitRawEditMode();
}

function exitRawEditMode() {
  state.editing = false;
  docContentEl.classList.remove("hidden");
  monacoEditorContainer.classList.add("hidden");
  editRawButton.classList.remove("hidden");
  showDiffButton.classList.toggle("hidden", state.editedContent === null);
  const toolbar = document.getElementById("monaco-toolbar");
  if (toolbar) toolbar.classList.add("hidden");
  reanchorAfterEdit();
}

function reanchorAfterEdit() {
  const editedText = renderedText(currentContent());

  for (const c of state.selectionComments) {
    if (!c.anchor?.selectedText) { c.anchorStatus = "detached"; continue; }
    const quote = c.anchor.selectedText.trim();
    if (!quote) { c.anchorStatus = "detached"; continue; }
    if (stripWhitespace(editedText).includes(stripWhitespace(quote))) { c.anchorStatus = "attached"; continue; }
    const words = quote.split(/\s+/).filter((w) => w.length > 2);
    const matched = words.filter((w) => editedText.includes(w)).length;
    c.anchorStatus = (words.length > 0 && matched / words.length >= 0.6) ? "attached" : "detached";
  }
  renderCommentsSidebar();
  renderTrackedChanges();
}

function renderedText(markdown) {
  const c = document.createElement("div");
  c.innerHTML = renderMarkdown(markdown);
  return c.textContent || "";
}

// --------------------------------------------------------------------------
// Diff computation
// --------------------------------------------------------------------------

function computeUnifiedDiff(original, edited) {
  if (original === edited) return "No changes.";
  const origLines = original.split("\n");
  const editLines = edited.split("\n");
  const lcs = computeLCS(origLines, editLines);
  return buildDiffText(origLines, editLines, lcs).join("\n") || "No changes.";
}

function computeLCS(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
  const result = [];
  let i = m, j = n;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) { result.unshift(a[i - 1]); i--; j--; }
    else if (dp[i - 1][j] > dp[i][j - 1]) i--;
    else j--;
  }
  return result;
}

function buildDiffText(origLines, editLines, lcs) {
  const hunks = [];
  let oi = 0, ei = 0, lcsi = 0;
  while (oi < origLines.length || ei < editLines.length) {
    if (lcsi < lcs.length && oi < origLines.length && ei < editLines.length && origLines[oi] === lcs[lcsi] && editLines[ei] === lcs[lcsi]) {
      oi++; ei++; lcsi++; continue;
    }
    const hunk = { origStart: oi + 1, editStart: ei + 1, origLines: [], editLines: [] };
    while (oi < origLines.length && (lcsi >= lcs.length || origLines[oi] !== lcs[lcsi])) hunk.origLines.push(origLines[oi++]);
    while (ei < editLines.length && (lcsi >= lcs.length || editLines[ei] !== lcs[lcsi])) hunk.editLines.push(editLines[ei++]);
    hunks.push(hunk);
  }
  const output = [];
  for (const h of hunks) {
    output.push(`@@ -${h.origStart},${h.origLines.length} +${h.editStart},${h.editLines.length} @@`);
    for (const l of h.origLines) output.push(`-${l}`);
    for (const l of h.editLines) output.push(`+${l}`);
  }
  return output;
}

// --------------------------------------------------------------------------
// Submit / Cancel
// --------------------------------------------------------------------------

function submitReview() {
  if (state.editing) saveRawEdits();
  const editedContent = currentContent();
  const diff = computeUnifiedDiff(state.originalContent, editedContent);
  const payload = {
    type: "submit",
    payload: {
      originalContent: state.originalContent,
      editedContent, diff,
      overallComments: state.overallComments.map((c) => ({ id: c.id, body: c.body.trim() })),
      selectionComments: state.selectionComments.map((c) => ({ id: c.id, body: c.body.trim(), anchor: c.anchor, anchorStatus: c.anchorStatus })),
      docPath: state.docPath,
    },
  };
  if (window.glimpse?.send) { window.glimpse.send(payload); window.glimpse.close(); }
}

function cancelReview() {
  if (window.glimpse?.send) { window.glimpse.send({ type: "cancel" }); window.glimpse.close(); }
}

// --------------------------------------------------------------------------
// Links
// --------------------------------------------------------------------------

function linkHref(link) {
  return link.getAttribute("href") || link.getAttribute("xlink:href") || "";
}

function hideLinkMenu() {
  linkMenu.classList.add("hidden");
}

// navigator.clipboard is missing outside secure contexts, which inline HTML may not be.
function copyWithSelection(text) {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.className = "fixed opacity-0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  return copied;
}

async function copyLink(href) {
  if (!href) return;
  let copied = copyWithSelection(href);
  if (!copied) {
    copied = await navigator.clipboard?.writeText(href).then(() => true, () => false);
  }
  copiedMessage = copied ? `Link copied: ${href}` : `Could not copy link: ${href}`;
  updateLinkStatus();
  clearTimeout(copiedTimeout);
  copiedTimeout = setTimeout(() => {
    copiedMessage = "";
    updateLinkStatus();
  }, 2500);
}

function updateLinkStatus() {
  const message = copiedMessage || hoveredHref;
  linkStatus.textContent = message;
  linkStatus.classList.toggle("hidden", !message);
}

// --------------------------------------------------------------------------
// Utility
// --------------------------------------------------------------------------

function generateId() {
  return `${Date.now()}:${Math.random().toString(16).slice(2, 10)}`;
}

function escapeHtml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// --------------------------------------------------------------------------
// Event listeners
// --------------------------------------------------------------------------

docContentEl.addEventListener("mouseup", (e) => {
  // WebKit selects the word under a right-click, which must not open the comment popup.
  if (state.editing || e.button === 2) return;
  if (!selectionPopup.classList.contains("hidden")) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const text = sel.toString().trim();
  if (!text || text.length < 2) return;
  const range = sel.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return;
  pendingSelectionContext = getSelectionContext();
  pendingHighlightText = text;
  renderTrackedChanges();
  showSelectionPopup(rect.left + rect.width / 2 - 100, rect.bottom + 8);
});

document.addEventListener("mousedown", (e) => {
  if (selectionPopup.classList.contains("hidden")) return;
  if (!selectionPopup.contains(e.target) && e.target !== docContentEl) hideSelectionPopup();
});

// Following a link would replace the review window and lose all feedback,
// so a click copies the address instead.
renderedContentEl.addEventListener("click", (e) => {
  const link = e.target.closest("a");
  if (!link) return;
  e.preventDefault();
  if (selectionPopup.classList.contains("hidden")) copyLink(linkHref(link));
});

renderedContentEl.addEventListener("contextmenu", (e) => {
  const link = e.target.closest("a");
  if (!link) return;
  e.preventDefault();
  contextMenuHref = linkHref(link);
  linkMenu.classList.remove("hidden");
  linkMenu.style.left = `${Math.min(e.clientX, window.innerWidth - linkMenu.offsetWidth - 8)}px`;
  linkMenu.style.top = `${Math.min(e.clientY, window.innerHeight - linkMenu.offsetHeight - 8)}px`;
});

renderedContentEl.addEventListener("mouseover", (e) => {
  const link = e.target.closest("a");
  hoveredHref = link ? linkHref(link) : "";
  updateLinkStatus();
});
renderedContentEl.addEventListener("mouseleave", () => {
  hoveredHref = "";
  updateLinkStatus();
});

copyLinkButton.addEventListener("click", () => {
  hideLinkMenu();
  copyLink(contextMenuHref);
});
document.addEventListener("mousedown", (e) => { if (!linkMenu.contains(e.target)) hideLinkMenu(); });
docContentEl.addEventListener("scroll", hideLinkMenu);

addSelectionCommentButton.addEventListener("click", addSelectionComment);
cancelSelectionButton.addEventListener("click", hideSelectionPopup);
overallCommentButton.addEventListener("click", addOverallComment);
addOverallButton.addEventListener("click", addOverallComment);

editRawButton.addEventListener("click", () => {
  if (state.editing) return;
  state.editing = true;
  docContentEl.classList.add("hidden");
  monacoEditorContainer.classList.remove("hidden");
  editRawButton.classList.add("hidden");
  showDiffButton.classList.add("hidden");

  let toolbar = document.getElementById("monaco-toolbar");
  if (!toolbar) {
    toolbar = document.createElement("div");
    toolbar.id = "monaco-toolbar";
    toolbar.className = "flex items-center justify-between border-b border-review-border bg-review-panel px-4 py-2 shrink-0";
    toolbar.innerHTML = `<span class="text-xs font-medium text-review-text">Editing raw Markdown</span><div class="flex gap-2"><button id="save-raw-button" class="cursor-pointer rounded-md border border-[rgba(240,246,252,0.1)] bg-[#238636] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#2ea043]">Save & return</button><button id="cancel-raw-button" class="cursor-pointer rounded-md border border-review-border bg-review-panel px-3 py-1.5 text-xs font-medium text-review-text hover:bg-review-hover">Cancel</button></div>`;
    monacoEditorContainer.parentNode.insertBefore(toolbar, monacoEditorContainer);
    toolbar.querySelector("#save-raw-button").addEventListener("click", saveRawEdits);
    toolbar.querySelector("#cancel-raw-button").addEventListener("click", exitRawEditMode);
  }
  toolbar.classList.remove("hidden");
  setupMonacoEditor();
});

showDiffButton.addEventListener("click", () => {
  if (state.editedContent === null) return;
  diffContent.textContent = computeUnifiedDiff(state.originalContent, state.editedContent);
  diffModal.classList.remove("hidden");
});

closeDiffModal.addEventListener("click", () => diffModal.classList.add("hidden"));
diffModal.addEventListener("mousedown", (e) => { if (e.target === diffModal) diffModal.classList.add("hidden"); });
settingsButton.addEventListener("click", () => settingsModal.classList.remove("hidden"));
closeSettingsModal.addEventListener("click", () => settingsModal.classList.add("hidden"));
settingsModal.addEventListener("mousedown", (e) => { if (e.target === settingsModal) settingsModal.classList.add("hidden"); });
for (const input of themeInputs) {
  input.checked = input.value === state.theme;
  input.addEventListener("change", () => {
    state.theme = input.value;
    applyTheme();
    renderTrackedChanges();
    window.glimpse?.send({ type: "settings", payload: { theme: state.theme } });
  });
}
submitButton.addEventListener("click", submitReview);
cancelButton.addEventListener("click", cancelReview);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!linkMenu.classList.contains("hidden")) { hideLinkMenu(); return; }
    if (!settingsModal.classList.contains("hidden")) { settingsModal.classList.add("hidden"); return; }
    if (!diffModal.classList.contains("hidden")) { diffModal.classList.add("hidden"); return; }
    if (!selectionPopup.classList.contains("hidden")) { hideSelectionPopup(); return; }
    // Escape must not discard edits. The Cancel button does that explicitly.
    if (state.editing && monacoEditor?.getValue() === currentContent()) { exitRawEditMode(); return; }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    if (selectionPopup.classList.contains("hidden")) submitReview();
    else addSelectionComment();
  }
});

// --------------------------------------------------------------------------
// Init
// --------------------------------------------------------------------------

docTitleEl.textContent = `doc review: ${state.filename || ""}`;
docPathEl.textContent = state.docPath || "";
applyTheme();
renderDocument();
editRawButton.classList.remove("hidden");