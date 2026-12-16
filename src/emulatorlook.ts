import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { run, runBinary, image, fail, expandHome } from "./util.js";
import { adbExecutable } from "./adb.js";
import { observationCapturePath } from "./capturepaths.js";
import { getClient, unary } from "./grpc.js";
import { readDiscovery } from "./emulator.js";
import { dragSteps, guestToWindow, sendPointerSteps, tapSteps, type Point, type PointerStep } from "./emulatorpointer.js";
import { TestServerClient } from "./testserver.js";

/**
 * emulator_look — AIM the emulator's free camera, then capture, so an agent can VISUALLY verify a
 * WHOLE scene (not just the forward view). Cracked 2026-06-15: the emulator enters look/orbit mode
 * on a RIGHT-button mouse DRAG on the GL surface — keystrokes do nothing and a left-drag doesn't
 * rotate, but a CGEvent right-drag does (verified by vision: the room rotated to reveal new content).
 *
 * Three lanes:
 * - lane:'grpc' (default since 2026-12-05) sends PICO sendMouse opcodes over gRPC
 *   (src/emulatorpointer.ts; verified on 6.2.1 & 6.3.1 for right/middle camera orbit + PicoResetCamera).
 * - lane:'testserver' (6.3.1+) uses TCP 127.0.0.1:20178 inject_guest_tap / inject_guest_drag and
 *   getState().window.width (which works even when macOS Accessibility blocks osascript). Empirical
 *   6.3.1 finding: inject_guest_tap (source:'eye_hand', holdMs>=250) reliably clicked HandLab's
 *   SpatialUI button, whereas gRPC sendMouse tapSteps (buttons 0/1/3) did NOT fire UI_BUTTON on 6.3.1.
 * - lane:'cgevent' posts a real CGEvent drag from the qemu window's center and needs macOS Accessibility.
 */

/** THE shared adb lookup (src/adb.ts): explicit $PICO_ADB -> PATH -> the SELECTED toolchain's
 *  bundled platform-tools, identity-keyed so a replaced adb is observed without a restart. */
export function resolveAdb(): string {
  return adbExecutable();
}

// Finds the largest qemu window and posts a button-drag from its center by (dx,dy).
export const DRAG_SWIFT = `import CoreGraphics
import Foundation
let a = CommandLine.arguments            // button dx dy steps delayMs
let button = a[1]
let dx = Double(a[2])!, dy = Double(a[3])!
let steps = Int(a[4]) ?? 24
let delayMs = Double(a[5]) ?? 14
var cx = 0.0, cy = 0.0, area = 0.0
let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
if let wl = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] {
  for w in wl {
    if (w[kCGWindowOwnerName as String] as? String) == "qemu-system-aarch64" {
      let b = w[kCGWindowBounds as String] as? [String:Any] ?? [:]
      let x = (b["X"] as? Double) ?? 0, y = (b["Y"] as? Double) ?? 0
      let ww = (b["Width"] as? Double) ?? 0, hh = (b["Height"] as? Double) ?? 0
      if ww*hh > area { area = ww*hh; cx = x+ww/2; cy = y+hh/2 }
    }
  }
}
if area == 0 { print("NO_QEMU_WINDOW"); exit(1) }
let (downT,dragT,upT,mb): (CGEventType,CGEventType,CGEventType,CGMouseButton)
switch button {
case "right":  (downT,dragT,upT,mb) = (.rightMouseDown,.rightMouseDragged,.rightMouseUp,.right)
case "middle": (downT,dragT,upT,mb) = (.otherMouseDown,.otherMouseDragged,.otherMouseUp,.center)
default:       (downT,dragT,upT,mb) = (.leftMouseDown,.leftMouseDragged,.leftMouseUp,.left)
}
func post(_ t: CGEventType, _ x: Double, _ y: Double) {
  CGEvent(mouseEventSource:nil, mouseType:t, mouseCursorPosition:CGPoint(x:x,y:y), mouseButton:mb)?.post(tap:.cghidEventTap)
}
let x1=cx, y1=cy, x2=cx+dx, y2=cy+dy
CGWarpMouseCursorPosition(CGPoint(x:x1,y:y1)); usleep(60000)
post(downT,x1,y1); usleep(UInt32(delayMs*1000))
for i in 1...steps { let t=Double(i)/Double(steps); post(dragT, x1+(x2-x1)*t, y1+(y2-y1)*t); usleep(UInt32(delayMs*1000)) }
post(upT,x2,y2)
print("ok center=(\\(Int(cx)),\\(Int(cy))) drag->(\\(Int(x2)),\\(Int(y2)))")
`;

