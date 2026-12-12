# Visual regression tests

Catch layout regressions by rendering each screen on device, screenshotting it once the display has settled, and pixel-diffing against a committed baseline. Scoped **only** to what the rendered layout looks like — it does not drive the UI or assert behaviour (that's the acceptance/E2E layers). A key goal is verifying the **safe area is respected** — that nothing is occluded by the camera notch / Dynamic Island.

## Running it

```bash
# Capture every screen, diff against baselines, fail on any difference.
npx grunt --platform=ios --simulator visual-test
npx grunt --platform=android --simulator visual-test

# Refresh baselines (commit the result) after an intended visual change.
npx grunt --platform=ios --simulator --update visual-test

# One screen, labelled baseline set, report-only (don't fail the build).
npx grunt --platform=ios --simulator --grep=Menu --device=iphone-16 --advisory visual-test
```

Flags: `--update` writes captures over the baselines, `--grep=<Name>` captures one screen, `--device=<label>` selects the baseline set (baselines are renderer-specific — see below), `--advisory` reports diffs without failing.

Without `--device` the label is **derived from the device that rendered the run** (`iPhone 17 Pro Max` → `iphone-17-pro-max`), so a local run lands in the same baseline set CI uses for that device and two simulators never share one. The OS version is deliberately dropped — a point release doesn't warrant a fresh baseline set.

The handshake directory is cleared by the **host, before the app is launched**. It outlives the app, so a previous run's markers are still there when the host starts polling — and a leftover `capture-done` reads as "this run has finished", making the host pull the previous run's screenshots, report them as this run's, and terminate the app part-way through capturing. The runner wipes the dir at startup too, but that can't prevent it on its own: the host can read the dir before the app gets to it, and does. Clearing it while nothing is running is the only race-free moment.

## How it works

1. A dedicated run mode. `index.js` dispatches on the `visual_capture` launch arg (set by `--visual`/the `visual-test` task) to [`VisualCapture.js`](../../walta-app/app/controllers/VisualCapture.js) instead of the app or the mocha runner — reusing the test-sim binary. See [`RuntimeMode`](../../walta-app/app/lib/util/RuntimeMode.js).
2. Capture. [`spec/visual/captureScreens.js`](../../walta-app/app/spec/visual/captureScreens.js) renders each entry in [`spec/visual/manifest.js`](../../walta-app/app/spec/visual/manifest.js) with its spec fixtures (no live GPS/network/navigation) and settles. By default the **host** then grabs the actual simulator/emulator **framebuffer** (the runner holds the screen and emits a `VISUAL_FRAMEBUFFER_READY` marker). A screen can opt into an in-app `view.toImage()` snapshot instead with `capture: "toimage"`.
3. Settle gate. [`waitForStable`](../../walta-app/app/lib/util/waitForStable.js) re-captures until two consecutive `toImage()` blobs are the same size. This is essential: `postlayout` fires *before* lazy tiles (Speedbug) and async photos (TaxonDetails) finish drawing, so capturing on `postlayout` alone yields blank frames. (`toImage()` is used only as the settle signal here — it reflects native layout cheaply.)
4. Collect + diff. The `visual-collect` grunt task streams the device log: on each `VISUAL_FRAMEBUFFER_READY` it screenshots the frame (iOS `simctl io`, on a device turned landscape where the toolchain allows it; Android `adb screencap`), and on `VISUAL_CAPTURE_DONE` it pulls any `toimage` PNGs (iOS `simctl get_app_container`; Android `run-as` tar stream, since the app dir isn't world-readable). Each is diffed against the baseline with [`compareScreenshots`](../../build-utils/visual/compareScreenshots.js) (pixelmatch); mismatches get a baseline/actual diff image for the CI artifact.
5. Report. The run is recorded as `results.json` and its baselines copied in beside the captures ([`persistRun`](../../build-utils/visual/persistRun.js)), then [`buildReport`](../../build-utils/visual/buildReport.js) renders `builds/visual/report.html` — see below.

## The review page

Every run writes `builds/visual/report.html` — pass or fail, since a failing run is the one whose report you want to open. It is a **gallery**: one row per screen, one column per platform/device, so a whole matrix can be scanned side by side for anything that looks odd rather than opened one PNG at a time.

- **Layer switch** — flip the whole gallery between Capture, Baseline and Diff. On the Diff layer only the screens that actually differ stay lit; the rest dim to their capture.
- **Column headers** carry the baseline set, the device that actually rendered it and when — so a run left over from an earlier session is obvious rather than read as part of the same matrix.
- **Needs a look** — hides rows where every device matched.
- **Click a cell** for baseline / capture / diff side by side, then `←` `→` across devices and `↑` `↓` across screens. The open cell goes in the URL hash, so a link points at exactly the cell you are asking about.
- Statuses are `pass`, `fail`, `new` (no baseline yet), `missing` (the run failed to capture it), `updated` (`--update` wrote it), and `absent` (that leg never captured this screen — a coverage gap, shown rather than hidden). Across one CI run `absent` should be rare; a wall of it means the columns come from different runs, which the capture times in the headers will show.

The page links its images by relative path and sits at the root of the captures tree, so it travels with them as one artifact; open the downloaded folder's `report.html`, not the file alone.

**In CI** each matrix leg renders its own page into its `visual-<platform>-<label>` artifact, and the `visual-report` job merges every leg into one tree and uploads the whole-matrix gallery as **`visual-review`** — that is the one to download to review a PR's rendering across both platforms and all screen sizes at once. The root-level `report.html` is also what pins each leg's artifact root at `builds/visual/`, which is what lets the legs merge back with their platform/device paths intact.

To re-render after unpacking artifacts by hand: `npx grunt visual-report`.

## Why framebuffer by default (not `toImage()`)

`view.toImage()` snapshots the Alloy view tree, *not* the OS compositor — so it can't show the notch / Dynamic Island cutout, and it can't capture WebView / video / map content (those render out-of-process). The framebuffer includes all of it, which is what lets the suite verify the safe area is respected (content clears the cutout) and diff WebView screens like About/Help. The cost is a per-screen host↔app handshake (the app holds each screen while the host grabs the frame) and iOS rotation; `toImage()` remains available per-screen (`capture: "toimage"`) for native screens where the notch is irrelevant and the extra speed matters.

## Adding a screen

**Every new screen gets an entry, in the same change that adds the screen** — and so does any state of it worth looking at, since a screen is only ever captured in the state the manifest puts it in. Add one entry to [`spec/visual/manifest.js`](../../walta-app/app/spec/visual/manifest.js), then `--update` to generate its baseline. An entry owns its whole world: `args()` seeds whatever the screen binds to and returns its open arguments, and `services()` contributes the collaborators its screen controller builds a view-model from. Reuse the setup from the screen's existing `*_spec.js`.

The app presents UI in three ways, and [`openEntry`](../../walta-app/app/spec/visual/openEntry.js) opens each the way the app does — the manifest spec and the capture runner share it, so the contract test exercises the real opening path:

| Entry | Shape | Opened as |
|---|---|---|
| Window | `{ name, args }` | Through the **View seam**, so a view-model-driven screen gets its screen controller. `Alloy.createController` alone builds the shell, and the window renders empty. |
| Modal | `{ name, args, host: "Menu" }` | The named host entry's window first, then the modal overlaid on it — so the capture shows the modal over the screen a user reaches it from. The host window is what gets captured. |
| Component | `{ name, args, wrap: true }` | Built directly and hosted in a full-size window, as its device spec does. For UI with no window of its own — the photo panel, the map, a question card. |

Other fields: `settle` (a longer frame-stability gate for lazy tiles / async photos), `loadMs` (time for WebView, map-tile or video content to render before the host grabs the frame), `capture: "toimage"` (in-app snapshot instead of the framebuffer), `screen` (the controller name, when it differs from the entry name), and `platform: "ios" | "android"` for a screen only one platform ever instantiates.

**Fixtures must be idempotent.** The runner opens every screen against one long-lived app and several entries share a fixture (three seed the sample history — the screen plus the two modals hosted on it). A fixture that only appends grows its data each time it runs and the capture drifts, so seed from a cleared state. `VisualManifest_spec.js` pins this.

## Every screen is captured in one landscape (iOS)

The app is landscape-locked, but iOS re-resolves *which* landscape per window while the device is flat — as a simulator always is. So screens in a single run settle in **different** landscapes, and two runs on the same device disagree. That has two consequences: the framebuffer has to be turned the other way to come out upright (a screen captured the wrong way round is a half-turn out), and the safe-area insets mirror, so the notch changes sides and no baseline holds.

The runner therefore pins the landscape it captures in (`CAPTURE_LANDSCAPE` in [`captureScreens.js`](../../walta-app/app/spec/visual/captureScreens.js)) rather than accepting whichever one a window picks. `TopLevelWindow` already pins each window it opens to the landscape in use, via `Alloy.Globals.lastLandscapeOrientation`, so the runner seeds that before opening each screen — re-seeded every time, because each window writes back the orientation it read once laid out. The capture runner's own window carries the same pin, for the first screen and for anything hosted outside `TopLevelWindow`.

**Don't try to detect the orientation instead.** Two properties look like they would say which way a screen went, and neither does:

- `Ti.Gesture.orientation` is the *physical* device orientation, which a simulator that has never been rotated reports as `UNKNOWN`.
- a window's `orientation` reports the *interface* orientation, which stays put while the window itself renders rotated — measured directly: with the runner's root window pinned to `LANDSCAPE_LEFT`, the first screen demonstrably rendered left (its capture came out a half-turn from the baseline) while reporting `LANDSCAPE_RIGHT`, as did every other screen in the run.

## The simulator device is turned landscape, not just the picture

The `visual-clear` task turns the device itself landscape before the app starts, so it lays out once at the size it keeps for the whole capture:

```sh
xcrun devicectl device orientation set -d <udid> landscapeLeft
```

`simctl` has no orientation command at all — this is `devicectl`, and it is a plain CLI, so it needs no Simulator.app (or DeviceHub.app) running.

**It requires Xcode 27.** `devicectl` addresses simulators only from that version on; earlier toolchains answer `The specified device was not found` for a simulator that is booted and right there, having looked for a physical device of that name. So the turn is asked for by the visual capture alone and reports rather than throws when it can't be done — every other leg boots a simulator too and none of them care which way up it is. A leg that could not turn its device says so in the log and captures the device as it booted, which on an iPad means the sideways, scaled window described below.

It is needed because a landscape-locked app on a portrait device is handled differently per platform, and only one of those is capturable. iOS hands an iPhone the whole display and draws the UI sideways into the portrait framebuffer — recoverable with a quarter turn. iPadOS keeps the display portrait and scales the app into a window on it, so the frame holds a shrunken, already-upright picture of the app surrounded by dead space; a quarter turn only lays that on its side. Turned landscape, every simulator gives the app its whole display the right way up, and iPad captures come back full-screen at full resolution instead of a scaled window.

The host's quarter turn (`img.rotate(90)` in [`IosSimulatorLauncher`](../../build-utils/IosSimulatorLauncher.js)) is what recovers an iPhone whose device could not be turned, and it fires whenever the frame comes back portrait. It is a **constant**, because the landscape is pinned at both ends: both directions produce a landscape image of the right size, so neither the shape nor code review can tell a wrong constant from a right one — only the pixels can. The direction is covered by a spec that marks a corner of the frame and asserts where it lands, and the run-to-run stability by comparing a capture against the reference *and* against the reference turned 180°.

Turning the device changes no iPhone pixels: the same leg captured with and against the turn came back identical on all 44 screens. Android needs none of this — the tablet AVD's natural orientation *is* landscape, and the phone AVDs rotate themselves because the app sets `screenOrientation="sensorLandscape"`. Pinning `user_rotation` there would turn the tablet into portrait.

## A capture is refused while something else is in front

The framebuffer holds whatever the OS composited, app or not — a system dialog over the screen makes a well-drawn frame of the wrong thing, and every later check passes it. So the collector asks Android which window has focus (`dumpsys window`, `mCurrentFocus`) and re-grabs rather than acking a frame taken behind a foreign one. iOS has no equivalent, so the check stays off there rather than guessing.

Waiting is right for an intruder that clears on its own — an app still arriving in the foreground is the common case. It is wrong for one that never clears: a tablet leg once spent two 600s attempts behind the same launcher window and uploaded no screenshots at all, with the app alive and signalling ready the whole time. After 15s behind the same window the collector therefore puts the app back in front (`bringToForeground`, an `am start` with no `-S`, so a run already under way is rescued rather than restarted) and goes on waiting. The host's own timeout stays the only clock.

## Baselines are renderer-specific

A baseline rendered on one simulator/emulator won't match a differently-rendered one (fonts, GPU), so baselines are generated in the environment that verifies them (CI) and committed under `visual/baselines/<platform>/<device>/`. Titanium has no runtime window resize — different screen sizes require different devices, so each device keeps its own baseline set.

The devices CI covers are declared **once**, in [`visual/devices.json`](../../visual/devices.json). The `visual-devices` job publishes it, the two capture jobs build their matrices from it with `fromJSON`, and the report reads it to know which columns to expect. **Add a device there, not in the workflow** (then commit that leg's first CI-rendered baselines). Each leg uploads its captures/diffs as `visual-<platform>-<label>`.

A declared device the runners **cannot** capture on carries a `ciSkip` naming the reason. It stays declared — it is still a baseline set someone can run locally, and still the record of the screen it renders at — but it drops out of the job matrices and out of the runs the report expects, so no column waits for a run that is never coming. The field *is* the reason: a test fails a skip that doesn't give one, so a leg can't quietly stop running behind a declaration that still reads as covering the screen. The iPad is skipped today because `devicectl` cannot address a *simulator* before Xcode 27, which no runner image offers yet, so the capture can't be turned landscape and comes out sideways. Both capture jobs take their matrix from [`build-utils/visual/ci-matrix.js`](../../build-utils/visual/ci-matrix.js), not from jq over the file — the skip rule has one tested definition rather than one in JS and one in yaml.

### Every size band has a device in it

Layouts are written per band — `[if=Alloy.Globals.isHighRes]`, `isXHighRes`, `isShort`, `isSquare`. **A band with no device in the matrix is a set of rules nothing ever renders and no baseline ever covers**, so `visualDevices_spec.js` fails the build when one appears: the bands come from [`screenMetrics.BANDS`](../../walta-app/app/lib/util/screenMetrics.js), not from a list in the test, so adding a band to the app is adding a red test until a device renders it. The way out is a device **or** retiring the band — both are real answers; a band nothing reaches is dead code (a `isLowRes` band for screens under 300dp was retired that way: Android's smallest supported screen is 320dp and the smallest iPhone ever made is 320pt).

A device the matrix names may not exist on the runner as a device, only as a device *type* — the macOS image ships far more types than it creates devices for, and every iPhone it does create is 390dp or wider, which would leave the whole short band unrendered. So the iOS job creates the pinned device from its type when it is missing, rather than dropping the leg.

This is why each entry declares a `screen` — the landscape dp the bands are compared against. That figure is the device's to report, not ours to look up, so a capture run checks the declaration against what it measured and fails the run when they disagree (the report marks the column too, since the legs are advisory and their job status isn't read). Pick a device for the band's *risky end* rather than its middle, the way `small` covers `isShort`: the bug these catch is a fixed-dp layout overflowing the short end of a band that spans 300–700dp.

Coverage is per band, not per band per platform. `isSquare` has an iPad leg and no Android one because 4:3 is a shape iPads have and current Android tablets (16:10) don't — a leg added to tick the box would be testing a screen nobody owns, which is the failure this guard exists to prevent. That iPad leg is `ciSkip`ped, though, so `isSquare` is covered on paper and rendered nowhere in CI — the guard counts the declaration, not the capture, and reads green. Closing it needs a 4:3 profile the runners can actually capture, or an Xcode 27 image.

Each leg reports the screen it rendered on, because nothing on the host can work it out: the size bands are drawn against the landscape short edge in **dp**, and `displayCaps` reports points on iOS but pixels on Android, so a device profile's advertised resolution is not the figure the bands are compared against. The runner writes what [`screenMetrics`](../../walta-app/app/lib/util/screenMetrics.js) made of its own display into the captures, the host reads it into the run's `results.json`, and the report prints it under each column (`874×402dp`) — so which size band a column stands for is readable off the gallery, and a device's short edge is a measurement rather than an approximation.

That single declaration is what lets the report notice a leg that produced *nothing*: without it a dead leg's column would simply vanish, leaving a report that looked complete. Declared devices are always columns, so a leg that captured nothing reads as a column of gaps marked **no captures**. (A run on an undeclared device — a local capture on your own simulator — is still shown; it just isn't expected.)

## Why not Appium?

The acceptance suite already drives the UI. Visual regression only cares about the rendered pixels, so it renders each screen in isolation from a fixture — faster, and free of the navigation/network/GPS flake that made pixel diffs unstable before. (The app runs immersive with the status bar hidden, so the framebuffer has no clock to flake on.)
