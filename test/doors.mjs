// THE DOORS test: PICO_MCP_SURFACE=doors exposes ONLY the intent facade — 18 tools (16 doors +
// validate_toolchain + ensure_pico_cli); the doors orchestrate the full surface through the
// internal child server.
// Run: npm run test:doors
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { VERIFY_APK_TEARDOWN_MS } from "../dist/verifyapk.js";
import * as doorsModule from "../dist/doors.js";
import { decodeDomainValue } from "../dist/innerclient.js";
import * as plannerModule from "../dist/planner.js";
import { innerFailureDetail } from "../dist/fleetbuild.js";
import { createManagedRuntimeHarness } from "./helpers/picocli-managed-fixture.mjs";

const {
  briefIdOf,
  loopFailureSignature,
  loopCriteriaInEvidenceSafeOrder,
  loopSpecMutated,
  loopRepairSelection,
  loopUnmeasurableFix,
  loopVisualOutcome,
  loopNeedsLookHonesty,
  loopAcceptanceEvidence,
  isPositiveLookedEntry,
  buildAppDoorStatus,
} = doorsModule;
const { replanMutationStatus } = plannerModule;

let failures = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const fail = (m) => { console.log(`  FAIL ${m}`); failures++; };

if (isPositiveLookedEntry({ evidenceType: "vision_verified" })
    && isPositiveLookedEntry({ evidenceType: "device_verified", deviceOutcome: "pass", deviceFeature: "controller_ray", deviceLineage: { status: "validated" } })
    && !isPositiveLookedEntry({ evidenceType: "device_verified", deviceOutcome: "fail", deviceFeature: "controller_ray", deviceLineage: { status: "validated" } })
    && !isPositiveLookedEntry({ evidenceType: "device_verified", deviceOutcome: "pass", deviceFeature: "controller_ray" }))
  ok("pico_next treats device PASS as positive proof and preserves device FAIL as negative evidence");
else fail("pico_next blurs a device-verified failure into positive visual proof");

// The governing rule reserves "verified" for a frame somebody LOOKED at. Door 1's calibrated eye
// is useful auto_judged evidence, but its PASS cannot mint a human-seen status string.
if (typeof buildAppDoorStatus !== "function") {
  fail("pico_build_app has no evidence-scoped status helper");
} else {
  const receipt = { status: "recorded", receiptId: "a".repeat(64), receiptPath: "/tmp/receipt.json", capturePath: "/tmp/frame.png" };
  const recordedPass = buildAppDoorStatus({ built: true, installed: true, artifact: "/tmp/frame.png", receipt, verdict: "PASS", visualLedger: { status: "recorded" } });
  const unrecordedPass = buildAppDoorStatus({ built: true, installed: true, artifact: "/tmp/frame.png", receipt, verdict: "PASS", visualLedger: { status: "rejected" } });
  const noCapture = buildAppDoorStatus({ built: true, installed: true, verdict: "ESCALATE" });
  const notInstalled = buildAppDoorStatus({ built: true, installed: false });
  const unboundCapture = buildAppDoorStatus({ built: true, installed: true, artifact: "/tmp/mutable.png", verdict: "PASS", visualLedger: { status: "recorded" } });
  if (recordedPass === "auto-judged-needs-look"
      && unrecordedPass === "built-needs-look"
      && noCapture === "built-no-capture"
      && notInstalled === "built-not-installed"
      && unboundCapture === "built-no-capture"
      && ![recordedPass, unrecordedPass, noCapture, notInstalled].includes("verified"))
    ok("pico_build_app requires a receipt-bound capture and never labels an unlooked calibrated-eye result verified");
  else fail(`pico_build_app status overclaims sight: ${JSON.stringify({ recordedPass, unrecordedPass, noCapture, notInstalled, unboundCapture })}`);
}

// Receipt identity is part of the delivered MCP-door contract, not merely a fleet implementation
// detail. Exercise the real registered Door 1 and pico_loop handlers with an injected inner-tool
// execution lane so this test cannot start Gradle, adb, an emulator, or a device.
if (doorsModule.registerDoorTools.length < 2) {
  fail("pico_build_app/pico_loop registration has no injected inner-call seam for receipt tests");
} else {
  const receiptHome = fs.mkdtempSync(path.join(os.tmpdir(), "pico-door-receipt-"));
  const previousHome = process.env.HOME;
  process.env.HOME = receiptHome;
  const receiptCapture = path.join(receiptHome, "ledger", "artifacts", `${"a".repeat(64)}.png`);
  const receiptId = "b".repeat(64);
  const receiptPath = path.join(receiptHome, "run-receipts", `${receiptId}.json`);
  const fleetResult = {
    id: "fixture",
    built: true,
    installed: true,
    concluded: true,
    verdict: "ESCALATE",
    artifact: receiptCapture,
    receipt: {
      status: "recorded",
      receiptId,
      receiptPath,
      capturePath: receiptCapture,
      sourceCapturePath: path.join(receiptHome, "captures", "unique.png"),
      captureSha256: "a".repeat(64),
      evidenceType: "structural",
      lookRequired: true,
    },
    visualChecks: [],
    visualJudgeNote: "fixture escalation",
    visualLedger: null,
    notes: [],
  };
  let injectedFleetResult = fleetResult;
  let injectedRecordArgs = null;
  let injectedLedgerFailure = null;
  const injectedCall = async (name, args) => {
    if (name === "plan_app_spec") return { status: "ok", spec: { meta: { packageName: "com.example.fixture" } } };
    if (name === "fleet_build") return { status: "ok", results: [injectedFleetResult] };
    if (name === "record_verification") {
      injectedRecordArgs = args;
      // a failed ledger lane reaches the loop as the domain lane's error payload (production decoder)
      if (injectedLedgerFailure) return decodeDomainValue("record_verification", { content: [{ type: "text", text: injectedLedgerFailure }], isError: true });
      return { status: "recorded", entry: { evidenceType: args.evidenceType } };
    }
    throw new Error(`unexpected injected door call: ${name}`);
  };
  const receiptServer = new McpServer({ name: "door-receipt-test", version: "0.0.0" });
  doorsModule.registerDoorTools(receiptServer, { call: injectedCall });
  const [receiptClientTransport, receiptServerTransport] = InMemoryTransport.createLinkedPair();
  const receiptClient = new Client({ name: "door-receipt-test", version: "0.0.0" });
  await receiptServer.connect(receiptServerTransport);
  await receiptClient.connect(receiptClientTransport);
  try {
    const buildBrief = "receipt fixture";
    const expectedBuildProjectDir = path.join(receiptHome, "AndroidStudioProjects", `fleet-${briefIdOf(buildBrief)}-native`);
    const built = await receiptClient.callTool({
      name: "pico_build_app",
      arguments: { brief: buildBrief, draftSpec: { meta: { packageName: "com.example.fixture" } } },
    });
    const builtOut = JSON.parse(built.content[0].text);
    if (builtOut.receiptId === receiptId && builtOut.receiptPath === receiptPath && builtOut.capture === receiptCapture
        && builtOut.projectDir === expectedBuildProjectDir && path.isAbsolute(builtOut.projectDir))
      ok("pico_build_app returns the fleet receipt identity, exact capture, and usable absolute project path");
    else fail(`pico_build_app dropped or rewrote fleet receipt identity: ${JSON.stringify(builtOut).slice(0, 360)}`);

    const record = await receiptClient.callTool({
      name: "pico_record",
      arguments: {
        app: "com.example.fixture",
        claim: "synthetic Door receipt-forwarding fixture",
        evidenceType: "vision_verified",
        artifactPath: receiptCapture,
        attestation: "Synthetic forwarding text only; no rendered LOOK is claimed.",
        runReceiptId: receiptId,
      },
    });
    const recordOut = JSON.parse(record.content[0].text);
    if (recordOut.status === "recorded" && injectedRecordArgs?.runReceiptId === receiptId
        && injectedRecordArgs?.artifactPath === receiptCapture && injectedRecordArgs?.evidenceType === "vision_verified")
      ok("pico_record forwards the build receipt ID with the exact looked-capture record request");
    else fail(`pico_record dropped receipt binding fields: ${JSON.stringify({ recordOut, injectedRecordArgs }).slice(0, 420)}`);

    const loopGoal = "receipt loop fixture";
    const expectedLoopProjectDir = path.join(receiptHome, "AndroidStudioProjects", `fleet-${briefIdOf(loopGoal)}-native`);
    const looped = await receiptClient.callTool({
      name: "pico_loop",
      arguments: { goal: loopGoal, draftSpec: { meta: { packageName: "com.example.fixture" } }, acceptance: [{ kind: "visual" }], budget: { iterations: 1 } },
    });
    const loopedOut = JSON.parse(looped.content[0].text);
    if (loopedOut.status === "built-needs-look" && loopedOut.receiptId === receiptId
        && loopedOut.receiptPath === receiptPath && loopedOut.capture === receiptCapture
        && loopedOut.projectDir === expectedLoopProjectDir && path.isAbsolute(loopedOut.projectDir)
        && loopedOut.remainingLookObligation?.[0]?.artifact === receiptCapture)
      ok("pico_loop carries the receipt identity, exact capture, and usable absolute project path through its exit");
    else fail(`pico_loop dropped or rewrote fleet receipt identity: ${JSON.stringify(loopedOut).slice(0, 420)}`);

    // C5 fix round 1: a failed ledger lane is disclosed with the tool's OWN words first. The
    // {"status":"error",…} payload wrapper must not lead the detail and eat its 200-char budget.
    injectedLedgerFailure = "ledger root is read-only: EACCES /fixture/ledgers/com.example.fixture.json";
    const ledgerFailed = await receiptClient.callTool({
      name: "pico_loop",
      arguments: { goal: loopGoal, draftSpec: { meta: { packageName: "com.example.fixture" } }, acceptance: [{ kind: "visual" }], budget: { iterations: 1 } },
    });
    const ledgerFailedOut = JSON.parse(ledgerFailed.content[0].text);
    const ledgerDetail = ledgerFailedOut.iterationsLog?.[0]?.ledger ?? "";
    if (ledgerDetail.startsWith(`NOT recorded: ${injectedLedgerFailure}`) && !/"status":"error"/.test(ledgerDetail))
      ok("pico_loop discloses a failed ledger lane with the tool's own words first");
    else fail(`pico_loop ledger detail wraps or hides the tool's words: ${JSON.stringify({ ledgerDetail, status: ledgerFailedOut.status }).slice(0, 360)}`);
    injectedLedgerFailure = null;

    injectedFleetResult = { ...fleetResult, concluded: false, artifact: null, receipt: null, notes: ["after-install failed"] };
    const receiptless = await receiptClient.callTool({
      name: "pico_loop",
      arguments: { goal: "receiptless loop fixture", draftSpec: { meta: { packageName: "com.example.fixture" } }, acceptance: [{ kind: "visual" }], budget: { iterations: 1 }, onFail: "stop" },
    });
    const receiptlessOut = JSON.parse(receiptless.content[0].text);
    if (receiptlessOut.status === "failed" && receiptlessOut.capture === null
        && receiptlessOut.receiptId === null && receiptlessOut.receiptPath === null)
      ok("pico_loop cannot accept a receiptless run and returns explicit null receipt identity");
    else fail(`pico_loop treated a receiptless run as concluded: ${JSON.stringify(receiptlessOut).slice(0, 420)}`);
  } finally {
    await receiptClient.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(receiptHome, { recursive: true, force: true });
  }
}

