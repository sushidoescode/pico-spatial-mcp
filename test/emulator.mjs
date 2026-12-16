import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import * as emulator from "../dist/emulator.js";

const emulatorModuleUrl = new URL("../dist/emulator.js", import.meta.url).href;

function executable(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, "utf8");
  fs.chmodSync(file, 0o755);
}

function runBootFixture(t, {
  launcherExit = 0,
  launcherSignal,
  deviceAppears = true,
  bootTimeoutSec = 10,
  staleDiscovery = false,
  headless = true,
} = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pico-emulator-boot-test-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const home = path.join(scratch, "home");
  const toolsRoot = path.join(scratch, "sdk");
  const emulatorBin = path.join(toolsRoot, "6.0", "emulator", "emulator");
  const fakeBin = path.join(scratch, "bin");
  const fakeAdb = path.join(fakeBin, "adb");
  const marker = path.join(scratch, "device-online");
  const envLog = path.join(scratch, "child-env.txt");
  const discoveryDir = path.join(home, "Library/Caches/TemporaryItems/avd/pico_running");
  const avdHome = path.join(home, ".pico/avd");
  fs.mkdirSync(avdHome, { recursive: true });
  fs.writeFileSync(path.join(avdHome, "PICO_6.ini"), "path=fixture\n", "utf8");
  if (staleDiscovery) {
    fs.mkdirSync(discoveryDir, { recursive: true });
    fs.writeFileSync(path.join(discoveryDir, "pid_93013.ini"), "port.serial=5556\ngrpc.token=stale-token\n", "utf8");
  }

  executable(fakeAdb, `
if [[ "$*" == "devices" ]]; then
  printf 'List of devices attached\\n'
  if [[ -f "$PICO_TEST_DEVICE_MARKER" ]]; then printf 'emulator-5554\\tdevice\\n'; fi
  exit 0
fi
if [[ "$*" == "-s emulator-5554 shell getprop sys.boot_completed" ]]; then
  printf '1\\n'
  exit 0
fi
printf 'unexpected fake adb argv: %s\\n' "$*" >&2
exit 98`);
  executable(emulatorBin, `
printf '%s\\n%s\\n%s\\n%s\\n%s\\n' "\${ANDROID_AVD_HOME:-}" "\${ANDROID_HOME:-}" "\${ANDROID_SDK_ROOT:-}" "\${ANDROID_EMU_ENABLE_CRASH_REPORTING-unset}" "$*" > "$PICO_TEST_ENV_LOG"
if [[ -n "$PICO_TEST_LAUNCHER_SIGNAL" ]]; then kill "-$PICO_TEST_LAUNCHER_SIGNAL" "$$"; fi
if [[ "$PICO_TEST_LAUNCHER_EXIT" != "0" ]]; then exit "$PICO_TEST_LAUNCHER_EXIT"; fi
mkdir -p "$PICO_TEST_DISCOVERY_DIR"
printf 'port.serial=5554\\ngrpc.port=8554\\ngrpc.token=fixture-token\\n' > "$PICO_TEST_DISCOVERY_DIR/pid_93013.ini"
if [[ "$PICO_TEST_DEVICE_APPEARS" == "1" ]]; then : > "$PICO_TEST_DEVICE_MARKER"; fi
exit 0`);

  const program = `
    import { registerEmulatorTools } from ${JSON.stringify(emulatorModuleUrl)};
    const handlers = {};
    registerEmulatorTools({ registerTool(name, _metadata, handler) { handlers[name] = handler; } });
    const result = await handlers.emulator_boot({
      avd: "PICO_6",
      headless: ${JSON.stringify(headless)},
      wipeData: false,
      snapshot: undefined,
      toolsVersion: "6.0",
      bootTimeoutSec: ${JSON.stringify(bootTimeoutSec)},
      extraArgs: [],
    });
    process.stdout.write(JSON.stringify({
      result,
      serverEnv: {
        ANDROID_HOME: process.env.ANDROID_HOME,
        ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT,
      },
    }));
  `;
  const childProcessEnv = {
    ...process.env,
    HOME: home,
    PICO_HOME: toolsRoot,
    PATH: `${fakeBin}:/usr/bin:/bin`,
    // Name the fixture's own adb EXPLICITLY. Putting fakeBin first on PATH is not enough: this
    // child inherits process.env, and src/adb.ts fails closed on an explicit $PICO_ADB — so an
    // operator (or a battery run) with PICO_ADB set in their environment made every boot case
    // die on the inherited value instead of using the fake beside it. Declaring it here makes the
    // fixture's hermeticity a property of the fixture rather than of PATH order and of the
    // absence of a host variable.
    PICO_ADB: fakeAdb,
    ANDROID_HOME: "/poisoned/server/sdk",
    ANDROID_SDK_ROOT: "/poisoned/server/sdk",
    PICO_TEST_DEVICE_MARKER: marker,
    PICO_TEST_DISCOVERY_DIR: discoveryDir,
    PICO_TEST_DEVICE_APPEARS: deviceAppears ? "1" : "0",
    PICO_TEST_LAUNCHER_EXIT: String(launcherExit),
    PICO_TEST_LAUNCHER_SIGNAL: launcherSignal ?? "",
    PICO_TEST_ENV_LOG: envLog,
  };
  // The crash-reporting default is under test: an operator's own value must not leak in.
  delete childProcessEnv.ANDROID_EMU_ENABLE_CRASH_REPORTING;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", program], {
    encoding: "utf8",
    timeout: 15_000,
    env: childProcessEnv,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, `boot fixture timed out: ${result.stderr}`);
  assert.equal(result.status, 0, `boot fixture failed: ${result.stderr}`);
  return {
    output: JSON.parse(result.stdout),
    childEnv: fs.existsSync(envLog) ? fs.readFileSync(envLog, "utf8").trim().split("\n") : [],
    expectedAvdHome: avdHome,
    expectedSdkRoot: path.join(path.dirname(emulatorBin), "system-images"),
  };
}

