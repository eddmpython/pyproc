// browserAutomation.js - compact observe, opaque locator, 순차 action pipeline 실행기.
import {
  BROWSER_AUTOMATION_ACTIONS,
  BROWSER_AUTOMATION_MAX_ACTIONS,
  BROWSER_AUTOMATION_DEFAULT_MAX_NODES,
  BROWSER_AUTOMATION_DEFAULT_WAIT_MS,
  inspectBrowserAutomationActions,
  validateBrowserAutomationActions,
} from "./browserAutomationCatalog.js";
import {
  BROWSER_CONTROL_COMMAND_RISKS,
} from "./browserControlPolicy.js";
import {
  BrowserControlError,
  BROWSER_CONTROL_ERROR_CODES,
} from "./browserControlPort.js";
import {
  actionLocator,
  browserLocatorExpression,
  describeBrowserLocator,
  parseBrowserLocatorCount,
} from "./browserLocator.js";
import {
  BROWSER_ACTIONABILITY_DEFAULT_TIMEOUT_MS,
  BROWSER_ACTIONABILITY_FUNCTION,
  browserActionabilityFingerprint,
  browserActionabilityRequirements,
  frameContentSize,
  mapViewportPointToQuad,
  waitForBrowserActionability,
} from "./browserActionability.js";
import { InputStateGuard } from "./inputStateGuard.js";
import { BrowserObservation, redactImageAddress, redactLinkAddress } from "./browserObservation.js";
import { BrowserTrace } from "./browserTrace.js";
import { BrowserLifecycle } from "./browserLifecycle.js";
import { BrowserDownload } from "./browserDownload.js";
import { BrowserScreenshot } from "./browserScreenshot.js";
import { BrowserSecretInput, secretInputError } from "./browserSecretInput.js";
import {
  APX_ERROR_CODES,
  APX_REPRESENTATION,
  perceptionOptionsFromInput,
} from "../perception/apxCatalog.js";
import { APX_SITUATION_REPRESENTATION } from "../perception/situationCatalog.js";
import { ActionEvidenceLoop } from "../perception/actionEvidence.js";
import { ActionConvergence, shouldReobserveAction } from "../perception/actionConvergence.js";
import { PerceptionSpace } from "../perception/perceptionSpace.js";
import { WebCdpSensor } from "../perception/profiles/webCdpSensor.js";
import {
  createSemanticInventoryError,
  createSemanticInventoryEvidence,
  SEMANTIC_INVENTORY_ERROR_CODES,
  SEMANTIC_INVENTORY_MAX_ITEMS,
  SemanticInventory,
} from "../automationSpace/semanticInventory.js";

export const BROWSER_AUTOMATION_ERROR_CODES = Object.freeze({
  actionRejected: "BROWSER_AUTOMATION_ACTION_REJECTED",
  actionDenied: "BROWSER_AUTOMATION_ACTION_DENIED",
  invalidAction: "BROWSER_AUTOMATION_INVALID_ACTION",
  staleLocator: "BROWSER_AUTOMATION_STALE_LOCATOR",
  strictLocator: "BROWSER_AUTOMATION_STRICT_LOCATOR",
  targetMissing: "BROWSER_AUTOMATION_TARGET_MISSING",
  actionabilityTimeout: "BROWSER_AUTOMATION_ACTIONABILITY_TIMEOUT",
  inputReleaseFailed: "BROWSER_INPUT_RELEASE_FAILED",
  waitTimeout: "BROWSER_AUTOMATION_WAIT_TIMEOUT",
});

const WAIT_POLL_MS = 100;
const MAX_REPORTED_REQUEST_IDS = 16;
const TEXT_LIMIT = 500;
// An editable field holds what the caller typed, and the caller compares it whole before submitting (a site may cut
// a long caption only after posting). Its value and fill range are read to this length; other text stays at TEXT_LIMIT.
const EDIT_TEXT_LIMIT = 10000;
const STORAGE_VALUE_LIMIT = 10000;
const AX_STATES = new Set([
  "checked", "disabled", "editable", "expanded", "focused", "level", "pressed", "readonly", "required", "selected",
]);
const AX_INTERACTIVE_ROLES = new Set([
  "button", "checkbox", "combobox", "gridcell", "link", "listbox", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "radio", "scrollbar", "searchbox", "slider", "spinbutton", "switch", "tab",
  "textbox", "treeitem",
]);
const AX_CONTEXT_ROLES = new Set([
  "alert", "dialog", "form", "heading", "main", "navigation", "region", "status",
]);
const AX_LIVE_ROLES = new Set(["alert", "status"]);
const AX_TEXT_ROLES = new Set(["InlineTextBox", "StaticText"]);
// Roles whose AX `url` property is the image the element shows: Chromium reports it as the absolute address of the
// source it chose (the picture source or srcset candidate, not only `src`). A link's `url` is where it goes and is
// copied under the link rule (redactLinkAddress); an image button's `url` is not copied.
const AX_IMAGE_ROLES = new Set(["image", "img"]);
const AX_LINK_ROLES = new Set(["link"]);

const TARGET_IDENTITY_FUNCTION = `function(other) {
  "use strict";
  return !!this && this === other;
}`;

const TEXT_ELEMENT_FUNCTION = `function() {
  "use strict";
  return this.nodeType === 3 && this.isConnected ? this.parentElement : null;
}`;

const SECRET_FIELD_FUNCTION = `function(origin, field) {
  return !!this && this.isConnected && this.ownerDocument.defaultView.location.origin === origin
    && this.tagName === "INPUT" && (field === "password" ? this.type === "password"
      : ["text", "email", "tel"].includes(this.type));
}`;

const FILL_FUNCTION = `function(value, origin, field) {
  "use strict";
  if (!this || this.nodeType !== 1) throw new Error("browser action target is not an Element");
  const assertSecretField = () => {
    if (origin && (!this.isConnected || this.ownerDocument.defaultView.location.origin !== origin
      || this.tagName !== "INPUT" || (field === "password" ? this.type !== "password"
        : !["text", "email", "tel"].includes(this.type)))) throw new Error("secret field changed before input");
  };
  assertSecretField();
  this.focus();
  assertSecretField();
  if (this.isContentEditable) {
    const selection = this.ownerDocument.getSelection();
    const range = this.ownerDocument.createRange();
    range.selectNodeContents(this);
    selection.removeAllRanges();
    selection.addRange(range);
    return { tag: this.tagName.toLowerCase(), contenteditable: true };
  }
  const view = this.ownerDocument.defaultView;
  const prototype = this.tagName === "TEXTAREA" ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (!setter) throw new Error("browser fill target is not editable");
  setter.call(this, value);
  this.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return { tag: this.tagName.toLowerCase(), ...(origin || this.type === "password"
    ? { redacted: true } : { value: String(this.value) }), inputMode: "nativeSetter" };
}`;

const CONTENTEDITABLE_FILL_RESULT_FUNCTION = `function() {
  "use strict";
  if (!this || this.nodeType !== 1) throw new Error("browser fill target is not an Element");
  if (!this.isConnected) {
    return { tag: this.tagName.toLowerCase(), value: null, inputMode: "trusted", targetDetached: true };
  }
  if (!this.isContentEditable) throw new Error("browser fill target is not editable");
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return { tag: this.tagName.toLowerCase(), value: String(this.textContent || ""), inputMode: "trusted" };
}`;

const SELECT_FUNCTION = `function(values) {
  "use strict";
  if (!this || this.tagName !== "SELECT") throw new Error("browser select target is not a select element");
  const wanted = new Set(values);
  const available = new Set(Array.from(this.options, (option) => option.value));
  for (const value of wanted) if (!available.has(value)) throw new Error("browser select value is unavailable");
  for (const option of this.options) option.selected = wanted.has(option.value);
  const selected = Array.from(this.selectedOptions, (option) => option.value);
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return { selected };
}`;

const SCROLL_FUNCTION = `function(block) {
  "use strict";
  if (!this || this.nodeType !== 1) throw new Error("browser action target is not an Element");
  this.scrollIntoView({ block, inline: "nearest" });
  return { tag: this.tagName.toLowerCase(), block };
}`;

const FOCUS_FUNCTION = `function() {
  "use strict";
  if (!this || this.nodeType !== 1 || typeof this.focus !== "function") throw new Error("browser press target is not focusable");
  this.focus();
  return { tag: this.tagName.toLowerCase(), focused: this.ownerDocument.activeElement === this };
}`;

const CHECKED_FUNCTION = `function() {
  "use strict";
  if (!this || this.tagName !== "INPUT" || !["checkbox", "radio"].includes(this.type)) {
    throw new Error("browser check target is not a checkbox or radio");
  }
  return { type: this.type, checked: this.checked === true };
}`;

const UPLOAD_STATE_FUNCTION = `function() {
  "use strict";
  if (!this || this.tagName !== "INPUT" || this.type !== "file") throw new Error("browser upload target is not a file input");
  return { files: Array.from(this.files || [], (file) => ({ name: file.name, size: file.size, type: file.type })),
    visibility: this.ownerDocument.visibilityState };
}`;

const HYDRATE_LAZY_FUNCTION = ({ maxScrolls, settleMs, timeoutMs }) => `(async () => {
  "use strict";
  const original = { x: scrollX, y: scrollY };
  const startedAt = performance.now();
  const deadline = startedAt + ${timeoutMs};
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const lazy = () => Array.from(document.querySelectorAll("img[loading='lazy'], iframe[loading='lazy']"));
  const before = lazy();
  const initialHeight = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
  const maximum = Math.max(0, initialHeight - innerHeight);
  const step = Math.max(1, Math.floor(innerHeight * 0.8));
  const idealScrolls = Math.floor(maximum / step) + 2;
  let scrolls = 0;
  let timedOut = false;
  try {
    for (let y = 0; y < maximum && scrolls < ${maxScrolls} - 1; y += step) {
      if (performance.now() >= deadline) { timedOut = true; break; }
      scrollTo(original.x, y);
      scrolls += 1;
      await wait(Math.min(${settleMs}, Math.max(0, deadline - performance.now())));
    }
    if (!timedOut && scrolls < ${maxScrolls}) {
      scrollTo(original.x, maximum);
      scrolls += 1;
      await wait(Math.min(${settleMs}, Math.max(0, deadline - performance.now())));
    }
    while (performance.now() < deadline && lazy().some((node) => "complete" in node && !node.complete)) {
      await wait(Math.min(50, Math.max(0, deadline - performance.now())));
    }
    if (performance.now() >= deadline) timedOut = true;
  } finally {
    scrollTo(original.x, original.y);
    await wait(Math.min(${settleMs}, 100));
  }
  const after = lazy();
  return {
    scrolls,
    truncated: idealScrolls > ${maxScrolls},
    timedOut,
    initialHeight,
    finalHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
    lazyBefore: before.length,
    pendingBefore: before.filter((node) => "complete" in node && !node.complete).length,
    lazyAfter: after.length,
    pendingAfter: after.filter((node) => "complete" in node && !node.complete).length,
    restored: scrollX === original.x && scrollY === original.y,
    elapsedMs: Math.round(performance.now() - startedAt)
  };
})()`;

// Chrome's Accessibility.getFullAXTree lists nodes breadth first, so one search result's title, summary, and link sit
// hundreds of nodes apart and the first page of a long inventory is the page frame. I list them depth first from each
// root along childIds, which is the order a reader meets them; a node no root reaches keeps its provider place at the end.
function documentOrder(nodes, byId) {
  const ordered = [];
  const seen = new Set();
  const visit = (root) => {
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (seen.has(node.nodeId)) continue;
      seen.add(node.nodeId);
      ordered.push(node);
      const children = (node.childIds || []).map((id) => byId.get(id)).filter(Boolean);
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
    }
  };
  for (const node of nodes) if (!node.parentId || !byId.has(node.parentId)) visit(node);
  for (const node of nodes) if (!seen.has(node.nodeId)) visit(node);
  return ordered;
}

