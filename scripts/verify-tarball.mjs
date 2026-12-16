#!/usr/bin/env node
/**
 * verify-tarball — proves the published tarball works for someone who has ONLY the tarball.
 *
 * The failure this exists to catch: several modules resolve `briefs/`, `scripts/py/` and `tools/`
 * as siblings of `dist/`. A smoke test run inside the repo cannot see them missing from the package,
 * because the repo always has them. So this packs, installs into a throwaway directory OUTSIDE the
 * repo, and drives the INSTALLED copy over stdio.
 *
 * A mutation audit of an earlier version found five ways to ship a broken tarball green. Each fix is
 * marked [Mn] below so nobody weakens one without knowing what it was for:
 *   [M1] payload was a hand-maintained allowlist -> now DERIVED from the built dist.
 *   [M2] `briefs` passed on directory existence alone -> now asserts content + named canaries.
 *   [M3] tools.length > 150 tolerated losing 69 tools -> now exact count + named anchors.
 *   [M4] leak scan required a trailing slash and only read 8 extensions -> now byte-scans everything.
 *   [M5] the gate verified a tarball it packed, never the one that ships -> --publish makes the
 *        shipped artifact BE the verified artifact, by construction.
 *   [M9] --publish DELETED every .tgz already in the destination before copying -> publishing a new
 *        version destroyed the earlier artifacts testers were still installing from. Publication is
 *        now scripts/publish-tarball.mjs: an exclusive, non-replacing primitive that adds one file
 *        and can reach no other. --publish now names the destination FILE, not a directory to prune.
 *  [M10] dist/ shipped without data/sdk-compatibility/ -> the installed server's declaration
 *        authority degraded silently to index-missing. The INSTALLED payload canary now runs
 *        against the extracted package, so a dropped files[] entry fails the gate loudly.
 *  [M11] the doors surface was only ever exercised on its success path -> a failed inner capture
 *        could be laundered into {status:"ok"}, and concurrent first calls could each spawn their
 *        own inner child. Both are now asserted against the INSTALLED artifact, hermetically.
 *
 * Run:  npm run test:tarball
 *       npm run test:tarball -- --publish ~/releases/<date>/pico-spatial-mcp-<version>.tgz
 *
 * --publish <file>  Publish the verified tarball at exactly this path, and write its publication
 *                   receipt to <file>.receipt.json. Both refuse to replace anything that is already
 *                   there. The flag took a DIRECTORY before this change and pruned it; a directory
 *                   is now an error that names the file form to use instead.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fileDigest, publishVerifiedTarball, receiptPathFor, writePublicationReceipt } from "./publish-tarball.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
/** Every check this run performed, in order, with the classification the receipt publishes. */
const checks = [];
const ok = (m) => { checks.push({ name: m, status: "pass" }); console.log(`  ok   ${m}`); };
const fail = (m) => { checks.push({ name: m, status: "fail" }); console.log(`  FAIL ${m}`); failures += 1; };
const skip = (m) => { checks.push({ name: m, status: "skip" }); console.log(`  skip ${m}`); };
const sha256File = (filePath) => crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
/** Honest boundaries of what an installed-artifact run can prove. The receipt publishes these. */
const limitations = [
  `installed-artifact checks ran on ${process.platform}/${process.arch} only; no other platform was exercised`,
  "no host-plugin discovery: the host plugin manifests were not loaded or registered by any host",
  "no emulator, device or visual claim: nothing here is vision_verified or device_verified",
];

const publishIdx = process.argv.indexOf("--publish");

/**
 * [M9] The destination is an exact FILE path. A directory — the old meaning — is refused by name so
 * nobody re-learns the pruning behaviour by accident.
 */
function resolvePublishTarget(raw) {
  if (typeof raw !== "string" || raw.trim() === "" || raw.startsWith("--")) {
    throw new Error("--publish needs a destination file path, e.g. --publish ~/releases/<date>/<name>-<version>.tgz");
  }
  const target = path.resolve(raw.replace(/^~(?=$|[/\\])/, os.homedir()));
  const expected = () => `<dir>/${JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).name}-<version>.tgz`;
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    throw new Error(`--publish now names the destination FILE, not a directory: ${target} is a directory. Use ${expected()}`);
  }
  if (!target.endsWith(".tgz")) {
    throw new Error(`--publish needs a .tgz destination file path, not ${target}. Use ${expected()}`);
  }
  return target;
}

/** The build binding carried INSIDE the packed payload — the identity of what actually ships. */
function packedBuildIdentity(installedDir) {
  try {
    const receipt = JSON.parse(fs.readFileSync(path.join(installedDir, "dist", "build-receipt.json"), "utf8"));
    return {
      schemaVersion: receipt.schemaVersion ?? null,
      input: { sha256: receipt.input?.sha256 ?? null, files: receipt.input?.files?.length ?? null },
      output: { sha256: receipt.output?.sha256 ?? null, files: receipt.output?.files?.length ?? null },
      typescript: receipt.typescript ?? null,
      nodeMajor: receipt.nodeMajor ?? null,
    };
  } catch (error) {
    return { unavailable: error instanceof Error ? error.message : String(error) };
  }
}

/** Name and version as PACKED, so the receipt cannot describe a later checkout state. */
function packedPackageIdentity(installedDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(installedDir, "package.json"), "utf8"));
    return { name: pkg.name ?? null, version: pkg.version ?? null };
  } catch (error) {
    return { unavailable: error instanceof Error ? error.message : String(error) };
  }
}