test("emulator child env derives Android roots from the selected payload without mutating its parent", () => {
  assert.equal(typeof emulator.buildEmulatorChildEnv, "function");

  const inheritedEnv = {
    PATH: "/fixture/bin",
    ANDROID_HOME: "/host/android-sdk",
    ANDROID_SDK_ROOT: "/host/android-sdk",
  };
  const before = { ...inheritedEnv };

  for (const [emulatorBin, expectedSdkRoot] of [
    ["/Library/PICO/sdk/0.13/emulator/emulator", "/Library/PICO/sdk/0.13/emulator/system-images"],
    ["/Library/PICO/sdk/6.0/emulator/emulator", "/Library/PICO/sdk/6.0/emulator/system-images"],
  ]) {
    const childEnv = emulator.buildEmulatorChildEnv(
      emulatorBin,
      "/fixture/home/.pico/avd",
      inheritedEnv,
    );
    assert.deepEqual(childEnv, {
      PATH: "/fixture/bin",
      ANDROID_AVD_HOME: "/fixture/home/.pico/avd",
      ANDROID_HOME: expectedSdkRoot,
      ANDROID_SDK_ROOT: expectedSdkRoot,
      ANDROID_EMU_ENABLE_CRASH_REPORTING: "0",
    });
  }

  assert.deepEqual(inheritedEnv, before);
});

test("emulator child env keeps an operator's explicit crash-reporting choice", () => {
  for (const [value, expected] of [["", "0"], ["  ", "0"]]) {
    const childEnv = emulator.buildEmulatorChildEnv("/Library/PICO/sdk/6.2/emulator/emulator", "/fixture/home/.pico/avd", { ANDROID_EMU_ENABLE_CRASH_REPORTING: value });
    assert.equal(childEnv.ANDROID_EMU_ENABLE_CRASH_REPORTING, expected, "a blank value counts as unset, as in restart-emulator.sh");
  }
  for (const value of ["1", "0"]) {
    const childEnv = emulator.buildEmulatorChildEnv(
      "/Library/PICO/sdk/6.2/emulator/emulator",
      "/fixture/home/.pico/avd",
      { ANDROID_EMU_ENABLE_CRASH_REPORTING: value },
    );
    assert.equal(childEnv.ANDROID_EMU_ENABLE_CRASH_REPORTING, value);
  }
});

