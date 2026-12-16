import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import {
  TEST_SERVER_COMMAND_JSON,
  TEST_SERVER_DEFAULT_PORT,
  TEST_SERVER_MAX_REQUEST_BYTES,
  TEST_SERVER_PROTOCOL_VERSION,
  TestServerClient,
  TestServerError,
  buildGazePinchSequence,
  buildGrabMoveSequence,
  buildHandPose26,
  buildPinchDragSequence,
  buildPokeSequence,
  buildTwoHandSequence,
  exchangeTestServerFrame,
  resolveTestServerHost,
  resolveTestServerPort,
  runHandScript,
  validateCanonicalRequest,
} from "../dist/testserver.js";

function defaultCapabilities(overrides = {}) {
  return {
    schemaVersion: 1,
    scene_control_v1: { supported: true, version: 1 },
    advanced_settings_control_v1: { supported: true, version: 1 },
    interaction_mode_control_v1: { supported: true, version: 1 },
    guest_pointer_tap_v1: { supported: true, version: 1 },
    guest_pointer_drag_v1: { supported: true, version: 1 },
    spatial_hand_input_v1: { supported: true, version: 1 },
    hand_joint_keyframes_v1: { supported: true, version: 1 },
    gaze_input_v1: { supported: true, version: 1 },
    language_state_v1: { supported: true, version: 1 },
    audio_output_metrics_v1: { supported: true, version: 1 },
    guest_audio_config_ack_v1: { supported: true, version: 1 },
    ...overrides,
  };
}

function defaultStateData(overrides = {}) {
  return {
    uiControlEnabled: true,
    port: 20178,
    capabilities: defaultCapabilities(),
    scene: { currentName: "livingroom_day", currentScene: 2, guestAcknowledged: false },
    interaction: { mode: "eye_hand", trackingModeName: "eye_hand", onlineHand: 1 },
    handInput: { active: false, mode: "idle", hand: "right", hands: [] },
    gazeInput: { active: false, mode: "idle" },
    ...overrides,
  };
}

function encodeResponseFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(payload.byteLength, 0);
  return Buffer.concat([hdr, payload]);
}