let publishTarget = null;
if (publishIdx > -1) {
  try {
    publishTarget = resolvePublishTarget(process.argv[publishIdx + 1]);
  } catch (error) {
    fail(error.message);
    console.log(`\nTarball verification done. Failures: ${failures}`);
    process.exit(1);
  }
}

// [M3] Anchors: a count alone cannot see a rename, and a floor cannot see a whole lane vanishing.
const EXPECTED_TOOLS = 257; // + emulator_hands, emulator_custom_environment; macOS has the three-tool host-GUI delta
const EXPECTED_OTHER_HOST_TOOLS = 254;
// macOS exposes four host-GUI tools; other hosts intentionally expose one explanatory gui_capture
// stub. Assert the exact platform surface instead of hiding this documented delta in a tolerance.
const EXPECTED_PLATFORM_TOOLS = process.platform === "darwin" ? EXPECTED_TOOLS : EXPECTED_OTHER_HOST_TOOLS;
const REQUIRED_TOOLS = [
  // the 18 tools on the doors surface: 16 intent doors + two surface-independent utilities
  "validate_toolchain", "pico_build_app", "pico_scan_world", "pico_place", "pico_look",
  "pico_verify_app", "pico_measure", "pico_perf", "pico_sdk", "pico_doctor", "pico_ship",
  "pico_capabilities", "pico_fix", "pico_record", "pico_emulator", "pico_next", "pico_loop", "ensure_pico_cli",
  // core lanes whose loss a count check would tolerate
  "select_home_environment", "run_immersive_boundary_experiment", "navigate_to_scene_target", "run_in_app_locomotion_route",
  "emulator_boot", "build_and_run", "capture_frame", "capture_settled", "query_scene_anchors", "record_verification", "scaffold_spatial_app",
  "adb_shell", "gradle_build", "preflight_env",
  "verify_gradle_config", "build_matrix_report",
  "generate_subwindow_kotlin", "generate_spatial_gestures_kotlin",
  "knowledge_api", "generate_ecs_system_kotlin", "generate_attachment_panel_kotlin", "generate_container_app_kotlin", "generate_skeletal_animation_kotlin", "generate_event_subscription_kotlin", "generate_bundle_lease_kotlin",
  "emulator_hands", "emulator_custom_environment",
];
// [M2] Briefs the brief lane depends on; directory existence is not content.
const BRIEF_CANARIES = ["gallery.json", "knockdown.json"];
const MIN_BRIEFS = 10;

