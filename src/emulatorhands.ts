import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { adbExecutable } from "./adb.js";
import { observationCapturePath } from "./capturepaths.js";
import {
  TestServerClient,
  TestServerError,
  buildGazePinchSequence,
  buildGrabMoveSequence,
  buildHandPose26,
  buildPinchDragSequence,
  buildPokeSequence,
  buildTwoHandSequence,
  runHandScript,
  type GazeTrack,
  type GuestDragPoint,
  type HandGesture,
  type HandScript,
  type HandSide,
  type HandTrack,
  type HandTrajectory,
  type InteractionMode,
  type PointerSource,
  type TrajectoryPoint,
} from "./testserver.js";
import { expandHome, fail, image, okJson, run, runBinary } from "./util.js";

export const HAND_ACTIONS = [
  "status",
  "set_mode",
  "gaze",
  "hand_gesture",
  "hand_sequence",
  "hand_trajectory",
  "gaze_pinch",
  "poke",
  "pinch_drag",
  "grab_move",
  "two_hand",
  "guest_tap",
  "guest_drag",
  "run_script",
  "release",
  "screenshot",
  "start_recording",
  "stop_recording",
] as const;

export type HandAction = (typeof HAND_ACTIONS)[number];

const trajectoryPointSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  depthMeters: z.number().min(0.05).max(10),
});

