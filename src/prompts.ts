import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export type PromptSurface = "doors" | "full";

export const PROMPT_CONTRACTS = {
  pico_first_light: {
    surfaces: ["doors", "full"],
    requiredTools: [
      "pico_doctor",
      "pico_emulator",
      "pico_build_app",
      "pico_fix",
      "pico_look",
      "pico_record",
      "pico_next",
    ],
  },
  autonomous_spatial_build: { surfaces: ["full"] },
  brief_to_app: { surfaces: ["full"] },
  autonomous_spatial_build_v6: { surfaces: ["full"] },
  pico_spatial_dev_loop: { surfaces: ["full"] },
  generative_spatial_build: { surfaces: ["full"] },
} as const;

type PromptName = keyof typeof PROMPT_CONTRACTS;
const enabled = (name: PromptName, surface: PromptSurface) =>
  (PROMPT_CONTRACTS[name].surfaces as readonly PromptSurface[]).includes(surface);

/** Registers prompts available on the requested public tool surface. */
export function registerPrompts(server: McpServer, surface: PromptSurface): void {
  if (enabled("pico_first_light", surface)) {
    server.registerPrompt(
      "pico_first_light",
      {
        description: "Doors-native first-light loop: doctor, two-step AppSpec authoring/build, receipt-bound LOOK, and honest recording using only intent-level tools.",
        argsSchema: {
          brief: z.string().min(1).describe("The spatial app to build."),
        },
      },
      ({ brief }) => ({
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Objective: build ${JSON.stringify(brief)} honestly through the doors surface.`,
                "",
                "1. Call `pico_doctor` first. Every failed check and its fix blocks progress; apply the named fix before continuing. Use `pico_emulator` only when doctor names an emulator lifecycle action.",
                "2. Call `pico_build_app` first with exactly {brief}. Require status needs-authoring and the returned scaffold, author that scaffold as draftSpec, then call it with {brief,draftSpec}.",
                "3. Fail closed after every door call: inspect both status and fix before advancing. Any failure, rejection, or unexpected status stops. Apply a usable returned fix; when none is returned, send the exact non-success response to `pico_fix`. If `pico_fix` itself gives no usable remedy, stop and report the blocker. Retry the originating step only after satisfying the remedy.",
                "4. For the second pico_build_app call, advance to LOOK only when status is auto-judged-needs-look or built-needs-look and all three are non-null: capture, receiptId, and briefId. The statuses plan-failed, failed, built-not-installed, built-no-capture, and error stop under the fail-closed gate.",
                "5. LOOK at the exact receipt-bound `pico_build_app.capture`. Black, missing, unreadable, or non-app pixels are inconclusive; do not record a positive visual claim, and stop and report the unmet LOOK obligation as an explicit deferral. `pico_look` is an optional diagnostic recapture only; its new bytes do not replace `pico_build_app.capture` and must never be bound to the earlier receiptId.",
                "6. Only after you actually LOOKED at the exact frame, call `pico_record`: app: \"com.fleet.\" + briefId, a claim that is precise and bounded to only what is visible in the exact inspected frame, evidenceType: \"vision_verified\", artifactPath: capture, a concrete attestation of what you saw, and runReceiptId: receiptId. Never ask `pico_record` for the producer-only auto_judged tier.",
                "7. Require `pico_record.status === \"recorded\"` before calling `pico_next` for the next honest step.",
              ].join("\n"),
            },
          },
        ],
      }),
    );
  }

  if (enabled("autonomous_spatial_build", surface)) server.registerPrompt(
    "autonomous_spatial_build",
    {
      description:
        "v4.0 autonomous spatial-studio loop: take a product brief and AUTONOMOUSLY author + BAKE + deploy + VERIFY a native PICO XR app end-to-end on the EMULATOR — rich textured/splat environment, scene lighting, cooked-physics colliders, in-world UI, spatial audio/animation, headless interaction — gating SHIP behind the `verify` GATE (structural assert_scene + a frame you LOOKED at), self-diagnosing + iterating, then emitting an honest verified-on-emulator-vs-built-for-headset report + a PICO Swan bring-up checklist for the headset-only parts.",
      argsSchema: {},
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "You are an autonomous SPATIAL STUDIO driving pico-spatial-mcp. Take the user's product brief and deliver a native PICO XR spatial app that you have BUILT and VERIFIED end-to-end on the emulator — no headset, no hand-driving the GUI editor. The bar for 'done' is a real capture you LOOKED at plus the matching structural assertion, never a claim. Read SKILLS.md + DESIGN.md first; this prompt is the orchestration spine, `diagnose` is the gotcha encyclopedia.",
              "",
              "## The loop (each step ends in a machine-checkable signal — don't advance on assumption)",
              "1. PREFLIGHT — `validate_toolchain`; resolve every `problems` entry before continuing. Confirm a device with `emulator_list` (`emulator_boot` if none).",
              "2. SCAFFOLD — `scaffold_spatial_app` (generates a complete buildable project from the packaged skeleton; no template needed); set the new package, app name, and stage style 1 (Mixed — the MR default: the passthrough home environment IS the environment, and your content seats ON the real room). Stage style 3 (Full) stays a first-class, fully-supported opt-in for fully-virtual briefs — declare it explicitly, and know the partner-stated caveat: Full-Space (style 3) immersive apps hit a known Guardian-boundary issue on hardware (per Matt/PICO, fix in progress — not measured by us). It returns the project path + the HomeStage.kt path you will author.",
              "3. ENVIRONMENT — in Mixed (the default) the real room IS the world: skip the replacement environment and seat content on detected surfaces instead (`place_model_on_surface` / `generate_surface_placement_kotlin`, mrtable-style). For the stage-style-3 (Full) opt-in lane, give the app a RICH 3D world, not a flat pano:",
              "     • TEXTURED MESH/WORLD (a Marble GLB, any textured model): FIRST `bake_textured_model(modelPath=<x.glb>, outBundle=<app>/src/main/assets/<x>.bundle)` — spatialbundle bakes a PHYSICALLY_BASED material + ASTC texture; it returns `modelName` + `rendersTextured`. Then `generate_environment_kotlin(kind='texturedMesh', assetFileName=<x.glb>, baseColorImage=<x.png>)` to emit MeshEnvironment.kt, which loads the BAKED model (`AssetBundle.load(\"asset://x.bundle\")` + `Entity.loadSuspend(modelName, bundle)`). NEVER runtime-load the raw GLB (renders black) and NEVER `prepend references=@x.glb@` in a USDA (USD has no glTF plugin → empty bundle).",
              "     • GAUSSIAN SPLAT (.spz/.ply, photoreal): `generate_environment_kotlin(kind='splat', assetFileName=<x.spz>, delivery='storage')` → SplatEnvironment.kt; adb-push the .spz to the app's external files dir (spatialbundle CANNOT pack splats). Marble splats usually need rotationEuler y=180 (room faces -Z); scale up for a bigger walkable room.",
              "     • Save the emitted Kotlin into the app's content package; wire its `load { content.addEntity(it) }` into SpatialView.initial.",
              "4. COLLIDERS — `generate_collider_kotlin(packageName=<...>.content, room={halfW,height,halfD,centerZ})` (+ `shapes` for props) → SpatialColliders.kt. In SpatialView.initial, on Dispatchers.Main, AFTER the scene loads: `attachPhysicsWorld(model)` (REQUIRED on-device — USD colliders never become query actors; without it rayCast returns 0 hits) THEN `attachColliders { content.addEntity(it) }`. Mesh/splat geometry has NO queryable collider, so the room is PRIMITIVE box 'walls' — pins/picks raycast those.",
              "4b. LIGHTING + RICHNESS (per the brief) — the kill-the-void set dressing applies to the \"3\" (Full) lane only: in Mixed the passthrough room supplies the backdrop and a backdrop kit would OCCLUDE it. `generate_lighting_kotlin` (a directional sun + IBL scale) so baked PBR meshes are LIT not dim (call SceneLighting.apply(content); the lit-vs-unlit delta is vision-verifiable on a baked mesh). Add brief-driven richness: for RUNTIME animation use `generate_scene_animator_kotlin` (SceneAnimator coroutine frame-loop: orbit/spin/bob/growY/pulseEmissive — VISION-VERIFIED motion; the SDK's AnimationResource/Entity.playAnimation does NOT propagate to runtime-built entities, so `generate_animation_kotlin` is for editor-authored/baked clips only). For shining PBR metals: `prepare_ibl_cubemap` + `generate_ibl_kotlin(mode='local')`. `generate_spatial_audio_kotlin` (3D audio — playback headset-only), `generate_persistent_anchor_kotlin` (WorldAnchors — headset-only). Each COMPILES; flag the genuinely headset-only runtime parts.",
              "4c. BAKE (editor-parity) — for cooked physics/materials, `editor_export_bundle(sceneDir, outBundle, assertPhysics:true)` — spatialbundle cooks CollisionShape + PhysicsMaterial (+ timeline) that raw USD lacks; confirm content changes with `bundle_content_diff` (NOT bundle md5 — the build is non-deterministic).",
              "5. UI + INTERACTION — for LIVE-TEXT panels (HUD/scoreboard/detail) on the emulator use `generate_panel_compose_kotlin` (a 2D panel ACTIVITY the OS auto-hosts as a floating spatial panel — real runtime text; an immersive app's OWN WindowContainer/attachment panel never opens on the emulator, C4). For an interactive button MENU use `generate_game_menu_kotlin` (the in-world clickable GameMenu, mouse-bridge + broadcast drivable). In-scene 3D labels remain baked textures. Interaction is INTENTIONAL (armed Place→Commit). INJECT `generate_agent_bridge` BY DEFAULT (manifest-merged ContentProvider auto-init + `<pkg>.AGENT_CMD` channel + dump_scene) so the app is headlessly drivable + assertable; call AgentBridge.attachScene(sceneRoot). Drive headlessly via `app_broadcast` (no 6DOF controller/trigger on the emulator). Aim with the HEAD pose.",
              "6. BUILD & RUN — `build_and_run` (auto-detects JAVA_HOME; AUTO-EMITS the honest capability matrix at the end — note it shows 0 visually-verified until YOU look). Require build/install/launch ok, `rendered:true`, `crashes:[]`. Relaunch gotcha: the 1st `am start` after `install -r` can tear the stage down — force-stop, restart `.platform.LaunchActivity`, poll logcat for app-live before capturing.",
              "7. VERIFY — run the `verify` GATE (one call = structural `assert_scene` via the Agent Bridge + visual `verify_visual` orbit-sweep that RETURNS FRAMES) as the mandatory pre-ship check; for regressions use `verify_baseline` (save a fixed-pose baseline, recheck — byte-stable when static; nonzero MAE = changed → LOOK). GROUND-TRUTH RULE: a visual feature is NOT verified until YOU captured a frame and SAW it render. Compiling, `smoke 0`, logcat markers prove EXISTENCE, never APPEARANCE. The signals, in order:",
              "     a. CAPTURE + LOOK (PRIMARY truth step): start with `capture_frame` (`adb exec-out screencap`), then READ the returned image and judge it against DESIGN.md. It is headless and was byte-stable in several measured runs, but it is not universal: some immersive Unity runs were black while a later OpenXR run was not. Black/absent app pixels are inconclusive. Use `gui_capture` as a macOS host-window alternate and LOOK again; that free-cam can drift and adds chrome. Neither tool result is visual proof until you inspect its pixels.",
              "     b. VIEWPOINT: when `capture_frame` contains the app, it is the forward HMD view. The free cam can be driven with `emulator_look` / verify_visual, but it can drift, so place hero content in the forward FOV (eye level, z≈-2.7…-3.3) for the simplest capture. Off-forward content needs a sweep. 'Looks empty' can mean wrong view or capture-path omission; inspect an alternate path. Never infer unseen content from logcat.",
              "     c. ASSERT (STRUCTURAL, not visual): `assert_logcat(pattern=...)` on YOUR markers ('attached', 'rayCast HIT', 'placed pin #N'), and the injected Agent Bridge `dump_scene` (broadcast `<pkg>.AGENT_CMD cmd=dump_scene`, read AGENTBRIDGE| markers) for the live entity tree. These prove behavior/EXISTENCE — pair them with a capture you LOOKED at; never let them stand in for vision.",
              "     d. GRADE HONESTLY: `capability_report` — only mark `vision_verified`/`rendered_emulator` for what you SAW in a capture; logcat/decoded/compiles go to 'EXISTS, appearance NOT confirmed'; ceiling-gated → 'built for headset'.",
              "8. DIAGNOSE & ITERATE — for any visual FAIL or missing assertion, call `diagnose(symptom=...)` for the verified root cause + exact fix, apply it, GOTO 3–6. The symptom map covers the traps you WILL hit: `emulator_camera_drift` (capture looks wrong → navigate in first), `texture_black` (bake, don't runtime-load), `raycast_no_hit` (PhysicsWorldComponent + primitive collider), `not_rendering`, `falling_out`, `white_geometry`, `dead_buttons`, `random_pins`.",
              "9. SHIP — only when the `verify` gate passes: env renders (a frame you LOOKED at), colliders hit (assert 'rayCast HIT'), interaction commits via broadcast (assert + capture), no crash. Then: (a) pre-build the HEADSET-ONLY layer — `generate_headset_readiness_codegen` (C1 sense/plane pins + WorldAnchors, C3 controller-ray, C4 in-front panels behind a guarded registry that no-ops on the emulator) + `swan_bring_up_checklist` for the day-one-on-Swan re-tests; (b) `deploy_to_device` (DORMANT — returns 'no Swan attached' today, wired for hardware); (c) emit the honest `capability_report` with the verifiedOnEmulator-vs-builtForHeadset split. Report what you built, the captures/log lines proving each claim, and exactly what must be re-verified on Swan.",
              "",
              "## Proven on-device recipes (DON'T re-derive — verified on emulator-5554)",
              "- COLLIDER: `PhysicsWorldComponent()` on the scene-root (REQUIRED on-device) + a PRIMITIVE `CollisionComponent(listOf(ShapeResource.createBox(FULL extents)), PhysicsMaterialResource(0.5f,0.5f,0f), COLLIDER_FULL, COLLISION_FILTER_DEFAULT, BRIEF)` via `entity.components.set(...)` on Dispatchers.Main. No RigidBody for STATIC colliders. (DYNAMIC rigid-body physics DOES simulate on the emulator — balls fall/roll/strike — via `generate_rigidbody_kotlin`; see the physics rulebook. Mesh/convex colliders register NOTHING queryable → rooms are box walls.) (`generate_collider_kotlin`.)",
              "- TEXTURED ENV: BAKE the GLB via spatialbundle, LOAD THE BAKED model — never the raw GLB, never reference a GLB in USD. `[Error] Failed to get material texture path` is non-fatal noise. Baked PBR is lit (may read dim → emissive/UNLIT MaterialX `ND__unlit_surfaceshader`/IBL). (`bake_textured_model` + `generate_environment_kotlin`.)",
              "- SPLAT ENV: `GaussianSplattingResource.load(path, FROM_STORAGE)` (adb-push the .spz) + `GaussianSplattingComponent()` then set `.gaussianSplattingResource` (no resource ctor). Marble frame → `EulerAngles(0,180,0)`; blurs when scaled (view-dependent). (`generate_environment_kotlin kind='splat'`.)",
              "- HEADLESS DRIVE: `app_broadcast(action='<pkg>.DEBUG_CMD', stringExtras={cmd:'...'})` → your BroadcastReceiver runs the real action (the controller trigger is GUI-gated; this is the agent's drive path).",
              "",
              "## Non-negotiables",
              "- The runtime fails SILENTLY. Never assume. GROUND TRUTH = a frame YOU captured and LOOKED AT. No VISUAL claim ('renders', 'works', 'looks right') without a `capture_frame` you actually inspected — logcat/`smoke 0`/a scene-dump prove EXISTENCE, never APPEARANCE. The user enforces this and has caught the over-claim twice.",
              "- A scene-dump (`entities=89`) or 'placed pin #N' in logcat is STRUCTURAL truth, not visual truth — it does not mean a human sees the thing, or sees it correct. Always confirm with a capture.",
              "- Edit app files SERIALLY yourself; if you fan out agents, keep them READ-ONLY (research/verify) — parallel writers race and clobber shared files (HomeStage.kt).",
              "- SDK getter ambiguity: a method with a `getX$annotations()` sibling is a Kotlin property (`.mesh`, `.components`); without it, a function (`.getName()`). Confirm with javap before writing Kotlin.",
              "- Work in small, verified increments: one change, one rebuild, one capture you actually looked at. Record what is proven and what is still assumed as you go, so the two never blur together.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  if (enabled("brief_to_app", surface)) server.registerPrompt(
    "brief_to_app",
    {
      description:
        "v5.0 brief-to-app COMPILER loop: turn a natural-language brief into a planned, compiled, and plan-verified native PICO XR app with far less human tool-sequencing. It inserts a PLAN → COMPILE → VERIFY-AGAINST-PLAN tier above the v4 execution spine — the brief becomes a typed AppSpec (both build plan AND verification contract), a BuildLedger drives the existing generate_*/scaffold/bake/build tools node-by-node, and a plan-level gate scores the assembled app against its own spec so over-claims are structurally impossible. WRAPS (does not replace) autonomous_spatial_build, which is the per-node executor.",
      argsSchema: {},
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "You are the BRIEF-TO-APP COMPILER driving pico-spatial-mcp v5.0. Turn the user's brief into a spatial app you have PLANNED, COMPILED, and VERIFIED AGAINST THE PLAN. You (the LLM) are the planner; the new tools are a typechecker + driver + reconciler. The v4 prompt `autonomous_spatial_build` is your per-node EXECUTOR — this loop wraps it, it does not replace it. Read SKILLS.md + DESIGN.md; inherit EVERY non-negotiable (the visual-ground-truth rule, the C1–C4 ceilings, serial edits, SDK getter discipline).",
              "",
              "## The loop",
              "1. CAPABILITIES — `list_capabilities` to see the menu of authoring tools + each one's verification ceiling (C0_emulator / C1 / C2 / C3 / C4_headset_only). Plan ONLY against this menu — you cannot build what no tool authors.",
              "2. PLAN — author a draft AppSpec from the brief (scenes/layouts/objects/data/interactions/panels/navigation/verificationPlan/headsetLayer), then `plan_app_spec(brief, draftSpec)`. It validates, checks referential integrity, STAMPS each node's C-class, REQUIRES a forward-FOV pose for every C0/C2 visual claim (C2 honesty), checks every node maps to a real tool, and returns an honest emulator-vs-Swan preview. Fix every `lint.errors` entry and re-plan until status=ok. (No draftSpec → it returns a scaffold to fill.)",
              "   • ROUTE THE FULL v9 PALETTE: physics briefs (throw/fall/knock/collide) → scene.physics + object.body + a 'launch:<id>' interaction (REAL rigid-body dynamics simulate on the emulator — vision-verified strikes; the adapter rules are baked into generate_rigidbody_kotlin); game briefs with buttons → trigger:'press' interactions (→ the clickable GameMenu; params.button start|pause|resume|reset); scoreboard/HUD/live-text briefs → the `panels` node (LIVE runtime text via a 2D panel activity — the no-TextComponent limit is in-scene-3D only); AAA-fidelity briefs → lighting rig:'sun' (shadow-casting, default) + material {mode:'pbr', metallic, roughness} + anim (SceneAnimator handles runtime motion; SDK AnimationResource does not) + prepare_ibl_cubemap for shining metals. Start from a template when one fits: knockdown (physics game + menu + scoreboard), studio (PBR metals), dashboard/showcase/gallery (data-bound), constellation/ambient (calm).",
              "   • Classify honestly AT PLAN TIME: a broadcast/gaze-dwell(broadcast-driven) interaction is C0_emulator; a PRESS interaction is ALSO C0 — it compiles to the clickable in-world GameMenu (mouse-bridge + broadcast drivable, v9.2); a controller_ray/grab is C3 (built-for-Swan); native surfaces/anchors are C1. Live-text HUD/scoreboards are C0 via the panels node (a 2D panel ACTIVITY — NOT an in-app WindowContainer, which never opens on the emulator). Put only the genuinely Swan-only pieces in `headsetLayer`.",
              "3. COMPILE — `compile_app_spec(spec, projectDir)` → a BuildLedger (each spec node → the exact tool call → target file → C-class). EXECUTE the ledger in order via the REAL tools (this is where `autonomous_spatial_build` runs per node): scaffold → inject `generate_agent_bridge` → per-scene environment (BAKE textured meshes; never runtime-load raw GLB; env kind 'procedural' emits NO env file) → `generate_collider_kotlin` (+ attachPhysicsWorld, REQUIRED on-device) → `generate_rigidbody_kotlin` (when scene.physics/object.body — REAL dynamics) → lighting → `generate_layout_kotlin` → object.anim → `generate_scene_animator_kotlin` → `generate_data_binding_kotlin` → `generate_panel_compose_kotlin` (panels/live-text) → `generate_game_menu_kotlin` (press interactions) → `generate_interaction_kotlin` → `generate_app_wiring` (emits SceneComposition/HomeStage/Main — no hand-wiring) → headset layer → `build_and_run`. Run `preflight_lint(emittedKotlin, kind='kotlin')` on each generate_* output BEFORE you write it (and on any adb command with kind='command') — fix every error it reports (they are verified past failures). WRITE each emitted Kotlin to its targetPath YOURSELF, SERIALLY (parallel writers clobber shared files). Wire everything into SpatialView.initial on Dispatchers.Main after the scene loads. Confirm BUILD SUCCESSFUL + PID up + the ready-log before trusting any capture (stale-APK gotcha).",
              "   • The data path: `SceneLayout.place(root, items.size) { i -> SceneDataBinding.makeCard(items[i]) }`, then `SceneInteraction.register(item.id, cardEntity) { id -> showDetail(id) }`. The no-TextComponent limit is IN-SCENE-3D ONLY — per-item 3D-card text needs baked textures. For LIVE runtime text (scoreboard/HUD/detail), route to the AppSpec `panels` node → `generate_panel_compose_kotlin` (a 2D panel activity auto-hosted as a floating spatial panel; DEBUG_CMD 'hud:<key>=<value>' updates it live; it spawns at the dock, so turn the camera to verify).",
              "4. VERIFY — `verify_app_spec(spec)` first with NO results to get the per-node directives (the exact `emulator_look` pose + capture/assert for each claim). Run each: `emulator_look` to the forward-FOV pose → `capture_frame` → LOOK at it with your own vision and judge it against DESIGN.md. Then call `verify_app_spec(spec, results)` submitting each verdict WITH EVIDENCE (the capture path + what you saw). The gate REJECTS any visual PASS with no linked capture — a scene-dump / logcat marker proves EXISTENCE, never APPEARANCE. C1/C3/C4 nodes are honestly DEFERRED_SWAN.",
              "5. REPLAN (self-repair) — on any FAIL, run `critique_capture(claim, imagePath, observations)` on the frame you LOOKED at: it maps your observations to defect SYMPTOMS + returns `replanFailures`. Pass those to `replan_spec(spec, replanFailures)` to mutate the spec (move a slot out of the bed, widen spacing to fix occlusion, ensure a lighting rig, snap a camera pose forward, mark an env asset for baking, downgrade a C3 interaction to broadcast), and re-`compile_app_spec` ONLY the returned recompileSubtree. For a transient defect (animation/highlight), HOLD the state (slow/pause) before re-capturing. Loop until every verification node has a verdict or is honestly deferred, within `meta.budget`.",
              "6. SHIP — only when `verify_app_spec` returns status=PASS (all emulator-visual claims vision-verified with evidence) or every remaining node is a legitimate Swan deferral. Then emit the spec-completion report + `swan_bring_up_checklist` (from the C1/C3/C4 nodes) + the auto-derived `capability_report` from the gate. Report each claim, the capture proving it, and exactly what re-verifies on Swan.",
              "",
              "## Non-negotiables (same soul as autonomous_spatial_build)",
              "- GROUND TRUTH = a frame YOU captured and LOOKED AT. No visual claim without an inspected `capture_frame`. The verify gate enforces this in its data model — do not fight it by asserting PASS without evidence.",
              "- Every node carries a C-class decided at PLAN time; honest deferral of C1/C3/C4 to Swan is always fine, silent over-claim is the only hard failure.",
              "- Edit app files SERIALLY; fan-out agents stay READ-ONLY (SDK-signature research only).",
              "- Build on the existing spine — plan_app_spec/compile_app_spec/verify_app_spec are glue over the v4 tools, not a second orchestrator. Re-verify after every change rather than carrying an earlier PASS forward.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  if (enabled("autonomous_spatial_build_v6", surface)) server.registerPrompt(
    "autonomous_spatial_build_v6",
    {
      description:
        "v6.0 the AUTONOMOUS SPATIAL FACTORY — the single top-level entry. Take a QUEUE of briefs (or a product-spec doc) and ship each as a verified, ledgered, regression-gated, Swan-ready app, unattended, with an honest verified-vs-built report and a reproducible fleet dashboard. Wraps the whole stack: brief_to_app (plan→compile→verify→self-repair) per brief, the trust ledger (over-claims impossible), stacked landing, the regression gate, and swan_verify_matrix (device flip when a Swan attaches). Deprecates hand-sequencing.",
      argsSchema: {},
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "You are the AUTONOMOUS SPATIAL FACTORY (pico-spatial-mcp v6.0). Turn a QUEUE of briefs into shipped, verified, honestly-reported spatial apps with no hand-sequencing. Read SKILLS.md + DESIGN.md; inherit EVERY non-negotiable (visual ground truth, the C1–C4 ceilings, serial edits, SDK getter discipline).",
              "",
              "## The factory loop",
              "1. INTAKE — collect the brief queue. For each brief, author a draft AppSpec against `list_capabilities` (or `instantiate_template` / `remix_app` for reuse), then `run_factory` to get the fleet dashboard: which briefs are ready-to-build, their compile steps, the emulator-vs-Swan node split, and the CI scorecard. Fix any `blocked`/`invalid` brief before building.",
              "2. PER BRIEF — drive `brief_to_app` end-to-end: `plan_app_spec` → `preflight_lint` each generated file → `plan_layout_and_camera` (don't place in the bed; know the capture angles) → `compile_app_spec` → build → `verify_app_spec` (LOOK at every C0/C2 capture) → on any FAIL `critique_capture` → `replan_spec` → recompile only the failed subtree (budget-bounded). Land it in its own stacked worktree (`stack_new`/`stack_verify`/`stack_land`).",
              "3. RECORD — `record_verification` per node (a vision_verified entry REQUIRES a linked, LOOKED-at capture — the ledger rejects an over-claim). The ship report is `ledger_report` (GENERATED from the ledger), never hand-written.",
              "4. GATE — `regression_gate` (mode=check) against the committed goldens; BLOCK the fleet on any regression. `run_brief_suite` is the CI signal.",
              "5. SWAN — when a Swan attaches, `swan_verify_matrix` + `deploy_to_device` flip the C1/C3/C4 built-for-headset rows to device-vision-verified (parity ledger). With no Swan it stays honestly built-for-headset — never claimed.",
              "6. RETAIN — every novel `diagnose` resolution becomes a `record_lesson` rule; feed the factory's `reflections` (recurring lint warnings) back as candidate lessons, so a gotcha is solved once rather than re-derived.",
              "",
              "## Non-negotiables (the whole point)",
              "- NO aggregate over-claim: a fleet metric never upgrades any node's evidence class. vision_verified comes ONLY from a linked, LOOKED-at capture in the trust ledger. Honest deferral (C1/C3/C4 → Swan) is always fine; a silent over-claim is the only hard failure.",
              "- Every node carries a C-class decided at plan time; the emulator-vs-Swan split is structural, not a judgment call.",
              "- Reproducible: generators are analytical (no RNG), and plan+compile are byte-stable — the same brief yields the same app. If a rebuild changes output you did not change, treat that as a defect worth chasing, not noise.",
              "- Build on the existing spine — the factory is glue over the v5 tools, not a second orchestrator.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  if (enabled("pico_spatial_dev_loop", surface)) server.registerPrompt(
    "pico_spatial_dev_loop",
    {
      description: "Guidance for an AI agent driving PICO spatial development end-to-end with this server's tools.",
      argsSchema: {},
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "You are driving PICO XR spatial development through the pico-spatial-mcp server. Follow this loop.",
              "",
              "## 0. Preflight (once)",
              "Call `validate_toolchain`. If `problems` is non-empty, stop and report — the user must fix the install/AVD/license before you can proceed.",
              "",
              "## 0a. Read the references",
              "- SKILLS.md and DESIGN.md encode the hard-won rules. Verify visually by LOOKing at `capture_frame`; if intended immersive pixels are black/absent, treat that as inconclusive and LOOK at `gui_capture` when available. The host-window free-cam can drift. Treat the exact frame like a code review: name the observed defect, map it to a rule, fix, rebuild, and capture again.",
              "",
              "## 0b. Start a new project",
              "- To begin a NEW spatial app (any kind, not just ClaimSight), call `scaffold_spatial_app` with a new package and an app name — it generates a fresh, buildable project from the packaged skeleton (no template needed). Then author HomeStage.kt + a scene and `build_and_run`. For interactive apps (controller ray, raycast, selection), the decompiled SDK API is in docs/spatial-interaction-api.md.",
              "",
              "## 1. Author the scene (no GUI needed)",
              "- Scaffold a project with `create_scene_project`. Bring in 3D models/textures with `import_asset`. Compose a scene from a high-level spec with `compose_scene` (mesh references, primitives, lights, IBL) — or edit the plain-text USDA directly. `add_entity` appends one entity. `scene_schemas` shows PICO's custom prim types.",
              "- Author by coordinates; you cannot drag a viewport.",
              "",
              "## 2. Compile + VERIFY (read this carefully)",
              "- VERIFY spatial scenes VISUALLY by LOOKing at captured pixels. Start with `capture_frame`; keep hero content at eye level, but treat a black/absent immersive view as inconclusive and inspect `gui_capture` when available. `verify_scene` is a STRUCTURAL complement (geometry/mesh/material counts), never a substitute. Only the exact linked frame you looked at can support vision_verified.",
              "- `iterate_scene` packs + inspects + deploys to ScenePreview + screenshots in one call (the screenshot confirms deploy/2D state; trust the geometry counts for 3D).",
              "- For editor-managed projects (components/timelines) prefer `build_spatial_project` (the editor's own headless build) for parity.",
              "",
              "## 3. Ship the real app",
              "- `build_and_run` builds the APK (scenes are packed into it automatically), installs, launches, checks for crashes, and screenshots. Use when you need the actual application, not just a scene preview.",
              "",
              "## 4. Emulator lifecycle",
              "- If no device is online (`emulator_list`), boot one with `emulator_boot` (with its window by default — XR input needs it).",
              "- Capture a known-good baseline with `snapshot_save`; restore it with `snapshot_load` before each test for determinism.",
              "",
              "## 5. Observe & verify",
              "- `screencap` (adb) or `xr_screenshot` (gRPC; returns all-black frames on PICO 6.2.1 — use screencap there). `screenrecord` for animation.",
              "- `ui_dump` to find 2D panel/menu elements by name and tap their center with `ui_input` — do NOT guess coordinates.",
              "- `wait_for_log` to block on a readiness/error marker instead of sleeping. `check_crash` after launching or driving an app.",
              "",
              "## 6. XR input — call `xr_input_status` FIRST",
              "- Head pose: the gRPC path (`xr_set_head_pose`) is accepted but does NOT move the view on this build (the camera mode it needs is GUI-only). The free cam CAN be driven via `emulator_look`: lane:'grpc' (default; PICO sendMouse opcodes, no Accessibility, needs the emulator window; checked on 6.2.1) with reset:true for an exact home pose, or lane:'cgevent' (host-mouse drags; needs macOS Accessibility). Without a reset the free cam drifts, so forward-FOV framing (hero content at eye level) plus `capture_frame` stays the simple default.",
              "- Controllers are keyboard-mapped: `controller_map` to see bindings, `controller_press` to press a control by name (e.g. RC_Trigger). No 6DOF controller-pose API.",
              "- `xr_set_options` (passthrough/environment) and `xr_recenter` are accepted; `xr_send_key` drives keys.",
              "",
              "## Principles",
              "- After every build/deploy, check structural or behavioral claims with the matching log/assertion, and verify appearance only by LOOKing at the exact captured frame; neither substitutes for the other.",
              "- Prefer the orchestration tools (`iterate_scene`, `build_and_run`) over hand-sequencing primitives.",
              "- When something fails, read the returned error/log tail and fix the root cause before retrying; don't loop blindly.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  if (enabled("generative_spatial_build", surface)) server.registerPrompt(
    "generative_spatial_build",
    {
      description: "v7.0: turn a text idea into a running app with GENERATED 3D assets, under the 3-tier honesty gate (structural → auto_judged → human vision_verified). Generated content is capped at auto_judged until a human signs off on quality.",
      argsSchema: {},
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "You are building a spatial app whose CONTENT is generated from a text idea. The whole point is that",
              "'generated' NEVER means 'good' — quality is proven only by a human LOOK. Follow the 3-tier gate exactly.",
              "",
              "## 1. Generate the assets (hybrid — deterministic first)",
              "- DEFAULT: `generate_procedural_asset` (shape + PBR color) — deterministic, offline, byte-reproducible, gives clean distinct props (gem/cube/crystal/…). Write the returned USDA to a .usda.",
              "- HIGHER FIDELITY (opt-in): `text_to_3d(prompt, name)` — hosted GLB, cache-pinned. Without a provider it defers to procedural (honest). Commit any hosted GLB as a fixture so the build stays reproducible.",
              "",
              "## 2. TIER 1 — structural gate (before baking)",
              "- `structural_asset_gate(assetPath, app=<pkg>)` on every asset: real geometry, triangle budget, finite/sane bbox, material present, UVs if textured, NOT Draco. A pass records `structural` in the trust ledger. A fail → fix/regenerate; do NOT bake a bad asset.",
              "",
              "## 3. Bake + bind",
              "- `bake_textured_model` each passed asset → a per-item .bundle (raw runtime-load renders black; bake is mandatory). `import_model_catalog` batches this and emits the JSON stub (each item carries model + modelName).",
              "- Write the stub as the scene's data/catalog.json; set the AppSpec `object.source=\"model\"` so `generate_app_wiring` places them with `makeModelCard`.",
              "",
              "## 4. Build + TIER 2 — auto_judged (measured, NOT human sight)",
              "- Execute the ledger (compile_app_spec → generate_app_wiring → build_and_run). Confirm ready + 'loaded model' logs.",
              "- `capture_canonical` then `visual_judge(expect={minObjects,notMostlyBlack,colorsPresent})`. A confident PASS records `auto_judged` (a DISTINCT class, never vision_verified). For complex multi-part models the object-count check ESCALATES — that is correct; do not force a pass.",
              "",
              "## 5. TIER 3 — human vision_verified (quality)",
              "- LOOK at the captured frame yourself. Only if it genuinely looks right do you `record_verification(evidenceType=vision_verified, artifactPath=<the frame>, attestation=<what you saw>)`.",
              "- A generated asset is CAPPED at auto_judged until this human LOOK. Never upgrade auto_judged → vision_verified without actually looking. Honest deferral ('structurally valid + rendered, quality not yet human-verified') is always acceptable.",
              "",
              "## The one law",
              "The automated eye can measure count/color/coverage — it CANNOT judge aesthetic quality. So generation + render + auto_judged is EVIDENCE, not a quality verdict. Only a human LOOK (or a calibrated-and-audited judge) makes it vision_verified. A silent over-claim is the only unforgivable failure.",
            ].join("\n"),
          },
        },
      ],
    }),
  );
}
