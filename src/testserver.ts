import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Pure-TypeScript client for the PICO Emulator 6.3.1+ Test Server (TCP JSON command 2).
 *
 * Implements the wire framing, JSON envelope validation, live capability/uiControlEnabled
 * preflight, client-side schema/cross-field validation, actionId polling, lease/release
 * discipline, and strict "never resend a write after timeout or ambiguous failure" rule.
 */

export const TEST_SERVER_HOST = "127.0.0.1";
export const TEST_SERVER_DEFAULT_PORT = 20178;
export const TEST_SERVER_COMMAND_JSON = 2;
export const TEST_SERVER_PROTOCOL_VERSION = 1;
export const TEST_SERVER_MAX_REQUEST_BYTES = 65_536;
export const TEST_SERVER_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const TEST_SERVER_DEFAULT_TIMEOUT_MS = 5_000;
export const TEST_SERVER_POINTER_WAIT_TIMEOUT_MS = 20_000;
export const TEST_SERVER_HAND_WAIT_TIMEOUT_MS = 40_000;
export const TEST_SERVER_ACTION_POLL_MS = 50;

export const BUILTIN_SCENES = [
  "bedroom_day",
  "bedroom_night",
  "livingroom_day",
  "livingroom_night",
  "museum_day",
  "museum_night",
] as const;
export type BuiltinScene = (typeof BUILTIN_SCENES)[number];
export type SceneName = BuiltinScene | "custom";
export type InteractionMode = "controller_left" | "controller_right" | "eye_hand";
export type HandSide = "left" | "right";
export type PointerSource = "controller" | "eye_hand";
export type ActiveHandGesture = "open" | "pinch";
export type HandGesture = ActiveHandGesture | "release";
export type CustomPosePreset = "open" | "poke" | "pinch" | "grab";

export const CUSTOM_SCENE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".hdr", ".exr"]);

export const OPENXR_HAND_JOINTS = [
  "palm",
  "wrist",
  "thumb_metacarpal",
  "thumb_proximal",
  "thumb_distal",
  "thumb_tip",
  "index_metacarpal",
  "index_proximal",
  "index_intermediate",
  "index_distal",
  "index_tip",
  "middle_metacarpal",
  "middle_proximal",
  "middle_intermediate",
  "middle_distal",
  "middle_tip",
  "ring_metacarpal",
  "ring_proximal",
  "ring_intermediate",
  "ring_distal",
  "ring_tip",
  "little_metacarpal",
  "little_proximal",
  "little_intermediate",
  "little_distal",
  "little_tip",
] as const;

export interface HandJointPose {
  position: [number, number, number];
  rotation: [number, number, number, number];
}

export interface GazeKeyframe {
  atMs: number;
  x: number;
  y: number;
  depthMeters: number;
}

export interface GazeTrack {
  keyframes: GazeKeyframe[];
}

export interface HandKeyframe {
  atMs: number;
  x: number;
  y: number;
  depthMeters: number;
  gesture?: HandGesture;
  joints?: HandJointPose[];
}

export interface HandTrack {
  hand: HandSide;
  keyframes: HandKeyframe[];
}

export interface TrajectoryPoint {
  x: number;
  y: number;
  depthMeters: number;
}

export interface TrajectoryCenter {
  x: number;
  y: number;
}

export type HandTrajectory =
  | {
      type: "line";
      hand: HandSide;
      gesture?: ActiveHandGesture;
      durationMs?: number;
      start: TrajectoryPoint;
      end: TrajectoryPoint;
    }
  | {
      type: "circle";
      hand: HandSide;
      gesture?: ActiveHandGesture;
      durationMs?: number;
      center: TrajectoryCenter;
      radius: number;
      depthMeters: number;
      turns?: number;
      startAngleDegrees?: number;
      clockwise?: boolean;
    }
  | {
      type: "spiral";
      hand: HandSide;
      gesture?: ActiveHandGesture;
      durationMs?: number;
      center: TrajectoryCenter;
      startRadius: number;
      endRadius: number;
      startDepthMeters: number;
      endDepthMeters: number;
      turns?: number;
      startAngleDegrees?: number;
      clockwise?: boolean;
    }
  | {
      type: "push_pull";
      hand: HandSide;
      gesture?: ActiveHandGesture;
      durationMs?: number;
      x: number;
      y: number;
      nearDepthMeters: number;
      farDepthMeters: number;
      cycles?: number;
      startAt?: "near" | "far";
    }
  | {
      type: "two_hand_scale";
      durationMs?: number;
      center: TrajectoryCenter;
      startSpan: number;
      endSpan: number;
      angleDegrees?: number;
      startDepthMeters?: number;
      endDepthMeters?: number;
    };

export interface GuestDragPoint {
  x: number;
  y: number;
  atMs: number;
}

export interface CapabilityDescriptor {
  supported: boolean;
  version: number;
  reason?: string;
}

export interface TestServerResponseEnvelope {
  protocolVersion: number;
  requestId?: unknown;
  ok: boolean;
  data?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
}

export type TestServerErrorKind =
  | "validation"
  | "preflight"
  | "transport"
  | "protocol"
  | "server"
  | "action_failed"
  | "wait_timeout";

export interface TestServerErrorDetails {
  kind: TestServerErrorKind;
  op: string;
  requestId: string;
  outcomeUnknown: boolean;
  actionId?: number;
  acceptedRequestId?: string;
  response?: unknown;
  capability?: string;
}

export class TestServerError extends Error {
  readonly kind: TestServerErrorKind;
  readonly op: string;
  readonly requestId: string;
  readonly outcomeUnknown: boolean;
  readonly actionId?: number;
  readonly acceptedRequestId?: string;
  readonly response?: unknown;
  readonly capability?: string;

  constructor(message: string, details: TestServerErrorDetails) {
    super(message);
    this.name = "TestServerError";
    this.kind = details.kind;
    this.op = details.op;
    this.requestId = details.requestId;
    this.outcomeUnknown = details.outcomeUnknown;
    this.actionId = details.actionId;
    this.acceptedRequestId = details.acceptedRequestId;
    this.response = details.response;
    this.capability = details.capability;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      kind: this.kind,
      message: this.message,
      op: this.op,
      requestId: this.requestId,
      outcomeUnknown: this.outcomeUnknown,
      ...(this.actionId !== undefined ? { actionId: this.actionId } : {}),
      ...(this.acceptedRequestId !== undefined ? { acceptedRequestId: this.acceptedRequestId } : {}),
      ...(this.capability !== undefined ? { capability: this.capability } : {}),
      ...(this.response !== undefined ? { response: this.response } : {}),
    };
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function failValidation(op: string, requestId: string, message: string): never {
  throw new TestServerError(message, { kind: "validation", op, requestId, outcomeUnknown: false });
}

function assertFiniteRange(
  value: unknown,
  min: number,
  max: number,
  name: string,
  op: string,
  requestId: string,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    failValidation(op, requestId, `${name} must be a finite number in [${min}, ${max}]`);
  }
  return value;
}