export const emulatorHandsSchema = {
  action: z
    .enum(HAND_ACTIONS)
    .describe(
      "status = query Test Server state/capabilities; set_mode = switch eye_hand/controller_left/controller_right; gaze/hand_gesture = set synthetic gaze or hand pose with lease; gaze_pinch/poke/pinch_drag/grab_move/two_hand = high-level gesture presets; hand_sequence/hand_trajectory = raw timed multi-keyframe or built-in trajectory; guest_tap/guest_drag = host-coordinated tap or swipe; run_script = replay a HandScript JSON; release = release active synthetic hand/gaze leases; screenshot/start_recording/stop_recording = Test Server visual capture (defaults force16By9=false).",
    ),
  host: z.string().optional().describe("Test Server host (default 127.0.0.1 or PICO_EMU_TEST_HOST)."),
  port: z.number().int().positive().optional().describe("Test Server TCP port (default 20178 or PICO_EMU_TEST_PORT)."),
  serial: z.string().optional().describe("adb serial used only when capturing while synthetic input remains held (default emulator-5554)."),
  mode: z.enum(["controller_left", "controller_right", "eye_hand"]).optional().describe("Target interaction mode for set_mode."),
  hand: z.enum(["left", "right"]).optional().describe("Hand side (default right for single-hand actions; omit or 'all' on release via releaseTarget)."),
  releaseTarget: z.enum(["all", "left", "right", "gaze"]).optional().describe("What release should clear (default 'all')."),
  gesture: z.enum(["open", "pinch", "release"]).optional().describe("Pose preset for hand_gesture."),
  presetPose: z
    .enum(["open", "poke", "pinch", "grab"])
    .optional()
    .describe("Optional 26-joint custom OpenXR pose preset attached to hand_gesture (host-local, anchor-relative)."),
  x: z.number().min(0).max(1).optional().describe("Normalized horizontal coordinate [0, 1] left-to-right."),
  y: z.number().min(0).max(1).optional().describe("Normalized vertical coordinate [0, 1] top-to-bottom."),
  depthMeters: z.number().min(0.05).max(10).optional().describe("Hand or gaze depth in meters along forward camera ray."),
  gazeDepthMeters: z.number().min(0.05).max(10).optional().describe("Optional gaze ray depth in meters (gaze_pinch)."),
  leaseMs: z.number().int().min(100).max(30000).optional().describe("Synthetic gaze/hand lease duration in ms (100..30000)."),
  holdMs: z.number().int().min(20).max(5000).optional().describe("Pinch or tap hold duration in ms (guest_tap defaults to 250ms, reliable for SpatialUI buttons)."),
  durationMs: z.number().int().min(200).max(20000).optional().describe("Animation duration in ms for presets/trajectories."),
  startDepthMeters: z.number().min(0.05).max(10).optional().describe("Starting depth in meters for poke."),
  targetDepthMeters: z.number().min(0.05).max(10).optional().describe("Peak poke depth in meters."),
  useCustomJoints: z.boolean().optional().describe("Whether poke/grab_move attach 26-joint OpenXR keyframes (default true)."),
  start: trajectoryPointSchema.optional().describe("Start {x, y, depthMeters} for pinch_drag or grab_move."),
  end: trajectoryPointSchema.optional().describe("End {x, y, depthMeters} for pinch_drag or grab_move."),
  startSpan: z.number().min(0.02).max(1).optional().describe("Initial normalized horizontal separation between left and right hands (two_hand)."),
  endSpan: z.number().min(0.02).max(1).optional().describe("Final normalized horizontal separation between left and right hands (two_hand)."),
  twoHandMode: z.enum(["trajectory", "sequence"]).optional().describe("two_hand implementation: 'trajectory' (native two_hand_scale) or 'sequence' (timed pinch keyframes)."),
  source: z.enum(["controller", "eye_hand"]).optional().describe("Pointer source for guest_tap / guest_drag (default eye_hand)."),
  path: z
    .array(
      z.object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        atMs: z.number().int().min(0).max(10000),
      }),
    )
    .optional()
    .describe("Waypoint list [{x, y, atMs}] for guest_drag."),
  holdBeforeMoveMs: z.number().int().min(0).max(5000).optional().describe("Hold before moving in guest_drag."),
  holdAfterMoveMs: z.number().int().min(0).max(5000).optional().describe("Hold before releasing in guest_drag."),
  tracks: z.array(z.any()).optional().describe("Raw HandTrack[] array for hand_sequence."),
  gaze: z.any().optional().describe("Optional GazeTrack for hand_sequence or hand_trajectory."),
  gazeFollow: z.enum(["index_tip"]).optional().describe("Drive eye gaze dynamically from index_tip during hand_sequence/poke."),
  trajectory: z.any().optional().describe("Raw HandTrajectory object for hand_trajectory."),
  script: z.any().optional().describe("Inline HandScript object for run_script."),
  scriptPath: z.string().optional().describe("Path to a HandScript JSON file for run_script."),
  wait: z.boolean().optional().describe("Poll actionId/inputActionId to completion (default true)."),
  releaseAfter: z.boolean().optional().describe("Explicitly release synthetic hand/gaze leases after completion (default true for one-shot presets/sequences)."),
  capture: z.boolean().optional().describe("Capture a PNG frame after the action (defaults false except screenshot). Remember: Test Server accepted/completed is host-side only — visually inspect the captured frame."),
  filePath: z.string().optional().describe("Destination file path for screenshot / start_recording."),
  force16By9: z.boolean().optional().describe("Preserve 16:9 crop if true, full square FOV if false (default false)."),
  captureCursor: z.boolean().optional().describe("Overlay host cursor in start_recording if true."),
};

export interface EmulatorHandsDeps {
  createClient?: (opts: { host?: string; port?: number }) => TestServerClient;
  captureAdbScreenshot?: (serial: string, outPath: string) => Promise<void>;
}

async function defaultCaptureAdbScreenshot(serial: string, outPath: string): Promise<void> {
  const adb = adbExecutable();
  const res = await runBinary(adb, ["-s", serial, "exec-out", "screencap", "-p"], { timeoutMs: 30_000 });
  if (res.code !== 0 || res.stdout.length < 1000) {
    throw new Error(`adb screencap failed (code ${res.code})`);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, res.stdout);
}

