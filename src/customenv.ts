import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { observationCapturePath } from "./capturepaths.js";
import { dragSteps, sendPointerSteps } from "./emulatorpointer.js";
import { getClient, unary } from "./grpc.js";
import {
  BUILTIN_SCENES,
  CUSTOM_SCENE_EXTENSIONS,
  TestServerClient,
  type BuiltinScene,
} from "./testserver.js";
import { expandHome, fail, image, okJson, run } from "./util.js";
import {
  MARBLE_MODELS,
  WorldLabsClient,
  extractPanoUrl,
  extractWorldId,
  type MarbleModel,
} from "./worldlabsclient.js";

export const ENV_ACTIONS = ["status", "credits", "list_worlds", "apply", "restore"] as const;
export type CustomEnvAction = (typeof ENV_ACTIONS)[number];

export const VIEW_DIRECTIONS = ["forward", "left", "right", "behind", "up", "down"] as const;
export type ViewDirection = (typeof VIEW_DIRECTIONS)[number];

export interface SavedSceneState {
  savedAt: string;
  previousScene: BuiltinScene;
  lastAppliedImagePath?: string;
  lastWorldId?: string;
  lastOperationId?: string;
}

export function defaultSceneStatePath(): string {
  return path.join(os.homedir(), ".pico-mcp", "emulator-scene-state.json");
}

export function defaultPanoCacheDir(): string {
  return path.join(os.homedir(), ".pico-mcp", "marble-panos");
}

function loadSavedSceneState(statePath: string): SavedSceneState | null {
  try {
    if (!fs.existsSync(statePath)) return null;
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<SavedSceneState>;
    if (
      typeof raw.previousScene === "string" &&
      (BUILTIN_SCENES as readonly string[]).includes(raw.previousScene)
    ) {
      return raw as SavedSceneState;
    }
    return null;
  } catch {
    return null;
  }
}

function saveSceneState(statePath: string, state: SavedSceneState): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
}

export const customEnvSchema = {
  action: z
    .enum(ENV_ACTIONS)
    .describe(
      "status = query emulator scene state & saved restore target; credits = check World Labs credit balance; list_worlds = list existing World Labs Marble worlds; apply = apply a local imagePath, existing worldId (0 spend), or generate a new Marble world from prompt/imageUrl and set emulator custom environment; restore = restore previous built-in scene (e.g. livingroom_day).",
    ),
  imagePath: z.string().optional().describe("Local panorama path (.png/.jpg/.jpeg/.hdr/.exr) for apply."),
  worldId: z.string().optional().describe("Existing World Labs Marble world ID to download pano_url from (0 credit spend)."),
  prompt: z.string().optional().describe("Text prompt to generate a new Marble world for apply (spends credits)."),
  imageUrl: z.string().optional().describe("Reference image URL for Marble image-to-world generation."),
  isPano: z.boolean().optional().describe("Set true if imageUrl is already a panorama."),
  model: z.enum(MARBLE_MODELS).optional().describe("Marble model when generating (default marble-1.1)."),
  displayName: z.string().optional().describe("Display name for generated Marble world."),
  seed: z.number().int().optional().describe("Optional deterministic seed for Marble generation."),
  maxCreditBudget: z
    .number()
    .nonnegative()
    .optional()
    .describe("Safety credit budget cap enforced against creditsBefore and post-generation spend."),
  outputDir: z.string().optional().describe("Directory for downloaded Marble panoramas and screenshots."),
  scene: z
    .enum(BUILTIN_SCENES)
    .optional()
    .describe("Explicit built-in scene for restore (defaults to saved previousScene or livingroom_day)."),
  host: z.string().optional().describe("Test Server host (default 127.0.0.1)."),
  port: z.number().int().positive().optional().describe("Test Server TCP port (default 20178)."),
  serial: z.string().optional().describe("Emulator adb serial for gRPC multi-direction look captures (default emulator-5554)."),
  capture: z.boolean().optional().describe("Capture screenshot(s) after apply/restore (default false unless requested)."),
  captureViews: z
    .array(z.enum(VIEW_DIRECTIONS))
    .optional()
    .describe("Directions to orbit & capture after apply (requires windowed gRPC emulator). Default ['forward'] when capture=true."),
  resetCamera: z.boolean().optional().describe("Send PicoResetCamera over gRPC after restore (default true if gRPC available)."),
  settleMs: z.number().int().min(0).max(10_000).optional().describe("Wait ms after scene fade before capturing (default 1500ms)."),
  force16By9: z.boolean().optional().describe("Screenshot crop mode (default false = full square FOV)."),
  pageSize: z.number().int().min(1).max(100).optional().describe("Page size for list_worlds."),
  worldLabsBaseUrl: z.string().optional().describe("Optional Marble API v1 base URL override (primarily for testing)."),
};

