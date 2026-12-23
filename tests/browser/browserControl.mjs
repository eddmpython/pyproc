// browserControl.mjs - opt-in MCP browser broker의 hermetic end-to-end gate.
// Python restore와 외부 Chromium effect를 한 흐름에서 대조하고, 둘을 같은 rollback으로 위장하지 않는다.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createStaticServer } from "../../scripts/staticServer.mjs";
import { connectNodeBrowserControl } from "../../scripts/browserControl/browserControlBroker.mjs";
import { BrowserAutomation } from "../../scripts/browserControl/browserAutomation.js";
import { BROWSER_AUTOMATION_ACTIONS } from "../../scripts/browserControl/browserAutomationCatalog.js";
import { launchBrowser } from "./harness.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const TIMEOUT_MS = Number(process.env.PYPROC_GATE_TIMEOUT || 240000);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let receiverRequests = 0;
let receiverBody = null;
let lazyAssetRequests = 0;
let deniedOrigin = "";
const heldResponses = new Set();
const receiverHandler = async (req, res) => {
  const url = new URL(req.url, "http://fixture.invalid");
  if (url.pathname === "/browserControlNeverLoad.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end('<!doctype html><html><body><h1>Commit ready</h1><img src="/browserControlHoldOpen"></body></html>');
    return true;
  }
  if (url.pathname === "/browserControlHoldOpen") {
    heldResponses.add(res);
    res.once("close", () => heldResponses.delete(res));
    res.writeHead(200, { "Content-Type": "image/svg+xml" });
    res.write("<svg xmlns=\"http://www.w3.org/2000/svg\">");
    return true;
  }
  if (url.pathname === "/tests/browser/browserControlLazy.svg") {
    lazyAssetRequests += 1;
    return false;
  }
  if (url.pathname === "/browserControlThumb") {
    res.writeHead(200, { "Content-Type": "image/svg+xml" });
    res.end("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"8\" height=\"8\"></svg>");
    return true;
  }
  if (url.pathname === "/browserControlRedirect") {
    res.writeHead(302, { Location: `${deniedOrigin}/tests/browser/browserControlFrameTarget.html?redirected=1` });
    res.end();
    return true;
  }
  if (url.pathname !== "/browserControlReceiver") return false;
  let body = "";
  for await (const chunk of req) body += chunk;
  receiverRequests += 1;
  receiverBody = { marker: url.searchParams.get("marker"), payload: JSON.parse(body || "null") };
  res.writeHead(204, { "Access-Control-Allow-Origin": "*" }); res.end();
  return true;
};
const targetServer = createStaticServer(receiverHandler);
const crossServer = createStaticServer(receiverHandler, {
  headers: { "Cross-Origin-Resource-Policy": "cross-origin" },
});
const deniedServer = createStaticServer(null, { headers: { "Cross-Origin-Resource-Policy": "cross-origin" } });
await new Promise((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => crossServer.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => deniedServer.listen(0, "127.0.0.1", resolve));
const targetOrigin = `http://127.0.0.1:${targetServer.address().port}`;
const crossOrigin = `http://127.0.0.1:${crossServer.address().port}`;
deniedOrigin = `http://127.0.0.1:${deniedServer.address().port}`;
const targetUrl = `${targetOrigin}/tests/browser/browserControlTarget.html`;
const crossFrameUrl = `${crossOrigin}/tests/browser/browserControlFrameTarget.html`;
const oopifFrameUrl = crossFrameUrl.replace("127.0.0.1", "localhost");
const deniedUrl = `${deniedOrigin}/tests/browser/browserControlFrameTarget.html`;
const deniedFrameUrl = `${deniedOrigin}/tests/browser/deniedFrame.html`;

const child = spawn(process.execPath, [join(ROOT, "scripts", "mcpSandboxServer.mjs")], {
  cwd: ROOT,
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    PYPROC_BROWSER_CONTROL: "1",
    PYPROC_BROWSER_ALLOWED_ORIGINS: `${targetOrigin},${crossOrigin},${new URL(oopifFrameUrl).origin}`,
    PYPROC_BROWSER_MAX_RISK: "externalEffect",
    PYPROC_BROWSER_ACTIONS: Object.keys(BROWSER_AUTOMATION_ACTIONS).join(","),
    PYPROC_BROWSER_EXTERNAL_EFFECTS: "acknowledged",
    PYPROC_BROWSER_PURPOSE: "authorized pyproc browser-control regression test",
    PYPROC_BROWSER_VIEWPORT: JSON.stringify({
      width: 390, height: 844, deviceScaleFactor: 3, mobile: true, touch: true,
    }),
    PYPROC_BROWSER_FILE_ROOTS: ROOT,
    PYPROC_BROWSER_METHODS: [
      "DOM.getDocument", "DOM.getOuterHTML", "DOM.querySelector", "Network.enable",
      "Page.navigate", "Runtime.enable", "Runtime.evaluate",
    ].join(","),
  },
});
child.stderr.on("data", (chunk) => process.stderr.write(String(chunk)));

const waiters = new Map();
let requestSeq = 0;
const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
rl.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch (error) { return; }
  const waiter = waiters.get(message.id);
  if (waiter) { waiters.delete(message.id); waiter(message); }
});

function beginRequest(method, params) {
  const id = ++requestSeq;
  const response = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`${method} timeout`)); }, TIMEOUT_MS);
    waiters.set(id, (message) => { clearTimeout(timer); resolve(message); });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return { id, response };
}

function request(method, params) {
  return beginRequest(method, params).response;
}

function toolText(message) {
  return JSON.parse(message.result.content[0].text);
}

function callTool(name, args = {}) {
  return request("tools/call", { name, arguments: args });
}

async function readArtifact(artifactRef, chunkBytes = 4096) {
  const chunks = [];
  let offset = 0;
  for (;;) {
    const part = toolText(await callTool("browserArtifactRead", { artifactRef, offset, maxBytes: chunkBytes }));
    chunks.push(Buffer.from(part.dataBase64, "base64"));
    offset = part.nextOffset;
    if (part.eof) return { descriptor: part, bytes: Buffer.concat(chunks) };
  }
}

function browserCommand(sessionRef, method, params, expectedRisk) {
  return callTool("browserCommand", { sessionRef, method, params: params || {}, expectedRisk });
}

async function errorOf(operation) {
  try { await operation; return null; }
  catch (error) { return error; }
}

let passed = 0;
let failed = 0;
const check = (name, pass, info = "") => {
  if (pass) { passed += 1; console.log(`  PASS ${name}${info ? ` (${info})` : ""}`); }
  else { failed += 1; console.log(`  FAIL ${name}${info ? ` (${info})` : ""}`); }
};

