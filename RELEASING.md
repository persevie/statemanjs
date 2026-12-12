# Releasing StatemanJS

The core and the React, Vue, Solid and Svelte adapters are released together with the same version.

## Documents

`CHANGELOG.md` and `RELEASES.md` are generated. Edit the sources and regenerate:

| Source | Contents |
| --- | --- |
| `releases/changelog/vX.Y.Z.md` | The changelog entry of one version. An optional first line `Release date: YYYY-MM-DD` sets the date; without it the version is listed as unreleased. |
| `releases/vX.Y.Z.md` | The narrative release notes of one version, used for the GitHub release. |

```bash
pnpm run docs:generate
```

`pnpm run release:prepare` fails if the generated files are out of date.

## Procedure

1. Use the Node and pnpm versions pinned in `.node-version` and `packageManager`.
2. Set the release date in `releases/changelog/vX.Y.Z.md` and run `pnpm run docs:generate`.
3. Run `pnpm install --frozen-lockfile`.
4. Run `pnpm run release:prepare`. It runs type checks, lint, the source tests, the builds, and consumer tests against the five locally installed npm archives. On success the archives and their SHA-256 manifest are in `packages/release-X.Y.Z/`.
5. Preview each archive with `pnpm run publish:statemanjs --dry-run` and the matching `publish:statemanjs-react`, `publish:statemanjs-solid`, `publish:statemanjs-svelte` and `publish:statemanjs-vue` scripts.
6. Publish with the same commands and `--publish`, core first, then the adapters. Each command verifies the archive checksum and uses the version embedded during preparation.

A partial release can be resumed: check which versions are already in npm and publish the remaining packages.
