import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  TEST_SERVER_COMMAND_JSON,
  TEST_SERVER_PROTOCOL_VERSION,
  TestServerClient,
} from "../dist/testserver.js";
import { WorldLabsClient } from "../dist/worldlabsclient.js";
import { executeCustomEnvAction } from "../dist/customenv.js";
import { executeEmulatorHandsAction } from "../dist/emulatorhands.js";

const PNG_STUB = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(256, 0x42),
]);

function encodeTestServerFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.byteLength, 0);
  return Buffer.concat([header, payload]);
}

async function startMockMarbleHttp() {
  let credits = 10_000;
  let pollCount = 0;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    requests.push({ method: req.method, url: req.url, apiKey: req.headers["wlt-api-key"] ?? null });

    const sendJson = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "GET" && req.url === "/marble/v1/credits") {
      return sendJson(200, { remaining_credits: credits });
    }
    if (req.method === "POST" && req.url === "/marble/v1/worlds:list") {
      return sendJson(200, {
        worlds: [
          {
            world_id: "world-existing-0",
            display_name: "Seam M1 Fixture",
            model: "marble-1.1",
            assets: { imagery: { pano_url: `http://127.0.0.1:${address.port}/panos/existing.png` } },
          },
        ],
      });
    }
    if (req.method === "POST" && req.url === "/marble/v1/worlds:generate") {
      const parsed = bodyText ? JSON.parse(bodyText) : {};
      credits -= 1580;
      pollCount = 0;
      return sendJson(200, {
        operation_id: "op-zen-1",
        done: false,
        metadata: { model: parsed.model },
      });
    }
    if (req.method === "GET" && req.url === "/marble/v1/operations/op-zen-1") {
      pollCount += 1;
      if (pollCount < 2) {
        return sendJson(200, { operation_id: "op-zen-1", done: false });
      }
      return sendJson(200, {
        operation_id: "op-zen-1",
        done: true,
        response: { world_id: "world-gen-1" },
      });
    }
    if (req.method === "GET" && req.url === "/marble/v1/worlds/world-existing-0") {
      return sendJson(200, {
        world_id: "world-existing-0",
        display_name: "Seam M1 Fixture",
        assets: { imagery: { pano_url: `http://127.0.0.1:${address.port}/panos/existing.png` } },
      });
    }
    if (req.method === "GET" && req.url === "/marble/v1/worlds/world-gen-1") {
      return sendJson(200, {
        world_id: "world-gen-1",
        display_name: "Generated Zen Fixture",
        assets: { imagery: { pano_url: `http://127.0.0.1:${address.port}/panos/gen.png` } },
      });
    }
    if (req.method === "GET" && (req.url === "/panos/existing.png" || req.url === "/panos/gen.png")) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG_STUB);
      return;
    }
    sendJson(404, { detail: "not found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/marble/v1`,
    getCredits: () => credits,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function startMockTestServer() {
  let currentScene = {
    created: true,
    currentName: "livingroom_day",
    currentScene: 2,
    guestAcknowledged: false,
    visible: true,
  };
  let interactionMode = "eye_hand";
  const ops = [];

  const statePayload = () => ({
    protocolVersion: TEST_SERVER_PROTOCOL_VERSION,
    uiControlEnabled: true,
    capabilities: {
      schemaVersion: 1,
      scene_control_v1: { supported: true, version: 1 },
      interaction_mode_control_v1: { supported: true, version: 1 },
      spatial_hand_input_v1: { supported: true, version: 1 },
      hand_joint_keyframes_v1: { supported: true, version: 1 },
      gaze_input_v1: { supported: true, version: 1 },
      guest_pointer_tap_v1: { supported: true, version: 1 },
      guest_pointer_drag_v1: { supported: true, version: 1 },
    },
    scene: currentScene,
    interaction: { mode: interactionMode, trackingModeName: interactionMode },
    handInput: { active: false, supported: true },
    gazeInput: { active: false, supported: true },
    inputAction: { active: false, actionId: 1, state: "idle" },
    window: { width: 811, height: 811 },
  });

  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8) {
        const len = buf.readUInt32BE(4);
        if (buf.length < 8 + len) break;
        const body = buf.subarray(8, 8 + len);
        buf = buf.subarray(8 + len);
        const req = JSON.parse(body.toString("utf8"));
        ops.push(req);
        const reply = (data) =>
          socket.write(encodeTestServerFrame({ ok: true, protocolVersion: 1, requestId: req.requestId, data }));
        if (req.op === "get_state") reply(statePayload());
        else if (req.op === "get_scene") reply({ scene: currentScene, state: statePayload() });
        else if (req.op === "set_scene") {
          if (req.scene === "custom") {
            currentScene = { ...currentScene, currentName: "custom", currentScene: 10000, imagePath: req.imagePath };
            reply({ accepted: true, scene: currentScene, state: statePayload() });
          } else {
            currentScene = { ...currentScene, currentName: req.scene, currentScene: 2 };
            reply({ accepted: true, scene: currentScene, state: statePayload() });
          }
        } else if (req.op === "set_interaction_mode") {
          interactionMode = req.mode;
          reply({ accepted: true, mode: interactionMode, state: statePayload() });
        } else if (req.op === "release_hand" || req.op === "release_gaze") {
          reply({ released: true, state: statePayload() });
        } else if (req.op === "inject_guest_tap") {
          reply({
            accepted: true,
            actionId: 9,
            inputAction: { actionId: 9, active: false, state: "completed", holdMs: req.holdMs },
          });
        } else if (req.op === "get_input_action") {
          reply({ actionId: 9, active: false, state: "completed" });
        } else {
          reply({ accepted: true, state: statePayload() });
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    port: addr.port,
    ops,
    getScene: () => currentScene,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("WorldLabsClient + emulator_custom_environment apply/generate/restore hermetically", async () => {
  const marble = await startMockMarbleHttp();
  const ts = await startMockTestServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pico-customenv-"));
  const statePath = path.join(tmpDir, "scene-state.json");
  const orbitLog = [];

  try {
    const wl = new WorldLabsClient({ baseUrl: marble.baseUrl, apiKey: "fixture-secret", pollIntervalMs: 10 });
    const creditsRes = await wl.getCredits();
    assert.equal(creditsRes.remainingCredits, 10_000);
    assert.equal(marble.requests[0].apiKey, "fixture-secret");

    const listRes = await executeCustomEnvAction(
      { action: "list_worlds", port: ts.port, worldLabsBaseUrl: marble.baseUrl },
      { createWorldLabsClient: () => wl, sceneStatePath: statePath },
    );
    const listed = JSON.parse(listRes.content[0].text);
    assert.equal(listed.count, 1);
    assert.equal(listed.worlds[0].worldId, "world-existing-0");

    // 1. Reject nonexistent imagePath
    const badPath = await executeCustomEnvAction(
      { action: "apply", imagePath: path.join(tmpDir, "missing.png"), port: ts.port },
      { createWorldLabsClient: () => wl, sceneStatePath: statePath },
    );
    assert.equal(badPath.isError, true);
    assert.match(badPath.content[0].text, /does not exist/i);

    // 2. Reject unsupported extension
    const badExtFile = path.join(tmpDir, "bad.webp");
    fs.writeFileSync(badExtFile, PNG_STUB);
    const badExt = await executeCustomEnvAction(
      { action: "apply", imagePath: badExtFile, port: ts.port },
      { createWorldLabsClient: () => wl, sceneStatePath: statePath },
    );
    assert.equal(badExt.isError, true);
    assert.match(badExt.content[0].text, /Unsupported custom scene image extension/i);

    // 3. Apply existing worldId (0 credit spend)
    const zeroSpendRes = await executeCustomEnvAction(
      {
        action: "apply",
        worldId: "world-existing-0",
        outputDir: tmpDir,
        port: ts.port,
        settleMs: 0,
      },
      {
        createWorldLabsClient: () => wl,
        sceneStatePath: statePath,
        orbitAndReset: async (_serial, dir) => {
          orbitLog.push(dir);
          return true;
        },
      },
    );
    assert.ok(!zeroSpendRes.isError, zeroSpendRes.content[0].text);
    const zeroOut = JSON.parse(zeroSpendRes.content[0].text);
    assert.equal(zeroOut.creditsSpent, 0);
    assert.equal(zeroOut.previousScene, "livingroom_day");
    assert.equal(zeroOut.scene.currentName, "custom");
    assert.ok(fs.existsSync(zeroOut.imagePath));

    // 4. Budget guard rejects generation whose cost exceeds maxCreditBudget before applying
    const overBudget = await executeCustomEnvAction(
      {
        action: "apply",
        prompt: "too pricey",
        maxCreditBudget: 500,
        outputDir: tmpDir,
        port: ts.port,
        settleMs: 0,
      },
      { createWorldLabsClient: () => wl, sceneStatePath: statePath },
    );
    assert.equal(overBudget.isError, true);
    assert.match(overBudget.content[0].text, /exceeding maxCreditBudget/i);

    // 5. Generate Marble world within budget -> poll -> download -> apply custom scene
    const genRes = await executeCustomEnvAction(
      {
        action: "apply",
        prompt: "Sunlit Japanese zen courtyard",
        model: "marble-1.1",
        maxCreditBudget: 5000,
        outputDir: tmpDir,
        port: ts.port,
        settleMs: 0,
      },
      { createWorldLabsClient: () => wl, sceneStatePath: statePath },
    );
    assert.ok(!genRes.isError, genRes.content[0].text);
    const genOut = JSON.parse(genRes.content[0].text);
    assert.equal(genOut.worldId, "world-gen-1");
    assert.equal(genOut.creditsSpent, 1580);
    assert.equal(genOut.previousScene, "livingroom_day");
    assert.equal(ts.getScene().currentName, "custom");

    // 6. Restore returns to saved built-in livingroom_day and resets camera
    const restRes = await executeCustomEnvAction(
      { action: "restore", port: ts.port, settleMs: 0 },
      {
        createWorldLabsClient: () => wl,
        sceneStatePath: statePath,
        orbitAndReset: async (_serial, dir) => {
          orbitLog.push(dir);
          return true;
        },
      },
    );
    assert.ok(!restRes.isError);
    const restOut = JSON.parse(restRes.content[0].text);
    assert.equal(restOut.restoredScene, "livingroom_day");
    assert.equal(ts.getScene().currentName, "livingroom_day");
    assert.ok(orbitLog.includes("reset"));

    // 7. Quick check of emulator_hands guest_tap default holdMs=250 & status
    const tapRes = await executeEmulatorHandsAction({
      action: "guest_tap",
      x: 0.5,
      y: 0.4,
      port: ts.port,
    });
    assert.ok(!tapRes.isError);
    const tapReq = ts.ops.find((o) => o.op === "inject_guest_tap");
    assert.equal(tapReq?.holdMs, 250);
  } finally {
    await ts.close();
    await marble.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