test("discovery records expose the qemu PID and adb serial while malformed records fail closed", (t) => {
  assert.equal(typeof emulator.parseEmulatorDiscoveryRecord, "function");

  const valid = emulator.parseEmulatorDiscoveryRecord(
    "/fixture/pico_running/pid_93013.ini",
    "port.serial=5554\r\ngrpc.port=8554\r\ngrpc.token=fixture-token\r\n",
  );
  assert.deepEqual(valid, {
    file: "/fixture/pico_running/pid_93013.ini",
    pid: 93013,
    serial: "emulator-5554",
    entries: {
      "port.serial": "5554",
      "grpc.port": "8554",
      "grpc.token": "fixture-token",
    },
  });

  const malformed = emulator.parseEmulatorDiscoveryRecord(
    "/fixture/pico_running/pid_not-a-pid.ini",
    "missing delimiter\n=missing-key\nport.serial=not-a-port\ngrpc.port=8554\n",
  );
  assert.deepEqual(malformed, {
    file: "/fixture/pico_running/pid_not-a-pid.ini",
    pid: null,
    serial: null,
    entries: {
      "port.serial": "not-a-port",
      "grpc.port": "8554",
    },
  });

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pico-emulator-discovery-test-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  assert.deepEqual(emulator.readDiscovery(path.join(scratch, "missing")), []);
});

test("discovery directory races and non-file ini entries are ignored per record", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pico-emulator-discovery-race-test-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.mkdirSync(path.join(scratch, "broken.ini"));
  fs.writeFileSync(path.join(scratch, "pid_24680.ini"), "port.serial=5556\ngrpc.port=8556\n", "utf8");

  assert.deepEqual(emulator.readDiscovery(scratch), [{
    file: path.join(scratch, "pid_24680.ini"),
    pid: 24680,
    serial: "emulator-5556",
    entries: {
      "port.serial": "5556",
      "grpc.port": "8556",
    },
  }]);
});

test("emulator boot defaults cold starts to a 600-second overridable timeout", () => {
  const registrations = new Map();
  emulator.registerEmulatorTools({
    registerTool(name, metadata, handler) {
      registrations.set(name, { metadata, handler });
    },
  });

  const timeoutSchema = registrations.get("emulator_boot")?.metadata.inputSchema.bootTimeoutSec;
  assert.ok(timeoutSchema);
  assert.equal(timeoutSchema.parse(undefined), 600);
  assert.equal(timeoutSchema.parse(37), 37);
});

test("a zero-exit launcher hands off to the discovered qemu process without leaking Android roots", (t) => {
  const fixture = runBootFixture(t);
  assert.equal(fixture.output.result.isError, undefined);
  const payload = JSON.parse(fixture.output.result.content[0].text);
  assert.equal(payload.serial, "emulator-5554");
  assert.equal(payload.pid, 93013);
  assert.equal(payload.qemuPid, 93013);
  assert.equal(typeof payload.launcherPid, "number");
  assert.deepEqual(fixture.childEnv.slice(0, 4), [fixture.expectedAvdHome, fixture.expectedSdkRoot, fixture.expectedSdkRoot, "0"]);
  assert.match(fixture.childEnv[4], /(^| )-no-window( |$)/);
  assert.deepEqual(fixture.output.serverEnv, {
    ANDROID_HOME: "/poisoned/server/sdk",
    ANDROID_SDK_ROOT: "/poisoned/server/sdk",
  });
});

test("emulator_boot defaults to the windowed engine because PICO routes gRPC XR input through the Qt window", (t) => {
  const registrations = new Map();
  emulator.registerEmulatorTools({ registerTool(name, metadata, handler) { registrations.set(name, { metadata, handler }); } });
  assert.equal(registrations.get("emulator_boot")?.metadata.inputSchema.headless.parse(undefined), false);
  const fixture = runBootFixture(t, { headless: false });
  assert.equal(fixture.output.result.isError, undefined);
  assert.doesNotMatch(fixture.childEnv[4], /-no-window/);
  assert.match(fixture.childEnv[4], /-grpc-use-token/);
});