/** The emulator window's content width in logical points, read through System Events (macOS).
 *  The content widget is the "PICO Emulator - <ver>" window; its toolbars are separate windows. */
async function emulatorWindowContentWidth(qemuPid: number): Promise<number | null> {
  const r = await run("osascript", ["-e", `tell application "System Events" to get {name, size} of every window of (first process whose unix id is ${qemuPid})`], { timeoutMs: 5000 });
  if (r.code !== 0) return null;
  const parts = r.stdout.trim().split(/,\s*/);
  const n = parts.length / 3;
  if (!Number.isInteger(n) || n < 1) return null;
  let best: number | null = null;
  for (let i = 0; i < n; i++) {
    const width = Number(parts[n + 2 * i]);
    if (/^PICO Emulator\b/.test(parts[i]) && width > 0) best = width;
  }
  return best;
}

interface PointerContext {
  /** guest pixel -> window-content point (identity when no mapping was needed) */
  toWindow: (guest: Point) => Point;
  /** drag start: the window content centre when known, else a point inside any plausible window */
  start: Point;
}

async function grpcPointer(
  dev: string,
  build: (ctx: PointerContext) => PointerStep[],
  opts: { reset: boolean; windowScale?: number; needsMapping: boolean },
): Promise<{ ok: true; detail: string } | { ok: false; error: string }> {
  const c = getClient(undefined, dev);
  if ("error" in c) return { ok: false, error: c.error };
  const qemu = readDiscovery().find((d) => d.serial === dev && d.pid !== null);
  // The headless engine accepts sendMouse/sendKey and drops them, so a stubbed call can't fail on
  // its own: refuse up front when the target was launched without its window.
  if (qemu?.pid) {
    const args = await run("ps", ["-o", "args=", "-p", String(qemu.pid)], { timeoutMs: 5000 });
    if (args.code === 0 && /(^|\s)-no-window(\s|$)/.test(args.stdout)) {
      return { ok: false, error: `${dev} (qemu pid ${qemu.pid}) runs with -no-window; the emulator drops window input headless. Boot it with its window (emulator_boot headless:false) or use lane:'cgevent' on a windowed emulator.` };
    }
  }
  let width = qemu?.pid ? await emulatorWindowContentWidth(qemu.pid) : null;
  if (!width) {
    const tsState = await new TestServerClient().getState().catch(() => null);
    const tsWidth = Number((tsState?.window as Record<string, unknown> | undefined)?.width);
    if (Number.isFinite(tsWidth) && tsWidth > 0) width = tsWidth;
  }
  const notes: string[] = [];
  if (!qemu?.pid && !width) notes.push("no discovery record for this serial: window not confirmed");
  else if (!width) notes.push("window size unreadable (System Events & Test Server): window not confirmed");
  const start: Point = width ? { x: Math.round(width / 2), y: Math.round(width / 2) } : { x: 400, y: 400 };
  let toWindow: (guest: Point) => Point = (p) => p;
  let mapping = "none";
  if (opts.needsMapping) {
    if (opts.windowScale) {
      toWindow = (p) => ({ x: Math.round(p.x * opts.windowScale!), y: Math.round(p.y * opts.windowScale!) });
      mapping = `windowScale=${opts.windowScale}`;
    } else {
      const status = await unary(c.client, "getStatus", {}, c.metadata, 10_000).catch(() => null);
      const guestWidth = Number(status?.hardwareConfig?.entry?.find((e: any) => e.key === "hw.lcd.width")?.value);
      if (!width || !(guestWidth > 0)) {
        return { ok: false, error: `could not map guest pixels to the emulator window (window width ${width ?? "unknown"}, hw.lcd.width ${guestWidth || "unknown"}). Pass windowScale = window content width / guest width (811/2160 on a default 6.2.1 window).` };
      }
      toWindow = (p) => guestToWindow(p, width, guestWidth);
      mapping = `window ${width} pt / guest ${guestWidth} px`;
    }
  }
  try {
    if (opts.reset) await unary(c.client, "sendKey", { key: "PicoResetCamera", eventType: "keypress" }, c.metadata, 5000);
    const steps = build({ toWindow, start });
    const sent = await sendPointerSteps((req) => unary(c.client, "sendMouse", req, c.metadata, 5000), steps);
    const note = notes.length ? `; ${notes.join("; ")}` : "";
    return { ok: true, detail: `${opts.reset ? "PicoResetCamera, then " : ""}${sent} sendMouse steps over gRPC (mapping: ${mapping}${note})` };
  } catch (e: any) {
    return { ok: false, error: `gRPC pointer failed: ${e?.message ?? e}. Is the emulator running WITH its window (headless stubs window input)?` };
  }
}

