import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PICO_COMMANDS, type PicoCommand } from "./emulatorpointer.js";
import { fail, image, ok, okJson } from "./util.js";
import { emulatorLibDir, pickVersion, resolveToolsRoot } from "./toolchain.js";
import { readDiscovery, type EmulatorDiscoveryRecord } from "./emulator.js";
import { IdentityCache } from "./identitycache.js";

/**
 * EXPERIMENTAL XR/gRPC layer.
 *
 * The PICO OS6 emulator (a fork of Google's Android Emulator 35.x) serves the
 * EmulatorController gRPC service on 127.0.0.1 (default port 8554) with token
 * auth published in a discovery dir. The .proto definitions ship inside the
 * user's emulator installation (<sdk>/<ver>/emulator/lib/), so we load them
 * dynamically at runtime — no PICO-owned interface definitions are vendored
 * into this repository.
 */

interface LoadedProto {
  pkgDef: protoLoader.PackageDefinition;
  controllerCtor: grpc.ServiceClientConstructor;
  protoPath: string;
}

/**
 * Task S4 — the schema cache is keyed on the SELECTED proto's bytes, not on "have I loaded one".
 *
 * The previous `if (loaded) return loaded` ran before the requested version was even looked at, so
 * the first `loadProto()` of a process pinned the schema forever: a later `loadProto("6.1")`
 * returned the 6.0 package definition it happened to load first, and a reinstalled emulator
 * payload was invisible until the server restarted. A wrong schema does not fail loudly — it
 * silently drops or misreads fields on the wire.
 *
 * The key covers the requested version label, the resolved proto path AND the content of every
 * `.proto` reachable through transitive `import` statements inside the selected library directory,
 * because those imported files define the message types the service signature is made of and can
 * change without the top-level file changing a byte.
 */
const protoCache = new IdentityCache<LoadedProto | { error: string }>();

/** Tests only: prove a cache miss. */
export function clearProtoCache(): void {
  protoCache.clear();
}

const PROTO_IMPORT = /^\s*import\s+(?:public\s+|weak\s+)?"([^"]+)"\s*;/gm;

/**
 * Every `.proto` the selected schema is built from, as `relative path -> sha256` in sorted order.
 * Bounded to `libDir` — this walks the installed emulator library, never the network and never a
 * path that escapes the directory (`includeDirs` is that directory, so nothing outside it could
 * have been resolved anyway). An import that cannot be read is recorded as `missing` rather than
 * skipped, so a deleted dependency changes the key instead of silently matching the old one.
 */
function protoSchemaMaterial(libDir: string, protoPath: string): string {
  const seen = new Map<string, string>();
  const queue = [path.basename(protoPath)];
  while (queue.length) {
    const rel = queue.shift()!;
    if (seen.has(rel)) continue;
    const abs = path.resolve(libDir, rel);
    if (path.relative(libDir, abs).startsWith("..")) {
      seen.set(rel, "outside-library");
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(abs);
    } catch {
      seen.set(rel, "missing");
      continue;
    }
    seen.set(rel, crypto.createHash("sha256").update(bytes).digest("hex"));
    const text = bytes.toString("utf8");
    PROTO_IMPORT.lastIndex = 0;
    for (let m = PROTO_IMPORT.exec(text); m; m = PROTO_IMPORT.exec(text)) queue.push(m[1]);
  }
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([rel, digest]) => `${rel}\0${digest}`).join("\n");
}

export function loadProto(toolsVersion?: string): LoadedProto | { error: string } {
  const { root } = resolveToolsRoot();
  const sel = pickVersion(root, toolsVersion, "emulator");
  if (!sel) return { error: `No emulator payload found under ${root}` };
  const libDir = emulatorLibDir(root, sel.version);
  const protoPath = path.join(libDir, "emulator_controller.proto");
  if (!fs.existsSync(protoPath)) return { error: `emulator_controller.proto not found at ${protoPath}` };
  const key = [toolsVersion ?? "", sel.version, protoPath, protoSchemaMaterial(libDir, protoPath)].join("\n");
  return protoCache.getOr(
    key,
    (): LoadedProto | { error: string } => {
      try {
        const pkgDef = protoLoader.loadSync(protoPath, {
          keepCase: true,
          longs: String,
          enums: String,
          defaults: true,
          oneofs: true,
          includeDirs: [libDir],
        });
        const pkg = grpc.loadPackageDefinition(pkgDef) as any;
        const controllerCtor = pkg?.android?.emulation?.control?.EmulatorController;
        if (!controllerCtor) return { error: "android.emulation.control.EmulatorController not found in loaded proto" };
        return { pkgDef, controllerCtor, protoPath };
      } catch (e: any) {
        return { error: `Failed to load proto: ${e.message}` };
      }
    },
    // A failed load is never published: a malformed or half-written payload that is then repaired
    // must load on the next call, without a restart.
    (result) => !("error" in result),
  );
}