export interface CustomEnvDeps {
  createTestClient?: (opts: { host?: string; port?: number }) => TestServerClient;
  createWorldLabsClient?: (opts?: { baseUrl?: string }) => WorldLabsClient;
  orbitAndReset?: (serial: string, direction: ViewDirection | "reset") => Promise<boolean>;
  sceneStatePath?: string;
}

async function defaultOrbitOrReset(serial: string, action: ViewDirection | "reset"): Promise<boolean> {
  const gc = getClient(undefined, serial);
  if ("error" in gc) return false;
  // PicoResetCamera triggers a brief black fade-in on Emulator 6.3.1 (>350ms; settled by ~1500ms).
  // Wait the full 1500ms before capturing forward/reset directly; orbit adds its own ~900ms drag+settle.
  const reset = async (waitMs: number) => {
    await unary(gc.client, "sendKey", { key: "PicoResetCamera", eventType: "keypress" }, gc.metadata, 5000);
    await new Promise((r) => setTimeout(r, waitMs));
  };
  const orbit = async (dx: number, dy: number) => {
    const steps = dragSteps("right", { x: 405, y: 405 }, dx, dy, 20);
    await sendPointerSteps((req) => unary(gc.client, "sendMouse", req, gc.metadata, 5000), steps);
    await new Promise((r) => setTimeout(r, 400));
  };
  if (action === "reset" || action === "forward") {
    await reset(1500);
    return true;
  }
  await reset(500);
  if (action === "left") await orbit(-260, 0);
  else if (action === "right") await orbit(260, 0);
  else if (action === "behind") {
    await orbit(260, 0);
    await orbit(260, 0);
    await orbit(260, 0);
  } else if (action === "up") await orbit(0, -160);
  else if (action === "down") await orbit(0, 160);
  return true;
}

async function encodePngBase64(filePath: string): Promise<string> {
  const small = filePath.replace(/\.png$/i, ".small.png");
  const sip = await run("sips", ["-Z", "1100", filePath, "--out", small], { timeoutMs: 20_000 });
  const buf = fs.readFileSync(sip.code === 0 && fs.existsSync(small) ? small : filePath);
  return buf.toString("base64");
}