/** [M1] Derive the out-of-dist payload from the BUILT output, so a new dependency cannot slip past. */
function derivedSiblingDirs() {
  const dirs = new Set();
  for (const f of fs.readdirSync(path.join(repoRoot, "dist")).filter((n) => n.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(repoRoot, "dist", f), "utf8");
    // Two shapes appear in the built output: ("..", "briefs") and ("../briefs"). Matching only the
    // first missed the single-string form four shipped modules use.
    //
    // Scope matters in both directions. Matching ".." anywhere over-fires — editorcomponent emits
    // "../Assets/audio.wav" as a default value INTO a generated USD file, which resolves nothing and
    // names no directory we could ship. Restricting to lines that cite import.meta.url under-fires —
    // mousebridge computes its base once (`const here = ...`) and joins "tools" several lines later,
    // so `tools/` silently dropped out of the payload.
    //
    // A FILE-level gate is the honest granularity: only a module that resolves against itself can
    // have a sibling-of-dist dependency, and the false-positive file contains no import.meta.url at
    // all. Do not narrow this to per-line.
    if (!src.includes("import.meta.url")) continue;
    for (const m of src.matchAll(/["'`]\.\.["'`]\s*,\s*["'`]([A-Za-z0-9._-]+)["'`]/g)) dirs.add(m[1]);
    for (const m of src.matchAll(/["'`]\.\.\/([A-Za-z0-9._-]+)[^"'`]*["'`]/g)) dirs.add(m[1]);
  }
  // Created at runtime, never packaged — resolved as siblings of the INSTALL, not of dist.
  for (const runtime of [".pico-stacks", "golden"]) dirs.delete(runtime);
  return [...dirs].sort();
}

// [M6] The sandbox name deliberately contains a SPACE and a non-ASCII character. A review found nine
//      sites using `new URL(import.meta.url).pathname`, which keeps URL percent-encoding: a space
//      becomes %20 and an accented character becomes %C3%A9, so the resolved path does not exist.
//      That killed the whole `doors` surface and fleet_build for anyone whose install path had a
//      space in it — "~/My Projects", an accented username — and the old sandbox could never catch
//      it, because mkdtemp under /var/folders is always space-free. Every check below now runs in a
//      hostile path by default. Do not "clean up" this name.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pico mcp tester é "));
console.log(`sandbox: ${sandbox}\n`);
let verifiedTarball = null;

try {
  const pack = spawnSync("npm", ["pack", "--pack-destination", sandbox], { cwd: repoRoot, encoding: "utf8", timeout: 600_000 });
  if (pack.status !== 0) { fail(`npm pack failed: ${(pack.stderr || pack.stdout || "").slice(-800)}`); process.exit(1); }
  const tarball = fs.readdirSync(sandbox).find((f) => f.endsWith(".tgz"));
  if (!tarball) { fail("npm pack produced no .tgz"); process.exit(1); }
  verifiedTarball = path.join(sandbox, tarball);
  // [M5/M9] Taken once, here, BEFORE any check runs. Publication re-derives it independently, so a
  // tarball that changed under us between verification and publication cannot be published.
  const verifiedDigest = fileDigest(verifiedTarball);
  ok(`packed ${tarball} (${(verifiedDigest.bytes / 1024).toFixed(0)} kB, sha256 ${verifiedDigest.sha256})`);

  // An inherited TMPDIR can be inside a checkout. Without an explicit prefix,
  // npm walks to an ancestor package root and installs into that working tree.
  const checkoutPackageInputs = ["package.json", "package-lock.json"].map(name => ({name, ...fileDigest(path.join(repoRoot, name))}));
  const install = spawnSync("npm", ["install", "--prefix", sandbox, "--omit=dev", "--no-audit", "--no-fund", verifiedTarball], {
    cwd: sandbox, encoding: "utf8", timeout: 900_000,
  });
  checkoutPackageInputs.every(input => fileDigest(path.join(repoRoot, input.name)).sha256 === input.sha256)
    ? ok("isolated install preserves checkout package.json and package-lock.json")
    : fail("tarball install changed checkout dependency metadata");
  if (install.status !== 0) { fail(`npm install failed: ${install.stderr?.slice(-800)}`); process.exit(1); }
  ok("installed into a clean directory with --omit=dev");

  const installed = path.join(sandbox, "node_modules", "pico-spatial-mcp");
  if (!fs.existsSync(installed)) { fail(`package missing at ${installed}`); process.exit(1); }

  const homeEnvironmentDir = path.join(installed, "assets", "home-environments");
  if (!fs.existsSync(homeEnvironmentDir)) {
    fail("installed package is missing assets/home-environments");
  } else {
    const homeEnvironmentFiles = fs.readdirSync(homeEnvironmentDir).sort();
    homeEnvironmentFiles.length === 1 && homeEnvironmentFiles[0] === "pico-emulator-6.0.v1.json"
      ? ok("installed home environment dataset directory contains exactly the versioned JSON")
      : fail(`installed home environment dataset directory contents are wrong: ${homeEnvironmentFiles.join(", ")}`);
    if (homeEnvironmentFiles.length === 1 && homeEnvironmentFiles[0] === "pico-emulator-6.0.v1.json") {
      const installedDatasetPath = path.join(homeEnvironmentDir, homeEnvironmentFiles[0]);
      const sourceDatasetPath = path.join(repoRoot, "assets", "home-environments", homeEnvironmentFiles[0]);
      const homeEnvironmentDataset = JSON.parse(fs.readFileSync(installedDatasetPath, "utf8"));
      sha256File(installedDatasetPath) === sha256File(sourceDatasetPath)
        ? ok("installed home environment dataset bytes match the exact packed source dataset")
        : fail("installed home environment dataset bytes diverge from the packed source dataset");
      homeEnvironmentDataset.datasetId === "pico-emulator-6.0-home-environments-v1"
        ? ok("home environment dataset ships in the installed package")
        : fail("installed home environment dataset identity is wrong");
      const mesumeDay = homeEnvironmentDataset.environments?.find((entry) => entry.tile === "Mesume Day");
      mesumeDay?.automaticSelectionEligible === false
        && mesumeDay.exclusionReason === "public query_scene_anchors invalid_payload: stable anchor 33 has zero vertices and indices"
        ? ok("installed dataset keeps Mesume Day excluded for its zero-geometry public-parser failure")
        : fail("installed dataset lost the Mesume Day zero-geometry/public-parser exclusion");
      const livingroomDay = homeEnvironmentDataset.environments?.find((entry) => entry.tile === "Livingroom Day");
      const livingroomNight = homeEnvironmentDataset.environments?.find((entry) => entry.tile === "Livingroom Night");
      const carriesRefreshSurfaces = (entry) => entry
        && Array.isArray(entry.guaranteedSurfaces?.FLOOR)
        && Array.isArray(entry.guaranteedSurfaces?.TABLE)
        && Array.isArray(entry.extentClusters?.FLOOR)
        && entry.extentClusters.FLOOR.length > 0
        && Array.isArray(entry.extentClusters?.TABLE)
        && entry.extentClusters.TABLE.length > 0;
      carriesRefreshSurfaces(livingroomDay) && carriesRefreshSurfaces(livingroomNight)
        ? ok("installed dataset keeps both Livingroom refresh surface extensions")
        : fail("installed dataset lost a Livingroom guaranteedSurfaces/extentClusters extension");
      const largeTable = [0.782631, 0.188127, 0.464378];
      const largeFloor = [6.867676, 0.0000016, 4.439027];
      const sameExtent = (left, right) => Array.isArray(left)
        && left.length === right.length
        && left.every((value, index) => value === right[index]);
      const surfacesExactlyMatchClusters = (entry, label) => {
        const surfaces = entry?.surfaces?.[label] ?? [];
        const representatives = (entry?.extentClusters?.[label] ?? []).map((cluster) => cluster.extentM);
        return surfaces.length === representatives.length
          && surfaces.every((surface) => representatives.filter((candidate) => sameExtent(surface, candidate)).length === 1)
          && representatives.every((representative) => surfaces.filter((candidate) => sameExtent(representative, candidate)).length === 1);
      };
      const guaranteesExactlyMatchRequiredClusters = (entry, label) => {
        const guaranteed = entry?.guaranteedSurfaces?.[label] ?? [];
        const required = (entry?.extentClusters?.[label] ?? [])
          .filter((cluster) => cluster.presenceCountRange?.[0] > 0)
          .map((cluster) => cluster.extentM);
        return guaranteed.length === required.length
          && guaranteed.every((surface) => required.filter((candidate) => sameExtent(surface, candidate)).length === 1)
          && required.every((representative) => guaranteed.filter((candidate) => sameExtent(representative, candidate)).length === 1);
      };
      const dayGuaranteesNothing = livingroomDay?.guaranteedSurfaces?.FLOOR?.length === 0
        && livingroomDay?.guaranteedSurfaces?.TABLE?.length === 0;
      const everyDayClusterIsOptional = [
        ...(livingroomDay?.extentClusters?.FLOOR ?? []),
        ...(livingroomDay?.extentClusters?.TABLE ?? []),
      ].every((cluster) => cluster.presenceCountRange?.[0] === 0 && cluster.presenceCountRange?.[1] === 1);
      dayGuaranteesNothing && everyDayClusterIsOptional
        ? ok("installed dataset keeps the evidence-falsified Day guarantees and optional cluster ranges")
        : fail("installed dataset reintroduced an unsupported Livingroom Day surface guarantee");
      const dayMeasuresLargeFloor = livingroomDay?.extentClusters?.FLOOR?.some((cluster) => sameExtent(cluster.extentM, largeFloor));
      const dayMeasuresLargeTable = livingroomDay?.extentClusters?.TABLE?.some((cluster) => sameExtent(cluster.extentM, largeTable));
      const nightMeasuresLargeTable = livingroomNight?.surfaces?.TABLE?.some((extent) => sameExtent(extent, largeTable));
      const refreshedSurfaceAuthorityIsExact = [livingroomDay, livingroomNight].every((entry) =>
        ["FLOOR", "TABLE"].every((label) =>
          surfacesExactlyMatchClusters(entry, label)
          && guaranteesExactlyMatchRequiredClusters(entry, label)
          && entry.extentClusters[label].every((cluster) => cluster.presenceCountRange[1] > 0)));
      dayMeasuresLargeFloor && dayMeasuresLargeTable && nightMeasuresLargeTable && refreshedSurfaceAuthorityIsExact
        ? ok("installed dataset retains complete one-to-one measured-potential Livingroom ranking inputs")
        : fail("installed dataset lost or diverged from a measured-potential Livingroom extent cluster");
      const refreshEvidence = homeEnvironmentDataset.measurement?.refreshProvenance?.evidence ?? [];
      const refreshEvidencePaths = refreshEvidence.map((entry) => entry.path);
      refreshEvidence.every((entry) => /^[a-f0-9]{64}$/.test(entry.sha256))
        && [
          "livingroom-day-refresh-call-3.json",
          "livingroom-day-refresh-call-4.json",
          "livingroom-day-refresh-read-3.json",
          "livingroom-day-refresh-read-4.json",
          "livingroom-day-selected-3.png",
          "livingroom-day-selected-4.png",
          "livingroom-day-selection-provenance-3.json",
          "livingroom-day-selection-provenance-4.json",
        ].every((basename) => refreshEvidencePaths.some((evidencePath) => evidencePath.endsWith(`/${basename}`)))
        && refreshEvidencePaths.every((evidencePath) => !evidencePath.includes("selector-live") && !/-40(?:\D|$)/.test(evidencePath))
        ? ok("installed dataset carries only accepted, syntactically pinned refresh evidence")
        : fail("installed dataset lost or contaminated its accepted refresh evidence pins");

      try {
        const installedCatalog = await import(pathToFileURL(path.join(installed, "dist", "homeenvironmentcatalog.js")).href);
        const installedSelector = await import(pathToFileURL(path.join(installed, "dist", "homeenvironmentselector.js")).href);
        const installedIdentity = await import(pathToFileURL(path.join(installed, "dist", "runreceiptidentity.js")).href);
        const parsedInstalledDataset = installedCatalog.homeEnvironmentDatasetSchema.parse(homeEnvironmentDataset);
        const rankReceipt = await installedSelector.executeSelectHomeEnvironment({
          action: "rank",
          requirements: [
            { label: "FLOOR", minimumExtentM: [6, 4] },
            { label: "TABLE", minimumExtentM: [0.7, 0.4] },
          ],
        });
        const expectedDatasetContentSha256 = installedIdentity.canonicalIdentity(parsedInstalledDataset).sha256;
        rankReceipt.status === "ranked"
          && rankReceipt.dataset.datasetContentSha256 === expectedDatasetContentSha256
          && rankReceipt.ranking.candidates.slice(0, 2).map((candidate) => candidate.tile).join("|") === "Livingroom Day|Livingroom Night"
          ? ok("installed selector ranks complete Day/Night potential and receipts the canonical dataset hash")
          : fail("installed selector lost its complete measured-potential rank or canonical dataset receipt");
      } catch (error) {
        fail(`installed selector dataset/rank canary failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // [M1] Every sibling directory the built code reaches for must actually ship.
  const needed = derivedSiblingDirs();
  ok(`derived out-of-dist dependencies from the build: ${needed.join(", ")}`);
  for (const d of needed) {
    fs.existsSync(path.join(installed, d)) ? ok(`payload present: ${d}/`) : fail(`payload MISSING: ${d}/ — the built code resolves it`);
  }

  // [M10] The reviewed SDK-compatibility payload must ship intact: dist/declarationcontext.js
  //       resolves data/sdk-compatibility/ from its own module URL, so a tarball missing it
  //       installs a server whose declaration authority silently degrades to index-missing — every
  //       lookup stays historical and nothing in the build output says why. The INSTALLED copy of
  //       the canary is imported, from the installed root, so this proves the script shipped too.
  //       (S6's handoff called this [M6]; that number was already taken by the hostile-path
  //       sandbox and the doors round-trip, so it landed as the next free marker.)
  try {
    const { verifySdkCompatibilityPayload } = await import(
      pathToFileURL(path.join(installed, "scripts", "verify-sdk-compatibility-payload.mjs")).href
    );
    const payload = verifySdkCompatibilityPayload(installed);
    payload.ok
      ? ok(`reviewed SDK-compatibility payload verified (${payload.checked.length} files, index + every referenced record/basis)`)
      : fail(`reviewed SDK-compatibility payload missing or altered: ${payload.errors.slice(0, 3).join("; ")}`);
  } catch (error) {
    fail(`SDK-compatibility payload canary could not run against the installed package: ${error instanceof Error ? error.message : String(error)}`);
  }

  // [M2] Content, not just a directory.
  const briefDir = path.join(installed, "briefs");
  if (fs.existsSync(briefDir)) {
    const briefs = fs.readdirSync(briefDir).filter((f) => f.endsWith(".json"));
    briefs.length >= MIN_BRIEFS ? ok(`briefs/ carries ${briefs.length} briefs`) : fail(`briefs/ has only ${briefs.length} briefs (expected >= ${MIN_BRIEFS})`);
    for (const c of BRIEF_CANARIES) {
      const p = path.join(briefDir, c);
      if (!fs.existsSync(p)) { fail(`brief canary missing: ${c}`); continue; }
      try { JSON.parse(fs.readFileSync(p, "utf8")); ok(`brief canary parses: ${c}`); }
      catch (e) { fail(`brief canary is not valid JSON: ${c} (${e.message})`); }
    }
  } else {
    // The [M1] payload check above already failed for the missing directory; record the content
    // checks as not run rather than letting them vanish from the receipt without explanation.
    skip("briefs/ content and canary checks: the installed package has no briefs/ directory");
  }

  // [M4] Byte-scan EVERY shipped file. The old version required a trailing slash after the
  //      username and only opened eight extensions, so .cfg/.txt/extensionless leaks sailed through.
  const offenders = [];
  const leaks = [];
  const LEAK_RE = /(\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Z]:\\Users\\[A-Za-z0-9._-]+)/g;
  const SKIP_LEAK_SCAN = new Set([".ktx", ".png", ".jpg", ".glb", ".ply", ".bundle", ".zip", ".tgz"]);
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(installed, p);
      if (e.isDirectory()) {
        if (["__pycache__", ".dev", ".superpowers", ".pico-stacks", ".venv", ".pytest_cache"].includes(e.name)) offenders.push(rel);
        else walk(p);
      } else {
        if (e.name.endsWith(".pyc") || e.name === ".DS_Store") offenders.push(rel);
        const st = fs.statSync(p);
        if (st.size > 8 * 1024 * 1024 || SKIP_LEAK_SCAN.has(path.extname(e.name))) continue;
        const hits = fs.readFileSync(p).toString("latin1").match(LEAK_RE);
        if (hits) leaks.push(`${rel} (${[...new Set(hits)].slice(0, 2).join(", ")})`);
      }
    }
  })(installed);
  offenders.length ? fail(`build droppings shipped: ${offenders.join(", ")}`) : ok("no build droppings anywhere in the package");
  leaks.length ? fail(`absolute home paths leak in: ${leaks.slice(0, 6).join("; ")}`) : ok("no absolute home paths in any shipped file");

  fs.existsSync(path.join(installed, "TESTERS.md"))
    ? ok("TESTERS.md ships")
    : fail("TESTERS.md missing — a tarball recipient has no working install path");

  // [M7] Docs the shipped PROMPTS instruct the agent to read. These are cited by name in prompt text
  //      rather than resolved as paths, so the [M1] derivation structurally cannot see them: a review
  //      found all five prompts opening with "Read SKILLS.md + DESIGN.md first" while neither was in
  //      the package. An unfollowable first instruction makes an agent stall or invent the rubric.
  for (const doc of ["SKILLS.md", "DESIGN.md", "GETTING_STARTED.md"]) {
    fs.existsSync(path.join(installed, doc))
      ? ok(`reader-facing doc ships: ${doc}`)
      : fail(`${doc} missing — the shipped prompts or TESTERS.md send the reader to it`);
  }

  // [M8] The app-skeleton generator payload (v29.3). The build lane used to clone a template that
  //      existed only on the author's machine, so every tarball install died at `scaffold failed` —
  //      the exact class of repo-green/tarball-broken failure this script exists for. Import the
  //      INSTALLED generator (pathToFileURL: the sandbox path contains a space — [M6]) and let its
  //      own canary list judge the payload, so a new canary is enforced here automatically.
  try {
    const pg = await import(pathToFileURL(path.join(installed, "dist", "projectgen.js")).href);
    const skel = pg.verifySkeleton();
    if (skel.ok) ok(`app skeleton ships complete and non-empty (${pg.SKELETON_CANARIES.length} canaries)`);
    else {
      if (skel.missing?.length) fail(`app skeleton incomplete in the tarball: ${skel.missing.join(", ")}`);
      // A 0-byte canary is the failure presence checks cannot see; it survives to break the build.
      if (skel.empty?.length) fail(`app skeleton ships EMPTY file(s): ${skel.empty.join(", ")}`);
    }
    (fs.statSync(path.join(installed, "appskeleton", "gradlew")).mode & 0o111)
      ? ok("appskeleton/gradlew kept its exec bit through pack+install")
      : fail("appskeleton/gradlew lost its exec bit — generated projects cannot build");
    fs.statSync(path.join(installed, "appskeleton", "gradle", "wrapper", "gradle-wrapper.jar")).size >= 40_000
      ? ok("gradle wrapper jar ships intact") : fail("gradle wrapper jar missing/truncated");
    fs.existsSync(path.join(installed, "appskeleton", "_gitignore"))
      ? ok("dot-less _gitignore survived packing (npm drops files named .gitignore)")
      : fail("appskeleton/_gitignore missing — generated projects would ship without a .gitignore");
    fs.statSync(pg.MENU_BUNDLE_ASSET).size >= 45_000
      ? ok("menu.bundle ships for GameMenu briefs") : fail("assets/menu.bundle missing/truncated — GameMenu briefs lose their panel");
  } catch (e) {
    fail(`app-skeleton payload check failed outright: ${e.message}`);
  }

  // [M8b] The Unity-lane payload (v30) — same class of risk as [M8]: repo-green, tarball-broken.
  try {
    const ug = await import(pathToFileURL(path.join(installed, "dist", "unitygen.js")).href);
    const uskel = ug.verifyUnitySkeleton();
    uskel.ok
      ? ok(`unity skeleton ships complete (${ug.UNITY_SKELETON_CANARIES.length} canaries)`)
      : fail(`unity skeleton incomplete in the tarball: ${[...uskel.missing, ...uskel.empty].join(", ")}`);
    fs.existsSync(path.join(installed, "unityskeleton", "_gitignore"))
      ? ok("unityskeleton _gitignore survived packing") : fail("unityskeleton/_gitignore missing");
  } catch (e) {
    fail(`unity-skeleton payload check failed outright: ${e.message}`);
  }

  const entry = path.join(installed, "dist", "index.js");
  if (!fs.existsSync(entry)) { fail(`bin entry missing: ${entry}`); process.exit(1); }
  fs.readFileSync(entry, "utf8").startsWith("#!") ? ok("bin entry has a shebang") : fail("dist/index.js lost its shebang — npx would break");

  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entry], cwd: sandbox,
    env: { ...process.env, PICO_MCP_SURFACE: "full" },
  });
  const client = new Client({ name: "tarball-verifier", version: "0.0.0" });
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = new Set(tools.map((t) => t.name));

  // [M3] Exact count, plus named anchors. A floor or tolerance can hide a whole lane disappearing.
  tools.length === EXPECTED_PLATFORM_TOOLS
    ? ok(`installed server listed exactly ${EXPECTED_PLATFORM_TOOLS} tools for ${process.platform} (${EXPECTED_TOOLS} on the full macOS surface)`)
    : fail(`tool count ${tools.length} != exact ${process.platform} expectation ${EXPECTED_PLATFORM_TOOLS} (${EXPECTED_TOOLS} full macOS) — update EXPECTED_TOOLS deliberately if this is intended`);
  const missing = REQUIRED_TOOLS.filter((t) => !names.has(t));
  missing.length ? fail(`required tools absent: ${missing.join(", ")}`) : ok(`all ${REQUIRED_TOOLS.length} anchor tools present`);

  const doctor = await client.callTool({ name: "preflight_env", arguments: {} });
  const body = JSON.parse(doctor.content[0].text);
  Array.isArray(body.checks) && body.checks.length > 0
    ? ok(`preflight_env ran from the installed copy (${body.checks.length} checks, status: ${body.status})`)
    : fail("preflight_env returned an unexpected shape");
  const badFix = (body.checks || []).filter((c) => c.status !== "pass" && /npm ci|npm run build/.test(c.fix || ""));
  badFix.length
    ? fail(`preflight advises repo-only commands a tarball user cannot run: ${badFix.map((c) => c.name).join(", ")}`)
    : ok("preflight fixes contain no repo-only commands");

  await client.close();

  // [M6] Exercise the `doors` surface TESTERS.md tells people to start with. This is the check that
  //      would have caught the percent-encoding bug: door tools spawn an INNER full-surface server
  //      via StdioClientTransport using a module-relative script path and cwd, so a bad resolution
  //      surfaces as `spawn node ENOENT` — which reads like a missing Node, not a path bug.
  const doorsTransport = new StdioClientTransport({
    command: process.execPath, args: [entry], cwd: sandbox,
    env: { ...process.env, PICO_MCP_SURFACE: "doors" },
  });
  const doorsClient = new Client({ name: "tarball-verifier-doors", version: "0.0.0" });
  await doorsClient.connect(doorsTransport);
  const doorTools = await doorsClient.listTools();
  doorTools.tools.length === 18
    ? ok(`doors surface registered all 18 door tools`)
    : fail(`doors surface listed ${doorTools.tools.length} tools, expected 18`);
  const sdk = await doorsClient.callTool({ name: "pico_sdk", arguments: { symbol: "Entity" } });
  const sdkBody = JSON.parse(sdk.content[0].text);
  if (sdkBody.status === "ok") ok("a door tool completed its inner self-client spawn from a path containing a space");
  else if (sdkBody.status === "unavailable") {
    ok("spaced-path inner spawn proven (vault absent on this machine; the unavailable answer still round-tripped through the spawned server)");
    limitations.push("the doors self-client round-trip ran with the vault absent, so no vault-backed answer was exercised");
  }
  else fail(`door tool failed in a spaced path: ${JSON.stringify(sdkBody).slice(0, 200)} — module-relative resolution is broken`);
  await doorsClient.close();

  // [M11] The doors surface, on its FAILURE and CONCURRENCY paths, against the installed artifact.
  //       [M6] above only ever proves the happy path, and two regressions hide behind that:
  //         (a) a failed inner capture rewrapped as {status:"ok"} — an agent then "verifies" an
  //             app from a screencap that never happened;
  //         (b) concurrent FIRST door calls each spawning their own inner full-surface child,
  //             which is invisible until the machine is loaded enough for it to matter.
  //       Hermetic by construction, exactly like test/doors.mjs's end-to-end case: a fixture HOME,
  //       a PATH holding only a recording `node` proxy and a refusing `npm`, CLI operations off,
  //       and $PICO_ADB pointed at an exit-1 stub that records its argv. Nothing here can reach a
  //       real adb, a device, an emulator or a registry. The fixture lives INSIDE the sandbox, so
  //       the one rmSync this script is allowed to own already cleans it up.
  if (process.platform === "win32") {
    skip("installed doors isError/single-flight checks: their stub fixture is POSIX-only (test:tarball is a Linux gate)");
  } else {
    const fixtureRoot = path.join(sandbox, "doors fixture");
    const fixtureHome = path.join(fixtureRoot, "home");
    const fixtureBin = path.join(fixtureRoot, "bin");
    const nodeSpawnLog = path.join(fixtureRoot, "node-spawns.log");
    const adbLog = path.join(fixtureRoot, "adb-invocations.log");
    fs.mkdirSync(fixtureHome, { recursive: true });
    fs.mkdirSync(fixtureBin, { recursive: true });
    const shQuote = (value) => `'${String(value).replaceAll("'", `'"'"'`)}'`;
    // doors.ts spawns its inner child as `node <here>/index.js` — resolved through PATH — so one
    // recorded line ending in dist/index.js IS one inner child. The proxy then becomes real node.
    fs.writeFileSync(
      path.join(fixtureBin, "node"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shQuote(nodeSpawnLog)}\nexec ${shQuote(process.execPath)} "$@"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fixtureBin, "npm"),
      `#!/bin/sh\nprintf 'fixture npm refuses every call: %s\\n' "$*" >&2\nexit 2\n`,
      { mode: 0o755 },
    );
    // capture resolves $PICO_ADB by EXISTENCE first and falls through to a real adb when it is
    // missing, so the stub records every argv it receives and is re-checked immediately before use.
    const adbStub = path.join(fixtureBin, "adb");
    fs.writeFileSync(adbStub, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shQuote(adbLog)}\nexit 1\n`, { mode: 0o755 });
    const coldEnv = {
      ...process.env,
      HOME: fixtureHome,
      USERPROFILE: fixtureHome,
      PATH: [fixtureBin, path.dirname(process.execPath)].join(path.delimiter),
      PICO_HOME: path.join(fixtureRoot, "absent-pico-home"),
      PICO_ADB: adbStub,
      PICO_MCP_SURFACE: "doors",
      PICO_MCP_CLI_POLICY: "disabled",
    };
    delete coldEnv.PICO_MCP_OUTER_SURFACE;
    delete coldEnv.PICO_MCP_CLI_PATH;
    delete coldEnv.PICO_MCP_AUTOINSTALL_CLI;
    delete coldEnv.PICO_MCP_AUTOUPDATE_CLI;
    const innerChildren = () => (fs.existsSync(nodeSpawnLog)
      ? fs.readFileSync(nodeSpawnLog, "utf8").split("\n").filter((line) => /dist\/index\.js$/.test(line.trim()))
      : []).length;
    const statusOf = (result) => {
      const text = result?.content?.[0]?.text ?? "";
      try { return JSON.parse(text).status ?? "<no status field>"; }
      catch { return `<unparseable: ${String(text).slice(0, 60)}>`; }
    };
    const coldTransport = new StdioClientTransport({
      command: process.execPath, args: [entry], cwd: sandbox, env: coldEnv,
    });
    const coldClient = new Client({ name: "tarball-verifier-doors-cold", version: "0.0.0" });
    try {
      await coldClient.connect(coldTransport);
      const settled = await Promise.allSettled(
        Array.from({ length: 20 }, () => coldClient.callTool({ name: "pico_sdk", arguments: { symbol: "Entity" } })),
      );
      const statuses = settled.map((outcome) => outcome.status === "fulfilled"
        ? statusOf(outcome.value)
        : `<rejected: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}>`);
      const spawnedByBurst = innerChildren();
      spawnedByBurst === 1 && statuses.every((s) => s === statuses[0] && s !== "error")
        ? ok(`20 concurrent first door calls on the installed artifact started exactly one inner server (all ${statuses[0]})`)
        : fail(`installed doors surface started ${spawnedByBurst} inner servers for a 20-way first-call burst (statuses: ${[...new Set(statuses)].join(", ")})`);

      const stubUsable = (() => {
        try { fs.accessSync(adbStub, fs.constants.X_OK); return fs.statSync(adbStub).isFile(); }
        catch { return false; }
      })();
      if (!stubUsable) {
        fail(`the installed-doors adb stub is missing or not executable immediately before pico_look (${adbStub}); the call was NOT made`);
      } else {
        const look = await coldClient.callTool({ name: "pico_look", arguments: {} });
        const lookText = look?.content?.[0]?.text ?? "";
        const adbCalls = fs.existsSync(adbLog) ? fs.readFileSync(adbLog, "utf8").split("\n").filter(Boolean) : [];
        look?.isError === true && /screencap failed/.test(lookText) && !/"status":\s*"ok"/.test(lookText)
          && innerChildren() === 1 && adbCalls.some((line) => /exec-out screencap/.test(line))
          ? ok(`installed pico_look forwards the inner screencap failure as isError, never as status ok (stub adb ran: ${adbCalls.length} invocation(s), screencap argv recorded)`)
          : fail(`installed pico_look laundered, re-spawned, or bypassed the stub: ${JSON.stringify({ isError: look?.isError ?? null, text: lookText.slice(0, 200), innerChildren: innerChildren(), adbCalls }).slice(0, 500)}`);
      }
    } catch (error) {
      fail(`installed doors failure/concurrency checks could not run: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await coldClient.close().catch(() => {});
    }
  }

  // [M7] The CODED default (v36.3): env unset must serve the doors surface from the installed
  //      artifact. Docs always said doors; until v36.3 the code said full, so one missed env var
  //      exposed the full schema payload (86,927 o200k_base tokens over JSON.stringify(result.tools)
  //      returned by tools/list,
  //      measured 2026-08-12). Delete both vars so an inherited value cannot mask it.
  const defaultEnv = { ...process.env };
  delete defaultEnv.PICO_MCP_SURFACE;
  delete defaultEnv.PICO_MCP_OUTER_SURFACE;
  const defaultTransport = new StdioClientTransport({
    command: process.execPath, args: [entry], cwd: sandbox, env: defaultEnv,
  });
  const defaultClient = new Client({ name: "tarball-verifier-default", version: "0.0.0" });
  await defaultClient.connect(defaultTransport);
  const defaultTools = await defaultClient.listTools();
  defaultTools.tools.length === 18
    ? ok("PICO_MCP_SURFACE unset serves the 18-tool doors surface (full stays explicit opt-in)")
    : fail(`env-unset default listed ${defaultTools.tools.length} tools, expected the 18-tool doors surface`);
  await defaultClient.close();

  // The opt-in interaction tool resolves this policy beside dist. Check the exact packed bytes
  // and both real stdio surfaces without selecting a CLI or allowing any device operation.
  const iterationPolicy = path.join(installed, "data", "iteration-fixture", "build-policy.json");
  const sourceIterationPolicy = path.join(repoRoot, "data", "iteration-fixture", "build-policy.json");
  fs.existsSync(iterationPolicy) && sha256File(iterationPolicy) === sha256File(sourceIterationPolicy)
    ? ok("dedicated iteration fixture policy ships with exact reviewed bytes")
    : fail("dedicated iteration fixture policy is missing or differs in the installed package");
  for (const surface of ["doors", "full"]) {
    const iterationTransport = new StdioClientTransport({
      command: process.execPath, args: [entry], cwd: sandbox,
      env: { ...process.env, PICO_MCP_SURFACE: surface, PICO_MCP_INTERACTION: "1",
        PICO_MCP_CLI_POLICY: "disabled", PICO_ADB: "/fixture/no/such/adb" },
    });
    const iterationClient = new Client({ name: "tarball-verifier-interaction", version: "0.0.0" });
    try {
      await iterationClient.connect(iterationTransport);
      const listed = await iterationClient.listTools();
      const expected = surface === "doors" ? 19 : EXPECTED_PLATFORM_TOOLS + 1;
      const described = await iterationClient.callTool({ name: "pico_interaction", arguments: { action: "describe" } });
      listed.tools.length === expected && listed.tools.some((tool) => tool.name === "pico_interaction")
        && !described.isError && described.structuredContent?.offlineDiscovery === true
        && described.structuredContent?.humanInputVerified === false
        ? ok(`installed ${surface} opt-in discovery lists ${expected} tools and describes semantic actions offline`)
        : fail(`installed ${surface} opt-in interaction discovery has an unexpected count or contract`);
    } catch (error) {
      fail(`installed ${surface} opt-in interaction check failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await iterationClient.close().catch(() => {});
      await iterationTransport.close().catch(() => {});
    }
  }

  // [M9] The publication receipt names the build that produced THIS payload, read out of the packed
  //      copy — not out of whatever the checkout happens to hold afterwards. Assert it here, as a
  //      check, so a payload with no build binding fails the gate instead of yielding a holed receipt.
  const packedBuild = packedBuildIdentity(installed);
  packedBuild.input?.sha256 && packedBuild.output?.sha256
    ? ok(`packed dist/build-receipt.json binds the payload to source ${packedBuild.input.sha256.slice(0, 12)} / output ${packedBuild.output.sha256.slice(0, 12)}`)
    : fail(`packed dist/build-receipt.json is missing or unreadable (${packedBuild.unavailable}) — nothing can name the build that produced this payload`);

  // [M5] Publish only what passed, so the shipped artifact IS the verified artifact.
  // [M9] ...and only ever ADD. This branch used to rmSync every .tgz in the destination first.
  if (publishTarget && failures === 0) {
    const gatingChecks = checks.map((check) => ({ ...check }));
    try {
      const published = publishVerifiedTarball({
        source: verifiedTarball,
        destination: publishTarget,
        expectedSha256: verifiedDigest.sha256,
      });
      ok(`published the VERIFIED tarball to ${published.path} (${published.bytes} bytes, sha256 ${published.sha256})`);
      const receipt = writePublicationReceipt({
        destination: published.path,
        receipt: {
          schemaVersion: 1,
          artifact: { path: published.path, name: path.basename(published.path), sha256: published.sha256, bytes: published.bytes },
          package: packedPackageIdentity(installed),
          build: packedBuild,
          platform: { os: process.platform, arch: process.arch, node: process.version },
          command: { argv: ["node", path.relative(repoRoot, fileURLToPath(import.meta.url)), ...process.argv.slice(2)] },
          checks: gatingChecks,
          limitations,
        },
      });
      ok(`wrote the publication receipt to ${receipt.path}`);
    } catch (error) {
      // A refusal is the designed outcome when the destination or its receipt is already taken, and
      // also when the destination filesystem cannot hard-link — publication has no replacing
      // fallback, so an unlandable artifact is reported here rather than landed unsafely.
      fail(`publication refused: ${error.message}`);
    }
  } else if (publishTarget) {
    fail(`not publishing: verification failed; ${publishTarget} and ${receiptPathFor(publishTarget)} were left untouched`);
  }
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\nTarball verification done. Failures: ${failures}`);
process.exit(failures ? 1 : 0);