export interface GrpcEndpointBinding {
  discoveryFile: string;
  discoveredSerial: string;
  qemuPid: number | null;
  address: string;
  tokenPresent: boolean;
  tokenFingerprint: string | null;
}

interface EndpointSelection {
  binding: GrpcEndpointBinding;
  token: string | null;
}

function resolveEndpointSelection(
  entries: EmulatorDiscoveryRecord[],
  serial?: string,
): EndpointSelection | { error: string } {
  const portFor = (entry: EmulatorDiscoveryRecord): number | null => {
    const raw = entry.entries["grpc.port"] ?? "";
    if (!/^[1-9]\d*$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed <= 65_535 ? parsed : null;
  };
  const wantedPortSerial = serial && /^emulator-([1-9]\d*)$/.exec(serial)?.[1];
  const claimed = serial
    ? entries.filter((entry) => entry.serial === serial || (wantedPortSerial && entry.entries["port.serial"] === wantedPortSerial))
    : entries;
  const malformed = claimed.filter((entry) => entry.serial === null || portFor(entry) === null);
  if (malformed.length) {
    return {
      error:
        `${malformed.length} discovery record(s) in the requested endpoint set have a malformed serial or gRPC port ` +
        `(${malformed.map((entry) => entry.file).join(", ")}); refusing to discard contradictory discovery state`,
    };
  }
  const valid = claimed.filter((entry) => entry.serial !== null && portFor(entry) !== null);
  const matches = serial ? valid.filter((entry) => entry.serial === serial) : valid;
  if (serial && matches.length !== 1) {
    const detail = matches.length > 1 ? `${matches.length} matching records` : "no matching record";
    return { error: `${detail} with a valid gRPC port for adb serial '${serial}'; refusing to target a guessed/default endpoint` };
  }
  if (!serial && matches.length !== 1) {
    return matches.length === 0
      ? { error: "no valid emulator gRPC discovery endpoint is published; refusing the unauthenticated default-port fallback" }
      : { error: `multiple emulator gRPC endpoints are running (${matches.map((entry) => entry.serial ?? entry.file).join(", ")}); pass an adb serial so the command cannot target the wrong emulator` };
  }
  const selected = matches[0];
  const token = selected.entries["grpc.token"] || null;
  const binding: GrpcEndpointBinding = {
    discoveryFile: selected.file,
    discoveredSerial: selected.serial!,
    qemuPid: selected.pid,
    address: `127.0.0.1:${portFor(selected)!}`,
    tokenPresent: token !== null,
    tokenFingerprint: token ? crypto.createHash("sha256").update(token).digest("hex") : null,
  };
  return { binding, token };
}

/** Resolve one discovery-published endpoint while exposing only token presence/fingerprint. */
export function resolveGrpcEndpointBinding(
  entries: EmulatorDiscoveryRecord[],
  serial?: string,
): GrpcEndpointBinding | { error: string } {
  const selected = resolveEndpointSelection(entries, serial);
  return "error" in selected ? selected : selected.binding;
}

function getEndpoint(serial?: string): { address: string; metadata: grpc.Metadata; serial: string; binding: GrpcEndpointBinding } | { error: string } {
  const selected = resolveEndpointSelection(readDiscovery(), serial);
  if ("error" in selected) return selected;
  const metadata = new grpc.Metadata();
  if (selected.token) metadata.set("authorization", `Bearer ${selected.token}`);
  return {
    address: selected.binding.address,
    metadata,
    serial: selected.binding.discoveredSerial,
    binding: selected.binding,
  };
}

export function getClient(toolsVersion?: string, serial?: string): { client: grpc.Client & Record<string, any>; metadata: grpc.Metadata; serial: string; binding: GrpcEndpointBinding } | { error: string } {
  const p = loadProto(toolsVersion);
  if ("error" in p) return p;
  const ep = getEndpoint(serial);
  if ("error" in ep) return ep;
  // Raise the receive limit: a 2160px display screenshot (PNG or RGBA) exceeds the 4 MB default.
  const client = new p.controllerCtor(ep.address, grpc.credentials.createInsecure(), {
    "grpc.max_receive_message_length": 64 * 1024 * 1024,
  }) as any;
  return { client, metadata: ep.metadata, serial: ep.serial, binding: ep.binding };
}

export function unary(client: any, method: string, request: unknown, metadata: grpc.Metadata, timeoutMs = 15_000): Promise<any> {
  return new Promise((resolve, reject) => {
    if (typeof client[method] !== "function") return reject(new Error(`RPC method not found in proto: ${method}`));
    const deadline = new Date(Date.now() + timeoutMs);
    client[method](request, metadata, { deadline }, (err: Error | null, resp: any) => (err ? reject(err) : resolve(resp)));
  });
}

/**
 * Grab one LIVE frame from streamScreenshot. Note: the unary getScreenshot RPC
 * returns a CACHED frame on this emulator build (verified: byte-identical across
 * calls and across visible state changes), so we stream and take the first frame.
 */
function firstStreamFrame(client: any, request: unknown, metadata: grpc.Metadata, timeoutMs = 20_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (typeof client.streamScreenshot !== "function") return reject(new Error("streamScreenshot RPC not found"));
    const deadline = new Date(Date.now() + timeoutMs);
    const call = client.streamScreenshot(request, metadata, { deadline });
    let done = false;
    const timer = setTimeout(() => {
      if (!done) { done = true; try { call.cancel(); } catch {} reject(new Error("streamScreenshot produced no frame")); }
    }, timeoutMs);
    call.on("data", (img: any) => {
      if (done) return;
      const bytes: Buffer = img?.image;
      if (bytes?.length) {
        done = true;
        clearTimeout(timer);
        try { call.cancel(); } catch {}
        resolve(Buffer.from(bytes));
      }
    });
    call.on("error", (e: any) => {
      // cancel() surfaces as a CANCELLED error after we already resolved — ignore.
      if (!done) { done = true; clearTimeout(timer); reject(e); }
    });
  });
}