export async function executeCustomEnvAction(
  args: {
    action: CustomEnvAction;
    imagePath?: string;
    worldId?: string;
    prompt?: string;
    imageUrl?: string;
    isPano?: boolean;
    model?: MarbleModel;
    displayName?: string;
    seed?: number;
    maxCreditBudget?: number;
    outputDir?: string;
    scene?: BuiltinScene;
    host?: string;
    port?: number;
    serial?: string;
    capture?: boolean;
    captureViews?: ViewDirection[];
    resetCamera?: boolean;
    settleMs?: number;
    force16By9?: boolean;
    pageSize?: number;
    worldLabsBaseUrl?: string;
  },
  deps: CustomEnvDeps = {},
) {
  const testClient = (deps.createTestClient ?? ((opts) => new TestServerClient(opts)))({
    host: args.host,
    port: args.port,
  });
  const wl = (deps.createWorldLabsClient ?? ((opts) => new WorldLabsClient(opts)))(
    args.worldLabsBaseUrl ? { baseUrl: args.worldLabsBaseUrl } : undefined,
  );
  const orbitOrReset = deps.orbitAndReset ?? defaultOrbitOrReset;
  const statePath = deps.sceneStatePath ?? defaultSceneStatePath();
  const serial = args.serial ?? "emulator-5554";
  const settleMs = args.settleMs ?? 1_500;
  const force16By9 = args.force16By9 ?? false;

  try {
    switch (args.action) {
      case "status": {
        const scene = await testClient.getScene();
        const saved = loadSavedSceneState(statePath);
        return okJson({ action: "status", scene, savedRestoreState: saved });
      }

      case "credits": {
        const credits = await wl.getCredits();
        return okJson({ action: "credits", remainingCredits: credits.remainingCredits, raw: credits.raw });
      }

      case "list_worlds": {
        const res = await wl.listWorlds({ pageSize: args.pageSize ?? 20 });
        return okJson({
          action: "list_worlds",
          count: res.worlds.length,
          worlds: res.worlds.map((w) => ({
            worldId: w.world_id ?? w.id,
            displayName: w.display_name,
            model: w.model,
            panoUrl: extractPanoUrl(w),
          })),
          nextPageToken: res.nextPageToken,
        });
      }

      case "apply": {
        const sourcesProvided = [Boolean(args.imagePath), Boolean(args.worldId), Boolean(args.prompt || args.imageUrl)]
          .filter(Boolean)
          .length;
        if (sourcesProvided === 0) {
          return fail("apply requires one of imagePath, worldId, or prompt/imageUrl.");
        }
        if (sourcesProvided > 1) {
          return fail("apply accepts only one source: pass imagePath OR worldId OR prompt/imageUrl.");
        }

        const panoDir = path.resolve(expandHome(args.outputDir ?? defaultPanoCacheDir()));
        let resolvedImagePath: string;
        let worldIdUsed: string | undefined;
        let operationId: string | undefined;
        let panoUrl: string | undefined;
        let creditsBefore: number | undefined;
        let creditsAfter: number | undefined;
        let creditsSpent: number | undefined;

        if (args.imagePath) {
          const abs = path.resolve(expandHome(args.imagePath));
          if (!fs.existsSync(abs)) {
            return fail(`Custom scene imagePath does not exist: ${abs}`);
          }
          const ext = path.extname(abs).toLowerCase();
          if (!CUSTOM_SCENE_EXTENSIONS.has(ext)) {
            return fail(
              `Unsupported custom scene image extension '${ext}'. Supported: ${[...CUSTOM_SCENE_EXTENSIONS].join(", ")}`,
            );
          }
          resolvedImagePath = abs;
        } else if (args.worldId) {
          const c0 = await wl.getCredits().catch(() => null);
          creditsBefore = c0?.remainingCredits;
          const world = await wl.getWorld(args.worldId);
          worldIdUsed = extractWorldId(world);
          const url = extractPanoUrl(world);
          if (!url) {
            return fail(`Marble world '${worldIdUsed}' has no assets.imagery.pano_url.`);
          }
          panoUrl = url;
          const dl = await wl.downloadPano(url, path.join(panoDir, `${worldIdUsed}-pano.png`));
          resolvedImagePath = dl.filePath;
          const c1 = await wl.getCredits().catch(() => null);
          creditsAfter = c1?.remainingCredits;
          creditsSpent =
            creditsBefore !== undefined && creditsAfter !== undefined ? creditsBefore - creditsAfter : 0;
        } else {
          const before = await wl.getCredits();
          creditsBefore = before.remainingCredits;
          if (args.maxCreditBudget !== undefined && args.maxCreditBudget <= 0) {
            return fail(`Generation blocked: maxCreditBudget (${args.maxCreditBudget}) must be positive.`);
          }
          if (creditsBefore <= 0) {
            return fail(`Generation blocked: insufficient World Labs credits (${creditsBefore}).`);
          }
          const gen = await wl.generateWorld({
            prompt: args.prompt,
            imageUrl: args.imageUrl,
            isPano: args.isPano,
            model: args.model ?? "marble-1.1",
            displayName: args.displayName,
            seed: args.seed,
          });
          operationId = gen.operationId;
          const done = await wl.pollOperation(operationId);
          worldIdUsed = done.worldId;
          const world = await wl.getWorld(worldIdUsed);
          const url = extractPanoUrl(world);
          if (!url) {
            return fail(`Generated Marble world '${worldIdUsed}' completed without assets.imagery.pano_url.`);
          }
          panoUrl = url;
          const dl = await wl.downloadPano(url, path.join(panoDir, `${worldIdUsed}-pano.png`));
          resolvedImagePath = dl.filePath;
          const after = await wl.getCredits();
          creditsAfter = after.remainingCredits;
          creditsSpent = creditsBefore - creditsAfter;
          if (args.maxCreditBudget !== undefined && creditsSpent > args.maxCreditBudget) {
            return fail(
              `Generation spent ${creditsSpent} credits, exceeding maxCreditBudget (${args.maxCreditBudget}). Pano downloaded to ${resolvedImagePath}; refusing to apply.`,
            );
          }
        }

        // Record the pre-custom built-in scene so restore always returns to a clean named scene.
        const prior = await testClient.getScene();
        const priorSceneObj = (prior.scene as Record<string, unknown> | undefined) ?? prior;
        const priorName = priorSceneObj.currentName as string | undefined;
        const existingSaved = loadSavedSceneState(statePath);
        const previousBuiltin: BuiltinScene =
          priorName && priorName !== "custom" && (BUILTIN_SCENES as readonly string[]).includes(priorName)
            ? (priorName as BuiltinScene)
            : existingSaved?.previousScene ?? "livingroom_day";

        saveSceneState(statePath, {
          savedAt: new Date().toISOString(),
          previousScene: previousBuiltin,
          lastAppliedImagePath: resolvedImagePath,
          ...(worldIdUsed ? { lastWorldId: worldIdUsed } : {}),
          ...(operationId ? { lastOperationId: operationId } : {}),
        });

        const applied = await testClient.setCustomSceneAndWait(resolvedImagePath);
        if (settleMs > 0) {
          await new Promise((r) => setTimeout(r, settleMs));
        }

        const captures: Array<{ direction: ViewDirection; filePath: string }> = [];
        let firstCaptureB64: string | null = null;
        if (args.capture) {
          const views: ViewDirection[] = args.captureViews?.length ? args.captureViews : ["forward"];
          for (const dir of views) {
            await orbitOrReset(serial, dir);
            const out =
              args.outputDir
                ? path.join(panoDir, `view-${dir}-${Date.now()}.png`)
                : observationCapturePath("emulator-look", `custom-env-${dir}.png`);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            await testClient.captureScreenshot({ filePath: out, force16By9 });
            captures.push({ direction: dir, filePath: out });
            if (!firstCaptureB64 && fs.existsSync(out)) {
              firstCaptureB64 = await encodePngBase64(out);
            }
          }
          await orbitOrReset(serial, "reset");
        }

        const payload = {
          action: "apply",
          imagePath: resolvedImagePath,
          ...(worldIdUsed ? { worldId: worldIdUsed } : {}),
          ...(operationId ? { operationId } : {}),
          ...(panoUrl ? { panoUrl } : {}),
          ...(creditsBefore !== undefined ? { creditsBefore, creditsAfter, creditsSpent } : {}),
          previousScene: previousBuiltin,
          stateFile: statePath,
          scene: applied.scene,
          captures,
          restoreCommand: { action: "restore", scene: previousBuiltin },
          visualVerificationRequired: true,
          note: captures.length
            ? `Custom environment active. Inspect captured PNGs before claiming success, then restore '${previousBuiltin}' when done.`
            : `Custom environment active. Capture/LOOK to visually verify, then call {action:'restore'} to restore '${previousBuiltin}'.`,
        };
        if (firstCaptureB64) {
          return image(firstCaptureB64, JSON.stringify(payload, null, 2));
        }
        return okJson(payload);
      }

      case "restore": {
        const saved = loadSavedSceneState(statePath);
        const target: BuiltinScene = args.scene ?? saved?.previousScene ?? "livingroom_day";
        const restored = await testClient.setBuiltinScene(target);
        if (args.resetCamera !== false) {
          await orbitOrReset(serial, "reset").catch(() => false);
        }
        if (settleMs > 0) {
          await new Promise((r) => setTimeout(r, settleMs));
        }
        let capturePath: string | undefined;
        let b64: string | null = null;
        if (args.capture) {
          capturePath = observationCapturePath("emulator-look", `restored-${target}.png`);
          fs.mkdirSync(path.dirname(capturePath), { recursive: true });
          await testClient.captureScreenshot({ filePath: capturePath, force16By9 });
          if (fs.existsSync(capturePath)) {
            b64 = await encodePngBase64(capturePath);
          }
        }
        const payload = {
          action: "restore",
          restoredScene: target,
          state: restored,
          ...(capturePath ? { capturePath } : {}),
          previousSavedState: saved,
        };
        if (b64) {
          return image(b64, JSON.stringify(payload, null, 2));
        }
        return okJson(payload);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fail(`emulator_custom_environment failed (${args.action}): ${msg}`);
  }
}

export function registerCustomEnvTools(server: McpServer) {
  server.registerTool(
    "emulator_custom_environment",
    {
      description:
        "Manage custom 360° emulator environments on PICO 6.3.1: check World Labs credits, list/download existing Marble world panos (0 spend), generate new Marble worlds from text/image prompts with credit logging & budget caps, apply panoramas via Test Server set_scene {scene:'custom', imagePath}, optionally orbit/capture verification views, and restore the prior built-in scene.",
      inputSchema: customEnvSchema,
    },
    async (args) => executeCustomEnvAction(args),
  );
}