async function startFixtureServer(handler) {
  const receivedOps = [];
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", async (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8) {
        const command = buf.readUInt32BE(0);
        const len = buf.readUInt32BE(4);
        if (buf.length < 8 + len) break;
        const body = buf.subarray(8, 8 + len);
        buf = buf.subarray(8 + len);
        const req = JSON.parse(body.toString("utf8"));
        receivedOps.push({ command, req });
        await handler({ socket, command, req, receivedOps });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    port: addr.port,
    receivedOps,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("port and host resolution prioritizes explicit port, rejects invalid config, maps localhost", () => {
  assert.equal(resolveTestServerPort(undefined, {}), TEST_SERVER_DEFAULT_PORT);
  assert.equal(resolveTestServerPort(undefined, { AEMU_TEST_SERVER_PORT: "21000" }), 21000);
  assert.equal(resolveTestServerPort(22000, { AEMU_TEST_SERVER_PORT: "21000" }), 22000);
  assert.equal(resolveTestServerHost(undefined), "127.0.0.1");
  assert.equal(resolveTestServerHost("localhost"), "127.0.0.1");
  assert.equal(resolveTestServerHost("127.0.0.2"), "127.0.0.2");

  for (const badEnv of ["", "abc", "0", "65536", "-1"]) {
    assert.throws(
      () => resolveTestServerPort(undefined, { AEMU_TEST_SERVER_PORT: badEnv }),
      (e) => e instanceof TestServerError && e.kind === "validation" && e.outcomeUnknown === false,
    );
  }
  assert.throws(() => resolveTestServerPort(70000, {}), (e) => e instanceof TestServerError && e.kind === "validation");
  assert.throws(() => resolveTestServerHost("example.com"), (e) => e instanceof TestServerError && e.kind === "validation");
});

test("framing handles 1-byte TCP chunks, UTF-8 byte lengths, request > 64 KiB, and response size bounds", async (t) => {
  const srv = await startFixtureServer(async ({ socket, command, req }) => {
    assert.equal(command, TEST_SERVER_COMMAND_JSON);
    if (req.op === "get_state") {
      const frame = encodeResponseFrame({
        protocolVersion: TEST_SERVER_PROTOCOL_VERSION,
        requestId: req.requestId,
        ok: true,
        data: { ...defaultStateData(), note: "测试 UTF-8 café 🖐️" },
        result: { ...defaultStateData(), note: "测试 UTF-8 café 🖐️" },
      });
      // Drip 1 byte at a time on first byte boundary to exercise chunked assembly.
      for (let i = 0; i < Math.min(12, frame.length); i++) {
        socket.write(frame.subarray(i, i + 1));
        await new Promise((r) => setTimeout(r, 2));
      }
      socket.write(frame.subarray(12));
    }
  });
  t.after(() => srv.close());

  const resp = await exchangeTestServerFrame(
    { version: 1, requestId: "utf8-chunk-01", op: "get_state" },
    { port: srv.port, timeoutMs: 2_000 },
  );
  assert.equal(resp.ok, true);
  assert.equal(resp.data.note, "测试 UTF-8 café 🖐️");

  // Request payload > 65536 bytes is rejected locally before connecting.
  const hugeTarget = "a".repeat(TEST_SERVER_MAX_REQUEST_BYTES + 10);
  assert.throws(
    () => validateCanonicalRequest({ version: 1, requestId: "too-big", op: "get_widget", target: hugeTarget }),
    (e) => e instanceof TestServerError && e.kind === "validation" && e.outcomeUnknown === false,
  );

  // Zero-length response frame rejected.
  const zeroSrv = await startFixtureServer(({ socket }) => {
    const hdr = Buffer.allocUnsafe(4);
    hdr.writeUInt32BE(0, 0);
    socket.write(hdr);
  });
  t.after(() => zeroSrv.close());
  await assert.rejects(
    () => exchangeTestServerFrame({ version: 1, requestId: "zero-resp", op: "get_state" }, { port: zeroSrv.port }),
    (e) => e instanceof TestServerError && e.kind === "protocol" && e.outcomeUnknown === false,
  );

  // Oversized response frame (> maxResponseBytes) rejected cleanly.
  const bigRespSrv = await startFixtureServer(({ socket }) => {
    const hdr = Buffer.allocUnsafe(4);
    hdr.writeUInt32BE(1024, 0);
    socket.write(hdr);
  });
  t.after(() => bigRespSrv.close());
  await assert.rejects(
    () =>
      exchangeTestServerFrame(
        { version: 1, requestId: "oversize-resp", op: "get_state" },
        { port: bigRespSrv.port, maxResponseBytes: 512 },
      ),
    (e) => e instanceof TestServerError && e.kind === "protocol",
  );
});

test("envelope checks reject protocolVersion mismatch, requestId mismatch, and surface ok=false", async (t) => {
  const srv = await startFixtureServer(({ socket, req }) => {
    if (req.requestId === "bad-ver") {
      socket.write(encodeResponseFrame({ protocolVersion: 2, requestId: req.requestId, ok: true, data: {} }));
    } else if (req.requestId === "bad-id") {
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: "other-id", ok: true, data: {} }));
    } else {
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: false, error: "widget not found" }));
    }
  });
  t.after(() => srv.close());

  await assert.rejects(
    () => exchangeTestServerFrame({ version: 1, requestId: "bad-ver", op: "get_state" }, { port: srv.port }),
    (e) => e instanceof TestServerError && e.kind === "protocol",
  );
  await assert.rejects(
    () => exchangeTestServerFrame({ version: 1, requestId: "bad-id", op: "get_state" }, { port: srv.port }),
    (e) => e instanceof TestServerError && e.kind === "protocol",
  );
  await assert.rejects(
    () => exchangeTestServerFrame({ version: 1, requestId: "srv-err", op: "get_widget", target: "missing" }, { port: srv.port }),
    (e) => e instanceof TestServerError && e.kind === "server" && e.message === "widget not found" && e.response?.ok === false,
  );
});