export function registerEmulatorLookTools(server: McpServer) {
  server.registerTool(
    "emulator_look",
    {
      description:
        "AIM the emulator's free camera by a mouse-drag (or, with gesture:'tap', gaze-pinch at a point), then capture the rendered frame and return the image — so you can VISUALLY verify a whole scene, not just the forward view. lane:'grpc' (default; runtime-checked on PICO emulator 6.2.1 only — on 0.13.x lane:'cgevent' is the previously verified route) injects PICO sendMouse opcodes over gRPC: drags need no Accessibility and never move the host cursor, and were accepted with the window behind other apps (presses then raise it); tap auto-mapping reads the window size through System Events unless you pass windowScale; it refuses an emulator launched -no-window. lane:'cgevent' is the older host-mouse drag (needs Accessibility; finds the window by the 0.13 owner name). button:'right' turns the camera (a 200 px drag gave a clearly visible yaw on 6.2.1), 'middle' pans it; drags start at the window centre. dx<0 looks left, dx>0 looks right; dy pans vertically. reset:true sends PicoResetCamera first, which restores the boot pose exactly — use it for repeatable views. gesture:'tap' with at={x,y} in GUEST pixels (read off a screencap) hovers then pinches there: in eye-hand mode it selects launcher icons and SpatialUI panel items (the first tap on a newly opened panel is absorbed — repeat it); after xr_send_key picoCommand:'PicoChangeToRightController' it fires the controller trigger instead. Pairs with capture_frame (which captures without moving). The frame is saved to a run-unique RETAINED file under the observation root, never a fixed shared path a later look can overwrite; the default TARGET is unchanged (emulator-5554).",
      inputSchema: {
        dx: z.number().default(0).describe("Horizontal drag pixels (negative = look left, positive = look right). ~300 ≈ a big yaw. Ignored for gesture:'tap'."),
        dy: z.number().optional().describe("Vertical drag pixels (default 0). negative = up, positive = down."),
        button: z.enum(["right", "middle", "left"]).optional().describe("Mouse button for the drag (default 'right' — the one that orbits)."),
        steps: z.number().int().positive().optional().describe("Interpolation steps for the drag (default 24 on cgevent; ~20 px per step on grpc)."),
        serial: z.string().optional().describe("adb device serial (default emulator-5554)."),
        capture: z.boolean().optional().describe("Capture + return the frame after moving (default true)."),
        lane: z
          .enum(["grpc", "testserver", "cgevent"])
          .default("grpc")
          .describe("grpc = PICO sendMouse camera orbit/pan/reset (default); testserver = 6.3.1 Test Server inject_guest_tap / inject_guest_drag; cgevent = host-mouse drag (macOS Accessibility)."),
        gesture: z.enum(["drag", "tap"]).default("drag").describe("drag = camera orbit (grpc/cgevent) or guest swipe (testserver); tap = hover + pinch at `at` (grpc or testserver lane)."),
        at: z.object({ x: z.number(), y: z.number() }).optional().describe("Tap point in GUEST pixels (e.g. 2160x2158) or normalized [0,1] on testserver lane. Required for gesture:'tap'."),
        holdMs: z.number().int().min(20).max(2000).optional().describe("Pinch hold ms for gesture:'tap' (defaults 80 on grpc, 250 on testserver — 250ms reliably clicks 6.3.1 SpatialUI buttons)."),
        reset: z.boolean().default(false).describe("Send PicoResetCamera before the gesture (grpc or testserver lane): restores the boot pose exactly."),
        windowScale: z.number().positive().optional().describe("Window content width / guest width. Auto-read on macOS/Test Server; pass explicitly if needed (811/2160 on default window)."),
      },
    },
    async ({ dx, dy, button, steps, serial, capture, lane, gesture, at, holdMs, reset, windowScale }) => {
      const dev = serial ?? "emulator-5554";
      if (lane === "testserver") {
        if (reset && gesture === "tap") {
          return fail("reset with gesture:'tap' would tap a point read at the pre-reset pose: reset first (reset:true, dx:0), capture, then tap.");
        }
        const tsClient = new TestServerClient();
        if (reset) {
          const gc = getClient(undefined, dev);
          if (!("error" in gc)) {
            await unary(gc.client, "sendKey", { key: "PicoResetCamera", eventType: "keypress" }, gc.metadata, 5000).catch(() => undefined);
          }
        }
        let guestW = 2160;
        let guestH = 2158;
        const gcForDims = getClient(undefined, dev);
        if (!("error" in gcForDims)) {
          const st = await unary(gcForDims.client, "getStatus", {}, gcForDims.metadata, 5000).catch(() => null);
          const w = Number(st?.hardwareConfig?.entry?.find((e: any) => e.key === "hw.lcd.width")?.value);
          const h = Number(st?.hardwareConfig?.entry?.find((e: any) => e.key === "hw.lcd.height")?.value);
          if (w > 0 && h > 0) {
            guestW = w;
            guestH = h;
          }
        }
        const normX = (v: number) => Math.max(0, Math.min(1, v > 1 ? v / guestW : v));
        const normY = (v: number) => Math.max(0, Math.min(1, v > 1 ? v / guestH : v));
        if (gesture === "tap") {
          if (!at) return fail("gesture:'tap' needs at={x,y} in guest pixels (or normalized [0,1] on testserver).");
          const nx = normX(at.x);
          const ny = normY(at.y);
          const tapRes = await tsClient.injectGuestTap({
            source: "eye_hand",
            hand: "right",
            x: nx,
            y: ny,
            holdMs: holdMs ?? 250,
          });
          const detail = `TestServer inject_guest_tap at normalized (${nx.toFixed(3)}, ${ny.toFixed(3)}) holdMs=${holdMs ?? 250} (state=${tapRes.final?.state ?? "done"})`;
          if (capture === false) return { content: [{ type: "text", text: `${detail}. Call capture_frame to see.` }] };
          return captureAfter(dev, detail);
        }
        // drag on testserver lane executes inject_guest_drag around screen center (or `at` start if provided).
        const startX = at ? normX(at.x) : 0.5;
        const startY = at ? normY(at.y) : 0.5;
        const endX = normX((at ? (at.x > 1 ? at.x : at.x * guestW) : guestW / 2) + dx);
        const endY = normY((at ? (at.y > 1 ? at.y : at.y * guestH) : guestH / 2) + (dy ?? 0));
        const dragRes = await tsClient.injectGuestDrag({
          source: "eye_hand",
          hand: "right",
          path: [
            { x: startX, y: startY, atMs: 0 },
            { x: endX, y: endY, atMs: 500 },
          ],
          holdBeforeMoveMs: holdMs ?? 120,
          holdAfterMoveMs: 80,
        });
        const detail = `TestServer inject_guest_drag from (${startX.toFixed(3)},${startY.toFixed(3)}) to (${endX.toFixed(3)},${endY.toFixed(3)}) (state=${dragRes.final?.state ?? "done"})`;
        if (capture === false) return { content: [{ type: "text", text: `${detail}. Call capture_frame to see.` }] };
        return captureAfter(dev, detail);
      }
      if (lane === "grpc" || gesture === "tap" || reset) {
        if (lane === "cgevent") return fail("gesture:'tap' and reset need lane:'grpc' or lane:'testserver'.");
        if (gesture === "tap" && !at) return fail("gesture:'tap' needs at={x,y} in guest pixels.");
        // `at` is read off a capture taken at the CURRENT pose; resetting first would move the target.
        if (gesture === "tap" && reset) return fail("reset with gesture:'tap' would tap a point read at the pre-reset pose: reset first (reset:true, dx:0), capture, then tap.");
        // A left button press is a pinch: a left "drag" would select whatever sits under its start.
        if (gesture === "drag" && button === "left") return fail("button:'left' is a pinch on the PICO emulator; use gesture:'tap' (or button:'right' to turn, 'middle' to pan).");
        const moved = await grpcPointer(
          dev,
          ({ toWindow, start }) => {
            if (gesture === "tap") return tapSteps(toWindow(at!), holdMs ?? 80);
            if (dx === 0 && (dy ?? 0) === 0) return [];
            const span = Math.max(Math.abs(dx), Math.abs(dy ?? 0));
            const maxStepPx = steps ? Math.max(1, span / steps) : 20;
            return dragSteps(button ?? "right", start, dx, dy ?? 0, maxStepPx);
          },
          { reset, windowScale, needsMapping: gesture === "tap" },
        );
        if (!moved.ok) return fail(moved.error);
        if (capture === false) return { content: [{ type: "text", text: `${moved.detail}. Call capture_frame to see.` }] };
        return captureAfter(dev, moved.detail);
      }
      // focus the emulator window
      await run("osascript", ["-e", 'tell application "System Events" to set frontmost of (first process whose name contains "qemu") to true'], { timeoutMs: 5000 });
      const swiftPath = path.join(os.tmpdir(), "pico-emulator-look.swift");
      fs.writeFileSync(swiftPath, DRAG_SWIFT);
      const drag = await run("swift", [swiftPath, button ?? "right", String(dx), String(dy ?? 0), String(steps ?? 24), "14"], { timeoutMs: 30_000 });
      if (drag.code !== 0 || /NO_QEMU_WINDOW/.test(drag.stdout)) {
        return fail(`drag failed: ${drag.stdout || drag.stderr}. Is the emulator window open + the process Accessibility-trusted?`);
      }
      if (capture === false) return { content: [{ type: "text", text: `Looked (${drag.stdout.trim()}). Call capture_frame to see.` }] };
      return captureAfter(dev, `Looked (${drag.stdout.trim()})`);
    },
  );
}

async function captureAfter(dev: string, what: string) {
  await new Promise((r) => setTimeout(r, 1200)); // settle
  const adb = resolveAdb();
  const full = expandHome(observationCapturePath("emulator-look", "emulator_look.png"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const res = await runBinary(adb, ["-s", dev, "exec-out", "screencap", "-p"], { timeoutMs: 30_000 });
  if (res.code !== 0 || res.stdout.length < 1000) return fail(`screencap failed after look (code ${res.code}).`);
  fs.writeFileSync(full, res.stdout);
  const small = full.replace(/\.png$/, ".small.png");
  const sip = await run("sips", ["-Z", "1100", full, "--out", small], { timeoutMs: 20_000 });
  const b64 = fs.readFileSync(sip.code === 0 && fs.existsSync(small) ? small : full).toString("base64");
  return image(b64, `${what}, then captured (adb screencap) -> ${full}. LOOK at this and judge what the view shows. Call again with a different dx to keep sweeping.`);
}