function assertIntRange(
  value: unknown,
  min: number,
  max: number,
  name: string,
  op: string,
  requestId: string,
): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    failValidation(op, requestId, `${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  op: string,
  requestId: string,
): void {
  const allow = new Set(allowed);
  for (const k of Object.keys(obj)) {
    if (!allow.has(k)) failValidation(op, requestId, `${label} has unsupported property '${k}'`);
  }
}

export function resolveTestServerHost(explicitHost?: string): string {
  if (explicitHost === undefined) return TEST_SERVER_HOST;
  const trimmed = explicitHost.trim();
  if (trimmed === "localhost") return "127.0.0.1";
  if (net.isIPv4(trimmed)) return trimmed;
  failValidation("config", "config", `invalid Test Server host ${JSON.stringify(explicitHost)}: expected IPv4 address or 'localhost'`);
}

export function resolveTestServerPort(
  explicitPort?: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  if (explicitPort !== undefined) {
    if (typeof explicitPort !== "number" || !Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65_535) {
      failValidation("config", "config", `invalid Test Server port ${JSON.stringify(explicitPort)}: expected integer 1..65535`);
    }
    return explicitPort;
  }
  const envVal = env.AEMU_TEST_SERVER_PORT;
  if (envVal !== undefined) {
    const trimmed = envVal.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      failValidation("config", "config", `invalid AEMU_TEST_SERVER_PORT=${JSON.stringify(envVal)}: expected integer 1..65535`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) {
      failValidation("config", "config", `invalid AEMU_TEST_SERVER_PORT=${JSON.stringify(envVal)}: out of range 1..65535`);
    }
    return parsed;
  }
  return TEST_SERVER_DEFAULT_PORT;
}

export function makeRequestId(prefix = "mcp"): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function isReadOnlyOperation(req: Record<string, unknown>): boolean {
  const op = req.op;
  if (op === "get_state" || op === "get_widget" || op === "get_graphics_level" || op === "get_scene") return true;
  if (op === "get_hand_action" || op === "get_input_action") return true;
  if (op === "invoke_cmd" && req.cmd === "TOOL_GET_RECORDING_STATE") return true;
  if (
    op === "run_probe" &&
    ((req.capability === "language_state_v1" && req.action === "sample") ||
      (req.capability === "audio_output_metrics_v1" && req.action === "status"))
  ) {
    return true;
  }
  return false;
}

export function requiresUiControl(req: Record<string, unknown>): boolean {
  const op = req.op;
  if (op === "get_state" || op === "get_widget" || op === "get_graphics_level" || op === "get_scene") return false;
  if (op === "invoke_cmd" && req.cmd === "TOOL_GET_RECORDING_STATE") return false;
  return true;
}

export function requiredCapabilitiesForRequest(req: Record<string, unknown>): string[] {
  const caps = new Set<string>();
  const op = req.op;
  if (op === "get_graphics_level" || op === "set_graphics_level") caps.add("advanced_settings_control_v1");
  if (op === "get_scene" || op === "set_scene") caps.add("scene_control_v1");
  if (op === "set_gaze" || op === "release_gaze") caps.add("gaze_input_v1");
  if (op === "set_hand_gesture" || op === "inject_hand_sequence" || op === "inject_hand_trajectory" || op === "get_hand_action") {
    caps.add("spatial_hand_input_v1");
  }
  if (op === "inject_hand_sequence") {
    const tracks = Array.isArray(req.tracks) ? req.tracks : [];
    const usesCustomJoints = tracks.some(
      (t) => isPlainObject(t) && Array.isArray(t.keyframes) && t.keyframes.some((kf) => isPlainObject(kf) && kf.joints !== undefined),
    );
    if (usesCustomJoints) caps.add("hand_joint_keyframes_v1");
    if (req.gaze !== undefined || req.gazeFollow !== undefined) caps.add("gaze_input_v1");
  }
  if (op === "inject_hand_trajectory") {
    if (req.gaze !== undefined || req.gazeFollow !== undefined) caps.add("gaze_input_v1");
  }
  if (op === "set_interaction_mode") caps.add("interaction_mode_control_v1");
  if (op === "inject_guest_tap") caps.add("guest_pointer_tap_v1");
  if (op === "inject_guest_drag") caps.add("guest_pointer_drag_v1");
  if (op === "run_probe" && typeof req.capability === "string") caps.add(req.capability);
  return [...caps];
}

function validateJointPose(joint: unknown, trackIdx: number, kfIdx: number, jointIdx: number, op: string, requestId: string): void {
  if (!isPlainObject(joint)) failValidation(op, requestId, `tracks[${trackIdx}].keyframes[${kfIdx}].joints[${jointIdx}] must be an object`);
  assertAllowedKeys(joint, ["position", "rotation"], `tracks[${trackIdx}].keyframes[${kfIdx}].joints[${jointIdx}]`, op, requestId);
  const pos = joint.position;
  const rot = joint.rotation;
  if (!Array.isArray(pos) || pos.length !== 3) {
    failValidation(op, requestId, `joints[${jointIdx}].position must be a 3-element array`);
  }
  for (let i = 0; i < 3; i++) {
    assertFiniteRange(pos[i], -2.0, 2.0, `joints[${jointIdx}].position[${i}]`, op, requestId);
  }
  if (!Array.isArray(rot) || rot.length !== 4) {
    failValidation(op, requestId, `joints[${jointIdx}].rotation must be a 4-element quaternion [x,y,z,w]`);
  }
  let sq = 0;
  for (let i = 0; i < 4; i++) {
    const v = assertFiniteRange(rot[i], -1.0, 1.0, `joints[${jointIdx}].rotation[${i}]`, op, requestId);
    sq += v * v;
  }
  if (Math.sqrt(sq) < 1e-6) {
    failValidation(op, requestId, `joints[${jointIdx}].rotation norm must be at least 1e-6`);
  }
}

function validateGazeTrack(gaze: unknown, maxHandAtMs: number, op: string, requestId: string): void {
  if (!isPlainObject(gaze)) failValidation(op, requestId, "gaze must be an object");
  assertAllowedKeys(gaze, ["keyframes"], "gaze", op, requestId);
  if (!Array.isArray(gaze.keyframes) || gaze.keyframes.length < 1 || gaze.keyframes.length > 128) {
    failValidation(op, requestId, "gaze.keyframes must have 1..128 entries");
  }
  let prevAt = -1;
  for (let i = 0; i < gaze.keyframes.length; i++) {
    const kf = gaze.keyframes[i];
    if (!isPlainObject(kf)) failValidation(op, requestId, `gaze.keyframes[${i}] must be an object`);
    assertAllowedKeys(kf, ["atMs", "x", "y", "depthMeters"], `gaze.keyframes[${i}]`, op, requestId);
    const atMs = assertIntRange(kf.atMs, 0, 30_000, `gaze.keyframes[${i}].atMs`, op, requestId);
    if (i === 0 && atMs !== 0) failValidation(op, requestId, "gaze.keyframes[0].atMs must be 0");
    if (i > 0 && atMs <= prevAt) failValidation(op, requestId, "gaze.keyframes atMs must be strictly increasing");
    prevAt = atMs;
    assertFiniteRange(kf.x, 0, 1, `gaze.keyframes[${i}].x`, op, requestId);
    assertFiniteRange(kf.y, 0, 1, `gaze.keyframes[${i}].y`, op, requestId);
    assertFiniteRange(kf.depthMeters, 0.05, 10.0, `gaze.keyframes[${i}].depthMeters`, op, requestId);
  }
  if (prevAt > maxHandAtMs) {
    failValidation(op, requestId, `gaze extends beyond hand sequence (${prevAt}ms > ${maxHandAtMs}ms)`);
  }
}

function validateTrajectory(traj: unknown, op: string, requestId: string): number {
  if (!isPlainObject(traj)) failValidation(op, requestId, "trajectory must be an object");
  const type = traj.type;
  const durationMs = traj.durationMs !== undefined
    ? assertIntRange(traj.durationMs, 60, 30_000, "trajectory.durationMs", op, requestId)
    : 1_000;

  if (type === "line") {
    assertAllowedKeys(traj, ["type", "hand", "gesture", "durationMs", "start", "end"], "trajectory", op, requestId);
    if (traj.hand !== "left" && traj.hand !== "right") failValidation(op, requestId, "trajectory.hand must be 'left' or 'right'");
    if (traj.gesture !== undefined && traj.gesture !== "open" && traj.gesture !== "pinch") {
      failValidation(op, requestId, "trajectory.gesture must be 'open' or 'pinch'");
    }
    for (const key of ["start", "end"] as const) {
      const pt = traj[key];
      if (!isPlainObject(pt)) failValidation(op, requestId, `trajectory.${key} must be an object`);
      assertAllowedKeys(pt, ["x", "y", "depthMeters"], `trajectory.${key}`, op, requestId);
      assertFiniteRange(pt.x, 0, 1, `trajectory.${key}.x`, op, requestId);
      assertFiniteRange(pt.y, 0, 1, `trajectory.${key}.y`, op, requestId);
      assertFiniteRange(pt.depthMeters, 0.05, 2.0, `trajectory.${key}.depthMeters`, op, requestId);
    }
    return durationMs;
  }

  if (type === "circle") {
    assertAllowedKeys(
      traj,
      ["type", "hand", "gesture", "durationMs", "center", "radius", "depthMeters", "turns", "startAngleDegrees", "clockwise"],
      "trajectory",
      op,
      requestId,
    );
    if (traj.hand !== "left" && traj.hand !== "right") failValidation(op, requestId, "trajectory.hand must be 'left' or 'right'");
    if (traj.gesture !== undefined && traj.gesture !== "open" && traj.gesture !== "pinch") {
      failValidation(op, requestId, "trajectory.gesture must be 'open' or 'pinch'");
    }
    if (!isPlainObject(traj.center)) failValidation(op, requestId, "trajectory.center must be an object");
    assertAllowedKeys(traj.center, ["x", "y"], "trajectory.center", op, requestId);
    const cx = assertFiniteRange(traj.center.x, 0, 1, "trajectory.center.x", op, requestId);
    const cy = assertFiniteRange(traj.center.y, 0, 1, "trajectory.center.y", op, requestId);
    const r = assertFiniteRange(traj.radius, 0.001, 0.5, "trajectory.radius", op, requestId);
    assertFiniteRange(traj.depthMeters, 0.05, 2.0, "trajectory.depthMeters", op, requestId);
    const turns = traj.turns !== undefined ? assertIntRange(traj.turns, 1, 8, "trajectory.turns", op, requestId) : 1;
    const startAngle = traj.startAngleDegrees !== undefined
      ? assertFiniteRange(traj.startAngleDegrees, 0, 360, "trajectory.startAngleDegrees", op, requestId)
      : 0;
    if (traj.clockwise !== undefined && typeof traj.clockwise !== "boolean") {
      failValidation(op, requestId, "trajectory.clockwise must be boolean");
    }
    const dir = traj.clockwise === false ? -1 : 1;
    const segs = Math.max(1, turns * 24);
    for (let i = 0; i <= segs; i++) {
      const deg = startAngle + dir * 360 * turns * (i / segs);
      const rad = (deg * Math.PI) / 180;
      const px = cx + r * Math.cos(rad);
      const py = cy + r * Math.sin(rad);
      if (px < 0 || px > 1 || py < 0 || py > 1) {
        failValidation(op, requestId, "circle generated trajectory leaves normalized viewport [0,1]");
      }
    }
    return durationMs;
  }

  if (type === "spiral") {
    assertAllowedKeys(
      traj,
      ["type", "hand", "gesture", "durationMs", "center", "startRadius", "endRadius", "startDepthMeters", "endDepthMeters", "turns", "startAngleDegrees", "clockwise"],
      "trajectory",
      op,
      requestId,
    );
    if (traj.hand !== "left" && traj.hand !== "right") failValidation(op, requestId, "trajectory.hand must be 'left' or 'right'");
    if (traj.gesture !== undefined && traj.gesture !== "open" && traj.gesture !== "pinch") {
      failValidation(op, requestId, "trajectory.gesture must be 'open' or 'pinch'");
    }
    if (!isPlainObject(traj.center)) failValidation(op, requestId, "trajectory.center must be an object");
    assertAllowedKeys(traj.center, ["x", "y"], "trajectory.center", op, requestId);
    const cx = assertFiniteRange(traj.center.x, 0, 1, "trajectory.center.x", op, requestId);
    const cy = assertFiniteRange(traj.center.y, 0, 1, "trajectory.center.y", op, requestId);
    const r0 = assertFiniteRange(traj.startRadius, 0, 0.5, "trajectory.startRadius", op, requestId);
    const r1 = assertFiniteRange(traj.endRadius, 0, 0.5, "trajectory.endRadius", op, requestId);
    assertFiniteRange(traj.startDepthMeters, 0.05, 2.0, "trajectory.startDepthMeters", op, requestId);
    assertFiniteRange(traj.endDepthMeters, 0.05, 2.0, "trajectory.endDepthMeters", op, requestId);
    const turns = traj.turns !== undefined ? assertFiniteRange(traj.turns, 0.25, 8, "trajectory.turns", op, requestId) : 1;
    const startAngle = traj.startAngleDegrees !== undefined
      ? assertFiniteRange(traj.startAngleDegrees, 0, 360, "trajectory.startAngleDegrees", op, requestId)
      : 0;
    if (traj.clockwise !== undefined && typeof traj.clockwise !== "boolean") {
      failValidation(op, requestId, "trajectory.clockwise must be boolean");
    }
    const dir = traj.clockwise === false ? -1 : 1;
    const segs = Math.max(2, Math.round(turns * 24));
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const r = r0 + (r1 - r0) * t;
      const deg = startAngle + dir * 360 * turns * t;
      const rad = (deg * Math.PI) / 180;
      const px = cx + r * Math.cos(rad);
      const py = cy + r * Math.sin(rad);
      if (px < 0 || px > 1 || py < 0 || py > 1) {
        failValidation(op, requestId, "spiral generated trajectory leaves normalized viewport [0,1]");
      }
    }
    return durationMs;
  }

  if (type === "push_pull") {
    assertAllowedKeys(
      traj,
      ["type", "hand", "gesture", "durationMs", "x", "y", "nearDepthMeters", "farDepthMeters", "cycles", "startAt"],
      "trajectory",
      op,
      requestId,
    );
    if (traj.hand !== "left" && traj.hand !== "right") failValidation(op, requestId, "trajectory.hand must be 'left' or 'right'");
    if (traj.gesture !== undefined && traj.gesture !== "open" && traj.gesture !== "pinch") {
      failValidation(op, requestId, "trajectory.gesture must be 'open' or 'pinch'");
    }
    assertFiniteRange(traj.x, 0, 1, "trajectory.x", op, requestId);
    assertFiniteRange(traj.y, 0, 1, "trajectory.y", op, requestId);
    const near = assertFiniteRange(traj.nearDepthMeters, 0.05, 2.0, "trajectory.nearDepthMeters", op, requestId);
    const far = assertFiniteRange(traj.farDepthMeters, 0.05, 2.0, "trajectory.farDepthMeters", op, requestId);
    if (!(near < far)) failValidation(op, requestId, "nearDepthMeters must be less than farDepthMeters");
    if (traj.cycles !== undefined) assertIntRange(traj.cycles, 1, 8, "trajectory.cycles", op, requestId);
    if (traj.startAt !== undefined && traj.startAt !== "near" && traj.startAt !== "far") {
      failValidation(op, requestId, "trajectory.startAt must be 'near' or 'far'");
    }
    return durationMs;
  }

  if (type === "two_hand_scale") {
    assertAllowedKeys(
      traj,
      ["type", "durationMs", "center", "startSpan", "endSpan", "angleDegrees", "startDepthMeters", "endDepthMeters"],
      "trajectory",
      op,
      requestId,
    );
    if (!isPlainObject(traj.center)) failValidation(op, requestId, "trajectory.center must be an object");
    assertAllowedKeys(traj.center, ["x", "y"], "trajectory.center", op, requestId);
    const cx = assertFiniteRange(traj.center.x, 0, 1, "trajectory.center.x", op, requestId);
    const cy = assertFiniteRange(traj.center.y, 0, 1, "trajectory.center.y", op, requestId);
    const s0 = assertFiniteRange(traj.startSpan, 0.01, 1.0, "trajectory.startSpan", op, requestId);
    const s1 = assertFiniteRange(traj.endSpan, 0.01, 1.0, "trajectory.endSpan", op, requestId);
    if (s0 === s1) failValidation(op, requestId, "two_hand_scale startSpan and endSpan must differ");
    const angle = traj.angleDegrees !== undefined
      ? assertFiniteRange(traj.angleDegrees, 0, 360, "trajectory.angleDegrees", op, requestId)
      : 0;
    if (traj.startDepthMeters !== undefined) assertFiniteRange(traj.startDepthMeters, 0.05, 2.0, "trajectory.startDepthMeters", op, requestId);
    if (traj.endDepthMeters !== undefined) assertFiniteRange(traj.endDepthMeters, 0.05, 2.0, "trajectory.endDepthMeters", op, requestId);
    const rad = (angle * Math.PI) / 180;
    for (const span of [s0, s1]) {
      const dx = (span / 2) * Math.cos(rad);
      const dy = (span / 2) * Math.sin(rad);
      for (const [px, py] of [[cx - dx, cy - dy], [cx + dx, cy + dy]]) {
        if (px < 0 || px > 1 || py < 0 || py > 1) {
          failValidation(op, requestId, "two_hand_scale generated hand positions leave normalized viewport [0,1]");
        }
      }
    }
    return durationMs;
  }

  failValidation(op, requestId, `unsupported trajectory.type ${JSON.stringify(type)}`);
}

export function validateCanonicalRequest(req: unknown): Buffer {
  if (!isPlainObject(req)) failValidation("unknown", "unknown", "request must be a JSON object");
  const op = typeof req.op === "string" ? req.op : "unknown";
  const requestId = typeof req.requestId === "string" && req.requestId.length >= 1 && req.requestId.length <= 128
    ? req.requestId
    : failValidation(op, "unknown", "requestId must be a string (1..128 chars)");
  if (req.version !== TEST_SERVER_PROTOCOL_VERSION) {
    failValidation(op, requestId, `request.version must be ${TEST_SERVER_PROTOCOL_VERSION}`);
  }

  // Hard owner safety rule: never exit or change graphics level (which exits the emulator).
  if (op === "set_graphics_level" || op === "close_emulator") {
    failValidation(op, requestId, `${op} exits the emulator and is blocked by safety rules without explicit owner approval`);
  }

  switch (op) {
    case "get_state":
    case "get_graphics_level":
    case "get_scene":
    case "release_gaze":
      assertAllowedKeys(req, ["version", "requestId", "op"], op, op, requestId);
      break;

    case "get_widget":
      assertAllowedKeys(req, ["version", "requestId", "op", "target", "scopeObjectName", "className"], op, op, requestId);
      if (typeof req.target !== "string" || req.target.length < 1) failValidation(op, requestId, "get_widget.target must be a non-empty string");
      break;

    case "open_pane": {
      assertAllowedKeys(req, ["version", "requestId", "op", "pane"], op, op, requestId);
      const validPanes = ["scene", "advanced", "debugging", "debug", "experimental", "battery", "record", "recording", "bugreport", "camera"];
      if (typeof req.pane !== "string" || !validPanes.includes(req.pane)) failValidation(op, requestId, `invalid pane ${JSON.stringify(req.pane)}`);
      break;
    }

    case "close_pane":
      assertAllowedKeys(req, ["version", "requestId", "op", "pane"], op, op, requestId);
      if (req.pane !== "camera") failValidation(op, requestId, "close_pane only supports pane='camera'");
      break;

    case "click":
      assertAllowedKeys(req, ["version", "requestId", "op", "target", "scopeObjectName", "className"], op, op, requestId);
      if (typeof req.target !== "string" || req.target.length < 1) failValidation(op, requestId, "click.target must be non-empty");
      break;

    case "set_checked":
      assertAllowedKeys(req, ["version", "requestId", "op", "target", "scopeObjectName", "className", "checked"], op, op, requestId);
      if (typeof req.target !== "string" || req.target.length < 1) failValidation(op, requestId, "set_checked.target must be non-empty");
      if (typeof req.checked !== "boolean") failValidation(op, requestId, "set_checked.checked must be boolean");
      break;

    case "set_slider":
      assertAllowedKeys(req, ["version", "requestId", "op", "target", "scopeObjectName", "className", "value"], op, op, requestId);
      if (typeof req.target !== "string" || req.target.length < 1) failValidation(op, requestId, "set_slider.target must be non-empty");
      assertIntRange(req.value, -2147483648, 2147483647, "set_slider.value", op, requestId);
      break;

    case "set_combo":
      assertAllowedKeys(req, ["version", "requestId", "op", "target", "scopeObjectName", "className", "index", "text"], op, op, requestId);
      if (typeof req.target !== "string" || req.target.length < 1) failValidation(op, requestId, "set_combo.target must be non-empty");
      if ((req.index !== undefined) === (req.text !== undefined)) {
        failValidation(op, requestId, "set_combo requires exactly one of index or text");
      }
      if (req.index !== undefined) assertIntRange(req.index, 0, 2147483647, "set_combo.index", op, requestId);
      if (req.text !== undefined && typeof req.text !== "string") failValidation(op, requestId, "set_combo.text must be string");
      break;

    case "invoke_cmd": {
      assertAllowedKeys(req, ["version", "requestId", "op", "cmd", "extra"], op, op, requestId);
      const validCmds = ["TOOL_SCREENSHOT", "TOOL_RECORD_SCREEN", "TOOL_STOP_RECORD", "TOOL_GET_RECORDING_STATE", "TOOL_HOME", "TOOL_CONTROLLER", "TOOL_KEYBOARD"];
      if (typeof req.cmd !== "string" || !validCmds.includes(req.cmd)) failValidation(op, requestId, `unsupported cmd ${JSON.stringify(req.cmd)}`);
      if (req.cmd === "TOOL_SCREENSHOT" && req.extra !== undefined) {
        if (typeof req.extra === "string") {
          if (req.extra.length > 0 && (!path.isAbsolute(req.extra) || !req.extra.endsWith(".png"))) {
            failValidation(op, requestId, "TOOL_SCREENSHOT string extra must be empty or an absolute lowercase .png path");
          }
        } else if (isPlainObject(req.extra)) {
          assertAllowedKeys(req.extra, ["filePath", "force16By9"], "extra", op, requestId);
          if (req.extra.filePath !== undefined) {
            if (typeof req.extra.filePath !== "string" || (req.extra.filePath.length > 0 && (!path.isAbsolute(req.extra.filePath) || !req.extra.filePath.endsWith(".png")))) {
              failValidation(op, requestId, "TOOL_SCREENSHOT extra.filePath must be an absolute lowercase .png path");
            }
          }
          if (req.extra.force16By9 !== undefined && typeof req.extra.force16By9 !== "boolean") {
            failValidation(op, requestId, "TOOL_SCREENSHOT extra.force16By9 must be boolean");
          }
        } else {
          failValidation(op, requestId, "TOOL_SCREENSHOT extra must be string or object");
        }
      } else if (req.cmd === "TOOL_RECORD_SCREEN" && req.extra !== undefined) {
        if (typeof req.extra === "string") {
          if (req.extra.length > 0 && (!path.isAbsolute(req.extra) || !req.extra.endsWith(".mp4"))) {
            failValidation(op, requestId, "TOOL_RECORD_SCREEN string extra must be empty or an absolute lowercase .mp4 path");
          }
        } else if (isPlainObject(req.extra)) {
          assertAllowedKeys(req.extra, ["filePath", "force16By9", "captureCursor"], "extra", op, requestId);
          if (req.extra.filePath !== undefined) {
            if (typeof req.extra.filePath !== "string" || (req.extra.filePath.length > 0 && (!path.isAbsolute(req.extra.filePath) || !req.extra.filePath.endsWith(".mp4")))) {
              failValidation(op, requestId, "TOOL_RECORD_SCREEN extra.filePath must be an absolute lowercase .mp4 path");
            }
          }
          if (req.extra.force16By9 !== undefined && typeof req.extra.force16By9 !== "boolean") {
            failValidation(op, requestId, "TOOL_RECORD_SCREEN extra.force16By9 must be boolean");
          }
          if (req.extra.captureCursor !== undefined && typeof req.extra.captureCursor !== "boolean") {
            failValidation(op, requestId, "TOOL_RECORD_SCREEN extra.captureCursor must be boolean");
          }
        } else {
          failValidation(op, requestId, "TOOL_RECORD_SCREEN extra must be string or object");
        }
      } else if (req.cmd === "TOOL_HOME" || req.cmd === "TOOL_CONTROLLER" || req.cmd === "TOOL_KEYBOARD") {
        if (req.extra !== "On" && req.extra !== "Off") failValidation(op, requestId, `${req.cmd} requires extra 'On' or 'Off'`);
      }
      break;
    }

    case "set_scene": {
      assertAllowedKeys(req, ["version", "requestId", "op", "scene", "imagePath"], op, op, requestId);
      if (req.scene === "custom") {
        if (typeof req.imagePath !== "string" || req.imagePath.length < 1 || !path.isAbsolute(req.imagePath)) {
          failValidation(op, requestId, "set_scene custom requires an absolute imagePath");
        }
        const ext = path.extname(req.imagePath).toLowerCase();
        if (!CUSTOM_SCENE_EXTENSIONS.has(ext)) {
          failValidation(op, requestId, `set_scene custom unsupported image extension ${JSON.stringify(ext)} (allowed: png, jpg, jpeg, hdr, exr)`);
        }
      } else if (typeof req.scene === "string" && (BUILTIN_SCENES as readonly string[]).includes(req.scene)) {
        if (req.imagePath !== undefined) failValidation(op, requestId, "built-in set_scene must not include imagePath");
      } else {
        failValidation(op, requestId, `invalid set_scene.scene ${JSON.stringify(req.scene)}`);
      }
      break;
    }

    case "set_gaze":
      assertAllowedKeys(req, ["version", "requestId", "op", "coordinateSpace", "x", "y", "depthMeters", "leaseMs"], op, op, requestId);
      if (req.coordinateSpace !== undefined && req.coordinateSpace !== "normalized") {
        failValidation(op, requestId, "set_gaze.coordinateSpace must be 'normalized'");
      }
      assertFiniteRange(req.x, 0, 1, "set_gaze.x", op, requestId);
      assertFiniteRange(req.y, 0, 1, "set_gaze.y", op, requestId);
      if (req.depthMeters !== undefined) assertFiniteRange(req.depthMeters, 0.05, 10.0, "set_gaze.depthMeters", op, requestId);
      if (req.leaseMs !== undefined) assertIntRange(req.leaseMs, 100, 10_000, "set_gaze.leaseMs", op, requestId);
      break;

    case "set_hand_gesture":
      assertAllowedKeys(req, ["version", "requestId", "op", "hand", "gesture", "coordinateSpace", "x", "y", "depthMeters", "leaseMs"], op, op, requestId);
      if (req.hand !== "left" && req.hand !== "right") failValidation(op, requestId, "set_hand_gesture.hand must be 'left' or 'right'");
      if (req.gesture === "release") {
        for (const forbidden of ["coordinateSpace", "x", "y", "depthMeters", "leaseMs"] as const) {
          if (req[forbidden] !== undefined) {
            failValidation(op, requestId, `set_hand_gesture release must not include ${forbidden}`);
          }
        }
      } else if (req.gesture === "open" || req.gesture === "pinch") {
        if (req.coordinateSpace !== undefined && req.coordinateSpace !== "normalized") {
          failValidation(op, requestId, "set_hand_gesture.coordinateSpace must be 'normalized'");
        }
        if (req.x !== undefined) assertFiniteRange(req.x, 0, 1, "set_hand_gesture.x", op, requestId);
        if (req.y !== undefined) assertFiniteRange(req.y, 0, 1, "set_hand_gesture.y", op, requestId);
        if (req.depthMeters !== undefined) assertFiniteRange(req.depthMeters, 0.05, 2.0, "set_hand_gesture.depthMeters", op, requestId);
        if (req.leaseMs !== undefined) assertIntRange(req.leaseMs, 100, 10_000, "set_hand_gesture.leaseMs", op, requestId);
      } else {
        failValidation(op, requestId, "set_hand_gesture.gesture must be 'open', 'pinch', or 'release'");
      }
      break;

    case "inject_hand_sequence": {
      assertAllowedKeys(req, ["version", "requestId", "op", "coordinateSpace", "gaze", "gazeFollow", "tracks"], op, op, requestId);
      if (req.coordinateSpace !== undefined && req.coordinateSpace !== "normalized") {
        failValidation(op, requestId, "inject_hand_sequence.coordinateSpace must be 'normalized'");
      }
      if (!Array.isArray(req.tracks) || req.tracks.length < 1 || req.tracks.length > 2) {
        failValidation(op, requestId, "inject_hand_sequence.tracks must have 1 or 2 tracks");
      }
      if (req.gaze !== undefined && req.gazeFollow !== undefined) {
        failValidation(op, requestId, "gaze and gazeFollow are mutually exclusive");
      }
      if (req.gazeFollow !== undefined) {
        if (req.gazeFollow !== "index_tip") failValidation(op, requestId, "gazeFollow must be 'index_tip'");
        if (req.tracks.length !== 1) failValidation(op, requestId, "gazeFollow requires exactly one hand track");
      }
      const seenHands = new Set<string>();
      let maxEndAtMs = 0;
      for (let ti = 0; ti < req.tracks.length; ti++) {
        const track = req.tracks[ti];
        if (!isPlainObject(track)) failValidation(op, requestId, `tracks[${ti}] must be an object`);
        assertAllowedKeys(track, ["hand", "keyframes"], `tracks[${ti}]`, op, requestId);
        if (track.hand !== "left" && track.hand !== "right") failValidation(op, requestId, `tracks[${ti}].hand must be 'left' or 'right'`);
        if (seenHands.has(track.hand)) failValidation(op, requestId, "hand sequence tracks must use unique hands");
        seenHands.add(track.hand);
        if (!Array.isArray(track.keyframes) || track.keyframes.length < 2 || track.keyframes.length > 128) {
          failValidation(op, requestId, `tracks[${ti}].keyframes must contain 2..128 entries`);
        }
        let prevAt = -1;
        let hasJointsFlag: boolean | null = null;
        for (let ki = 0; ki < track.keyframes.length; ki++) {
          const kf = track.keyframes[ki];
          if (!isPlainObject(kf)) failValidation(op, requestId, `tracks[${ti}].keyframes[${ki}] must be an object`);
          assertAllowedKeys(kf, ["atMs", "x", "y", "depthMeters", "gesture", "joints"], `tracks[${ti}].keyframes[${ki}]`, op, requestId);
          const atMs = assertIntRange(kf.atMs, 0, 30_000, `tracks[${ti}].keyframes[${ki}].atMs`, op, requestId);
          if (ki === 0 && atMs !== 0) failValidation(op, requestId, `tracks[${ti}].keyframes[0].atMs must be 0`);
          if (ki > 0 && atMs <= prevAt) failValidation(op, requestId, `tracks[${ti}].keyframes atMs must increase strictly`);
          prevAt = atMs;
          assertFiniteRange(kf.x, 0, 1, `tracks[${ti}].keyframes[${ki}].x`, op, requestId);
          assertFiniteRange(kf.y, 0, 1, `tracks[${ti}].keyframes[${ki}].y`, op, requestId);
          assertFiniteRange(kf.depthMeters, 0.05, 2.0, `tracks[${ti}].keyframes[${ki}].depthMeters`, op, requestId);
          if (ki === 0) {
            if (kf.gesture !== "open" && kf.gesture !== "pinch") {
              failValidation(op, requestId, `tracks[${ti}].keyframes[0].gesture must explicitly be 'open' or 'pinch'`);
            }
          } else if (ki === track.keyframes.length - 1) {
            if (kf.gesture !== "release") {
              failValidation(op, requestId, `tracks[${ti}].keyframes[last].gesture must explicitly be 'release'`);
            }
          } else if (kf.gesture !== undefined && kf.gesture !== "open" && kf.gesture !== "pinch" && kf.gesture !== "release") {
            failValidation(op, requestId, `tracks[${ti}].keyframes[${ki}].gesture must be 'open', 'pinch', or 'release'`);
          }
          const hasJoints = kf.joints !== undefined;
          if (hasJointsFlag === null) hasJointsFlag = hasJoints;
          else if (hasJoints !== hasJointsFlag) {
            failValidation(op, requestId, `tracks[${ti}]: joints must be present on every keyframe or omitted on all keyframes`);
          }
          if (hasJoints) {
            if (!Array.isArray(kf.joints) || kf.joints.length !== 26) {
              failValidation(op, requestId, `tracks[${ti}].keyframes[${ki}].joints must contain exactly 26 joint poses`);
            }
            for (let ji = 0; ji < 26; ji++) {
              validateJointPose(kf.joints[ji], ti, ki, ji, op, requestId);
            }
          }
        }
        if (prevAt < 60 || prevAt > 30_000) {
          failValidation(op, requestId, `tracks[${ti}] duration (${prevAt}ms) must be in [60, 30000]`);
        }
        if (prevAt > maxEndAtMs) maxEndAtMs = prevAt;
      }
      if (req.gaze !== undefined) validateGazeTrack(req.gaze, maxEndAtMs, op, requestId);
      break;
    }

    case "inject_hand_trajectory": {
      assertAllowedKeys(req, ["version", "requestId", "op", "coordinateSpace", "gaze", "gazeFollow", "trajectory"], op, op, requestId);
      if (req.coordinateSpace !== undefined && req.coordinateSpace !== "normalized") {
        failValidation(op, requestId, "inject_hand_trajectory.coordinateSpace must be 'normalized'");
      }
      if (req.gaze !== undefined && req.gazeFollow !== undefined) {
        failValidation(op, requestId, "gaze and gazeFollow are mutually exclusive");
      }
      const durationMs = validateTrajectory(req.trajectory, op, requestId);
      if (req.gazeFollow !== undefined) {
        if (req.gazeFollow !== "index_tip") failValidation(op, requestId, "gazeFollow must be 'index_tip'");
        if ((req.trajectory as Record<string, unknown>).type === "two_hand_scale") {
          failValidation(op, requestId, "gazeFollow does not support two_hand_scale");
        }
      }
      if (req.gaze !== undefined) validateGazeTrack(req.gaze, durationMs, op, requestId);
      break;
    }

    case "get_hand_action":
    case "get_input_action":
      assertAllowedKeys(req, ["version", "requestId", "op", "actionId"], op, op, requestId);
      if (req.actionId !== undefined) assertIntRange(req.actionId, 1, 9007199254740991, "actionId", op, requestId);
      break;

    case "set_interaction_mode":
      assertAllowedKeys(req, ["version", "requestId", "op", "mode"], op, op, requestId);
      if (req.mode !== "controller_left" && req.mode !== "controller_right" && req.mode !== "eye_hand") {
        failValidation(op, requestId, "set_interaction_mode.mode must be 'controller_left', 'controller_right', or 'eye_hand'");
      }
      break;

    case "inject_guest_tap":
      assertAllowedKeys(req, ["version", "requestId", "op", "source", "hand", "coordinateSpace", "x", "y", "holdMs"], op, op, requestId);
      if (req.source !== "controller" && req.source !== "eye_hand") failValidation(op, requestId, "inject_guest_tap.source must be 'controller' or 'eye_hand'");
      if (req.hand !== "left" && req.hand !== "right") failValidation(op, requestId, "inject_guest_tap.hand must be 'left' or 'right'");
      if (req.coordinateSpace !== undefined && req.coordinateSpace !== "normalized") {
        failValidation(op, requestId, "inject_guest_tap.coordinateSpace must be 'normalized'");
      }
      assertFiniteRange(req.x, 0, 1, "inject_guest_tap.x", op, requestId);
      assertFiniteRange(req.y, 0, 1, "inject_guest_tap.y", op, requestId);
      if (req.holdMs !== undefined) assertIntRange(req.holdMs, 60, 2000, "inject_guest_tap.holdMs", op, requestId);
      break;

    case "inject_guest_drag": {
      assertAllowedKeys(req, ["version", "requestId", "op", "source", "hand", "coordinateSpace", "path", "holdBeforeMoveMs", "holdAfterMoveMs"], op, op, requestId);
      if (req.source !== "controller" && req.source !== "eye_hand") failValidation(op, requestId, "inject_guest_drag.source must be 'controller' or 'eye_hand'");
      if (req.hand !== "left" && req.hand !== "right") failValidation(op, requestId, "inject_guest_drag.hand must be 'left' or 'right'");
      if (req.coordinateSpace !== undefined && req.coordinateSpace !== "normalized") {
        failValidation(op, requestId, "inject_guest_drag.coordinateSpace must be 'normalized'");
      }
      if (!Array.isArray(req.path) || req.path.length < 2 || req.path.length > 64) {
        failValidation(op, requestId, "inject_guest_drag.path must contain 2..64 points");
      }
      let prevAt = -1;
      for (let i = 0; i < req.path.length; i++) {
        const pt = req.path[i];
        if (!isPlainObject(pt)) failValidation(op, requestId, `path[${i}] must be an object`);
        assertAllowedKeys(pt, ["x", "y", "atMs"], `path[${i}]`, op, requestId);
        assertFiniteRange(pt.x, 0, 1, `path[${i}].x`, op, requestId);
        assertFiniteRange(pt.y, 0, 1, `path[${i}].y`, op, requestId);
        const atMs = assertIntRange(pt.atMs, 0, 10_000, `path[${i}].atMs`, op, requestId);
        if (i === 0 && atMs !== 0) failValidation(op, requestId, "path[0].atMs must be 0");
        if (i > 0 && atMs <= prevAt) failValidation(op, requestId, "path atMs must increase strictly");
        prevAt = atMs;
      }
      if (prevAt < 60 || prevAt > 10_000) failValidation(op, requestId, `drag duration (${prevAt}ms) must be in [60, 10000]`);
      if (req.holdBeforeMoveMs !== undefined) assertIntRange(req.holdBeforeMoveMs, 60, 2000, "holdBeforeMoveMs", op, requestId);
      if (req.holdAfterMoveMs !== undefined) assertIntRange(req.holdAfterMoveMs, 60, 2000, "holdAfterMoveMs", op, requestId);
      break;
    }

    case "run_probe":
      assertAllowedKeys(req, ["version", "requestId", "op", "capability", "action", "expected", "maxDurationMs"], op, op, requestId);
      if (req.capability === "language_state_v1" && req.action === "sample") {
        if (req.expected !== undefined || req.maxDurationMs !== undefined) failValidation(op, requestId, "language_state_v1 sample rejects expected/maxDurationMs");
      } else if (req.capability === "audio_output_metrics_v1" && req.action === "start") {
        if (req.expected !== undefined) failValidation(op, requestId, "audio_output_metrics_v1 start rejects expected");
        if (req.maxDurationMs !== undefined) assertIntRange(req.maxDurationMs, 100, 30_000, "maxDurationMs", op, requestId);
      } else if (req.capability === "audio_output_metrics_v1" && (req.action === "status" || req.action === "stop")) {
        if (req.expected !== undefined || req.maxDurationMs !== undefined) failValidation(op, requestId, "audio_output_metrics_v1 status/stop rejects expected/maxDurationMs");
      } else if (req.capability === "guest_audio_config_ack_v1" && req.action === "sample") {
        if (typeof req.expected !== "boolean") failValidation(op, requestId, "guest_audio_config_ack_v1 sample requires boolean expected");
        if (req.maxDurationMs !== undefined) failValidation(op, requestId, "guest_audio_config_ack_v1 sample rejects maxDurationMs");
      } else {
        failValidation(op, requestId, `unsupported probe ${JSON.stringify(req.capability)} / ${JSON.stringify(req.action)}`);
      }
      break;

    default:
      failValidation(op, requestId, `unsupported Test Server op ${JSON.stringify(op)}`);
  }

  const payload = Buffer.from(JSON.stringify(req), "utf8");
  if (payload.byteLength > TEST_SERVER_MAX_REQUEST_BYTES) {
    failValidation(op, requestId, `request payload ${payload.byteLength} bytes exceeds ${TEST_SERVER_MAX_REQUEST_BYTES} byte limit`);
  }
  return payload;
}

export interface ExchangeOptions {
  host?: string;
  port?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  env?: Readonly<Record<string, string | undefined>>;
}

export async function exchangeTestServerFrame(
  rawRequest: Record<string, unknown>,
  opts: ExchangeOptions = {},
): Promise<TestServerResponseEnvelope> {
  const payload = validateCanonicalRequest(rawRequest);
  const op = String(rawRequest.op);
  const requestId = String(rawRequest.requestId);
  const readOnly = isReadOnlyOperation(rawRequest);
  const host = resolveTestServerHost(opts.host);
  const port = resolveTestServerPort(opts.port, opts.env);
  const timeoutMs = opts.timeoutMs ?? TEST_SERVER_DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = opts.maxResponseBytes ?? TEST_SERVER_MAX_RESPONSE_BYTES;

  const header = Buffer.allocUnsafe(8);
  header.writeUInt32BE(TEST_SERVER_COMMAND_JSON, 0);
  header.writeUInt32BE(payload.byteLength, 4);
  const frame = Buffer.concat([header, payload]);

  return new Promise((resolve, reject) => {
    let settled = false;
    let writeStarted = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let expectedBodyBytes: number | null = null;
    const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

    const socket = net.createConnection({ host, port });

    const finishError = (kind: TestServerErrorKind, message: string, response?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      const outcomeUnknown = !readOnly && writeStarted && (kind === "transport" || kind === "protocol");
      reject(new TestServerError(message, { kind, op, requestId, outcomeUnknown, response }));
    };

    const timer = setTimeout(() => {
      finishError("transport", `Test Server ${op} timed out after ${timeoutMs} ms`);
    }, timeoutMs);

    socket.on("connect", () => {
      if (settled) return;
      writeStarted = true;
      socket.write(frame, (err) => {
        if (err) finishError("transport", `Test Server write failed for ${op}: ${err.message}`);
      });
    });

    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      chunks.push(chunk);
      totalBytes += chunk.length;

      if (expectedBodyBytes === null && totalBytes >= 4) {
        const buf = Buffer.concat(chunks, totalBytes);
        chunks.length = 0;
        chunks.push(buf);
        expectedBodyBytes = buf.readUInt32BE(0);
        if (expectedBodyBytes === 0 || expectedBodyBytes > maxResponseBytes) {
          finishError(
            "protocol",
            `Test Server response payload size ${expectedBodyBytes} out of bounds (1..${maxResponseBytes})`,
          );
          return;
        }
      }

      if (expectedBodyBytes !== null && totalBytes >= 4 + expectedBodyBytes) {
        const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
        const body = buf.subarray(4, 4 + expectedBodyBytes);
        let decodedText: string;
        try {
          decodedText = utf8Decoder.decode(body);
        } catch (e) {
          finishError("protocol", `Test Server response invalid UTF-8: ${e instanceof Error ? e.message : String(e)}`);
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(decodedText);
        } catch (e) {
          finishError("protocol", `Test Server response invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
          return;
        }
        if (!isPlainObject(parsed)) {
          finishError("protocol", "Test Server response must be a JSON object");
          return;
        }
        if (parsed.protocolVersion !== TEST_SERVER_PROTOCOL_VERSION) {
          finishError(
            "protocol",
            `Test Server unsupported protocolVersion ${JSON.stringify(parsed.protocolVersion)} (expected ${TEST_SERVER_PROTOCOL_VERSION})`,
            parsed,
          );
          return;
        }
        if (parsed.requestId !== requestId) {
          finishError(
            "protocol",
            `Test Server response requestId mismatch: expected ${JSON.stringify(requestId)}, got ${JSON.stringify(parsed.requestId)}`,
            parsed,
          );
          return;
        }
        if (typeof parsed.ok !== "boolean") {
          finishError("protocol", "Test Server response missing boolean ok", parsed);
          return;
        }
        if (parsed.ok) {
          if (!isPlainObject(parsed.data)) {
            finishError("protocol", "Test Server success response missing data object", parsed);
            return;
          }
          if (parsed.result !== undefined && !isPlainObject(parsed.result)) {
            finishError("protocol", "Test Server success response result must be an object", parsed);
            return;
          }
          settled = true;
          clearTimeout(timer);
          socket.end();
          resolve(parsed as unknown as TestServerResponseEnvelope);
        } else {
          const errText = typeof parsed.error === "string" ? parsed.error : "Test Server returned ok=false";
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          reject(
            new TestServerError(errText, {
              kind: "server",
              op,
              requestId,
              outcomeUnknown: false,
              response: parsed,
            }),
          );
        }
      }
    });

    socket.on("end", () => {
      if (!settled) {
        finishError("transport", `Test Server closed connection before completing ${op} response`);
      }
    });

    socket.on("close", () => {
      if (!settled) {
        finishError("transport", `Test Server connection closed unexpectedly during ${op}`);
      }
    });

    socket.on("error", (err) => {
      finishError("transport", `Test Server socket error during ${op}: ${err.message}`);
    });
  });
}

