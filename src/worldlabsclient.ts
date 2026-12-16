import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const WORLDLABS_DEFAULT_BASE_URL = "https://api.worldlabs.ai/marble/v1";
export const MARBLE_MODELS = [
  "marble-1.1",
  "marble-1.1-plus",
  "marble-1.0",
  "marble-1.0-draft",
] as const;
export type MarbleModel = (typeof MARBLE_MODELS)[number];

export interface WorldLabsClientOptions {
  /** Override base URL (e.g. local hermetic HTTP fixture in unit tests). */
  baseUrl?: string;
  /** Explicit API key; defaults to process.env.WLT_API_KEY (never logged or returned). */
  apiKey?: string;
  /** Override CLI binary path (defaults to ~/.local/bin/gnomin-tools). */
  cliPath?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface MarbleWorld {
  world_id?: string;
  id?: string;
  display_name?: string;
  model?: string;
  assets?: {
    imagery?: { pano_url?: string };
    thumbnail_url?: string;
    caption?: string;
    splats?: Record<string, unknown>;
    mesh?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

export interface GenerateWorldInput {
  prompt?: string;
  displayName?: string;
  model?: MarbleModel;
  imageUrl?: string;
  isPano?: boolean;
  seed?: number;
  rawBody?: Record<string, unknown>;
}

export class WorldLabsError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(message: string, opts: { code?: string; status?: number } = {}) {
    super(message);
    this.name = "WorldLabsError";
    this.code = opts.code ?? "worldlabs_error";
    this.status = opts.status;
  }
}

export function defaultGnominToolsPath(): string {
  return path.join(os.homedir(), ".local", "bin", "gnomin-tools");
}

export function extractWorldId(world: Record<string, unknown>): string {
  const id = world.world_id ?? world.id;
  if (typeof id === "string" && id.trim()) return id.trim();
  throw new WorldLabsError("World response did not contain world_id or id", { code: "invalid_response" });
}

export function extractPanoUrl(world: Record<string, unknown>): string | null {
  const assets = world.assets as Record<string, unknown> | undefined;
  const imagery = assets?.imagery as Record<string, unknown> | undefined;
  const pano = imagery?.pano_url;
  return typeof pano === "string" && pano.trim().length > 0 ? pano.trim() : null;
}

export function buildGenerateBody(input: GenerateWorldInput): Record<string, unknown> {
  if (input.rawBody) return input.rawBody;
  const model = input.model ?? "marble-1.1";
  let worldPrompt: Record<string, unknown>;
  if (input.imageUrl) {
    worldPrompt = {
      type: "image",
      image_prompt: {
        source: "uri",
        uri: input.imageUrl,
        ...(input.isPano !== undefined ? { is_pano: input.isPano } : {}),
      },
      ...(input.prompt ? { text_prompt: input.prompt } : {}),
    };
  } else if (input.prompt && input.prompt.trim()) {
    worldPrompt = {
      type: "text",
      text_prompt: input.prompt.trim(),
    };
  } else {
    throw new WorldLabsError("generateWorld requires prompt or imageUrl", { code: "validation" });
  }
  return {
    ...(input.displayName ? { display_name: input.displayName } : {}),
    model,
    world_prompt: worldPrompt,
    ...(input.seed !== undefined ? { seed: input.seed } : {}),
  };
}

/**
 * World Labs Marble Public API v1 client with direct WLT-Api-Key HTTP support
 * and a portable ~/.local/bin/gnomin-tools CLI fallback when WLT_API_KEY is unset.
 */
export class WorldLabsClient {
  private readonly baseUrl?: string;
  private readonly apiKey?: string;
  private readonly cliPath: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(opts: WorldLabsClientOptions = {}) {
    this.baseUrl = opts.baseUrl ? opts.baseUrl.replace(/\/+$/, "") : undefined;
    const envKey = process.env.WLT_API_KEY?.trim();
    this.apiKey = opts.apiKey?.trim() || envKey || undefined;
    this.cliPath = opts.cliPath ?? defaultGnominToolsPath();
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 3_000;
  }

  /** True HTTP transport is used when WLT_API_KEY or a custom baseUrl (e.g. fixture) is configured. */
  private useHttp(): boolean {
    return Boolean(this.baseUrl || this.apiKey);
  }

  private resolveHttpBase(): string {
    return this.baseUrl ?? WORLDLABS_DEFAULT_BASE_URL;
  }

  private async httpJson(
    method: "GET" | "POST" | "DELETE",
    routePath: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const url = `${this.resolveHttpBase()}${routePath}`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.apiKey) headers["WLT-Api-Key"] = this.apiKey;
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await resp.text();
      let parsed: Record<string, unknown> = {};
      if (text.trim()) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          throw new WorldLabsError(
            `World Labs API returned non-JSON (HTTP ${resp.status})`,
            { code: "invalid_response", status: resp.status },
          );
        }
      }
      if (!resp.ok) {
        const msg =
          typeof parsed.detail === "string"
            ? parsed.detail
            : typeof parsed.message === "string"
              ? parsed.message
              : typeof parsed.error === "string"
                ? parsed.error
                : `HTTP ${resp.status}`;
        throw new WorldLabsError(`World Labs API ${method} ${routePath} failed: ${msg}`, {
          code: resp.status === 401 || resp.status === 403 ? "auth" : "api_error",
          status: resp.status,
        });
      }
      return parsed;
    } catch (err) {
      if (err instanceof WorldLabsError) throw err;
      throw new WorldLabsError(
        `World Labs API ${method} ${routePath} request failed: ${(err as Error)?.message ?? String(err)}`,
        { code: "network" },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async runCli(args: string[]): Promise<Record<string, unknown>> {
    if (!fs.existsSync(this.cliPath)) {
      throw new WorldLabsError(
        "World Labs credentials unavailable: set WLT_API_KEY or install gnomin-tools CLI",
        { code: "no_credentials" },
      );
    }
    try {
      const { stdout } = await execFileAsync(this.cliPath, ["worldlabs", ...args], {
        timeout: this.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return {};
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch (err) {
      const e = err as { message?: string; stderr?: string; stdout?: string };
      const detail = (e.stderr || e.stdout || e.message || "unknown error").trim();
      throw new WorldLabsError(`gnomin-tools worldlabs ${args[0] ?? ""} failed: ${detail}`, {
        code: "cli_error",
      });
    }
  }

  async getCredits(): Promise<{ remainingCredits: number; raw: Record<string, unknown> }> {
    const raw = this.useHttp() ? await this.httpJson("GET", "/credits") : await this.runCli(["credits"]);
    const credits = raw.remaining_credits ?? raw.credits;
    if (typeof credits !== "number" || !Number.isFinite(credits)) {
      throw new WorldLabsError("Credits response missing numeric remaining_credits", {
        code: "invalid_response",
      });
    }
    return { remainingCredits: credits, raw };
  }

  async listWorlds(opts: { pageSize?: number; pageToken?: string; status?: string } = {}): Promise<{
    worlds: MarbleWorld[];
    nextPageToken?: string;
    raw: Record<string, unknown>;
  }> {
    let raw: Record<string, unknown>;
    if (this.useHttp()) {
      const body: Record<string, unknown> = {};
      if (opts.pageSize !== undefined) body.page_size = opts.pageSize;
      if (opts.pageToken !== undefined) body.page_token = opts.pageToken;
      if (opts.status !== undefined) body.status = opts.status;
      raw = await this.httpJson("POST", "/worlds:list", body);
    } else {
      const args = ["list-worlds"];
      if (opts.pageSize !== undefined) args.push("--page-size", String(opts.pageSize));
      if (opts.status !== undefined) args.push("--status", opts.status);
      raw = await this.runCli(args);
    }
    const worlds = Array.isArray(raw.worlds) ? (raw.worlds as MarbleWorld[]) : [];
    const nextPageToken = typeof raw.next_page_token === "string" ? raw.next_page_token : undefined;
    return { worlds, nextPageToken, raw };
  }

  async getWorld(worldId: string): Promise<MarbleWorld> {
    if (!worldId.trim()) {
      throw new WorldLabsError("worldId must be non-empty", { code: "validation" });
    }
    const raw = this.useHttp()
      ? await this.httpJson("GET", `/worlds/${encodeURIComponent(worldId.trim())}`)
      : await this.runCli(["get-world", worldId.trim()]);
    return raw as MarbleWorld;
  }

  async generateWorld(input: GenerateWorldInput): Promise<{
    operationId: string;
    done: boolean;
    raw: Record<string, unknown>;
  }> {
    const body = buildGenerateBody(input);
    let raw: Record<string, unknown>;
    if (this.useHttp()) {
      raw = await this.httpJson("POST", "/worlds:generate", body);
    } else {
      const tmpJson = path.join(os.tmpdir(), `pico-mcp-marble-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
      fs.writeFileSync(tmpJson, JSON.stringify(body), "utf8");
      try {
        raw = await this.runCli(["generate", "--json-file", tmpJson]);
      } finally {
        fs.rmSync(tmpJson, { force: true });
      }
    }
    const opId = raw.operation_id;
    if (typeof opId !== "string" || !opId.trim()) {
      throw new WorldLabsError("Generate response missing operation_id", { code: "invalid_response" });
    }
    return { operationId: opId.trim(), done: raw.done === true, raw };
  }

  async getOperation(operationId: string): Promise<Record<string, unknown>> {
    if (!operationId.trim()) {
      throw new WorldLabsError("operationId must be non-empty", { code: "validation" });
    }
    return this.useHttp()
      ? await this.httpJson("GET", `/operations/${encodeURIComponent(operationId.trim())}`)
      : await this.runCli(["operation", operationId.trim()]);
  }

  async pollOperation(
    operationId: string,
    opts: { timeoutMs?: number; pollIntervalMs?: number } = {},
  ): Promise<{ worldId: string; operation: Record<string, unknown> }> {
    const timeoutMs = opts.timeoutMs ?? 600_000;
    const pollIntervalMs = opts.pollIntervalMs ?? this.pollIntervalMs;
    const deadline = Date.now() + timeoutMs;

    let op = await this.getOperation(operationId);
    while (op.done !== true) {
      if (Date.now() >= deadline) {
        throw new WorldLabsError(
          `Timed out polling Marble operation ${operationId} after ${timeoutMs}ms`,
          { code: "timeout" },
        );
      }
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, Math.max(50, deadline - Date.now()))));
      op = await this.getOperation(operationId);
    }

    if (op.error) {
      throw new WorldLabsError(`Marble operation ${operationId} failed: ${JSON.stringify(op.error)}`, {
        code: "operation_failed",
      });
    }
    const resp = op.response as Record<string, unknown> | undefined;
    const worldId = (resp?.world_id ?? resp?.id ?? (op.metadata as Record<string, unknown> | undefined)?.world_id) as
      | string
      | undefined;
    if (typeof worldId !== "string" || !worldId.trim()) {
      throw new WorldLabsError(`Marble operation ${operationId} completed without world_id`, {
        code: "invalid_response",
      });
    }
    return { worldId: worldId.trim(), operation: op };
  }

  async downloadPano(panoUrl: string, destPath: string): Promise<{ filePath: string; bytes: number }> {
    const resolved = path.resolve(destPath);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await fetch(panoUrl, { signal: controller.signal });
      if (!resp.ok) {
        throw new WorldLabsError(`Failed to download panorama (${resp.status} ${resp.statusText})`, {
          code: "download_error",
          status: resp.status,
        });
      }
      const arr = await resp.arrayBuffer();
      const buf = Buffer.from(arr);
      if (buf.length < 64) {
        throw new WorldLabsError(`Downloaded panorama is unexpectedly small (${buf.length} bytes)`, {
          code: "download_error",
        });
      }
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, buf);
      return { filePath: resolved, bytes: buf.length };
    } catch (err) {
      if (err instanceof WorldLabsError) throw err;
      throw new WorldLabsError(
        `Panorama download failed: ${(err as Error)?.message ?? String(err)}`,
        { code: "download_error" },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
