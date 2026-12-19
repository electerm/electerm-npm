<h1 align="center" style="padding-top: 60px;padding-bottom: 40px;">
    <a href="https://electerm.org">
        <img src="https://github.com/electerm/electerm-resource/raw/master/static/images/electerm.png" alt="electerm" />
    </a>
</h1>

[![npm version](https://img.shields.io/npm/v/electerm.svg)](https://www.npmjs.com/package/electerm)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/electerm/electerm-npm/blob/master/LICENSE)
[![GitHub release](https://badgers.space/github/release/electerm/electerm?corner_radius=m)](https://github.com/electerm/electerm/releases)

[English](https://github.com/electerm/electerm-npm/blob/master/README.md) | [中文](https://github.com/electerm/electerm-npm/blob/master/README_cn.md)

> This is the **npm installer for electerm**, not the electerm app itself.
> The app source lives in [electerm/electerm](https://github.com/electerm/electerm).
> This repo ([electerm/electerm-npm](https://github.com/electerm/electerm-npm)) only contains the npm installer and its publish workflow.

## What is this?

`npm i -g electerm` installs a small installer that detects your OS / CPU architecture, downloads the matching prebuilt electerm binary from [electerm releases](https://github.com/electerm/electerm/releases), and launches it via the `electerm` command.

The package version always tracks the electerm release version, so `electerm@5.5.16` installs the `v5.5.16` binaries.

## Install

Requirements: Node.js >= 16.

```bash
npm i -g electerm
```

This runs `postinstall` (`node npm/install.js`), which downloads the binary for your platform. No manual download needed.

If the download fails (network / proxy), you can retry without reinstalling the package:

```bash
node "$(npm root -g)/electerm/npm/install.js"
```

### Download mirrors (fastest selected automatically)

The binary is published to several mirrors — GitHub, R2 (`r2.electerm.org`),
gh-proxy (`mirror.electerm.org`) and AtomGit (CN). By default the installer probes
them all in parallel with a small ranged request, downloads from the fastest
reachable one, and falls back to the next if a download fails, stalls, or the file
it delivers is not the published release asset.

Every download is verified against a published SHA-256, taken from the source that
belongs to the mirror serving the bytes — the same split the electerm updater uses:

| Mirror | Checksum source |
| --- | --- |
| GitHub, R2, gh-proxy, SourceForge | `https://electerm.org/sha256/<asset-name>.checksum` — one `sha256sum`-format line, `<64 hex>  <asset-name>` |
| AtomGit | `https://atomgit.com/electerm/electerm/releases/download/<tag>/checksum.json` — a map of asset name to digest, written by the workflow that syncs the release to AtomGit |

Both are fetched over https and are separate from the URL that serves the archive.
Each source is read at most once, and only when a mirror that needs it is about to
be downloaded from. A file that fails verification is deleted and the next mirror
is tried; a mirror whose checksum cannot be read is skipped without downloading
anything, so an unreachable electerm.org still leaves the AtomGit path working and
vice versa. Size and the gzip header are checked first as cheap early exits, so an
obvious error page is rejected without hashing 150 MB.

A mirror that unexpectedly serves the body — or redirects — over plain http is
refused, so an https start never finishes in clear text. SourceForge
is available but opt-in (`ELECTERM_MIRROR=sourceforge`): it downgrades to http
inside its own redirect chain, so `auto` never picks it. Even there the archive is
SHA-256 verified, which is what makes a plain-http body acceptable.

Mirrors are checked against the size in the published release info. A mirror that
reports a different size is skipped, unless it is the only one that answered: then
it is tried last instead, and the download verification decides. If every mirror
that answers agrees on a size that differs from the release info, the release info
is treated as stale: the install continues against the size the mirrors agree on
(with a warning) instead of failing, and the published SHA-256 still decides
whether the bytes are the real release. If those mirrors contradict each other as
well, none of them is used and the install falls back to GitHub, the source the
release info describes.

Tune it with environment variables:

| Variable | Effect |
| --- | --- |
| `ELECTERM_MIRROR` | `auto` (default: probe all, pick fastest, fall back), `off` (GitHub only, still honours `GITHUB_PROXY`), or pin one mirror exactly: `github`, `r2`, `gh-proxy`, `sourceforge` (plain http), `atomgit` (no fallback). An unknown value is an error, not a silent fallback to `auto`. |
| `ELECTERM_MIRROR_SAMPLE_KB` | probe sample size per mirror in KB (default 512, capped at the asset size and 8192 KB) |
| `ELECTERM_MIRROR_TIMEOUT` | per-mirror probe timeout in ms (default 8000, capped at 60000) |
| `ELECTERM_DOWNLOAD_MIN_BPS` | absolute stall floor: abort a mirror whose rate stays below this many bytes/s for two 30s windows in a row after a grace period (default 512; `0` disables the rate floor, the "no data at all" watchdog still applies). Separately, a mirror is abandoned when it drops below a tenth of the speed the probe measured for it (capped at 64 KB/s) — which catches a mirror that throttles right after the probe. |
| `ELECTERM_DOWNLOAD_MAX_HOURS` | abandon a transfer that would need more than this many hours at the rate observed so far (default 3; `0` disables). This is what catches a mirror that is never probed (a pinned one) or one that announces no size, and it applies independently of `ELECTERM_DOWNLOAD_MIN_BPS`. |
| `ELECTERM_DOWNLOAD_HEADERS_MS` | how long a mirror may take to send response headers before it is abandoned (default 30000; raise it only on a very slow link) |
| `GITHUB_PROXY` | explicit GitHub proxy: tries the proxied GitHub URL first and skips probing (an explicit `ELECTERM_MIRROR=auto` still probes); mirrors stay as fallback unless a mirror is pinned (`ELECTERM_MIRROR=github` pins GitHub and still uses the proxy). Only `github.com` URLs are proxied. |

```bash
# pin one mirror (no fallback to other hosts)
ELECTERM_MIRROR=atomgit npm i -g electerm

# skip the speed-check, download straight from GitHub
ELECTERM_MIRROR=off npm i -g electerm

# use your own GitHub proxy
GITHUB_PROXY=https://your-proxy.example npm i -g electerm
```

Check the mirror ranking for your machine without installing:

```bash
node "$(npm root -g)/electerm/npm/mirrors.js"
```

## Usage

```bash
electerm
```

- macOS: installs `electerm.app` into `/Applications`, then launches `/Applications/electerm.app/Contents/MacOS/electerm`.
- Windows: launches `<global-node-modules>/electerm/electerm/electerm.exe`.
- Linux: launches `<global-node-modules>/electerm/electerm/electerm` (adds `--no-sandbox` automatically unless `chrome-sandbox` is root-owned with mode `4755`).

Extra CLI args are passed through to the app, e.g. `electerm --help`.

## Upgrade / reinstall / uninstall

```bash
# upgrade to latest
npm i -g electerm@latest

# install a specific version (matches electerm release tag vX.Y.Z)
npm i -g electerm@5.5.16

# force re-download the binary for the current version
node "$(npm root -g)/electerm/npm/install.js"

# uninstall
npm rm -g electerm
```

On macOS, uninstalling the npm package does not remove `/Applications/electerm.app` — delete it manually if needed.

## Supported platforms

| OS | Arch | Asset installed |
| --- | --- | --- |
| Windows 10+ | x64, ia32 | `electerm-<ver>-win-x64.tar.gz` |
| Windows 10+ | arm64 | `electerm-<ver>-win-arm64.tar.gz` |
| Windows 7 | x64 | `electerm-<ver>-win7.tar.gz` |
| macOS 11+ | x64 | `electerm-<ver>-mac-x64.dmg` |
| macOS 11+ | arm64 | `electerm-<ver>-mac-arm64.dmg` |
| macOS 10.x | x64 | `electerm-<ver>-mac10-x64.dmg` |
| Linux | x64, arm64, armv7l, loong64 | `electerm-<ver>-linux-<arch>.tar.gz` |
| Linux (glibc < 2.34) | x64, arm64, armv7l, loong64 | `electerm-<ver>-linux-<arch>-legacy.tar.gz` |
| Linux | riscv64, ppc64le | `electerm-<ver>-linux-<arch>.tar.gz` (no legacy variant) |

Notes:

- 32-bit Node (`ia32`) on a 64-bit host installs the 64-bit build.
- On Linux with glibc < 2.34 (e.g. UOS / Kylin / Ubuntu 18.04), the `-legacy` (glibc 2.17+) build is picked automatically where published.
- `riscv64` / `ppc64le` (little-endian only) have no `-legacy` build; the standard build is used even on old glibc.
- On Linux you may optionally enable the Electron sandbox:
  `sudo chown root:root <pkg>/electerm/chrome-sandbox && sudo chmod 4755 <pkg>/electerm/chrome-sandbox`.

## How it works

1. `postinstall` reads the latest version from `https://electerm.org/version.html` and the release asset list from `https://electerm.org/data/electerm-github-release.json`.
2. It resolves the asset for `os.platform()` / `os.arch()` (plus win7 / mac10 / linux-legacy detection).
3. It probes the mirrors, picks the fastest, then downloads and extracts it to `<package>/electerm/` (Linux/Windows) or installs the `.app` to `/Applications` (macOS).
4. The `electerm` bin script (`npm/electerm`) finds and launches that binary.

Publishing is driven by the electerm release itself via [`npm.yml`](https://github.com/electerm/electerm-npm/blob/master/.github/workflows/npm.yml) — see [CONTRIBUTING.md](https://github.com/electerm/electerm-npm/blob/master/CONTRIBUTING.md).

## About electerm

electerm is an open-source terminal that supports SSH, SFTP, Telnet, serial connections, RDP, VNC, Spice, and FTP (Linux, Mac, Windows, Android, HarmonyOS, iOS).

<p>
  <a href="https://electerm.org/#windows"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/windows.svg" width="104" alt="Download for Windows"></a>
  <a href="https://electerm.org/#mac"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/mac.svg" width="104" alt="Download for macOS"></a>
  <a href="https://electerm.org/#linux"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/linux.svg" width="104" alt="Download for Linux"></a>
  <a href="https://electerm.org/#android"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/android.svg" width="104" alt="Download for Android"></a>
  <a href="https://electerm.org/#harmony"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/harmony.svg" width="104" alt="Download for HarmonyOS"></a>
  <a href="https://electerm.org/#ios"><img src="https://raw.githubusercontent.com/electerm/electerm-resource/master/static/icons/ios.svg" width="104" alt="Download for iOS"></a>
</p>

<p>
  <a href="https://electerm.org/#windows-win7">Windows&nbsp;7</a>&nbsp;·&nbsp;<a href="https://electerm.org/#mac">macOS&nbsp;10.15+</a>
  &emsp;
  <a href="https://electerm.org/#linux-x86_64_legacy">Ubuntu&nbsp;18.04</a>&nbsp;·&nbsp;<a href="https://electerm.org/#linux-x86_64_legacy">UOS</a>&nbsp;·&nbsp;<a href="https://electerm.org/#linux-x86_64_legacy">Kylin</a>
  &emsp;
  <a href="https://electerm.org/#linux-loong64">LoongArch</a>&nbsp;·&nbsp;<a href="https://electerm.org/#linux-riscv64">RISC&#8209;V</a>&nbsp;·&nbsp;<a href="https://electerm.org/#linux-ppc64le">PowerPC</a>
</p>

Highlights (full docs in the [main repo](https://github.com/electerm/electerm)):

- Terminal + file manager, ssh/sftp/ftp/telnet/serialport/RDP/VNC/Spice
- Global hotkey to toggle window (`ctrl + 2` by default)
- Multi-language support ([electerm-locales](https://github.com/electerm/electerm-locales))
- Public key / password / ssh-agent / certificate / OTP auth, tunnels, jump hosts
- Zmodem (`rz`/`sz`) and [trzsz](https://github.com/trzsz/trzsz) (`trz`/`tsz`)
- Themes, transparency, background image
- Global / session proxy, quick commands, sync via gist / webdav / electerm cloud
- AI assistant, MCP widget, deep links (`ssh://`, `telnet://`), CLI usage

Related links / projects:

- [Homepage / downloads](https://electerm.org) · [Releases](https://github.com/electerm/electerm/releases) · [Videos](https://electerm.org/videos)
- [Docs](https://docs.electerm.org) · [Theme](https://theme.electerm.org) · [Docker](https://github.com/electerm/electerm-web-docker) · [Online demo](https://demo.electerm.org)
- [Android](https://github.com/electerm/electerm-android) · [HarmonyOS](https://github.com/electerm/electerm-harmony) · [Web version](https://github.com/electerm/electerm-web)
- [electerm online](https://cloud.electerm.org) · [electerm AI](https://ai.electerm.org)
- [Apple App Store](https://apps.apple.com/us/app/electerm/id6792971552) · [Huawei AppGallery](https://appgallery.huawei.com/app/detail?id=org.electerm.electerm) · [Microsoft Store](https://www.microsoft.com/store/apps/9NCN7272GTFF) · [Snap Store](https://snapcraft.io/electerm)
- [deb repo](https://repos.electerm.org/deb) · [rpm repo](https://repos.electerm.org/rpm)

## Issues / support

- Installer problems (`npm i -g electerm` fails, wrong binary, launch failure): open an issue in [electerm-npm](https://github.com/electerm/electerm-npm/issues).
- App bugs / feature requests: open an issue in [electerm/electerm](https://github.com/electerm/electerm/issues) or start a [discussion](https://github.com/electerm/electerm/discussions).
- Language files: [electerm-locales](https://github.com/electerm/electerm-locales).

## Contributing

This repo only holds the installer (`npm/`) and the publish workflow. See [CONTRIBUTING.md](https://github.com/electerm/electerm-npm/blob/master/CONTRIBUTING.md) for layout, tests (`npm test`, `npm run test-network`, `npm run pack-check`) and the release-driven publishing flow.

## Change log

See [electerm releases](https://github.com/electerm/electerm/releases) — the npm version tracks it 1:1.

## License

MIT