test("preflight blocks writes when uiControlEnabled=false or capability missing while allowing exempt read-only ops", async (t) => {
  let stateOverrides = {
    uiControlEnabled: false,
    capabilities: defaultCapabilities({
      hand_joint_keyframes_v1: { supported: false, version: 1, reason: "unsupported" },
      gaze_input_v1: { supported: false, version: 1, reason: "unsupported" },
    }),
  };
  const srv = await startFixtureServer(({ socket, req }) => {
    if (req.op === "get_state") {
      socket.write(encodeResponseFrame({
        protocolVersion: 1,
        requestId: req.requestId,
        ok: true,
        data: defaultStateData(stateOverrides),
        result: defaultStateData(stateOverrides),
      }));
      return;
    }
    if (req.op === "get_scene") {
      socket.write(encodeResponseFrame({
        protocolVersion: 1,
        requestId: req.requestId,
        ok: true,
        data: { currentName: "livingroom_day", currentScene: 2 },
        result: { currentName: "livingroom_day", currentScene: 2 },
      }));
      return;
    }
    socket.write(encodeResponseFrame({
      protocolVersion: 1,
      requestId: req.requestId,
      ok: true,
      data: { accepted: true },
      result: { accepted: true },
    }));
  });
  t.after(() => srv.close());

  const client = new TestServerClient({ port: srv.port });

  // Read-only exempt ops succeed even when uiControlEnabled=false.
  const scene = await client.getScene();
  assert.equal(scene.currentName, "livingroom_day");

  // Write rejected locally at preflight without sending the write op.
  await assert.rejects(
    () => client.setInteractionMode("eye_hand"),
    (e) => e instanceof TestServerError && e.kind === "preflight" && /uiControlEnabled/.test(e.message),
  );
  assert.equal(srv.receivedOps.some((entry) => entry.req.op === "set_interaction_mode"), false);

  // Enable uiControl, keep hand_joint_keyframes_v1 & gaze_input_v1 disabled:
  stateOverrides = {
    uiControlEnabled: true,
    capabilities: defaultCapabilities({
      hand_joint_keyframes_v1: { supported: false, version: 1, reason: "missing joints" },
      gaze_input_v1: { supported: false, version: 1, reason: "missing gaze" },
    }),
  };

  // Custom 26-joint sequence must fail preflight (never fall back to templates).
  const poke = buildPokeSequence({ x: 0.5, y: 0.5, useCustomJoints: true });
  await assert.rejects(
    () => client.injectHandSequence(poke.tracks),
    (e) => e instanceof TestServerError && e.kind === "preflight" && e.capability === "hand_joint_keyframes_v1",
  );

  // Sequence with gaze must fail preflight (never downgrade to hand-only).
  const gp = buildGazePinchSequence({ x: 0.5, y: 0.5 });
  await assert.rejects(
    () => client.injectHandSequence(gp.tracks, { gaze: gp.gaze }),
    (e) => e instanceof TestServerError && e.kind === "preflight" && e.capability === "gaze_input_v1",
  );
  assert.equal(srv.receivedOps.some((entry) => entry.req.op === "inject_hand_sequence"), false);

  // Blocked destructive emulator-exit ops are rejected locally.
  assert.throws(
    () => validateCanonicalRequest({ version: 1, requestId: "gfx", op: "set_graphics_level", level: "high" }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );
  assert.throws(
    () => validateCanonicalRequest({ version: 1, requestId: "cls", op: "close_emulator" }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );
});

test("client validation enforces schema and cross-field rules for hands, joints, gaze, trajectories, pointers, and scenes", () => {
  // Release gesture rejects extra fields.
  assert.throws(
    () => validateCanonicalRequest({ version: 1, requestId: "rel-bad", op: "set_hand_gesture", hand: "right", gesture: "release", x: 0.5 }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );

  // Hand sequence must start atMs=0, first gesture open|pinch, final gesture release, unique hands.
  assert.throws(
    () =>
      validateCanonicalRequest({
        version: 1,
        requestId: "seq-bad-start",
        op: "inject_hand_sequence",
        tracks: [{
          hand: "right",
          keyframes: [
            { atMs: 10, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "open" },
            { atMs: 100, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "release" },
          ],
        }],
      }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );

  assert.throws(
    () =>
      validateCanonicalRequest({
        version: 1,
        requestId: "seq-dup-hand",
        op: "inject_hand_sequence",
        tracks: [
          {
            hand: "right",
            keyframes: [
              { atMs: 0, x: 0.3, y: 0.5, depthMeters: 0.5, gesture: "open" },
              { atMs: 100, x: 0.3, y: 0.5, depthMeters: 0.5, gesture: "release" },
            ],
          },
          {
            hand: "right",
            keyframes: [
              { atMs: 0, x: 0.7, y: 0.5, depthMeters: 0.5, gesture: "open" },
              { atMs: 100, x: 0.7, y: 0.5, depthMeters: 0.5, gesture: "release" },
            ],
          },
        ],
      }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );

  // All-or-nothing joints + zero quaternion check.
  const openJoints = buildHandPose26("open", "right");
  assert.throws(
    () =>
      validateCanonicalRequest({
        version: 1,
        requestId: "seq-partial-joints",
        op: "inject_hand_sequence",
        tracks: [{
          hand: "right",
          keyframes: [
            { atMs: 0, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "open", joints: openJoints },
            { atMs: 100, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "release" },
          ],
        }],
      }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );
  const badJoints = openJoints.map((j, i) => (i === 0 ? { position: [0, 0, 0], rotation: [0, 0, 0, 0] } : j));
  assert.throws(
    () =>
      validateCanonicalRequest({
        version: 1,
        requestId: "seq-zero-quat",
        op: "inject_hand_sequence",
        tracks: [{
          hand: "right",
          keyframes: [
            { atMs: 0, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "open", joints: badJoints },
            { atMs: 100, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "release", joints: openJoints },
          ],
        }],
      }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );

  // gaze + gazeFollow mutual exclusion, gazeFollow single-track only, gaze end <= hand end.
  assert.throws(
    () =>
      validateCanonicalRequest({
        version: 1,
        requestId: "seq-gaze-both",
        op: "inject_hand_sequence",
        gaze: { keyframes: [{ atMs: 0, x: 0.5, y: 0.5, depthMeters: 1.5 }] },
        gazeFollow: "index_tip",
        tracks: [{
          hand: "right",
          keyframes: [
            { atMs: 0, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "open" },
            { atMs: 200, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "release" },
          ],
        }],
      }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );
  const twoHand = buildTwoHandSequence({ center: { x: 0.5, y: 0.5 }, startSpan: 0.2, endSpan: 0.5 });
  assert.throws(
    () =>
      validateCanonicalRequest({
        version: 1,
        requestId: "seq-follow-two",
        op: "inject_hand_sequence",
        gazeFollow: "index_tip",
        tracks: twoHand.tracks,
      }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );
  assert.throws(
    () =>
      validateCanonicalRequest({
        version: 1,
        requestId: "seq-gaze-long",
        op: "inject_hand_sequence",
        gaze: { keyframes: [{ atMs: 0, x: 0.5, y: 0.5, depthMeters: 1 }, { atMs: 500, x: 0.6, y: 0.5, depthMeters: 1 }] },
        tracks: [{
          hand: "right",
          keyframes: [
            { atMs: 0, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "open" },
            { atMs: 200, x: 0.5, y: 0.5, depthMeters: 0.5, gesture: "release" },
          ],
        }],
      }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );

  // Trajectory constraints: near < far, startSpan !== endSpan, two_hand_scale + gazeFollow rejected.
  assert.throws(
    () =>
      validateCanonicalRequest({
        version: 1,
        requestId: "traj-near-far",
        op: "inject_hand_trajectory",
        trajectory: { type: "push_pull", hand: "right", x: 0.5, y: 0.5, nearDepthMeters: 0.8, farDepthMeters: 0.3 },
      }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );
  assert.throws(
    () =>
      validateCanonicalRequest({
        version: 1,
        requestId: "traj-2h-follow",
        op: "inject_hand_trajectory",
        gazeFollow: "index_tip",
        trajectory: { type: "two_hand_scale", center: { x: 0.5, y: 0.5 }, startSpan: 0.2, endSpan: 0.6 },
      }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );

  // Custom scene rejects relative path and non-image extension.
  assert.throws(
    () => validateCanonicalRequest({ version: 1, requestId: "sc-rel", op: "set_scene", scene: "custom", imagePath: "pano.png" }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );
  assert.throws(
    () => validateCanonicalRequest({ version: 1, requestId: "sc-ext", op: "set_scene", scene: "custom", imagePath: "/tmp/pano.bmp" }),
    (e) => e instanceof TestServerError && e.kind === "validation",
  );
});

test("action polling handles completed, failed, and timeout without resending write requests", async (t) => {
  let handPolls = 0;
  let tapPolls = 0;
  let sequenceSubmitCount = 0;
  let modeWriteCount = 0;

  const srv = await startFixtureServer(({ socket, req }) => {
    if (req.op === "get_state") {
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: defaultStateData(), result: defaultStateData() }));
      return;
    }
    if (req.op === "inject_hand_sequence") {
      sequenceSubmitCount++;
      socket.write(encodeResponseFrame({
        protocolVersion: 1,
        requestId: req.requestId,
        ok: true,
        data: { accepted: true, actionId: 42, state: "running" },
        result: { accepted: true, actionId: 42, state: "running" },
      }));
      return;
    }
    if (req.op === "get_hand_action") {
      handPolls++;
      const state = req.actionId === 42 ? (handPolls < 3 ? "running" : "completed") : (req.actionId === 99 ? "failed" : "running");
      const data = { actionId: req.actionId, state, active: state === "running", ...(state === "failed" ? { error: "timing overrun" } : {}) };
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data, result: data }));
      return;
    }
    if (req.op === "inject_guest_tap") {
      socket.write(encodeResponseFrame({
        protocolVersion: 1,
        requestId: req.requestId,
        ok: true,
        data: { accepted: true, actionId: 77, state: "aiming" },
        result: { accepted: true, actionId: 77, state: "aiming" },
      }));
      return;
    }
    if (req.op === "get_input_action") {
      tapPolls++;
      const state = tapPolls < 2 ? "pressed" : "completed";
      const data = { actionId: req.actionId, state, active: state !== "completed" };
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data, result: data }));
      return;
    }
    if (req.op === "set_interaction_mode") {
      modeWriteCount++;
      // First write simulates timeout (never replies), second write drops socket mid-stream.
      if (modeWriteCount === 1) return;
      socket.destroy();
    }
  });
  t.after(() => srv.close());

  const client = new TestServerClient({ port: srv.port, timeoutMs: 120, pollIntervalMs: 10 });

  const gp = buildGazePinchSequence({ x: 0.5, y: 0.35 });
  const handDone = await client.injectHandSequence(gp.tracks, { gaze: gp.gaze });
  assert.equal(handDone.actionId, 42);
  assert.equal(handDone.final.state, "completed");
  assert.equal(sequenceSubmitCount, 1);
  assert.equal(handPolls, 3);

  const tapDone = await client.injectGuestTap({ source: "eye_hand", hand: "right", x: 0.5, y: 0.5 });
  assert.equal(tapDone.actionId, 77);
  assert.equal(tapDone.final.state, "completed");
  assert.equal(tapPolls, 2);

  await assert.rejects(
    () => client.waitHandAction(99, { waitTimeoutMs: 500 }),
    (e) => e instanceof TestServerError && e.kind === "action_failed" && e.actionId === 99 && e.outcomeUnknown === true,
  );
  await assert.rejects(
    () => client.waitHandAction(100, { waitTimeoutMs: 60 }),
    (e) => e instanceof TestServerError && e.kind === "wait_timeout" && e.actionId === 100 && e.outcomeUnknown === true,
  );

  // Never resend write after timeout or premature socket close; both surface outcomeUnknown=true.
  await assert.rejects(
    () => client.setInteractionMode("eye_hand"),
    (e) => e instanceof TestServerError && e.kind === "transport" && e.outcomeUnknown === true,
  );
  assert.equal(modeWriteCount, 1);

  await assert.rejects(
    () => client.setInteractionMode("eye_hand"),
    (e) => e instanceof TestServerError && e.kind === "transport" && e.outcomeUnknown === true,
  );
  assert.equal(modeWriteCount, 2);
});

test("lease release confirms handInput.active==false and custom scene polls until currentName=='custom'", async (t) => {
  let handActive = false;
  let gazeActive = false;
  let scenePolls = 0;
  let currentScene = { currentName: "livingroom_day", currentScene: 2, guestAcknowledged: false };
  const callOrder = [];

  const srv = await startFixtureServer(({ socket, req }) => {
    callOrder.push(req.op);
    if (req.op === "get_state") {
      if (currentScene.pendingCustom && ++scenePolls >= 3) {
        currentScene = { currentName: "custom", currentScene: 10001, guestAcknowledged: false };
      }
      const data = defaultStateData({
        scene: currentScene,
        handInput: {
          active: handActive,
          mode: handActive ? "gesture" : "idle",
          hand: "right",
          hands: handActive ? [{ hand: "right", active: true, gesture: "pinch" }] : [],
        },
        gazeInput: { active: gazeActive, mode: gazeActive ? "fixed" : "idle" },
      });
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data, result: data }));
      return;
    }
    if (req.op === "get_scene") {
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: currentScene, result: currentScene }));
      return;
    }
    if (req.op === "set_gaze") {
      gazeActive = true;
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: { accepted: true, active: true }, result: { accepted: true, active: true } }));
      return;
    }
    if (req.op === "set_hand_gesture") {
      if (req.gesture === "release") {
        // Simulate 1-poll release delay before active flips false.
        setTimeout(() => { handActive = false; }, 30);
      } else {
        handActive = true;
      }
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: { accepted: true, gesture: req.gesture }, result: { accepted: true, gesture: req.gesture } }));
      return;
    }
    if (req.op === "release_gaze") {
      assert.equal(handActive, false, "hand must be released before release_gaze");
      gazeActive = false;
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: { accepted: true, active: false }, result: { accepted: true, active: false } }));
      return;
    }
    if (req.op === "set_scene") {
      if (req.scene === "custom") {
        currentScene = { currentName: "livingroom_day", currentScene: 2, pendingCustom: true };
        socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: { accepted: true, pending: true, imagePath: req.imagePath }, result: { accepted: true, pending: true, imagePath: req.imagePath } }));
      } else {
        currentScene = { currentName: req.scene, currentScene: 2, guestAcknowledged: false };
        socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: { accepted: true, scene: req.scene }, result: { accepted: true, scene: req.scene } }));
      }
      return;
    }
    socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: { accepted: true }, result: { accepted: true } }));
  });
  t.after(() => srv.close());

  const client = new TestServerClient({ port: srv.port, pollIntervalMs: 15 });
  await client.setGaze(0.5, 0.35);
  await client.setHandGesture("right", "pinch", { x: 0.5, y: 0.55, leaseMs: 1500 });
  const released = await client.releaseAllSynthetic({ timeoutMs: 2_000 });
  assert.deepEqual(released.releasedHands, ["right"]);
  assert.equal(released.releasedGaze, true);
  assert.equal(released.state.handInput.active, false);
  assert.equal(released.state.gazeInput.active, false);

  const customRes = await client.setCustomSceneAndWait("/tmp/marble-pano.png", { timeoutMs: 2_000, pollIntervalMs: 15 });
  assert.equal(customRes.accepted.pending, true);
  assert.equal(customRes.scene.currentName, "custom");
  assert.equal(customRes.scene.currentScene, 10001);
});