test("a replaced stale discovery pathname is recognized as the new qemu record", (t) => {
  const fixture = runBootFixture(t, { staleDiscovery: true, bootTimeoutSec: 5 });
  assert.equal(fixture.output.result.isError, undefined);
  const payload = JSON.parse(fixture.output.result.content[0].text);
  assert.equal(payload.serial, "emulator-5554");
  assert.equal(payload.qemuPid, 93013);
});

test("a boot timeout reports the qemu PID discovered after launcher handoff", (t) => {
  const fixture = runBootFixture(t, { deviceAppears: false, bootTimeoutSec: 1 });
  assert.equal(fixture.output.result.isError, true);
  assert.match(fixture.output.result.content[0].text, /Timed out after 1s/);
  assert.match(fixture.output.result.content[0].text, /QEMU PID 93013/);
});

test("a nonzero launcher exit remains an immediate boot failure", (t) => {
  const fixture = runBootFixture(t, { launcherExit: 7, deviceAppears: false });
  assert.equal(fixture.output.result.isError, true);
  assert.match(fixture.output.result.content[0].text, /exited early \(code 7\)/);
});

test("a signaled launcher remains an immediate boot failure", (t) => {
  const fixture = runBootFixture(t, { launcherSignal: "TERM", deviceAppears: false });
  assert.equal(fixture.output.result.isError, true);
  assert.match(fixture.output.result.content[0].text, /exited early \(signal SIGTERM\)/);
});

// ── PICO pointer lane over gRPC (runtime-checked on emulator 6.2.1, 2026-12-05) ─────────────────
// sendMouse `buttons` is a PICO opcode routed into the emulator window. These pin the encoding the
// live experiments used: right 7/8/9 turned the camera, 1/3 pinched, and every gesture ended on a
// hover so the latest-wins input mailbox flushes the final state.

test("pointer drags use the PICO opcode triplet, pace every step and end on a hover", async () => {
  const { dragSteps, POINTER_STEP_MS, HOVER_OPCODE } = await import("../dist/emulatorpointer.js");
  const steps = dragSteps("right", { x: 300, y: 405 }, 200, 0);
  assert.deepEqual(steps[0], { x: 300, y: 405, buttons: 7, delayMs: POINTER_STEP_MS });
  assert.ok(steps.slice(1, -2).every((s) => s.buttons === 8 && s.delayMs === POINTER_STEP_MS));
  assert.ok(steps.slice(1, -2).every((s, i, a) => i === 0 || s.x - a[i - 1].x <= 20), "moves are at most 20 px apart");
  assert.deepEqual(steps.at(-2), { x: 500, y: 405, buttons: 9, delayMs: POINTER_STEP_MS });
  assert.deepEqual(steps.at(-1), { x: 500, y: 405, buttons: HOVER_OPCODE, delayMs: 0 });
  assert.deepEqual(dragSteps("middle", { x: 0, y: 0 }, 0, -60).map((s) => s.buttons), [4, 5, 5, 5, 6, 0]);
  assert.deepEqual(dragSteps("left", { x: 0, y: 0 }, 5, 0).map((s) => s.buttons), [1, 2, 3, 0]);
  assert.throws(() => dragSteps("right", { x: Number.NaN, y: 0 }, 1, 0), /finite/);
});

test("a pinch hovers, presses, holds, releases and hovers again", async () => {
  const { tapSteps } = await import("../dist/emulatorpointer.js");
  assert.deepEqual(tapSteps({ x: 322, y: 331 }), [
    { x: 322, y: 331, buttons: 0, delayMs: 40 },
    { x: 322, y: 331, buttons: 1, delayMs: 80 },
    { x: 322, y: 331, buttons: 3, delayMs: 40 },
    { x: 322, y: 331, buttons: 0, delayMs: 0 },
  ]);
  assert.throws(() => tapSteps({ x: 1, y: 1 }, 5), /holdMs/);
});

