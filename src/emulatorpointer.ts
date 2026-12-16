/**
 * PICO emulator pointer lane over gRPC.
 *
 * The PICO emulator routes EmulatorController.sendMouse into its Qt window (the HMD / eye-hand /
 * controller simulators) instead of the guest's touch input, and reads `buttons` as an opcode, not
 * a bitmask. Runtime-checked on PICO emulator 6.2.1 ONLY (2026-12-05, frames LOOKed at; 0.13.x untested):
 *   - 7/8/9 right press/move/release turns the free camera (a 200 px drag gave a clearly visible
 *     right yaw — roughly 20-30°, eyeballed, not measured);
 *   - 4/5/6 middle pan and 13/14/15 ctrl-tilt move it too; sendKey 'w' walks it;
 *   - 0 hover then 1 press / 3 release on a launcher icon opened that app, and on a SpatialUI
 *     panel item selected it (the FIRST tap on a newly opened panel is absorbed; repeat it);
 *   - sendKey {key:'PicoResetCamera'} restores the boot pose exactly (pixel-identical frames);
 *   - sendKey {key:'PicoChangeToRightController'} switches to controller mode, after which the
 *     same 1/3 press fires the trigger at the aimed point. The source has no gRPC command back to
 *     eye mode (source-read); an emulator cold restart came back in eye-hand mode (host log).
 * x/y are logical coordinates in the emulator window's content widget, NOT guest pixels: on the
 * measured 811 pt window a 2160 px guest frame maps at 811/2160. Presses raise the emulator window.
 * The headless engine stubs every one of these calls (source-read: window-agent-headless-impl;
 * not runtime-checked). Exercised: 0, 1, 3, 4-6, 7-9, 13-15. Source-derived only: 2 (left move),
 * 10-12 (shift), 16-18 (alt).
 */

export type PointerButton = "left" | "middle" | "right";

/** Press / move / release opcodes per button (PICO window-agent mapping). */
export const POINTER_OPCODES: Readonly<Record<PointerButton, readonly [number, number, number]>> = {
  left: [1, 2, 3],
  middle: [4, 5, 6],
  right: [7, 8, 9],
};
export const HOVER_OPCODE = 0;

/** The PICO input mailbox keeps only the latest message and the HMD send is throttled to 10 ms,
 *  so every step is paced and every gesture ends with a hover so the final state is flushed. */
export const POINTER_STEP_MS = 25;

export interface PointerStep {
  x: number;
  y: number;
  buttons: number;
  delayMs: number;
}

export interface Point {
  x: number;
  y: number;
}

function finite(n: number, name: string): number {
  if (!Number.isFinite(n)) throw new Error(`${name} must be a finite number`);
  return Math.round(n);
}

/** A drag from `start` by (dx, dy) with `button`, in interpolated steps of at most `maxStepPx`. */
export function dragSteps(button: PointerButton, start: Point, dx: number, dy: number, maxStepPx = 20): PointerStep[] {
  const [down, move, up] = POINTER_OPCODES[button];
  const x0 = finite(start.x, "start.x"), y0 = finite(start.y, "start.y");
  const ddx = finite(dx, "dx"), ddy = finite(dy, "dy");
  if (!(maxStepPx > 0)) throw new Error("maxStepPx must be positive");
  const n = Math.max(1, Math.ceil(Math.max(Math.abs(ddx), Math.abs(ddy)) / maxStepPx));
  const steps: PointerStep[] = [{ x: x0, y: y0, buttons: down, delayMs: POINTER_STEP_MS }];
  for (let i = 1; i <= n; i++) {
    steps.push({ x: Math.round(x0 + (ddx * i) / n), y: Math.round(y0 + (ddy * i) / n), buttons: move, delayMs: POINTER_STEP_MS });
  }
  const end = { x: x0 + ddx, y: y0 + ddy };
  steps.push({ ...end, buttons: up, delayMs: POINTER_STEP_MS });
  steps.push({ ...end, buttons: HOVER_OPCODE, delayMs: 0 });
  return steps;
}

/** Gaze-pinch (eye-hand mode) or trigger (controller mode) at `at`: hover, press, hold, release, hover. */
export function tapSteps(at: Point, holdMs = 80): PointerStep[] {
  const x = finite(at.x, "at.x"), y = finite(at.y, "at.y");
  if (!(holdMs >= 20 && holdMs <= 2000)) throw new Error("holdMs must be within 20..2000");
  const [down, , up] = POINTER_OPCODES.left;
  return [
    { x, y, buttons: HOVER_OPCODE, delayMs: 40 },
    { x, y, buttons: down, delayMs: Math.round(holdMs) },
    { x, y, buttons: up, delayMs: 40 },
    { x, y, buttons: HOVER_OPCODE, delayMs: 0 },
  ];
}

/** Map a guest-frame pixel (as read off a screencap) to window-content logical coordinates. */
export function guestToWindow(guest: Point, windowContentWidth: number, guestWidth: number): Point {
  if (!(windowContentWidth > 0) || !(guestWidth > 0)) throw new Error("window and guest widths must be positive");
  const scale = windowContentWidth / guestWidth;
  return { x: Math.round(guest.x * scale), y: Math.round(guest.y * scale) };
}

/** PICO toolbar commands reachable through sendKey's `key` field. */
export const PICO_COMMANDS = {
  PicoResetCamera: "runtime-checked on 6.2.1: restores the boot camera pose exactly",
  PicoChangeToRightController: "runtime-checked on 6.2.1: switches to right-controller mode; the source has no gRPC command back to eye mode — an emulator cold restart came back in eye-hand mode",
  PicoChangeToLeftController: "source-derived (symmetric to the right controller), not runtime-checked; same no-way-back caveat",
} as const;
export type PicoCommand = keyof typeof PICO_COMMANDS;

/** Send PICO pointer steps over gRPC sendMouse, pacing each one. */
export async function sendPointerSteps(
  send: (req: { x: number; y: number; buttons: number; display: number }) => Promise<unknown>,
  steps: readonly PointerStep[],
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<number> {
  let sent = 0;
  for (const s of steps) {
    await send({ x: s.x, y: s.y, buttons: s.buttons, display: 0 });
    sent++;
    if (s.delayMs > 0) await sleep(s.delayMs);
  }
  return sent;
}
