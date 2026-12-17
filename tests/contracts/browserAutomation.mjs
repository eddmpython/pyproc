import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BrowserAutomation,
  BROWSER_AUTOMATION_ERROR_CODES,
} from "../../scripts/browserControl/browserAutomation.js";
import {
  BROWSER_AUTOMATION_ACTIONS,
  validateBrowserAutomationAction,
} from "../../scripts/browserControl/browserAutomationCatalog.js";
import {
  McpBrowserControl,
  createBrowserControlTools,
  parseBrowserControlConfig,
} from "../../scripts/browserControl/mcpBrowserControl.js";
import { BROWSER_CONTROL_COMMAND_RISKS } from "../../scripts/browserControl/browserControlPolicy.js";
import { NodeCdpTransport } from "../../scripts/browserControl/nodeCdpTransport.js";
import {
  redactBrowserUrl,
  redactImageAddress,
  redactLinkAddress,
} from "../../scripts/browserControl/browserObservation.js";
import { BrowserArtifactStore } from "../../scripts/browserControl/browserArtifactStore.js";
import { SemanticInventory } from "../../scripts/automationSpace/semanticInventory.js";
import { BrowserSecretInput } from "../../scripts/browserControl/browserSecretInput.js";
import {
  browserActionabilityFingerprint,
  frameContentSize,
  mapViewportPointToQuad,
  viewportClippedCenter,
  waitForBrowserActionability,
} from "../../scripts/browserControl/browserActionability.js";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function errorOf(operation) {
  try { await operation(); return null; }
  catch (error) { return error; }
}

function sessionRef(suffix = "a") {
  return Object.freeze({
    protocolVersion: "1",
    brokerId: "automation-broker",
    brokerEpoch: 1,
    sessionId: `session:${suffix}`,
    targetRef: `target:${suffix}`,
  });
}

class FakePort {
  constructor() {
    this.policy = { inspect: () => ({ methods: Object.keys(BROWSER_CONTROL_COMMAND_RISKS) }) };
    this.commands = [];
    this.contextEpoch = 3;
    this.mainDocumentEpoch = 3;
    this.failMethod = null;
    this.failExpression = null;
    this.failPredicate = null;
    this.afterCommand = null;
    this.queryAttached = true;
    this.listeners = new Set();
    this.dialogOnClick = false;
    this.url = "http://allowed.test/app";
    this.popupCapture = 0;
    this.axNodes = null;
  }

  subscribe(ref, listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(method, params) {
    for (const listener of this.listeners) listener({ method, params });
  }

  async beginPopupCapture() { this.popupCapture += 1; return `capture:${this.popupCapture}`; }
  async finishPopupCapture() {
    return Object.freeze({ targetRef: "target:popup", type: "page", url: "http://allowed.test/popup", title: "" });
  }
  cancelPopupCapture() {}

  async frameTargets() { return { rootId: "fake-root", frames: [], total: 0 }; }

  async send(ref, command, { signal } = {}) {
    if (signal?.aborted) {
      const error = new Error("cancelled");
      error.code = "BROWSER_CONTROL_COMMAND_CANCELLED";
      error.outcome = "notSent";
      throw error;
    }
    this.commands.push({ ref, command });
    if (command.method === this.failMethod
      && (!this.failExpression || String(command.params?.expression || "").includes(this.failExpression))) {
      const error = new Error(`failed ${command.method}`);
      error.code = "BROWSER_CONTROL_COMMAND_REJECTED";
      error.outcome = "rejected";
      throw error;
    }
    if (this.failPredicate?.(command)) {
      const error = new Error(`failed ${command.method}`);
      error.code = "BROWSER_CONTROL_COMMAND_REJECTED";
      error.outcome = "rejected";
      throw error;
    }
    let result = {};
    if (command.method === "Accessibility.getFullAXTree") {
      result = {
        nodes: [
          {
            nodeId: "1",
            backendDOMNodeId: 11,
            ignored: false,
            role: { type: "role", value: "button" },
            name: { type: "computedString", value: "Save" },
            description: { type: "computedString", value: "Save the current record" },
            properties: [
              { name: "focusable", value: { type: "booleanOrUndefined", value: true } },
              { name: "disabled", value: { type: "boolean", value: false } },
            ],
            childIds: [],
            frameId: "frame-internal-value-that-compact-output-does-not-copy",
          },
          {
            nodeId: "2",
            backendDOMNodeId: 12,
            ignored: false,
            role: { type: "role", value: "textbox" },
            name: { type: "computedString", value: "Title" },
            value: { type: "string", value: "draft" },
            properties: [{ name: "focused", value: { type: "booleanOrUndefined", value: false } }],
            childIds: [],
          },
          { nodeId: "3", ignored: true, ignoredReasons: [{ name: "uninteresting", value: { value: true } }] },
        ],
      };
    }
    if (command.method === "Accessibility.getFullAXTree" && this.axNodes) result = { nodes: this.axNodes };
    if (command.method === "DOMSnapshot.captureSnapshot" && this.domSnapshot) result = this.domSnapshot;
    if (command.method === "DOM.getDocument") result = { root: { nodeId: 1 } };
    if (command.method === "DOM.querySelector") result = { nodeId: this.queryAttached ? 9 : 0 };
    if (command.method === "DOM.resolveNode") result = { object: { objectId: "remote:11" } };
    if (command.method === "Runtime.evaluate") {
      result = command.params?.expression === "document.readyState"
        ? { result: { value: "complete" } }
        : command.params?.expression?.includes("#missing")
        ? { result: { type: "object", subtype: "error" }, exceptionDetails: { text: "__PYPROC_LOCATOR_COUNT__:0" } }
        : command.params?.expression?.includes(".duplicate")
          ? { result: { type: "object", subtype: "error" }, exceptionDetails: { text: "__PYPROC_LOCATOR_COUNT__:2" } }
          : { result: { type: "object", objectId: "remote:semantic" } };
    }
    if (command.method === "Runtime.callFunctionOn") {
      result = command.params?.functionDeclaration?.includes("this === other")
        ? { result: { value: command.params?.objectId === command.params?.arguments?.[0]?.objectId } }
        : command.params?.functionDeclaration?.includes("const connected = this.isConnected")
        ? { result: { value: {
            tag: "button", connected: true, rect: { x: 10, y: 10, width: 100, height: 30 },
            point: { x: 60, y: 25 }, visible: true, enabled: true, editable: true,
            inViewport: true, receivesEvents: true, needsScroll: false, reasons: [],
          } } }
        : command.params?.functionDeclaration?.includes("selection.addRange")
          ? { result: { value: { tag: "div", contenteditable: true } } }
          : command.params?.functionDeclaration?.includes('inputMode: "trusted"')
            ? { result: { value: { tag: "div", value: "filled", inputMode: "trusted" } } }
        : { result: { value: { ok: true } } };
    }
    if (command.method === "Page.navigate") {
      this.url = command.params.url;
      result = { frameId: "frame", loaderId: "loader" };
    }
    if (command.method === "Page.getFrameTree") {
      result = { frameTree: { frame: { id: "frame", loaderId: "loader", url: this.url } } };
    }
    if (command.method === "Network.setCookie") result = { success: true };
    if (command.method === "Network.getCookies") result = { cookies: [{
      name: "session", value: "must-not-leak", domain: "allowed.test", path: "/", expires: -1,
      size: 24, httpOnly: true, secure: false, session: true, sameSite: "Lax", priority: "Medium",
    }] };
    if (command.method === "DOMStorage.getDOMStorageItems") result = { entries: [["mode", "ready"]] };
    if (command.method === "Page.getLayoutMetrics") {
      result = { cssVisualViewport: { clientWidth: 800, clientHeight: 600 }, contentSize: { width: 800, height: 1200 } };
    }
    if (command.method === "Page.captureScreenshot") {
      result = { data: Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from("bounded png fixture"),
      ]).toString("base64") };
    }
    if (this.dialogOnClick && command.method === "Input.dispatchMouseEvent" && command.params?.type === "mouseReleased") {
      queueMicrotask(() => this.emit("Page.javascriptDialogOpening", { type: "confirm", hasBrowserHandler: false }));
    }
    this.afterCommand?.(command);
    return Object.freeze({
      requestId: `request:${this.commands.length}`,
      state: BROWSER_CONTROL_COMMAND_RISKS[command.method] === "read" ? "observed" : "applied",
      risk: BROWSER_CONTROL_COMMAND_RISKS[command.method],
      contextEpoch: this.contextEpoch,
      mainDocumentEpoch: this.mainDocumentEpoch,
      target: Object.freeze({ type: "page", url: this.url, title: "" }),
      result,
    });
  }
}