// Pictures the accessibility tree leaves out. Chrome drops an <img alt=""> from Accessibility.getFullAXTree entirely (a
// shop's product thumbnails are drawn that way), so a full read of a product page had no picture to name. A
// DOMSnapshot of the root document lists every <img> with its src in document order; the ones the tree did not name
// come back as { backendNodeId, domIndex, src, alt }. Nothing is clicked and no picture is loaded.
function domImages(snapshot) {
  const strings = snapshot?.strings || [];
  const nodes = snapshot?.documents?.[0]?.nodes;
  if (!nodes) return [];
  const text = (index) => (Number.isInteger(index) && index >= 0 ? strings[index] ?? "" : "");
  const found = [];
  for (let index = 0; index < (nodes.nodeName || []).length; index += 1) {
    if (text(nodes.nodeName[index]) !== "IMG") continue;
    const pairs = nodes.attributes?.[index] || [];
    const attributes = {};
    for (let at = 0; at + 1 < pairs.length; at += 2) attributes[text(pairs[at]).toLowerCase()] = text(pairs[at + 1]);
    const backendNodeId = nodes.backendNodeId?.[index];
    if (!attributes.src || !Number.isInteger(backendNodeId)) continue;
    let src = "";
    try {
      src = new URL(attributes.src, text(snapshot.documents[0].documentURL) || undefined).href;
    } catch {
      continue;
    }
    found.push({ backendNodeId, domIndex: index, src, alt: clipped(attributes.alt || "") });
  }
  return found;
}

// The DOM order index of every node of the root document that has a backend id (DOMSnapshot lists nodes in document
// order), so an image the tree left out goes back where a reader meets it.
function domOrder(snapshot) {
  const ids = snapshot?.documents?.[0]?.nodes?.backendNodeId || [];
  return new Map(ids.map((id, index) => [id, index]));
}

// A fill on an observed text node selects its immediate element's contents. Read that exact range from the same
// DOM snapshot, without climbing to the editor or treating an accessibility text run as the whole range.
function domFillTargets(snapshot, editableNodes) {
  const targets = new Map();
  const strings = snapshot?.strings || [];
  const text = (index) => (Number.isInteger(index) && index >= 0 ? strings[index] ?? "" : "");
  for (const document of snapshot?.documents || []) {
    const nodes = document.nodes;
    if (!nodes) continue;
    const size = nodes.nodeType?.length || 0;
    const lengths = new Float64Array(size);
    const elements = new Uint32Array(size);
    const shadow = new Uint8Array(size);
    for (const index of nodes.shadowRootType?.index || []) shadow[index] = 1;
    for (let index = size - 1; index >= 0; index -= 1) {
      if (nodes.nodeType[index] === 3 || nodes.nodeType[index] === 4) lengths[index] = text(nodes.nodeValue?.[index]).length;
      const parent = nodes.parentIndex?.[index];
      if (!Number.isInteger(parent) || parent < 0 || parent >= index) continue;
      // Snapshot includes shadow/template trees and child documents. Their text is not the host's textContent.
      if (nodes.nodeType[index] === 11 || nodes.nodeType[index] === 9) continue;
      shadow[parent] ||= shadow[index];
      lengths[parent] += lengths[index];
      elements[parent] += elements[index] + (nodes.nodeType[index] === 1 ? 1 : 0);
    }
    for (let index = 0; index < size; index += 1) {
      const backendNodeId = nodes.backendNodeId?.[index];
      if (!editableNodes.has(backendNodeId)) continue;
      const at = nodes.nodeType[index] === 3 ? nodes.parentIndex?.[index] : index;
      if (!Number.isInteger(at) || nodes.nodeType[at] !== 1) continue;
      // Shadow trees are flattened by this snapshot. Do not present their host's range as exact DOM contents.
      if (shadow[at]) continue;
      const tag = text(nodes.nodeName?.[at]).toLowerCase();
      const valueField = tag === "input" || tag === "textarea";
      targets.set(backendNodeId, Object.freeze({
        fillTag: tag,
        fillScope: valueField ? "value" : "elementContents",
        ...(!valueField ? { fillText: elementText(nodes, at, text),
          fillTextStatus: lengths[at] <= EDIT_TEXT_LIMIT ? "complete" : "truncated", fillElements: elements[at] } : {}),
      }));
    }
  }
  return targets;
}

// The text of one element in document order, up to EDIT_TEXT_LIMIT. DOMSnapshot lists a subtree right after its root,
// so the walk ends at the first node whose parent is outside it. Template contents and child documents are skipped
// as in domFillTargets; an element holding a shadow root is never read here.
function elementText(nodes, at, text) {
  const inside = new Set([at]);
  const skipped = new Set();
  const size = nodes.nodeType?.length || 0;
  let out = "";
  for (let index = at + 1; index < size && out.length < EDIT_TEXT_LIMIT; index += 1) {
    const parent = nodes.parentIndex?.[index];
    if (skipped.has(parent)) {
      skipped.add(index);
      continue;
    }
    if (!inside.has(parent)) break;
    if (nodes.nodeType[index] === 11 || nodes.nodeType[index] === 9) {
      skipped.add(index);
      continue;
    }
    inside.add(index);
    if (nodes.nodeType[index] === 3 || nodes.nodeType[index] === 4) out += text(nodes.nodeValue?.[index]);
  }
  return out.slice(0, EDIT_TEXT_LIMIT);
}

function sameRect(left, right) {
  if (!left || !right) return false;
  return ["x", "y", "width", "height"].every((key) => Math.abs(Number(left[key]) - Number(right[key])) <= 0.25);
}

function sessionKey(ref) {
  return `${ref?.protocolVersion || ""}:${ref?.brokerId || ""}:${ref?.brokerEpoch || ""}:${ref?.sessionId || ""}:${ref?.targetRef || ""}`;
}

function clipped(value, limit = TEXT_LIMIT) {
  const text = String(value ?? "");
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function remoteValue(entry) {
  return entry && typeof entry === "object" && Object.hasOwn(entry, "value") ? entry.value : undefined;
}

function commandValue(commandResult) {
  return commandResult?.result?.result?.value;
}

function exceptionText(commandResult) {
  const details = commandResult?.result?.exceptionDetails;
  if (!details) return "";
  return clipped(details.exception?.description || details.text || "browser action script failed", 300);
}

function byteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function httpUrl(value, label) {
  let parsed;
  try { parsed = new URL(value); }
  catch (error) {
    throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionDenied,
      `${label} must be an HTTP(S) URL`, { outcome: "notSent" });
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionDenied,
      `${label} must be an HTTP(S) URL without embedded credentials`, { outcome: "notSent" });
  }
  return parsed;
}

function redactedDocumentUrl(value) {
  const parsed = httpUrl(value, "browser document URL");
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

function delay(ms, signal) {
  if (signal?.aborted) return Promise.reject(cancelledBeforeSend());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(cancelledBeforeSend());
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function cancelledBeforeSend() {
  return new BrowserControlError(BROWSER_CONTROL_ERROR_CODES.commandCancelled,
    "browser action was cancelled before the next command", { outcome: "notSent" });
}

function automationError(code, message, options = {}) {
  return new BrowserControlError(code, message, options);
}

function summarizeCommands(commandResults) {
  const ids = commandResults.map((entry) => entry.result?.requestId).filter(Boolean);
  return Object.freeze({
    requestCount: ids.length,
    requestIds: Object.freeze(ids.slice(-MAX_REPORTED_REQUEST_IDS)),
  });
}

// US 자판에서 글자 하나를 치는 키(code와 Windows 키 번호)다. Shift로 치는 글자는 그 아래 글자의 키를 쓴다. 키 번호를
// 글자 번호로 대신하면 '.'(46)이 Delete, '('(40)가 아래 화살표처럼 Chromium의 편집 명령이 되어 그 글자를 버린다.
const PRINTED_KEYS = (() => {
  const keys = new Map();
  const place = (characters, code, windowsVirtualKeyCode) => {
    for (const character of characters) keys.set(character, Object.freeze({ code, windowsVirtualKeyCode }));
  };
  for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    place(letter + letter.toLowerCase(), `Key${letter}`, letter.codePointAt(0));
  }
  [..."0123456789"].forEach((digit, index) => place(digit + ")!@#$%^&*("[index], `Digit${digit}`, digit.codePointAt(0)));
  for (const [characters, code, windowsVirtualKeyCode] of [
    [" ", "Space", 32], ["`~", "Backquote", 192], ["-_", "Minus", 189], ["=+", "Equal", 187],
    ["[{", "BracketLeft", 219], ["]}", "BracketRight", 221], ["\\|", "Backslash", 220], [";:", "Semicolon", 186],
    ["'\"", "Quote", 222], [",<", "Comma", 188], [".>", "Period", 190], ["/?", "Slash", 191],
  ]) place(characters, code, windowsVirtualKeyCode);
  return keys;
})();

// text가 있는 키만 keypress와 기본 활성화를 만든다. Enter와 Space는 사람의 키처럼 활성화하고(단추 click, form
// submit), 이동과 편집 제어 키는 문자를 넣지 않는다. 자판에 없는 글자(한글 등)는 키 번호 0으로 글자만 넣는다.
function keyDefinition(key) {
  const named = {
    Backspace: { code: "Backspace", windowsVirtualKeyCode: 8 },
    Tab: { code: "Tab", windowsVirtualKeyCode: 9 },
    Enter: { code: "Enter", text: "\r", windowsVirtualKeyCode: 13 },
    Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
    Space: { code: "Space", text: " ", windowsVirtualKeyCode: 32 },
    ArrowLeft: { code: "ArrowLeft", windowsVirtualKeyCode: 37 },
    ArrowUp: { code: "ArrowUp", windowsVirtualKeyCode: 38 },
    ArrowRight: { code: "ArrowRight", windowsVirtualKeyCode: 39 },
    ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40 },
    Delete: { code: "Delete", windowsVirtualKeyCode: 46 },
    Home: { code: "Home", windowsVirtualKeyCode: 36 },
    End: { code: "End", windowsVirtualKeyCode: 35 },
  };
  if (Object.hasOwn(named, key)) return { key: key === "Space" ? " " : key, ...named[key] };
  if (key.length === 1) {
    const printed = PRINTED_KEYS.get(key);
    return { key, code: printed?.code ?? "", text: key, windowsVirtualKeyCode: printed?.windowsVirtualKeyCode ?? 0 };
  }
  return { key, code: key };
}

function modifierBits(modifiers = []) {
  const bits = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
  return modifiers.reduce((total, name) => total | bits[name], 0);
}

export class BrowserAutomation {
  constructor({ port, actions = Object.keys(BROWSER_AUTOMATION_ACTIONS), idFactory = () => crypto.randomUUID(),
    onAudit = () => {}, downloadDir = null, exportRoot = null, artifactStore = null, now = () => Date.now(),
    providerKind = "nativeCdp" } = {}) {
    if (!port || typeof port.send !== "function" || !port.policy) throw new TypeError("browser automation port is required");
    if (typeof idFactory !== "function") throw new TypeError("browser automation idFactory must be a function");
    if (typeof onAudit !== "function") throw new TypeError("browser automation onAudit must be a function");
    if (typeof now !== "function") throw new TypeError("browser automation clock must be a function");
    this._port = port;
    this._allowedActions = new Set(actions);
    for (const name of this._allowedActions) {
      if (!Object.hasOwn(BROWSER_AUTOMATION_ACTIONS, name)) throw new TypeError(`unknown browser action: ${name}`);
    }
    this._idFactory = idFactory;
    this._onAudit = onAudit;
    this._now = now;
    this.secrets = new BrowserSecretInput({ now, idFactory });
    this._semanticInventory = new SemanticInventory({ idFactory, now });
    this._locators = new Map();
    this._sessionLocators = new Map();
    this._sessionTargets = new Map();
    this._quarantinedSessions = new Map();
    this._artifactStore = artifactStore;
    this._screenshot = artifactStore ? new BrowserScreenshot({
      command: (sessionRef, method, params, commandResults, signal) => this._command(sessionRef, method, params, commandResults, signal),
      artifactStore,
    }) : null;
    // Visual probes run only while screenshots are allowed; a permission revision turns them off and on.
    this._visualProbe = this._screenshot
      ? (sessionRef, entity, visual, context) => this._captureVisualProbe(sessionRef, entity, visual, context) : null;
    const visualProbeEnabled = !!this._screenshot && this._allowedActions.has("screenshot");
    this._observation = new BrowserObservation({
      port,
      command: (sessionRef, method, params, commandResults, signal) => this._command(sessionRef, method, params, commandResults, signal),
      screenshot: this._screenshot,
      idFactory,
    });
    this._perception = new PerceptionSpace({
      sensor: new WebCdpSensor({
        command: (sessionRef, method, params, commandResults, signal) =>
          this._command(sessionRef, method, params, commandResults, signal),
        environmentCommand: (sessionRef, method, params, commandResults, signal) =>
          this._sendCommand(sessionRef, method, params, commandResults, signal, true),
        eventCapture: (sessionRef, options, commandResults, signal) =>
          this._observation.capture(sessionRef, options, commandResults, signal),
        frameAllowed: (url) => this._port.policy.allowsTarget({ id: "frame", type: "page", url, title: "" }),
        framePresent: async (sessionRef, commandResults, signal) => {
          const tree = await this._sendCommand(sessionRef, "Page.getFrameTree", {}, commandResults, signal, true);
          if (tree.result?.frameTree?.childFrames?.length) return true;
          return (await this._port.frameTargets(sessionRef)).total > 0;
        },
      }),
      idFactory,
      locatorReset: (sessionRef) => this._clearSessionLocators(sessionKey(sessionRef)),
      locatorsLive: (sessionRef, locatorRefs) => {
        const issued = this._sessionLocators.get(sessionKey(sessionRef));
        return !!issued && locatorRefs.every((locatorRef) => issued.has(locatorRef));
      },
      locatorIssuer: (sessionRef, contextEpoch, locatorData) =>
        this._issueOpaqueLocator(sessionRef, contextEpoch, locatorData.backendNodeId),
      visualProbe: visualProbeEnabled ? this._visualProbe : null,
      visualRelease: visualProbeEnabled ? (probe) => artifactStore.delete(probe.artifact.artifactRef) : null,
      providerKind,
      now,
      capabilityPolicy: ({ action }) => this._allowedActions.has(action)
        ? { risk: BROWSER_AUTOMATION_ACTIONS[action].risk, destination: null }
        : null,
    });
    this._evidence = new ActionEvidenceLoop({ idFactory });
    this._lifecycle = new BrowserLifecycle({ port });
    this._download = downloadDir && artifactStore ? new BrowserDownload({
      lifecycle: this._lifecycle,
      command: (sessionRef, method, params, commandResults, signal) => this._command(sessionRef, method, params, commandResults, signal),
      downloadDir,
      artifactStore,
      exportRoot,
      browserSaves: port.browserSavesDownloads ? (sessionRef, options) => port.armDownload(sessionRef, options) : null,
      releaseInterception: (sessionRef) => port.releaseInterception(sessionRef),
      verifySurface: (sessionRef) => port.verifySurface(sessionRef),
    }) : null;
  }