async function captureVerificationPng(
  client: TestServerClient,
  serial: string,
  outPath: string,
  force16By9: boolean,
  syntheticActive: boolean,
  captureAdb: (serial: string, outPath: string) => Promise<void>,
): Promise<{ filePath: string; method: "testserver" | "adb_screencap"; base64: string }> {
  const abs = path.resolve(expandHome(outPath));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let method: "testserver" | "adb_screencap" = "testserver";
  if (syntheticActive) {
    // 6.3.1 rejects TOOL_SCREENSHOT with "cannot change UI while synthetic input is active".
    await captureAdb(serial, abs);
    method = "adb_screencap";
  } else {
    try {
      await client.captureScreenshot({ filePath: abs, force16By9 });
    } catch (err) {
      if (err instanceof TestServerError && /cannot change UI while synthetic input is active/i.test(err.message)) {
        await captureAdb(serial, abs);
        method = "adb_screencap";
      } else {
        throw err;
      }
    }
  }
  const small = abs.replace(/\.png$/i, ".small.png");
  const sip = await run("sips", ["-Z", "1100", abs, "--out", small], { timeoutMs: 20_000 });
  const imgBuf = fs.readFileSync(sip.code === 0 && fs.existsSync(small) ? small : abs);
  return { filePath: abs, method, base64: imgBuf.toString("base64") };
}