/** Write a sequence of InputEvent messages over the client-streaming streamInputEvent RPC. */
function streamInput(client: any, events: unknown[], metadata: grpc.Metadata, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof client.streamInputEvent !== "function")
      return reject(new Error("streamInputEvent RPC not found in this emulator's proto"));
    const deadline = new Date(Date.now() + timeoutMs);
    const call = client.streamInputEvent(metadata, { deadline }, (err: Error | null) => (err ? reject(err) : resolve()));
    for (const ev of events) call.write(ev);
    call.end();
  });
}

/** Shared RECENTER primitive for xr_recenter and capture_canonical. Command delivery is testable;
 * the rendered-pose effect remains unverified on emulator 0.13.1 and is reported as such. */
export async function sendXrRecenter(
  toolsVersion?: string,
  deps: {
    getClientFn?: typeof getClient;
    streamInputFn?: (client: any, events: unknown[], metadata: any, timeoutMs?: number) => Promise<void>;
    serial?: string;
  } = {},
): Promise<{ ok: true; accepted: true; effect: "unverified" } | { ok: false; error: string }> {
  const connection = (deps.getClientFn ?? getClient)(toolsVersion, deps.serial);
  if ("error" in connection) return { ok: false, error: connection.error };
  try {
    await (deps.streamInputFn ?? streamInput)(connection.client, [{ xr_command: { action: "RECENTER" } }], connection.metadata);
    return { ok: true, accepted: true, effect: "unverified" };
  } catch (error: any) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

const versionParam = z.string().optional().describe("Toolchain version to load protos from (default: newest)");

export function registerGrpcTools(server: McpServer) {
  server.registerTool(
    "xr_grpc_describe",
    {
      description:
        "EXPERIMENTAL: Introspect the emulator's gRPC surface as loaded from the local installation's emulator_controller.proto — lists EmulatorController RPC methods and the InputEvent fields (including xr_* head-pose events). Use this to debug field-name mismatches.",
      inputSchema: { toolsVersion: versionParam },
    },
    async ({ toolsVersion }) => {
      const p = loadProto(toolsVersion);
      if ("error" in p) return fail(p.error);
      const svc = p.pkgDef["android.emulation.control.EmulatorController"] as protoLoader.ServiceDefinition | undefined;
      const methods = svc ? Object.keys(svc) : [];
      const describeMsg = (name: string) => {
        const t = p.pkgDef[name] as any;
        return t?.type?.field?.map((f: any) => `${f.name}: ${f.typeName || f.type}`) ?? [];
      };
      return okJson({
        protoPath: p.protoPath,
        methods,
        InputEvent: describeMsg("android.emulation.control.InputEvent"),
        XrOptions: describeMsg("android.emulation.control.XrOptions"),
        XrCommand: describeMsg("android.emulation.control.XrCommand"),
        discovery: readDiscovery().map((d) => ({ file: d.file, keys: Object.keys(d.entries) })),
      });
    },
  );

  server.registerTool(
    "xr_grpc_status",
    {
      description: "EXPERIMENTAL: Call EmulatorController.getStatus over gRPC (verifies the control channel + auth works).",
      inputSchema: { toolsVersion: versionParam },
    },
    async ({ toolsVersion }) => {
      const c = getClient(toolsVersion);
      if ("error" in c) return fail(c.error);
      try {
        const resp = await unary(c.client, "getStatus", {}, c.metadata);
        return okJson(resp);
      } catch (e: any) {
        return fail(`getStatus failed: ${e.message}\nIs the emulator running with gRPC enabled? (emulator_boot uses -grpc-use-token)`);
      }
    },
  );

  server.registerTool(
    "xr_screenshot",
    {
      description:
        "Capture a LIVE screenshot of emulator display 0 via gRPC streamScreenshot (works headless; the unary getScreenshot is CACHED on this build so we stream one frame). On PICO emulator 6.2.1 this returns ALL-BLACK frames (the host logs 'Readback snipping is not supported for Vulkan ColorBuffers'; checked 2026-12-05) — use adb screencap (capture_frame / pico_look) there. This is the same guest-display class as adb screencap: measured runs often produced stable forward pixels, but immersive-route behavior varied. LOOK at the result; a black/absent app view is inconclusive until checked through an alternate host-window path. Pair with inspect_bundle + runtime logs for structural checks.",
      inputSchema: { toolsVersion: versionParam },
    },
    async ({ toolsVersion }) => {
      const c = getClient(toolsVersion);
      if ("error" in c) return fail(c.error);
      try {
        const bytes = await firstStreamFrame(c.client, { format: "PNG" }, c.metadata, 20_000);
        return image(bytes.toString("base64"), `gRPC live screenshot (${bytes.length} bytes, display 0)`);
      } catch (e: any) {
        return fail(`streamScreenshot failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    "xr_set_head_pose",
    {
      description:
        "EXPERIMENTAL (GATED — see xr_input_status): Inject 6DOF head pose via gRPC streamInputEvent (xr_head_rotation_event radians, xr_head_movement_event meters). The events are accepted, but on emulator 0.13.1 they do NOT move the rendered view: head/camera control is gated behind the GUI's WASD camera mode (virtualscene WASDInputHandler), which has no gRPC/console/keyboard entry point. Kept for forward-compat; verify any effect — do not assume it works.",
      inputSchema: {
        rotation: z
          .object({ x: z.number(), y: z.number(), z: z.number() })
          .optional()
          .describe("Head rotation in RADIANS, RELATIVE to current orientation (pitch/yaw/roll as x/y/z)"),
        movement: z
          .object({ x: z.number(), y: z.number(), z: z.number() })
          .optional()
          .describe("Head translation in meters"),
        toolsVersion: versionParam,
      },
    },
    async ({ rotation, movement, toolsVersion }) => {
      if (!rotation && !movement) return fail("Provide rotation and/or movement");
      const c = getClient(toolsVersion);
      if ("error" in c) return fail(c.error);
      const events: any[] = [];
      if (rotation) events.push({ xr_head_rotation_event: rotation });
      if (movement) events.push({ xr_head_movement_event: movement });
      try {
        await streamInput(c.client, events, c.metadata);
        return ok(`Sent ${events.length} XR head-pose event(s) (accepted by emulator; may NOT move the view — see xr_input_status): ${JSON.stringify(events)}`);
      } catch (e: any) {
        return fail(`streamInputEvent failed: ${e.message}\nTip: run xr_grpc_describe to check exact field names in this emulator build.`);
      }
    },
  );

  server.registerTool(
    "xr_input_status",
    {
      description:
        "Report what XR input IS and IS NOT drivable programmatically on the PICO emulator, based on this project's empirical testing. Call this before attempting head-pose/controller automation so you don't build on an unsupported path.",
      inputSchema: {},
    },
    async () => {
      const p = loadProto();
      const methods = "error" in p ? [] : Object.keys((p.pkgDef["android.emulation.control.EmulatorController"] as any) ?? {});
      return okJson({
        works: {
          screenshots: "streamScreenshot (live) — but ALL-BLACK on PICO 6.2.1 (Vulkan readback unsupported); adb screencap is the working route there",
          sensors: "setSensor / setPhysicalModel (accelerometer/gyro/etc.)",
          keys_touch: "sendKey / sendTouch / sendMouse (drive 2D UI and keyboard-mapped controller buttons). CORRECTION 2026-08-31: a locked-console W/S round trip established focus independence for the exact-bound gRPC key lane; A/D/Q/E share that endpoint-bound lane, while each rendered effect still requires a settled LOOK.",
          pointer_grpc: "CORRECTION 2026-12-05 (PICO 6.2.1, frames LOOKed at): sendMouse `buttons` is a PICO OPCODE routed into the emulator window, not a bitmask — 7/8/9 right drag turns the camera, 4/5/6 middle pans, 0 hovers, 1/3 press/release gaze-pinches (opened a launcher app and selected SpatialUI panel items). Whether the earlier 0.13.1 'sendMouse does NOT rotate' result came from sending a bitmask (2 = left move as an opcode) is untested. Use emulator_look (lane:'grpc', gesture:'drag'|'tap'). Needs the windowed emulator.",
          camera_home: "xr_send_key picoCommand:'PicoResetCamera' (or emulator_look reset:true) restores the boot camera pose exactly — pixel-identical frames after walk+pan+tilt on 6.2.1 & 6.3.1.",
          hands_and_pointer_631: "On PICO 6.3.1 (Test Server TCP 20178, emulator_hands / emulator_look lane:'testserver'), inject_hand_sequence / inject_hand_trajectory drive synthetic 26-joint OpenXR hands + gaze, and inject_guest_tap (source:'eye_hand', holdMs>=250) reliably clicks SpatialUI buttons — whereas 5 Dec gRPC sendMouse tapSteps (buttons 0/1/3) did NOT fire UI_BUTTON on 6.3.1 and osascript is Accessibility-gated (-1728). Keep lane:'grpc' for camera orbit/pan (buttons 7/8/9, 4/5/6) + PicoResetCamera.",
          controller: "xr_send_key picoCommand:'PicoChangeToRightController' then emulator_look gesture:'tap' fires the trigger at the aimed point (6.2.1). Sticky: no gRPC way back to eye mode; a relaunch resets it.",
          video: "emulator_console 'screenrecord start --time-limit N --fps N <ABSOLUTE host path>.mp4' records the composited XR view host-side (H.264, 2160x2158 on 6.2.1).",
          xr_options: "setXrOptions / getXrOptions (passthrough coefficient, environment)",
          recenter: "xr_command RECENTER (accepted; effect unverified)",
        },
        gated_or_unavailable: {
          head_pose: "xr_head_rotation/movement accepted but NOT applied to the rendered view on 0.13.1 (re-tested 2026-08-08: one apparent success was actually the glide-tail of a preceding sendKey W-hold; controlled retests with settle-watching all no-op'd)",
          controller_6dof_pose: "no per-controller 6DOF pose RPC exists; controllers are keyboard-mapped (see controller_map/controller_press)",
          hand_skeleton: "MediaPipe webcam pipeline runs in the GUI process; no injection API",
        },
        works_headless: {
          immersive_3d_capture: "adb exec-out screencap (capture_frame / capture_canonical) often returned stable forward pixels in measured runs, but not for every immersive route/boot; LOOK at it, and treat black/absent content as inconclusive until an alternate host-window capture is LOOKed at (the GUI free-cam can drift)",
          menu_clicks: "the mouse bridge (setup_mouse_bridge) delivers real clicks on the in-world GameMenu; broadcast DEBUG_CMD drives interactions headlessly",
        },
        recommendation:
          "For automated scene/app verification on 6.2.1, emulator_look lane:'grpc' with reset:true gives repeatable views (exact home pose, then a right-drag yaw); capture_orbit / capture_multiview still use the CGEvent look lane. capture_frame is the no-move capture. A single forward view cannot verify a 3D layout. Direct head-pose injection remains unavailable.",
        rpcMethodCount: methods.length,
      });
    },
  );

  server.registerTool(
    "xr_recenter",
    {
      description: "EXPERIMENTAL: Send the XR RECENTER command via gRPC streamInputEvent (xr_command).",
      inputSchema: { toolsVersion: versionParam },
    },
    async ({ toolsVersion }) => {
      const result = await sendXrRecenter(toolsVersion);
      return result.ok
        ? ok("RECENTER command accepted; rendered-pose effect remains unverified on this emulator build")
        : fail(`xr_command failed: ${result.error}\nTip: run xr_grpc_describe to check the XrCommand field shape.`);
    },
  );

  server.registerTool(
    "xr_set_options",
    {
      description:
        "EXPERIMENTAL: Set XR options via gRPC setXrOptions — virtual environment and/or passthrough coefficient (0..1).",
      inputSchema: {
        environment: z.string().optional().describe("e.g. LIVING_ROOM_DAY, LIVING_ROOM_NIGHT"),
        passthroughCoefficient: z.number().min(0).max(1).optional(),
        toolsVersion: versionParam,
      },
    },
    async ({ environment, passthroughCoefficient, toolsVersion }) => {
      const c = getClient(toolsVersion);
      if ("error" in c) return fail(c.error);
      const req: any = {};
      if (environment) req.environment = environment;
      if (passthroughCoefficient != null) req.passthrough_coefficient = passthroughCoefficient;
      try {
        const resp = await unary(c.client, "setXrOptions", req, c.metadata);
        return okJson({ sent: req, response: resp });
      } catch (e: any) {
        return fail(`setXrOptions failed: ${e.message}`);
      }
    },
  );

  server.registerTool(
    "xr_send_key",
    {
      description:
        "EXPERIMENTAL: Send a keyboard event via gRPC sendKey. On the PICO emulator, keys map to XR controller buttons per ~/.pico/avd/<AVD>.avd/controller_settings.ini (e.g. left controller: Q=trigger, WASD=joystick dirs, E=grip; right: U=trigger, IJKL, O=grip, Space=A). picoCommand sends a PICO toolbar command in sendKey's `key` field instead: " +
        Object.entries(PICO_COMMANDS).map(([k, v]) => `${k} (${v})`).join("; ") +
        ". Needs the windowed emulator (headless stubs these).",
      inputSchema: {
        key: z.string().optional().describe("Key string, e.g. 'q', 'w', ' ' — sent as a press+release"),
        picoCommand: z.enum(Object.keys(PICO_COMMANDS) as [PicoCommand, ...PicoCommand[]]).optional().describe("PICO toolbar command, sent as sendKey {key}; overrides `key`."),
        eventType: z.enum(["keypress", "keydown", "keyup"]).default("keypress"),
        toolsVersion: versionParam,
      },
    },
    async ({ key, picoCommand, eventType, toolsVersion }) => {
      if (!picoCommand && key === undefined) return fail("Provide key or picoCommand");
      const c = getClient(toolsVersion);
      if ("error" in c) return fail(c.error);
      try {
        if (picoCommand) {
          await unary(c.client, "sendKey", { eventType: "keypress", key: picoCommand }, c.metadata);
          return ok(`sendKey ok: PICO command ${picoCommand} — ${PICO_COMMANDS[picoCommand]}. LOOK at a fresh capture to confirm the effect.`);
        }
        await unary(c.client, "sendKey", { eventType, text: key }, c.metadata);
        return ok(`sendKey ok: ${eventType} '${key}'`);
      } catch (e: any) {
        return fail(`sendKey failed: ${e.message}`);
      }
    },
  );
}
