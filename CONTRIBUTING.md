# Contributing

This repo contains only the npm installer for
[electerm](https://github.com/electerm/electerm) and the workflow that publishes
it. The application source lives in
[electerm/electerm](https://github.com/electerm/electerm).

## Layout

| Path | Purpose |
| --- | --- |
| `npm/electerm` | CLI entry point (`bin`), finds and launches the installed binary |
| `npm/install.js` | `postinstall`: resolves the release asset for the platform/arch and extracts it |
| `npm/mirrors.js` | mirror URL builders, ranged-GET speed probe, fastest-first selection + SHA-256 verification + download fallback; also a `node npm/mirrors.js` CLI |
| `npm/utils.js` | HTTP download / file hashing / tar extraction helpers, GitHub proxy support |
| `test/npm-install-target.spec.js` | arch → release asset resolution table + full desktop-asset coverage guard |
| `test/mirrors.spec.js` | mirror URL / probe (local server) / ranking / selection / checksum / verification / fallback tests (offline; two opt-in network tests) |
| `test/utils-download.spec.js` | offline HTTP download tests: early disconnect, short body, redirects, redirect loops (a broken transfer must reject, never hang), plus file hashing |
| `test/npm-install2.spec.js` | installer, launcher and download helper tests (hits the network) |

`packageRoot` is one level above `npm/`, both here and in the published tarball,
so the installer behaves identically in a checkout and after `npm i -g`.

`README.md` / `README_cn.md` describe this npm installer (what it does,
supported platforms, proxy, upgrade) plus a short "About electerm" section
linking to the main repo. They are not copies of the app README. Keep EN and
CN in sync when editing.

## Development

```bash
npm i --ignore-scripts   # --ignore-scripts: postinstall downloads a full binary
npm run lint
npm test                 # unit tests, no network
npm run test-network     # installer tests that hit httpbin.org
npm run mirror-check     # probe the real mirrors and print the fastest-first ranking
npm run pack-check       # inspect the tarball npm would publish
```

The mirror speed-check is covered offline by injecting the probe, the downloader
and the checksum fetch; set `ELECTERM_TEST_NETWORK=1` to also run the two live
smoke tests: the real probe + ranking against the published mirrors (which host
wins depends on the machine), and a real checksum fetch for a published asset.

### Where the checksums come from

The expected digest belongs to the mirror serving the bytes, the same split the
electerm updater ([electerm/electerm-updater](https://github.com/electerm/electerm-updater),
`src/release.js`) uses; keep the formats and the strictness in sync with it.

- **GitHub / R2 / gh-proxy / SourceForge** —
  `https://electerm.org/sha256/<asset-name>.checksum`, one `sha256sum`-format line
  (`<64 hex>  <asset-name>`). electerm.org's `bin/fetch-release-info.js` writes those
  files from the GitHub release assets' `digest` field in the same run that writes
  `data/electerm-github-release.json`, and fails the build if an asset of the current
  release has no digest — so an asset listed in the release info always has its
  checksum published next to it.
- **AtomGit** —
  `https://atomgit.com/electerm/electerm/releases/download/<tag>/checksum.json`, a
  JSON map of asset name to hex digest. electerm's `sync-atomgit-release.yml` hashes
  the assets it uploads and publishes the manifest alongside them (assets over 1 MiB,
  which covers every desktop archive).

`fetchChecksum(asset, { mirror })` picks the source; `downloadFromMirrors` reads each
source at most once and only for the mirrors that depend on it, so an unreachable
electerm.org rules out the sidecar mirrors but not AtomGit, and vice versa.

The tests use `node:test`, so they need Node 18+ to run. The installer's own code
avoids Node 18-only syntax, but its `tar@7` dependency declares `engines: >=18`, so
installing this package effectively needs Node 18+ as well (the `engines` field still
says `>=16`, which is inherited and unverified).

## Publishing

Publishing is driven by the electerm release, never by hand-editing the version
here.

1. A release is published in [electerm/electerm](https://github.com/electerm/electerm).
2. `trigger-npm-publish.yml` there fires a `repository_dispatch`
   (`electerm-release`) at this repo carrying the release version.
3. [`npm.yml`](.github/workflows/npm.yml) stamps that version onto
   `package.json` (`npm version --no-git-tag-version`) and runs
   `npm publish --provenance`.

Nothing is committed back, so `version` in `package.json` is only a placeholder —
the release tag is the source of truth. Re-running the workflow for a version
that is already on npm exits cleanly instead of failing.

Manual paths, both on `npm.yml`:

```bash
# backfill / re-publish a specific version
gh workflow run npm.yml -R electerm/electerm-npm -f version=5.5.16

# or push a tag
git tag v5.5.16 && git push origin v5.5.16
```

### npm trusted publishing

`npm publish` uses OIDC — no `NPM_TOKEN` secret exists. The package's trusted
publisher on npmjs.com must be configured as:

- **Repository:** `electerm/electerm-npm`
- **Workflow filename:** `npm.yml`
- **Environment:** `build`

Renaming the workflow file breaks publishing until the npmjs setting is updated
to match.

The dispatch from the main repo uses the `PAT_REPO_TOKEN` secret (a PAT with
`repo` scope) — the default `GITHUB_TOKEN` cannot trigger workflows in another
repo.