test("26-joint pose library and Meta XR Simulator parity script runner validate cleanly", async (t) => {
  // Check all 4 pose presets & left-hand X-mirroring.
  for (const preset of ["open", "poke", "pinch", "grab"]) {
    const right = buildHandPose26(preset, "right");
    const left = buildHandPose26(preset, "left");
    assert.equal(right.length, 26);
    assert.equal(left.length, 26);
    assert.equal(left[5].position[0], -right[5].position[0]);
  }
  // Pinch brings thumb_tip [5] and index_tip [10] within 8 mm.
  const pinchRight = buildHandPose26("pinch", "right");
  const tipDx = pinchRight[5].position[0] - pinchRight[10].position[0];
  const tipDy = pinchRight[5].position[1] - pinchRight[10].position[1];
  const tipDz = pinchRight[5].position[2] - pinchRight[10].position[2];
  assert.ok(Math.hypot(tipDx, tipDy, tipDz) < 0.008);

  // Verify sequence builders produce canonical schema-valid requests.
  for (const [label, req] of [
    ["poke", { version: 1, requestId: "b1", op: "inject_hand_sequence", ...buildPokeSequence({ x: 0.5, y: 0.5 }) }],
    ["pinch_drag", { version: 1, requestId: "b2", op: "inject_hand_sequence", ...buildPinchDragSequence({ start: { x: 0.3, y: 0.5, depthMeters: 0.5 }, end: { x: 0.7, y: 0.5, depthMeters: 0.5 } }) }],
    ["grab_move", { version: 1, requestId: "b3", op: "inject_hand_sequence", ...buildGrabMoveSequence({ start: { x: 0.4, y: 0.5, depthMeters: 0.45 }, end: { x: 0.6, y: 0.4, depthMeters: 0.45 } }) }],
    ["two_hand", { version: 1, requestId: "b4", op: "inject_hand_sequence", ...buildTwoHandSequence({ center: { x: 0.5, y: 0.5 }, startSpan: 0.2, endSpan: 0.6 }) }],
  ]) {
    const encoded = validateCanonicalRequest(req);
    assert.ok(encoded.byteLength > 0 && encoded.byteLength <= TEST_SERVER_MAX_REQUEST_BYTES, label);
  }

  let nextId = 1;
  const ops = [];
  const srv = await startFixtureServer(({ socket, req }) => {
    ops.push(req.op);
    if (req.op === "get_state") {
      const data = defaultStateData();
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data, result: data }));
      return;
    }
    if (req.op === "inject_hand_sequence" || req.op === "inject_hand_trajectory" || req.op === "inject_guest_tap") {
      const id = nextId++;
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: { accepted: true, actionId: id, state: "running" }, result: { accepted: true, actionId: id, state: "running" } }));
      return;
    }
    if (req.op === "get_hand_action" || req.op === "get_input_action") {
      socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: { actionId: req.actionId, state: "completed", active: false }, result: { actionId: req.actionId, state: "completed", active: false } }));
      return;
    }
    socket.write(encodeResponseFrame({ protocolVersion: 1, requestId: req.requestId, ok: true, data: { accepted: true }, result: { accepted: true } }));
  });
  t.after(() => srv.close());

  const client = new TestServerClient({ port: srv.port, pollIntervalMs: 5 });
  const scriptOut = await runHandScript(client, {
    name: "parity-smoke",
    steps: [
      { kind: "preset", preset: "gaze_pinch", x: 0.5, y: 0.4 },
      { kind: "preset", preset: "poke", x: 0.5, y: 0.5 },
      { kind: "preset", preset: "two_hand_scale", x: 0.5, y: 0.55, startSpan: 0.2, endSpan: 0.6 },
    ],
  });
  assert.equal(scriptOut.stepsExecuted, 3);
  assert.ok(ops.includes("set_interaction_mode"));
  assert.ok(ops.includes("inject_hand_sequence"));
  assert.ok(ops.includes("inject_hand_trajectory"));
});
