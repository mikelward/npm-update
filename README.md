# npm-update

Scheduled npm dependency batches for mikelward's repos, as a reusable GitHub
Actions workflow. Extracted from the per-repo copies gedmap, newshacker, and
readmo used to run; all three now consume it.

## Wiring up a consumer

A consumer's own `.github/workflows/npm-update.yml` is a thin caller: it
owns the schedule and the manual trigger, and grants the reusable workflow
the permissions it needs (the reusable workflow's own top-level permissions
are empty by design — each job inside it declares only what that job needs,
capped by whatever the caller grants here).

```yaml
name: npm update

on:
  schedule:
    # Wednesdays and Saturdays at 06:17 UTC. Give each repository its
    # own hour and minute, off the hour: batches that start together get
    # rate-limited by the package registries.
    - cron: '17 6 * * 3,6'
  workflow_dispatch:

permissions: {}

jobs:
  npm-update:
    uses: mikelward/npm-update/.github/workflows/npm-update.yml@main
    permissions:
      contents: write
      pull-requests: write
      actions: write
      issues: write
```

The consumer also needs three files the batch reads: `.nvmrc` (or
`.node-version`) naming the Node major to build with; `.npmrc` with a
`min-release-age` cooldown (for npm; pnpm's is `minimum-release-age`); and,
for npm, `"engines": { "npm": ">=11.10.0" }` in `package.json`, since older
npm silently ignores `min-release-age` and the batch raises the runner's npm
to that floor. A missing one stops the run with an error naming it.

The consumer's own `ci.yml` needs a `workflow_dispatch` trigger too — a batch
PR opened by `GITHUB_TOKEN` (no App credential supplied, or one GitHub
rejected) does not fire `on: pull_request` workflows, so the reusable workflow
dispatches `ci.yml` (and `codex-review-check.yml`, if the consumer runs
mikelward/codex-review) against the branch explicitly once it is pushed. That
dispatch passes a `pr` input (`gh workflow run ci.yml -f pr="$pr"`), naming the
pull request the run reports for — `gh workflow run` rejects an `-f` for an
input the target workflow never declared, so `ci.yml`'s `workflow_dispatch`
trigger must declare one:

```yaml
on:
  workflow_dispatch:
    inputs:
      pr:
        description: Pull request number this run reports for.
```

Without it, the dispatch fails and the batch PR falls back to running only
the checks the update job itself ran — not a crash (the dispatch is
non-fatal and the PR body says so), but CI never starts on the PR either.
`codex-review-check.yml` needs no such input — it dispatches with no `-f`
at all.

A PR opened as the App starts its own `pull_request` round, so nothing is
dispatched for it: a second `ci.yml` run in the PR's concurrency group
cancelled the first and left a red check beside the green one.

Declaring the input isn't the whole job — anywhere `ci.yml` itself resolves
"which PR is this run for" (naming it in a status check, a docs-lane gate
like mikelward/lanes, a comment) has to read `inputs.pr` too, not only
`github.event.pull_request.number`: that field is only populated on a real
`pull_request` event and is empty on a dispatched run, so logic that reads
it alone silently loses the PR on every dispatch even though the dispatch
itself succeeds. Fall back to the input:

```yaml
pr: ${{ github.event.pull_request.number || inputs.pr }}
```

gedmap's own `ci.yml` follows this pattern for its mikelward/lanes gate.

## A batch whose checks fail

Its PR is titled `Update dependencies — CHECKS FAILING` and waits for a
person, but its commit is always plain `Update dependencies`: a rebase merge
keeps the commit subject, so once someone fixes the batch and merges it, no
marker reaches `main` or the release notes.

## When a run fails

A run that fails opens an issue titled after the caller's workflow (`npm
update is failing`), mentions the repository owner and assigns it to them.
Later failures comment on that issue while it stays open, and the next run
that succeeds closes it. A cancelled run does neither. This is why the
caller grants `issues: write`: without it GitHub refuses to start the run at
all, not only the report.

## Opening the pull request as a real collaborator

All of the above is a workaround for one fact: a pull request opened by
`GITHUB_TOKEN` starts **no** `on: pull_request` workflow. Every check the
consumer's ruleset requires therefore has to be dispatched by name, and a
required check nobody thought to name holds the batch open forever on a
status nothing produces — no red tick, no explanation, which reads as
verified.

Supplying a credential removes the whole class. Opened with a real
collaborator's identity, the ordinary `pull_request` round runs on its own,
covering the checks required today and the ones added later:

```yaml
    uses: mikelward/npm-update/.github/workflows/npm-update.yml@main
    permissions:
      contents: write
      pull-requests: write
      actions: write
      issues: write
    # `inherit`, not a `secrets:` block naming the token: an environment
    # secret reaches a called workflow no other way. zizmor flags this
    # (secrets-inherit); allow it for this file in .github/zizmor.yml, with
    # this reason.
    secrets: inherit
```

Put two **environment** secrets on the consumer's `update` environment
(Settings → Environments → `update` → Environment secrets; or
`repo setup --credential` from mikelward/repo): `UPDATE_APP_ID`, and
`UPDATE_APP_PRIVATE_KEY`, the App's whole `.pem` file. The publish job mints a
short-lived token from them, so the App must be installed on the consumer.
Every language's batch reads the same pair, so a repository with several needs
one.

Not repository secrets: the publish job declares that environment and nothing
else does. A repository secret reaches the runner of every job in a reusable
workflow, the update job included, where lifecycle scripts run with sudo, while
an environment secret reaches only the job that declares the environment. The
`environment` input renames it if a consumer needs to. The App needs
`contents: write` and `pull-requests: write` and nothing else: the dispatches
deliberately stay on `GITHUB_TOKEN`, which always has `actions: write` here.

Supplying one half of the App pair without the other is refused rather than
falling back, since a silent fallback reads as "the App is wired up" while
the batch quietly goes on opening pull requests that start no workflows.

A credential GitHub rejects outright (HTTP 401: revoked, or its key deleted) is
the one case that does fall back, loudly: the publish job checks it before
pushing, opens the batch as `GITHUB_TOKEN` with the dispatches above, and puts
a warning naming where to renew it at the top of the PR body. Without that, a
dead credential failed every batch at its first push, and the only sign was a
red scheduled run (five weeks from 2026-11-21). Any other failure to check the
credential stops the run.

The pair is optional. A consumer without it runs on `GITHUB_TOKEN`, plus the
dispatches above. The dispatches stay either way — harmless once redundant, and
the fallback when no credential is supplied.

The credential reaches only the publish job, which installs nothing and runs
no dependency code. The update job — the one that executes whatever the batch
resolved — never sees it and keeps its read-only `GITHUB_TOKEN`. That
separation is what makes handing this job a stronger credential safe, and
it is pinned by a test.

## What gets held back

`npm update` moves each dependency to the newest release its existing range
in `package.json` allows, so a **direct** dependency can never cross a major
— the publish job re-derives that from the diff and refuses the batch if one
did. Beneath the manifest the promise is weaker: a subdependency whose own
range is `*` or `>=x` can take a major, or a 0.x minor (which a caret pins),
without anything showing up in the `package.json` diff.

When that happens the batch is **not** abandoned. The workflow rebuilds it one
package at a time, validating after each, and reverts only the package whose
own move drags a subdependency across a breaking boundary; everything else
lands as usual. The PR body says so under **Held back**, with the crossing that
blocked each package, and they stay held until someone does the migration
deliberately — which is the point, since that migration is exactly what an
unattended weekly job must not attempt.

Most of those crossings are ones the package itself asked for: its new release
declares `entities ^9.0.0` where the old one declared `^8.0.0`. A consumer can
take them with the batch:

```yaml
    with:
      accept-required-majors: true
```

A breaking step is then accepted when the package that depends on it moved to
a new version whose own range excludes the old copy and admits the new one.
The PR body lists each one under **Breaking steps in indirect dependencies**,
and the consumer's own checks are what test it. Everything else is still held
back: a step nobody asked for (an unchanged `*` or `>=x` range drifting to a
new major), a range or version the checker cannot read, and any major of a
direct dependency. Nothing about resolving changes, so npm applies the
`.npmrc` `min-release-age` cooldown to these versions as to any other. It has
no effect on a pnpm tree, whose lockfile records few of those ranges. Off by
default.

A breaking crossing is not the only thing held back. A batch can also leave a
package resolving a version its own dependent no longer declares, with nothing
moving at all: an `overrides` entry is authoritative for npm, so it pins a copy
in place while the dependent that declares it is bumped out from under. npm
raises nothing (the override is the instruction), and where the override also
pins the matching `@types/*` package the consumer's own type-check cannot see
it either. So the walk compares each edge against the range its dependent
declares, on both sides, and holds back a package that makes a copy stop
satisfying one. Only a **new** violation counts — an override already forcing a
copy outside its range is a standing decision, and re-reporting it would stop
every batch rather than the one that broke something.

"One package at a time" means every name the repository declares *and* every
name the bulk resolve moved underneath them. The transitives have to be in
that list: a bare `npm update` walks the whole tree, while
`npm update <name>` re-resolves one package's subtree, so a rebuild driven by
the declared names alone keeps the direct moves and quietly drops every
transitive one — including, on the run that exposed this, a security fix the
batch existed to carry. A transitive name is a fine argument to `npm update`
and writes to no manifest, so it costs a round and nothing else.

Sometimes the rebuild holds back *nothing* and still changes the outcome: the
shape npm resolved the whole tree into is not always reachable one package at
a time. The PR body reports that case too, naming the crossing — otherwise it
would claim every dependency moved while one deliberately did not.

Nor is one package at a time enough on its own. A package that only moves
*together* with another — `vitest` and `@vitest/coverage-v8` peer-pin each
other to one exact release — re-resolves to no change alone, so the loop
would validate an unchanged tree and move on, and the pair would fall out of
the batch without a line anywhere. After the loop, the batch compares the
rebuilt tree with the bulk resolve it kept aside and re-applies everything
declared that the bulk moved but the rebuild did not, as one group: the
bulk's own ranges go back into their manifests, each member's lockfile
record is removed, and one `npm install` places them all afresh, validated
the same way. The record has to go because the bulk often leaves a range as
it was — `~4.1.10` already admits 4.1.11 — and an install with nothing to do
keeps whatever the lockfile has. A group that still fails is rolled back and
named in the PR body, and so is a member the resolve still left at HEAD, and
a transitive the bulk moved that no single re-resolve reached, since nothing
can ask for one of those by version — all of them on one line, since none
is a decision for the reader. A transitive that sits only beneath a
held-back package is not named at all: it moved because its parent did, and
the parent's line already says why the move stayed behind. Nor is anything
beneath an optional dependency npm installs only on another platform, whose
lockfile records a full `npm update` prunes and a targeted one keeps.

Two consequences worth knowing:

- A week in which *everything* available is blocked fails the run loudly
  rather than reporting "no dependency updates available" — no PR, but no
  silence either.
- The rebuild only runs in a week the batch would otherwise have shipped
  nothing at all, so the ordinary week costs exactly what it did before. On a
  week it does run, the job takes one `npm update` per candidate — the
  declared names plus whatever the bulk resolve moved beneath them — and one
  more resolve for the group, so minutes rather than the usual seconds, on
  the same free Actions runners, for a batch that would otherwise not have
  happened.

## Regenerating a derived file

A consumer whose build keeps a tracked file in sync with the dependency set
— readmo's `supabase/functions/import_map.json`, kept in step with
`package-lock.json` via `npm run import-map:sync` — declares that with the
`regenerate` and `regenerated-files` inputs:

```yaml
jobs:
  npm-update:
    uses: mikelward/npm-update/.github/workflows/npm-update.yml@main
    permissions:
      contents: write
      pull-requests: write
      actions: write
      issues: write
    with:
      regenerate: npm run import-map:sync
      regenerated-files: supabase/functions/import_map.json
```

Both take one entry per line for more than one command or file. `regenerate`
runs between the install and the rest of the checks — reusing that install
rather than installing twice, and rebuilding the derived file *before*
lint/test/build read it, so a suite that asserts the file matches the lockfile
sees the rebuilt one;
a failing command stops the batch rather than publishing stale derived
output. `regenerated-files` is the commit allowlist: every path it names
must already be a tracked file (this rebuilds an existing one, it does not
create a new one) and nothing outside the declared set may change during
regeneration — the same tree check that already guards the manifests
enforces this too, fingerprinting each declared file the same way. Leaving
both empty (the default) disables the hook entirely — no change for an
existing consumer that doesn't set them.

A batch that rebuilt a derived file arms auto-merge like any other. The
rebuilt content is fingerprint-checked by the publish job rather than
re-derived there, so what vouches for it is the consumer's own required checks
on the PR head — declare `regenerate` alongside a test that holds the derived
file to the manifests (readmo's `import_map.test.ts` checks every entry
against `package-lock.json`), and the PR body names the rebuilt file so a
reader knows to look.

## A build that leaves other ignored files behind

The batch refuses to publish when dependency code leaves **gitignored** files
in the tree — a gitignored file a build step *loads* can inject values into the
shipped output while the tree still reads as clean. It knows the common build
outputs (`node_modules/`, `dist/`, `dist-ssr/`, `dev-dist/`, `coverage/`,
`*.tsbuildinfo`); a build that emits anything else declares it:

```yaml
    with:
      working-directory: functions
      ignored-build-outputs: lib/
```

One entry per line, relative to `working-directory` (repo-relative when that is
unset), spelled as `git status --ignored` reports it — a directory keeps its
trailing slash. Declare only what the build produces: each entry is a path this
check stops looking at, and a path outside the working directory is still
refused however it is spelled.

Without it the run aborts *after* its own build step, every week, with
`Dependency code left IGNORED files in the tree`. clothescast is the case that
added this input: its Cloud Functions build emits `functions/lib/`, so its
batch could never open a PR — and a security bump sat open for two months
behind the batch that should have carried it.

## Working in a subdirectory

A consumer whose npm tree isn't at the repository root — an Android app with
a Cloud Functions backend under `functions/`, say — declares that directory
with `working-directory`:

```yaml
jobs:
  npm-update:
    uses: mikelward/npm-update/.github/workflows/npm-update.yml@main
    permissions:
      contents: write
      pull-requests: write
      actions: write
      issues: write
    with:
      working-directory: functions
```

Every install, check, manifest read, and git status scan then runs inside
that directory, including `regenerate`/`regenerated-files` above, which
become relative to it too rather than the repository root. A `.nvmrc` is
expected there (`node-version-file` reads it the same way it always has,
just now scoped to the working directory), the same as at the repository
root for an existing consumer. Empty (the default) means the repository
root — no change for gedmap, newshacker, or readmo's app, none of which sets this.

A repository with more than one npm tree has one caller workflow for each, with
its own `name:`, `concurrency` group and time. Batch branches are named
`deps/npm-update-<date>` at the root, and
`deps/npm-update-<directory>-<hash of its path>-<date>` elsewhere, so a new batch
closes only its own earlier PRs, never another directory's or gradle-update's.

## pnpm

A consumer whose tree pnpm wrote — `pnpm-lock.yaml`, workspaces or not —
says so, and nothing else changes in its caller:

```yaml
jobs:
  npm-update:
    uses: mikelward/npm-update/.github/workflows/npm-update.yml@main
    permissions:
      contents: write
      pull-requests: write
      actions: write
      issues: write
    with:
      package-manager: pnpm
```

The batch then installs pnpm at the exact version the root `package.json`'s
`packageManager` field pins (`pnpm@X.Y.Z`; a tree without that field is
refused), reads the Node version from `.nvmrc` or `.node-version`, installs
with `pnpm install --frozen-lockfile`, resolves with `pnpm update -r` (every
package in every workspace to the newest its declared range admits, the
ranges written out as `npm update --save` writes them), and reports the
checks as `pnpm install --frozen-lockfile`, `pnpm run lint`, `pnpm test`
and `pnpm run build`. Every manifest the resolve rewrote — the root pair and
each workspace's `package.json` — is fingerprinted before any dependency
code runs, allowed by the tree checks, carried to the publish job and
committed; the same handling covers npm workspaces.

The checker reads `pnpm-lock.yaml` through `pnpm-lock.mjs`, a reader for
exactly the YAML subset pnpm writes (anything else is refused by line) and a
mapping of the lockfile's importers and snapshots onto the tree pnpm
installs — one copy per version under `node_modules/.pnpm`, a link wherever
pnpm puts a symlink — in the shape npm's lockfile records it. The walk that
polices majors is then the same walk, with the same rules and tests. One
honest difference: a pnpm lockfile records each transitive edge's resolved
version but not the range its dependent declared, so the crossing rules see
every edge while the fit rules (the guard against an `overrides` pin) see
only the edges whose range is recorded — the importers' own dependencies
and peer dependencies.

The hold-back pass runs for a pnpm tree too, re-resolving one name at a
time with `pnpm update -r <name>`. What the loop drops is re-applied by
naming every member to one `pnpm update -r`, which places a peer-pinned
pair together; there is no per-peer-set fallback and no lockfile-record
surgery, since pnpm has no record to remove. A release-age cooldown is
pnpm's own `minimum-release-age` setting (pnpm 10.16 or later), honored by
running pnpm; the npm floor step is skipped.

## Auto-merge needs "up to date" required, or a merge queue

Once the producer job's own checks pass, the workflow arms `gh pr merge
--auto --rebase` — but `--auto` only waits for the checks a ruleset actually
requires; it says nothing about whether the branch is still current when the
merge finally happens. If the default branch moves again after CI and Codex
finish (a genuinely later, unrelated PR landing while this one waits), a
`--rebase` merge rebases this PR's already-tested commits onto that newer
base at merge time — a combination nothing has run CI against. Enable
**"Require branches to be up to date before merging"** in the ruleset (or
route merges through a merge queue, which re-validates the rebased result
before merging) so GitHub blocks the merge until the branch has actually
been updated and re-checked, rather than rebasing blind. Without one of
those two, treat the auto-merge as a convenience for the common case, not a
guarantee that what merges is what CI tested.