test("guest pixels map to window-content points by width ratio (the measured 811 pt / 2160 px window)", async () => {
  const { guestToWindow } = await import("../dist/emulatorpointer.js");
  // The Settings icon at guest (857, 881) was pinched at window (322, 331) in the live run.
  assert.deepEqual(guestToWindow({ x: 857, y: 881 }, 811, 2160), { x: 322, y: 331 });
  assert.throws(() => guestToWindow({ x: 1, y: 1 }, 0, 2160), /positive/);
});

test("pointer steps are sent in order on display 0 with their pacing", async () => {
  const { sendPointerSteps, tapSteps } = await import("../dist/emulatorpointer.js");
  const sent = [], slept = [];
  const n = await sendPointerSteps(async (req) => { sent.push(req); }, tapSteps({ x: 10, y: 20 }, 60), async (ms) => { slept.push(ms); });
  assert.equal(n, 4);
  assert.deepEqual(sent.map((r) => r.buttons), [0, 1, 3, 0]);
  assert.ok(sent.every((r) => r.display === 0 && r.x === 10 && r.y === 20));
  assert.deepEqual(slept, [40, 60, 40]);
});

test("emulator_look defaults to the gRPC lane and refuses a tap without a point", async () => {
  const { registerEmulatorLookTools } = await import("../dist/emulatorlook.js");
  const tools = new Map();
  registerEmulatorLookTools({ registerTool(name, metadata, handler) { tools.set(name, { metadata, handler }); } });
  const look = tools.get("emulator_look");
  assert.equal(look.metadata.inputSchema.lane.parse(undefined), "grpc");
  assert.equal(look.metadata.inputSchema.gesture.parse(undefined), "drag");
  assert.equal(look.metadata.inputSchema.reset.parse(undefined), false);
  const noPoint = await look.handler({ dx: 0, lane: "grpc", gesture: "tap", holdMs: 80, reset: false });
  assert.equal(noPoint.isError, true);
  assert.match(noPoint.content[0].text, /at=\{x,y\}/);
  const cgTap = await look.handler({ dx: 0, lane: "cgevent", gesture: "tap", at: { x: 1, y: 1 }, holdMs: 80, reset: false });
  assert.equal(cgTap.isError, true);
  assert.match(cgTap.content[0].text, /lane:'grpc'/);
  const tsNoPoint = await look.handler({ dx: 0, lane: "testserver", gesture: "tap", holdMs: 250, reset: false });
  assert.equal(tsNoPoint.isError, true);
  assert.match(tsNoPoint.content[0].text, /at=\{x,y\}/);
  const tsResetTap = await look.handler({ dx: 0, lane: "testserver", gesture: "tap", at: { x: 100, y: 200 }, holdMs: 250, reset: true });
  assert.equal(tsResetTap.isError, true);
  assert.match(tsResetTap.content[0].text, /pre-reset pose/);
  const resetTap = await look.handler({ dx: 0, lane: "grpc", gesture: "tap", at: { x: 1, y: 1 }, holdMs: 80, reset: true });
  assert.equal(resetTap.isError, true);
  assert.match(resetTap.content[0].text, /pre-reset pose/);
  const leftDrag = await look.handler({ dx: 50, lane: "grpc", gesture: "drag", button: "left", holdMs: 80, reset: false });
  assert.equal(leftDrag.isError, true);
  assert.match(leftDrag.content[0].text, /pinch/);
});

test("xr_send_key sends PICO commands in the key field, not text", async () => {
  const src = fs.readFileSync(new URL("../src/grpc.ts", import.meta.url), "utf8");
  assert.match(src, /sendKey", \{ eventType: "keypress", key: picoCommand \}/);
  const { PICO_COMMANDS } = await import("../dist/emulatorpointer.js");
  assert.deepEqual(Object.keys(PICO_COMMANDS), ["PicoResetCamera", "PicoChangeToRightController", "PicoChangeToLeftController"]);
});