export interface TestServerClientOptions {
  host?: string;
  port?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  pointerWaitTimeoutMs?: number;
  handWaitTimeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface HandScriptStep {
  kind:
    | "mode"
    | "gaze"
    | "release_gaze"
    | "gesture"
    | "sequence"
    | "trajectory"
    | "preset"
    | "tap"
    | "drag"
    | "wait"
    | "release"
    | "screenshot";
  mode?: InteractionMode;
  hand?: HandSide;
  gesture?: HandGesture;
  preset?: "gaze_pinch" | "poke" | "pinch_drag" | "grab_move" | "two_hand_scale" | "two_hand_pinch";
  x?: number;
  y?: number;
  depthMeters?: number;
  leaseMs?: number;
  holdMs?: number;
  durationMs?: number;
  start?: TrajectoryPoint;
  end?: TrajectoryPoint;
  startSpan?: number;
  endSpan?: number;
  tracks?: HandTrack[];
  gaze?: GazeTrack;
  gazeFollow?: "index_tip";
  trajectory?: HandTrajectory;
  source?: PointerSource;
  path?: GuestDragPoint[];
  holdBeforeMoveMs?: number;
  holdAfterMoveMs?: number;
  ms?: number;
  filePath?: string;
  force16By9?: boolean;
  wait?: boolean;
}

export interface HandScript {
  name?: string;
  ensureEyeHandMode?: boolean;
  recordPath?: string;
  captureCursor?: boolean;
  force16By9?: boolean;
  steps: HandScriptStep[];
}

export class TestServerClient {
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly pointerWaitTimeoutMs: number;
  private readonly handWaitTimeoutMs: number;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: TestServerClientOptions = {}) {
    this.env = opts.env ?? process.env;
    this.host = resolveTestServerHost(opts.host);
    this.port = resolveTestServerPort(opts.port, this.env);
    this.timeoutMs = opts.timeoutMs ?? TEST_SERVER_DEFAULT_TIMEOUT_MS;
    this.pollIntervalMs = opts.pollIntervalMs ?? TEST_SERVER_ACTION_POLL_MS;
    this.pointerWaitTimeoutMs = opts.pointerWaitTimeoutMs ?? TEST_SERVER_POINTER_WAIT_TIMEOUT_MS;
    this.handWaitTimeoutMs = opts.handWaitTimeoutMs ?? TEST_SERVER_HAND_WAIT_TIMEOUT_MS;
  }