  async observe(sessionRef, options = {}, { signal } = {}) {
    const run = await this.run(sessionRef, [{ kind: "snapshot", expectedRisk: "read", ...options }], { signal });
    return Object.freeze({ ...run.actions[0], trace: run.trace });
  }

  async run(sessionRef, inputActions, { signal } = {}) {
    const actions = validateBrowserAutomationActions(inputActions);
    for (const action of actions) {
      this._authorizeAction(action.kind);
      if (action.verify) this._authorizeAction("snapshot");
    }
    const runId = `run:${this._idFactory()}`;
    const trace = new BrowserTrace({ traceId: `trace:${this._idFactory()}`, runId });
    const completed = [];
    for (let index = 0; index < actions.length; index += 1) {
      const action = actions[index];
      const actionId = `action:${this._idFactory()}`;
      const commandResults = [];
      const traceToken = trace.begin({ index, actionId, kind: action.kind, risk: BROWSER_AUTOMATION_ACTIONS[action.kind].risk });
      const actionConvergence = action.actionContext ? new ActionConvergence({ signal, now: this._now }) : null;
      try {
        // A permission revision may have removed this action (or the snapshot its verify needs) while earlier ones ran.
        this._authorizeAction(action.kind);
        if (action.verify) this._authorizeAction("snapshot");
        const secret = action.secretRef
          ? this.secrets.consume(action.secretRef, sessionKey(sessionRef), action.locatorRef) : null;
        const perform = async (candidate) => {
          const actionSignal = actionConvergence?.signal || signal;
          if (!candidate.verify) return this._execute(
            sessionRef, candidate, commandResults, actionSignal, actionConvergence, secret,
          );
          const evidenced = await this._evidence.run({
            actionRef: actionId,
            postcondition: candidate.verify,
            signal: actionSignal,
            capture: ({ since, eventWatermarks, observationPlan }) => this._perception.observe(sessionRef, {
              representation: APX_REPRESENTATION,
              ...(since ? { since } : {}),
              channels: observationPlan.channels,
              visual: { mode: "off" },
              budget: { maxEntities: 1000, maxRelations: 1000, maxBytes: 1024 * 1024 },
            }, { signal: actionSignal, commandResults, issueLocators: false, postconditionPlan: observationPlan,
              ...(eventWatermarks ? { eventWatermarks } : {}) }),
            effect: () => this._execute(
              sessionRef, candidate, commandResults, actionSignal, actionConvergence, secret,
            ),
          });
          return Object.freeze({ ...(evidenced.effectResult || {}), evidence: evidenced.evidence });
        };
        let result;
        try { result = await perform(action); }
        catch (error) {
          if (!actionConvergence || !shouldReobserveAction(error)) throw error;
          actionConvergence.recordActionability(error.actionability || error.details?.actionability);
          actionConvergence.beginReobservation();
          let reissued;
          try {
            reissued = await this._perception.reissueAction(sessionRef, action,
              { signal: actionConvergence.signal, commandResults });
          } catch (reissueError) {
            if (error.actionEvidence && !reissueError.actionEvidence) reissueError.actionEvidence = error.actionEvidence;
            throw reissueError;
          }
          actionConvergence.adoptBinding(reissued.convergence);
          result = await perform(reissued.action);
        }
        const convergence = actionConvergence?.success(result) || null;
        const summary = summarizeCommands(commandResults);
        const normalized = Object.freeze({
          actionId,
          kind: action.kind,
          risk: BROWSER_AUTOMATION_ACTIONS[action.kind].risk,
          state: BROWSER_AUTOMATION_ACTIONS[action.kind].risk === "read" ? "observed" : "applied",
          ...summary,
          ...(convergence ? { convergence } : {}),
          result,
        });
        this._audit({ runId, actionId, index, kind: action.kind, risk: normalized.risk, state: normalized.state });
        completed.push(normalized);
        trace.complete(traceToken, commandResults);
        actionConvergence?.close();
      } catch (error) {
        let enriched = error instanceof Error ? error : new Error(String(error));
        if (actionConvergence && !enriched.convergence) enriched = actionConvergence.failure(enriched);
        enriched.runId = runId;
        enriched.failedActionIndex = index;
        enriched.failedAction = Object.freeze({
          actionId,
          kind: action.kind,
          ...summarizeCommands(commandResults),
        });
        enriched.completed = Object.freeze([...completed]);
        trace.fail(traceToken, commandResults, enriched);
        enriched.trace = trace.finish("failed");
        this._audit({
          runId,
          actionId,
          index,
          kind: action.kind,
          risk: BROWSER_AUTOMATION_ACTIONS[action.kind].risk,
          state: "failed",
          outcome: enriched.outcome || "notSent",
          code: enriched.code || "PYPROC_INTERNAL",
        });
        actionConvergence?.close();
        throw enriched;
      }
    }
    return Object.freeze({ runId, state: "completed", actions: Object.freeze(completed), trace: trace.finish("completed") });
  }

  async bindSecret(sessionRef, { value, locatorRef, origin, field }, { signal } = {}) {
    this._authorizeAction("fill");
    const issued = this._locators.get(locatorRef);
    if (!issued || this._now() - issued.issuedAt > 30000) throw secretInputError("observe the secret field again before binding");
    let exactOrigin;
    try { exactOrigin = new URL(origin).origin; } catch { throw secretInputError("secret input needs an exact origin"); }
    if (exactOrigin !== origin || !/^https?:\/\//.test(origin) || !["password", "username"].includes(field)
      || typeof locatorRef !== "string") throw secretInputError("secret input needs its origin, field kind, and fresh locator");
    const commands = [];
    const target = await this._resolveOpaqueLocator(sessionRef, locatorRef, commands, signal, true);
    try {
      const checked = await this._callTargetFunction(sessionRef, target, SECRET_FIELD_FUNCTION,
        [origin, field], commands, signal);
      if (checked !== true) throw secretInputError("the current field does not match the secret's origin and kind");
      return this.secrets.bind({ value, sessionKey: sessionKey(sessionRef), locatorRef, origin, field });
    } finally { await this._releaseTarget(sessionRef, target, commands, signal, true); }
  }

  /** Replace the allowed actions of a running host (the caller keeps them within what the host started with). */
  reviseActions(actions) {
    const next = new Set(actions);
    for (const name of next) {
      if (!Object.hasOwn(BROWSER_AUTOMATION_ACTIONS, name)) throw new TypeError(`unknown browser action: ${name}`);
    }
    this._allowedActions = next;
    this._perception.visualProbe = next.has("screenshot") ? this._visualProbe : null;
  }

  dropSession(sessionRef) {
    this.secrets.dropSession(sessionKey(sessionRef));
    this._quarantinedSessions.delete(sessionKey(sessionRef));
    this._clearSessionLocators(sessionKey(sessionRef));
    this._observation.dropSession(sessionRef);
    this._perception.dropSession(sessionRef);
    this._lifecycle.dropSession(sessionRef);
    this._download?.dropSession(sessionRef);
  }

  dropTarget(targetRef) {
    for (const [key, knownTargetRef] of [...this._sessionTargets]) {
      if (knownTargetRef === targetRef) this._clearSessionLocators(key);
    }
  }

  close() {
    this.secrets.close();
    this._observation.close();
    this._perception.close();
    this._lifecycle.close();
    this._download?.close();
    this._semanticInventory.close();
    this._locators.clear();
    this._sessionLocators.clear();
    this._sessionTargets.clear();
    this._quarantinedSessions.clear();
  }

  inspect() {
    return Object.freeze({
      actions: inspectBrowserAutomationActions([...this._allowedActions]),
      maxActions: BROWSER_AUTOMATION_MAX_ACTIONS,
      locators: this._locators.size,
      quarantinedSessions: this._quarantinedSessions.size,
      semanticInventory: this._semanticInventory.inspect(),
      observation: this._observation.inspect(),
      perception: this._perception.inspect(),
      lifecycle: this._lifecycle.inspect(),
      download: this._download?.inspect() || null,
      artifacts: this._artifactStore?.inspect() || null,
    });
  }

