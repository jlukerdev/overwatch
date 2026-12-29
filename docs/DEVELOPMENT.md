# Development

Notes for working on OverWatch (internal name: View Protect). Coding agents start with [CLAUDE.md](../CLAUDE.md).

**Stack:** Electron · TypeScript · electron-vite · React + Zustand · go2rtc sidecar (RTSPS → MSE) · zod · electron-builder · Vitest

## Layout

```
view-protect/
├─ Dockerfile, docker/        the OverWatch Server image, its compose files and smoke test
├─ docs/                      spec, architecture, feature tracking (versions/), perf results, API references
├─ resources/
│  ├─ bin/<platform>-<arch>/  go2rtc binaries (gitignored; npm run fetch:go2rtc)
│  └─ icons/                  icon.svg (source) → icon.png / .icns / .ico
├─ scripts/                   go2rtc fetch, type generation, icons, perf harness, Access mock, spikes
├─ src/
│  ├─ core/                   the backend, no Electron: owns all secrets and network access
│  ├─ server/                 OverWatch Server: hosts the backend for browsers (HTTPS, pairing, video proxy)
│  ├─ web/                    the server's browser client, around the same renderer
│  ├─ main/                   Electron main process: hosts the backend, window, menus
│  ├─ preload/                typed contextBridge API
│  ├─ shared/                 IPC contract + domain models (main ⇄ renderer)
│  └─ renderer/               React UI (sandboxed)
└─ tests/                     Vitest unit/renderer tests, sanitized fixtures
```

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Run the app with hot reload |
| `npm run build` | Typecheck and build to `out/` |
| `npm run build:server` | Typecheck and build OverWatch Server to `out-server/` (see [OverWatch Server](#overwatch-server)) |
| `npm run lint` · `npm run format:check` · `npm test` | Checks that must pass before a PR |
| `npm run dist` | Fetch every go2rtc target, build, and package the installers for this OS (see [Installers](#installers)) |
| `npm run dist:mac` · `npm run dist:win` · `npm run dist:all` | The same for macOS only (arm64 + x64 DMGs), Windows only (x64 NSIS), or all three |
| `npm run dist:linux` | The Raspberry Pi OS `.deb` (arm64). Fetches only the linux-arm64 go2rtc, then builds |
| `npm run perf` | Perf harness (results in `docs/perf-results.md`) |
| `npm run gen:icons` | Regenerate the app icons from `resources/icons/icon.svg` |
| `npm run gen:protect-types` | Regenerate the Protect API types |
| `npm run mock:access` | Local UniFi Access mock |

To check the UI on a clean profile: `npm run build`, then `npx electron . --user-data-dir=<empty dir>`. Start it from the repo with `.`, not `out/main/index.js`: the app finds go2rtc relative to the app folder, which is `out/main` when the script is named directly, and go2rtc fails to start (`spawn … ENOENT`).

### Dev data folder

Unpackaged runs (`npm run dev`, `npx electron .`, `npm run perf`) keep their data in `View Protect Dev`, not the installed app's `View Protect`, so the two never share Views or settings and can run at the same time. The startup log line `[app] data folder: …` shows which one is in use. A `--user-data-dir` still overrides both.

The dev folder starts empty. To start from the installed app's Views and settings, run dev once (it creates the folder), quit it, and copy `config.json` across:

- macOS: `~/Library/Application Support/View Protect/config.json` to `~/Library/Application Support/View Protect Dev/`
- Windows: `%APPDATA%\View Protect\config.json` to `%APPDATA%\View Protect Dev\`

Copy only `config.json`, not `secrets.bin`, and enter the API key (and Access token, if you use one) again in dev Settings. On Windows `secrets.bin` can only be decrypted with the key in its own folder's `Local State`.

## go2rtc

`npm run fetch:go2rtc` downloads the pinned go2rtc release for this machine into `resources/bin/<platform>-<arch>/`. The macOS and Windows releases are zips, extracted with the system `tar` (bsdtar: built into macOS and Windows 10+; on Linux install `libarchive-tools`); the Linux release is a bare binary, used as downloaded. Either way the download's SHA-256 is checked against `scripts/go2rtc.manifest.json` before anything is installed. It skips a target that is already installed and unchanged.

Options (after `--`):
- `--all`: every target (darwin-arm64, darwin-x64, win32-x64, win32-arm64, linux-arm64, linux-x64), in parallel. linux-x64 is only for the server image; no installer contains it
- `--target <platform>-<arch>`: one target; repeatable
- `--force`: download again

On Windows, if the binary is in use, quit OverWatch (and any go2rtc) first.

**Updating go2rtc:** in the manifest, change `version` and replace each `sha256`. Cross-check the hashes with `gh api repos/AlexxIT/go2rtc/releases/tags/<version> --jq '.assets[] | {name, digest}'`. Then run `npm run fetch:go2rtc -- --all --force`.

## Installers

`npm run dist` builds the installers into `dist/` with electron-builder (`electron-builder.yml`):

| File | For |
|---|---|
| `OverWatch-<version>-arm64.dmg` | macOS, Apple silicon |
| `OverWatch-<version>-x64.dmg` | macOS, Intel |
| `OverWatch-<version>-x64.exe` | Windows x64 (NSIS; asks per-user or all users, folder can be changed) |
| `OverWatch-<version>-arm64.deb` | Raspberry Pi OS 64-bit, Raspberry Pi 5 (`npm run dist:linux`) |

- **Where to build.** A Mac builds all three (`npm run dist:all`): the DMGs need macOS, and the NSIS installer builds natively on Apple silicon through the `toolsets.nsis: '1.2.1'` bundle, so neither Wine nor Rosetta is needed. A Windows PC builds only the `.exe` (`npm run dist:win`). The `.deb` builds with `npm run dist:linux` on a Mac or on Linux (x64 or arm64): it is a cross-build with no native modules. To try it without a Pi, install it in a `debian:bookworm` arm64 container (`docker run --platform linux/arm64`).
- **go2rtc.** `predist` fetches every go2rtc target, and each package copies only its own `resources/bin/<platform>-<arch>/`. After packing and before signing, `scripts/after-pack.ts` (`afterPack` in `electron-builder.yml`) fails the build if the packaged go2rtc is missing, differs from the pinned version or hash, or is built for the wrong OS or CPU. macOS ad-hoc signing then re-signs the binary, so in a signed app it no longer hashes to its `go2rtc.json`; that is expected. Run builds through `npm run dist*`: the hook path is resolved against the current directory.
- **Signing.** None yet. The macOS apps are ad-hoc signed (`identity: '-'`, hardened runtime off) so Apple silicon will run them and Gatekeeper offers *Open Anyway*; without any signature macOS reports the app as damaged. The Windows files are unsigned. The first-launch steps for users are in the README.
- **Check a build.** `codesign --verify --deep --strict dist/mac-arm64/OverWatch.app` should print nothing. To launch a packaged build from a terminal started by VS Code or Claude Code, unset `ELECTRON_RUN_AS_NODE` first (`env -u ELECTRON_RUN_AS_NODE dist/mac-arm64/OverWatch.app/Contents/MacOS/OverWatch --user-data-dir=<empty dir>`), or it starts as plain Node and says "bad option".
- **Upgrade check.** Part of every version's release check. Install the new build over an older one: Views and settings are kept, because the `userData` folder name never changes (`src/main/branding.ts`).

## OverWatch Server

The backend in `src/core` hosted by Node instead of Electron, for browsers on the LAN ([v2.0.0](versions/v2.0.0.md)). `npm run build:server` writes `out-server/web/` (the browser client) and `out-server/server/index.js` (one bundle that needs no `node_modules`).

| Variable | Default | What it is |
|---|---|---|
| `OVERWATCH_HOSTS` | none, required | Names and addresses devices use, comma separated, main one first. Any other name is refused |
| `OVERWATCH_KEY_FILE` | `/run/secrets/overwatch_key` | The key file: one line of random text, at least 32 characters. The server does not start without it |
| `OVERWATCH_DATA_DIR` | `/data` | Config, devices, secrets, certificates and logs |
| `OVERWATCH_PORT` | `8443` | HTTPS port |
| `OVERWATCH_PUBLIC_PORT` | `443` | The port devices use, for the addresses the server prints |
| `OVERWATCH_WEB_DIR`, `OVERWATCH_GO2RTC` | next to the bundle, as laid out in the image | The browser client's folder and the go2rtc binary |

**Without Docker** (macOS or Linux; `<go2rtc>` is `resources/bin/<platform>-<arch>/go2rtc`):

```bash
npm run fetch:go2rtc && npm run build:server
mkdir -p ~/.overwatch-dev
(umask 077; set -C; head -c 32 /dev/urandom | base64 > ~/.overwatch-dev/key)
OVERWATCH_HOSTS=localhost OVERWATCH_KEY_FILE=~/.overwatch-dev/key OVERWATCH_DATA_DIR=~/.overwatch-dev/data \
  OVERWATCH_WEB_DIR=out-server/web OVERWATCH_GO2RTC=<go2rtc> node out-server/server/index.js
```

Open `https://localhost:8443` and enter the setup code from the terminal. The certificate comes from the server's own new authority, so the browser warns until that is trusted.

**In Docker:** `docker/compose.yml` is the file users install from ([SERVER.md](SERVER.md)), so it runs the published image. `docker/compose.build.yml` on top of it builds `overwatch-server:local` from this repo instead. In `docker/`, copy `.env.example` to `.env`, set `OVERWATCH_HOSTS` and create the key. The key commands for macOS/Linux and PowerShell, and who must own the file, are at the top of `docker/compose.yml`.

```bash
docker compose -f compose.yml -f compose.build.yml up -d --build    # build and start, https on port 443 (OVERWATCH_HTTPS_PORT changes it)
docker compose logs                  # the setup code, on first start
docker compose exec overwatch node /app/server/index.js setup-code    # a new setup code
docker compose down                  # stop; the data volume stays (adding -v deletes it)
```

- **Both files for `up`.** `logs`, `exec` and `down` need only `compose.yml`, so they work as above. `docker compose up` without `compose.build.yml` replaces your build with the published image; the data volume is the same one.
- **Smoke test.** `docker/smoke-test.sh <image>` starts an image with a throwaway key and volume, checks it (healthy, not root, read-only, refuses an unpaired browser, keeps `/data`, stops in time) and removes everything it made. CI runs it on the amd64 build, and a release runs it on the published image on both CPUs.
- **The other CPU.** `docker buildx build --platform linux/amd64 -t overwatch-server:amd64 .` on an Apple silicon Mac, or `linux/arm64` on a PC. Only the last stage is emulated.
- **What gets into the image.** `.dockerignore` is an allow list, so a new root file the server build needs must be added there.
- **Updating Node.** The three `FROM` lines in `Dockerfile` pin one digest; change them together. Dependabot proposes new digests of the same tag; a new Node major is changed by hand, with `.nvmrc`.

## CI, Releases and Pages

GitHub Actions in `.github/workflows/`:

- **`ci.yml`** runs on every pull request and every push to `main`: `npm ci`, lint, `format:check`, `build` (with the typecheck) and `npm test`, on Ubuntu. The e2e smoke test is not run. In parallel it builds the amd64 server image and runs `docker/smoke-test.sh` on it; nothing is published from here.
- **`release.yml`** builds the DMGs and the `.exe` on one `macos-latest` runner with `npm run dist:all`, and the Raspberry Pi `.deb` on an `ubuntu-latest` runner with `npm run dist:linux`, then publishes a GitHub Release with all four, the server's `compose.yml` and `env.example` (`docker/.env.example`, renamed because artifacts skip dotfiles), and a `SHA256SUMS.txt`. It also publishes the server image (below).
  - **Every push to `main`** (and a manual run on `main`) makes a prerelease `v<package.json version>-main.<run number>`, e.g. `v1.0.2-main.14`. Once `v<package.json version>` has been released, main builds take the next patch instead (`v1.0.3-main.15`), so they sort after the stable release. The workflow sets `package.json` to that version on the runner before building, so the installer file names and every in-app version (Settings foot, About) carry it. Prereleases never become the repo's *Latest* release.
  - **A stable release** comes from a pushed tag that equals `v<package.json version>`. After the version's last PR is merged (it sets `package.json`): `git tag v1.0.3 && git push origin v1.0.3`. A tag that does not match `package.json` fails the build.
  - Builds are unsigned, so only the built-in `GITHUB_TOKEN` is used; the release job alone gets `contents: write`.
  - **The server image** is `ghcr.io/jlukerdev/overwatch-server`, for arm64 and amd64. It is pushed without a tag, then pulled and smoke-tested on a runner of each CPU. Only then does the release job give it its exact version, e.g. `:2.0.0` or `:2.0.1-main.20`, and move the tags people follow: `:2` (the major) and `:latest` for a stable release, `:main` for a prerelease. Re-running an old release does not move them back.
  - **A 1.x release after 2.0.0** must not become *Latest*, because the server guide downloads `compose.yml` from there. This workflow takes care of that, but a tag on an older commit runs that commit's workflow: afterwards, run `gh release edit v<newest version> --latest`.
  - **Once, after the first push: make the package public.** GitHub creates a new container package as private, even in a public repo, and until it is public `docker compose pull` fails for everyone else. The owner opens the package's **Package settings**, then **Danger Zone**, **Change visibility**, **Public** ([GitHub's steps](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)). It cannot be made private again.
- **`pages.yml`** publishes `docs/guide.html`, `docs/brochure.html` and `docs/guide-img/` (nothing else from `docs/`) to <https://jlukerdev.github.io/overwatch/> when one of them changes on `main`. The site root redirects to the brochure. Pages is set to build from GitHub Actions.
- **`dependabot.yml`** opens weekly grouped updates for npm and for the Actions, and updates for the server image's Node base image.

## Protect API types

`src/core/protect/generated.ts` is generated from `docs/reference/protect-openapi-v7.3.74.json` and committed, so don't edit it by hand. `npm run typecheck` (and so `npm run build`) fails if it no longer matches the contract. App code imports from `src/core/protect/types.ts`, which applies the overrides for where the console differs from the contract (`docs/spikes/P0.3-protect-api.md` §6). When Protect is upgraded: vendor the new contract, update the path in `scripts/gen-protect-types.ts`, regenerate, and re-check those overrides.

The `overrides` entry in `package.json` makes openapi-typescript (whose TypeScript peer range is `^5`) use the repo's TypeScript 6. Remove it once openapi-typescript supports TypeScript 6.

## UniFi Access mock

Access is optional and off by default. The build machine has no Access hardware, so the client is developed against a local mock that follows `docs/reference/access-endpoints-v4.2.16.md`. Real hardware is still unverified (OS-1 in [FEATURES.md](FEATURES.md#open-verification)).

```bash
npm run mock:access
```

The mock serves `https://127.0.0.1:12445/api/v1/developer` with a self-signed certificate (needs `openssl`). It prints the certificate fingerprint and a mock token (or uses `VP_ACCESS_TOKEN`). Its fake doors are Front Door, Garage Side Door, Office and Storage Room; Storage Room's unlock always fails. Options: `--port`, `--host`, `--latency-ms`, `--fail-rate <0..1>`, `--unlock-ms`.

`npm run spike:access` checks a mock or a real console against the schemas and writes sanitized fixtures; see `docs/spikes/P0.4-access-mock.md`.

## App icons

The icon source is `resources/icons/icon.svg`. After editing it:
- Run `npm run gen:icons`; regenerating the `.icns` needs macOS.
- Commit all four files.
- Update `AppIcon` in `src/renderer/src/ui/icons.tsx`, which draws the same shapes in the header.

## Spikes

The early proof-of-concept scripts in `scripts/spikes/` read secrets from `.env.local` (gitignored). See `docs/spikes/` for what each one proved, e.g. `npm run spike:video` (`P0.5-video.md`).