console.log("pyproc MCP browser-control gate");
let directBrowser = null;
let directBroker = null;
try {
  const initialized = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "browser-control-gate", version: "1" },
  });
  check("initialize가 browser effect 비복원 경계를 말함", initialized.result.instructions.includes("never rolls back browser actions"));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const listedTools = await request("tools/list", {});
  const names = listedTools.result.tools.map((tool) => tool.name).sort();
  check("opt-in에서 Python 4종, browser 11종, verification 3종, skill 2종", names.length === 20 && names.includes("pythonRun")
    && !names.includes("browserRevisePermission")
    && names.includes("browserCommand") && names.includes("browserObserve") && names.includes("browserAct")
    && names.includes("browserClose") && names.includes("browserArtifactRead")
    && names.includes("browserArtifactDelete") && names.includes("eyesAudit")
    && names.includes("eyesVerify") && names.includes("eyesReplay"), names.join(","));

  // 엔진 부팅과 CDP target 생성이 CPU를 놓고 경쟁하면 공유 CI에서 준비 시간이 크게 흔들린다.
  // Python Machine을 먼저 준비한 뒤 외부 browser target을 여는 것이 실제 agent 소비 순서이기도 하다.
  const booted = toolText(await callTool("pythonRun", { code: "40 + 2" }));
  check("browser broker 사용 전 Python Machine 준비", booted.value === "42", booted.value);

  const initialTargets = toolText(await callTool("browserListTargets"));
  check("operator allowlist 밖 MCP 머신 페이지는 target 목록에서 숨김",
    Array.isArray(initialTargets) && initialTargets.length === 0, JSON.stringify(initialTargets));

  const inspected = toolText(await callTool("browserInspect"));
  check("browserInspect가 action과 이중 승인 상태를 보고", inspected.automation?.actions?.length === Object.keys(BROWSER_AUTOMATION_ACTIONS).length
    && inspected.externalEffectsAcknowledged === true && inspected.listener === null
    && inspected.compatibility?.supported === true && inspected.compatibility?.browserMajor >= 137
    && inspected.space?.spaceId === "space:native" && inspected.space?.providerKind === "nativeCdp"
    && inspected.space?.capabilities?.join(",") === "dom,network,target,storage,runtime,screenshot,artifact,perception,actionConvergence"
    && inspected.space?.restoreBoundary === "externalEffectsRemain"
    && inspected.space?.replayBoundary === "recordOnly" && inspected.space?.operations?.length === 12
    && inspected.space.operations.includes("automation.secret.bind"),
  `${inspected.automation?.actions?.length} actions`);

  const openWithoutRisk = await callTool("browserOpen", { url: targetUrl });
  check("browserOpen expectedRisk 생략은 target 생성 전 거부", openWithoutRisk.result.isError === true
    && toolText(openWithoutRisk).code === "BROWSER_CONTROL_PERMISSION_DENIED");
  const commitUrl = `${targetOrigin}/browserControlNeverLoad.html`;
  const commitStartedAt = Date.now();
  const commitOpened = toolText(await Promise.race([
    callTool("browserOpen", { url: commitUrl, expectedRisk: "externalEffect" }),
    delay(10000).then(() => { throw new Error("browserOpen commit boundary timeout"); }),
  ]));
  const commitElapsedMs = Date.now() - commitStartedAt;
  check("browserOpen 기본값이 load 미완료 target의 commit에서 제어권을 반환",
    commitOpened.url === commitUrl && commitOpened.startup?.waitUntil === "commit"
      && commitOpened.startup?.readyState === "commit" && commitElapsedMs < 10000,
  `${commitElapsedMs}ms`);
  const commitSession = toolText(await callTool("browserAttach", { targetRef: commitOpened.targetRef }));
  const commitObserved = toolText(await callTool("browserObserve", {
    sessionRef: commitSession, expectedRisk: "read", maxNodes: 32,
  }));
  check("commit에서 반환한 target을 즉시 attach하고 관찰",
    commitObserved.result?.nodes?.some((node) => node.name === "Commit ready"));
  await callTool("browserDetach", { sessionRef: commitSession });

  const opened = toolText(await callTool("browserOpen", {
    url: targetUrl, expectedRisk: "externalEffect", waitUntil: "load",
  }));
  const startupText = JSON.stringify(opened.startup || {});
  check("browserOpen이 첫 navigation 전에 viewport와 trace를 준비",
    opened.targetRef?.startsWith("target:") && opened.url === targetUrl
      && opened.startup?.waitUntil === "load" && opened.startup?.readyState === "complete"
      && opened.startup?.viewport?.width === 390
      && opened.startup?.network?.some((event) => event.phase === "request" && event.url === targetUrl)
      && opened.startup?.console?.some((event) => event.args?.includes("browser-startup"))
      && !startupText.includes("must-redact") && !startupText.includes("?"),
  `${opened.startup?.console?.length || 0} console, ${opened.startup?.network?.length || 0} network`);

  const sessionRef = toolText(await callTool("browserAttach", { targetRef: opened.targetRef }));
  check("browserAttach가 versioned broker-scoped sessionRef 반환",
    sessionRef.protocolVersion === "1" && sessionRef.sessionId?.startsWith("session:") && Number.isInteger(sessionRef.brokerEpoch));
  await browserCommand(sessionRef, "Runtime.enable", {}, "read");
  await browserCommand(sessionRef, "Network.enable", {}, "read");

  const viewportState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "({width: innerWidth, height: innerHeight, dpr: devicePixelRatio, touch: navigator.maxTouchPoints})",
    returnByValue: true,
  }, "externalEffect"));
  check("manifest viewport가 open과 attach 뒤 같은 device state를 유지",
    viewportState.result?.result?.value?.width === 390
      && viewportState.result?.result?.value?.height === 844
      && viewportState.result?.result?.value?.dpr === 3
      && viewportState.result?.result?.value?.touch === 5,
  JSON.stringify(viewportState.result?.result?.value));

  let ready = null;
  const readyDeadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < readyDeadline) {
    ready = toolText(await browserCommand(sessionRef, "Runtime.evaluate",
      { expression: "window.browserControlFixture ? window.browserControlFixture.read() : null", returnByValue: true },
      "externalEffect"));
    if (ready.result?.result?.value?.text === "ready:0") break;
    await delay(50);
  }
  check("browserCommand가 controlled target을 관찰", ready?.result?.result?.value?.text === "ready:0", JSON.stringify(ready?.result?.result?.value));

  const movingReady = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `window.browserControlFixture.resetActionability('moving');
      document.getElementById('enabled-action').disabled = true;
      setTimeout(() => { document.getElementById('enabled-action').disabled = false; }, 2000);
      'moving'`,
    returnByValue: true,
  }, "externalEffect"));
  check("readiness stable fixture 시작", movingReady.result?.result?.value === "moving");
  const readiness = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [
      { kind: "waitFor", selector: "#readiness-hidden", state: "attached", expectedRisk: "read" },
      { kind: "waitFor", locator: { by: "testId", value: "readiness-hidden" }, state: "hidden", expectedRisk: "read" },
      { kind: "waitFor", locator: { by: "role", value: "heading", name: "Browser control target" }, state: "visible", expectedRisk: "read" },
      { kind: "waitFor", locator: { by: "role", value: "button", name: "Apply" }, state: "enabled", expectedRisk: "read" },
      { kind: "waitFor", locator: { by: "role", value: "button", name: "Enable later" }, state: "disabled", expectedRisk: "read" },
      { kind: "waitFor", locator: { by: "label", value: "Work email" }, state: "editable", expectedRisk: "read" },
      { kind: "waitFor", selector: "#moving-action", state: "stable", expectedRisk: "read" },
      { kind: "waitFor", selector: "#never-created", state: "detached", expectedRisk: "read" },
    ],
  }));
  check("waitFor가 semantic locator와 사용자 표시 상태를 고수준으로 판정",
    readiness.actions?.length === 8
      && readiness.actions.map((entry) => entry.result?.state).join(",")
        === "attached,hidden,visible,enabled,disabled,editable,stable,detached",
  readiness.actions?.map((entry) => `${entry.result?.state}:${entry.result?.polls}`).join(","));
  const readinessTimeoutResponse = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "waitFor", selector: "#never-visible", state: "visible", timeoutMs: 1, expectedRisk: "read" }],
  });
  const readinessTimeout = toolText(readinessTimeoutResponse);
  check("waitFor timeout이 read-only 재시도 가능 오류로 분리",
    readinessTimeoutResponse.result.isError === true
      && readinessTimeout.code === "BROWSER_AUTOMATION_WAIT_TIMEOUT"
      && readinessTimeout.outcome === "notSent" && readinessTimeout.retryable === true,
  readinessTimeout.code);

  lazyAssetRequests = 0;
  const hydratedResponse = await callTool("browserAct", {
    sessionRef,
    actions: [
      { kind: "hydrateLazy", maxScrolls: 20, settleMs: 50, timeoutMs: 5000, expectedRisk: "externalEffect" },
      { kind: "screenshot", format: "png", fullPage: true, expectedRisk: "read" },
    ],
  });
  const hydrated = toolText(hydratedResponse);
  check("명시적 hydrateLazy가 offscreen asset을 적재하고 원위치에서 full-page capture",
    lazyAssetRequests === 1
      && hydrated.actions?.[0]?.result?.restored === true
      && hydrated.actions?.[0]?.result?.pendingAfter === 0
      && hydrated.actions?.[1]?.result?.fullPage === true
      && hydratedResponse.result.content.some((entry) => entry.type === "image" && entry.mimeType === "image/png"),
  `${hydrated.actions?.[0]?.result?.scrolls || 0} scrolls, ${lazyAssetRequests} requests`);

  const observed = toolText(await callTool("browserObserve", {
    sessionRef,
    expectedRisk: "read",
    maxNodes: 100,
  }));
  const titleLocator = observed.result?.nodes?.find((node) => node.role === "textbox")?.locatorRef;
  const observeMethods = observed.trace?.steps?.[0]?.commands?.map((entry) => entry.method) || [];
  check("browserObserve가 frame별 compact snapshot과 opaque locator를 반환",
    observed.requestCount === observeMethods.length
    && observeMethods.filter((method) => method === "Accessibility.getFullAXTree").length >= 2
    && observeMethods.filter((method) => method === "Page.getFrameTree").length === 2
    && observed.result?.compactBytes * 2 <= observed.result?.rawBytes && !!titleLocator,
  `${observed.requestCount} commands, ${observed.result?.compactBytes}/${observed.result?.rawBytes}`);

  const sameFrameObserved = toolText(await callTool("browserObserve", {
    sessionRef,
    expectedRisk: "read",
    maxNodes: 1000,
  }));
  check("같은 process iframe 본문이 legacy semantic snapshot에 포함",
    sameFrameObserved.result?.nodes?.some((node) => node.name === "Frame action"),
  sameFrameObserved.result?.nodes?.filter((node) => node.name === "Frame action").length);
  const imageNodes = sameFrameObserved.result?.nodes?.filter((node) => node.role === "image") || [];
  const imageUrl = (name) => imageNodes.find((node) => node.name === name)?.url;
  check("legacy snapshot의 image가 브라우저가 고른 주소를 query째 싣고 그림에 무해하지 않은 값을 가림",
    imageUrl("Lazy product asset") === `${targetOrigin}/tests/browser/browserControlLazy.svg`
      && imageUrl("Proxied product thumbnail") === `${targetOrigin}/browserControlThumb`
        + "?src=%22https%3A%2F%2Fimages.test%2Fmain.jpg%22&type=f80_80&token=[redacted]"
      && !sameFrameObserved.result.nodes.some((node) => !["image", "link"].includes(node.role) && node.url)
      && !JSON.stringify(sameFrameObserved.result.nodes).includes("must-redact"),
  imageNodes.map((node) => `${node.name}=${node.url}`).join(" | "));

  const paragraphTextLocator = sameFrameObserved.result?.nodes
    ?.find((node) => node.role === "StaticText" && node.name === "Replace this paragraph")?.locatorRef;
  const paragraphNode = sameFrameObserved.result?.nodes?.find((node) =>
    node.role === "StaticText" && node.name === "Replace this paragraph");
  const editorNode = sameFrameObserved.result?.nodes?.find((node) => node.name === "Article editor");
  check("관찰한 문단의 실제 fill 요소와 글 범위가 편집기 전체와 구별됨",
    paragraphNode?.states?.editable === "richtext" && paragraphNode.states.fillTag === "span"
      && paragraphNode.states.fillScope === "elementContents"
      && paragraphNode.states.fillText === "Replace this paragraph"
      && paragraphNode.states.fillTextStatus === "complete" && paragraphNode.states.fillElements === 0
      && editorNode?.states?.fillTag === "div" && editorNode.states.fillElements > 0
      && editorNode.states.fillText.includes("Keep the next paragraph"), JSON.stringify(paragraphNode?.states));
  const mixedNode = sameFrameObserved.result?.nodes?.find((node) =>
    node.role === "StaticText" && node.name?.trim() === "Left");
  const longNode = sameFrameObserved.result?.nodes?.find((node) =>
    node.role === "StaticText" && node.name?.startsWith("Long range "));
  const fixedNode = sameFrameObserved.result?.nodes?.find((node) => node.name === "Read-only range text");
  check("문단의 다른 글자와 요소까지 실제 바뀔 범위에 포함하고 잘린 글은 구별",
    mixedNode?.states?.fillTag === "p" && mixedNode.states.fillText === "Left middle right"
      && mixedNode.states.fillElements === 1 && mixedNode.states.fillTextStatus === "complete"
      && longNode?.states?.fillText.length === 10000 && longNode.states.fillTextStatus === "truncated"
      && fixedNode && !fixedNode.states?.fillScope, JSON.stringify({ mixed: mixedNode?.states, long: { ...longNode?.states, fillText: longNode?.states?.fillText?.length } }));
  const captionText = "선재도 워킹낚시 ".repeat(120);
  const captionEditor = sameFrameObserved.result?.nodes?.find((node) => node.name === "Caption editor");
  check("편집 칸의 값과 글 범위는 500자를 넘어도 끝까지 읽어 붙여 넣은 글 전체를 견줄 수 있음",
    captionEditor?.states?.fillText.includes(captionText) && captionEditor.states.fillText.trim().endsWith("#끝태그")
      && captionEditor.states.fillTextStatus === "complete"
      && captionEditor.value?.endsWith("#끝태그") && captionEditor.value.length > 1000,
  JSON.stringify({ value: captionEditor?.value?.slice(-40), length: captionEditor?.value?.length,
    status: captionEditor?.states?.fillTextStatus }));
  const frameParagraph = sameFrameObserved.result?.nodes?.find((node) =>
    node.role === "StaticText" && node.name === "Frame paragraph");
  const nativeTitle = sameFrameObserved.result?.nodes?.find((node) => node.role === "textbox" && node.name === "Title");
  const shadowEditor = sameFrameObserved.result?.nodes?.find((node) => node.name === "Shadow range editor");
  check("입력 값과 같은 process 문단 범위를 구분하고 shadow 범위를 단정하지 않음",
    nativeTitle?.states?.fillTag === "input" && nativeTitle.states.fillScope === "value"
      && !Object.hasOwn(nativeTitle.states, "fillText")
      && frameParagraph?.states?.fillTag === "p" && frameParagraph.states.fillText === "Frame paragraph"
      && shadowEditor?.states?.editable === "richtext" && !shadowEditor.states.fillScope,
  JSON.stringify({ native: nativeTitle?.states, frame: frameParagraph?.states, shadow: shadowEditor?.states }));
  check("관찰한 문단 글자에 opaque locator가 있음", !!paragraphTextLocator);
  if (paragraphTextLocator) {
    const paragraphAction = toolText(await callTool("browserAct", {
      sessionRef,
      actions: [
        { kind: "click", locatorRef: paragraphTextLocator, timeoutMs: 1000, expectedRisk: "externalEffect" },
        { kind: "fill", locatorRef: paragraphTextLocator, value: "Updated paragraph", expectedRisk: "externalEffect" },
      ],
    }));
    const paragraphState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
      expression: "window.browserControlFixture.paragraphEditor()", returnByValue: true,
    }, "externalEffect")).result?.result?.value;
    check("문단의 글자 ref를 클릭하고 trusted 입력으로 그 문단만 수정",
      paragraphAction.state === "completed" && paragraphState?.clicked === true
        && paragraphState?.trusted === true && paragraphState?.paragraphs?.[0] === "Updated paragraph",
    JSON.stringify({ code: paragraphAction.code, message: paragraphAction.message, paragraphState }));
    check("글자 ref 편집이 이웃 문단과 그림·영상 링크를 보존",
      paragraphState?.paragraphs?.[1] === "Keep the next paragraph"
        && paragraphState?.picture === "Preserved picture" && paragraphState?.video === "#preserved-video");
    check("trusted 입력으로 inline 요소가 사라져도 적용한 입력을 재시도 오류로 바꾸지 않음",
      paragraphAction.actions?.[1]?.result?.targetDetached === true
        && paragraphAction.actions[1].result.value === null);
    const removedText = toolText(await callTool("browserAct", { sessionRef, actions: [
      { kind: "fill", locatorRef: paragraphTextLocator, value: "Must not replace the editor",
        timeoutMs: 250, expectedRisk: "externalEffect" },
    ] }));
    check("지워진 글자 ref를 편집기 전체로 넓히지 않고 전송 전에 거절",
      removedText.code === "BROWSER_AUTOMATION_STALE_LOCATOR" && removedText.outcome === "notSent"
        && removedText.completed?.length === 0, removedText.code);
  }

  const interactiveObserved = toolText(await callTool("browserObserve", {
    sessionRef,
    expectedRisk: "read",
    mode: "interactive",
    maxNodes: 100,
  }));
  const structuredLocator = interactiveObserved.result?.nodes
    ?.find((node) => node.role === "textbox" && node.name === "Structured code editor")?.locatorRef;
  const interactiveTitleLocator = interactiveObserved.result?.nodes
    ?.find((node) => node.role === "textbox" && node.name?.trim() === "Title")?.locatorRef;
  check("interactive snapshot이 늦게 배치된 control을 bounded 결과에 보존",
    interactiveObserved.result?.mode === "interactive"
      && interactiveObserved.result?.candidateNodes < interactiveObserved.result?.eligibleNodes
      && !!structuredLocator && !!interactiveTitleLocator,
  `${interactiveObserved.result?.candidateNodes}/${interactiveObserved.result?.eligibleNodes}; ${interactiveObserved.result?.nodes
    ?.filter((node) => node.role === "textbox").map((node) => node.name).join(" | ")}`);

  const structuredFill = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "fill", locatorRef: structuredLocator, value: "print(42)", expectedRisk: "externalEffect",
    }],
  }));
  const structuredState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.structuredEditor()", returnByValue: true,
  }, "externalEffect"));
  check("contenteditable fill이 trusted 편집 상태를 갱신",
    structuredFill.actions?.[0]?.result?.inputMode === "trusted"
      && structuredState.result?.result?.value?.draft === "print(42)"
      && structuredState.result.result.value.trusted === true,
  JSON.stringify(structuredState.result?.result?.value));
  const structuredClear = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "fill", locatorRef: structuredLocator, value: "", expectedRisk: "externalEffect" }],
  }));
  const structuredClearedState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.structuredEditor()", returnByValue: true,
  }, "externalEffect"));
  check("contenteditable fill이 빈 문자열도 trusted 상태로 반영",
    structuredClear.actions?.[0]?.result?.inputMode === "trusted"
      && structuredClear.actions[0].result.value === ""
      && structuredClearedState.result?.result?.value?.draft === "",
  JSON.stringify(structuredClearedState.result?.result?.value));

  const highLevel = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [
      { kind: "waitFor", locatorRef: interactiveTitleLocator, state: "editable", expectedRisk: "read" },
      { kind: "fill", locatorRef: interactiveTitleLocator, value: "hello", expectedRisk: "externalEffect" },
      { kind: "select", selector: "#lane", values: ["fast"], expectedRisk: "externalEffect" },
      { kind: "press", locatorRef: interactiveTitleLocator, key: "Enter", expectedRisk: "externalEffect" },
      { kind: "scroll", selector: "#apply", block: "center", expectedRisk: "externalEffect" },
      { kind: "click", selector: "#apply", expectedRisk: "externalEffect" },
      { kind: "waitFor", selector: "#applied", state: "attached", expectedRisk: "read" },
    ],
  }));
  check("browserAct가 locatorRef 대기와 고수준 작업을 MCP 한 호출에서 순서 실행", highLevel.state === "completed"
    && highLevel.actions?.length === 7 && highLevel.actions[6]?.result?.state === "attached",
  `${highLevel.actions?.length} actions`);
  const highLevelState = toolText(await browserCommand(sessionRef, "Runtime.evaluate",
    { expression: "window.browserControlFixture.form()", returnByValue: true }, "externalEffect"));
  check("fill, select, press, scroll, click 결과가 실제 DOM에 반영", highLevelState.result?.result?.value?.applied === "hello:fast:Enter",
    JSON.stringify(highLevelState.result?.result?.value));
  const keyActivations = async () => toolText(await browserCommand(sessionRef, "Runtime.evaluate",
    { expression: "window.browserControlFixture.keyActivations()", returnByValue: true }, "externalEffect")).result?.result?.value;
  toolText(await callTool("browserAct", { sessionRef, actions: [
    { kind: "press", selector: "#enter-activation", key: "Enter", expectedRisk: "externalEffect" },
  ] }));
  const afterEnter = await keyActivations();
  toolText(await callTool("browserAct", { sessionRef, actions: [
    { kind: "press", selector: "#enter-activation", key: "Space", expectedRisk: "externalEffect" },
  ] }));
  check("초점을 둔 native 단추를 Enter와 Space가 사람의 키처럼 trusted click으로 활성화",
    afterEnter === 1 && await keyActivations() === 2, `${afterEnter}`);
  // 글자 키가 글자 번호를 키 번호로 실으면 Chromium이 '.'(Delete), '('(아래 화살표), '#'(End)를 편집 명령으로 읽고
  // 글자를 버린다(소비 저장소의 유튜브 댓글에 dongap.com이 dongapcom으로 들어간 실측).
  const typedText = "세트 dongap.com/tree?set=(fish-73) 50% #1 $2 & 'a' \"b\" ! ·°";
  const typedPresses = [...typedText].map((character) => ({
    kind: "press", key: character === " " ? "Space" : character, expectedRisk: "externalEffect" }));
  toolText(await callTool("browserAct", { sessionRef, actions: [
    { kind: "fill", locatorRef: interactiveTitleLocator, value: "", expectedRisk: "externalEffect" },
  ] }));
  for (let start = 0; start < typedPresses.length; start += 16) {
    toolText(await callTool("browserAct", { sessionRef, actions: typedPresses.slice(start, start + 16) }));
  }
  const typedState = toolText(await browserCommand(sessionRef, "Runtime.evaluate",
    { expression: "window.browserControlFixture.form()", returnByValue: true }, "externalEffect"));
  check("한 글자씩 press한 글이 문장 부호와 한글까지 칸에 그대로 들어감",
    typedState.result?.result?.value?.title === typedText, JSON.stringify(typedState.result?.result?.value?.title));

  const resetActionability = async (kind) => browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `window.browserControlFixture.resetActionability(${JSON.stringify(kind)})`,
    returnByValue: true,
  }, "externalEffect");
  await resetActionability("moving");
  const movingAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "click", locator: { by: "role", value: "button", name: "Moving action" }, timeoutMs: 3000,
      expectedRisk: "externalEffect",
    }],
  }));
  check("role locator가 움직임 종료와 연속 stable poll 뒤 trusted click",
    movingAction.actions?.[0]?.result?.actionability?.polls >= 3 && movingAction.actions[0].result.trusted === true,
  `${movingAction.actions?.[0]?.result?.actionability?.polls} polls`);

  await resetActionability("covered");
  const coveredAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "click", locator: { by: "text", value: "Covered action" }, timeoutMs: 3000,
      expectedRisk: "externalEffect",
    }],
  }));
  check("text locator가 overlay 제거 전까지 hit-target을 기다림",
    coveredAction.actions?.[0]?.result?.actionability?.polls >= 3,
  `${coveredAction.actions?.[0]?.result?.actionability?.polls} polls`);

  await resetActionability("enabled");
  const enabledAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "click", locator: { by: "role", value: "button", name: "Enable later" }, timeoutMs: 3000,
      expectedRisk: "externalEffect",
    }],
  }));
  check("role locator가 disabled 해제 전까지 effect를 보내지 않음",
    enabledAction.actions?.[0]?.result?.actionability?.polls >= 3,
  `${enabledAction.actions?.[0]?.result?.actionability?.polls} polls`);

  const offscreenAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", selector: "#offscreen-action", timeoutMs: 3000,
      expectedRisk: "externalEffect" }],
  }));
  const offscreenState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect"));
  check("partially offscreen target은 viewport 교집합 중심에서 click",
    offscreenAction.actions?.[0]?.result?.point?.x === 10
      && offscreenState.result?.result?.value?.points?.offscreen?.x === 10,
  JSON.stringify({ result: offscreenAction.actions?.[0]?.result?.point,
    event: offscreenState.result?.result?.value?.points?.offscreen }));

  const ancestorHit = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", selector: "#ancestor-hit-action", timeoutMs: 250,
      expectedRisk: "externalEffect" }],
  });
  const ancestorState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect"));
  check("target ancestor만 hit인 경우 pointer action을 보내지 않음",
    ancestorHit.result.isError === true
      && toolText(ancestorHit).code === "BROWSER_AUTOMATION_ACTIONABILITY_TIMEOUT"
      && ancestorState.result?.result?.value?.counts?.ancestor === 0,
  JSON.stringify(toolText(ancestorHit)));

  const semanticActions = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [
      { kind: "fill", locator: { by: "label", value: "Work email" }, value: "agent@example.test", expectedRisk: "externalEffect" },
      { kind: "click", locator: { by: "testId", value: "shadow-action" }, expectedRisk: "externalEffect" },
      { kind: "click", locator: { by: "role", value: "button", name: "Frame action" }, expectedRisk: "externalEffect" },
      { kind: "click", locator: {
        by: "role", value: "button", name: "Frame action", frame: [{ by: "name", value: "semantic-frame" }],
      }, expectedRisk: "externalEffect" },
    ],
  }));
  const semanticState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect"));
  check("label, testId, open Shadow DOM, same-origin frame locator가 실제 target에 적용",
    semanticActions.actions?.length === 4 && semanticState.result?.result?.value?.email === "agent@example.test"
      && semanticState.result.result.value.counts.shadow === 1 && semanticState.result.result.value.counts.frame === 2
      && semanticState.result.result.value.trusted.shadow === true && semanticState.result.result.value.trusted.frame === true,
  JSON.stringify(semanticState.result?.result?.value));

  // The frame hit test runs in document coordinates. A scrolled parent page must not move it off the frame.
  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `(() => {
      document.getElementById("semantic-frame").style.marginTop = "900px";
      window.scrollTo(0, 900);
      return window.scrollY;
    })()`,
    returnByValue: true,
  }, "externalEffect");
  const scrolledFrameAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", locator: { by: "role", value: "button", name: "Frame action",
      frame: [{ by: "name", value: "semantic-frame" }] }, timeoutMs: 2000, expectedRisk: "externalEffect" }],
  }));
  const scrolledFrameState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect"));
  check("바깥 화면을 내린 뒤에도 frame 안 단추에 trusted click을 보냄",
    scrolledFrameAction.actions?.[0]?.result?.trusted === true
      && scrolledFrameState.result?.result?.value?.counts?.frame === 3,
  JSON.stringify({ action: scrolledFrameAction.actions?.[0]?.result || scrolledFrameAction,
    count: scrolledFrameState.result?.result?.value?.counts?.frame ?? null }));
  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.scrollTo(0, 0)", returnByValue: true,
  }, "externalEffect");
  const belowFoldFrameAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", locator: { by: "role", value: "button", name: "Frame action",
      frame: [{ by: "name", value: "semantic-frame" }] }, timeoutMs: 2000, expectedRisk: "externalEffect" }],
  }));
  const belowFoldFrameState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "({ state: window.browserControlFixture.actionability(), scrollY: window.scrollY })", returnByValue: true,
  }, "externalEffect"));
  check("바깥 화면 아래에 있는 frame 안 단추는 화면 안으로 내린 뒤 trusted click을 보냄",
    belowFoldFrameAction.actions?.[0]?.result?.trusted === true
      && belowFoldFrameState.result?.result?.value?.state?.counts?.frame === 4
      && belowFoldFrameState.result?.result?.value?.scrollY > 0,
  JSON.stringify({ action: belowFoldFrameAction.actions?.[0]?.result || belowFoldFrameAction,
    value: belowFoldFrameState.result?.result?.value ?? null }));
  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `(() => {
      document.getElementById("semantic-frame").style.marginTop = "";
      window.scrollTo(0, 0);
    })()`,
    returnByValue: true,
  }, "externalEffect");

  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `(() => {
      const frame = document.getElementById("semantic-frame");
      const rect = frame.getBoundingClientRect();
      const overlay = document.createElement("div");
      overlay.id = "frame-action-overlay";
      Object.assign(overlay.style, { position: "fixed", left: rect.left + "px", top: rect.top + "px",
        width: rect.width + "px", height: rect.height + "px", zIndex: "9999", background: "transparent" });
      document.body.append(overlay);
    })()`,
    returnByValue: true,
  }, "externalEffect");
  const frameOverlayAction = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", locator: { by: "role", value: "button", name: "Frame action",
      frame: [{ by: "name", value: "semantic-frame" }] }, timeoutMs: 250, expectedRisk: "externalEffect" }],
  });
  const frameOverlayState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect"));
  check("parent document overlay가 frame target의 actionability를 차단",
    frameOverlayAction.result.isError === true
      && toolText(frameOverlayAction).code === "BROWSER_AUTOMATION_ACTIONABILITY_TIMEOUT"
      && frameOverlayState.result?.result?.value?.counts?.frame === 4,
  JSON.stringify(toolText(frameOverlayAction)));
  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "document.getElementById('frame-action-overlay')?.remove()", returnByValue: true,
  }, "externalEffect");

  const frameObserved = toolText(await callTool("browserObserve", {
    sessionRef, expectedRisk: "read", maxNodes: 1000,
  }));
  const frameLocator = frameObserved.result?.nodes?.find((node) =>
    node.role === "StaticText" && node.name === "Frame action")?.locatorRef;
  const frameClicked = frameLocator ? toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", locatorRef: frameLocator, expectedRisk: "externalEffect" }],
  })) : null;
  const frameClickedState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect"));
  check("frame snapshot의 글자 locator가 같은 frame의 trusted click을 보냄",
    frameClicked?.actions?.[0]?.result?.trusted === true
      && frameClickedState.result?.result?.value?.counts?.frame === 5,
  JSON.stringify({ action: frameClicked?.actions?.[0]?.result || null,
    count: frameClickedState.result?.result?.value?.counts?.frame || null }));
  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `new Promise((resolve) => {
      const frame = document.getElementById('semantic-frame');
      frame.onload = () => resolve(true);
      frame.srcdoc = '<button>replaced-frame</button>';
    })`, awaitPromise: true, returnByValue: true,
  }, "externalEffect");
  const staleFrameAction = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", locatorRef: frameLocator, expectedRisk: "externalEffect" }],
  });
  check("iframe 이동 뒤 옛 locator는 effect 전 stale 거절",
    staleFrameAction.result.isError === true
      && toolText(staleFrameAction).code === "BROWSER_AUTOMATION_STALE_LOCATOR",
  JSON.stringify(toolText(staleFrameAction)));

  receiverRequests = 0;
  receiverBody = null;
  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `document.getElementById('cross-origin-frame').src = ${JSON.stringify(crossFrameUrl)}`,
    returnByValue: true,
  }, "externalEffect");
  const crossFrameAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "click",
      locator: {
        by: "role",
        value: "button",
        name: "Cross frame action",
        frame: [{ by: "url", value: crossFrameUrl }],
      },
      timeoutMs: 5000,
      expectedRisk: "externalEffect",
    }],
  }));
  const crossFrameDeadline = Date.now() + 5000;
  while (Date.now() < crossFrameDeadline && receiverBody?.marker !== "cross-frame") await delay(25);
  check("허용된 cross-origin frame을 isolated world에서 찾고 trusted click",
    crossFrameAction.actions?.[0]?.result?.trusted === true
      && receiverRequests === 1 && receiverBody?.marker === "cross-frame" && receiverBody?.payload?.trusted === true,
  `${receiverRequests} request, ${JSON.stringify({
    actionability: crossFrameAction.actionability || null,
    commands: crossFrameAction.trace?.steps?.[0]?.commands?.map((command) => command.method) || [],
  })}`);

  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `new Promise((resolve) => {
      const frame = document.getElementById('cross-origin-frame');
      frame.onload = () => resolve(true);
      frame.src = ${JSON.stringify(oopifFrameUrl)};
    })`, awaitPromise: true, returnByValue: true,
  }, "externalEffect");
  const oopifObserved = toolText(await callTool("browserObserve", {
    sessionRef, expectedRisk: "read", maxNodes: 1000,
  }));
  const oopifLocator = oopifObserved.result?.nodes?.find((node) => node.role === "StaticText"
    && node.name === "Cross frame action")?.locatorRef;
  check("별도 process의 허용된 iframe 본문을 관찰",
    oopifObserved.result?.framesComplete === true
      && !!oopifLocator,
  JSON.stringify({ complete: oopifObserved.result?.framesComplete,
    names: oopifObserved.result?.nodes?.map((node) => node.name).filter(Boolean).slice(-8) }));
  receiverRequests = 0;
  receiverBody = null;
  const oopifClick = oopifLocator ? toolText(await callTool("browserAct", {
    sessionRef, actions: [{ kind: "click", locatorRef: oopifLocator, expectedRisk: "externalEffect" }],
  })) : null;
  const oopifDeadline = Date.now() + 5000;
  while (Date.now() < oopifDeadline && receiverBody?.marker !== "cross-frame") await delay(25);
  check("별도 process iframe의 opaque locator가 trusted click을 보냄",
    oopifClick?.actions?.[0]?.result?.trusted === true && receiverRequests === 1
      && receiverBody?.payload?.trusted === true,
  JSON.stringify({ action: oopifClick?.actions?.[0]?.result || oopifClick, receiverBody }));

  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `new Promise((resolve) => {
      const frame = document.getElementById('cross-origin-frame');
      frame.onload = () => resolve(true);
      frame.src = ${JSON.stringify(deniedFrameUrl)};
    })`, awaitPromise: true, returnByValue: true,
  }, "externalEffect");
  const beforeStaleClick = receiverRequests;
  const staleOopifClick = await callTool("browserAct", {
    sessionRef, actions: [{ kind: "click", locatorRef: oopifLocator, expectedRisk: "externalEffect" }],
  });
  check("별도 process iframe 이동 뒤 옛 locator는 effect 전 거절",
    staleOopifClick.result.isError === true
      && toolText(staleOopifClick).code === "BROWSER_AUTOMATION_STALE_LOCATOR"
      && receiverRequests === beforeStaleClick,
  JSON.stringify({ code: toolText(staleOopifClick).code, requests: receiverRequests }));
  const deniedFrameObserved = toolText(await callTool("browserObserve", {
    sessionRef, expectedRisk: "read", maxNodes: 1000,
  }));
  check("권한 밖 iframe의 본문은 legacy snapshot에 포함되지 않음",
    deniedFrameObserved.result?.framesComplete === false
      && !deniedFrameObserved.result?.nodes?.some((node) => node.name?.includes("denied-secret-marker")),
  JSON.stringify({ complete: deniedFrameObserved.result?.framesComplete,
    nodes: deniedFrameObserved.result?.nodes?.length }));

  const controlActions = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [
      { kind: "hover", locator: { by: "testId", value: "hover-action" }, expectedRisk: "externalEffect" },
      { kind: "focus", locator: { by: "label", value: "Work email" }, expectedRisk: "externalEffect" },
      { kind: "check", locator: { by: "role", value: "checkbox", name: "Receive updates" }, expectedRisk: "externalEffect" },
      { kind: "uncheck", locator: { by: "role", value: "checkbox", name: "Receive updates" }, expectedRisk: "externalEffect" },
      { kind: "upload", locator: { by: "testId", value: "upload-field" }, files: [join(ROOT, "LICENSE")], expectedRisk: "externalEffect" },
      { kind: "upload", selector: "#hidden-upload-action", files: [join(ROOT, "LICENSE")], expectedRisk: "externalEffect" },
    ],
  }));
  const controlState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect"));
  check("hover, focus, check, uncheck, upload가 trusted input과 filesystem guard 아래 동작(숨은 파일 칸 포함)",
    controlActions.actions?.length === 6 && controlState.result?.result?.value?.counts.hover === 1
      && controlState.result.result.value.trusted.hover === true
      && controlActions.actions[1]?.result?.focused === true
      && controlState.result.result.value.counts.check === 2
      && controlState.result.result.value.trusted.check === true
      && controlState.result.result.value.checked === false
      && controlState.result.result.value.files?.[0] === "LICENSE"
      && controlState.result.result.value.hiddenFiles?.[0] === "LICENSE",
  JSON.stringify(controlState.result?.result?.value));
  const uploaded = controlActions.actions?.[4]?.result;
  check("upload 결과는 페이지가 받은 파일(이름·크기)과 그때 페이지가 보였는지를 돌려줌",
    uploaded?.files?.[0]?.name === "LICENSE" && uploaded.files[0].size > 0 && uploaded.visibility === "visible",
  JSON.stringify(uploaded));
  const drawnCheck = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "check", locator: { by: "role", value: "checkbox", name: "Accept drawn terms" }, timeoutMs: 2000,
      expectedRisk: "externalEffect" }],
  });
  const transparentCover = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", selector: "#readiness-hidden", timeoutMs: 300, expectedRisk: "externalEffect" }],
  });
  const drawnState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect")).result?.result?.value;
  check("그린 모양 위에 투명하게 덮은 체크 칸(Material)은 사람처럼 누르고, 포인터가 도달하지 않는 투명 덮개는 누르지 않음",
    drawnCheck.result.isError !== true && drawnState?.counts.drawnCheck === 1
      && drawnState.trusted.drawnCheck === true && drawnState.drawnChecked === true
      && transparentCover.result.isError === true
      && toolText(transparentCover).code === "BROWSER_AUTOMATION_ACTIONABILITY_TIMEOUT",
  JSON.stringify({ drawn: toolText(drawnCheck).code || "ok", cover: toolText(transparentCover).code,
    counts: drawnState?.counts }));
  const coveredItem = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", locator: { by: "role", value: "button", name: "Place 1" }, timeoutMs: 300,
      expectedRisk: "externalEffect" }],
  });
  const hiddenItem = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", locator: { by: "role", value: "button", name: "Place 7" }, timeoutMs: 2000,
      expectedRisk: "externalEffect" }],
  });
  const listState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect")).result?.result?.value;
  check("자체 스크롤이 있는 목록의 보이지 않는 항목은 목록을 스크롤해 누르고, 다른 요소가 덮은 항목은 스크롤하지 않고 거절함",
    hiddenItem.result.isError !== true && listState?.counts.scrollList === 1
      && listState.trusted.scrollList === true && coveredItem.result.isError === true
      && toolText(coveredItem).code === "BROWSER_AUTOMATION_ACTIONABILITY_TIMEOUT"
      && toolText(coveredItem).outcome === "notSent",
  JSON.stringify({ hidden: toolText(hiddenItem).code || "ok", message: toolText(hiddenItem).message,
    covered: toolText(coveredItem), counts: listState?.counts }));

  const dialogAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "click",
      locator: { by: "role", value: "button", name: "Confirm action" },
      dialog: { decision: "dismiss" },
      timeoutMs: 3000,
      expectedRisk: "externalEffect",
    }],
  }));
  const dialogState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect"));
  check("명시적 dialog decision이 click command deadlock 없이 적용",
    dialogAction.actions?.[0]?.result?.dialog?.type === "confirm"
      && dialogAction.actions[0].result.dialog.decision === "dismiss"
      && dialogState.result?.result?.value?.dialogDecision === "dismissed",
  JSON.stringify(dialogAction.actions?.[0]?.result?.dialog));

  const downloadAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "click",
      locator: { by: "role", value: "button", name: "Download action" },
      download: true,
      timeoutMs: 5000,
      expectedRisk: "externalEffect",
    }],
  }));
  const downloadArtifact = downloadAction.actions?.[0]?.result?.download;
  const downloaded = downloadArtifact?.artifactRef ? await readArtifact(downloadArtifact.artifactRef, 7) : null;
  check("선언된 download가 controlled profile에서 bounded artifact로 회수",
    downloadArtifact?.suggestedFilename === "browser-control.txt"
      && downloadArtifact?.sourceUrl === "[redacted-url]"
      && Buffer.from(downloadArtifact?.dataBase64 || "", "base64").toString("utf8") === "bounded browser download"
      && downloaded?.bytes.toString("utf8") === "bounded browser download"
      && downloaded?.descriptor.sha256 === downloadArtifact?.sha256
      && /^[a-f0-9]{64}$/.test(downloadArtifact?.sha256 || ""),
  `${downloadArtifact?.byteLength || 0} bytes`);

  const dragAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "drag",
      locator: { by: "testId", value: "drag-source" },
      to: { by: "testId", value: "drop-target" },
      timeoutMs: 3000,
      expectedRisk: "externalEffect",
    }],
  }));
  const dragState = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.actionability()", returnByValue: true,
  }, "externalEffect"));
  check("drag가 source와 destination actionability 뒤 trusted pointer sequence로 적용",
    dragAction.actions?.[0]?.result?.trusted === true
      && dragAction.actions[0].result.destinationActionability?.polls >= 3
      && dragState.result?.result?.value?.counts.drag === 1
      && dragState.result.result.value.trusted.drag === true,
  JSON.stringify(dragState.result?.result?.value));

  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: `document.getElementById('popup-action').dataset.url = ${JSON.stringify(`${crossFrameUrl}?popup=1`)};
      document.getElementById('denied-popup-action').dataset.url = ${JSON.stringify(`${deniedUrl}?popup=denied`)}`,
    returnByValue: true,
  }, "externalEffect");
  const popupAction = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "click", locator: { by: "role", value: "button", name: "Open allowed popup" },
      popup: true, timeoutMs: 5000, expectedRisk: "externalEffect",
    }],
  }));
  const popupRef = popupAction.actions?.[0]?.result?.popup;
  const popupSession = popupRef?.targetRef
    ? toolText(await callTool("browserAttach", { targetRef: popupRef.targetRef }))
    : null;
  const popupObserved = popupSession
    ? toolText(await callTool("browserObserve", { sessionRef: popupSession, expectedRisk: "read", maxNodes: 20 }))
    : null;
  if (popupSession) await callTool("browserDetach", { sessionRef: popupSession });
  check("허용 popup이 opaque target으로 승격되고 attach 뒤 origin을 재검사",
    popupRef?.targetRef?.startsWith("target:") && popupRef.url === `${crossFrameUrl}?popup=1`
      && popupObserved?.result?.url === `${crossFrameUrl}?popup=1`
      && !JSON.stringify(popupAction).includes("targetId"),
  popupRef?.url || "missing");

  const deniedPopupResponse = await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "click", locator: { by: "role", value: "button", name: "Open denied popup" },
      popup: true, timeoutMs: 5000, expectedRisk: "externalEffect",
    }],
  });
  const deniedPopup = toolText(deniedPopupResponse);
  const targetsAfterDeniedPopup = toolText(await callTool("browserListTargets"));
  check("권한 밖 popup은 닫히고 applied 실패로 남음",
    deniedPopupResponse.result.isError === true
      && deniedPopup.code === "BROWSER_CONTROL_PERMISSION_DENIED" && deniedPopup.outcome === "applied"
      && !targetsAfterDeniedPopup.some((target) => target.url.startsWith(deniedOrigin)),
  deniedPopup.code);

  const stateActions = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [
      { kind: "cookieSet", name: "browser-session", value: "browser-cookie-secret", httpOnly: true, sameSite: "Lax", expectedRisk: "externalEffect" },
      { kind: "cookiesGet", expectedRisk: "read" },
      { kind: "cookieDelete", name: "browser-session", expectedRisk: "externalEffect" },
      { kind: "cookiesGet", expectedRisk: "read" },
      { kind: "storageSet", area: "local", key: "browser-mode", value: "ready", expectedRisk: "externalEffect" },
      { kind: "storageGet", area: "local", expectedRisk: "read" },
      { kind: "storageRemove", area: "local", key: "browser-mode", expectedRisk: "externalEffect" },
      { kind: "storageSet", area: "session", key: "temporary", value: "remove-me", expectedRisk: "externalEffect" },
      { kind: "storageClear", area: "session", expectedRisk: "externalEffect" },
    ],
  }));
  const cookieReads = stateActions.actions?.filter((action) => action.kind === "cookiesGet") || [];
  const storageRead = stateActions.actions?.find((action) => action.kind === "storageGet");
  const stateAfter = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "({local: localStorage.getItem('browser-mode'), session: sessionStorage.getItem('temporary')})",
    returnByValue: true,
  }, "externalEffect"));
  check("cookie metadata와 Web Storage action이 bounded destination 계약으로 동작",
    cookieReads[0]?.result?.cookies?.some((cookie) => cookie.name === "browser-session")
      && cookieReads[1]?.result?.cookies?.every((cookie) => cookie.name !== "browser-session")
      && storageRead?.result?.entries?.some((entry) => entry.key === "browser-mode" && entry.value === "ready")
      && stateAfter.result?.result?.value?.local === null && stateAfter.result.result.value.session === null
      && !JSON.stringify(stateActions).includes("browser-cookie-secret"),
  `${cookieReads.length} cookie reads`);

  const strictDuplicate = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "waitFor", locator: { by: "text", value: "Strict duplicate" }, state: "visible", expectedRisk: "read" }],
  });
  const strictDuplicatePayload = toolText(strictDuplicate);
  check("waitFor semantic locator가 둘 이상이면 read 단계에서 strict 거부",
    strictDuplicate.result.isError === true && strictDuplicatePayload.code === "BROWSER_AUTOMATION_STRICT_LOCATOR"
      && strictDuplicatePayload.outcome === "notSent",
  strictDuplicatePayload.code);

  const artifactReadyResponse = await callTool("browserObserve", {
    sessionRef,
    expectedRisk: "read",
    maxNodes: 100,
    includeScreenshot: true,
    includeConsole: true,
    includeNetwork: true,
    maxEvents: 20,
  });
  const artifactReady = toolText(artifactReadyResponse);
  check("bounded screenshot와 trace schema가 semantic observation에 결합",
    artifactReady.result?.screenshot?.mimeType === "image/png"
      && artifactReady.result.screenshot.byteLength > 0
      && artifactReady.result.screenshot.artifactRef?.startsWith("artifact:")
      && artifactReadyResponse.result.content.some((entry) => entry.type === "image" && entry.mimeType === "image/png")
      && !artifactReadyResponse.result.content[0].text.includes("dataBase64")
      && artifactReady.trace?.schemaVersion === "1"
      && artifactReady.trace.steps?.[0]?.commands.some((command) => command.method === "Page.captureScreenshot"),
  `${artifactReady.result?.screenshot?.byteLength || 0} bytes`);
  const observationArtifact = await readArtifact(artifactReady.result.screenshot.artifactRef, 1024);
  check("screenshot artifact를 bounded chunk로 재조립하고 digest 검증",
    observationArtifact.bytes.byteLength === artifactReady.result.screenshot.byteLength
      && createHash("sha256").update(observationArtifact.bytes).digest("hex") === artifactReady.result.screenshot.sha256
      && observationArtifact.bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  `${observationArtifact.bytes.byteLength} bytes`);
  const screenshotPipeline = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [
      { kind: "screenshot", format: "png", expectedRisk: "read" },
      { kind: "screenshot", format: "jpeg", quality: 75, fullPage: true, expectedRisk: "read" },
      { kind: "screenshot", format: "webp", quality: 70,
        clip: { x: 0, y: 0, width: 320, height: 180 }, expectedRisk: "read" },
    ],
  }));
  const screenshotDescriptors = screenshotPipeline.actions.map((action) => action.result);
  const screenshotBytes = await Promise.all(screenshotDescriptors.map((artifact) => readArtifact(artifact.artifactRef)));
  check("ordered screenshot action이 PNG, JPEG, WebP와 viewport, full-page, clip을 보존",
    screenshotPipeline.actions.map((action) => action.kind).join(",") === "screenshot,screenshot,screenshot"
      && screenshotDescriptors.map((artifact) => artifact.format).join(",") === "png,jpeg,webp"
      && screenshotDescriptors[1].fullPage === true
      && screenshotDescriptors[2].cssWidth === 320 && screenshotDescriptors[2].cssHeight === 180
      && screenshotBytes[0].bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      && screenshotBytes[1].bytes[0] === 0xff && screenshotBytes[1].bytes[1] === 0xd8
      && screenshotBytes[2].bytes.subarray(0, 4).toString("ascii") === "RIFF"
      && screenshotBytes[2].bytes.subarray(8, 12).toString("ascii") === "WEBP",
  screenshotDescriptors.map((artifact) => `${artifact.format}:${artifact.byteLength}`).join(", "));
  const deletedArtifact = toolText(await callTool("browserArtifactDelete", {
    artifactRef: artifactReady.result.screenshot.artifactRef,
  }));
  const staleArtifact = await callTool("browserArtifactRead", {
    artifactRef: artifactReady.result.screenshot.artifactRef,
  });
  check("artifact 명시 삭제 뒤 opaque ref가 즉시 stale",
    deletedArtifact.deleted === true && staleArtifact.result.isError === true
      && toolText(staleArtifact).code === "BROWSER_AUTOMATION_ARTIFACT_NOT_FOUND");
  receiverRequests = 0;
  receiverBody = null;
  await browserCommand(sessionRef, "Runtime.evaluate", {
    expression: "window.browserControlFixture.observeArtifacts()", awaitPromise: true, returnByValue: true,
  }, "externalEffect");
  const artifactEvents = toolText(await callTool("browserObserve", {
    sessionRef,
    expectedRisk: "read",
    maxNodes: 100,
    includeConsole: true,
    includeNetwork: true,
    maxEvents: 20,
  }));
  const artifactText = JSON.stringify(artifactEvents.result);
  check("console과 network artifact가 query와 secret을 redaction",
    artifactEvents.result?.console?.some((event) => event.args?.includes("token=[redacted]"))
      && artifactEvents.result?.network?.some((event) => event.url === `${targetOrigin}/browserControlReceiver`)
      && !artifactText.includes("must-redact") && !artifactText.includes("?token="),
  `${artifactEvents.result?.console?.length || 0} console, ${artifactEvents.result?.network?.length || 0} network`);

  const missingHighLevelTarget = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "click", selector: "#missing", timeoutMs: 1, expectedRisk: "externalEffect" }],
  });
  const missingHighLevelPayload = toolText(missingHighLevelTarget);
  check("없는 target이 effect 전 actionability 실패로 분리됨",
    missingHighLevelTarget.result.isError === true
      && missingHighLevelPayload.code === "BROWSER_AUTOMATION_ACTIONABILITY_TIMEOUT"
      && missingHighLevelPayload.outcome === "notSent"
      && missingHighLevelPayload.failedActionIndex === 0,
  missingHighLevelPayload.code);

  await browserCommand(sessionRef, "Page.navigate", { url: `${targetUrl}?raw-same-origin=1` }, "externalEffect");
  await delay(250);
  const staleLocatorUse = await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "waitFor", locatorRef: titleLocator, state: "attached", expectedRisk: "read" }],
  });
  const staleLocatorPayload = toolText(staleLocatorUse);
  check("raw same-origin navigation 뒤 waitFor locatorRef는 stale로 무효화",
    staleLocatorUse.result.isError === true
      && staleLocatorPayload.code === "BROWSER_AUTOMATION_STALE_LOCATOR"
      && staleLocatorPayload.outcome === "notSent",
  staleLocatorPayload.code);

  const navigated = toolText(await callTool("browserAct", {
    sessionRef,
    actions: [{ kind: "navigate", url: `${targetUrl}#high-level`, waitUntil: "load", timeoutMs: 5000, expectedRisk: "externalEffect" }],
  }));
  check("고수준 navigate가 final origin을 재검사하고 load state까지 대기",
    navigated.actions?.[0]?.state === "applied"
      && navigated.actions[0].result?.waitUntil === "load"
      && navigated.actions[0].result?.readyState === "complete"
      && navigated.actions[0].result?.finalOrigin === targetOrigin,
  JSON.stringify(navigated.actions?.[0]?.result));
  await delay(250);

  const health = await fetch(targetOrigin + "/browserControlReceiver", { method: "POST", body: JSON.stringify({ marker: "health" }) });
  check("controlled receiver 대조군 도달", health.status === 204);
  receiverRequests = 0;
  receiverBody = null;
  await callTool("pythonRun", { code: `import js\njs.fetch(${JSON.stringify(targetOrigin + "/browserControlReceiver?marker=python-exfil")})` });
  await delay(250);
  check("browser broker opt-in 뒤에도 Python CSP 외부 전송 0", receiverRequests === 0, `${receiverRequests} requests`);

  await callTool("pythonRun", { code: "prepared = {'value': 41}" });
  const checkpoint = toolText(await callTool("checkpointSave"));
  check("Python checkpoint 준비", Number.isInteger(checkpoint.index) && checkpoint.index >= 0, checkpoint.index);

  const browserEffect = toolText(await browserCommand(sessionRef, "Runtime.evaluate", {
      expression: "window.browserControlFixture.increment(); window.browserControlFixture.send('mcp-browser')",
      awaitPromise: true,
      returnByValue: true,
    }, "externalEffect"));
  check("browser external effect는 applied로 반환", browserEffect.state === "applied" && browserEffect.risk === "externalEffect", browserEffect.state);
  await callTool("pythonRun", { code: "prepared['value'] = 999\ndirty = True" });
  await callTool("checkpointRestore", { index: checkpoint.index });
  const pythonAfter = toolText(await callTool("pythonRun", { code: "(prepared['value'], 'dirty' in globals())" }));
  check("checkpointRestore가 Python 상태를 복원", pythonAfter.value === "(41, False)", pythonAfter.value);

  const browserAfter = toolText(await browserCommand(sessionRef, "Runtime.evaluate",
    { expression: "window.browserControlFixture.read()", returnByValue: true }, "externalEffect"));
  check("checkpointRestore 뒤 browser mutation은 남음", browserAfter.result?.result?.value?.count === 1, JSON.stringify(browserAfter.result?.result?.value));
  check("checkpointRestore 뒤 receiver effect도 정확히 한 번 남음",
    receiverRequests === 1 && receiverBody?.marker === "mcp-browser" && receiverBody?.payload?.count === 1,
    `${receiverRequests} request, ${JSON.stringify(receiverBody)}`);

  const riskMismatch = await browserCommand(sessionRef, "Runtime.evaluate",
    { expression: "window.browserControlFixture.increment()", returnByValue: true }, "read");
  check("호출자가 Runtime.evaluate 위험도를 read로 낮추면 전송 전 거부",
    riskMismatch.result.isError === true && toolText(riskMismatch).code === "BROWSER_CONTROL_PERMISSION_DENIED"
      && toolText(riskMismatch).outcome === "notSent");
  const missingRisk = await callTool("browserCommand", {
    sessionRef,
    method: "Runtime.evaluate",
    params: { expression: "window.browserControlFixture.increment()" },
  });
  check("expectedRisk를 생략한 MCP 명령도 전송 전 거부",
    missingRisk.result.isError === true && toolText(missingRisk).code === "BROWSER_CONTROL_PERMISSION_DENIED"
      && toolText(missingRisk).outcome === "notSent");
  const afterMismatch = toolText(await browserCommand(sessionRef, "Runtime.evaluate",
    { expression: "window.browserControlFixture.read()", returnByValue: true }, "externalEffect"));
  check("위험도 불일치 명령은 DOM effect 0", afterMismatch.result?.result?.value?.count === 1,
    afterMismatch.result?.result?.value?.count);

  receiverRequests = 0;
  receiverBody = null;
  const cancellablePipeline = beginRequest("tools/call", {
    name: "browserAct",
    arguments: {
      sessionRef,
      actions: [
        { kind: "click", selector: "#signal", expectedRisk: "externalEffect" },
        { kind: "waitFor", selector: "#never-created", timeoutMs: 30000, expectedRisk: "read" },
      ],
    },
  });
  const pipelineDeadline = Date.now() + Math.min(TIMEOUT_MS, 30000);
  while (Date.now() < pipelineDeadline && receiverBody?.marker !== "high-level-cancel") await delay(25);
  check("고수준 pipeline 첫 external action이 실제 한 번 적용", receiverRequests === 1
    && receiverBody?.marker === "high-level-cancel", `${receiverRequests} request`);
  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: cancellablePipeline.id, reason: "browser pipeline gate cancellation" },
  }) + "\n");
  const pipelineCancelled = await cancellablePipeline.response;
  const pipelineCancelledPayload = toolText(pipelineCancelled);
  const cancelledAtClick = pipelineCancelledPayload.outcome === "outcomeUnknown"
    && pipelineCancelledPayload.failedActionIndex === 0 && pipelineCancelledPayload.completed?.length === 0;
  // 두 번째 read poll은 cancel이 transport send 전이면 notSent, send 뒤면 outcomeUnknown이다.
  // 어느 쪽이든 이미 완료한 click 하나만 prefix에 남고 effect는 다시 보내지 않는다.
  const cancelledAfterClick = ["notSent", "outcomeUnknown"].includes(pipelineCancelledPayload.outcome)
    && pipelineCancelledPayload.failedActionIndex === 1 && pipelineCancelledPayload.completed?.length === 1
    && pipelineCancelledPayload.completed[0]?.kind === "click";
  check("pipeline 취소가 실제 command 응답 경계의 completed prefix를 보존", pipelineCancelled.result.isError === true
    && pipelineCancelledPayload.code === "BROWSER_CONTROL_COMMAND_CANCELLED"
    && (cancelledAtClick || cancelledAfterClick),
  `${pipelineCancelledPayload.completed?.length} completed`);
  await delay(250);
  check("취소된 고수준 pipeline external effect는 재시도하지 않음", receiverRequests === 1, `${receiverRequests} requests`);

  const deniedMethod = await browserCommand(sessionRef, "Network.getCookies", {}, "read");
  const deniedPayload = toolText(deniedMethod);
  check("method allowlist 밖 명령은 tool isError", deniedMethod.result.isError === true && deniedPayload.code === "BROWSER_CONTROL_PERMISSION_DENIED" && deniedPayload.outcome === "notSent", deniedPayload.code);

  receiverRequests = 0;
  receiverBody = null;
  const cancellable = beginRequest("tools/call", {
    name: "browserCommand",
    arguments: {
      sessionRef,
      method: "Runtime.evaluate",
      expectedRisk: "externalEffect",
      params: {
        expression: `fetch('/browserControlReceiver?marker=cancelled', {method:'POST', body:JSON.stringify({marker:'cancelled'})}).then(() => new Promise(() => {}))`,
        awaitPromise: true,
      },
    },
  });
  const cancellableResponse = cancellable.response.then(
    (message) => ({ message, error: null }),
    (error) => ({ message: null, error }),
  );
  const cancelDeadline = Date.now() + Math.min(TIMEOUT_MS, 30000);
  while (Date.now() < cancelDeadline && receiverBody?.marker !== "cancelled") await delay(25);
  check("취소 대상 명령이 실제 전송됨", receiverRequests === 1 && receiverBody?.marker === "cancelled", `${receiverRequests} request`);
  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: cancellable.id, reason: "browser-control gate cancellation" },
  }) + "\n");
  const cancelledOutcome = await cancellableResponse;
  if (cancelledOutcome.error) throw cancelledOutcome.error;
  const cancelled = cancelledOutcome.message;
  const cancelledPayload = toolText(cancelled);
  check("전송 뒤 MCP cancellation은 outcomeUnknown이고 자동 재시도하지 않음",
    cancelled.result.isError === true && cancelledPayload.code === "BROWSER_CONTROL_COMMAND_CANCELLED"
      && cancelledPayload.outcome === "outcomeUnknown" && cancelledPayload.retryable === false,
    cancelledPayload.code);
  await delay(250);
  check("취소된 external command receiver 요청은 정확히 1회", receiverRequests === 1, `${receiverRequests} requests`);

  const deniedNavigate = await browserCommand(sessionRef, "Page.navigate", { url: deniedUrl }, "externalEffect");
  check("raw Page.navigate도 destination origin을 전송 전에 검사", deniedNavigate.result.isError === true
    && toolText(deniedNavigate).code === "BROWSER_CONTROL_PERMISSION_DENIED"
    && toolText(deniedNavigate).outcome === "notSent");
  const redirectedNavigateResponse = await callTool("browserAct", {
    sessionRef,
    actions: [{
      kind: "navigate", url: `${targetOrigin}/browserControlRedirect`, waitUntil: "load",
      timeoutMs: 5000, expectedRisk: "externalEffect",
    }],
  });
  const redirectedNavigate = toolText(redirectedNavigateResponse);
  check("허용 URL의 권한 밖 redirect는 도착 origin을 알리는 post-send applied 보류",
    redirectedNavigateResponse.result.isError === true
      && redirectedNavigate.code === "BROWSER_CONTROL_SURFACE_HELD" && redirectedNavigate.outcome === "applied"
      && redirectedNavigate.origin === deniedOrigin
      && redirectedNavigate.trace?.steps?.[0]?.commands?.[0]?.method === "Page.navigate",
  `${redirectedNavigate.code} ${redirectedNavigate.origin}`);
  const originSwap = await browserCommand(sessionRef, "DOM.getDocument", {}, "read");
  const originPayload = toolText(originSwap);
  check("redirect 뒤 session은 권한이 넓어질 때까지 보류", originSwap.result.isError === true
    && originPayload.code === "BROWSER_CONTROL_SURFACE_HELD" && originPayload.outcome === "notSent", originPayload.code);

  const detached = toolText(await callTool("browserDetach", { sessionRef }));
  check("browserDetach 성공", detached.detached === true);
  const afterDetach = toolText(await callTool("browserInspect"));
  check("detach가 locator, watcher, artifact buffer와 popup capture를 모두 정리",
    afterDetach.sessions === 0 && afterDetach.popupCaptures === 0
      && afterDetach.automation?.locators === 0
      && afterDetach.automation?.observation?.sessions === 0
      && afterDetach.automation?.semanticInventory?.active === 0
      && afterDetach.automation?.semanticInventory?.continuations === 0
      && afterDetach.automation?.lifecycle?.sessions === 0
      && afterDetach.automation?.lifecycle?.watchers === 0
      && afterDetach.automation?.download?.enabledSessions === 0,
  JSON.stringify({
    sessions: afterDetach.sessions,
    popupCaptures: afterDetach.popupCaptures,
    locators: afterDetach.automation?.locators,
    observationSessions: afterDetach.automation?.observation?.sessions,
    semanticInventories: afterDetach.automation?.semanticInventory?.active,
    semanticContinuations: afterDetach.automation?.semanticInventory?.continuations,
    lifecycleSessions: afterDetach.automation?.lifecycle?.sessions,
    lifecycleWatchers: afterDetach.automation?.lifecycle?.watchers,
    downloadSessions: afterDetach.automation?.download?.enabledSessions,
  }));
  const stale = await browserCommand(sessionRef, "DOM.getDocument", {}, "read");
  check("detach 뒤 stale session은 고유 오류", stale.result.isError === true && toolText(stale).code === "BROWSER_CONTROL_SESSION_DETACHED", toolText(stale).code);

  // mousePressed는 완료됐고 mouseReleased event handler가 renderer를 멈춘 사이 browser를 죽인다.
  // trace의 두 command 경계로 effect 전송과 무재시도를 판정한다.
  directBrowser = launchBrowser(targetUrl, {
    prefix: "pyprocBrowserControlDeath-",
    cdpPipe: true,
  });
  directBroker = await connectNodeBrowserControl({
    cdpPipe: directBrowser.cdpPipe,
    targetOrigins: [targetOrigin],
    methods: BROWSER_AUTOMATION_ACTIONS.click.methods,
    maxRisk: "externalEffect",
    timeoutMs: TIMEOUT_MS,
  });
  check("Node broker가 stdio 밖 loopback listener를 열지 않음", directBroker.inspect().listener === null);
  let directTarget = null;
  const targetDeadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < targetDeadline && !directTarget) {
    directTarget = (await directBroker.listTargets()).find((entry) => entry.url === targetUrl);
    if (!directTarget) await delay(50);
  }
  if (!directTarget) throw new Error("direct browser-control target did not become ready");
  const directSession = await directBroker.attach(directTarget.targetRef);
  const directAutomation = new BrowserAutomation({ port: directBroker.port, actions: ["click"] });
  const uncertainCommand = errorOf(directAutomation.run(directSession, [
    { kind: "click", selector: "#hang", expectedRisk: "externalEffect" },
  ]));
  await delay(1000);
  directBrowser.close();
  directBrowser = null;
  const uncertainError = await uncertainCommand;
  const inputCommands = uncertainError?.trace?.steps?.[0]?.commands?.filter((command) => command.method === "Input.dispatchMouseEvent") || [];
  check("browser 사망 뒤 independent pointer release를 시도함",
    inputCommands.length === 3 && inputCommands[0].state === "applied"
      && inputCommands[1].state === "failed" && inputCommands[2].state === "failed"
      && uncertainError?.safetyRelease?.state === "unknown"
      && uncertainError?.safetyRelease?.residualInputs?.includes("pointer:left"),
  `${inputCommands.length} input commands`);
  check("전송 뒤 browser 사망은 pipeline 위치와 outcomeUnknown을 보존",
    uncertainError?.code === "BROWSER_CONTROL_OUTCOME_UNKNOWN" && uncertainError.outcome === "outcomeUnknown" && uncertainError.retryable === false,
    uncertainError?.code);
  check("browser 사망 pipeline은 완료되지 않은 action을 성공으로 만들지 않음",
    uncertainError?.failedActionIndex === 0 && uncertainError?.completed?.length === 0,
    `${uncertainError?.completed?.length} completed`);
  await delay(250);
  check("outcomeUnknown 고수준 action을 자동 business retry하지 않음",
    inputCommands.length === 3 && inputCommands.filter((command) => command.state === "applied").length === 1,
    `${inputCommands.length} input commands`);
  await directBroker.close();
  directBroker = null;
} catch (error) {
  check("gate 예외 없음", false, String(error?.stack || error).slice(0, 600));
} finally {
  try { await directBroker?.close(); } catch (error) {}
  try { directBrowser?.close(); } catch (error) {}
  child.kill();
  for (const response of heldResponses) response.destroy();
  await new Promise((resolve) => targetServer.close(resolve));
  await new Promise((resolve) => crossServer.close(resolve));
  await new Promise((resolve) => deniedServer.close(resolve));
}

console.log(`\n결과: ${failed === 0 ? "GREEN" : "RED"} (${passed}/${passed + failed})`);
process.exit(failed === 0 ? 0 : 1);
