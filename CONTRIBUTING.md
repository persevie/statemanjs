# Contributing

First off, thank you for considering contributing to statemanjs 🤗

## Where do I go from here?

If you've noticed a bug or have a feature request - please check whether the same issue already exists in the [list of issues](https://github.com/persevie/statemanjs/issues). If you don't find the issue there, [create a new one](https://github.com/persevie/statemanjs/issues/new/choose)!
It's generally best if you get confirmation of your bug or approval for your feature request this way before starting to code.

The issue tracker is only for bugs and feature requests.

If you have general questions about statemanjs, or if you want to discuss the project and get involved in its future, we invite you to [Discussions](https://github.com/persevie/statemanjs/discussions).

## Fork & create a branch

If this is something you think you can fix, then [fork statemanjs](https://github.com/persevie/statemanjs/fork) and create
a branch with a descriptive name.

A good branch name would be (where issue #123 is the ticket you're working on):

```sh
git checkout -b 123-<branch-name>
```

## Development checks

Use the Node version from `.node-version` and the pnpm version pinned in `package.json`. Install with `pnpm install --frozen-lockfile`. Run `pnpm release:prepare` to check types, Oxlint and Oxfmt, run the tests, build with Rolldown, check that the generated documents and the README table of contents are current, and validate the five packed packages. Run `pnpm benchmark` to build the core and compare application workloads. Pushes and pull requests trigger CI. The fork and PR instructions describe how external contributors can submit changes.

## Get the style and quality right

Your code should follow the same conventions and pass the same code quality checks as the rest of the project.

## Sending a Pull Request

1. Add the main repository for the `statemanjs` library as a remote repository with the name `upstream`.
2. Install dependencies for development.
3. Fetch the latest changes.
4. Make changes.
5. Commit the changes according to the [commit rules](#commit-rules). Describe a change that users will notice in the entry for the next version in `releases/changelog/`, then run `pnpm run docs:generate`.
6. Fetch the latest changes.
7. Send the changes to GitHub.
8. Send a Pull Request.
9. Link the Pull Request to its issue with a closing keyword in the description. Example: `closes #8`

## Commit rules

Write commit messages in accordance with [Conventional Commits](https://conventionalcommits.org).

```
<type>(optional scope): <description>

<optional body>

<optional footer>
```

### Allowed `<type>`

-   **chore** - maintain
-   **ci** - ci configuration
-   **feat** - new feature
-   **fix** - bug fix
-   **docs** - documentation
-   **style** - formatting, missing semi colons, …
-   **test** - when adding missing tests
-   **perf** - performance improvements
-   **revert** - rollback changes
-   **refactor** - reorganization without breaking changes and new features

### Style for `<description>`

-   only English language
-   use imperative, present tense: `change` not `changed` nor `changes`
-   no dot (`.`) at the end
-   use lowercase commit message

### Breaking changes

A commit that breaks compatibility has `!` after the type or scope and a `BREAKING CHANGE:` footer that says what breaks:

```
feat!: return a frozen snapshot from get

BREAKING CHANGE: get() no longer returns the stored object. Use live() for a reference that stays current.
```

### Releases

The type describes what the commit changes, not the occasion. A commit that only sets the version and release date is `chore(release): bump version 2.0.1`. A commit that carries the changes themselves keeps their type, for example `feat!:` for a major version.