export async function assertBrowserAutomationContract() {
  let secretClock = 1000;
  let secretSequence = 0;
  const secrets = new BrowserSecretInput({ now: () => secretClock, idFactory: () => `test-${++secretSequence}` });
  const secret = { value: "fixture-credential-42", sessionKey: "session:a", locatorRef: "locator:a",
    origin: "https://account.example", field: "password" };
  assert(await errorOf(() => secrets.bind({ ...secret, value: "\ud800" })), "malformed Unicode disabled the output redactor");
  let bound = secrets.bind(secret);
  assert(secrets.consume(bound.secretRef, secret.sessionKey, secret.locatorRef).value === secret.value,
    "secret binding does not supply the exact one-shot value");
  assert((await errorOf(() => secrets.consume(bound.secretRef, secret.sessionKey, secret.locatorRef)))?.outcome === "notSent",
    "consumed secret binding was reused");
  bound = secrets.bind(secret);
  assert(await errorOf(() => secrets.consume(bound.secretRef, "session:b", secret.locatorRef)), "another session consumed the binding");
  assert(await errorOf(() => secrets.consume(bound.secretRef, secret.sessionKey, secret.locatorRef)), "a refused attempt kept its binding");
  bound = secrets.bind(secret);
  secretClock += 30001;
  assert(await errorOf(() => secrets.consume(bound.secretRef, secret.sessionKey, secret.locatorRef)), "expired binding was accepted");
  bound = secrets.bind(secret);
  secrets.dropSession(secret.sessionKey);
  assert(await errorOf(() => secrets.consume(bound.secretRef, secret.sessionKey, secret.locatorRef)), "closed session kept a binding");
  assert(!JSON.stringify(secrets.clean({ text: `echo ${secret.value}`, url: encodeURIComponent(secret.value) })).includes(secret.value),
    "consumption or session close removed output protection too soon");
  secrets.close();
  assert(!secrets.sensitive && secrets.pending.size === 0, "control host close retains secret state");
  let inventoryNow = 1000;
  let inventoryId = 0;
  const boundedInventory = new SemanticInventory({ idFactory: () => `contract-${++inventoryId}`,
    now: () => inventoryNow, ttlMs: 10, maxItems: 3, maxBytes: 4096, maxPageItems: 2 });
  const boundedFirst = await boundedInventory.open({ sessionKey: "session:bounded", documentEpoch: 1,
    snapshotRef: "snapshot:bounded", nodes: [{ index: 0 }, { index: 1 }, { index: 2 }], pageSize: 1 });
  const boundedSecond = await boundedInventory.continue({ sessionKey: "session:bounded",
    continuationRef: boundedFirst.continuationRef, documentEpoch: 1 });
  const consumed = await errorOf(() => boundedInventory.continue({ sessionKey: "session:bounded",
    continuationRef: boundedFirst.continuationRef, documentEpoch: 1 }));
  inventoryNow = 1011;
  const expired = await errorOf(() => boundedInventory.continue({ sessionKey: "session:bounded",
    continuationRef: boundedSecond.continuationRef, documentEpoch: 1 }));
  const tooLarge = await errorOf(() => boundedInventory.open({ sessionKey: "session:large", documentEpoch: 1,
    snapshotRef: "snapshot:large", nodes: [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }], pageSize: 1 }));
  assert(consumed?.code === "AUTOMATION_OBSERVATION_CONTINUATION_INVALID"
    && expired?.code === "AUTOMATION_OBSERVATION_CONTINUATION_EXPIRED"
    && tooLarge?.code === "AUTOMATION_OBSERVATION_INVENTORY_TOO_LARGE"
    && boundedInventory.inspect().active === 0,
  "semantic inventory single-use, expiry, 또는 item 상한이 fail-closed가 아니다");
  boundedInventory.close();

  const clippedPoint = viewportClippedCenter(
    { x: -80, y: 180, width: 100, height: 40 },
    { width: 800, height: 600 },
  );
  assert(clippedPoint?.x === 10 && clippedPoint?.y === 200,
    "partially offscreen target의 viewport 교집합 중심을 계산하지 않았다");
  const mappedPoint = mapViewportPointToQuad(
    { x: 50, y: 25 },
    { width: 100, height: 50 },
    [10, 20, 210, 20, 210, 120, 10, 120],
  );
  assert(mappedPoint?.x === 110 && mappedPoint?.y === 70,
    "frame content quad 좌표 변환이 affine 중심을 보존하지 않았다");
  // Edge 159가 300x150, 안쪽 여백 4, 테두리 3인 iframe에 돌려준 box model이다(b는 scale(0.5)).
  const plainFrame = frameContentSize({ width: 314, height: 164,
    content: [17, 17, 317, 17, 317, 167, 17, 167], border: [10, 10, 324, 10, 324, 174, 10, 174] });
  const scaledFrame = frameContentSize({ width: 314, height: 164,
    content: [347.5, 13.5, 497.5, 13.5, 497.5, 88.5, 347.5, 88.5], border: [344, 10, 501, 10, 501, 92, 344, 92] });
  assert(plainFrame?.width === 300 && plainFrame?.height === 150
      && scaledFrame?.width === 300 && scaledFrame?.height === 150,
    "frame 크기를 owner의 변형 전 내용 상자에서 계산하지 않았다");
  // 별도 process frame이 자기 화면을 100x50으로 배치해도 그 화면의 (42, 29)는 owner 내용 상자 모서리에서 그만큼 떨어진 곳이다.
  const placeholderPoint = mapViewportPointToQuad({ x: 42, y: 29 }, plainFrame,
    [17, 17, 317, 17, 317, 167, 17, 167]);
  const scaledPoint = mapViewportPointToQuad({ x: 42, y: 29 }, scaledFrame,
    [347.5, 13.5, 497.5, 13.5, 497.5, 88.5, 347.5, 88.5]);
  assert(placeholderPoint?.x === 59 && placeholderPoint?.y === 46 && scaledPoint?.x === 368 && scaledPoint?.y === 28,
    "frame 안 좌표를 owner 내용 상자의 같은 위치로 옮기지 않았다");
  assert(frameContentSize({ width: 314, height: 164, content: [17, 17, 317, 17, 317, 167, 17, 167] }) === null,
    "border quad 없는 box model을 frame 크기로 받아들였다");
  const fingerprintBase = {
    contextEpoch: 3,
    targetIdentity: "backend:11",
    rect: { x: 10, y: 20, width: 30, height: 40 },
    point: { x: 25, y: 40 },
    connected: true,
    visible: true,
    enabled: true,
    editable: false,
    hitTargetPath: "button:0/span:0",
    frameChain: [{ ownerBackendNodeId: 8, parentHitPath: "self" }],
  };
  assert(browserActionabilityFingerprint(fingerprintBase)
    !== browserActionabilityFingerprint({ ...fingerprintBase, hitTargetPath: "button:0/span:1" })
    && browserActionabilityFingerprint(fingerprintBase)
      !== browserActionabilityFingerprint({ ...fingerprintBase, contextEpoch: 4 })
    && browserActionabilityFingerprint(fingerprintBase)
      !== browserActionabilityFingerprint({ ...fingerprintBase, frameChain: [] }),
  "actionability fingerprint가 hit target, context epoch, frame chain 변화를 구분하지 않았다");

  let actionabilityPoll = 0;
  const stabilityStart = Date.now();
  const stableResult = await waitForBrowserActionability({
    kind: "click",
    timeoutMs: 1000,
    resolveTarget: async () => ({ objectId: "target" }),
    inspectTarget: async () => ({
      ...fingerprintBase,
      hitTargetPath: actionabilityPoll++ < 2 ? "button:0/span:0" : "button:0/span:1",
      receivesEvents: true,
      reasons: [],
    }),
    scrollTarget: async () => {},
  });
  assert(stableResult.polls >= 5 && Date.now() - stabilityStart >= 190,
    "같은 rect 안 hit target 교체가 stable window를 다시 시작하지 않았다");

  const deniedExternal = await errorOf(async () => parseBrowserControlConfig({
    PYPROC_BROWSER_ALLOWED_ORIGINS: "http://allowed.test",
    PYPROC_BROWSER_MAX_RISK: "externalEffect",
    PYPROC_BROWSER_ACTIONS: "snapshot,click",
  }));
  assert(/requires PYPROC_BROWSER_EXTERNAL_EFFECTS/.test(deniedExternal?.message),
    "external effect가 운영자 이중 승인 없이 열렸다");

  const deniedPurpose = await errorOf(async () => parseBrowserControlConfig({
    PYPROC_BROWSER_ALLOWED_ORIGINS: "http://allowed.test",
    PYPROC_BROWSER_MAX_RISK: "externalEffect",
    PYPROC_BROWSER_ACTIONS: "snapshot,click",
    PYPROC_BROWSER_EXTERNAL_EFFECTS: "acknowledged",
  }));
  assert(/PYPROC_BROWSER_PURPOSE/.test(deniedPurpose?.message), "external effect가 목적 선언 없이 열렸다");

  const deniedScheme = await errorOf(async () => parseBrowserControlConfig({
    PYPROC_BROWSER_ALLOWED_ORIGINS: "file:///tmp",
  }));
  assert(/exact HTTP\(S\) origin/.test(deniedScheme?.message), "file origin이 browser permission으로 열렸다");

  const deniedUploadRoot = await errorOf(async () => parseBrowserControlConfig({
    PYPROC_BROWSER_ALLOWED_ORIGINS: "http://allowed.test",
    PYPROC_BROWSER_MAX_RISK: "externalEffect",
    PYPROC_BROWSER_ACTIONS: "upload",
    PYPROC_BROWSER_EXTERNAL_EFFECTS: "acknowledged",
    PYPROC_BROWSER_PURPOSE: "authorized upload regression test",
  }));
  assert(/PYPROC_BROWSER_FILE_ROOTS/.test(deniedUploadRoot?.message),
    "upload action이 filesystem root 선언 없이 열렸다");

  const unavailableUploadRoot = await errorOf(async () => parseBrowserControlConfig({
    PYPROC_BROWSER_ALLOWED_ORIGINS: "http://allowed.test",
    PYPROC_BROWSER_MAX_RISK: "externalEffect",
    PYPROC_BROWSER_ACTIONS: "upload",
    PYPROC_BROWSER_EXTERNAL_EFFECTS: "acknowledged",
    PYPROC_BROWSER_PURPOSE: "authorized upload regression test",
    PYPROC_BROWSER_FILE_ROOTS: join(process.cwd(), "missing-browser-upload-root"),
  }));
  assert(/file root is unavailable/.test(unavailableUploadRoot?.message),
    "존재하지 않는 upload root가 broker 시작 전 fail-closed가 아니다");

  const readWaitConfig = parseBrowserControlConfig({
    PYPROC_BROWSER_ALLOWED_ORIGINS: "http://allowed.test",
    PYPROC_BROWSER_MAX_RISK: "read",
    PYPROC_BROWSER_ACTIONS: "waitFor",
    PYPROC_BROWSER_METHODS: "",
  }, { timeoutMs: 1000 });
  assert(readWaitConfig.methods.length === 0 && readWaitConfig.rawMethods.length === 0
    && BROWSER_AUTOMATION_ACTIONS.waitFor.trustedReadMethods.includes("Runtime.evaluate"),
  "read-only semantic wait가 raw Runtime 권한이나 external-effect maxRisk를 요구한다");

  const config = parseBrowserControlConfig({
    PYPROC_BROWSER_ALLOWED_ORIGINS: "http://allowed.test",
    PYPROC_BROWSER_MAX_RISK: "externalEffect",
    PYPROC_BROWSER_ACTIONS: Object.keys(BROWSER_AUTOMATION_ACTIONS).join(","),
    PYPROC_BROWSER_METHODS: "DOM.getDocument",
    PYPROC_BROWSER_EXTERNAL_EFFECTS: "acknowledged",
    PYPROC_BROWSER_PURPOSE: "authorized product regression test",
    PYPROC_BROWSER_FILE_ROOTS: process.cwd(),
  }, { timeoutMs: 1000 });
  assert(config.actions.length === Object.keys(BROWSER_AUTOMATION_ACTIONS).length,
    "action catalog와 config action allowlist가 어긋났다");
  assert(config.methods.includes("Runtime.evaluate") && !config.rawMethods.includes("Runtime.evaluate"),
    "고수준 action required method가 raw command 권한으로 새었다");
  assert(config.events.includes("Runtime.consoleAPICalled") && config.events.includes("Network.responseReceived"),
    "observation event allowlist가 action catalog에서 파생되지 않았다");
  const tools = createBrowserControlTools(config);
  const browserAct = tools.find((tool) => tool.name === "browserAct");
  assert(browserAct.inputSchema.properties.actions.items.oneOf.length === config.actions.length,
    "MCP action schema가 action catalog에서 파생되지 않았다");
  const browserOpen = tools.find((tool) => tool.name === "browserOpen");
  assert(browserOpen.inputSchema.properties.waitUntil?.enum?.join(",") === "commit,domcontentloaded,load",
    "browserOpen이 명시적 readiness 경계를 제공하지 않는다");
  const semanticWait = validateBrowserAutomationAction({
    kind: "waitFor", locator: { by: "role", value: "button", name: "Save" }, state: "visible", expectedRisk: "read",
  });
  assert(semanticWait.state === "visible" && semanticWait.locator.by === "role",
    "semantic wait state와 locator validation이 한 계약을 쓰지 않는다");
  const interactiveSnapshot = validateBrowserAutomationAction({
    kind: "snapshot", mode: "interactive", maxNodes: 3, expectedRisk: "read",
  });
  assert(interactiveSnapshot.mode === "interactive", "interactive snapshot mode가 action 계약을 통과하지 못했다");
  const continuationWithOptions = await errorOf(() => validateBrowserAutomationAction({
    kind: "snapshot", continuationRef: "continuation:valid", maxNodes: 10, expectedRisk: "read",
  }));
  assert(continuationWithOptions?.code === BROWSER_AUTOMATION_ERROR_CODES.invalidAction,
    "continuation이 첫 관찰 option과 섞여 새 snapshot으로 재해석됐다");
  const invalidWaitState = await errorOf(() => validateBrowserAutomationAction({
    kind: "waitFor", selector: "#save", state: "painted", expectedRisk: "read",
  }));
  assert(invalidWaitState?.code === BROWSER_AUTOMATION_ERROR_CODES.invalidAction,
    "알 수 없는 waitFor state가 fail-closed가 아니다");
  const invalidHydrationBound = await errorOf(() => validateBrowserAutomationAction({
    kind: "hydrateLazy", maxScrolls: 101, expectedRisk: "externalEffect",
  }));
  assert(invalidHydrationBound?.code === BROWSER_AUTOMATION_ERROR_CODES.invalidAction,
    "hydrateLazy scroll 상한이 fail-closed가 아니다");

  let id = 0;
  const port = new FakePort();
  const audit = [];
  const artifactStore = new BrowserArtifactStore({
    root: await mkdtemp(join(tmpdir(), "pyprocBrowserArtifactContract-")),
    idFactory: () => `artifact-${++id}`,
  });
  const snapshotOnly = new BrowserAutomation({
    port,
    actions: ["snapshot"],
    idFactory: () => String(++id),
    artifactStore,
  });
  const beforeVisualDenial = port.commands.length;
  const visualDenied = await errorOf(() => snapshotOnly.observe(sessionRef("snapshot-only"), {
    representation: "apx.graph", visual: { mode: "auto", maxCrops: 1 },
  }));
  assert(visualDenied?.code === "APX_VISUAL_PROVIDER_DENIED" && port.commands.length === beforeVisualDenial,
    "screenshot allowlist 없는 APX visual request가 명령 전에 거부되지 않았다");
  snapshotOnly.close();
  const automation = new BrowserAutomation({
    port,
    actions: config.actions,
    idFactory: () => String(++id),
    onAudit: (record) => audit.push(record),
    artifactStore,
  });
  const session = sessionRef();
  const observed = await automation.observe(session, { maxNodes: 10 });
  // A full read is the accessibility tree and one DOM snapshot for the pictures the tree leaves out.
  assert(observed.kind === "snapshot" && observed.requestCount === 2,
    "semantic snapshot이 관찰 command 두 번(AX tree, DOM snapshot)으로 끝나지 않았다");
  assert(observed.trace?.schemaVersion === "1" && observed.trace.steps.length === 1
    && observed.trace.steps[0].commands[0].method === "Accessibility.getFullAXTree"
    && observed.trace.steps[0].commands[1].method === "DOMSnapshot.captureSnapshot",
  "bounded trace가 observation command와 action 위치를 보존하지 않았다");
  assert(observed.result.nodes.length === 2 && observed.result.nodes.every((node) => node.locatorRef),
    "compact accessibility snapshot 또는 opaque locator가 어긋났다");
  assert(new TextEncoder().encode(JSON.stringify(observed.result.nodes)).byteLength < observed.result.rawBytes
    && !JSON.stringify(observed.result.nodes).includes("frame-internal-value"),
  `compact semantic node가 raw provider payload를 복사했다 (${observed.result.compactBytes}/${observed.result.rawBytes})`);

  port.axNodes = Array.from({ length: 1001 }, (_, index) => ({
    nodeId: `inventory:${index}`,
    backendDOMNodeId: 1000 + index,
    ignored: false,
    role: { type: "role", value: "button" },
    name: { type: "computedString", value: `inventory-${String(index).padStart(4, "0")}` },
    childIds: [],
  }));
  const inventoryFirst = await automation.observe(session, { mode: "all", maxNodes: 400, includeScreenshot: true });
  const inventorySecond = await automation.observe(session,
    { continuationRef: inventoryFirst.result.continuationRef });
  const inventoryThird = await automation.observe(session,
    { continuationRef: inventorySecond.result.continuationRef });
  const inventoryNames = [inventoryFirst, inventorySecond, inventoryThird]
    .flatMap((page) => page.result.nodes.map((node) => node.name));
  assert(inventoryFirst.result.nodes.length === 400 && inventorySecond.result.nodes.length === 400
    && inventoryThird.result.nodes.length === 201
    && new Set(inventoryNames).size === 1001
    && inventoryFirst.result.inventory.complete === false
    && inventorySecond.result.inventory.complete === false
    && inventoryThird.result.inventory.complete === true
    && inventoryThird.result.inventory.prefixSha256 === inventoryThird.result.inventory.nodesSha256
    && inventoryFirst.result.inventory.receiptSha256 === inventoryThird.result.inventory.receiptSha256
    && inventoryFirst.result.inventory.evidenceSha256 === inventoryThird.result.inventory.evidenceSha256
    && inventoryThird.result.inventory.evidence.screenshot.sha256 === inventoryFirst.result.screenshot.sha256
    && inventoryThird.result.continuationRef === null,
  "semantic inventory continuation이 같은 snapshot의 1,001개 node와 evidence binding을 보존하지 않았다");

  const staleFirst = await automation.observe(session, { mode: "all", maxNodes: 500 });
  port.contextEpoch += 1;
  const staleContinuation = await errorOf(() => automation.observe(session,
    { continuationRef: staleFirst.result.continuationRef }));
  assert(staleContinuation?.code === "AUTOMATION_OBSERVATION_CONTINUATION_STALE"
    && staleContinuation?.outcome === "notSent"
    && automation.inspect().semanticInventory.active === 0,
  "document epoch 교체가 이전 semantic continuation을 폐기하지 않았다");
  port.contextEpoch -= 1;

  port.axNodes = Array.from({ length: 10001 }, (_, index) => ({
    nodeId: `inventory-limit:${index}`,
    backendDOMNodeId: 20000 + index,
    ignored: false,
    role: { type: "role", value: "button" },
    name: { type: "computedString", value: `inventory-limit-${index}` },
    childIds: [],
  }));
  const oversizedInventory = await errorOf(() => automation.observe(session, { mode: "all", maxNodes: 1000 }));
  assert(oversizedInventory?.code === "AUTOMATION_OBSERVATION_INVENTORY_TOO_LARGE"
    && oversizedInventory?.outcome === "notSent"
    && automation.inspect().locators === 0
    && automation.inspect().semanticInventory.active === 0,
  "semantic inventory item 상한이 locator 발급 전에 fail-closed되지 않았다");

  port.axNodes = [
    ...Array.from({ length: 8 }, (_, index) => ({
      nodeId: `noise:${index}`,
      ignored: false,
      role: { type: "role", value: "StaticText" },
      name: { type: "computedString", value: `noise ${index}` },
      childIds: [],
    })),
    {
      nodeId: "late-editor", backendDOMNodeId: 91, ignored: false,
      role: { type: "role", value: "textbox" },
      name: { type: "computedString", value: "Late editor" },
      properties: [{ name: "focused", value: { type: "booleanOrUndefined", value: false } }],
      childIds: [],
    },
    {
      nodeId: "late-action", backendDOMNodeId: 92, ignored: false,
      role: { type: "role", value: "button" },
      name: { type: "computedString", value: "Run late editor" },
      childIds: [],
    },
    {
      nodeId: "completion-status", backendDOMNodeId: 93, ignored: false,
      role: { type: "role", value: "status" },
      name: { type: "computedString", value: "" },
      childIds: ["completion-text"],
    },
    {
      nodeId: "completion-text", parentId: "completion-status", backendDOMNodeId: 94, ignored: false,
      role: { type: "role", value: "StaticText" },
      name: { type: "computedString", value: "Completion saved" },
      childIds: [],
    },
  ];
  const focused = await automation.observe(session, { mode: "interactive", maxNodes: 4 });
  assert(focused.result.mode === "interactive"
    && focused.result.eligibleNodes === 12 && focused.result.candidateNodes === 4
    && focused.result.nodes.length === 4
    && focused.result.nodes.every((node) => node.locatorRef)
    && focused.result.nodes.some((node) => node.name === "Late editor")
    && focused.result.nodes.some((node) => node.name === "Completion saved"),
  "interactive snapshot이 전체 AX tree에서 control과 live status text를 먼저 고르지 않았다");

  // Chrome lists the full tree breadth first; a result's title and summary must come out next to each other.
  const treeNode = (nodeId, name, childIds = [], parentId) => ({
    nodeId, ...(parentId ? { parentId } : {}), backendDOMNodeId: 300 + nodeId.length + name.length, ignored: false,
    role: { type: "role", value: name ? "link" : "generic" }, name: { type: "computedString", value: name }, childIds,
  });
  port.axNodes = [
    treeNode("page", "", ["first", "second"]),
    treeNode("first", "", ["firstTitle", "firstBody"], "page"),
    treeNode("second", "", ["secondTitle"], "page"),
    treeNode("firstTitle", "First title", [], "first"),
    treeNode("firstBody", "", ["firstSummary"], "first"),
    treeNode("secondTitle", "Second title", [], "second"),
    treeNode("firstSummary", "First summary", [], "firstBody"),
    treeNode("loose", "Unreached", [], "missing-parent"),
  ];
  const ordered = await automation.observe(session, { mode: "all", maxNodes: 50 });
  assert(JSON.stringify(ordered.result.nodes.map((node) => node.name).filter(Boolean))
    === JSON.stringify(["First title", "First summary", "Second title", "Unreached"]),
  `full snapshot이 문서 순서(깊이 우선)로 node를 내지 않았다: ${ordered.result.nodes.map((node) => node.name)}`);

  // Chrome leaves an <img alt=""> out of the tree; a full read names it from the DOM snapshot where a reader meets it,
  // once, with the image address rule. An interactive read takes no snapshot.
  const shot = "https://dthumb.test/?src=%22https%3A%2F%2Fshop.test%2F20261023_1%2Fmain.png%22&type=w860&token=abc";
  port.axNodes = [
    { nodeId: "p", backendDOMNodeId: 501, ignored: false, role: { type: "role", value: "generic" },
      name: { type: "computedString", value: "" }, childIds: ["h", "t", "logo"] },
    { nodeId: "h", parentId: "p", backendDOMNodeId: 502, ignored: false, role: { type: "role", value: "heading" },
      name: { type: "computedString", value: "상품 정보" }, childIds: [] },
    { nodeId: "t", parentId: "p", backendDOMNodeId: 504, ignored: false, role: { type: "role", value: "StaticText" },
      name: { type: "computedString", value: "상세 정보" }, childIds: [] },
    { nodeId: "logo", parentId: "p", backendDOMNodeId: 505, ignored: false, role: { type: "role", value: "image" },
      name: { type: "computedString", value: "로고" }, childIds: [],
      properties: [{ name: "url", value: { type: "string", value: "https://shop.test/logo.png" } }] },
  ];
  const strings = ["https://shop.test/products/1", "DIV", "H2", "IMG", "P", "src", "alt", "", shot, "/logo.png", "로고"];
  port.domSnapshot = { strings, documents: [{ documentURL: 0, nodes: {
    nodeName: [1, 2, 3, 4, 3], backendNodeId: [501, 502, 503, 504, 505],
    attributes: [[], [], [5, 8, 6, 7], [], [5, 9, 6, 10]],
  } }] };
  const pictured = await automation.observe(session, { mode: "all", maxNodes: 50 });
  const lines = pictured.result.nodes.map((node) => `${node.role}:${node.name || ""}:${node.url || ""}`);
  assert(JSON.stringify(lines) === JSON.stringify([
    "generic::", "heading:상품 정보:",
    "image::https://dthumb.test/?src=%22https%3A%2F%2Fshop.test%2F20261023_1%2Fmain.png%22&type=w860&token=[redacted]",
    "StaticText:상세 정보:", "image:로고:https://shop.test/logo.png",
  ]) && pictured.result.nodes.every((node) => node.locatorRef),
  `full snapshot이 tree 밖의 그림을 문서 순서에 한 번씩 넣지 않았다: ${lines.join(" | ")}`);
  const snapshotsBefore = port.commands.filter((item) => item.command.method === "DOMSnapshot.captureSnapshot").length;
  await automation.observe(session, { mode: "interactive", maxNodes: 50 });
  assert(port.commands.filter((item) => item.command.method === "DOMSnapshot.captureSnapshot").length === snapshotsBefore,
    "interactive snapshot이 DOM snapshot을 찍었다");
  port.domSnapshot = null;

  // A thumbnail proxy names its original image in `src`; that address must survive byte for byte.
  const proxied = "https://thumbs.test/?src=%22https%3A%2F%2Fimages.test%2F20261021_1%2Fmain.jpg%3Ftype%3Dw860%22&type=f80_80";
  const axNode = (index, role, address, name = "") => ({
    nodeId: `image:${index}`, backendDOMNodeId: 300 + index, ignored: false,
    role: { type: "role", value: role }, name: { type: "computedString", value: name },
    properties: address === null ? [] : [{ name: "url", value: { type: "string", value: address } }],
    childIds: [],
  });
  port.axNodes = [
    axNode(0, "image", `${proxied}#zoom`),
    axNode(1, "image", `${proxied}&access_token=must-not-leak`),
    axNode(2, "image", `https://thumbs.test/?src=${encodeURIComponent(
      "https://images.test/a.jpg?X-Amz-Signature=must-not-leak")}&type=f80`),
    axNode(3, "img", "https://images.test/b.jpg?PHPSESSID=must-not-leak&w=80"),
    axNode(4, "image", "https://images.test/c.jpg?v=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtdXN0LW5vdC1sZWFrIn0.c2ln"),
    axNode(5, "image", "data:image/png;base64,iVBORw0KGgo="),
    axNode(6, "image", "https://user:must-not-leak@images.test/d.jpg"),
    axNode(7, "image", `https://images.test/${"a".repeat(2100)}.jpg`),
    axNode(8, "image", null, "Decoration"),
    axNode(9, "link", "https://shop.test/p/1?aff=must-not-leak", "Product"),
    axNode(10, "button", "https://images.test/e.jpg", "Zoom"),
    axNode(11, "link", "https://shop.test/vp/products/7012345678?itemId=17012345678&vendorItemId=84012345678"
      + "&searchId=must-not-leak#a", "Item"),
  ];
  const imaged = await automation.observe(session, { mode: "all", maxNodes: 20 });
  assert(JSON.stringify(imaged.result.nodes.map((node) => node.url ?? null)) === JSON.stringify([
    proxied,
    `${proxied}&access_token=[redacted]`,
    "https://thumbs.test/?src=[redacted]&type=f80",
    "https://images.test/b.jpg?PHPSESSID=[redacted]&w=80",
    "https://images.test/c.jpg?v=[redacted]",
    null, null, null, null,
    "https://shop.test/p/1?aff=[redacted]",
    null,
    "https://shop.test/vp/products/7012345678?itemId=17012345678&vendorItemId=84012345678&searchId=[redacted]",
  ]) && imaged.result.nodes.every((node) => node.locatorRef && !node.states?.url)
    && !JSON.stringify(imaged.result).includes("must-not-leak") && !JSON.stringify(imaged.result).includes("eyJ"),
  `image snapshot 주소가 원본 query를 보존하거나 credential을 가리지 않았다: ${JSON.stringify(
    imaged.result.nodes.map((node) => node.url ?? null))}`);
  // A link keeps digit-only values under any name and is otherwise redacted like an image; a button never carries one.
  assert(redactLinkAddress("https://shop.test/p?itemId=1&page=2&sig=AbCdEf&w=80") === "https://shop.test/p?itemId=1&page=2&sig=[redacted]&w=80"
    && redactLinkAddress("https://shop.test/p?token=12345678") === "https://shop.test/p?token=12345678"
    && redactImageAddress("https://shop.test/p.jpg?itemId=1") === "https://shop.test/p.jpg?itemId=[redacted]",
    "link 주소의 숫자 값 보존 또는 그 밖의 가리기가 어긋났다");
  assert(redactImageAddress("https://images.test/f.jpg?eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.c2ln&w=1")
    === "https://images.test/f.jpg?[redacted]&w=1" && redactImageAddress("https://images.test/f.jpg?1699999999&w=1")
    === "https://images.test/f.jpg?1699999999&w=1" && redactImageAddress("https://images.test/f.jpg?AbCdSig&w=1")
    === "https://images.test/f.jpg?[redacted]&w=1" && redactImageAddress("blob:https://images.test/1") === null,
  "이름 없는 token, 숫자 cache stamp, non-HTTP image 주소의 redaction이 어긋났다");
  // Only names known to be harmless for an image keep their value: signed and session addresses use names no list of
  // secret words finishes, so each of these (found on real CDNs and sign-in cookies) must come out [redacted].
  const signedNames = ["pass", "hmac", "md5", "verify", "hdnts", "__gda__", "s", "st", "h", "hm", "oh", "nid_ses",
    "NID_AUT", "Expires", "Key-Pair-Id", "X-Amz-Signature", "_nc_ohc", "ex", "is", "e", "t", "k", "email", "keyword"];
  const signedMisses = signedNames.filter((name) => redactImageAddress(`https://cdn.test/a.jpg?${name}=must-not-leak&w=80`)
    !== `https://cdn.test/a.jpg?${name}=[redacted]&w=80`);
  assert(signedMisses.length === 0, `image 주소의 서명·세션 query 값을 가리지 않았다: ${signedMisses.join(", ")}`);
  const harmless = "https://cdn.test/a.jpg?w=640&Width=640&height=320&q=75&quality=80&fit=crop&crop=faces&auto=format"
    + "&fm=webp&format=jpg&dpr=2&v=3&type=f80_80&src=one.jpg&url=%2Fimg%2Fa.jpg";
  assert(redactImageAddress(harmless) === harmless, "그림에 무해한 query가 바이트 그대로 남지 않았다");
  const nestedCases = [
    // A proxy's original image whose own query is harmless survives byte for byte, two addresses deep.
    [`https://thumbs.test/?src=${encodeURIComponent(`https://images.test/?src=${encodeURIComponent(
      "https://origin.test/a.jpg?type=m510")}`)}`, null],
    // An unknown parameter anywhere inside the original address redacts the whole src value.
    [`https://thumbs.test/?src=${encodeURIComponent("https://images.test/a.jpg?hdnts=must-not-leak")}&type=f80`,
      "https://thumbs.test/?src=[redacted]&type=f80"],
    [`https://thumbs.test/?url=${encodeURIComponent("/img/a.jpg?oh=must-not-leak")}&w=640`,
      "https://thumbs.test/?url=[redacted]&w=640"],
    [`https://thumbs.test/?src=${encodeURIComponent("//images.test/a.jpg?hm=must-not-leak")}`,
      "https://thumbs.test/?src=[redacted]"],
    [`https://thumbs.test/?src=${encodeURIComponent("https://user:must-not-leak@images.test/a.jpg")}`,
      "https://thumbs.test/?src=[redacted]"],
    // Deeper than the search reaches, an address that still carries a query is not known to be harmless.
    [`https://a.test/?src=${encodeURIComponent(`https://b.test/?src=${encodeURIComponent(`https://c.test/?src=${
      encodeURIComponent("https://d.test/a.jpg?w=1")}`)}`)}`, "https://a.test/?src=[redacted]"],
  ];
  const nestedMisses = nestedCases.filter(([address, expected]) => redactImageAddress(address) !== (expected ?? address));
  assert(nestedMisses.length === 0, `프록시가 담은 원본 주소의 redaction이 어긋났다: ${JSON.stringify(
    nestedMisses.map(([address]) => redactImageAddress(address)))}`);
  // An encoding, a separator or a place the checks above do not look at must not carry a credential through: an address
  // encoded twice, a nested fragment, `;` between parameters, and a token in the path. What a server needs to show the
  // image (Naver's quoted dthumb src, an image option list, a long image id in the path) keeps its bytes.
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtdXN0LW5vdC1sZWFrIn0.c2ln";
  const hiddenCases = [
    [`https://img.test/_next/image?url=${encodeURIComponent(encodeURIComponent(
      "https://bucket.test/a.jpg?X-Amz-Signature=must-not-leak"))}&w=640`, "https://img.test/_next/image?url=[redacted]&w=640"],
    [`https://thumbs.test/?src=${encodeURIComponent("https://images.test/a.jpg%3Fsig%3Dmust-not-leak")}`,
      "https://thumbs.test/?src=[redacted]"],
    [`https://thumbs.test/?src=${encodeURIComponent("https://images.test/a.jpg#access_token=must-not-leak")}`,
      "https://thumbs.test/?src=[redacted]"],
    [`https://thumbs.test/?src=${encodeURIComponent("https://images.test/a.jpg#w=80")}`, null],
    ["https://images.test/a.jpg?type=m510;token=must-not-leak", "https://images.test/a.jpg?type=m510;token=[redacted]"],
    ["https://images.test/a.jpg?type=m510%3Btoken%3Dmust-not-leak&w=1", "https://images.test/a.jpg?type=[redacted]&w=1"],
    ["https://images.test/a.jpg?1699999999;w=80", null],
    [`https://images.test/${jwt}/a.jpg`, "https://images.test/[redacted]/a.jpg"],
    ["https://images.test/hdnts=exp=1~acl=/*~hmac=must-not-leak/a.jpg", "https://images.test/[redacted]/[redacted]/a.jpg"],
    ["https://images.test/a.jpg;jsessionid=must-not-leak", "https://images.test/a.jpg;jsessionid=[redacted]"],
    ["https://images.test/a%3Bjsessionid%3Dmust-not-leak.jpg", "https://images.test/[redacted]"],
    [`https://images.test/fetch/${encodeURIComponent("https://origin.test/a.jpg?token=must-not-leak")}`,
      "https://images.test/fetch/[redacted]"],
    [`https://images.test/fetch/${encodeURIComponent("https://origin.test/a.jpg?w=80")}`, null],
    ["https://images.test/cdn-cgi/image/width=640,quality=75,sig=must-not-leak/a.jpg",
      "https://images.test/cdn-cgi/image/[redacted]/a.jpg"],
    ["https://images.test/cdn-cgi/image/width=640,quality=75,fit=cover/a.jpg", null],
    [`https://lh3.googleusercontent.com/a/ACg8ocJ${"x".repeat(60)}=s96-c`, null],
    ["https://lh3.googleusercontent.com/SHORTCAPABILITYTOKEN=w200-h200",
      "https://lh3.googleusercontent.com/[redacted]"],
    ["https://dthumb-phinf.pstatic.net/?src=%22https%3A%2F%2Fshop-phinf.pstatic.net%2F20240101_1%2Fabc.jpg%3Ftype%3Df300%22"
      + "&type=f300", null],
  ];
  const hiddenMisses = hiddenCases.filter(([address, expected]) => redactImageAddress(address) !== (expected ?? address));
  assert(hiddenMisses.length === 0 && hiddenCases.every(([address]) => !redactImageAddress(address).includes("must-not")),
    `두 번 인코딩, 중첩 fragment, ';' 구분, 경로의 값이 credential을 가리지 않았거나 그림에 필요한 값을 바꿨다: ${
      JSON.stringify(hiddenMisses.map(([address]) => redactImageAddress(address)))}`);
  port.axNodes = null;

  const artifactReady = await automation.observe(session, {
    maxNodes: 10, includeScreenshot: true, includeConsole: true, includeNetwork: true, maxEvents: 5,
  });
  assert(artifactReady.result.screenshot?.mimeType === "image/png" && artifactReady.result.screenshot?.dataBase64
    && artifactReady.result.screenshot?.artifactRef?.startsWith("artifact:")
    && artifactReady.requestCount === 7,
  "screenshot와 event domain(Runtime, Log, Network) 준비가 bounded observation으로 합쳐지지 않았다");
  port.emit("Runtime.consoleAPICalled", {
    type: "info", timestamp: 1, args: [{ value: "token=must-not-leak" }, { value: 42 }],
  });
  port.emit("Network.requestWillBeSent", {
    timestamp: 2, type: "Fetch", request: { method: "GET", url: "http://allowed.test/data?token=must-not-leak" },
  });
  port.emit("Network.responseReceived", {
    timestamp: 3, type: "Fetch", response: { status: 200, mimeType: "application/json", url: "http://allowed.test/data?token=must-not-leak" },
  });
  const artifacts = await automation.observe(session, {
    maxNodes: 10, includeConsole: true, includeNetwork: true, maxEvents: 5,
  });
  assert(artifacts.result.console?.[0]?.args[0] === "token=[redacted]"
    && artifacts.result.network?.length === 2
    && artifacts.result.network.every((event) => event.url === "http://allowed.test/data")
    && !JSON.stringify(artifacts).includes("must-not-leak"),
  "console 또는 network artifact가 secret과 query를 redaction하지 않았다");
  assert(redactBrowserUrl("data:text/plain,secret") === "[redacted-url]",
    "non-HTTP observation URL이 노출됐다");

  const overflowSession = sessionRef("event-overflow");
  await automation.observe(overflowSession, { maxNodes: 1, includeNetwork: true, maxEvents: 100 });
  for (let index = 1; index <= 101; index += 1) {
    port.emit("Network.responseReceived", { requestId: `overflow-${index}`, timestamp: index,
      type: "Fetch", response: { status: 200, mimeType: "application/json",
        url: `http://allowed.test/overflow/${index}` } });
  }
  const overflow = await automation.observe(overflowSession,
    { maxNodes: 1, includeNetwork: true, maxEvents: 100 });
  const overflowWindow = overflow.result.eventWindows.find((window) => window.channel === "network");
  assert(overflow.result.network.length === 100 && overflowWindow.startSequence === 0
    && overflowWindow.endSequence === 101 && overflowWindow.droppedWithinWindow === 1
    && overflowWindow.complete === false,
  "100개 초과 network event overflow가 sequence와 dropped metadata를 보존하지 않았다");

  const locatorRef = artifacts.result.nodes[0].locatorRef;
  const locatorClick = await automation.run(session, [{ kind: "click", locatorRef, expectedRisk: "externalEffect" }]);
  assert(locatorClick.actions[0].result.trusted === true
    && port.commands.some((entry) => entry.command.method === "DOM.resolveNode")
    && port.commands.some((entry) => entry.command.method === "Input.dispatchMouseEvent"),
  "opaque locator action이 strict actionability와 trusted input을 거치지 않았다");

  const highLevel = await automation.run(session, [
    { kind: "waitFor", selector: "#ready", expectedRisk: "read" },
    { kind: "click", selector: "#save", expectedRisk: "externalEffect" },
    { kind: "fill", selector: "#title", value: "hello", expectedRisk: "externalEffect" },
    { kind: "press", selector: "#title", key: "Enter", expectedRisk: "externalEffect" },
    { kind: "select", selector: "#lane", values: ["fast"], expectedRisk: "externalEffect" },
    { kind: "scroll", selector: "#save", block: "center", expectedRisk: "externalEffect" },
    { kind: "navigate", url: "http://allowed.test/next", expectedRisk: "externalEffect" },
  ]);
  assert(highLevel.state === "completed" && highLevel.actions.length === 7,
    "고수준 action pipeline이 한 run에서 순서를 보존하지 않았다");
  assert(port.commands.some((entry) => entry.command.method === "Input.insertText"),
    "fill이 contenteditable 호환 trusted text 입력 경로를 사용하지 않았다");
  assert(new Set(highLevel.actions.map((action) => action.actionId)).size === 7,
    "action ID가 pipeline 안에서 고유하지 않다");
  // Chromium은 text가 있는 keyDown에만 keypress와 활성화(단추 click, form submit)를 만든다. Enter는 사람의 키처럼
  // 활성화해야 하고, 제어 키는 문자를 넣지 않아야 한다(소비 저장소가 Enter 무반응을 성공으로 받은 실측).
  const keyDowns = (key) => port.commands.filter((entry) => entry.command.method === "Input.dispatchKeyEvent"
    && entry.command.params?.type === "keyDown" && entry.command.params?.key === key).map((entry) => entry.command.params);
  const enterDown = keyDowns("Enter").at(-1);
  await automation.run(session, [
    { kind: "press", selector: "#title", key: "Tab", expectedRisk: "externalEffect" },
    { kind: "press", selector: "#title", key: "Escape", expectedRisk: "externalEffect" },
  ]);
  assert(enterDown?.text === "\r" && enterDown.unmodifiedText === "\r"
    && ["Tab", "Escape"].every((key) => keyDowns(key).at(-1) && keyDowns(key).at(-1).text === undefined),
  "press Enter가 활성화 text를 싣지 않았거나 제어 키가 문자를 실었다");
  // 글자 키는 US 자판의 그 키 번호를 싣는다. 글자 번호를 싣으면 '.'(46)이 Delete, '('(40)가 아래 화살표가 되어
  // Chromium이 편집 명령을 하고 그 글자를 버린다(소비 저장소의 유튜브 댓글에 dongap.com이 dongapcom으로 들어간 실측).
  const printed = [[".", "Period", 190], ["(", "Digit9", 57], ["%", "Digit5", 53], ["'", "Quote", 222],
    ["-", "Minus", 189], ["?", "Slash", 191], ["k", "KeyK", 75], ["7", "Digit7", 55], ["세", "", 0]];
  await automation.run(session, printed.map(([key]) => ({ kind: "press", key, expectedRisk: "externalEffect" })));
  const printedMiss = printed.filter(([key, code, windowsVirtualKeyCode]) => {
    const down = keyDowns(key).at(-1);
    return down?.text !== key || down.code !== code || down.windowsVirtualKeyCode !== windowsVirtualKeyCode;
  });
  assert(printedMiss.length === 0, `글자 키가 자판의 키 번호를 싣지 않았다: ${JSON.stringify(printedMiss)}`);
  assert(audit.some((record) => record.kind === "click" && record.state === "applied"),
    "external action 감사 이벤트가 없다");

  const missingTarget = await errorOf(() => automation.run(session, [
    { kind: "click", selector: "#missing", timeoutMs: 1, expectedRisk: "externalEffect" },
  ]));
  assert(missingTarget?.code === "BROWSER_AUTOMATION_ACTIONABILITY_TIMEOUT"
    && missingTarget.outcome === "notSent" && missingTarget.failedAction?.requestCount >= 1,
  "없는 target을 effect 전 actionability 실패로 분리하지 않았다");

  const duplicateTarget = await errorOf(() => automation.run(session, [
    { kind: "click", locator: { by: "css", value: ".duplicate" }, expectedRisk: "externalEffect" },
  ]));
  assert(duplicateTarget?.code === "BROWSER_AUTOMATION_STRICT_LOCATOR" && duplicateTarget.outcome === "notSent",
    "여러 target을 고른 semantic locator가 effect 전에 거부되지 않았다");

  const closedShadow = await errorOf(() => automation.run(session, [{
    kind: "click", locator: { by: "testId", value: "inside", shadow: "closed" }, expectedRisk: "externalEffect",
  }]));
  assert(closedShadow?.code === BROWSER_AUTOMATION_ERROR_CODES.invalidAction
    && /only open shadow roots/.test(closedShadow.message),
  "closed shadow root 경계가 명시적 unsupported 오류가 아니다");

  const semanticTarget = await automation.run(session, [
    { kind: "fill", locator: { by: "label", value: "Title" }, value: "semantic", expectedRisk: "externalEffect" },
  ]);
  assert(semanticTarget.actions[0].result.actionability?.polls >= 3
    && port.commands.some((entry) => entry.command.params?.expression?.includes('"by":"label"')),
  "semantic locator가 strict resolver와 actionability를 거치지 않았다");

  const actionContext = {
    situationRef: `situation:${"1".repeat(64)}`,
    worldRef: `world:${"2".repeat(64)}`,
    capabilityRef: `capability:${"3".repeat(64)}`,
  };
  const originalAssertActionContext = automation._perception.assertActionContext;
  let authorityChecks = 0;
  automation._perception.assertActionContext = () => {
    authorityChecks += 1;
    if (authorityChecks === 2) {
      const error = new Error("capability expired at send boundary");
      error.code = "APX_CAPABILITY_STALE";
      error.outcome = "notSent";
      error.retryable = false;
      throw error;
    }
    return { worldRef: actionContext.worldRef, documentEpoch: port.contextEpoch };
  };
  const inputBeforeExpiry = port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length;
  const expiredAtBoundary = await errorOf(() => automation.run(session, [{
    kind: "click", selector: "#save", expectedRisk: "externalEffect", actionContext,
  }]));
  automation._perception.assertActionContext = originalAssertActionContext;
  const inputAfterExpiry = port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length;
  assert(expiredAtBoundary?.code === "APX_CAPABILITY_STALE" && expiredAtBoundary.outcome === "notSent"
    && authorityChecks === 2 && inputAfterExpiry === inputBeforeExpiry,
  "capability expiry가 first input send 직전 재검사에서 차단되지 않았다");

  let reissueCalls = 0;
  automation._perception.assertActionContext = () => ({ worldRef: actionContext.worldRef,
    documentEpoch: port.contextEpoch });
  const replacementLocator = automation._issueOpaqueLocator(session, port.contextEpoch, 11);
  port.contextEpoch += 1;
  automation._perception.reissueAction = async (ref, staleAction) => {
    reissueCalls += 1;
    return { action: Object.freeze({ ...staleAction,
      locatorRef: automation._issueOpaqueLocator(ref, port.contextEpoch, 11) }),
    convergence: Object.freeze({ reason: "documentReplacement", attempts: 2, effectRetries: 0,
      fromSituationRef: actionContext.situationRef, toSituationRef: `situation:${"4".repeat(64)}`,
      fromDocumentEpoch: port.contextEpoch - 1, toDocumentEpoch: port.contextEpoch }) };
  };
  const inputsBeforeReissue = port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length;
  const convergedDocument = await automation.run(session, [{
    kind: "click", locatorRef: replacementLocator, expectedRisk: "externalEffect", actionContext,
  }]);
  const inputsAfterReissue = port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length;
  assert(reissueCalls === 1 && convergedDocument.actions[0].convergence?.reason === "documentReplacement"
    && convergedDocument.actions[0].convergence?.protocol === "pyproc.actionConvergence"
    && convergedDocument.actions[0].convergence?.maxAttempts === 2
    && convergedDocument.actions[0].convergence?.reobservations === 1
    && convergedDocument.actions[0].convergence?.effectAttempts === 1
    && convergedDocument.actions[0].convergence?.effectRetries === 0
    && inputsAfterReissue === inputsBeforeReissue + 2,
  `proof-carrying action이 notSent 문서 교체에서만 한 번 재발급되지 않았다: ${JSON.stringify({
    reissueCalls, convergence: convergedDocument.actions[0].convergence,
    inputsBeforeReissue, inputsAfterReissue,
  })}`);

  const boundedLocator = automation._issueOpaqueLocator(session, port.contextEpoch, 11);
  automation._perception.reissueAction = async (ref, staleAction) => {
    reissueCalls += 1;
    const locatorRef = automation._issueOpaqueLocator(ref, port.contextEpoch, 11);
    port.contextEpoch += 1;
    return { action: Object.freeze({ ...staleAction, locatorRef }), convergence: Object.freeze({
      reason: "documentReplacement", attempts: 2, effectRetries: 0,
      fromSituationRef: actionContext.situationRef, toSituationRef: `situation:${"5".repeat(64)}`,
      fromDocumentEpoch: port.contextEpoch - 2, toDocumentEpoch: port.contextEpoch - 1,
    }) };
  };
  port.contextEpoch += 1;
  const reissuesBeforeBounded = reissueCalls;
  const boundedReplacement = await errorOf(() => automation.run(session, [{
    kind: "click", locatorRef: boundedLocator, expectedRisk: "externalEffect", actionContext,
  }]));
  assert(boundedReplacement?.code === "BROWSER_AUTOMATION_STALE_LOCATOR"
    && reissueCalls === reissuesBeforeBounded + 1
    && boundedReplacement.convergence?.reason === "targetUnavailable"
    && boundedReplacement.convergence?.attempts === 2
    && boundedReplacement.convergence?.effectAttempts === 0,
  "두 번째 문서 교체가 추가 effect retry로 반복되지 않았다");
  port.contextEpoch = 3;
  automation._perception.assertActionContext = originalAssertActionContext;
  delete automation._perception.reissueAction;

  let rotatedAtIdentity = false;
  port.afterCommand = (command) => {
    if (!rotatedAtIdentity && command.method === "Runtime.callFunctionOn"
      && command.params?.functionDeclaration?.includes("this === other")) {
      rotatedAtIdentity = true;
      port.contextEpoch += 1;
    }
  };
  const inputBeforeChild = port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length;
  const childReplaced = await automation.run(session, [{
    kind: "click", selector: "#save", expectedRisk: "externalEffect",
  }]);
  const inputAfterChild = port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length;
  assert(childReplaced.actions[0].state === "applied" && inputAfterChild === inputBeforeChild + 2,
    "child frame replacement blocked an unchanged main target before send");
  port.afterCommand = null;
  port.contextEpoch = 3;
  rotatedAtIdentity = false;

  port.afterCommand = (command) => {
    if (!rotatedAtIdentity && command.method === "Runtime.callFunctionOn"
      && command.params?.functionDeclaration?.includes("this === other")) {
      rotatedAtIdentity = true;
      port.contextEpoch += 1;
      port.mainDocumentEpoch += 1;
    }
  };
  const inputBeforeRotation = port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length;
  const rotatedDocument = await errorOf(() => automation.run(session, [{
    kind: "click", selector: "#save", expectedRisk: "externalEffect",
  }]));
  port.afterCommand = null;
  port.contextEpoch = 3;
  port.mainDocumentEpoch = 3;
  const inputAfterRotation = port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length;
  assert(rotatedDocument?.code === "APX_CAPABILITY_STALE" && rotatedDocument.outcome === "notSent"
    && inputAfterRotation === inputBeforeRotation,
  "document epoch rotation이 target binding recheck 뒤 input을 허용했다");

  const releaseFailureSession = sessionRef("release-failure");
  port.failPredicate = (command) => command.method === "Input.dispatchMouseEvent"
    && command.params?.type === "mouseReleased";
  const releaseFailureStart = port.commands.length;
  const releaseFailure = await errorOf(() => automation.run(releaseFailureSession, [{
    kind: "click", selector: "#save", expectedRisk: "externalEffect",
  }]));
  port.failPredicate = null;
  const releaseCommands = port.commands.slice(releaseFailureStart)
    .filter((entry) => entry.command.method === "Input.dispatchMouseEvent"
      && entry.command.params?.type === "mouseReleased");
  assert(releaseFailure?.code === "BROWSER_CONTROL_COMMAND_REJECTED"
    && releaseFailure.outcome === "outcomeUnknown" && releaseFailure.retryable === false
    && releaseFailure.safetyRelease?.state === "unknown"
    && releaseFailure.safetyRelease?.residualInputs?.includes("pointer:left")
    && releaseCommands.length === 2,
  "mouse release 실패가 independent safety release와 residual risk를 남기지 않았다");
  const quarantinedInputCount = port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length;
  const quarantined = await errorOf(() => automation.run(releaseFailureSession, [{
    kind: "click", selector: "#save", expectedRisk: "externalEffect",
  }]));
  assert(quarantined?.code === "BROWSER_INPUT_RELEASE_FAILED"
    && port.commands.filter((entry) => entry.command.method.startsWith("Input.")).length === quarantinedInputCount,
  "residual input session이 다음 effect 전에 quarantine되지 않았다");

  const cancelledController = new AbortController();
  port.afterCommand = (command) => {
    if (command.method === "Input.dispatchKeyEvent" && command.params?.type === "keyDown") {
      cancelledController.abort();
    }
  };
  const cancelledKeyStart = port.commands.length;
  const cancelledKey = await errorOf(() => automation.run(sessionRef("cancelled-key"), [{
    kind: "press", key: "Enter", expectedRisk: "externalEffect",
  }], { signal: cancelledController.signal }));
  port.afterCommand = null;
  const cancelledKeyUps = port.commands.slice(cancelledKeyStart)
    .filter((entry) => entry.command.method === "Input.dispatchKeyEvent" && entry.command.params?.type === "keyUp");
  assert(cancelledKey?.code === "BROWSER_CONTROL_COMMAND_CANCELLED"
    && cancelledKey.safetyRelease?.state === "released"
    && cancelledKey.safetyRelease?.residualInputs?.length === 0 && cancelledKeyUps.length === 1,
  "취소된 business signal과 독립된 key safety release가 실행되지 않았다");

  port.dialogOnClick = true;
  const dialogClick = await automation.run(session, [{
    kind: "click", selector: "#confirm", dialog: { decision: "dismiss" }, expectedRisk: "externalEffect",
  }]);
  port.dialogOnClick = false;
  assert(dialogClick.actions[0].result.dialog?.type === "confirm"
    && dialogClick.actions[0].result.dialog?.decision === "dismiss"
    && port.commands.some((entry) => entry.command.method === "Page.handleJavaScriptDialog"),
  "dialog 선언 click이 event와 command deadlock을 풀지 못했다");

  const popupClick = await automation.run(session, [{
    kind: "click", selector: "#popup", popup: true, expectedRisk: "externalEffect",
  }]);
  assert(popupClick.actions[0].result.popup?.targetRef === "target:popup"
    && !JSON.stringify(popupClick).includes("raw-target"),
  "popup 선언 click이 opaque target을 반환하지 않았다");

  const stateActions = await automation.run(session, [
    { kind: "cookieSet", name: "session", value: "secret", expectedRisk: "externalEffect" },
    { kind: "cookiesGet", expectedRisk: "read" },
    { kind: "cookieDelete", name: "session", expectedRisk: "externalEffect" },
    { kind: "storageSet", area: "local", key: "mode", value: "ready", expectedRisk: "externalEffect" },
    { kind: "storageGet", area: "local", expectedRisk: "read" },
    { kind: "storageRemove", area: "local", key: "mode", expectedRisk: "externalEffect" },
    { kind: "storageClear", area: "session", expectedRisk: "externalEffect" },
  ]);
  const cookieRead = stateActions.actions.find((entry) => entry.kind === "cookiesGet").result;
  const storageRead = stateActions.actions.find((entry) => entry.kind === "storageGet").result;
  assert(stateActions.actions.length === 7 && cookieRead.cookies[0].name === "session"
    && !JSON.stringify(cookieRead).includes("must-not-leak")
    && storageRead.entries[0].value === "ready",
  "cookie metadata 또는 bounded storage action 계약이 어긋났다");

  const widenedCookie = await errorOf(() => automation.run(session, [{
    kind: "cookieSet", name: "session", value: "secret", domain: "allowed.test", expectedRisk: "externalEffect",
  }]));
  assert(widenedCookie?.code === BROWSER_AUTOMATION_ERROR_CODES.invalidAction,
    "cookie domain scope 확장이 schema를 통과했다");

  port.failMethod = "Runtime.evaluate";
  port.failExpression = '"value":"#save"';
  const partial = await errorOf(() => automation.run(session, [
    { kind: "waitFor", selector: "#ready", expectedRisk: "read" },
    { kind: "click", selector: "#save", expectedRisk: "externalEffect" },
  ]));
  assert(partial?.failedActionIndex === 1 && partial.completed?.length === 1
    && partial.failedAction?.requestCount === 0 && partial.trace?.state === "failed"
    && partial.trace.steps.at(-1)?.commands.at(-1)?.method === "Runtime.evaluate",
  "pipeline 실패가 완료 prefix와 실패 index를 보존하지 않았다");
  port.failMethod = null;
  port.failExpression = null;

  const wrongRisk = await errorOf(() => automation.run(session, [
    { kind: "click", selector: "#save", expectedRisk: "read" },
  ]));
  assert(wrongRisk?.code === BROWSER_AUTOMATION_ERROR_CODES.invalidAction,
    "호출자가 고수준 action 위험도를 낮췄다");

  const otherSession = await errorOf(() => automation.run(sessionRef("b"), [
    { kind: "click", locatorRef, expectedRisk: "externalEffect" },
  ]));
  assert(otherSession?.code === "BROWSER_AUTOMATION_STALE_LOCATOR",
    "opaque locator가 session 경계를 넘어갔다");

  const refreshed = await automation.observe(session, { maxNodes: 10 });
  const staleLocator = refreshed.result.nodes[0].locatorRef;
  port.contextEpoch += 1;
  const replacedDocument = await errorOf(() => automation.run(session, [
    { kind: "click", locatorRef: staleLocator, expectedRisk: "externalEffect" },
  ]));
  assert(replacedDocument?.code === "BROWSER_AUTOMATION_STALE_LOCATOR"
    && port.commands.at(-1)?.command.method === "Page.getFrameTree",
  "document 교체 locator가 external command 전에 거부되지 않았다");

  const connectionCalls = [];
  const transport = new NodeCdpTransport({
    async send(method, params, rawSessionId) {
      connectionCalls.push({ method, params, rawSessionId });
      if (method === "Target.attachToTarget") return { sessionId: "raw-session" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { url: "http://allowed.test/app" } } };
      return {};
    },
    subscribe() { return () => {}; },
    close() {},
  });
  const transportSession = await transport.attach("raw-target");
  assert(connectionCalls.map((entry) => entry.method).join(",")
    === "Target.attachToTarget,Page.enable,Target.setAutoAttach"
    && connectionCalls[2].params.filter?.length === 1
    && connectionCalls[2].params.filter[0].type === "iframe",
  "transport attach가 Page event와 iframe 자식 세션을 활성화하지 않았다");
  connectionCalls.length = 0;
  await transport.describe(transportSession);
  assert(connectionCalls.map((entry) => entry.method).join(",") === "Page.getFrameTree",
    "target 권한 재검사가 title Runtime.evaluate 왕복을 남겼다");

  const mcpPort = new FakePort();
  let openedWith = null;
  const fakeBroker = {
    port: mcpPort,
    inspect: () => ({ transport: "fake", listener: null }),
    listTargets: async () => [],
    openTarget: async (...args) => { openedWith = args; return { targetRef: "target:opened" }; },
    closeTarget: async (targetRef) => ({ closed: true, targetRef }),
    attach: async () => session,
    command: (ref, command, options) => mcpPort.send(ref, command, options),
    detach: async () => {},
    close: async () => {},
  };
  let brokerStarts = 0;
  const mcp = new McpBrowserControl({
    profileDir: join(tmpdir(), "fake-profile"),
    config,
    brokerFactory: async () => { brokerStarts += 1; return fakeBroker; },
    auditWriter: () => {},
  });
  const rawDenied = await errorOf(() => mcp.invoke("browserCommand", {
    sessionRef: session,
    method: "Runtime.evaluate",
    params: { expression: "1" },
    expectedRisk: "externalEffect",
  }));
  assert(rawDenied?.code === "BROWSER_CONTROL_PERMISSION_DENIED" && mcpPort.commands.length === 0,
    "고수준 Runtime method가 raw browserCommand로 전송됐다");
  const openDenied = await errorOf(() => mcp.invoke("browserOpen", { url: "http://allowed.test/app" }));
  assert(openDenied?.code === "BROWSER_CONTROL_PERMISSION_DENIED",
    "browserOpen 호출별 external risk 확인이 없다");
  assert(brokerStarts === 0, "전송 전 permission 거부가 CDP broker를 불필요하게 시작했다");
  const closeDenied = await errorOf(() => mcp.invoke("browserClose", { targetRef: "target:opened" }));
  assert(closeDenied?.code === "BROWSER_CONTROL_PERMISSION_DENIED" && brokerStarts === 0,
    "browserClose 호출별 external risk 확인이 없다");
  await mcp.invoke("browserOpen", { url: "http://allowed.test/app", expectedRisk: "externalEffect" });
  assert(openedWith?.[1]?.waitUntil === "commit", "browserOpen 기본 완료 경계가 navigation commit이 아니다");
  await mcp.invoke("browserOpen", {
    url: "http://allowed.test/app", expectedRisk: "externalEffect", waitUntil: "load",
  });
  assert(openedWith?.[1]?.waitUntil === "load", "browserOpen의 명시적 load 경계가 broker로 전달되지 않았다");
  const mcpInspection = await mcp.invoke("browserInspect", {});
  assert(mcpInspection.resources.targets === 0 && mcpInspection.resources.sessions === 0
    && mcpInspection.resources.locators === 0 && mcpInspection.resources.continuations === 0
    && mcpInspection.resources.artifacts === 0 && mcpInspection.resources.transport.sessions === 0
    && Object.values(mcpInspection.resources.perception).every((value) => value === 0),
  "browserInspect가 owner별 bounded resource 기준선을 공개하지 않았다");
  await mcp.close();

  const serverSource = await readFile(new URL("../../scripts/mcpSandboxServer.mjs", import.meta.url), "utf8");
  const productSource = await readFile(new URL("../../scripts/controlProtocol/controlProduct.mjs", import.meta.url), "utf8");
  for (const duplicate of ["BROWSER_SESSION_SCHEMA", "function browserControlConfig", "const BROWSER_TOOLS = ["]) {
    assert(!serverSource.includes(duplicate) && !productSource.includes(duplicate),
      `Control composition root에 browser SSOT 중복이 남았다: ${duplicate}`);
  }
  assert(serverSource.includes('from "./controlProtocol/controlProduct.mjs"')
    && productSource.includes('from "../browserControl/index.js"')
    && !productSource.includes('from "../browserControl/mcpBrowserControl.js"'),
  "Control composition root가 repository browser-control surface를 우회했다");
  automation.close();
  await artifactStore.close();
  return true;
}