  get endpoint(): { host: string; port: number } {
    return { host: this.host, port: this.port };
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async sendRaw(req: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<TestServerResponseEnvelope> {
    return exchangeTestServerFrame(req, {
      host: this.host,
      port: this.port,
      timeoutMs,
      env: this.env,
    });
  }

  private async preflightFor(req: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<Record<string, unknown> | null> {
    const op = String(req.op);
    const requestId = String(req.requestId);
    const needsUi = requiresUiControl(req);
    const caps = requiredCapabilitiesForRequest(req);
    if (!needsUi && caps.length === 0) return null;

    const stateEnv = await this.sendRaw(
      { version: TEST_SERVER_PROTOCOL_VERSION, requestId: makeRequestId("preflight"), op: "get_state" },
      timeoutMs,
    );
    const data = stateEnv.data ?? {};
    if (needsUi && data.uiControlEnabled !== true) {
      throw new TestServerError(
        `UI control is disabled on Test Server (uiControlEnabled=${JSON.stringify(data.uiControlEnabled)}); start emulator with AEMU_TEST_SERVER_UI_CONTROL=1`,
        { kind: "preflight", op, requestId, outcomeUnknown: false, response: stateEnv },
      );
    }
    const capabilities = isPlainObject(data.capabilities) ? data.capabilities : {};
    for (const capName of caps) {
      const desc = capabilities[capName] as CapabilityDescriptor | undefined;
      if (!isPlainObject(desc) || desc.supported !== true || desc.version !== 1) {
        const reason = isPlainObject(desc) && typeof desc.reason === "string" ? ` (${desc.reason})` : "";
        throw new TestServerError(
          `Test Server capability '${capName}' is unavailable on the running build${reason}`,
          { kind: "preflight", op, requestId, outcomeUnknown: false, capability: capName, response: stateEnv },
        );
      }
    }
    return data;
  }

  async request(rawOp: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<TestServerResponseEnvelope> {
    return this.enqueue(async () => {
      const req: Record<string, unknown> = {
        version: TEST_SERVER_PROTOCOL_VERSION,
        requestId: typeof rawOp.requestId === "string" && rawOp.requestId.length > 0 ? rawOp.requestId : makeRequestId(String(rawOp.op ?? "req")),
        ...rawOp,
      };
      validateCanonicalRequest(req);
      if (req.op !== "get_state") {
        await this.preflightFor(req, timeoutMs);
      }
      return this.sendRaw(req, timeoutMs);
    });
  }

  async getState(timeoutMs = this.timeoutMs): Promise<Record<string, unknown>> {
    const res = await this.request({ op: "get_state" }, timeoutMs);
    return res.data!;
  }

  async getScene(timeoutMs = this.timeoutMs): Promise<Record<string, unknown>> {
    const res = await this.request({ op: "get_scene" }, timeoutMs);
    return res.data!;
  }

  async getGraphicsLevel(timeoutMs = this.timeoutMs): Promise<Record<string, unknown>> {
    const res = await this.request({ op: "get_graphics_level" }, timeoutMs);
    return res.data!;
  }

  async getWidget(target: string, opts: { scopeObjectName?: string; className?: string } = {}): Promise<Record<string, unknown>> {
    const res = await this.request({ op: "get_widget", target, ...opts });
    return res.data!;
  }

  async setInteractionMode(mode: InteractionMode): Promise<Record<string, unknown>> {
    const res = await this.request({ op: "set_interaction_mode", mode });
    return res.data!;
  }

  async setGaze(x: number, y: number, opts: { depthMeters?: number; leaseMs?: number } = {}): Promise<Record<string, unknown>> {
    const res = await this.request({
      op: "set_gaze",
      coordinateSpace: "normalized",
      x,
      y,
      ...(opts.depthMeters !== undefined ? { depthMeters: opts.depthMeters } : {}),
      ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}),
    });
    return res.data!;
  }

  async releaseGaze(): Promise<Record<string, unknown>> {
    const res = await this.request({ op: "release_gaze" });
    return res.data!;
  }

  async setHandGesture(
    hand: HandSide,
    gesture: HandGesture,
    opts: { x?: number; y?: number; depthMeters?: number; leaseMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    const req: Record<string, unknown> = { op: "set_hand_gesture", hand, gesture };
    if (gesture !== "release") {
      req.coordinateSpace = "normalized";
      if (opts.x !== undefined) req.x = opts.x;
      if (opts.y !== undefined) req.y = opts.y;
      if (opts.depthMeters !== undefined) req.depthMeters = opts.depthMeters;
      if (opts.leaseMs !== undefined) req.leaseMs = opts.leaseMs;
    } else {
      for (const k of ["x", "y", "depthMeters", "leaseMs"] as const) {
        if (opts[k] !== undefined) req[k] = opts[k];
      }
    }
    const res = await this.request(req);
    return res.data!;
  }

  async releaseHandAndConfirm(
    hand: HandSide,
    opts: { timeoutMs?: number; pollIntervalMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    const releaseRes = await this.setHandGesture(hand, "release");
    const deadline = Date.now() + (opts.timeoutMs ?? 5_000);
    const pollMs = opts.pollIntervalMs ?? this.pollIntervalMs;
    while (Date.now() < deadline) {
      const state = await this.getState();
      const hi = isPlainObject(state.handInput) ? state.handInput : {};
      if (hi.active === false) return { release: releaseRes, handInput: hi };
      await sleepMs(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
    throw new TestServerError(
      `Timed out waiting for synthetic hand '${hand}' release to return handInput.active to false`,
      { kind: "wait_timeout", op: "set_hand_gesture", requestId: "release-confirm", outcomeUnknown: true },
    );
  }

  async releaseAllSynthetic(opts: { timeoutMs?: number } = {}): Promise<{ releasedHands: HandSide[]; releasedGaze: boolean; state: Record<string, unknown> }> {
    const releasedHands: HandSide[] = [];
    let releasedGaze = false;
    let state = await this.getState();
    const hi = isPlainObject(state.handInput) ? state.handInput : {};
    if (hi.active === true) {
      if (hi.mode === "sequence") {
        const seq = isPlainObject(hi.sequenceAction) ? hi.sequenceAction : {};
        if (typeof seq.actionId === "number" && seq.actionId > 0) {
          await this.waitHandAction(seq.actionId, { waitTimeoutMs: opts.timeoutMs ?? this.handWaitTimeoutMs });
        }
      } else {
        const activeHands: HandSide[] = [];
        if (Array.isArray(hi.hands)) {
          for (const h of hi.hands) {
            if (isPlainObject(h) && h.active === true && (h.hand === "left" || h.hand === "right")) {
              activeHands.push(h.hand);
            }
          }
        }
        if (activeHands.length === 0 && (hi.hand === "left" || hi.hand === "right")) {
          activeHands.push(hi.hand);
        }
        for (const hand of activeHands) {
          await this.releaseHandAndConfirm(hand, { timeoutMs: opts.timeoutMs });
          releasedHands.push(hand);
        }
      }
      state = await this.getState();
    }
    const gi = isPlainObject(state.gazeInput) ? state.gazeInput : {};
    if (gi.active === true) {
      await this.releaseGaze();
      releasedGaze = true;
      const deadline = Date.now() + (opts.timeoutMs ?? 5_000);
      while (Date.now() < deadline) {
        state = await this.getState();
        const curGi = isPlainObject(state.gazeInput) ? state.gazeInput : {};
        if (curGi.active === false) break;
        await sleepMs(this.pollIntervalMs);
      }
    }
    return { releasedHands, releasedGaze, state };
  }

  private async pollActionLoop(
    pollOp: "get_hand_action" | "get_input_action",
    submitOp: string,
    acceptedRequestId: string,
    actionId: number,
    waitTimeoutMs: number,
    pollIntervalMs: number,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + waitTimeoutMs;
    while (true) {
      const env = await this.enqueue(async () => {
        const req = {
          version: TEST_SERVER_PROTOCOL_VERSION,
          requestId: makeRequestId(pollOp),
          op: pollOp,
          actionId,
        };
        validateCanonicalRequest(req);
        await this.preflightFor(req, this.timeoutMs);
        return this.sendRaw(req, this.timeoutMs);
      });
      const data = env.data!;
      const st = data.state;
      if (st === "completed") return data;
      if (st === "failed") {
        throw new TestServerError(
          typeof data.error === "string" && data.error ? data.error : `${submitOp} actionId=${actionId} failed`,
          {
            kind: "action_failed",
            op: submitOp,
            requestId: String(env.requestId ?? pollOp),
            outcomeUnknown: true,
            actionId,
            acceptedRequestId,
            response: env,
          },
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new TestServerError(
          `Timed out waiting for ${submitOp} actionId=${actionId} after ${waitTimeoutMs}ms (action was NOT cancelled)`,
          {
            kind: "wait_timeout",
            op: submitOp,
            requestId: pollOp,
            outcomeUnknown: true,
            actionId,
            acceptedRequestId,
            response: env,
          },
        );
      }
      await sleepMs(Math.min(pollIntervalMs, remaining));
    }
  }

  async getHandAction(actionId?: number): Promise<Record<string, unknown>> {
    const res = await this.request({
      op: "get_hand_action",
      ...(actionId !== undefined ? { actionId } : {}),
    });
    return res.data!;
  }

  async waitHandAction(
    actionId: number,
    opts: { waitTimeoutMs?: number; pollIntervalMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    return this.pollActionLoop(
      "get_hand_action",
      "inject_hand_sequence",
      "external",
      actionId,
      opts.waitTimeoutMs ?? this.handWaitTimeoutMs,
      opts.pollIntervalMs ?? this.pollIntervalMs,
    );
  }

  async getInputAction(actionId?: number): Promise<Record<string, unknown>> {
    const res = await this.request({
      op: "get_input_action",
      ...(actionId !== undefined ? { actionId } : {}),
    });
    return res.data!;
  }

  async waitInputAction(
    actionId: number,
    opts: { waitTimeoutMs?: number; pollIntervalMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    return this.pollActionLoop(
      "get_input_action",
      "inject_guest_tap",
      "external",
      actionId,
      opts.waitTimeoutMs ?? this.pointerWaitTimeoutMs,
      opts.pollIntervalMs ?? this.pollIntervalMs,
    );
  }

  async injectHandSequence(
    tracks: HandTrack[],
    opts: { gaze?: GazeTrack; gazeFollow?: "index_tip"; wait?: boolean; waitTimeoutMs?: number } = {},
  ): Promise<{ accepted: Record<string, unknown>; final?: Record<string, unknown>; actionId: number }> {
    const submitEnv = await this.request({
      op: "inject_hand_sequence",
      coordinateSpace: "normalized",
      ...(opts.gaze !== undefined ? { gaze: opts.gaze } : {}),
      ...(opts.gazeFollow !== undefined ? { gazeFollow: opts.gazeFollow } : {}),
      tracks,
    });
    const accepted = submitEnv.data!;
    const actionId = Number(accepted.actionId);
    if (!Number.isSafeInteger(actionId) || actionId < 1) {
      throw new TestServerError("inject_hand_sequence succeeded without a valid actionId", {
        kind: "protocol",
        op: "inject_hand_sequence",
        requestId: String(submitEnv.requestId ?? "unknown"),
        outcomeUnknown: true,
        response: submitEnv,
      });
    }
    if (opts.wait === false) return { accepted, actionId };
    const final = await this.pollActionLoop(
      "get_hand_action",
      "inject_hand_sequence",
      String(submitEnv.requestId ?? "unknown"),
      actionId,
      opts.waitTimeoutMs ?? this.handWaitTimeoutMs,
      this.pollIntervalMs,
    );
    return { accepted, final, actionId };
  }

  async injectHandTrajectory(
    trajectory: HandTrajectory,
    opts: { gaze?: GazeTrack; gazeFollow?: "index_tip"; wait?: boolean; waitTimeoutMs?: number } = {},
  ): Promise<{ accepted: Record<string, unknown>; final?: Record<string, unknown>; actionId: number }> {
    const submitEnv = await this.request({
      op: "inject_hand_trajectory",
      coordinateSpace: "normalized",
      ...(opts.gaze !== undefined ? { gaze: opts.gaze } : {}),
      ...(opts.gazeFollow !== undefined ? { gazeFollow: opts.gazeFollow } : {}),
      trajectory,
    });
    const accepted = submitEnv.data!;
    const actionId = Number(accepted.actionId);
    if (!Number.isSafeInteger(actionId) || actionId < 1) {
      throw new TestServerError("inject_hand_trajectory succeeded without a valid actionId", {
        kind: "protocol",
        op: "inject_hand_trajectory",
        requestId: String(submitEnv.requestId ?? "unknown"),
        outcomeUnknown: true,
        response: submitEnv,
      });
    }
    if (opts.wait === false) return { accepted, actionId };
    const final = await this.pollActionLoop(
      "get_hand_action",
      "inject_hand_trajectory",
      String(submitEnv.requestId ?? "unknown"),
      actionId,
      opts.waitTimeoutMs ?? this.handWaitTimeoutMs,
      this.pollIntervalMs,
    );
    return { accepted, final, actionId };
  }

  async injectGuestTap(
    args: { source: PointerSource; hand: HandSide; x: number; y: number; holdMs?: number },
    opts: { wait?: boolean; waitTimeoutMs?: number } = {},
  ): Promise<{ accepted: Record<string, unknown>; final?: Record<string, unknown>; actionId: number }> {
    const submitEnv = await this.request({
      op: "inject_guest_tap",
      source: args.source,
      hand: args.hand,
      coordinateSpace: "normalized",
      x: args.x,
      y: args.y,
      ...(args.holdMs !== undefined ? { holdMs: args.holdMs } : {}),
    });
    const accepted = submitEnv.data!;
    const actionId = Number(accepted.actionId);
    if (!Number.isSafeInteger(actionId) || actionId < 1) {
      throw new TestServerError("inject_guest_tap succeeded without a valid actionId", {
        kind: "protocol",
        op: "inject_guest_tap",
        requestId: String(submitEnv.requestId ?? "unknown"),
        outcomeUnknown: true,
        response: submitEnv,
      });
    }
    if (opts.wait === false) return { accepted, actionId };
    const final = await this.pollActionLoop(
      "get_input_action",
      "inject_guest_tap",
      String(submitEnv.requestId ?? "unknown"),
      actionId,
      opts.waitTimeoutMs ?? this.pointerWaitTimeoutMs,
      this.pollIntervalMs,
    );
    return { accepted, final, actionId };
  }

  async injectGuestDrag(
    args: {
      source: PointerSource;
      hand: HandSide;
      path: GuestDragPoint[];
      holdBeforeMoveMs?: number;
      holdAfterMoveMs?: number;
    },
    opts: { wait?: boolean; waitTimeoutMs?: number } = {},
  ): Promise<{ accepted: Record<string, unknown>; final?: Record<string, unknown>; actionId: number }> {
    const submitEnv = await this.request({
      op: "inject_guest_drag",
      source: args.source,
      hand: args.hand,
      coordinateSpace: "normalized",
      path: args.path,
      ...(args.holdBeforeMoveMs !== undefined ? { holdBeforeMoveMs: args.holdBeforeMoveMs } : {}),
      ...(args.holdAfterMoveMs !== undefined ? { holdAfterMoveMs: args.holdAfterMoveMs } : {}),
    });
    const accepted = submitEnv.data!;
    const actionId = Number(accepted.actionId);
    if (!Number.isSafeInteger(actionId) || actionId < 1) {
      throw new TestServerError("inject_guest_drag succeeded without a valid actionId", {
        kind: "protocol",
        op: "inject_guest_drag",
        requestId: String(submitEnv.requestId ?? "unknown"),
        outcomeUnknown: true,
        response: submitEnv,
      });
    }
    if (opts.wait === false) return { accepted, actionId };
    const final = await this.pollActionLoop(
      "get_input_action",
      "inject_guest_drag",
      String(submitEnv.requestId ?? "unknown"),
      actionId,
      opts.waitTimeoutMs ?? this.pointerWaitTimeoutMs,
      this.pollIntervalMs,
    );
    return { accepted, final, actionId };
  }

  async setBuiltinScene(scene: BuiltinScene): Promise<Record<string, unknown>> {
    const res = await this.request({ op: "set_scene", scene });
    return res.data!;
  }

  async setCustomSceneAndWait(
    imagePath: string,
    opts: { timeoutMs?: number; pollIntervalMs?: number } = {},
  ): Promise<{ accepted: Record<string, unknown>; scene: Record<string, unknown>; before: Record<string, unknown> }> {
    const before = await this.getScene();
    const prevCode = typeof before.currentScene === "number" ? before.currentScene : null;
    const prevWasCustom = before.currentName === "custom";
    const submitEnv = await this.request({ op: "set_scene", scene: "custom", imagePath }, Math.max(this.timeoutMs, 15_000));
    const accepted = submitEnv.data!;
    if (accepted.accepted !== true) {
      throw new TestServerError(`set_scene custom was not accepted: ${JSON.stringify(accepted)}`, {
        kind: "server",
        op: "set_scene",
        requestId: String(submitEnv.requestId ?? "unknown"),
        outcomeUnknown: true,
        response: submitEnv,
      });
    }
    const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
    const pollMs = opts.pollIntervalMs ?? 200;
    while (Date.now() < deadline) {
      const state = await this.getState();
      const sc = isPlainObject(state.scene) ? state.scene : await this.getScene();
      const code = typeof sc.currentScene === "number" ? sc.currentScene : -1;
      const isCustom = sc.currentName === "custom" && code >= 10_000;
      if (isCustom && (!prevWasCustom || code !== prevCode)) {
        return { accepted, scene: sc, before };
      }
      await sleepMs(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
    // If previous scene was already custom and code did not increment (e.g. reused slot), do one final check.
    const finalScene = await this.getScene();
    if (finalScene.currentName === "custom" && typeof finalScene.currentScene === "number" && finalScene.currentScene >= 10_000) {
      return { accepted, scene: finalScene, before };
    }
    throw new TestServerError(
      `Timed out waiting for set_scene custom (${imagePath}) to finish ADB push (last scene: ${JSON.stringify(finalScene)})`,
      { kind: "wait_timeout", op: "set_scene", requestId: String(submitEnv.requestId ?? "unknown"), outcomeUnknown: true, response: finalScene },
    );
  }

  async captureScreenshot(opts: { filePath?: string; force16By9?: boolean } = {}): Promise<Record<string, unknown>> {
    if (opts.filePath !== undefined && opts.force16By9 === undefined) {
      const res = await this.request({ op: "invoke_cmd", cmd: "TOOL_SCREENSHOT", extra: opts.filePath }, 15_000);
      return res.data!;
    }
    if (opts.filePath === undefined && opts.force16By9 === undefined) {
      const res = await this.request({ op: "invoke_cmd", cmd: "TOOL_SCREENSHOT" }, 15_000);
      return res.data!;
    }
    const res = await this.request({
      op: "invoke_cmd",
      cmd: "TOOL_SCREENSHOT",
      extra: {
        ...(opts.filePath !== undefined ? { filePath: opts.filePath } : {}),
        ...(opts.force16By9 !== undefined ? { force16By9: opts.force16By9 } : {}),
      },
    }, 15_000);
    return res.data!;
  }

  async startRecording(opts: { filePath?: string; force16By9?: boolean; captureCursor?: boolean } = {}): Promise<Record<string, unknown>> {
    const extraObj: Record<string, unknown> = {};
    if (opts.filePath !== undefined) extraObj.filePath = opts.filePath;
    if (opts.force16By9 !== undefined) extraObj.force16By9 = opts.force16By9;
    if (opts.captureCursor !== undefined) extraObj.captureCursor = opts.captureCursor;
    const req: Record<string, unknown> = { op: "invoke_cmd", cmd: "TOOL_RECORD_SCREEN" };
    if (Object.keys(extraObj).length === 1 && opts.filePath !== undefined) req.extra = opts.filePath;
    else if (Object.keys(extraObj).length > 0) req.extra = extraObj;
    const res = await this.request(req, 10_000);
    return res.data!;
  }

  async stopRecording(): Promise<Record<string, unknown>> {
    const res = await this.request({ op: "invoke_cmd", cmd: "TOOL_STOP_RECORD" }, 10_000);
    return res.data!;
  }

  async getRecordingState(): Promise<Record<string, unknown>> {
    const res = await this.request({ op: "invoke_cmd", cmd: "TOOL_GET_RECORDING_STATE" }, 5_000);
    return res.data!;
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ── 26-Joint OpenXR Pose Library (anchor-local metres, OpenXR joint order) ──────────────────────

const BASE_RIGHT_OPEN: readonly [number, number, number][] = [
  [0, 0, 0], // 0 palm
  [0, -0.055, 0.01], // 1 wrist
  [-0.03, -0.018, 0], // 2 thumb_metacarpal
  [-0.05, 0.005, -0.005], // 3 thumb_proximal
  [-0.065, 0.025, -0.01], // 4 thumb_distal
  [-0.075, 0.045, -0.012], // 5 thumb_tip
  [-0.028, -0.004, 0], // 6 index_metacarpal
  [-0.032, 0.035, 0], // 7 index_proximal
  [-0.034, 0.066, 0], // 8 index_intermediate
  [-0.035, 0.093, 0], // 9 index_distal
  [-0.036, 0.116, 0], // 10 index_tip
  [-0.006, -0.002, 0], // 11 middle_metacarpal
  [-0.006, 0.04, 0], // 12 middle_proximal
  [-0.006, 0.075, 0], // 13 middle_intermediate
  [-0.006, 0.105, 0], // 14 middle_distal
  [-0.006, 0.13, 0], // 15 middle_tip
  [0.016, -0.004, 0], // 16 ring_metacarpal
  [0.019, 0.037, 0], // 17 ring_proximal
  [0.022, 0.069, 0], // 18 ring_intermediate
  [0.024, 0.095, 0], // 19 ring_distal
  [0.026, 0.116, 0], // 20 ring_tip
  [0.036, -0.008, 0], // 21 little_metacarpal
  [0.042, 0.031, 0], // 22 little_proximal
  [0.048, 0.059, 0], // 23 little_intermediate
  [0.052, 0.082, 0], // 24 little_distal
  [0.056, 0.102, 0], // 25 little_tip
];

// Index extended forward/outward (-Z) for poke; other fingers curled toward palm.
const BASE_RIGHT_POKE: readonly [number, number, number][] = [
  [0, 0, 0], // 0 palm
  [0, -0.055, 0.015], // 1 wrist
  [-0.028, -0.015, -0.015], // 2 thumb_metacarpal
  [-0.024, 0.008, -0.030], // 3 thumb_proximal
  [-0.010, 0.018, -0.035], // 4 thumb_distal
  [0.006, 0.018, -0.032], // 5 thumb_tip
  [-0.026, 0.002, -0.008], // 6 index_metacarpal
  [-0.028, 0.022, -0.036], // 7 index_proximal
  [-0.028, 0.036, -0.066], // 8 index_intermediate
  [-0.028, 0.045, -0.092], // 9 index_distal
  [-0.028, 0.050, -0.115], // 10 index_tip
  [-0.006, 0.0, -0.005], // 11 middle_metacarpal
  [-0.006, 0.028, -0.022], // 12 middle_proximal
  [-0.006, 0.022, -0.042], // 13 middle_intermediate
  [-0.006, 0.005, -0.034], // 14 middle_distal
  [-0.006, -0.008, -0.018], // 15 middle_tip
  [0.016, -0.002, -0.004], // 16 ring_metacarpal
  [0.018, 0.024, -0.020], // 17 ring_proximal
  [0.018, 0.018, -0.038], // 18 ring_intermediate
  [0.018, 0.002, -0.030], // 19 ring_distal
  [0.018, -0.010, -0.016], // 20 ring_tip
  [0.036, -0.006, -0.002], // 21 little_metacarpal
  [0.038, 0.018, -0.018], // 22 little_proximal
  [0.038, 0.012, -0.032], // 23 little_intermediate
  [0.038, -0.002, -0.024], // 24 little_distal
  [0.038, -0.012, -0.014], // 25 little_tip
];

// Thumb tip and index tip brought together (< 0.005 m) in front of palm; other fingers curled.
const BASE_RIGHT_PINCH: readonly [number, number, number][] = [
  [0, 0, 0], // 0 palm
  [0, -0.055, 0.012], // 1 wrist
  [-0.028, -0.015, -0.008], // 2 thumb_metacarpal
  [-0.036, 0.010, -0.025], // 3 thumb_proximal
  [-0.034, 0.034, -0.042], // 4 thumb_distal
  [-0.030, 0.058, -0.052], // 5 thumb_tip
  [-0.026, -0.002, -0.006], // 6 index_metacarpal
  [-0.028, 0.032, -0.022], // 7 index_proximal
  [-0.029, 0.056, -0.038], // 8 index_intermediate
  [-0.030, 0.064, -0.048], // 9 index_distal
  [-0.030, 0.060, -0.054], // 10 index_tip
  [-0.006, -0.002, -0.004], // 11 middle_metacarpal
  [-0.006, 0.032, -0.018], // 12 middle_proximal
  [-0.006, 0.030, -0.036], // 13 middle_intermediate
  [-0.006, 0.012, -0.032], // 14 middle_distal
  [-0.006, -0.004, -0.018], // 15 middle_tip
  [0.016, -0.004, -0.003], // 16 ring_metacarpal
  [0.018, 0.028, -0.016], // 17 ring_proximal
  [0.018, 0.024, -0.032], // 18 ring_intermediate
  [0.018, 0.008, -0.028], // 19 ring_distal
  [0.018, -0.006, -0.016], // 20 ring_tip
  [0.036, -0.008, -0.002], // 21 little_metacarpal
  [0.038, 0.022, -0.014], // 22 little_proximal
  [0.038, 0.016, -0.028], // 23 little_intermediate
  [0.038, 0.002, -0.024], // 24 little_distal
  [0.038, -0.010, -0.014], // 25 little_tip
];

// Full-hand grasp curl around palm.
const BASE_RIGHT_GRAB: readonly [number, number, number][] = [
  [0, 0, 0], // 0 palm
  [0, -0.055, 0.012], // 1 wrist
  [-0.028, -0.015, -0.012], // 2 thumb_metacarpal
  [-0.026, 0.008, -0.030], // 3 thumb_proximal
  [-0.012, 0.018, -0.038], // 4 thumb_distal
  [0.004, 0.016, -0.036], // 5 thumb_tip
  [-0.026, -0.002, -0.006], // 6 index_metacarpal
  [-0.026, 0.026, -0.024], // 7 index_proximal
  [-0.026, 0.022, -0.044], // 8 index_intermediate
  [-0.026, 0.006, -0.036], // 9 index_distal
  [-0.026, -0.006, -0.020], // 10 index_tip
  [-0.006, -0.002, -0.006], // 11 middle_metacarpal
  [-0.006, 0.028, -0.024], // 12 middle_proximal
  [-0.006, 0.022, -0.045], // 13 middle_intermediate
  [-0.006, 0.005, -0.036], // 14 middle_distal
  [-0.006, -0.008, -0.020], // 15 middle_tip
  [0.016, -0.004, -0.004], // 16 ring_metacarpal
  [0.018, 0.024, -0.022], // 17 ring_proximal
  [0.018, 0.018, -0.040], // 18 ring_intermediate
  [0.018, 0.002, -0.032], // 19 ring_distal
  [0.018, -0.010, -0.018], // 20 ring_tip
  [0.036, -0.008, -0.002], // 21 little_metacarpal
  [0.038, 0.018, -0.018], // 22 little_proximal
  [0.038, 0.012, -0.034], // 23 little_intermediate
  [0.038, -0.002, -0.026], // 24 little_distal
  [0.038, -0.012, -0.015], // 25 little_tip
];

const POSE_TABLES: Record<CustomPosePreset, readonly [number, number, number][]> = {
  open: BASE_RIGHT_OPEN,
  poke: BASE_RIGHT_POKE,
  pinch: BASE_RIGHT_PINCH,
  grab: BASE_RIGHT_GRAB,
};

/**
 * Construct all 26 OpenXR hand joints in anchor-local metres for a named pose preset.
 * Mirrors X cleanly for the left hand because Test Server `hand_joint_keyframes_v1` sets `mirrorLeftHand: false`.
 */
export function buildHandPose26(preset: CustomPosePreset, hand: HandSide): HandJointPose[] {
  const table = POSE_TABLES[preset];
  const sign = hand === "left" ? -1 : 1;
  return table.map(([x, y, z]) => ({
    position: [x * sign, y, z],
    rotation: [0, 0, 0, 1],
  }));
}

export interface GazePinchRequestSpec {
  hand?: HandSide;
  x: number;
  y: number;
  handDepthMeters?: number;
  gazeDepthMeters?: number;
  holdMs?: number;
}

export function buildGazePinchSequence(spec: GazePinchRequestSpec): { gaze: GazeTrack; tracks: HandTrack[] } {
  const hand = spec.hand ?? "right";
  const holdMs = Math.max(80, Math.min(5000, Math.round(spec.holdMs ?? 250)));
  const handDepth = spec.handDepthMeters ?? 0.5;
  const gazeDepth = spec.gazeDepthMeters ?? 1.5;
  const handX = Math.min(1, Math.max(0, spec.x));
  const handY = Math.min(1, Math.max(0, Math.min(0.95, spec.y + 0.12)));
  const totalMs = 200 + holdMs + 150;
  return {
    gaze: {
      keyframes: [{ atMs: 0, x: spec.x, y: spec.y, depthMeters: gazeDepth }],
    },
    tracks: [
      {
        hand,
        keyframes: [
          { atMs: 0, x: handX, y: handY, depthMeters: handDepth, gesture: "open" },
          { atMs: 200, x: handX, y: handY, depthMeters: handDepth, gesture: "pinch" },
          { atMs: 200 + holdMs, x: handX, y: handY, depthMeters: handDepth, gesture: "pinch" },
          { atMs: totalMs, x: handX, y: handY, depthMeters: handDepth, gesture: "release" },
        ],
      },
    ],
  };
}

export interface PokeRequestSpec {
  hand?: HandSide;
  x: number;
  y: number;
  startDepthMeters?: number;
  targetDepthMeters?: number;
  durationMs?: number;
  useCustomJoints?: boolean;
}

export function buildPokeSequence(spec: PokeRequestSpec): { gazeFollow: "index_tip"; tracks: HandTrack[] } {
  const hand = spec.hand ?? "right";
  const d0 = spec.startDepthMeters ?? 0.30;
  const d1 = spec.targetDepthMeters ?? 0.52;
  const durationMs = Math.max(240, Math.min(10_000, Math.round(spec.durationMs ?? 900)));
  const hitAt = Math.round(durationMs * 0.45);
  const holdAt = Math.round(durationMs * 0.65);
  const joints = spec.useCustomJoints === false ? undefined : buildHandPose26("poke", hand);
  return {
    gazeFollow: "index_tip",
    tracks: [
      {
        hand,
        keyframes: [
          { atMs: 0, x: spec.x, y: spec.y, depthMeters: d0, gesture: "open", ...(joints ? { joints } : {}) },
          { atMs: hitAt, x: spec.x, y: spec.y, depthMeters: d1, gesture: "open", ...(joints ? { joints } : {}) },
          { atMs: holdAt, x: spec.x, y: spec.y, depthMeters: d1, gesture: "open", ...(joints ? { joints } : {}) },
          { atMs: durationMs, x: spec.x, y: spec.y, depthMeters: d0, gesture: "release", ...(joints ? { joints } : {}) },
        ],
      },
    ],
  };
}

export interface PinchDragRequestSpec {
  hand?: HandSide;
  start: TrajectoryPoint;
  end: TrajectoryPoint;
  durationMs?: number;
  gazeAtStart?: boolean;
}

export function buildPinchDragSequence(spec: PinchDragRequestSpec): { gaze: GazeTrack; tracks: HandTrack[] } {
  const hand = spec.hand ?? "right";
  const durationMs = Math.max(300, Math.min(20_000, Math.round(spec.durationMs ?? 1200)));
  const pinchAt = 200;
  const moveStartAt = 350;
  const moveEndAt = Math.max(moveStartAt + 120, durationMs - 200);
  const gazeFrames: GazeKeyframe[] = spec.gazeAtStart === false
    ? [{ atMs: 0, x: spec.start.x, y: spec.start.y, depthMeters: Math.max(0.05, spec.start.depthMeters) }]
    : [
        { atMs: 0, x: spec.start.x, y: spec.start.y, depthMeters: Math.max(0.05, spec.start.depthMeters) },
        { atMs: moveStartAt, x: spec.start.x, y: spec.start.y, depthMeters: Math.max(0.05, spec.start.depthMeters) },
        { atMs: moveEndAt, x: spec.end.x, y: spec.end.y, depthMeters: Math.max(0.05, spec.end.depthMeters) },
      ];
  return {
    gaze: { keyframes: gazeFrames },
    tracks: [
      {
        hand,
        keyframes: [
          { atMs: 0, ...spec.start, gesture: "open" },
          { atMs: pinchAt, ...spec.start, gesture: "pinch" },
          { atMs: moveStartAt, ...spec.start, gesture: "pinch" },
          { atMs: moveEndAt, ...spec.end, gesture: "pinch" },
          { atMs: durationMs, ...spec.end, gesture: "release" },
        ],
      },
    ],
  };
}

export function buildGrabMoveSequence(spec: {
  hand?: HandSide;
  start: TrajectoryPoint;
  end: TrajectoryPoint;
  durationMs?: number;
  useCustomJoints?: boolean;
}): { gaze: GazeTrack; tracks: HandTrack[] } {
  const hand = spec.hand ?? "right";
  const durationMs = Math.max(400, Math.min(20_000, Math.round(spec.durationMs ?? 1400)));
  const grabAt = 220;
  const holdAt = 380;
  const arriveAt = Math.max(holdAt + 150, durationMs - 220);
  const openJoints = spec.useCustomJoints === false ? undefined : buildHandPose26("open", hand);
  const grabJoints = spec.useCustomJoints === false ? undefined : buildHandPose26("grab", hand);
  return {
    gaze: {
      keyframes: [
        { atMs: 0, x: spec.start.x, y: spec.start.y, depthMeters: spec.start.depthMeters },
        { atMs: holdAt, x: spec.start.x, y: spec.start.y, depthMeters: spec.start.depthMeters },
        { atMs: arriveAt, x: spec.end.x, y: spec.end.y, depthMeters: spec.end.depthMeters },
      ],
    },
    tracks: [
      {
        hand,
        keyframes: [
          { atMs: 0, ...spec.start, gesture: "open", ...(openJoints ? { joints: openJoints } : {}) },
          { atMs: grabAt, ...spec.start, gesture: "pinch", ...(grabJoints ? { joints: grabJoints } : {}) },
          { atMs: holdAt, ...spec.start, gesture: "pinch", ...(grabJoints ? { joints: grabJoints } : {}) },
          { atMs: arriveAt, ...spec.end, gesture: "pinch", ...(grabJoints ? { joints: grabJoints } : {}) },
          { atMs: durationMs, ...spec.end, gesture: "release", ...(openJoints ? { joints: openJoints } : {}) },
        ],
      },
    ],
  };
}

export function buildTwoHandSequence(spec: {
  center: TrajectoryCenter;
  startSpan: number;
  endSpan: number;
  depthMeters?: number;
  durationMs?: number;
}): { gaze: GazeTrack; tracks: HandTrack[] } {
  const depth = spec.depthMeters ?? 0.5;
  const durationMs = Math.max(300, Math.min(20_000, Math.round(spec.durationMs ?? 1200)));
  const pinchAt = 200;
  const endMoveAt = Math.max(pinchAt + 120, durationMs - 180);
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const lx0 = clamp01(spec.center.x - spec.startSpan / 2);
  const rx0 = clamp01(spec.center.x + spec.startSpan / 2);
  const lx1 = clamp01(spec.center.x - spec.endSpan / 2);
  const rx1 = clamp01(spec.center.x + spec.endSpan / 2);
  return {
    gaze: { keyframes: [{ atMs: 0, x: spec.center.x, y: spec.center.y, depthMeters: depth }] },
    tracks: [
      {
        hand: "left",
        keyframes: [
          { atMs: 0, x: lx0, y: spec.center.y, depthMeters: depth, gesture: "open" },
          { atMs: pinchAt, x: lx0, y: spec.center.y, depthMeters: depth, gesture: "pinch" },
          { atMs: endMoveAt, x: lx1, y: spec.center.y, depthMeters: depth, gesture: "pinch" },
          { atMs: durationMs, x: lx1, y: spec.center.y, depthMeters: depth, gesture: "release" },
        ],
      },
      {
        hand: "right",
        keyframes: [
          { atMs: 0, x: rx0, y: spec.center.y, depthMeters: depth, gesture: "open" },
          { atMs: pinchAt, x: rx0, y: spec.center.y, depthMeters: depth, gesture: "pinch" },
          { atMs: endMoveAt, x: rx1, y: spec.center.y, depthMeters: depth, gesture: "pinch" },
          { atMs: durationMs, x: rx1, y: spec.center.y, depthMeters: depth, gesture: "release" },
        ],
      },
    ],
  };
}

export interface HandScriptRunResult {
  name: string;
  stepsExecuted: number;
  stepResults: Array<Record<string, unknown>>;
  recording?: Record<string, unknown> | null;
  screenshots: string[];
  finalState: Record<string, unknown>;
}

export async function runHandScript(
  client: TestServerClient,
  script: HandScript,
): Promise<HandScriptRunResult> {
  if (!Array.isArray(script.steps) || script.steps.length === 0) {
    failValidation("replay", "replay", "hand script must contain at least one step");
  }
  const stepResults: Array<Record<string, unknown>> = [];
  const screenshots: string[] = [];
  let recordingStarted = false;
  let recordingFinal: Record<string, unknown> | null = null;

  try {
    if (script.ensureEyeHandMode !== false) {
      await client.releaseAllSynthetic().catch(() => undefined);
      await client.setInteractionMode("eye_hand");
    }
    if (script.recordPath) {
      fs.mkdirSync(path.dirname(script.recordPath), { recursive: true });
      await client.startRecording({
        filePath: script.recordPath,
        ...(script.force16By9 !== undefined ? { force16By9: script.force16By9 } : {}),
        ...(script.captureCursor !== undefined ? { captureCursor: script.captureCursor } : {}),
      });
      recordingStarted = true;
    }

    for (let i = 0; i < script.steps.length; i++) {
      const s = script.steps[i];
      if (s.kind === "mode") {
        if (!s.mode) failValidation("replay", `step-${i}`, "mode step requires mode");
        const r = await client.setInteractionMode(s.mode);
        stepResults.push({ step: i, kind: s.kind, result: r });
      } else if (s.kind === "gaze") {
        if (s.x === undefined || s.y === undefined) failValidation("replay", `step-${i}`, "gaze step requires x and y");
        const r = await client.setGaze(s.x, s.y, { depthMeters: s.depthMeters, leaseMs: s.leaseMs });
        stepResults.push({ step: i, kind: s.kind, result: r });
      } else if (s.kind === "release_gaze") {
        const r = await client.releaseGaze();
        stepResults.push({ step: i, kind: s.kind, result: r });
      } else if (s.kind === "gesture") {
        if (!s.hand || !s.gesture) failValidation("replay", `step-${i}`, "gesture step requires hand and gesture");
        const r = s.gesture === "release"
          ? await client.releaseHandAndConfirm(s.hand)
          : await client.setHandGesture(s.hand, s.gesture, { x: s.x, y: s.y, depthMeters: s.depthMeters, leaseMs: s.leaseMs });
        stepResults.push({ step: i, kind: s.kind, result: r });
      } else if (s.kind === "sequence") {
        if (!s.tracks) failValidation("replay", `step-${i}`, "sequence step requires tracks");
        const r = await client.injectHandSequence(s.tracks, { gaze: s.gaze, gazeFollow: s.gazeFollow, wait: s.wait });
        stepResults.push({ step: i, kind: s.kind, actionId: r.actionId, result: r });
      } else if (s.kind === "trajectory") {
        if (!s.trajectory) failValidation("replay", `step-${i}`, "trajectory step requires trajectory");
        const r = await client.injectHandTrajectory(s.trajectory, { gaze: s.gaze, gazeFollow: s.gazeFollow, wait: s.wait });
        stepResults.push({ step: i, kind: s.kind, actionId: r.actionId, result: r });
      } else if (s.kind === "preset") {
        const p = s.preset;
        if (!p) failValidation("replay", `step-${i}`, "preset step requires preset");
        if (p === "gaze_pinch") {
          const seq = buildGazePinchSequence({
            hand: s.hand,
            x: s.x ?? 0.5,
            y: s.y ?? 0.5,
            handDepthMeters: s.depthMeters,
            holdMs: s.holdMs,
          });
          const r = await client.injectHandSequence(seq.tracks, { gaze: seq.gaze, wait: s.wait });
          stepResults.push({ step: i, kind: s.kind, preset: p, actionId: r.actionId, result: r });
        } else if (p === "poke") {
          const seq = buildPokeSequence({
            hand: s.hand,
            x: s.x ?? 0.5,
            y: s.y ?? 0.5,
            targetDepthMeters: s.depthMeters,
            durationMs: s.durationMs,
          });
          const r = await client.injectHandSequence(seq.tracks, { gazeFollow: seq.gazeFollow, wait: s.wait });
          stepResults.push({ step: i, kind: s.kind, preset: p, actionId: r.actionId, result: r });
        } else if (p === "pinch_drag") {
          const start = s.start ?? { x: 0.35, y: 0.55, depthMeters: 0.5 };
          const end = s.end ?? { x: 0.65, y: 0.55, depthMeters: 0.5 };
          const seq = buildPinchDragSequence({ hand: s.hand, start, end, durationMs: s.durationMs });
          const r = await client.injectHandSequence(seq.tracks, { gaze: seq.gaze, wait: s.wait });
          stepResults.push({ step: i, kind: s.kind, preset: p, actionId: r.actionId, result: r });
        } else if (p === "grab_move") {
          const start = s.start ?? { x: 0.45, y: 0.55, depthMeters: 0.45 };
          const end = s.end ?? { x: 0.65, y: 0.45, depthMeters: 0.45 };
          const seq = buildGrabMoveSequence({ hand: s.hand, start, end, durationMs: s.durationMs });
          const r = await client.injectHandSequence(seq.tracks, { gaze: seq.gaze, wait: s.wait });
          stepResults.push({ step: i, kind: s.kind, preset: p, actionId: r.actionId, result: r });
        } else if (p === "two_hand_scale") {
          const traj: HandTrajectory = {
            type: "two_hand_scale",
            center: { x: s.x ?? 0.5, y: s.y ?? 0.55 },
            startSpan: s.startSpan ?? 0.2,
            endSpan: s.endSpan ?? 0.65,
            startDepthMeters: s.depthMeters ?? 0.5,
            endDepthMeters: s.depthMeters ?? 0.5,
            durationMs: s.durationMs ?? 1200,
          };
          const r = await client.injectHandTrajectory(traj, { wait: s.wait });
          stepResults.push({ step: i, kind: s.kind, preset: p, actionId: r.actionId, result: r });
        } else if (p === "two_hand_pinch") {
          const seq = buildTwoHandSequence({
            center: { x: s.x ?? 0.5, y: s.y ?? 0.55 },
            startSpan: s.startSpan ?? 0.25,
            endSpan: s.endSpan ?? 0.55,
            depthMeters: s.depthMeters,
            durationMs: s.durationMs,
          });
          const r = await client.injectHandSequence(seq.tracks, { gaze: seq.gaze, wait: s.wait });
          stepResults.push({ step: i, kind: s.kind, preset: p, actionId: r.actionId, result: r });
        }
      } else if (s.kind === "tap") {
        const r = await client.injectGuestTap(
          {
            source: s.source ?? "eye_hand",
            hand: s.hand ?? "right",
            x: s.x ?? 0.5,
            y: s.y ?? 0.5,
            holdMs: s.holdMs,
          },
          { wait: s.wait },
        );
        stepResults.push({ step: i, kind: s.kind, actionId: r.actionId, result: r });
      } else if (s.kind === "drag") {
        if (!s.path) failValidation("replay", `step-${i}`, "drag step requires path");
        const r = await client.injectGuestDrag(
          {
            source: s.source ?? "eye_hand",
            hand: s.hand ?? "right",
            path: s.path,
            holdBeforeMoveMs: s.holdBeforeMoveMs,
            holdAfterMoveMs: s.holdAfterMoveMs,
          },
          { wait: s.wait },
        );
        stepResults.push({ step: i, kind: s.kind, actionId: r.actionId, result: r });
      } else if (s.kind === "wait") {
        await sleepMs(Math.max(1, s.ms ?? 150));
        stepResults.push({ step: i, kind: s.kind, ms: s.ms ?? 150 });
      } else if (s.kind === "release") {
        const r = await client.releaseAllSynthetic();
        stepResults.push({ step: i, kind: s.kind, result: r });
      } else if (s.kind === "screenshot") {
        if (s.filePath) fs.mkdirSync(path.dirname(s.filePath), { recursive: true });
        const r = await client.captureScreenshot({ filePath: s.filePath, force16By9: s.force16By9 });
        if (typeof r.filePath === "string") screenshots.push(r.filePath);
        stepResults.push({ step: i, kind: s.kind, result: r });
      } else {
        failValidation("replay", `step-${i}`, `unknown script step kind ${JSON.stringify((s as any).kind)}`);
      }
    }
  } finally {
    await client.releaseAllSynthetic().catch(() => undefined);
    if (recordingStarted) {
      await client.stopRecording().catch(() => undefined);
      await sleepMs(250);
      recordingFinal = await client.getRecordingState().catch(() => null);
    }
  }

  const finalState = await client.getState();
  return {
    name: script.name ?? "hand-script",
    stepsExecuted: stepResults.length,
    stepResults,
    ...(recordingFinal ? { recording: recordingFinal } : {}),
    screenshots,
    finalState,
  };
}