  _authorizeAction(kind) {
    if (this._allowedActions.has(kind)) return;
    throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionDenied,
      `browser action is outside permission: ${kind}`, { outcome: "notSent" });
  }

  async _execute(sessionRef, action, commandResults, signal, convergence = null, secret = null) {
    const quarantine = this._quarantinedSessions.get(sessionKey(sessionRef));
    if (quarantine && BROWSER_AUTOMATION_ACTIONS[action.kind].risk === "externalEffect") {
      const error = automationError(BROWSER_AUTOMATION_ERROR_CODES.inputReleaseFailed,
        "browser session has unresolved input state", { outcome: "outcomeUnknown", retryable: false });
      error.safetyRelease = quarantine;
      throw error;
    }
    if (action.actionContext) this._perception.assertActionContext(sessionRef, action.actionContext, action);
    if (action.kind === "snapshot") return this._snapshot(sessionRef, action, commandResults, signal);
    if (action.kind === "screenshot") {
      if (!this._screenshot) throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionDenied,
        "browser screenshot artifact store is unavailable", { outcome: "notSent" });
      return this._screenshot.capture(sessionRef, action, commandResults, signal);
    }
    if (action.kind === "waitFor") return this._waitFor(sessionRef, action, commandResults, signal);
    if (action.kind === "hydrateLazy") return this._hydrateLazy(sessionRef, action, commandResults, signal);
    if (action.kind === "navigate") return this._navigate(sessionRef, action, commandResults, signal);
    if (action.kind === "cookiesGet") return this._cookiesGet(sessionRef, action, commandResults, signal);
    if (action.kind === "cookieSet") return this._cookieSet(sessionRef, action, commandResults, signal);
    if (action.kind === "cookieDelete") return this._cookieDelete(sessionRef, action, commandResults, signal);
    if (["storageGet", "storageSet", "storageRemove", "storageClear"].includes(action.kind)) {
      return this._storage(sessionRef, action, commandResults, signal);
    }
    if (action.kind === "press") return this._press(sessionRef, action, commandResults, signal, convergence);
    return this._targetAction(sessionRef, action, commandResults, signal, convergence, secret);
  }

  async _snapshot(sessionRef, action, commandResults, signal) {
    if ([APX_REPRESENTATION, APX_SITUATION_REPRESENTATION].includes(action.representation)) {
      return this._perception.observe(sessionRef, perceptionOptionsFromInput(action), { signal, commandResults });
    }
    if (action.continuationRef) {
      const epoch = await this._command(sessionRef, "Page.getFrameTree", {}, commandResults, signal);
      const page = await this._semanticInventory.continue({
        sessionKey: sessionKey(sessionRef),
        continuationRef: action.continuationRef,
        documentEpoch: epoch.contextEpoch,
      });
      const response = {
        ...page.metadata,
        nodes: page.nodes,
        continuationRef: page.continuationRef,
        inventory: page.inventory,
        truncated: page.metadata.candidateNodes > page.nodes.length,
      };
      response.compactBytes = byteLength(response);
      return Object.freeze(response);
    }
    const key = sessionKey(sessionRef);
    this._clearSessionLocators(key);
    const command = await this._command(sessionRef, "Accessibility.getFullAXTree", {}, commandResults, signal);
    const raw = command.result || {};
    const rootFrameCount = (raw.nodes || []).filter((node) => remoteValue(node.role) === "Iframe").length;
    const frameSources = [{ nodes: raw.nodes || [], framePath: [] }];
    let framesComplete = true;
    let rawBytes = byteLength(raw);
    if (rootFrameCount) {
      const before = await this._command(sessionRef, "Page.getFrameTree", {}, commandResults, signal);
      const frames = this._snapshotFrames(before.result?.frameTree);
      let children = await this._port.frameTargets(sessionRef);
      const frameDeadline = Date.now() + 1000;
      while (rootFrameCount > frames.total + children.total && Date.now() < frameDeadline) {
        await delay(Math.min(WAIT_POLL_MS, Math.max(1, frameDeadline - Date.now())), signal);
        children = await this._port.frameTargets(sessionRef);
      }
      const separate = children.frames.filter((frame) => !frames.allowed.some((path) => path.at(-1).id === frame.id));
      framesComplete = frames.allowed.length === frames.total && children.frames.length === children.total
        && rootFrameCount <= frames.total + children.total;
      for (const framePath of frames.allowed) {
        const frameId = framePath.at(-1).id;
        const child = await this._command(sessionRef, "Accessibility.getFullAXTree", { frameId }, commandResults, signal);
        frameSources.push({ nodes: child.result?.nodes || [], framePath });
        rawBytes += byteLength(child.result || {});
      }
      for (const frame of separate) {
        const child = await this._sendCommand(sessionRef, "Accessibility.getFullAXTree", {},
          commandResults, signal, false, { frameId: frame.id, frameUrl: frame.url,
            frameLoaderId: frame.loaderId });
        if (!child.result?.nodes?.length) framesComplete = false;
        frameSources.push({ nodes: child.result?.nodes || [], framePath: [], frame });
        rawBytes += byteLength(child.result || {});
      }
      const after = await this._command(sessionRef, "Page.getFrameTree", {}, commandResults, signal);
      const childrenAfter = await this._port.frameTargets(sessionRef);
      if (before.contextEpoch !== command.contextEpoch || after.contextEpoch !== command.contextEpoch
        || JSON.stringify(before.result?.frameTree) !== JSON.stringify(after.result?.frameTree)
        || JSON.stringify(children) !== JSON.stringify(childrenAfter)) {
        throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
          "browser frame changed during observation", { outcome: "notSent", retryable: true });
      }
    }
    const maxNodes = action.maxNodes || BROWSER_AUTOMATION_DEFAULT_MAX_NODES;
    const mode = action.mode || "all";
    // A full read also names the pictures the accessibility tree left out (domImages). An interactive read does not
    // list pictures, so it does not take the snapshot.
    let snapshot = null;
    if (mode === "all") {
      const captured = await this._command(sessionRef, "DOMSnapshot.captureSnapshot", { computedStyles: [] },
        commandResults, signal);
      if (captured.contextEpoch !== command.contextEpoch) {
        throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
          "browser document changed during observation", { outcome: "notSent", retryable: true });
      }
      snapshot = captured.result || null;
      rawBytes += byteLength(snapshot || {});
    }
    const editableNodes = new Set(frameSources.filter((source) => !source.frame).flatMap((source) =>
      source.nodes.filter((node) => node.properties?.some((property) =>
        property.name === "editable" && remoteValue(property.value))).map((node) => node.backendDOMNodeId)));
    const fillTargets = domFillTargets(snapshot, editableNodes);
    const eligibleNodes = [];
    const locatorRefs = new Set();
    for (const source of frameSources) {
      const root = !source.framePath.length && !source.frame;
      const named = new Set(source.nodes.filter((node) => !node.ignored).map((node) => node.backendDOMNodeId));
      const order = root && snapshot ? domOrder(snapshot) : new Map();
      const pictures = root && snapshot
        ? domImages(snapshot).filter((image) => !named.has(image.backendNodeId))
          .map((image) => ({ ...image, url: redactImageAddress(image.src) })).filter((image) => image.url)
        : [];
      const picture = (image) => {
        const compact = { role: "image", url: image.url };
        if (image.alt) compact.name = image.alt;
        eligibleNodes.push({ node: { backendDOMNodeId: image.backendNodeId }, compact, rawNodeById: new Map(),
          framePath: source.framePath, frame: source.frame });
      };
      const placeBefore = (domIndex) => {
        while (pictures.length && (domIndex === undefined || pictures[0].domIndex < domIndex)) picture(pictures.shift());
      };
      const rawNodeById = new Map(source.nodes.map((node) => [node.nodeId, node]));
      for (const node of documentOrder(source.nodes, rawNodeById)) {
        if (node.ignored) continue;
        const role = clipped(remoteValue(node.role));
        const name = clipped(remoteValue(node.name));
        const editable = node.properties?.some((property) => property.name === "editable" && remoteValue(property.value));
        const value = clipped(remoteValue(node.value), editable ? EDIT_TEXT_LIMIT : TEXT_LIMIT);
        const description = clipped(remoteValue(node.description));
        if (!role && !name && !value && !description) continue;
        const compact = { role: role || "unknown" };
        if (name) compact.name = name;
        if (value) compact.value = value;
        if (description) compact.description = description;
        const states = {};
        for (const property of node.properties || []) {
          if (property.name === "url" && (AX_IMAGE_ROLES.has(role) || AX_LINK_ROLES.has(role))) {
            const redact = AX_IMAGE_ROLES.has(role) ? redactImageAddress : redactLinkAddress;
            const address = redact(remoteValue(property.value));
            if (address) compact.url = address;
          }
          if (!AX_STATES.has(property.name)) continue;
          const propertyValue = remoteValue(property.value);
          if (propertyValue !== undefined) states[property.name] = propertyValue;
        }
        if (states.editable && !source.frame && fillTargets.has(node.backendDOMNodeId)) {
          Object.assign(states, fillTargets.get(node.backendDOMNodeId));
        }
        if (Object.keys(states).length) compact.states = Object.freeze(states);
        const at = order.get(node.backendDOMNodeId);
        if (at !== undefined) placeBefore(at);
        eligibleNodes.push({ node, compact, rawNodeById, framePath: source.framePath, frame: source.frame });
      }
      placeBefore(undefined);
    }
    const liveText = ({ node, compact, rawNodeById }) => {
      if (!AX_TEXT_ROLES.has(compact.role)) return false;
      let parentId = node.parentId;
      for (let depth = 0; parentId && depth < 4; depth += 1) {
        const parent = rawNodeById.get(parentId);
        if (!parent) return false;
        if (AX_LIVE_ROLES.has(clipped(remoteValue(parent.role)))) return true;
        parentId = parent.parentId;
      }
      return false;
    };
    const candidates = mode === "interactive"
      ? eligibleNodes.filter((entry) => AX_INTERACTIVE_ROLES.has(entry.compact.role)
        || AX_CONTEXT_ROLES.has(entry.compact.role) || liveText(entry))
      : eligibleNodes;
    if (candidates.length > SEMANTIC_INVENTORY_MAX_ITEMS) {
      throw createSemanticInventoryError(SEMANTIC_INVENTORY_ERROR_CODES.inventoryTooLarge,
        `semantic inventory has ${candidates.length} items; maximum is ${SEMANTIC_INVENTORY_MAX_ITEMS}`);
    }
    const nodes = [];
    for (const { node, compact, framePath, frame } of candidates) {
      if (Number.isInteger(node.backendDOMNodeId) && node.backendDOMNodeId > 0) {
        const locatorRef = `locator:${this._idFactory()}`;
        compact.locatorRef = locatorRef;
        locatorRefs.add(locatorRef);
        this._locators.set(locatorRef, Object.freeze({
          sessionKey: key,
          issuedAt: this._now(),
          contextEpoch: command.contextEpoch,
          backendNodeId: node.backendDOMNodeId,
          ...(framePath.length ? { framePath } : {}),
          ...(frame ? { frame } : {}),
        }));
      }
      nodes.push(Object.freeze(compact));
    }
    this._sessionLocators.set(key, locatorRefs);
    this._sessionTargets.set(key, sessionRef.targetRef);
    const snapshotId = `snapshot:${this._idFactory()}`;
    const metadata = {
      snapshotId,
      contextEpoch: command.contextEpoch,
      url: command.target.url,
      mode,
      eligibleNodes: eligibleNodes.length,
      candidateNodes: candidates.length,
      rawBytes,
      framesComplete,
    };
    const artifacts = await this._observation.capture(sessionRef, action, commandResults, signal);
    try {
      const evidence = await createSemanticInventoryEvidence(artifacts);
      const page = await this._semanticInventory.open({
        sessionKey: key,
        documentEpoch: command.contextEpoch,
        snapshotRef: snapshotId,
        nodes,
        pageSize: maxNodes,
        metadata,
        binding: metadata,
        evidence,
      });
      const response = {
        ...metadata,
        nodes: page.nodes,
        continuationRef: page.continuationRef,
        inventory: page.inventory,
        truncated: candidates.length > page.nodes.length,
        ...artifacts,
      };
      response.compactBytes = byteLength(response);
      return Object.freeze(response);
    } catch (error) {
      this._clearSessionLocators(key);
      if (artifacts.screenshot?.artifactRef) {
        await Promise.allSettled([this._artifactStore?.delete(artifacts.screenshot.artifactRef)]);
      }
      throw error;
    }
  }

  _snapshotFrames(root) {
    const allowed = [];
    let total = 0;
    const visit = (branch, parentPath, parentUrl) => {
      for (const child of branch?.childFrames || []) {
        total += 1;
        const frame = child.frame || {};
        const frameUrl = frame.url || "";
        const effectiveUrl = /^about:(?:blank|srcdoc)$/.test(frameUrl) ? parentUrl : frameUrl;
        if (!this._port.policy.allowsTarget({ id: frame.id, type: "page", url: effectiveUrl, title: "" })) continue;
        const path = Object.freeze([...parentPath, Object.freeze({
          id: frame.id, loaderId: frame.loaderId || "", url: frameUrl,
        })]);
        allowed.push(path);
        visit(child, path, effectiveUrl);
      }
    };
    visit(root, [], root?.frame?.url || "");
    return { allowed, total };
  }

  async _waitFor(sessionRef, action, commandResults, signal) {
    const state = action.state || "attached";
    const timeoutMs = action.timeoutMs || BROWSER_AUTOMATION_DEFAULT_WAIT_MS;
    const deadline = Date.now() + timeoutMs;
    let polls = 0;
    let previousRect = null;
    let stablePolls = 0;
    while (true) {
      if (signal?.aborted) throw cancelledBeforeSend();
      let target = null;
      try {
        target = await this._resolveActionTarget(sessionRef, action, commandResults, signal, true);
      } catch (error) {
        if (error?.code !== BROWSER_CONTROL_ERROR_CODES.contextReplaced) throw error;
      }
      polls += 1;
      let reached = (state === "attached" && !!target) || (state === "detached" && !target)
        || (state === "hidden" && !target);
      let status = null;
      if (target) {
        try {
          status = await this._inspectTarget(sessionRef, target, {}, commandResults, signal, true);
          if (state === "visible") reached = status.visible === true;
          if (state === "hidden") reached = status.visible !== true;
          if (state === "enabled") reached = status.enabled === true;
          if (state === "disabled") reached = status.enabled === false;
          if (state === "editable") reached = status.editable === true;
          if (state === "stable") {
            stablePolls = sameRect(previousRect, status.rect) ? stablePolls + 1 : 0;
            previousRect = status.rect;
            reached = stablePolls >= 2;
          }
        } finally {
          await this._releaseTarget(sessionRef, target, commandResults, signal, true);
        }
      } else {
        previousRect = null;
        stablePolls = 0;
      }
      if (reached) {
        return Object.freeze({ state, polls, ...(status ? {
          status: Object.freeze({ visible: status.visible, enabled: status.enabled, editable: status.editable,
            connected: status.connected, rect: status.rect }),
        } : {}) });
      }
      if (Date.now() >= deadline) {
        throw automationError(BROWSER_AUTOMATION_ERROR_CODES.waitTimeout,
          `browser wait timed out for ${state} target`, { outcome: "notSent", retryable: true });
      }
      await delay(Math.min(WAIT_POLL_MS, Math.max(1, deadline - Date.now())), signal);
    }
  }

  async _hydrateLazy(sessionRef, action, commandResults, signal) {
    const timeoutMs = action.timeoutMs || 10000;
    const command = await this._command(sessionRef, "Runtime.evaluate", {
      expression: HYDRATE_LAZY_FUNCTION({
        maxScrolls: action.maxScrolls || 50,
        settleMs: action.settleMs === undefined ? 100 : action.settleMs,
        timeoutMs,
      }),
      awaitPromise: true,
      returnByValue: true,
    }, commandResults, signal);
    const scriptError = exceptionText(command);
    if (scriptError) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionRejected,
        `browser lazy hydration failed: ${scriptError}`, { outcome: "applied" });
    }
    return Object.freeze(commandValue(command) || {});
  }

  async _navigate(sessionRef, action, commandResults, signal) {
    const command = await this._command(sessionRef, "Page.navigate", { url: action.url }, commandResults, signal);
    if (command.result?.errorText) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionRejected,
        `browser navigation was rejected: ${clipped(command.result.errorText, 200)}`, { outcome: "rejected" });
    }
    this._clearSessionLocators(sessionKey(sessionRef), { semanticInventory: false });
    const waitUntil = action.waitUntil || "load";
    const timeoutMs = action.timeoutMs || BROWSER_AUTOMATION_DEFAULT_WAIT_MS;
    const deadline = Date.now() + timeoutMs;
    const expectedLoaderId = command.result?.loaderId || "";
    let polls = 0;
    try {
      while (Date.now() < deadline) {
        const tree = await this._command(sessionRef, "Page.getFrameTree", {}, commandResults, signal);
        const frame = tree.result?.frameTree?.frame;
        polls += 1;
        const committed = !!frame?.url && (!expectedLoaderId || frame.loaderId === expectedLoaderId);
        if (committed) {
          let readyState = "commit";
          if (waitUntil !== "commit") {
            const ready = await this._command(sessionRef, "Runtime.evaluate", {
              expression: "document.readyState",
              returnByValue: true,
            }, commandResults, signal);
            readyState = String(commandValue(ready) || "");
          }
          const reached = waitUntil === "commit"
            || (waitUntil === "domcontentloaded" && ["interactive", "complete"].includes(readyState))
            || (waitUntil === "load" && readyState === "complete");
          if (reached) {
            return Object.freeze({
              frameId: frame.id || command.result?.frameId || null,
              loaderId: frame.loaderId || command.result?.loaderId || null,
              finalUrl: redactedDocumentUrl(frame.url),
              finalOrigin: httpUrl(frame.url, "browser document URL").origin,
              waitUntil,
              readyState,
              polls,
            });
          }
        }
        await delay(Math.min(WAIT_POLL_MS, Math.max(1, deadline - Date.now())), signal);
      }
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.waitTimeout,
        `browser navigation timed out waiting for ${waitUntil}`, { outcome: "applied", retryable: false });
    } catch (error) {
      if (error && error.outcome === "notSent") {
        error.outcome = "applied";
        error.retryable = false;
      }
      throw error;
    }
  }

  async _documentUrl(sessionRef, commandResults, signal) {
    const tree = await this._command(sessionRef, "Page.getFrameTree", {}, commandResults, signal);
    const value = tree.result?.frameTree?.frame?.url;
    if (!value) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.targetMissing,
        "browser document URL is unavailable", { outcome: "notSent", retryable: true });
    }
    return httpUrl(value, "browser document URL");
  }

  async _cookieUrl(sessionRef, action, commandResults, signal) {
    if (action.url) return httpUrl(action.url, `${action.kind}.url`);
    return this._documentUrl(sessionRef, commandResults, signal);
  }

  async _cookiesGet(sessionRef, action, commandResults, signal) {
    const url = await this._cookieUrl(sessionRef, action, commandResults, signal);
    const command = await this._command(sessionRef, "Network.getCookies", { urls: [url.href] }, commandResults, signal);
    const all = Array.isArray(command.result?.cookies) ? command.result.cookies : [];
    const maxCookies = action.maxCookies || 100;
    const cookies = all.slice(0, maxCookies).map((cookie) => Object.freeze({
      name: clipped(cookie.name || "", 4096),
      domain: clipped(cookie.domain || "", 4096),
      path: clipped(cookie.path || "/", 4096),
      expires: Number(cookie.expires) || 0,
      size: Number(cookie.size) || 0,
      httpOnly: cookie.httpOnly === true,
      secure: cookie.secure === true,
      session: cookie.session === true,
      sameSite: cookie.sameSite || null,
      priority: cookie.priority || null,
    }));
    return Object.freeze({ origin: url.origin, cookies: Object.freeze(cookies), truncated: all.length > cookies.length });
  }

  async _cookieSet(sessionRef, action, commandResults, signal) {
    const url = await this._cookieUrl(sessionRef, action, commandResults, signal);
    const command = await this._command(sessionRef, "Network.setCookie", {
      name: action.name,
      value: action.value,
      url: url.href,
      ...(action.path === undefined ? {} : { path: action.path }),
      ...(action.secure === undefined ? {} : { secure: action.secure }),
      ...(action.httpOnly === undefined ? {} : { httpOnly: action.httpOnly }),
      ...(action.sameSite === undefined ? {} : { sameSite: action.sameSite }),
      ...(action.expires === undefined ? {} : { expires: action.expires }),
    }, commandResults, signal);
    if (command.result?.success !== true) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionRejected,
        "browser cookie was not accepted", { outcome: "rejected" });
    }
    return Object.freeze({ name: action.name, origin: url.origin, success: true });
  }

  async _cookieDelete(sessionRef, action, commandResults, signal) {
    const url = await this._cookieUrl(sessionRef, action, commandResults, signal);
    await this._command(sessionRef, "Network.deleteCookies", { name: action.name, url: url.href }, commandResults, signal);
    return Object.freeze({ name: action.name, origin: url.origin, deleted: true });
  }

  async _storage(sessionRef, action, commandResults, signal) {
    const url = await this._documentUrl(sessionRef, commandResults, signal);
    const storageId = Object.freeze({ securityOrigin: url.origin, isLocalStorage: action.area === "local" });
    await this._command(sessionRef, "DOMStorage.enable", {}, commandResults, signal);
    if (action.kind === "storageGet") {
      const command = await this._command(sessionRef, "DOMStorage.getDOMStorageItems", { storageId }, commandResults, signal);
      const raw = Array.isArray(command.result?.entries) ? command.result.entries : [];
      const maxEntries = action.maxEntries || 100;
      const entries = raw.slice(0, maxEntries).map((entry) => Object.freeze({
        key: clipped(entry?.[0] || "", STORAGE_VALUE_LIMIT),
        value: clipped(entry?.[1] || "", STORAGE_VALUE_LIMIT),
      }));
      return Object.freeze({
        origin: url.origin,
        area: action.area,
        entries: Object.freeze(entries),
        truncated: raw.length > entries.length,
        rawBytes: byteLength(raw),
      });
    }
    if (action.kind === "storageSet") {
      await this._command(sessionRef, "DOMStorage.setDOMStorageItem", {
        storageId, key: action.key, value: action.value,
      }, commandResults, signal);
      return Object.freeze({ origin: url.origin, area: action.area, key: action.key, set: true });
    }
    if (action.kind === "storageRemove") {
      await this._command(sessionRef, "DOMStorage.removeDOMStorageItem", {
        storageId, key: action.key,
      }, commandResults, signal);
      return Object.freeze({ origin: url.origin, area: action.area, key: action.key, removed: true });
    }
    await this._command(sessionRef, "DOMStorage.clear", { storageId }, commandResults, signal);
    return Object.freeze({ origin: url.origin, area: action.area, cleared: true });
  }

  async _targetAction(sessionRef, action, commandResults, signal, convergence = null, secret = null) {
    const prepared = await this._prepareTarget(sessionRef, action, commandResults, signal);
    try {
      let result;
      const sendBoundary = action.kind === "drag" ? null
        : await this._recheckSendBoundary(sessionRef, action, prepared, commandResults, signal, convergence);
      if (action.kind === "click") {
        result = action.dialog
          ? await this._clickWithDialog(sessionRef, prepared, action, commandResults, signal, sendBoundary)
          : action.download
            ? await this._clickWithDownload(sessionRef, prepared, action, commandResults, signal, sendBoundary)
            : action.popup
              ? await this._clickWithPopup(sessionRef, prepared, action, commandResults, signal, sendBoundary)
          : await this._clickTarget(sessionRef, prepared, commandResults, signal, sendBoundary);
      } else if (action.kind === "hover") {
        result = await this._hoverTarget(sessionRef, prepared, commandResults, signal, sendBoundary);
      }
      else if (action.kind === "focus") {
        result = await this._callTargetFunction(
          sessionRef, prepared.target, FOCUS_FUNCTION, [], commandResults, signal, sendBoundary,
        );
      } else if (action.kind === "check" || action.kind === "uncheck") {
        result = await this._setChecked(
          sessionRef, prepared, action.kind === "check", commandResults, signal, sendBoundary,
        );
      } else if (action.kind === "upload") {
        result = await this._uploadTarget(
          sessionRef, prepared, action.files, commandResults, signal, sendBoundary,
        );
      } else if (action.kind === "drag") {
        result = await this._dragTarget(sessionRef, prepared, action, commandResults, signal, convergence);
      } else if (action.kind === "fill") {
        const value = secret ? secret.value : action.value;
        if (!secret && prepared.status.type === "password" && value) this.secrets.remember(value);
        result = await this._callTargetFunction(
          sessionRef, prepared.target, FILL_FUNCTION, [value, secret?.origin || "", secret?.field || ""],
          commandResults, signal, sendBoundary,
        );
        if (result.contenteditable === true) {
          await this._effectCommand(
            sessionRef, "Input.insertText", { text: action.value }, commandResults, signal, sendBoundary,
          );
          result = await this._callTargetFunction(
            sessionRef, prepared.target, CONTENTEDITABLE_FILL_RESULT_FUNCTION, [], commandResults, signal,
          );
        }
      } else {
        const functions = {
          select: [SELECT_FUNCTION, [action.values]],
          scroll: [SCROLL_FUNCTION, [action.block || "center"]],
        };
        const [functionDeclaration, args] = functions[action.kind];
        result = await this._callTargetFunction(
          sessionRef, prepared.target, functionDeclaration, args, commandResults, signal, sendBoundary,
        );
      }
      return Object.freeze({
        ...result,
        actionability: Object.freeze({ polls: prepared.polls, scrolled: prepared.scrolled,
          reasonsSeen: prepared.reasonsSeen }),
        ...(sendBoundary ? { sendBoundary: this._sendBoundaryEvidence(sendBoundary) } : {}),
      });
    } finally {
      await this._releaseTarget(sessionRef, prepared.target, commandResults, signal);
    }
  }

  async _callTargetFunction(sessionRef, target, functionDeclaration, args, commandResults, signal, sendBoundary = null) {
    const params = {
      objectId: target.objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    };
    const command = sendBoundary
      ? await this._effectCommand(sessionRef, "Runtime.callFunctionOn", params, commandResults, signal,
        sendBoundary, target.frame)
      : await this._command(sessionRef, "Runtime.callFunctionOn", params, commandResults, signal, target.frame);
    const scriptError = exceptionText(command);
    if (scriptError) {
      const missing = /target is missing|not an Element|not editable|not a select|not focusable/i.test(scriptError);
      throw automationError(
        missing ? BROWSER_AUTOMATION_ERROR_CODES.targetMissing : BROWSER_AUTOMATION_ERROR_CODES.actionRejected,
        missing ? "browser action target is unavailable" : `browser action script outcome is unknown: ${scriptError}`,
        { outcome: missing ? "rejected" : "outcomeUnknown", retryable: missing },
      );
    }
    return Object.freeze(commandValue(command) || {});
  }

  _inputStateGuard(sessionRef, commandResults) {
    return new InputStateGuard({
      releasePointer: ({ button, point }, releaseSignal) => this._command(
        sessionRef,
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x: point?.x || 0, y: point?.y || 0,
          button, buttons: 0, clickCount: 1 },
        commandResults,
        releaseSignal,
      ),
      releaseKey: (key, releaseSignal) => this._command(
        sessionRef,
        "Input.dispatchKeyEvent",
        { type: "keyUp", ...key, text: undefined, unmodifiedText: undefined },
        commandResults,
        releaseSignal,
      ),
      releaseDragIntercept: (releaseSignal) => this._command(
        sessionRef, "Input.setInterceptDrags", { enabled: false }, commandResults, releaseSignal,
      ),
      now: this._now,
    });
  }

  async _raiseInputFailure(sessionRef, guard, error) {
    const safetyRelease = await guard.safetyRelease();
    error.safetyRelease = safetyRelease;
    if (safetyRelease.residualInputs.length) {
      error.outcome = "outcomeUnknown";
      error.retryable = false;
      this._quarantinedSessions.set(sessionKey(sessionRef), safetyRelease);
    }
    throw error;
  }

  async _clickTarget(sessionRef, prepared, commandResults, signal, sendBoundary) {
    const { x, y } = prepared.status.point;
    const guard = this._inputStateGuard(sessionRef, commandResults);
    try {
      guard.pointerPossiblyDown("left", { x, y });
      await this._effectCommand(sessionRef, "Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1,
      }, commandResults, signal, sendBoundary);
      guard.pointerDown("left");
      await this._effectCommand(sessionRef, "Input.dispatchMouseEvent", {
        type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1,
      }, commandResults, signal, sendBoundary);
      guard.pointerUp("left");
      return Object.freeze({ tag: prepared.status.tag, point: Object.freeze({ x, y }), trusted: true,
        safetyRelease: guard.evidence() });
    } catch (error) {
      return this._raiseInputFailure(sessionRef, guard, error);
    }
  }

  async _clickWithDialog(sessionRef, prepared, action, commandResults, signal, sendBoundary) {
    const watcher = this._lifecycle.watch(sessionRef, "Page.javascriptDialogOpening", {
      timeoutMs: action.timeoutMs || BROWSER_ACTIONABILITY_DEFAULT_TIMEOUT_MS,
      signal,
      timeoutOutcome: "applied",
    });
    const clickPromise = this._clickTarget(sessionRef, prepared, commandResults, signal, sendBoundary);
    clickPromise.catch(() => {});
    const clickFailure = clickPromise.then(() => new Promise(() => {}), (error) => Promise.reject(error));
    try {
      const event = await Promise.race([watcher.promise, clickFailure]);
      const accept = action.dialog.decision === "accept";
      await this._command(sessionRef, "Page.handleJavaScriptDialog", {
        accept,
        ...(accept && action.dialog.promptText !== undefined ? { promptText: action.dialog.promptText } : {}),
      }, commandResults, signal);
      const click = await clickPromise;
      return Object.freeze({
        ...click,
        dialog: Object.freeze({
          type: clipped(event.params?.type || "dialog", 40),
          decision: action.dialog.decision,
          hasBrowserHandler: event.params?.hasBrowserHandler === true,
        }),
      });
    } finally {
      watcher.cancel();
    }
  }

  async _clickWithDownload(sessionRef, prepared, action, commandResults, signal, sendBoundary) {
    if (this.secrets.sensitive) {
      throw secretInputError("binary downloads are unavailable in a host that received secret input");
    }
    if (!this._download) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionDenied,
        "browser download capture is unavailable", { outcome: "notSent" });
    }
    if (action.saveAs !== undefined && !this._download.exports) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionDenied,
        "browser download saveAs needs the manifest's browser.exportRoot", { outcome: "notSent" });
    }
    const captured = await this._download.run({
      sessionRef,
      timeoutMs: action.timeoutMs || BROWSER_ACTIONABILITY_DEFAULT_TIMEOUT_MS,
      commandResults,
      signal,
      saveAs: action.saveAs ?? null,
      click: () => this._clickTarget(sessionRef, prepared, commandResults, signal, sendBoundary),
    });
    return Object.freeze({ ...captured.click, download: captured.download });
  }

  async _clickWithPopup(sessionRef, prepared, action, commandResults, signal, sendBoundary) {
    const captureRef = await this._port.beginPopupCapture(sessionRef);
    try {
      const click = await this._clickTarget(sessionRef, prepared, commandResults, signal, sendBoundary);
      const popup = await this._port.finishPopupCapture(sessionRef, captureRef, {
        timeoutMs: action.timeoutMs || BROWSER_ACTIONABILITY_DEFAULT_TIMEOUT_MS,
        signal,
      });
      return Object.freeze({ ...click, popup });
    } finally {
      this._port.cancelPopupCapture(captureRef);
    }
  }

  async _hoverTarget(sessionRef, prepared, commandResults, signal, sendBoundary) {
    const { x, y } = prepared.status.point;
    await this._effectCommand(sessionRef, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x, y, button: "none", buttons: 0,
    }, commandResults, signal, sendBoundary);
    return Object.freeze({ tag: prepared.status.tag, point: Object.freeze({ x, y }), trusted: true });
  }

  async _setChecked(sessionRef, prepared, checked, commandResults, signal, sendBoundary) {
    const type = prepared.status.type;
    if (prepared.status.tag !== "input" || !["checkbox", "radio"].includes(type) || (!checked && type === "radio")) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.targetMissing,
        `browser ${checked ? "check" : "uncheck"} target has an incompatible control type`,
        { outcome: "notSent" });
    }
    if (prepared.status.checked === checked) return Object.freeze({ type, checked, changed: false });
    await this._clickTarget(sessionRef, prepared, commandResults, signal, sendBoundary);
    const state = await this._callTargetFunction(sessionRef, prepared.target, CHECKED_FUNCTION, [], commandResults, signal);
    if (state.checked !== checked) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionRejected,
        `browser ${checked ? "check" : "uncheck"} did not reach the requested state`, { outcome: "outcomeUnknown" });
    }
    return Object.freeze({ type, checked, changed: true });
  }

  async _uploadTarget(sessionRef, prepared, files, commandResults, signal, sendBoundary) {
    if (prepared.status.tag !== "input" || prepared.status.type !== "file") {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.targetMissing,
        "browser upload target is not a file input", { outcome: "notSent" });
    }
    await this._effectCommand(
      sessionRef, "DOM.setFileInputFiles", { objectId: prepared.target.objectId, files },
      commandResults, signal, sendBoundary, prepared.target.frame,
    );
    return this._callTargetFunction(sessionRef, prepared.target, UPLOAD_STATE_FUNCTION, [], commandResults, signal);
  }

  async _dragTarget(sessionRef, source, action, commandResults, signal, convergence = null) {
    const destination = await this._prepareTarget(sessionRef, {
      kind: "drag",
      ...(action.toLocatorRef ? { locatorRef: action.toLocatorRef } : { locator: action.to }),
      timeoutMs: action.timeoutMs,
    }, commandResults, signal);
    const watcher = this._lifecycle.watch(sessionRef, "Input.dragIntercepted", {
      timeoutMs: action.timeoutMs || BROWSER_AUTOMATION_DEFAULT_WAIT_MS,
      signal,
      timeoutOutcome: "outcomeUnknown",
    });
    const guard = this._inputStateGuard(sessionRef, commandResults);
    let sendBoundary = null;
    let result = null;
    let failure = null;
    try {
      sendBoundary = await this._recheckSendBoundary(
        sessionRef, action, [source, destination], commandResults, signal, convergence,
      );
      const from = source.status.point;
      const to = destination.status.point;
      guard.dragInterceptPossiblyOn();
      await this._effectCommand(
        sessionRef, "Input.setInterceptDrags", { enabled: true }, commandResults, signal, sendBoundary,
      );
      guard.dragInterceptOn();
      await this._effectCommand(sessionRef, "Input.dispatchMouseEvent", {
        type: "mouseMoved", x: from.x, y: from.y, button: "none", buttons: 0,
      }, commandResults, signal, sendBoundary);
      guard.pointerPossiblyDown("left", from);
      await this._effectCommand(sessionRef, "Input.dispatchMouseEvent", {
        type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1,
      }, commandResults, signal, sendBoundary);
      guard.pointerDown("left");
      const steps = 6;
      for (let index = 1; index <= steps; index += 1) {
        const ratio = index / steps;
        const point = { x: from.x + (to.x - from.x) * ratio, y: from.y + (to.y - from.y) * ratio };
        guard.lastPointerPoint = Object.freeze(point);
        await this._effectCommand(sessionRef, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: point.x,
          y: point.y,
          button: "left",
          buttons: 1,
        }, commandResults, signal, sendBoundary);
      }
      const intercepted = await watcher.promise;
      const data = intercepted.params?.data;
      if (!data || typeof data !== "object") {
        throw automationError(BROWSER_AUTOMATION_ERROR_CODES.invalidAction,
          "browser drag interception returned no drag data", { outcome: "outcomeUnknown" });
      }
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await this._effectCommand(sessionRef, "Input.dispatchDragEvent", {
          type, x: to.x, y: to.y, data,
        }, commandResults, signal, sendBoundary);
      }
      await this._effectCommand(sessionRef, "Input.dispatchMouseEvent", {
        type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1,
      }, commandResults, signal, sendBoundary);
      guard.pointerUp("left");
      result = {
        from: Object.freeze({ x: from.x, y: from.y }),
        to: Object.freeze({ x: to.x, y: to.y }),
        trusted: true,
        destinationActionability: Object.freeze({ polls: destination.polls, scrolled: destination.scrolled,
          reasonsSeen: destination.reasonsSeen }),
      };
    } catch (error) {
      failure = error;
    } finally {
      watcher.cancel();
      if (guard.dragIntercept !== "off") {
        try {
          await this._effectCommand(
            sessionRef, "Input.setInterceptDrags", { enabled: false }, commandResults, signal, sendBoundary,
          );
          guard.dragInterceptOff();
        } catch (error) {
          if (!failure) failure = error;
        }
      }
      await this._releaseTarget(sessionRef, destination.target, commandResults, signal);
    }
    if (failure) return this._raiseInputFailure(sessionRef, guard, failure);
    return Object.freeze({ ...result, safetyRelease: guard.evidence(),
      sendBoundary: this._sendBoundaryEvidence(sendBoundary) });
  }

  async _press(sessionRef, action, commandResults, signal, convergence = null) {
    let actionability = null;
    let prepared = null;
    const guard = this._inputStateGuard(sessionRef, commandResults);
    let sendBoundary = null;
    if (action.selector || action.locatorRef || action.locator) {
      prepared = await this._prepareTarget(sessionRef, action, commandResults, signal);
      actionability = Object.freeze({ polls: prepared.polls, scrolled: prepared.scrolled,
        reasonsSeen: prepared.reasonsSeen });
    }
    const definition = keyDefinition(action.key);
    const modifiers = modifierBits(action.modifiers);
    const hasCommandModifier = !!(modifiers & (1 | 2 | 4));
    const base = { ...definition, modifiers };
    if (hasCommandModifier) {
      delete base.text;
      delete base.unmodifiedText;
    } else if (definition.text) {
      base.unmodifiedText = definition.text;
    }
    try {
      sendBoundary = await this._recheckSendBoundary(
        sessionRef, action, prepared ? [prepared] : [], commandResults, signal, convergence,
      );
      if (prepared) {
        await this._callTargetFunction(
          sessionRef, prepared.target, FOCUS_FUNCTION, [], commandResults, signal, sendBoundary,
        );
      }
      guard.keyPossiblyDown(base);
      await this._effectCommand(
        sessionRef, "Input.dispatchKeyEvent", { type: "keyDown", ...base }, commandResults, signal, sendBoundary,
      );
      guard.keyDown(base.code || base.key);
      await this._effectCommand(sessionRef, "Input.dispatchKeyEvent", {
        type: "keyUp", ...base, text: undefined, unmodifiedText: undefined,
      }, commandResults, signal, sendBoundary);
      guard.keyUp(base.code || base.key);
      return Object.freeze({ key: action.key, modifiers: Object.freeze([...(action.modifiers || [])]),
        ...(actionability ? { actionability } : {}), safetyRelease: guard.evidence(),
        sendBoundary: this._sendBoundaryEvidence(sendBoundary) });
    } catch (error) {
      return this._raiseInputFailure(sessionRef, guard, error);
    } finally {
      if (prepared) await this._releaseTarget(sessionRef, prepared.target, commandResults, signal, true);
    }
  }

  async _prepareTarget(sessionRef, action, commandResults, signal) {
    const preflightStartedAt = this._now();
    const prepared = await waitForBrowserActionability({
      kind: action.kind,
      timeoutMs: action.timeoutMs || BROWSER_ACTIONABILITY_DEFAULT_TIMEOUT_MS,
      resolveTarget: () => this._resolveActionTarget(sessionRef, action, commandResults, signal, true),
      inspectTarget: (target, requirements) =>
        this._inspectTarget(sessionRef, target, requirements, commandResults, signal, true),
      scrollTarget: (target) => this._callTargetFunction(sessionRef, target, SCROLL_FUNCTION, ["center"], commandResults, signal),
      releaseTarget: (target) => this._releaseTarget(sessionRef, target, commandResults, signal, true),
      detachedTargetIsStale: !!action.actionContext && !!action.locatorRef,
      signal,
    });
    return Object.freeze({ ...prepared, bindingAction: action, preflightStartedAt,
      actionabilitySatisfiedAt: this._now() });
  }

  async _recheckSendBoundary(sessionRef, action, preparedTargets, commandResults, signal, convergence = null) {
    const targets = Array.isArray(preparedTargets) ? preparedTargets : [preparedTargets];
    const boundaryStartedAt = this._now();
    let checkedDocumentEpoch = null;
    for (const prepared of targets) {
      const rebound = await this._resolveActionTarget(
        sessionRef, prepared.bindingAction, commandResults, signal, true,
      );
      if (!rebound) {
        throw automationError(APX_ERROR_CODES.capabilityStale,
          "browser target binding disappeared before send", { outcome: "notSent", retryable: false });
      }
      try {
        const identity = await this._sendCommand(sessionRef, "Runtime.callFunctionOn", {
          objectId: prepared.target.objectId,
          functionDeclaration: TARGET_IDENTITY_FUNCTION,
          arguments: [{ objectId: rebound.objectId }],
          returnByValue: true,
        }, commandResults, signal, true, prepared.target.frame);
        const status = await this._inspectTarget(sessionRef, prepared.target,
          browserActionabilityRequirements(prepared.bindingAction.kind), commandResults, signal, true);
        checkedDocumentEpoch = status.contextEpoch;
        // A child frame can reload between preflight and send. Its global locator epoch changes, but the main
        // document and this remote element can still be the same. A main-document replacement never gets this
        // exception, and identity, geometry, hit target, and actionability are checked again below.
        const sameMainDocument = Number.isInteger(status.mainDocumentEpoch)
          && status.mainDocumentEpoch === prepared.status.mainDocumentEpoch;
        const unchanged = commandValue(identity) === true
          && sameMainDocument
          && browserActionabilityFingerprint({ ...status, contextEpoch: prepared.status.contextEpoch })
            === browserActionabilityFingerprint(prepared.status)
          && !(status.reasons || []).length;
        if (!unchanged) {
          throw automationError(APX_ERROR_CODES.capabilityStale,
            "browser target binding or actionability changed before send",
            { outcome: "notSent", retryable: false });
        }
      } finally {
        if (rebound.objectId !== prepared.target.objectId) {
          await this._releaseTarget(sessionRef, rebound, commandResults, signal, true);
        }
      }
    }
    const capability = action.actionContext
      ? this._perception.assertActionContext(sessionRef, action.actionContext, action) : null;
    const authorityRecheckedAt = this._now();
    return {
      preflightStartedAt: targets.length
        ? Math.min(...targets.map((prepared) => prepared.preflightStartedAt)) : boundaryStartedAt,
      actionabilitySatisfiedAt: targets.length
        ? Math.max(...targets.map((prepared) => prepared.actionabilitySatisfiedAt)) : boundaryStartedAt,
      authorityRecheckedAt,
      sendRequestedAt: null,
      providerAcknowledgedAt: null,
      checkedWorldRef: capability?.worldRef || action.actionContext?.worldRef || null,
      checkedDocumentEpoch: capability?.documentEpoch ?? checkedDocumentEpoch,
      convergence,
    };
  }

  _sendBoundaryEvidence(boundary) {
    if (!boundary) return null;
    return Object.freeze({
      preflightStartedAt: new Date(boundary.preflightStartedAt).toISOString(),
      actionabilitySatisfiedAt: new Date(boundary.actionabilitySatisfiedAt).toISOString(),
      authorityRecheckedAt: new Date(boundary.authorityRecheckedAt).toISOString(),
      sendRequestedAt: boundary.sendRequestedAt === null ? null : new Date(boundary.sendRequestedAt).toISOString(),
      providerAcknowledgedAt: boundary.providerAcknowledgedAt === null
        ? null : new Date(boundary.providerAcknowledgedAt).toISOString(),
      checkToSendMs: boundary.sendRequestedAt === null ? null
        : Math.max(0, boundary.sendRequestedAt - boundary.authorityRecheckedAt),
      checkedWorldRef: boundary.checkedWorldRef,
      checkedDocumentEpoch: boundary.checkedDocumentEpoch,
    });
  }

  async _effectCommand(sessionRef, method, params, commandResults, signal, boundary, frame = null) {
    if (boundary.sendRequestedAt === null) {
      boundary.convergence?.markEffectAttempt();
      boundary.sendRequestedAt = this._now();
    }
    try {
      const result = await this._command(sessionRef, method, params, commandResults, signal, frame);
      if (boundary.providerAcknowledgedAt === null) boundary.providerAcknowledgedAt = this._now();
      return result;
    } catch (error) {
      error.sendBoundary = this._sendBoundaryEvidence(boundary);
      throw error;
    }
  }

  async _inspectTarget(sessionRef, target, requirements, commandResults, signal, trustedRead = false) {
    const command = await this._sendCommand(sessionRef, "Runtime.callFunctionOn", {
      objectId: target.objectId,
      functionDeclaration: BROWSER_ACTIONABILITY_FUNCTION,
      arguments: [{ value: { ...requirements, hostFrameChain: !!target.frameChain?.length } }],
      returnByValue: true,
    }, commandResults, signal, trustedRead, target.frame);
    const scriptError = exceptionText(command);
    if (scriptError) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.targetMissing,
        `browser actionability target is unavailable: ${scriptError}`, { outcome: "notSent", retryable: true });
    }
    const status = commandValue(command) || {};
    status.contextEpoch = command.contextEpoch;
    status.mainDocumentEpoch = command.mainDocumentEpoch;
    status.targetIdentity = target.objectId;
    if (target.frameChain?.length) await this._inspectFrameChain(sessionRef, target, status,
      commandResults, signal, trustedRead);
    return status;
  }

  async _inspectFrameChain(sessionRef, target, status, commandResults, signal, trustedRead) {
    const frameChain = [];
    for (const entry of target.frameChain) {
      const box = await this._sendCommand(sessionRef, "DOM.getBoxModel", {
        backendNodeId: entry.ownerBackendNodeId,
      }, commandResults, signal, trustedRead);
      const ownerSize = frameContentSize(box.result?.model);
      if (!ownerSize) {
        status.receivesEvents = false;
        status.reasons = [...new Set([...(status.reasons || []), "frameTransformUnsupported"])];
        status.frameChain = frameChain;
        return;
      }
      frameChain.push({ frameId: entry.frameId, ownerQuad: box.result.model.content.map(Number), ownerSize });
    }
    const final = frameChain.at(-1);
    const point = status.topTranslated ? status.point
      : mapViewportPointToQuad(status.point, final?.ownerSize, final?.ownerQuad);
    const metrics = point ? await this._sendCommand(sessionRef, "Page.getLayoutMetrics", {},
      commandResults, signal, trustedRead) : null;
    const layout = metrics?.result?.cssLayoutViewport || metrics?.result?.layoutViewport;
    const scrollX = Number(layout?.pageX);
    const scrollY = Number(layout?.pageY);
    const width = Number(layout?.clientWidth);
    const height = Number(layout?.clientHeight);
    if (!point || ![scrollX, scrollY, width, height].every(Number.isFinite)) {
      status.receivesEvents = false;
      status.reasons = [...new Set([...(status.reasons || []), "frameTransformUnsupported"])];
      status.frameChain = frameChain;
      return;
    }
    status.point = point;
    status.frameChain = frameChain;
    // The frame-local check only sees the frame's own viewport. A point outside the top viewport is scrolled into
    // view first, because the top document hit test finds no node there and pointer input would land nowhere.
    if (status.visible === true && (point.x < 0 || point.y < 0 || point.x >= width || point.y >= height)) {
      status.inViewport = false;
      status.needsScroll = true;
      status.receivesEvents = false;
      status.reasons = [...new Set([...(status.reasons || []), "outsideViewport"])];
      return;
    }
    // Box model quads and input events use top viewport coordinates; DOM.getNodeForLocation hit-tests the top
    // document, so only the hit test adds the top document's scroll offset.
    const hit = await this._sendCommand(sessionRef, "DOM.getNodeForLocation", {
      x: point.x + scrollX, y: point.y + scrollY, includeUserAgentShadowDOM: true,
    }, commandResults, signal, trustedRead);
    const hitFrameId = hit.result?.frameId || null;
    final.parentHitFrameId = hitFrameId;
    const frameOwnerHit = !!target.frame && hit.result?.backendNodeId === target.frameChain.at(-1).ownerBackendNodeId;
    if (hitFrameId !== target.frameId && !frameOwnerHit) {
      status.receivesEvents = false;
      status.reasons = [...new Set([...(status.reasons || []), "frameIntercepted"])];
    }
  }

  async _resolveActionTarget(sessionRef, action, commandResults, signal, trustedRead = false) {
    if (action.locatorRef) return this._resolveOpaqueLocator(sessionRef, action.locatorRef, commandResults, signal, trustedRead);
    const locator = actionLocator(action);
    const frame = await this._resolveFrameContext(sessionRef, locator, commandResults, signal, trustedRead);
    if (locator.frame && !frame) return null;
    const command = await this._sendCommand(sessionRef, "Runtime.evaluate", {
      expression: browserLocatorExpression(locator),
      returnByValue: false,
      ...(frame ? { contextId: frame.contextId } : {}),
    }, commandResults, signal, trustedRead);
    const scriptError = exceptionText(command);
    if (scriptError) {
      const count = parseBrowserLocatorCount(scriptError);
      if (count === 0) return null;
      if (count !== null) {
        throw automationError(BROWSER_AUTOMATION_ERROR_CODES.strictLocator,
          `browser locator resolved to ${count} elements: ${describeBrowserLocator(locator)}`,
          { outcome: "notSent", retryable: false });
      }
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.invalidAction,
        `browser locator evaluation failed: ${scriptError}`, { outcome: "notSent" });
    }
    const objectId = command.result?.result?.objectId;
    if (!objectId) return null;
    return Object.freeze({ objectId, description: describeBrowserLocator(locator), contextEpoch: command.contextEpoch,
      ...(frame ? { frameId: frame.frameId, frameChain: frame.frameChain } : {}) });
  }

  async _resolveFrameContext(sessionRef, locator, commandResults, signal, trustedRead = false) {
    if (!locator.frame) return null;
    const treeCommand = await this._sendCommand(sessionRef, "Page.getFrameTree", {}, commandResults, signal, trustedRead);
    let branch = treeCommand.result?.frameTree;
    let authorityUrl = branch?.frame?.url || "";
    const branches = [];
    for (const frameLocator of locator.frame) {
      const matches = (branch?.childFrames || []).filter((candidate) => {
        const frame = candidate.frame || {};
        if (frameLocator.by === "name") return frame.name === frameLocator.value;
        try { return new URL(frame.url).href === new URL(frameLocator.value).href; }
        catch (error) { return false; }
      });
      if (matches.length === 0) return null;
      if (matches.length !== 1) {
        throw automationError(BROWSER_AUTOMATION_ERROR_CODES.strictLocator,
          `browser frame locator resolved to ${matches.length} frames`, { outcome: "notSent" });
      }
      branch = matches[0];
      branches.push(branch);
      try {
        const frameUrl = branch.frame?.url || "";
        if (!/^about:(?:blank|srcdoc)$/.test(frameUrl)) authorityUrl = frameUrl;
        this._port.policy.authorizeTarget({ id: "frame", type: "page", url: authorityUrl, title: "" });
      } catch (error) {
        throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionDenied,
          "browser frame is outside permission", { outcome: "notSent" });
      }
    }
    const frameId = branch?.frame?.id;
    if (!frameId) return null;
    const isolated = await this._sendCommand(sessionRef, "Page.createIsolatedWorld", {
      frameId,
      worldName: "pyproc-browser-control",
      grantUniveralAccess: false,
    }, commandResults, signal, trustedRead);
    const contextId = isolated.result?.executionContextId;
    if (!Number.isInteger(contextId)) return null;
    const frameChain = [];
    for (const frameBranch of branches) {
      const owner = await this._sendCommand(sessionRef, "DOM.getFrameOwner", {
        frameId: frameBranch.frame.id,
      }, commandResults, signal, trustedRead);
      const ownerBackendNodeId = owner.result?.backendNodeId;
      if (!Number.isInteger(ownerBackendNodeId)) return null;
      frameChain.push(Object.freeze({ frameId: frameBranch.frame.id, ownerBackendNodeId }));
    }
    return Object.freeze({ contextId, frameId, frameChain: Object.freeze(frameChain) });
  }

  async _resolveOpaqueLocator(sessionRef, locatorRef, commandResults, signal, trustedRead = false) {
    const locator = this._locators.get(locatorRef);
    if (!locator || locator.sessionKey !== sessionKey(sessionRef)) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
        "browser locator is unknown or belongs to another session", { outcome: "notSent" });
    }
    const guarded = await this._sendCommand(sessionRef, "Page.getFrameTree", {}, commandResults, signal, trustedRead);
    if (guarded.contextEpoch !== locator.contextEpoch) {
      this._clearSessionLocators(locator.sessionKey);
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
        "browser locator belongs to a replaced document", { outcome: "notSent", retryable: true });
    }
    if (locator.frame) {
      return this._resolveSeparateFrameLocator(sessionRef, locatorRef, locator, commandResults, signal, trustedRead);
    }
    let frameChain = null;
    let frameId = null;
    if (locator.framePath?.length) {
      frameChain = [];
      let branch = guarded.result?.frameTree;
      let authorityUrl = branch?.frame?.url || "";
      for (const expected of locator.framePath) {
        branch = (branch?.childFrames || []).find((child) => child.frame?.id === expected.id);
        const frame = branch?.frame;
        if (!frame || frame.url !== expected.url || (frame.loaderId || "") !== expected.loaderId) {
          this._clearSessionLocators(locator.sessionKey);
          throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
            "browser frame locator belongs to a replaced frame", { outcome: "notSent", retryable: true });
        }
        authorityUrl = /^about:(?:blank|srcdoc)$/.test(frame.url) ? authorityUrl : frame.url;
        if (!this._port.policy.allowsTarget({ id: frame.id, type: "page", url: authorityUrl, title: "" })) {
          throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionDenied,
            "browser frame is outside permission", { outcome: "notSent" });
        }
        const owner = await this._sendCommand(sessionRef, "DOM.getFrameOwner", { frameId: frame.id },
          commandResults, signal, trustedRead);
        if (owner.contextEpoch !== locator.contextEpoch || !Number.isInteger(owner.result?.backendNodeId)) {
          this._clearSessionLocators(locator.sessionKey);
          throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
            "browser frame owner changed", { outcome: "notSent", retryable: true });
        }
        frameChain.push(Object.freeze({ frameId: frame.id, ownerBackendNodeId: owner.result.backendNodeId }));
        frameId = frame.id;
      }
    }
    const resolved = await this._sendCommand(sessionRef, "DOM.resolveNode", {
      backendNodeId: locator.backendNodeId,
    }, commandResults, signal, trustedRead);
    if (resolved.contextEpoch !== locator.contextEpoch) {
      this._clearSessionLocators(locator.sessionKey);
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
        "browser locator belongs to a replaced document", { outcome: "notSent", retryable: true });
    }
    const objectId = await this._resolveLocatorElement(sessionRef, resolved,
      commandResults, signal, trustedRead);
    if (!objectId) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.targetMissing,
        "browser locator target is unavailable", { outcome: "notSent", retryable: true });
    }
    return Object.freeze({ objectId, description: locatorRef, contextEpoch: resolved.contextEpoch,
      ...(frameId ? { frameId, frameChain: Object.freeze(frameChain) } : {}) });
  }

  async _resolveSeparateFrameLocator(sessionRef, locatorRef, locator, commandResults, signal, trustedRead) {
    const children = await this._port.frameTargets(sessionRef);
    const frame = children.frames.find((item) => item.id === locator.frame.id);
    if (!frame || frame.url !== locator.frame.url || frame.loaderId !== locator.frame.loaderId
      || frame.parentId !== locator.frame.parentId) {
      this._clearSessionLocators(locator.sessionKey);
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
        "browser separate frame locator belongs to a replaced frame", { outcome: "notSent", retryable: true });
    }
    if (frame.parentId !== children.rootId) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.actionDenied,
        "nested separate frame actions are unavailable", { outcome: "notSent" });
    }
    const owner = await this._sendCommand(sessionRef, "DOM.getFrameOwner", { frameId: frame.id },
      commandResults, signal, trustedRead);
    if (owner.contextEpoch !== locator.contextEpoch || !Number.isInteger(owner.result?.backendNodeId)) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
        "browser separate frame owner changed", { outcome: "notSent", retryable: true });
    }
    const route = Object.freeze({ frameId: frame.id, frameUrl: frame.url, frameLoaderId: frame.loaderId });
    const resolved = await this._sendCommand(sessionRef, "DOM.resolveNode", {
      backendNodeId: locator.backendNodeId,
    }, commandResults, signal, trustedRead, route);
    if (resolved.contextEpoch !== locator.contextEpoch || !resolved.result?.object?.objectId) {
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
        "browser separate frame target changed", { outcome: "notSent", retryable: true });
    }
    const objectId = await this._resolveLocatorElement(sessionRef, resolved,
      commandResults, signal, trustedRead, route);
    return Object.freeze({ objectId, description: locatorRef,
      contextEpoch: resolved.contextEpoch, frameId: frame.id, frame: route,
      frameChain: Object.freeze([Object.freeze({ frameId: frame.id,
        ownerBackendNodeId: owner.result.backendNodeId })]) });
  }

  async _resolveLocatorElement(sessionRef, resolved, commandResults, signal, trustedRead, frame = null) {
    const node = resolved.result?.object;
    if (node?.className !== "Text" || !node.objectId) return node?.objectId;
    let element;
    try {
      element = await this._sendCommand(sessionRef, "Runtime.callFunctionOn", {
        objectId: node.objectId, functionDeclaration: TEXT_ELEMENT_FUNCTION, returnByValue: false,
      }, commandResults, signal, trustedRead, frame);
    } finally {
      await this._releaseTarget(sessionRef, { objectId: node.objectId, frame },
        commandResults, signal, trustedRead);
    }
    const objectId = element.result?.result?.objectId;
    if (element.contextEpoch !== resolved.contextEpoch || !objectId) {
      if (objectId) await this._releaseTarget(sessionRef, { objectId, frame }, commandResults, signal, trustedRead);
      throw automationError(BROWSER_AUTOMATION_ERROR_CODES.staleLocator,
        "browser text locator no longer has its connected element", { outcome: "notSent", retryable: true });
    }
    return objectId;
  }

  async _releaseTarget(sessionRef, target, commandResults, signal, trustedRead = false) {
    if (!target?.objectId) return;
    try {
      await this._sendCommand(sessionRef, "Runtime.releaseObject", { objectId: target.objectId },
        commandResults, signal, trustedRead, target.frame);
    } catch (error) {
      this._audit({ kind: "remoteObjectRelease", risk: "read", state: "failed", code: error?.code || "PYPROC_INTERNAL" });
    }
  }

  async _command(sessionRef, method, params, commandResults, signal, frame = null) {
    return this._sendCommand(sessionRef, method, params, commandResults, signal, false, frame);
  }

  async _sendCommand(sessionRef, method, params, commandResults, signal, trustedRead, frame = null) {
    try {
      if (this.secrets.sensitive && ["Page.captureScreenshot", "Page.printToPDF", "Network.getResponseBody"].includes(method)) {
        throw secretInputError("binary capture is unavailable in a host that received secret input; use text observation");
      }
      const raw = await this._port.send(sessionRef, {
        method,
        params,
        expectedRisk: trustedRead ? "read" : BROWSER_CONTROL_COMMAND_RISKS[method],
      }, { signal, trustedRead, ...(frame || {}) });
      const result = this.secrets.clean(raw);
      commandResults.push(Object.freeze({ method, result }));
      return result;
    } catch (error) {
      this.secrets.cleanError(error);
      commandResults.push(Object.freeze({ method, error }));
      throw error;
    }
  }

  _clearSessionLocators(key, { semanticInventory = true } = {}) {
    if (semanticInventory) this._semanticInventory.invalidateSession(key);
    for (const locatorRef of this._sessionLocators.get(key) || []) this._locators.delete(locatorRef);
    this._sessionLocators.delete(key);
    if (semanticInventory) this._sessionTargets.delete(key);
  }

  _issueOpaqueLocator(sessionRef, contextEpoch, backendNodeId) {
    if (!Number.isInteger(backendNodeId) || backendNodeId < 1) return null;
    const key = sessionKey(sessionRef);
    const locatorRef = `locator:${this._idFactory()}`;
    let refs = this._sessionLocators.get(key);
    if (!refs) {
      refs = new Set();
      this._sessionLocators.set(key, refs);
    }
    refs.add(locatorRef);
    this._locators.set(locatorRef, Object.freeze({ sessionKey: key, contextEpoch, backendNodeId, issuedAt: this._now() }));
    return locatorRef;
  }

  async _captureVisualProbe(sessionRef, entity, visual, context) {
    if (!this._screenshot) {
      throw automationError(APX_ERROR_CODES.visualProviderDenied,
        "APX visual probe requires the screenshot artifact store", { outcome: "notSent" });
    }
    let action;
    if (entity?.geometry?.rect) {
      const rect = entity.geometry.rect;
      const page = context.page || {};
      const contextCrop = context.cropKind === "contextCrop";
      const margin = contextCrop ? Math.max(24, Math.min(160, Math.max(rect.width, rect.height) / 2)) : 0;
      const viewportLeft = Math.max(0, Number(page.scroll?.x) || 0);
      const viewportTop = Math.max(0, Number(page.scroll?.y) || 0);
      const viewportRight = viewportLeft + Math.max(1, Number(page.viewport?.width) || rect.width);
      const viewportBottom = viewportTop + Math.max(1, Number(page.viewport?.height) || rect.height);
      const x = Math.max(viewportLeft, rect.x - margin);
      const y = Math.max(viewportTop, rect.y - margin);
      const width = Math.max(1, Math.min(viewportRight, rect.x + rect.width + margin) - x);
      const height = Math.max(1, Math.min(viewportBottom, rect.y + rect.height + margin) - y);
      action = { format: "png", inline: true, clip: { x, y, width, height, scale: 1 } };
    } else {
      const page = context.page || {};
      action = { format: "jpeg", quality: 60, inline: true, clip: {
        x: Math.max(0, page.scroll?.x || 0),
        y: Math.max(0, page.scroll?.y || 0),
        width: Math.max(1, page.viewport?.width || 1),
        height: Math.max(1, page.viewport?.height || 1),
        scale: 0.25,
      } };
    }
    const artifact = await this._screenshot.capture(sessionRef, action,
      context.commandResults || [], context.signal);
    return Object.freeze({
      kind: entity ? context.cropKind || "entityCrop" : "overview",
      entityRef: entity?.entityRef || null,
      reason: entity?.unresolved?.reason || (visual.overview === "lowResolution" ? "overview" : "requested"),
      artifact,
      provenance: Object.freeze({ mode: "observed", source: "cdp.screenshot", trust: "browser" }),
    });
  }

  _audit(record) {
    try { this._onAudit(Object.freeze({ ...record })); }
    catch (error) {
      throw new Error(`browser automation audit failed: ${error?.message || error}`, { cause: error });
    }
  }
}