// ── partial injection (fix wave, 2026-09-15) — no process ──
// A call-only fixture server (`{ call }` without `callRaw`) has no seam for the two raw-lane doors.
// Before this fix doorCallRaw fell back to inner(), so pico_look on such a server spawned the REAL
// inner full-surface server — the bypass the C5 base RED run demonstrated. The adapter must now
// refuse at the seam with its own failure envelope naming the missing callRaw. PICO_ADB is pinned
// to an exit-1 stub for the block, so a run against an old adapter is RED without touching
// hardware (its pico_look would come back as a forwarded screencap failure, not this envelope).
{
  const partialTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pico-door-partial-"));
  const partialAdbStub = path.join(partialTmp, "adb");
  fs.writeFileSync(partialAdbStub, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const previousPartialAdb = process.env.PICO_ADB;
  process.env.PICO_ADB = partialAdbStub;
  const domainCalls = [];
  const callOnly = async (name, args = {}) => { domainCalls.push({ name, args }); return { status: "ok", fixture: name }; };
  const partialServer = new McpServer({ name: "doors-partial-fixture", version: "0.0.0" });
  doorsModule.registerDoorTools(partialServer, { call: callOnly });
  const [partialClientTransport, partialServerTransport] = InMemoryTransport.createLinkedPair();
  await partialServer.connect(partialServerTransport);
  const partialClient = new Client({ name: "doors-partial-test", version: "0.0.0" });
  await partialClient.connect(partialClientTransport);
  try {
    const rawDoors = [
      ["pico_look", {}],
      ["pico_verify_app", { apkPath: "/tmp/fixture.apk", packageName: "com.example.fixture", serial: "fixture-partial-0001" }],
    ];
    for (const [name, args] of rawDoors) {
      const result = await partialClient.callTool({ name, arguments: args });
      let payload = null;
      try { payload = JSON.parse(result.content?.[0]?.text ?? ""); } catch { payload = null; }
      const error = payload?.error ?? "";
      if (payload?.status === "error" && /callRaw/.test(error) && /pico_look/.test(error) && /pico_verify_app/.test(error)
          && /call-only/.test(error) && domainCalls.length === 0)
        ok(`${name} on a call-only fixture server refuses with the door failure envelope naming the missing callRaw seam (no inner call, no domain call)`);
      else fail(`${name} on a call-only fixture server did not refuse at the seam: ${JSON.stringify({ result, domainCalls }).slice(0, 400)}`);
    }
    // …while the domain lane on the same server still runs through the injected call.
    const domain = await partialClient.callTool({ name: "pico_emulator", arguments: { action: "status" } });
    const domainOut = (() => { try { return JSON.parse(domain.content?.[0]?.text ?? ""); } catch { return null; } })();
    if (!domain.isError && domainOut?.fixture === "emulator_status" && domainCalls.length === 1 && domainCalls[0].name === "emulator_status")
      ok("a call-only fixture server still serves domain-lane doors through the injected call");
    else fail(`the domain lane on a call-only fixture server drifted: ${JSON.stringify({ domain, domainCalls }).slice(0, 300)}`);
  } finally {
    await partialClient.close();
    if (previousPartialAdb === undefined) delete process.env.PICO_ADB; else process.env.PICO_ADB = previousPartialAdb;
    fs.rmSync(partialTmp, { recursive: true, force: true });
  }
}

// ── every door through its seam (host completion T1, 2026-09-16) — no process ──
// A fixture server with NO lane at all (`{}`) must be refused by EVERY door at the seam. Nine
// doors used to call the shared inner client directly, so a fixture that injected only `call`
// still spawned the REAL inner full-surface server for them — which then ran against whatever
// adb, HOME and CLI state this process inherited. The block is hermetic against a regressed
// adapter: PICO_ADB is an exit-1 stub (no hardware), HOME is a scratch dir (no real ledgers,
// briefs or managed store), CLI use is disabled (no registry contact), pico_loop's draftSpec is
// invalid on purpose (plan-failed before any fleet build), and every call is bounded so a door
// that reaches the real inner server fails this block instead of waiting on it.
{
  const seamTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pico-door-seam-"));
  const seamAdbStub = path.join(seamTmp, "adb");
  fs.writeFileSync(seamAdbStub, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const seamHome = path.join(seamTmp, "home");
  fs.mkdirSync(seamHome, { recursive: true });
  const previousSeamEnv = { PICO_ADB: process.env.PICO_ADB, HOME: process.env.HOME, PICO_MCP_CLI_POLICY: process.env.PICO_MCP_CLI_POLICY };
  process.env.PICO_ADB = seamAdbStub;
  process.env.HOME = seamHome;
  process.env.PICO_MCP_CLI_POLICY = "disabled";
  // pico_place reads its semantic scene BEFORE reaching the seam, so it gets a real (empty) one.
  const seamScene = path.join(seamTmp, "scene.json");
  fs.writeFileSync(seamScene, JSON.stringify({ objects: [], floorY: 0, bounds: { min: [0, 0, 0], max: [1, 1, 1] } }));
  // Minimal schema-valid arguments per door: enough to pass zod and reach the handler's seam call.
  const minimalArgs = {
    pico_build_app: { brief: "seam fixture" },
    pico_scan_world: { splatPath: path.join(seamTmp, "no-such.ply") },
    pico_place: { semanticScenePath: seamScene, label: "counter" },
    pico_look: {},
    pico_verify_app: { apkPath: path.join(seamTmp, "no-such.apk"), packageName: "com.example.fixture", serial: "fixture-seam-0001" },
    pico_measure: { capturePath: path.join(seamTmp, "no-such.png"), targets: [{ name: "a", colorKey: [1, 0, 0], expectedPosition: [0, 0, -1] }] },
    pico_perf: { packageName: "com.example.fixture" },
    pico_sdk: { symbol: "Entity" },
    pico_doctor: {},
    pico_ship: { app: "com.example.fixture" },
    pico_capabilities: {},
    pico_fix: { error: "seam fixture" },
    pico_record: { app: "com.example.fixture", claim: "seam fixture", evidenceType: "vision_verified" },
    pico_emulator: { action: "status" },
    pico_next: {},
    pico_loop: { goal: "seam fixture", draftSpec: { meta: { appName: "SeamFixture" } }, acceptance: [{ kind: "visual" }] },
  };
  const bare = new McpServer({ name: "doors-bare-fixture", version: "0.0.0" });
  doorsModule.registerDoorTools(bare, {});
  const [bareClientTransport, bareServerTransport] = InMemoryTransport.createLinkedPair();
  await bare.connect(bareServerTransport);
  const bareClient = new Client({ name: "doors-bare-test", version: "0.0.0" });
  await bareClient.connect(bareClientTransport);
  try {
    const names = (await bareClient.listTools()).tools.map((t) => t.name).sort();
    const driven = Object.keys(minimalArgs).sort();
    if (JSON.stringify(names) === JSON.stringify(driven)) ok(`the bare fixture server registers exactly the ${names.length} doors this block drives`);
    else fail(`the bare fixture server's doors differ from the driven set (a new door needs minimal args here): ${JSON.stringify({ names, driven })}`);
    let refusedAtSeam = 0;
    for (const name of names) {
      let result;
      try {
        result = await bareClient.callTool({ name, arguments: minimalArgs[name] ?? {} }, undefined, { timeout: 10_000 });
      } catch (error) {
        fail(`${name}: no answer within 10 s (or the call threw) — a door on a lane-less fixture must refuse at the seam, not reach the inner server: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      let payload = null;
      try { payload = JSON.parse(result.content?.[0]?.text ?? ""); } catch { payload = null; }
      if (payload?.status === "error" && /dependencies\.call|dependencies\.callRaw/.test(payload.error ?? "")) refusedAtSeam++;
      else fail(`${name}: a door on a lane-less fixture must refuse through the seam, got ${JSON.stringify(payload ?? result).slice(0, 200)}`);
    }
    if (refusedAtSeam === names.length) ok(`every door refuses through the seam on a {} fixture (${refusedAtSeam}/${names.length})`);
    else fail(`only ${refusedAtSeam}/${names.length} doors refused through the seam on a {} fixture`);

    // Source-level: the only inner() call sites left in doors.ts are the two lane fallbacks and innerCall().
    const source = fs.readFileSync(new URL("../src/doors.ts", import.meta.url), "utf8");
    const sites = source.match(/await inner\(\)/g) ?? [];
    if (sites.length === 3) ok("doors.ts has exactly three inner() sites (innerCall, doorCall, doorCallRaw)");
    else fail(`doors.ts has ${sites.length} inner() sites; expected exactly three (innerCall, doorCall, doorCallRaw)`);
  } finally {
    await bareClient.close();
    await bare.close();
    for (const [key, value] of Object.entries(previousSeamEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(seamTmp, { recursive: true, force: true });
  }
}

// ── C5 result lanes (2026-09-15) — no process ──
// The door adapter must never launder an inner tool's isError into a success payload, and the
// artifact-forwarding doors (pico_look, pico_verify_app) must carry image/resource blocks and
// structuredContent verbatim. Exercised through the REAL registered doors with an injected raw
// inner lane. `legacyCall` reproduces the pre-C5 text-only decoder for doors that already honored
// the injected seam. The pre-C5 pico_look/pico_verify_app/pico_emulator bypassed the seam and
// spawned a REAL inner server (observed in the 2026-09-15 RED run), so PICO_ADB is pinned to an
// exit-1 stub for the block: a run against an old adapter is RED without touching hardware.
{
  const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const laneTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pico-door-lanes-"));
  const laneAdbStub = path.join(laneTmp, "adb");
  fs.writeFileSync(laneAdbStub, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const previousPicoAdb = process.env.PICO_ADB;
  process.env.PICO_ADB = laneAdbStub;
  const responses = new Map();
  const rawCalls = [];
  const callRaw = async (name, args = {}) => {
    rawCalls.push({ name, args });
    const response = responses.get(name);
    if (!response) throw new Error(`lane fixture has no response for ${name}`);
    return structuredClone(response);
  };
  const legacyCall = async (name, args = {}) => {
    const r = await callRaw(name, args);
    const text = (r.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
    try { return JSON.parse(text); } catch { return text; }
  };
  const laneServer = new McpServer({ name: "doors-lane-fixture", version: "0.0.0" });
  doorsModule.registerDoorTools(laneServer, { call: legacyCall, callRaw });
  const [laneClientTransport, laneServerTransport] = InMemoryTransport.createLinkedPair();
  await laneServer.connect(laneServerTransport);
  const laneClient = new Client({ name: "doors-lane-test", version: "0.0.0" });
  await laneClient.connect(laneClientTransport);
  const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  try {
    // raw lane — structured success with an image block survives byte-for-byte
    const captured = {
      content: [
        { type: "image", data: PNG_1x1, mimeType: "image/png" },
        { type: "text", text: JSON.stringify({ status: "captured", path: "/tmp/pico-render/canonical.png" }, null, 2) },
      ],
      structuredContent: { status: "captured", path: "/tmp/pico-render/canonical.png" },
    };
    responses.set("capture_canonical", captured);
    const look = await laneClient.callTool({ name: "pico_look", arguments: {} });
    if (sameJson(look.content, captured.content) && sameJson(look.structuredContent, captured.structuredContent) && !look.isError)
      ok("pico_look forwards an image block + structuredContent verbatim (raw lane)");
    else fail(`pico_look dropped inner content: ${JSON.stringify(look).slice(0, 300)}`);

    await laneClient.callTool({ name: "pico_look", arguments: {serial:"emulator-5678"} });
    if (sameJson(rawCalls.at(-1), {name:"capture_canonical",args:{serial:"emulator-5678"}}))
      ok("pico_look forwards the explicit target without changing it");
    else fail("pico_look lost the explicit serial");

    // raw lane — text-only failure keeps isError and the tool's own words (never {status:'ok', detail})
    const screencapFailed = { content: [{ type: "text", text: "screencap failed (code 1, 0 bytes). Is emulator-5554 running?" }], isError: true };
    responses.set("capture_canonical", screencapFailed);
    const lookFailed = await laneClient.callTool({ name: "pico_look", arguments: {} });
    if (lookFailed.isError === true && sameJson(lookFailed.content, screencapFailed.content))
      ok("pico_look forwards an inner isError text result as an error, not a success object");
    else fail(`pico_look laundered an inner error: ${JSON.stringify(lookFailed).slice(0, 300)}`);

    // raw lane — an embedded resource block survives verbatim
    const resourceResult = {
      content: [
        { type: "resource", resource: { uri: "file:///tmp/pico-render/canonical.png", mimeType: "image/png", blob: PNG_1x1 } },
        { type: "text", text: "canonical capture attached" },
      ],
    };
    responses.set("capture_canonical", resourceResult);
    const lookResource = await laneClient.callTool({ name: "pico_look", arguments: {} });
    if (sameJson(lookResource.content, resourceResult.content) && !lookResource.isError)
      ok("pico_look forwards an embedded resource block verbatim (raw lane)");
    else fail(`pico_look dropped a resource block: ${JSON.stringify(lookResource).slice(0, 300)}`);

    // raw lane — structured failure keeps isError AND structuredContent, and the door's args reach the tool
    const blocked = { content: [{ type: "text", text: "launch blocked by incumbent" }], structuredContent: { status: "attention", launched: false }, isError: true };
    responses.set("verify_pico_apk", blocked);
    const verify = await laneClient.callTool({ name: "pico_verify_app", arguments: { apkPath: "/tmp/fixture.apk", packageName: "com.example.fixture", serial: "fixture-lane-0001" } });
    const verifyArgs = rawCalls.at(-1);
    if (verify.isError === true && sameJson(verify.content, blocked.content) && sameJson(verify.structuredContent, blocked.structuredContent)
        && verifyArgs?.name === "verify_pico_apk" && sameJson(verifyArgs.args, { apkPath: "/tmp/fixture.apk", packageName: "com.example.fixture", serial: "fixture-lane-0001" }))
      ok("pico_verify_app forwards a structured failure verbatim (isError + structuredContent) with its args intact");
    else fail(`pico_verify_app lost the structured failure: ${JSON.stringify({ verify, verifyArgs }).slice(0, 400)}`);

    // domain lane — success keeps today's decoded-JSON contract
    responses.set("emulator_status", { content: [{ type: "text", text: JSON.stringify({ running: false, grpcDiscovery: null }) }] });
    const status = await laneClient.callTool({ name: "pico_emulator", arguments: { action: "status" } });
    if (!status.isError && sameJson(JSON.parse(status.content[0].text), { running: false, grpcDiscovery: null }))
      ok("pico_emulator returns the decoded inner JSON object unchanged (domain lane success)");
    else fail(`pico_emulator domain success drifted: ${JSON.stringify(status).slice(0, 300)}`);

    // domain lane — text-only failure becomes the documented status:error payload, marked isError
    responses.set("emulator_status", { content: [{ type: "text", text: "adb not found on PATH" }], isError: true });
    const statusFailed = await laneClient.callTool({ name: "pico_emulator", arguments: { action: "status" } });
    const statusFailedOut = JSON.parse(statusFailed.content[0].text);
    if (statusFailed.isError === true && statusFailedOut.status === "error" && statusFailedOut.error === "adb not found on PATH"
        && statusFailedOut.tool === "emulator_status" && typeof statusFailedOut.fix === "string")
      ok("pico_emulator carries an inner isError as status:error with the tool's own words (domain lane), never {status:'ok', detail}");
    else fail(`pico_emulator laundered an inner error: ${JSON.stringify(statusFailed).slice(0, 300)}`);

    // domain lane — structured failure keeps structuredContent beside the text
    responses.set("emulator_status", { content: [{ type: "text", text: "boot refused" }], structuredContent: { running: false, reason: "already-online" }, isError: true });
    const structuredFailed = JSON.parse((await laneClient.callTool({ name: "pico_emulator", arguments: { action: "status" } })).content[0].text);
    if (structuredFailed.status === "error" && structuredFailed.error === "boot refused" && sameJson(structuredFailed.structuredContent, { running: false, reason: "already-online" }))
      ok("pico_emulator keeps a structured failure's structuredContent beside the inner error text");
    else fail(`pico_emulator dropped structured failure content: ${JSON.stringify(structuredFailed).slice(0, 300)}`);

    // domain lane — a structured SUCCESS decodes the text block (intentional: structuredContent is raw-lane data)
    responses.set("emulator_status", {
      content: [{ type: "text", text: JSON.stringify({ running: true, serial: "emulator-5554" }) }],
      structuredContent: { running: true, serial: "emulator-5554", extra: "structured-only" },
    });
    const structuredSuccess = await laneClient.callTool({ name: "pico_emulator", arguments: { action: "status" } });
    if (!structuredSuccess.isError && sameJson(JSON.parse(structuredSuccess.content[0].text), { running: true, serial: "emulator-5554" }))
      ok("pico_emulator decodes a structured success from its text block (documented domain-lane semantics)");
    else fail(`pico_emulator structured-success decoding drifted: ${JSON.stringify(structuredSuccess).slice(0, 300)}`);

    // domain lane — pico_perf carries an EXPLICIT device through to perf_diagnose (host completion
    // T5). The door forwarded only packageName/durationSec, and zod strips what a schema does not
    // declare, so a caller on a multi-device host could not say which device to profile: every
    // door-driven run silently went to the wrapper's default target.
    responses.set("perf_diagnose", {
      content: [{ type: "text", text: JSON.stringify({ status: "ok", requestedDevice: "fixture-serial", measurement: "missing" }) }],
    });
    const perfExplicit = await laneClient.callTool({
      name: "pico_perf",
      arguments: { packageName: "com.example.fixture", durationSec: 10, device: "fixture-serial" },
    });
    const perfExplicitCall = rawCalls.at(-1);
    if (!perfExplicit.isError && perfExplicitCall?.name === "perf_diagnose"
        && sameJson(perfExplicitCall.args, { packageName: "com.example.fixture", durationSec: 10, device: "fixture-serial" }))
      ok("pico_perf forwards an explicit device verbatim to perf_diagnose");
    else fail(`pico_perf dropped or rewrote the explicit device: ${JSON.stringify({ forwarded: perfExplicitCall, result: perfExplicit }).slice(0, 400)}`);

    // …and omitting it forwards NO device key, so the wrapper's documented default still decides.
    const perfDefault = await laneClient.callTool({ name: "pico_perf", arguments: { packageName: "com.example.fixture" } });
    const perfDefaultCall = rawCalls.at(-1);
    if (!perfDefault.isError && perfDefaultCall?.name === "perf_diagnose"
        && sameJson(perfDefaultCall.args, { packageName: "com.example.fixture" })
        && !Object.hasOwn(perfDefaultCall.args, "device"))
      ok("pico_perf with no device forwards no device key (the wrapper's documented default target stands)");
    else fail(`pico_perf invented a device for a caller that named none: ${JSON.stringify(perfDefaultCall).slice(0, 300)}`);
  } finally {
    await laneClient.close();
    await laneServer.close();
    if (previousPicoAdb === undefined) delete process.env.PICO_ADB;
    else process.env.PICO_ADB = previousPicoAdb;
    fs.rmSync(laneTmp, { recursive: true, force: true });
  }
}

// ── P0 (2026-08-01) unit checks — no server, no emulator ──
// The old brief-id hash accumulated a*31+code unbounded, overflowed to Infinity around ~205 chars,
// and every long brief collided on briefId 'doorNaN' (com.fleet.doorNaN then failed scaffold's
// lowercase package regex). briefIdOf must stay /^door\d+$/ at any length.
const PACKAGE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/; // scaffold.ts's applicationId gate
const longBrief = "a grand museum hall of ancient artifacts with six pedestals, spinning relics, a docked start menu, and a scoreboard panel ".repeat(5).trim();
const longId = briefIdOf(longBrief);
if (longBrief.length >= 500 && /^door\d+$/.test(longId)) ok(`briefIdOf stays /^door\\d+$/ on a ${longBrief.length}-char brief (${longId})`);
else fail(`briefIdOf broke on a ${longBrief.length}-char brief: ${longId}`);
if (PACKAGE_RE.test(`com.fleet.${longId}`)) ok("com.fleet.<id> passes scaffold's package regex for the 500+ char brief");
else fail(`com.fleet.${longId} fails the package regex`);
if (briefIdOf(longBrief) === longId && briefIdOf(`${longBrief} with one more clause`) !== longId)
  ok("briefIdOf is deterministic and long briefs no longer all collide");
else fail("briefIdOf determinism/collision check failed");

// fleet_build's scaffold-failure note must surface the zod issue that names the root cause
// (the 150-char cut hid the doorNaN package rejection) and keep raw payloads to 600 chars.
const zodish = 'MCP error -32602: Invalid arguments for tool scaffold_spatial_app: [{"validation":"regex","code":"invalid_string","message":"Invalid","path":["packageName"]}]';
if (innerFailureDetail(zodish) === "packageName: Invalid") ok("innerFailureDetail surfaces the first zod issue as path: message");
else fail(`innerFailureDetail zod parse broken: ${innerFailureDetail(zodish)}`);
const longDetail = innerFailureDetail({ created: false, detail: "x".repeat(900) });
if (longDetail.length === 600 && longDetail.includes('"created":false')) ok("innerFailureDetail keeps 600 chars of an unparseable payload (was 150)");
else fail(`innerFailureDetail slice wrong: len ${longDetail.length}`);

// ── DOOR 16 pico_loop unit checks (no server) ──
// The no-progress detector compares consecutive failure SIGNATURES: same criteria failing with the
// same first-line details ⇒ the loop is not moving and must stop honestly instead of burning budget.
{
  const failing = [
    { kind: "visual", status: "fail", detail: "verdict FAIL: expected >=2 objects, saw 0\nsecond line varies " + Math.random() },
    { kind: "logcat", status: "fail", detail: "no match for 'rayCast HIT' within 20s" },
  ];
  const sigA = loopFailureSignature(failing);
  const sigB = loopFailureSignature([
    { kind: "visual", status: "fail", detail: "verdict FAIL: expected >=2 objects, saw 0\nDIFFERENT tail, same first line" },
    { kind: "logcat", status: "fail", detail: "no match for 'rayCast HIT' within 20s" },
  ]);
  if (sigA === sigB && typeof sigA === "string" && sigA.length > 0)
    ok("loopFailureSignature is stable across varying detail tails (first-line normalized)");
  else fail(`loopFailureSignature unstable: ${sigA} vs ${sigB}`);
  // Jittering measurements are the SAME wall: digits are normalized so a re-measured p5 (or a
  // varying count/pid) cannot defeat the two-identical-failures stop.
  const jitterA = loopFailureSignature([{ kind: "perf", status: "fail", detail: "appFps p5=43.2 below floor 60" }]);
  const jitterB = loopFailureSignature([{ kind: "perf", status: "fail", detail: "appFps p5=41.7 below floor 60" }]);
  if (jitterA === jitterB) ok("loopFailureSignature collapses jittering measurements (digit-normalized)");
  else fail(`jittering p5 defeats the no-progress detector: ${jitterA} vs ${jitterB}`);
  const sigC = loopFailureSignature([{ kind: "visual", status: "fail", detail: "verdict FAIL: frame is uniformly black" }]);
  if (sigC !== sigA) ok("loopFailureSignature distinguishes genuinely different failures");
  else fail("loopFailureSignature collides different failures");
  if (loopFailureSignature([{ kind: "structural", status: "pass" }]) === "")
    ok("loopFailureSignature is empty when nothing failed (passes never count as a signature)");
  else fail("loopFailureSignature should ignore passing criteria");
}

// Logcat criteria are consumed first even when the caller supplied structural first. The order
// dates from when a structural assert cleared logcat to isolate its Agent Bridge dump; assert_scene
// now opens its own marker window (host completion T4) and clears nothing, and the stable partition
// is kept so the exit report keeps its shape. Relative order stays stable within each group.
if (typeof loopCriteriaInEvidenceSafeOrder !== "function") {
  fail("pico_loop has no evidence-safe criterion ordering helper");
} else {
  const ordered = loopCriteriaInEvidenceSafeOrder([
    { kind: "structural", minEntities: 3 },
    { kind: "visual" },
    { kind: "logcat", pattern: "APP_READY" },
    { kind: "perf", minAppFpsP5: 60 },
    { kind: "logcat", pattern: "rayCast HIT" },
  ]);
  const order = ordered.map((criterion) => `${criterion.kind}:${criterion.pattern ?? "-"}`).join("|");
  if (order === "logcat:APP_READY|logcat:rayCast HIT|structural:-|visual:-|perf:-")
    ok("pico_loop consumes launch logcat before structural asserts can clear it");
  else fail(`mixed criteria remain order-dependent: ${order}`);
}

// replan_spec may mutate only verification metadata (for example the forward capture pose), for
// which recompileSubtree is legitimately empty. Progress is the spec delta, not a subtree count.
if (typeof loopSpecMutated !== "function") {
  fail("pico_loop has no full-spec mutation detector");
} else {
  const before = { verificationPlan: [{ claim: "hero", method: "capture", forwardFOVpose: { yawDeg: 30, pitchDeg: 0, targetZ: -2 } }] };
  const after = structuredClone(before);
  after.verificationPlan[0].forwardFOVpose.yawDeg = 0;
  if (loopSpecMutated(before, after) && !loopSpecMutated(before, structuredClone(before)))
    ok("pico_loop treats a camera-pose-only replan as real progress");
  else fail("pico_loop still equates empty recompileSubtree with an unchanged spec");
}

// replan_spec used to call an advisory-only changes[] entry "patched" even when the returned
// AppSpec was byte-for-byte unchanged. The status must describe an actual spec mutation.
if (typeof replanMutationStatus !== "function") {
  fail("replan_spec has no actual-mutation status helper");
} else {
  const alreadyLit = { scenes: [{ id: "main", lighting: { rig: "sun" } }] };
  const changed = structuredClone(alreadyLit);
  changed.scenes[0].lighting.rig = "fullRig";
  if (replanMutationStatus(alreadyLit, structuredClone(alreadyLit)) === "unchanged"
      && replanMutationStatus(alreadyLit, changed) === "patched")
    ok("replan_spec reports patched only when the AppSpec actually changes");
  else fail("replan_spec still treats advisory prose as an AppSpec patch");
}

// Generic structural/perf failures have no safe AppSpec mutation. They must not be laundered into
// build_failed (which replan_spec cannot repair). A missing logcat marker is also not repairable
// without an explicit action/trigger contract: changing an interaction cannot itself emit a line.
if (typeof loopRepairSelection !== "function") {
  fail("pico_loop has no repairability-aware failure selection");
} else {
  const selected = loopRepairSelection([
    { kind: "logcat", status: "fail", detail: "no logcat match for 'rayCast HIT' within 20s" },
    { kind: "structural", status: "fail", detail: '[{"check":"entity present: hero","pass":false}]' },
    { kind: "perf", status: "fail", detail: "appFps p5=43 below floor 60; GPU diagnosis unavailable" },
  ]);
  const unsupportedKinds = selected.unsupported.map((outcome) => outcome.kind).join(",");
  if (selected.failures.length === 0 && unsupportedKinds === "logcat,structural,perf")
    ok("pico_loop keeps undriven logcat/structural/perf failures manual");
  else fail(`pico_loop repair selection is still a one-shot build_failed dead end: ${JSON.stringify(selected)}`);

  const measuredBlack = loopVisualOutcome("FAIL", "/tmp/black.png", [], [
    { name: "notMostlyBlack", score: 0, hardFail: true, detail: "coverage 0.001 (MOSTLY BLACK)" },
  ]);
  const blackRepair = loopRepairSelection([measuredBlack]);
  if (blackRepair.failures[0]?.symptom === "not_rendering" && /notMostlyBlack/.test(measuredBlack.detail ?? ""))
    ok("pico_loop preserves fleet-shaped eye checks and repairs only a measured black/empty frame");
  else fail(`fleet eye details cannot reach a supported repair: ${JSON.stringify({ measuredBlack, blackRepair })}`);

  const colorAbsent = loopVisualOutcome("FAIL", "/tmp/color.png", [], [
    { name: "colorKeyCount", score: 0, hardFail: true, detail: "0/4 authored colors detected" },
  ]);
  const unsupportedVisual = loopRepairSelection([colorAbsent]);
  const unsupportedLog = loopRepairSelection([{ kind: "logcat", status: "fail", detail: "no logcat match for 'rayCast HIT' within 20s" }]);
  if (!unsupportedVisual.failures.length && unsupportedVisual.unsupported.length === 1
      && !unsupportedLog.failures.length && unsupportedLog.unsupported.length === 1)
    ok("pico_loop does not invent camera or interaction repairs from unsupported measured failures");
  else fail(`unsupported visual/logcat failures were assigned speculative repairs: ${JSON.stringify({ unsupportedVisual, unsupportedLog })}`);
}

// Unmeasurable is a class, not a diagnosis. Only a measured perf setup refusal earns the
// separately mutating setup remedy; structural/logcat/runtime gaps must keep their own lane.
if (typeof loopUnmeasurableFix !== "function") {
  fail("pico_loop has no provenance-aware unmeasurable-remedy helper");
} else {
  const structural = loopUnmeasurableFix([
    { kind: "structural", status: "unmeasurable", detail: "Agent Bridge unavailable" },
  ]);
  const perfRuntime = loopUnmeasurableFix([
    { kind: "perf", status: "unmeasurable", detail: "no app 3D frames", failureClass: "runtime" },
  ]);
  const perfSetup = loopUnmeasurableFix([
    { kind: "perf", status: "unmeasurable", detail: "utility payload absent", failureClass: "setup-required" },
  ]);
  if (!/ensure_pico_cli|args \["setup"\]/i.test(`${structural}\n${perfRuntime}`)
      && /ensure_pico_cli/i.test(perfSetup)
      && /args \["setup"\]/i.test(perfSetup))
    ok("pico_loop recommends CLI setup only for an explicitly classified perf setup refusal");
  else fail(`pico_loop applies setup to unrelated unmeasurable lanes: ${JSON.stringify({ structural, perfRuntime, perfSetup })}`);
}

// Only an actual ESCALATE verdict may be described as the calibrated eye escalating. A missing,
// unknown, or skipped verdict still creates an honest LOOK obligation, but it is not evidence that
// the eye ran or classified the frame.
if (typeof loopVisualOutcome !== "function" || typeof loopNeedsLookHonesty !== "function") {
  fail("pico_loop has no verdict-aware needs-look classifier");
} else {
  const escalated = loopVisualOutcome("ESCALATE", "/tmp/escalated.png", []);
  const unscored = loopVisualOutcome(undefined, "/tmp/unscored.png", []);
  const escalatedHonesty = loopNeedsLookHonesty([escalated]);
  const unscoredHonesty = loopNeedsLookHonesty([unscored]);
  if (escalated.status === "needs-look" && escalated.machineVerdict === "ESCALATE"
      && /ESCALATEd/.test(escalatedHonesty) && !/ESCALATEd/.test(unscoredHonesty)
      && /unscored/.test(unscoredHonesty))
    ok("pico_loop distinguishes an eye ESCALATE from an unscored look obligation");
  else fail(`needs-look reason overclaims the eye verdict: ${JSON.stringify({ escalated, unscored, escalatedHonesty, unscoredHonesty })}`);
}

if (typeof loopAcceptanceEvidence !== "function") {
  fail("pico_loop has no evidence-derived acceptance ceiling");
} else {
  const structuralOnly = loopAcceptanceEvidence([{ kind: "structural", status: "pass", detail: "3 entities" }], "FAIL");
  const recordedVisualPass = loopAcceptanceEvidence(
    [{ kind: "visual", status: "pass", machineVerdict: "PASS", recordedEvidence: true }],
    "PASS",
    { status: "recorded" },
  );
  const rejectedVisualPass = loopAcceptanceEvidence(
    [{ kind: "visual", status: "pass", machineVerdict: "PASS", recordedEvidence: false }],
    "PASS",
    { status: "rejected", reason: "corrupt ledger" },
  );
  if (structuralOnly.ceiling === "structural" && /did not include a visual PASS/.test(structuralOnly.honesty)
      && recordedVisualPass.ceiling === "auto_judged"
      && rejectedVisualPass.ceiling === "structural"
      && /not durably recorded/i.test(rejectedVisualPass.honesty))
    ok("pico_loop earns auto_judged only from a durably recorded visual PASS");
  else fail(`acceptance ceiling is not durable-evidence-derived: ${JSON.stringify({ structuralOnly, recordedVisualPass, rejectedVisualPass })}`);
}

const managedHarness = createManagedRuntimeHarness();
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  env: { ...managedHarness.env, PICO_MCP_SURFACE: "doors" },
});
const client = new Client({ name: "doors-test", version: "0.0.0" });
await client.connect(transport);

const toolDefinitions = (await client.listTools()).tools;
const tools = toolDefinitions.map((t) => t.name).sort();
const DOORS = ["pico_build_app", "pico_scan_world", "pico_place", "pico_look", "pico_verify_app", "pico_measure", "pico_perf", "pico_sdk", "pico_doctor", "pico_ship", "pico_capabilities", "pico_fix", "pico_record", "pico_emulator", "pico_next", "pico_loop"];
const expected = [...DOORS, "validate_toolchain", "ensure_pico_cli"].sort();
if (JSON.stringify(tools) === JSON.stringify(expected)) ok(`doors surface exposes exactly ${expected.length} tools`);
else fail(`surface mismatch — got [${tools.join(", ")}]`);

const picoShipDefinition = toolDefinitions.find((tool) => tool.name === "pico_ship");
const picoShipSchema = picoShipDefinition?.inputSchema;
if (picoShipSchema?.properties?.app?.pattern === "^[a-z0-9][a-z0-9._-]{0,199}$"
    && JSON.stringify(picoShipSchema?.properties?.lane?.enum) === JSON.stringify(["native", "web", "hybrid"])
    && picoShipSchema?.properties?.projectDir?.type === "string"
    && !picoShipSchema?.properties?.packageName
    && picoShipSchema?.required?.includes("app")
    && !picoShipSchema?.required?.includes("projectDir")
    && /digest-bound|receipt/i.test(picoShipDefinition?.description ?? "")
    && /release|signing|store/i.test(picoShipDefinition?.description ?? ""))
  ok("pico_ship exposes the exact app/lane/projectDir checklist contract and debug-only receipt boundary");
else fail(`pico_ship schema or receipt boundary drifted: ${JSON.stringify(picoShipDefinition)}`);

const picoRecordSchema = toolDefinitions.find((tool) => tool.name === "pico_record")?.inputSchema;
const picoRecordDescription = toolDefinitions.find((tool) => tool.name === "pico_record")?.description ?? "";
const picoRecordEvidenceTypes = picoRecordSchema?.properties?.evidenceType?.enum ?? [];
if (picoRecordSchema?.properties?.app?.pattern === "^[a-z0-9][a-z0-9._-]{0,199}$"
    && !picoRecordEvidenceTypes.includes("auto_judged")
    && !picoRecordEvidenceTypes.includes("usd_host_render")
    && picoRecordSchema?.properties?.deviceFeature?.pattern === "^[a-z0-9]+(?:_[a-z0-9]+)*$"
    && JSON.stringify(picoRecordSchema?.properties?.deviceOutcome?.enum) === JSON.stringify(["pass", "fail"])
    && picoRecordSchema?.properties?.runReceiptId?.pattern === "^[a-f0-9]{64}$"
    && /pico_build_app|receipt/i.test(picoRecordSchema?.properties?.runReceiptId?.description ?? "")
    && /exact|capture/i.test(picoRecordDescription))
  ok("pico_record advertises canonical keys, caller-recordable tiers, structured device outcomes, and exact receipt binding");
else fail(`pico_record advertises calls its inner ledger rejects: ${JSON.stringify(picoRecordSchema)}`);

// Explicit targeting is opt-in for historical LOOK; the new session requires it.
const picoLookDefinition = toolDefinitions.find((tool) => tool.name === "pico_look");
const picoLookInputs = Object.keys(picoLookDefinition?.inputSchema?.properties ?? {});
if (/historical calls without serial retain emulator-5554/.test(picoLookDefinition?.description ?? "")
    && picoLookInputs.includes("serial"))
  ok("pico_look accepts explicit serial and discloses the historical default");
else fail("pico_look does not advertise its target migration");

// a door that orchestrates through the child server (vault lookup — fast, no emulator needed)
const sdk = await client.callTool({ name: "pico_sdk", arguments: { symbol: "RigidBodyComponent" } });
const sdkOut = JSON.parse(sdk.content[0].text);
if (sdkOut.status === "ok" || sdkOut.status === "unavailable") ok(`pico_sdk orchestrates the inner server (status: ${sdkOut.status})`);
else fail(`pico_sdk unexpected: ${JSON.stringify(sdkOut).slice(0, 120)}`);

// Task S5: the SDK door forwards HINTS only — never an identity, a fingerprint or a compatibility
// verdict — and a lookup without a project hint is labeled historical (or unavailable), never target-verified.
const picoSdkDefinition = toolDefinitions.find((tool) => tool.name === "pico_sdk");
const picoSdkProperties = Object.keys(picoSdkDefinition?.inputSchema?.properties ?? {}).sort();
if (JSON.stringify(picoSdkProperties) === JSON.stringify(["projectRoot", "recordPaths", "sdkVersion", "symbol", "vaultRoot"])
    && JSON.stringify(picoSdkDefinition?.inputSchema?.required) === JSON.stringify(["symbol"])
    && !picoSdkProperties.some((name) => /identity|fingerprint|compatib|verdict|binding/i.test(name))
    && /historical/i.test(picoSdkDefinition?.description ?? "")
    && /0\.13\.3/.test(picoSdkDefinition?.description ?? "")
    && /docs\/SDK_6_0_0_DRIFT\.md/.test(picoSdkDefinition?.description ?? "")
    && (sdkOut.symbolAuthority === "historical" || sdkOut.symbolAuthority === "unavailable")
    && sdkOut.lookup !== "target-verified"
    && (sdkOut.target === null || sdkOut.target === undefined)
    && typeof sdkOut.declarationIdentity?.status === "string")
  ok(`pico_sdk takes hint inputs only and labels a projectless lookup ${sdkOut.symbolAuthority}`);
else fail(`pico_sdk authority contract drifted: ${JSON.stringify({ properties: picoSdkProperties, required: picoSdkDefinition?.inputSchema?.required, symbolAuthority: sdkOut.symbolAuthority, lookup: sdkOut.lookup, target: sdkOut.target, identity: sdkOut.declarationIdentity?.status }).slice(0, 400)}`);

// error path carries a fix pointer
const fx = await client.callTool({ name: "pico_place", arguments: { semanticScenePath: "/nonexistent.json", label: "counter" } });
const fxOut = JSON.parse(fx.content[0].text);
if (fxOut.status === "error" && fxOut.fix) ok("door errors carry a fix pointer");
else fail(`expected fix-pointing error, got ${JSON.stringify(fxOut).slice(0, 120)}`);

// DOOR 1 two-step contract: a brief-only call hands back the scaffold to author, never a dead end
// (v27-pre first-light finding: the old door misreported the planner's scaffold handoff as plan-failed)
const ba = await client.callTool({ name: "pico_build_app", arguments: { brief: "three spinning crystals over a stone floor with a start menu" } });
const baOut = JSON.parse(ba.content[0].text);
if (baOut.status === "needs-authoring" && baOut.scaffold?.meta && /draftSpec/.test(baOut.fix ?? ""))
  ok("pico_build_app brief-only call returns the scaffold + the draftSpec re-call fix");
else fail(`pico_build_app two-step broken: ${JSON.stringify(baOut).slice(0, 160)}`);

// v27.6: the scaffold is archetype-steered — a crystals brief should hand back a grid+spin display
// scaffold (briefs/crystals.json's shape), not the old one-size-fits-all card shelf.
const hasGridLayout = (baOut.scaffold?.layouts ?? []).some((l) => l.pattern === "grid");
const hasSpinAnim = (baOut.scaffold?.objects ?? []).some((o) => o.anim && o.anim.property === "rotation");
if (hasGridLayout && hasSpinAnim) ok("crystals-brief scaffold has a grid layout + a spin anim (display archetype fired)");
else fail(`crystals-brief scaffold missing grid/anim: ${JSON.stringify(baOut.scaffold).slice(0, 300)}`);

// v31.3: the scaffold response NAMES the archetype + WHY (the matched keywords) so the author can override.
if (baOut.archetype === "display" && /matched keyword/.test(baOut.archetypeWhy ?? "") && /crystal/.test(baOut.archetypeWhy ?? ""))
  ok("needs-authoring names the archetype + the matched keyword(s) that steered it");
else fail(`archetype/why missing from needs-authoring: ${JSON.stringify({ archetype: baOut.archetype, archetypeWhy: baOut.archetypeWhy })}`);

// v31.3 schema hints: an invalid draftSpec comes back as plan-failed with, per zod issue, the failing
// path, the expected shape, and a known-good example fragment lifted from the brief's own scaffold.
const bad = await client.callTool({ name: "pico_build_app", arguments: { brief: "three spinning crystals over a stone floor with a start menu", draftSpec: { meta: { appName: "CrystalsXR" } } } });
const badOut = JSON.parse(bad.content[0].text);
const hint = (badOut.detail?.issues ?? []).find((i) => i.path === "meta.packageName");
if (badOut.status === "plan-failed" && hint && /expected string/.test(hint.expected ?? "") && hint.example === "com.example.showcasexr")
  ok("plan-failed schema hints carry path + expected shape + known-good example fragment");
else fail(`plan-failed schema hints missing: ${JSON.stringify(badOut).slice(0, 300)}`);

// DOOR 12 takes FREE TEXT — never leaks the diagnose enum's schema error at the caller
const pf = await client.callTool({ name: "pico_fix", arguments: { error: "e: HomeStage.kt:52:65 Unresolved reference 'resetScene'." } });
const pfOut = JSON.parse(pf.content[0].text);
if (pfOut.matchedSymptom === "build_failed" && pfOut.diagnosis && !/invalid_enum_value/i.test(JSON.stringify(pfOut)))
  ok("pico_fix maps free text to a KB symptom (build_failed) without schema leakage");
else fail(`pico_fix free-text handling broken: ${JSON.stringify(pfOut).slice(0, 160)}`);

// pico_doctor carries the preflight checks, each non-pass with a fix pointer
const doc = await client.callTool({ name: "pico_doctor", arguments: {} });
const docOut = JSON.parse(doc.content[0].text);
const checks = docOut?.preflight?.checks;
if (Array.isArray(checks) && checks.length >= 7 && checks.every((c) => c.status === "pass" || (typeof c.fix === "string" && c.fix.length > 10)))
  ok(`pico_doctor surfaces ${checks.length} preflight checks, all fix-pointed`);
else fail(`pico_doctor preflight missing/unfixed: ${JSON.stringify(docOut).slice(0, 200)}`);

const doctorCli = checks?.find((check) => check.name === "pico-cli");
if (doctorCli?.status === "warn"
    && /first CLI use/i.test(`${doctorCli.detail} ${doctorCli.fix}`)
    && doctorCli.inspection?.status === "unavailable"
    && doctorCli.inspection?.policy === "managed-latest"
    && doctorCli.inspection?.source === "managed"
    && doctorCli.inspection?.freshness === null
    && /No validated managed pico-cli/i.test(doctorCli.inspection?.note ?? "")
    && !fs.existsSync(managedHarness.managedRoot)
    && managedHarness.calls().filter((call) => call.role === "npm").length === 0)
  ok("default pico_doctor is managed-store read-only and explains lazy first use");
else fail(`default pico_doctor provisioned or hid the managed-first-use warning: ${JSON.stringify({ doctorCli, calls: managedHarness.calls(), rootExists: fs.existsSync(managedHarness.managedRoot) }).slice(0, 400)}`);

// Task 4: managed activation never mutates PATH, so the already-running full-surface inner server
// must survive an ensure call. The fake node proxy logs each inner dist/index.js lifetime.
const innerStartsBeforeEnsure = managedHarness.calls().filter((call) => call.role === "node-proxy" && call.args.some((arg) => /dist[/\\]index\.js$/.test(arg))).length;
const ensuredManaged = JSON.parse((await client.callTool({ name: "ensure_pico_cli", arguments: { update: false } })).content[0].text);
const sdkAfterEnsure = JSON.parse((await client.callTool({ name: "pico_sdk", arguments: { symbol: "RigidBodyComponent" } })).content[0].text);
const innerStartsAfterEnsure = managedHarness.calls().filter((call) => call.role === "node-proxy" && call.args.some((arg) => /dist[/\\]index\.js$/.test(arg))).length;
if (ensuredManaged.status === "ok"
    && ensuredManaged.source === "managed"
    && sdkAfterEnsure.status !== "error"
    && innerStartsBeforeEnsure === 1
    && innerStartsAfterEnsure === 1
    && managedHarness.calls().every((call) => !call.args.includes("-g") && !call.args.includes("--global")))
  ok("doors keeps one inner-server lifetime across managed ensure without PATH mutation");
else fail(`doors recycled or globally provisioned its inner server: ${JSON.stringify({ ensuredManaged, innerStartsBeforeEnsure, innerStartsAfterEnsure, calls: managedHarness.calls() }).slice(0, 600)}`);

// DOOR 14 restart is advisory-only: it returns the documented cold-restart command, never runs it
const emuRestart = await client.callTool({ name: "pico_emulator", arguments: { action: "restart" } });
const emuOut = JSON.parse(emuRestart.content[0].text);
if (emuOut.status === "manual-restart-required" && /restart-emulator\.sh/.test(emuOut.fix ?? "") && /recalibrate/i.test(emuOut.fix ?? ""))
  ok("pico_emulator restart returns the cold-restart command + recalibration reminder (not executed)");
else fail(`pico_emulator restart broken: ${JSON.stringify(emuOut).slice(0, 200)}`);

// DOOR 15 pico_next: reads real local state and recommends a REAL door — never executes it.
const nx = await client.callTool({ name: "pico_next", arguments: {} });
const nxOut = JSON.parse(nx.content[0].text);
if (typeof nxOut.situation === "string" && nxOut.situation.length > 20
    && nxOut.nextAction && DOORS.includes(nxOut.nextAction.door)
    && typeof nxOut.nextAction.why === "string" && nxOut.nextAction.why.length > 10
    && "argsExample" in nxOut.nextAction
    && Array.isArray(nxOut.alternatives) && nxOut.alternatives.every((a) => DOORS.includes(a.door)))
  ok(`pico_next returns a nextAction naming a real door (${nxOut.nextAction.door}) + ${nxOut.alternatives.length} alternative(s)`);
else fail(`pico_next broken: ${JSON.stringify(nxOut).slice(0, 300)}`);

// DOOR 13 closes the LOOK -> record loop on the doors surface with the ledger's honesty gate intact
const recordApp = "pico-doors-record-fixture";
const rec = await client.callTool({ name: "pico_record", arguments: { app: recordApp, claim: "doors-surface fixture claim", evidenceType: "structural", report: true } });
const recOut = JSON.parse(rec.content[0].text);
if (recOut.status === "recorded" && recOut.report?.capabilityReport)
  ok("pico_record records a structural claim and returns the ledger-generated report");
else fail(`pico_record broken: ${JSON.stringify(recOut).slice(0, 200)}`);
const retract = await client.callTool({
  name: "pico_record",
  arguments: {
    app: recordApp,
    action: "retract",
    targetSeq: recOut.entry?.seq,
    retractionReason: "door correction-lane fixture",
    report: true,
  },
});
const retractOut = JSON.parse(retract.content[0].text);
if (retractOut.status === "recorded" && retractOut.event?.retracts === recOut.entry?.seq
    && retractOut.report?.entryCount === 0
    && retractOut.report?.history?.some((event) => event.seq === recOut.entry?.seq && event.claim === "doors-surface fixture claim"))
  ok("pico_record appends a retraction while retaining immutable claim history");
else fail(`pico_record retraction lane broken: ${JSON.stringify(retractOut).slice(0, 300)}`);
const overclaim = await client.callTool({ name: "pico_record", arguments: { app: recordApp, claim: "it renders", evidenceType: "vision_verified" } });
const overOut = JSON.parse(overclaim.content[0].text);
if (overOut.status === "rejected" && /artifactPath/.test(overOut.reason ?? ""))
  ok("pico_record passes the ledger's vision_verified rejection through untouched");
else fail(`pico_record upgraded an over-claim: ${JSON.stringify(overOut).slice(0, 200)}`);
const mixedAction = await client.callTool({
  name: "pico_record",
  arguments: {
    app: recordApp,
    action: "retract",
    claim: "this must not be accepted as both a claim and correction",
    evidenceType: "structural",
    targetSeq: recOut.entry?.seq,
    retractionReason: "mutually exclusive action fixture",
  },
});
const mixedActionOut = JSON.parse(mixedAction.content[0].text);
if (mixedActionOut.status === "rejected" && /mutually exclusive/.test(mixedActionOut.reason ?? ""))
  ok("pico_record rejects mixed record/retract fields without appending either action");
else fail(`pico_record accepted mixed record/retract fields: ${JSON.stringify(mixedActionOut).slice(0, 240)}`);
const mixedReceiptAction = await client.callTool({
  name: "pico_record",
  arguments: {
    app: recordApp,
    action: "retract",
    targetSeq: recOut.entry?.seq,
    retractionReason: "receipt IDs are record-only",
    runReceiptId: "a".repeat(64),
  },
});
const mixedReceiptActionOut = JSON.parse(mixedReceiptAction.content[0].text);
if (mixedReceiptActionOut.status === "rejected" && /mutually exclusive|record-only|runReceiptId/.test(mixedReceiptActionOut.reason ?? ""))
  ok("pico_record rejects runReceiptId on the retraction lane");
else fail(`pico_record accepted a receipt ID on the retraction lane: ${JSON.stringify(mixedReceiptActionOut).slice(0, 240)}`);
try { fs.rmSync(path.join(managedHarness.home, ".pico-mcp", "ledgers", `${recordApp}.json`), { force: true }); } catch { /* ignore */ }

// DOOR 16 pico_loop — cheap paths only (no gradle, no emulator):
// (a) an invalid draftSpec must come back plan-failed with a fix pointer BEFORE any build attempt;
const loopBad = await client.callTool({ name: "pico_loop", arguments: { goal: "three spinning crystals over a stone floor", draftSpec: { meta: { appName: "LoopBad" } }, acceptance: [{ kind: "visual" }] } });
const loopBadOut = JSON.parse(loopBad.content[0].text);
if (loopBadOut.status === "plan-failed" && loopBadOut.fix && loopBadOut.iterations === 0)
  ok("pico_loop invalid draftSpec → plan-failed with fix, zero build iterations");
else fail(`pico_loop plan-failed path broken: ${JSON.stringify(loopBadOut).slice(0, 200)}`);
// (b) empty acceptance is a schema-level rejection — a loop with no exit criteria cannot run honestly.
const loopNoAcc = await client.callTool({ name: "pico_loop", arguments: { goal: "anything", acceptance: [] } });
if (loopNoAcc.isError && /acceptance/i.test(loopNoAcc.content?.[0]?.text ?? ""))
  ok("pico_loop rejects an empty acceptance list at the schema");
else fail(`pico_loop accepted an empty acceptance list: ${JSON.stringify(loopNoAcc).slice(0, 160)}`);
// (c) a logcat criterion without a pattern is caught by the handler pre-flight BEFORE any build.
const loopNoPat = await client.callTool({ name: "pico_loop", arguments: { goal: "three spinning crystals over a stone floor", acceptance: [{ kind: "logcat" }] } });
const loopNoPatOut = JSON.parse(loopNoPat.content[0].text);
if (loopNoPatOut.status === "invalid-acceptance" && loopNoPatOut.iterations === 0 && /pattern/.test(loopNoPatOut.fix ?? ""))
  ok("pico_loop pre-flights a patternless logcat criterion (invalid-acceptance, zero builds)");
else fail(`pico_loop patternless-logcat pre-flight broken: ${JSON.stringify(loopNoPatOut).slice(0, 200)}`);

await client.close();
fs.rmSync(managedHarness.root, { recursive: true, force: true });

// ── C5 single-flight inner server (2026-09-15) — the one real end-to-end case ──
// A COLD doors server receiving 20 concurrent door calls must start exactly ONE inner
// full-surface child. Before C5, inner() tested its cache, awaited connect, then stored the
// cache, so every concurrent first caller spawned its own dist/index.js. The fake node proxy on
// the fixture PATH logs each inner lifetime; PICO_ADB points at an exit-1 stub so the raw-lane
// check below can never reach a real adb or emulator. eye.ts resolves PICO_ADB by EXISTENCE first
// and falls through to a real adb when it is missing, so the stub records every argv it receives
// (proof it ran) and is asserted present + executable immediately before the call.
{
  const coldHarness = createManagedRuntimeHarness();
  const coldAdb = path.join(coldHarness.root, "adb");
  const coldAdbMarker = path.join(coldHarness.root, "adb-invocations.log");
  fs.writeFileSync(coldAdb, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${coldAdbMarker}'\nexit 1\n`, { mode: 0o755 });
  const coldTransport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: { ...coldHarness.env, PICO_MCP_SURFACE: "doors", PICO_ADB: coldAdb },
  });
  const coldClient = new Client({ name: "doors-cold-concurrency-test", version: "0.0.0" });
  const innerStarts = () => coldHarness.calls().filter((call) => call.role === "node-proxy" && call.args.some((arg) => /dist[/\\]index\.js$/.test(arg))).length;
  try {
    await coldClient.connect(coldTransport);
    const burst = await Promise.all(Array.from({ length: 20 }, () => coldClient.callTool({ name: "pico_sdk", arguments: { symbol: "Entity" } })));
    const statuses = burst.map((r) => JSON.parse(r.content[0].text).status);
    const startsAfterBurst = innerStarts();
    if (startsAfterBurst === 1 && statuses.every((s) => s === statuses[0] && s !== "error"))
      ok(`20 concurrent first door calls started exactly one inner server (all ${statuses[0]})`);
    else fail(`concurrent first use started ${startsAfterBurst} inner servers (statuses: ${[...new Set(statuses)].join(", ")})`);

    // raw lane over the real transport: capture_canonical's fail() must arrive as an error.
    // Guarded: a missing/non-executable stub would let eye.ts fall through to a real adb, so the
    // call is only made once the stub is proven present, and the marker proves it actually ran.
    const stubExecutable = (() => { try { fs.accessSync(coldAdb, fs.constants.X_OK); return fs.statSync(coldAdb).isFile(); } catch { return false; } })();
    if (!stubExecutable) {
      fail(`the e2e adb stub is missing or not executable immediately before pico_look (${coldAdb}); the call was NOT made`);
    } else {
      ok("the e2e adb stub exists and is executable immediately before pico_look");
      const look = await coldClient.callTool({ name: "pico_look", arguments: {} });
      const lookText = look.content?.[0]?.text ?? "";
      const stubInvocations = fs.existsSync(coldAdbMarker) ? fs.readFileSync(coldAdbMarker, "utf8").split("\n").filter(Boolean) : [];
      const stubRanScreencap = stubInvocations.some((line) => /exec-out screencap/.test(line));
      if (look.isError === true && /screencap failed/.test(lookText) && !/"status": "ok"/.test(lookText) && innerStarts() === 1 && stubRanScreencap)
        ok(`pico_look forwards the inner screencap failure as isError over the real inner transport (stub adb ran: ${stubInvocations.length} invocation(s), screencap argv recorded)`);
      else fail(`pico_look laundered, re-spawned, or bypassed the stub: ${JSON.stringify({ isError: look.isError, lookText: lookText.slice(0, 160), innerStarts: innerStarts(), stubInvocations })}`);
    }
  } finally {
    await coldClient.close();
    fs.rmSync(coldHarness.root, { recursive: true, force: true });
  }
}

// v36.3 default-surface flip: with PICO_MCP_SURFACE UNSET, the server must serve the doors
// surface — the docs told every host to set doors while the code defaulted to full, so one
// missed env var exposed the 86,927-token full `tools/list` schema payload (o200k_base,
// measured 2026-08-12).
// Delete both surface vars so an inherited shell/CI value cannot mask the coded default.
{
  const defaultEnv = { ...process.env };
  delete defaultEnv.PICO_MCP_SURFACE;
  delete defaultEnv.PICO_MCP_OUTER_SURFACE;
  const defaultTransport = new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: defaultEnv });
  const defaultClient = new Client({ name: "doors-default-test", version: "0.0.0" });
  await defaultClient.connect(defaultTransport);
  const defaultTools = (await defaultClient.listTools()).tools.map((t) => t.name).sort();
  if (JSON.stringify(defaultTools) === JSON.stringify(expected))
    ok(`PICO_MCP_SURFACE unset serves the doors surface (${expected.length} tools) — full stays explicit opt-in`);
  else fail(`env-unset default is not the doors surface — got ${defaultTools.length} tools`);
  await defaultClient.close();
}

// Static guard for the v36.3 flip: every src/ self-spawn of the server must pin PICO_MCP_SURFACE
// explicitly. The SDK's child env is a whitelist — the variable never inherits — so an unpinned
// StdioClientTransport spawn of index.js silently serves the doors surface and full-surface inner
// calls die tool-not-found (found live in fleetbuild/hybridbuild/marbleingest/semanticsplat by the
// 2026-08-12 adversarial review of this flip).
{
  const srcDir = new URL("../src/", import.meta.url);
  const offenders = [];
  for (const file of fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts"))) {
    const content = fs.readFileSync(new URL(file, srcDir), "utf8");
    for (const m of content.matchAll(/new StdioClientTransport\(\{[\s\S]{0,400}?\}\)/g)) {
      if (!/index\.js/.test(m[0])) continue; // pico-cli child MCP servers etc. are not self-spawns
      // doors.ts pins through its named childEnv object (built with PICO_MCP_SURFACE: "full").
      if (!/PICO_MCP_SURFACE|childEnv/.test(m[0])) offenders.push(`src/${file}`);
    }
  }
  if (offenders.length === 0) ok("every src/ self-spawn of the server pins PICO_MCP_SURFACE explicitly");
  else fail(`self-spawns without a surface pin (doors-by-default breaks their inner calls): ${offenders.join(", ")}`);
}

// ── external-APK OBSERVATION through the real registered tool, over a stub adb ─────────────────
// Three properties, exercised end to end against `dist/index.js` with $PICO_ADB pinned to a stub:
//   1. v27.8 immersive-container finding: an immersive container tears down asynchronously, so an
//      immediate re-launch is rejected with "current full space don't allow start fullscreen" even
//      for the SAME package. The observation must wait out VERIFY_APK_TEARDOWN_MS.
//   2. A rejected launch stays a structured, non-clean result.
//   3. C6: a FOREIGN app in the foreground is a CONFLICT carrying the evidence. It is NOT stopped,
//      and the device's global log is never cleared.
// The stub is itself a tripwire: it exits non-zero on a log-clear, on a missing `-s <serial>`, and
// records every force-stop target, so "no foreign app was stopped" is asserted from what the stub
// actually saw rather than assumed from reading the source.
const verifyTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pico-verifyapk-observe-"));
const fakeAdb = path.join(verifyTmp, "adb");
const fakeState = path.join(verifyTmp, "state.json");
const fixturePng = path.resolve("golden/showcase-6cards.golden.png");
const fixtureApk = path.join(verifyTmp, "fixture.apk");
fs.writeFileSync(fixtureApk, "doors-observation-fixture-apk-bytes");
const observeSerial = `fixture-doors-${process.pid}`;
const fixturePackage = `com.example.immersive.fixture${process.pid}`;
const rejectPackage = `com.example.immersive.reject${process.pid}`;
const blockedPackage = `com.example.immersive.blocked${process.pid}`;
const INCUMBENT = "com.example.incumbent";
fs.writeFileSync(fakeAdb, `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const statePath = process.env.VERIFYAPK_FAKE_STATE;
const argv = process.argv.slice(2);
const read = () => { try { return JSON.parse(fs.readFileSync(statePath, "utf8")); } catch { return {}; } };
const write = (value) => fs.writeFileSync(statePath, JSON.stringify(value));
const state = read();
state.calls = [...(state.calls || []), argv.join(" ")];

// TRIPWIRE: an explicit target is mandatory. No serial, no device command.
if (argv[0] !== "-s" || !argv[1]) { state.missingSerial = argv.join(" "); write(state); process.exit(98); }
state.serials = Array.from(new Set([...(state.serials || []), argv[1]]));
const sub = argv.slice(2);
const joined = sub.join(" ");

// TRIPWIRE: clearing the device's global log is never ordinary verification.
if (sub.includes("logcat") && sub.includes("-c")) {
  state.clearedLogcat = true; write(state);
  process.stderr.write("FIXTURE VIOLATION: the global log was cleared\\n");
  process.exit(97);
}

const last = argv[argv.length - 1];
if (joined.startsWith("install -r ")) { state.apkPath = last; write(state); process.stdout.write("Success\\n"); }
else if (joined.startsWith("shell am force-stop ")) {
  state.stops = [...(state.stops || []), last];
  state.forcedAt = Date.now();
  state.alive = false;
  write(state);
}
else if (joined.startsWith("shell pm path ")) { write(state); process.stdout.write("package:/data/app/~~fixture==/base.apk\\n"); }
else if (joined.startsWith("shell toybox sha256sum ")) {
  write(state);
  const digest = crypto.createHash("sha256").update(fs.readFileSync(state.apkPath)).digest("hex");
  process.stdout.write(digest + "  " + last + "\\n");
}
else if (joined.includes("/proc/sys/kernel/random/boot_id")) { write(state); process.stdout.write("fixture-boot-0001\\n"); }
else if (joined.startsWith("shell am start")) {
  const component = argv[argv.indexOf("-n") + 1] || "";
  const pkg = component.split("/")[0];
  state.launchedPackage = pkg;
  state.launchAfterMs = Date.now() - (state.forcedAt || Date.now());
  if (pkg.includes(".reject")) {
    state.alive = false; write(state);
    process.stdout.write("Warning: current full space don't allow start fullscreen\\n");
  } else {
    // The happy package only comes alive once the immersive container has finished tearing down.
    state.alive = pkg.includes(".blocked") ? true : state.launchAfterMs >= 1900;
    write(state);
    process.stdout.write("Starting: Intent\\n");
  }
}
else if (joined.startsWith("shell pidof ")) {
  write(state);
  if (state.alive) process.stdout.write("4242\\n"); else process.exit(1);
}
else if (/\\/proc\\/\\d+\\/stat/.test(joined)) {
  write(state);
  process.stdout.write("4242 (fixture) S 1 2 3 4 -1 4194304 100 0 0 0 10 20 0 0 20 0 15 0 555000\\n");
}
else if (joined.startsWith("shell dumpsys activity activities")) {
  write(state);
  // The blocked scenario has a FOREIGN app resumed; everything else resumes the launched package.
  const foreground = String(state.launchedPackage || "").includes(".blocked")
    ? ${JSON.stringify(INCUMBENT)}
    : state.launchedPackage;
  process.stdout.write("    topResumedActivity=ActivityRecord{1a2b3c u0 " + foreground + "/.MainActivity t42}\\n");
}
else if (joined.startsWith("shell logcat")) {
  state.logcatArgs = [...(state.logcatArgs || []), joined];
  write(state);
  process.stdout.write("09-15 10:00:00.000  4242  4242 I UNITY_HELLO_XR: status=ready\\n");
}
else if (joined.startsWith("exec-out screencap -p")) { write(state); process.stdout.write(fs.readFileSync(process.env.VERIFYAPK_FAKE_PNG)); }
else { write(state); process.stderr.write("FIXTURE: unmodelled device command " + joined + "\\n"); process.exit(96); }
`);
fs.chmodSync(fakeAdb, 0o755);

const observationRoot = path.join(verifyTmp, "observations");
const verifyTransport = new StdioClientTransport({
  command: "node",
  args: ["dist/index.js"],
  env: {
    ...process.env,
    PICO_MCP_SURFACE: "full",
    PICO_ADB: fakeAdb,
    HOME: verifyTmp,
    PICO_HOME: verifyTmp,
    VERIFYAPK_FAKE_STATE: fakeState,
    VERIFYAPK_FAKE_PNG: fixturePng,
  },
});
const verifyClient = new Client({ name: "verifyapk-observation-test", version: "0.0.0" });
await verifyClient.connect(verifyTransport);
const observeApk = async (packageName) => {
  const response = await verifyClient.callTool({
    name: "verify_pico_apk",
    arguments: {
      apkPath: fixtureApk,
      packageName,
      serial: observeSerial,
      activity: "com.example.MainActivity",
      settleSec: 0,
    },
  });
  return JSON.parse(response.content[0].text);
};

const verifyOut = await observeApk(fixturePackage);
const afterHappy = JSON.parse(fs.readFileSync(fakeState, "utf8"));
if (VERIFY_APK_TEARDOWN_MS === 2000 && verifyOut.status === "observed" && afterHappy.launchAfterMs >= 1900
    && verifyOut.identity.process.pid === 4242 && verifyOut.capture.status === "captured")
  ok(`verify_pico_apk waits for immersive teardown before relaunch (${afterHappy.launchAfterMs}ms) and observes the process`);
else fail(`verify_pico_apk raced immersive teardown: ${JSON.stringify({ verifyOut, launchAfterMs: afterHappy.launchAfterMs }).slice(0, 400)}`);

// The identity the observation is built on is OBSERVED, and it is explicitly not a receipt.
if (verifyOut.scope === "external-apk-observation" && verifyOut.scope !== "fleet-native-debug"
    && verifyOut.identity.serial.value === observeSerial
    && verifyOut.identity.installedApk.sha256 === createHash("sha256").update(fs.readFileSync(fixtureApk)).digest("hex")
    && verifyOut.identity.bootId.value === "fixture-boot-0001"
    && typeof verifyOut.runDirectory === "string" && verifyOut.runDirectory.includes("external-apk-observation")
    && fs.existsSync(verifyOut.capture.artifactPath))
  ok("verify_pico_apk returns observed identity (serial, installed digest, boot id) and publishes the capture into a run directory");
else fail(`verify_pico_apk identity incomplete: ${JSON.stringify(verifyOut).slice(0, 600)}`);

const rejectedOut = await observeApk(rejectPackage);
if (rejectedOut.status === "inconclusive" && rejectedOut.launched === false
    && rejectedOut.errors.some((error) => error.includes("current full space don't allow start fullscreen")))
  ok("verify_pico_apk reports the full-space rejection as a structured, non-clean result");
else fail(`verify_pico_apk hid the full-space rejection: ${JSON.stringify(rejectedOut).slice(0, 400)}`);

// C6 REPLACEMENT of the v31 incumbent-recovery fixture. The old contract expected this tool to
// force-stop whatever foreign app held the foreground and relaunch. Ordinary verification does not
// get to stop an app it was not given: the foreign foreground is now the RESULT, with its evidence.
const blockedOut = await observeApk(blockedPackage);
const blockedState = JSON.parse(fs.readFileSync(fakeState, "utf8"));
if (blockedOut.status === "conflict" && blockedOut.conflict?.foregroundPackage === "com.example.incumbent"
    && blockedOut.conflict.expectedPackage === blockedPackage
    && String(blockedOut.conflict.evidence).includes("com.example.incumbent")
    && blockedOut.capture.status === "not-attributable")
  ok("verify_pico_apk reports a foreign foreground as a conflict carrying the observed evidence");
else fail(`verify_pico_apk mishandled the foreign incumbent: ${JSON.stringify(blockedOut).slice(0, 600)}`);

if (!(blockedState.stops || []).includes("com.example.incumbent")
    && (blockedState.stops || []).every((pkg) => [fixturePackage, rejectPackage, blockedPackage].includes(pkg)))
  ok(`ordinary verification stopped only the packages it was given (${(blockedState.stops || []).length} force-stops, none foreign)`);
else fail(`verify_pico_apk stopped an app it was not given: ${JSON.stringify(blockedState.stops)}`);

if (blockedState.clearedLogcat === undefined && (blockedState.logcatArgs || []).length === 3
    && (blockedState.logcatArgs || []).every((args) => args.includes("-d") && args.includes("-t")))
  ok("verification never cleared the global log and read it bounded, once per observation");
else fail(`log handling regressed: ${JSON.stringify({ cleared: blockedState.clearedLogcat, logcatArgs: blockedState.logcatArgs })}`);

if (blockedState.missingSerial === undefined && (blockedState.serials || []).join(",") === observeSerial)
  ok(`every device command named the explicit serial (${observeSerial}) — no default target was used`);
else fail(`serial handling regressed: ${JSON.stringify({ missingSerial: blockedState.missingSerial, serials: blockedState.serials })}`);

if (!fs.existsSync(path.join("/tmp/pico-render/verifyapk", `${fixturePackage}.png`)))
  ok("no capture was written to the old package-keyed mutable /tmp path");
else fail(`the mutable /tmp capture path is still written: /tmp/pico-render/verifyapk/${fixturePackage}.png`);

await verifyClient.close();
fs.rmSync(verifyTmp, { recursive: true, force: true });

// ── New 6.3.1 doors extensions: pico_emulator hand/environment + pico_look aim/tap forwarding ──
{
  const rawCalls = [];
  const fwdServer = new McpServer({ name: "doors-631-fwd", version: "0.0.0" });
  doorsModule.registerDoorTools(fwdServer, {
    callRaw: async (name, args) => {
      rawCalls.push({ name, args });
      return { content: [{ type: "text", text: JSON.stringify({ raw: name, args }) }] };
    },
  });
  const [fcT, fsT] = InMemoryTransport.createLinkedPair();
  await fwdServer.connect(fsT);
  const fc = new Client({ name: "doors-631-fwd-client", version: "0.0.0" });
  await fc.connect(fcT);
  try {
    const hOut = JSON.parse((await fc.callTool({ name: "pico_emulator", arguments: { action: "hand", handArgs: { action: "status" } } })).content[0].text);
    const eOut = JSON.parse((await fc.callTool({ name: "pico_emulator", arguments: { action: "environment", envArgs: { action: "restore" } } })).content[0].text);
    await fc.callTool({ name: "pico_look", arguments: { serial: "emulator-5554" } });
    await fc.callTool({ name: "pico_look", arguments: { lane: "testserver", gesture: "tap", at: { x: 0.5, y: 0.4 } } });
    if (hOut.raw === "emulator_hands" && hOut.args?.action === "status"
        && eOut.raw === "emulator_custom_environment" && eOut.args?.action === "restore"
        && rawCalls[2]?.name === "capture_canonical" && rawCalls[2]?.args?.serial === "emulator-5554"
        && rawCalls[3]?.name === "emulator_look" && rawCalls[3]?.args?.lane === "testserver" && rawCalls[3]?.args?.gesture === "tap")
      ok("pico_emulator hand/environment and pico_look look-args forwarding preserve canonical default + forward 6.3.1 lanes");
    else
      fail(`6.3.1 door forwarding mismatch: ${JSON.stringify({ hOut, eOut, rawCalls }).slice(0, 400)}`);
  } finally {
    await fc.close();
  }
}

console.log(`\nDoors test done. Failures: ${failures}`);
process.exit(failures ? 1 : 0);