export async function executeEmulatorHandsAction(
  args: {
    action: HandAction;
    host?: string;
    port?: number;
    serial?: string;
    mode?: InteractionMode;
    hand?: HandSide;
    releaseTarget?: "all" | "left" | "right" | "gaze";
    gesture?: HandGesture;
    presetPose?: "open" | "poke" | "pinch" | "grab";
    x?: number;
    y?: number;
    depthMeters?: number;
    gazeDepthMeters?: number;
    leaseMs?: number;
    holdMs?: number;
    durationMs?: number;
    startDepthMeters?: number;
    targetDepthMeters?: number;
    useCustomJoints?: boolean;
    start?: TrajectoryPoint;
    end?: TrajectoryPoint;
    startSpan?: number;
    endSpan?: number;
    twoHandMode?: "trajectory" | "sequence";
    source?: PointerSource;
    path?: GuestDragPoint[];
    holdBeforeMoveMs?: number;
    holdAfterMoveMs?: number;
    tracks?: HandTrack[];
    gaze?: GazeTrack;
    gazeFollow?: "index_tip";
    trajectory?: HandTrajectory;
    script?: HandScript;
    scriptPath?: string;
    wait?: boolean;
    releaseAfter?: boolean;
    capture?: boolean;
    filePath?: string;
    force16By9?: boolean;
    captureCursor?: boolean;
  },
  deps: EmulatorHandsDeps = {},
) {
  const client = (deps.createClient ?? ((opts) => new TestServerClient(opts)))({
    host: args.host,
    port: args.port,
  });
  const captureAdb = deps.captureAdbScreenshot ?? defaultCaptureAdbScreenshot;
  const serial = args.serial ?? "emulator-5554";
  const force16By9 = args.force16By9 ?? false;
  const wait = args.wait ?? true;

  try {
    const ensureEyeHand = async () => {
      const st = await client.getState();
      const inter = (st.interaction as Record<string, unknown> | undefined)?.mode;
      if (inter !== "eye_hand") {
        await client.setInteractionMode("eye_hand");
      }
    };

    const maybeReleaseAndCapture = async (
      payload: Record<string, unknown>,
      defaultRelease: boolean,
      mayLeaveLeaseActive: boolean,
    ) => {
      const shouldRelease = args.releaseAfter ?? defaultRelease;
      if (wait && shouldRelease) {
        payload.released = await client.releaseAllSynthetic();
      }
      if (!args.capture) {
        return okJson({
          ...payload,
          hostDispatchedOnly: true,
          visualVerificationRequired: true,
          note: "Test Server accepted/completed is host-side only; capture and LOOK at a rendered frame + app logs to verify visual outcome.",
        });
      }
      if (wait && shouldRelease) {
        await new Promise((r) => setTimeout(r, 150));
      }
      const outPath = args.filePath ?? observationCapturePath("emulator-look", `hand-${args.action}.png`);
      const shot = await captureVerificationPng(
        client,
        serial,
        outPath,
        force16By9,
        mayLeaveLeaseActive && (!wait || !shouldRelease),
        captureAdb,
      );
      return image(
        shot.base64,
        JSON.stringify(
          {
            ...payload,
            capturePath: shot.filePath,
            captureMethod: shot.method,
            hostDispatchedOnly: true,
            visualVerificationRequired: true,
            note: `LOOK at ${shot.filePath} to verify rendered outcome (Test Server completion is host-side only).`,
          },
          null,
          2,
        ),
      );
    };

    switch (args.action) {
      case "status": {
        const state = await client.getState();
        return okJson({
          action: "status",
          state,
        });
      }

      case "set_mode": {
        if (!args.mode) return fail("set_mode requires mode ('eye_hand' | 'controller_left' | 'controller_right').");
        const result = await client.setInteractionMode(args.mode);
        return maybeReleaseAndCapture({ action: "set_mode", result }, false, false);
      }

      case "gaze": {
        if (args.x === undefined || args.y === undefined) return fail("gaze requires x and y in [0, 1].");
        const result = await client.setGaze(args.x, args.y, {
          depthMeters: args.depthMeters,
          leaseMs: args.leaseMs,
        });
        return maybeReleaseAndCapture({ action: "gaze", result }, false, true);
      }

      case "hand_gesture": {
        await ensureEyeHand();
        const hand = args.hand ?? "right";
        const gesture = args.gesture ?? "open";
        if (gesture === "release") {
          const released = await client.releaseHandAndConfirm(hand);
          return maybeReleaseAndCapture({ action: "hand_gesture", hand, gesture, released }, false, false);
        }
        if (args.presetPose) {
          const joints = buildHandPose26(args.presetPose, hand);
          const holdFor = Math.max(200, args.leaseMs ?? args.durationMs ?? 1200);
          const hx = args.x ?? 0.5;
          const hy = args.y ?? 0.5;
          const hd = args.depthMeters ?? 0.5;
          const seqResult = await client.injectHandSequence(
            [
              {
                hand,
                keyframes: [
                  { atMs: 0, x: hx, y: hy, depthMeters: hd, gesture, joints },
                  { atMs: holdFor, x: hx, y: hy, depthMeters: hd, gesture: "release", joints },
                ],
              },
            ],
            { wait },
          );
          return maybeReleaseAndCapture({ action: "hand_gesture", hand, gesture, presetPose: args.presetPose, result: seqResult }, true, !wait);
        }
        const result = await client.setHandGesture(hand, gesture, {
          x: args.x,
          y: args.y,
          depthMeters: args.depthMeters,
          leaseMs: args.leaseMs,
        });
        return maybeReleaseAndCapture({ action: "hand_gesture", hand, gesture, result }, false, true);
      }

      case "hand_sequence": {
        if (!Array.isArray(args.tracks) || args.tracks.length === 0) {
          return fail("hand_sequence requires a non-empty tracks array.");
        }
        await ensureEyeHand();
        const result = await client.injectHandSequence(args.tracks, {
          gaze: args.gaze,
          gazeFollow: args.gazeFollow,
          wait,
          waitTimeoutMs: args.durationMs ? args.durationMs + 5000 : undefined,
        });
        return maybeReleaseAndCapture({ action: "hand_sequence", result }, true, !wait);
      }

      case "hand_trajectory": {
        if (!args.trajectory) return fail("hand_trajectory requires a trajectory object.");
        await ensureEyeHand();
        const result = await client.injectHandTrajectory(args.trajectory, {
          gaze: args.gaze,
          gazeFollow: args.gazeFollow,
          wait,
          waitTimeoutMs: args.durationMs ? args.durationMs + 5000 : undefined,
        });
        return maybeReleaseAndCapture({ action: "hand_trajectory", result }, true, !wait);
      }

      case "gaze_pinch": {
        if (args.x === undefined || args.y === undefined) return fail("gaze_pinch requires x and y in [0, 1].");
        await ensureEyeHand();
        const seq = buildGazePinchSequence({
          hand: args.hand,
          x: args.x,
          y: args.y,
          handDepthMeters: args.depthMeters,
          gazeDepthMeters: args.gazeDepthMeters,
          holdMs: args.holdMs,
        });
        const result = await client.injectHandSequence(seq.tracks, { gaze: seq.gaze, wait });
        return maybeReleaseAndCapture({ action: "gaze_pinch", result }, true, !wait);
      }

      case "poke": {
        if (args.x === undefined || args.y === undefined) return fail("poke requires x and y in [0, 1].");
        await ensureEyeHand();
        const seq = buildPokeSequence({
          hand: args.hand,
          x: args.x,
          y: args.y,
          startDepthMeters: args.startDepthMeters,
          targetDepthMeters: args.targetDepthMeters ?? args.depthMeters,
          durationMs: args.durationMs,
          useCustomJoints: args.useCustomJoints,
        });
        const result = await client.injectHandSequence(seq.tracks, { gazeFollow: seq.gazeFollow, wait });
        return maybeReleaseAndCapture({ action: "poke", result }, true, !wait);
      }

      case "pinch_drag": {
        if (!args.start || !args.end) return fail("pinch_drag requires start and end {x, y, depthMeters}.");
        await ensureEyeHand();
        const seq = buildPinchDragSequence({
          hand: args.hand,
          start: args.start,
          end: args.end,
          durationMs: args.durationMs,
        });
        const result = await client.injectHandSequence(seq.tracks, { gaze: seq.gaze, wait });
        return maybeReleaseAndCapture({ action: "pinch_drag", result }, true, !wait);
      }

      case "grab_move": {
        if (!args.start || !args.end) return fail("grab_move requires start and end {x, y, depthMeters}.");
        await ensureEyeHand();
        const seq = buildGrabMoveSequence({
          hand: args.hand,
          start: args.start,
          end: args.end,
          durationMs: args.durationMs,
          useCustomJoints: args.useCustomJoints,
        });
        const result = await client.injectHandSequence(seq.tracks, { gaze: seq.gaze, wait });
        return maybeReleaseAndCapture({ action: "grab_move", result }, true, !wait);
      }

      case "two_hand": {
        const cx = args.x ?? 0.5;
        const cy = args.y ?? 0.6;
        const depth = args.depthMeters ?? 0.52;
        const startSpan = args.startSpan ?? 0.24;
        const endSpan = args.endSpan ?? 0.60;
        const durationMs = args.durationMs ?? 1200;
        await ensureEyeHand();
        const result =
          args.twoHandMode === "trajectory"
            ? await client.injectHandTrajectory(
                {
                  type: "two_hand_scale",
                  center: { x: cx, y: cy },
                  startSpan,
                  endSpan,
                  startDepthMeters: depth,
                  endDepthMeters: depth,
                  durationMs,
                },
                { wait },
              )
            : (() => {
                const seq = buildTwoHandSequence({
                  center: { x: cx, y: cy },
                  startSpan,
                  endSpan,
                  depthMeters: depth,
                  durationMs,
                });
                return client.injectHandSequence(seq.tracks, { gaze: seq.gaze, wait });
              })();
        return maybeReleaseAndCapture({ action: "two_hand", result: await result }, true, !wait);
      }

      case "guest_tap": {
        if (args.x === undefined || args.y === undefined) return fail("guest_tap requires x and y in [0, 1].");
        const result = await client.injectGuestTap(
          {
            source: args.source ?? "eye_hand",
            hand: args.hand ?? "right",
            x: args.x,
            y: args.y,
            holdMs: args.holdMs ?? 250,
          },
          { wait },
        );
        return maybeReleaseAndCapture({ action: "guest_tap", result }, false, false);
      }

      case "guest_drag": {
        if (!Array.isArray(args.path) || args.path.length < 2) {
          return fail("guest_drag requires path with at least 2 points [{x, y, atMs}].");
        }
        const result = await client.injectGuestDrag(
          {
            source: args.source ?? "eye_hand",
            hand: args.hand ?? "right",
            path: args.path,
            holdBeforeMoveMs: args.holdBeforeMoveMs,
            holdAfterMoveMs: args.holdAfterMoveMs,
          },
          { wait },
        );
        return maybeReleaseAndCapture({ action: "guest_drag", result }, false, false);
      }

      case "run_script": {
        let loaded = args.script;
        if (!loaded && args.scriptPath) {
          const p = path.resolve(expandHome(args.scriptPath));
          if (!fs.existsSync(p)) return fail(`Script file not found: ${p}`);
          loaded = JSON.parse(fs.readFileSync(p, "utf8")) as HandScript;
        }
        if (!loaded) return fail("run_script requires script or scriptPath.");
        const result = await runHandScript(client, loaded);
        return maybeReleaseAndCapture({ action: "run_script", result }, true, false);
      }

      case "release": {
        const target = args.releaseTarget ?? "all";
        if (target === "left" || target === "right") {
          const released = await client.releaseHandAndConfirm(target);
          return okJson({ action: "release", target, released });
        }
        if (target === "gaze") {
          const released = await client.releaseGaze();
          return okJson({ action: "release", target, released });
        }
        const released = await client.releaseAllSynthetic();
        return okJson({ action: "release", target, released });
      }

      case "screenshot": {
        const outPath = args.filePath ?? observationCapturePath("emulator-look", "testserver-shot.png");
        const st = await client.getState();
        const active =
          Boolean((st.handInput as Record<string, unknown> | undefined)?.active) ||
          Boolean((st.gazeInput as Record<string, unknown> | undefined)?.active);
        const shot = await captureVerificationPng(client, serial, outPath, force16By9, active, captureAdb);
        return image(
          shot.base64,
          JSON.stringify(
            {
              action: "screenshot",
              filePath: shot.filePath,
              captureMethod: shot.method,
              force16By9,
              note: `Captured frame to ${shot.filePath}. Visually inspect this image before claiming success.`,
            },
            null,
            2,
          ),
        );
      }

      case "start_recording": {
        const outPath = args.filePath ?? observationCapturePath("emulator-look", "hand-session.mp4");
        const abs = path.resolve(expandHome(outPath));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const result = await client.startRecording({
          filePath: abs,
          force16By9,
          ...(args.captureCursor !== undefined ? { captureCursor: args.captureCursor } : {}),
        });
        return okJson({ action: "start_recording", filePath: abs, result });
      }

      case "stop_recording": {
        const result = await client.stopRecording();
        return okJson({ action: "stop_recording", result });
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fail(`emulator_hands failed (${args.action}): ${msg}`);
  }
}

export function registerEmulatorHandsTools(server: McpServer) {
  server.registerTool(
    "emulator_hands",
    {
      description:
        "Drive PICO OS6 6.3.1 Emulator Test Server synthetic 26-joint hands, gaze, timed multi-hand sequences, guest taps/drags, deterministic HandScript replay, explicit lease release, and screenshots/MP4 clips over TCP 127.0.0.1:20178 (no webcam required). Test Server acceptance is host-side only: capture and visually LOOK at a rendered frame to confirm app response.",
      inputSchema: emulatorHandsSchema,
    },
    async (args) => executeEmulatorHandsAction(args),
  );
}
