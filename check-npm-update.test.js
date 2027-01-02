// @vitest-environment node
//
// The weekly dependency update runs unattended and its PR never gets a normal
// `pull_request` CI run, so this validator is most of what stands between a
// silent transitive major and `main`. Its failure mode is a FALSE PASS, which
// is why every case below asserts behavior on a real lockfile shape rather
// than the presence of a rule.
//
// The lockfile fixtures are hand-built and deliberately small. Each one names
// the tree RESHAPE it represents, because the shape is the whole point: the
// earlier versions of this check were correct on the case in front of them and
// blind to the next one, in both directions.
//
// Several were originally found against a design that guessed which instance
// "became" which and then tested the guess. That machinery is gone — pairs now
// come from each consumer's own resolution — so those fixtures are named for
// their tree shape rather than for the vanished mechanism they once probed.
// They are kept because the shapes are real and still have to come out right.

import { describe, expect, it } from './vitest-shim.mjs'

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  NODE_ARCH,
  NODE_PLATFORM,
  NOT_A_NODE_TARGET,
  installedVersions,
  lockfileFailures,
  satisfiesRange,
  manifestFailures,
  majorOf,
  resolveEdge,
  allFailures,
  directDependencyNames,
  isWalkableLock,
  manifestPaths,
  rebuildCandidates,
  droppedByRebuild,
  lockstepMembers,
  lockstepPartnerRecords,
  lockstepPairs,
  lockstepSplits,
  unresolved,
  updateSummary,
  workspacePaths,
} from './check-npm-update.mjs'

const pkg = (version, deps) => ({
  version,
  ...(deps ? { dependencies: deps } : {}),
})

const root = (deps) => ({ '': { dependencies: deps } })

describe('manifestFailures', () => {
  const base = {
    name: 'example',
    scripts: { test: 'vitest run' },
    dependencies: { alpha: '^1.2.0' },
    devDependencies: { beta: '~3.4.5' },
  }

  it('accepts a bump to a version the declared range already allowed', () => {
    const after = { ...base, dependencies: { alpha: '^1.9.9' } }
    expect(manifestFailures(base, after)).toEqual([])
  })

  it('accepts a pure key reordering outside the dependency sections', () => {
    const after = { scripts: { test: 'vitest run' }, name: 'example', ...base }
    expect(manifestFailures(base, after)).toEqual([])
  })

  // `in` walks the prototype chain, so a package named like an
  // Object.prototype property used to skip the ADDED branch and report a
  // garbled diagnosis built from the inherited function.
  it('reports a package named like an Object.prototype property as ADDED', () => {
    const after = { ...base, dependencies: { ...base.dependencies, constructor: '^1.0.0' } }
    expect(manifestFailures(base, after).join('\n')).toContain('dependencies.constructor was ADDED')
  })

  it('rejects a rewritten script, which would make every reported check meaningless', () => {
    const after = { ...base, scripts: { test: 'true' } }
    expect(manifestFailures(base, after)).toEqual([
      expect.stringContaining('outside its dependency sections'),
    ])
  })

  it('rejects a major, which no declared caret range allows', () => {
    const after = { ...base, dependencies: { alpha: '^2.0.0' } }
    expect(manifestFailures(base, after)).toEqual([
      expect.stringContaining('moved outside its existing range'),
    ])
  })

  it('rejects a caret minor on a 0.x package, where caret pins the minor', () => {
    const before = { ...base, dependencies: { alpha: '^0.6.0' } }
    const after = { ...base, dependencies: { alpha: '^0.7.0' } }
    expect(manifestFailures(before, after)).toEqual([
      expect.stringContaining('moved outside its existing range'),
    ])
  })

  it('rejects a downgrade that keeps the major', () => {
    const before = { ...base, dependencies: { alpha: '^2.17.6' } }
    const after = { ...base, dependencies: { alpha: '^2.0.0' } }
    expect(manifestFailures(before, after)).toEqual([
      expect.stringContaining('moved outside its existing range'),
    ])
  })

  it('rejects an added or removed package', () => {
    expect(manifestFailures(base, { ...base, dependencies: { alpha: '^1.2.0', gamma: '^1.0.0' } }))
      .toEqual([expect.stringContaining('was ADDED')])
    expect(manifestFailures(base, { ...base, dependencies: {} })).toEqual([
      expect.stringContaining('was REMOVED'),
    ])
  })

  it('rejects a swapped range operator', () => {
    const after = { ...base, dependencies: { alpha: '~1.2.0' } }
    expect(manifestFailures(base, after)).toEqual([
      expect.stringContaining('changed its range operator'),
    ])
  })

  it('stops on a range it cannot model rather than assuming it is fine', () => {
    const after = { ...base, dependencies: { alpha: 'git+https://example.com/alpha.git' } }
    expect(manifestFailures(base, after)).toEqual([
      expect.stringContaining('not a plain X.Y.Z registry range'),
    ])
  })

  // A save writes a partial range out in full, with the operator kept and
  // the version it chose: `^22` becomes `^22.20.5` under npm and pnpm
  // alike, and pnpm does it for every such declaration in a workspace.
  it('accepts a partial range written out in full, within what it admitted', () => {
    const before = { ...base, dependencies: { alpha: '^22', beta: '~1.2', gamma: '3' } }
    const after = { ...base, dependencies: { alpha: '^22.20.5', beta: '~1.2.9', gamma: '3.4.5' } }
    expect(manifestFailures(before, after)).toEqual([])
  })

  it('rejects a partial range written out past what it admitted, or under another operator', () => {
    const before = { ...base, dependencies: { alpha: '^22', beta: '~1.2' } }
    expect(manifestFailures(before, { ...base, dependencies: { alpha: '^23.0.0', beta: '~1.2.9' } })).toEqual([
      expect.stringContaining('alpha moved outside its existing range'),
    ])
    expect(manifestFailures(before, { ...base, dependencies: { alpha: '^22.20.5', beta: '^1.2.9' } })).toEqual([
      expect.stringContaining('beta changed its range operator'),
    ])
    // A union or a prerelease on the old side is still outside the model.
    expect(manifestFailures({ ...base, dependencies: { alpha: '^1 || ^2' } }, { ...base, dependencies: { alpha: '^2.0.0' } })).toEqual([
      expect.stringContaining('not a plain X.Y.Z registry range'),
    ])
  })
})

describe('resolveEdge', () => {
  const packages = {
    'node_modules/foo': pkg('2.0.0'),
    'node_modules/a': pkg('1.0.0', { foo: '*' }),
    'node_modules/a/node_modules/foo': pkg('1.0.0'),
    'node_modules/b': pkg('1.0.0', { foo: '*' }),
  }

  it('takes the nearest copy walking up from the dependent', () => {
    expect(resolveEdge(packages, 'node_modules/a', 'foo')).toBe('1.0.0')
  })

  it('falls through to a hoisted copy when there is no nested one', () => {
    expect(resolveEdge(packages, 'node_modules/b', 'foo')).toBe('2.0.0')
    expect(resolveEdge(packages, '', 'foo')).toBe('2.0.0')
  })

  it('returns null for an edge npm did not install', () => {
    expect(resolveEdge(packages, 'node_modules/a', 'absent')).toBeNull()
  })
})

describe('lockfileFailures', () => {
  it('passes a batch where everything moved within its major', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.2.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.3.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.4.2'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  // An `overrides` entry is authoritative for npm, so it holds a copy in
  // place while the dependent that declares it moves out from under. Nothing
  // moves, so the major rules above see a perfectly still tree — this is the
  // shape that shipped in clothescast's batch, where `firebase-functions`
  // 7.2.5 -> 7.3.2 took its declared `express` from `^4.21.0` to `^5.2.1`
  // while an `express: ^4` override kept 4.22.2 pinned underneath.
  it('catches a pinned copy its dependent no longer declares', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^2.0.0' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    // Nothing crossed a major and no version moved at all, so the rules above
    // cannot fire: anything reported here is this check and only this check.
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('foo')
  })

  // The same gap one shape over. The crossing rules iterate the BEFORE edge
  // set, so an edge the bump added is never visited at all — and the fit
  // check sat inside that loop, so an override pinning a newly declared
  // dependency sailed straight through.
  it('catches a pin under an edge the bump newly declared', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^2.0.0' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('foo')
  })

  it('catches a pin one level under a newly declared edge', () => {
    // The direct edge is fine; the misfit is inside the package it brought.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('bar')
  })

  it('catches a second copy whose new location resolves an edge differently', () => {
    // The mirror of the relocation case, and why the test is per-edge rather
    // than per-package: resolution is path-dependent, so another copy of the
    // same name@version can resolve the same edge somewhere else entirely.
    // `b`'s nested foo satisfies `bar ^2` from its own nested bar@2; the copy
    // `a` newly brings falls through to the hoisted bar@1.5.
    const before = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/b/node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/b/node_modules/bar': pkg('2.0.0'),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^1.0.0' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/b/node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/b/node_modules/bar': pkg('2.0.0'),
      'node_modules/bar': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('bar')
  })

  it('does not let an uninstallable copy vouch for a live one', () => {
    // The main traversal prunes an optional package no Node target can
    // install, and everything under it. Leaving those entries in the
    // baseline let an impossible subtree certify a newly live edge as
    // pre-existing.
    const impossible = (version, deps) => ({
      version,
      optional: true,
      cpu: ['wasm32'],
      ...(deps ? { dependencies: deps } : {}),
    })
    const before = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/b': pkg('1.0.0', { opt: '^1.0.0' }),
      'node_modules/opt': impossible('1.0.0', { foo: '^1.0.0' }),
      'node_modules/opt/node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...before,
      'node_modules/a': pkg('1.1.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('bar')
  })

  it('catches a second version of a name whose new declaration misfits', () => {
    // The baseline key needs the DECLARED RANGE too. Without it, `foo@1`
    // declaring `bar ^1` and resolving the pinned `bar@1.5` vouches for a
    // newly added `foo@2` declaring `bar ^2` and landing on the same pin —
    // and `foo@1` survives, so no paired traversal covers the new copy.
    const before = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.0.0', { bar: '^1.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^2.0.0' }),
      'node_modules/a/node_modules/foo': pkg('2.0.0', { bar: '^2.0.0' }),
      'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.0.0', { bar: '^1.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('bar')
  })

  it('does not report a standing pin when the consumer itself was bumped', () => {
    // The batch bumps `foo` and makes `a` newly depend on it. Keying the
    // baseline by name@version finds no prior copy of foo@1.1.0, calls every
    // edge below it new, and blames `a` for a pin that was already there.
    const before = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^1.0.0' }),
      'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.1.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('does not treat a relocated copy as a new package', () => {
    // A new edge can hoist an existing copy. A path-only test calls the
    // relocated package brand new and re-reports every standing override
    // under it — blaming whichever package newly depended on it.
    const before = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/b/node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^1.0.0' }),
      'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('does not descend into a package the before tree already had', () => {
    // Its edges are not new, whatever newly pointed at it, and they belong to
    // the both-sides arm — which knows how to suppress a standing override.
    // Walking them here would re-report every deliberate pin in the tree the
    // moment anything newly depended on it.
    const shared = {
      'node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const before = { ...root({ a: '^1.0.0' }), 'node_modules/a': pkg('1.0.0'), ...shared }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^1.0.0' }),
      ...shared,
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('catches a pin under a newly declared spaced comparator', () => {
    // The after-only arm reports only a definite `false`, so a range it
    // cannot parse slips through. A spaced comparator used to be exactly
    // that, which made this an end-to-end false pass rather than a nicety.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '>= 2.0.0' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('foo')
  })

  it('catches a prerelease pin under a newly declared wildcard edge', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/foo': pkg('1.5.0-beta.1'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '*' }),
      'node_modules/foo': pkg('1.5.0-beta.1'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('foo')
  })

  it('passes a newly declared edge whose resolution fits', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('refuses a newly declared edge whose range it cannot evaluate', () => {
    // This arm used to report only a definite misfit, on the reasoning that a
    // new dependency declared as a comparator range was ordinary and refusing
    // would hold packages back weekly for nothing. That held when the grammar
    // modeled almost nothing. With unions, comparators, intersections,
    // partial and x-ranges and hyphen ranges modeled, an unevaluable range is
    // a genuine outlier — and a new edge is exactly where a pin hides.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '2.0 - 2.9' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('cannot evaluate')
  })

  it('still passes a newly declared edge whose modelable range fits', () => {
    // The refusal above must not swallow the ordinary case: a comparator
    // range the grammar handles is answered, not refused.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '>=1.0.0' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('passes a pin that was already outside its range before the batch', () => {
    // A standing override the repo took deliberately. Re-reporting it would
    // stop every batch forever rather than the one that broke something.
    const tree = (foo) => ({
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '^2.0.0' }),
      'node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.5.0'), tree('1.6.0'))).toEqual([])
  })

  it('reports a definite misfit even when the baseline range cannot be modeled', () => {
    // `fitWas === null` says the OLD range is unmodelable, which is no
    // evidence the pin was already standing. Suppressing a certain answer on
    // the strength of an uncertain one is the wrong direction here.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '1.0 - 1.9' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^2.0.0' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('cannot model')
  })

  it('refuses a changed declaration when neither range can be modeled', () => {
    // The `null`/`null` pair was the last place an unknown still collapsed
    // into "fine": a definite misfit was reported and a known-good-turned-
    // unknown was reported, but two refusals fell out of the chain entirely.
    // npm accepts the old fit here and rejects the new one.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '1.0 - 1.9' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '2.0 - 2.9' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('cannot model either')
  })

  it('does not ask about an unmodelable range nothing changed under', () => {
    // The other half of the rule above, and what keeps it from firing weekly:
    // an exotic range that has sat there unchanged over an unchanged
    // resolution is never put to the fit check at all.
    const tree = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '1.0 - 2.9' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    expect(lockfileFailures(tree, { ...tree })).toEqual([])
  })

  it('checks a subtree that has just become installable', () => {
    // Nothing under an optional package no platform could install was ever on
    // disk, so "the range and the resolution both held" is not evidence a pin
    // was standing — there was no baseline to stand on. The misfit becomes
    // real the moment the `cpu` widens, and only installability changed.
    const before = {
      ...root({ foo: '^1.0.0' }),
      'node_modules/foo': {
        version: '1.0.0',
        optional: true,
        cpu: ['wasm32'],
        dependencies: { bar: '^2.0.0' },
      },
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ foo: '^1.0.0' }),
      'node_modules/foo': {
        version: '1.1.0',
        optional: true,
        cpu: [process.arch],
        dependencies: { bar: '^2.0.0' },
      },
      'node_modules/bar': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('bar')
  })

  it('checks a resolved copy that has just become installable', () => {
    // The consumer is live throughout; it is the PINNED COPY that was never
    // on disk. Both fits are false, so the standing-decision suppression
    // spoke for a baseline that never existed.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': { version: '1.0.0', optionalDependencies: { bar: '^2.0.0' } },
      'node_modules/bar': { version: '1.5.0', optional: true, cpu: ['wasm32'] },
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': { version: '1.1.0', optionalDependencies: { bar: '^2.0.0' } },
      'node_modules/bar': { version: '1.6.0', optional: true, cpu: [process.arch] },
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('bar')
  })

  it('still walks for crossings under a consumer that went off disk', () => {
    // The after-side liveness gate skips the FIT checks only. A subtree
    // leaving the tree can carry a major out with it, and the `onDisk` filter
    // on the edge is what decides that — so the child pair still has to be
    // queued. Written as a `continue` past the queueing, this went silent.
    const before = {
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        cpu: [process.arch],
        dependencies: { foo: '^1.0.0' },
      },
      'node_modules/gated/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.1.0',
        optional: true,
        cpu: ['wasm32'],
        dependencies: { foo: '^1.0.0' },
      },
      'node_modules/gated/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('2.0.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('different major')
  })

  it('does not let an unrelated removed copy vouch for a new one', () => {
    // `b` drops foo while `a` newly adds it, so the copy that went away is no
    // predecessor of the one that arrived — nothing pairs them. Both declare
    // the same range over the same pinned `bar`, which is what made a
    // name-keyed baseline call the new combination old news.
    const before = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/b/node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^2.0.0' }),
      'node_modules/a/node_modules/foo': pkg('2.0.0', { bar: '^2.0.0' }),
      'node_modules/b': pkg('1.1.0'),
      'node_modules/bar': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('bar')
  })

  it('does not let a surviving copy vouch for a new one beside it', () => {
    // `foo@1` keeps its tolerated `bar` override and stays put; the batch adds
    // a coexisting `foo@2` with the identical declaration and resolution.
    // A copy still doing its own job is not a baseline for a different one.
    const before = {
      ...root({ x: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ x: '^1.0.0', y: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.0.0', { bar: '^2.0.0' }),
      'node_modules/y': pkg('1.0.0', { foo: '^2.0.0' }),
      'node_modules/y/node_modules/foo': pkg('2.0.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('2.0.0')
  })

  it('does not report a misfit under a consumer that went off disk', () => {
    // A fit failure claims npm will install the combination. An optional
    // package that goes uninstallable takes its edges with it, so there is no
    // combination to hold anything back over.
    const before = {
      ...root({ foo: '^1.0.0' }),
      'node_modules/foo': { version: '1.0.0', optional: true, dependencies: { bar: '^1.0.0' } },
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ foo: '^1.0.0' }),
      'node_modules/foo': {
        version: '1.1.0',
        optional: true,
        cpu: ['wasm32'],
        dependencies: { bar: '^2.0.0' },
      },
      'node_modules/bar': pkg('1.5.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('does not report a misfit under an ancestor that went off disk', () => {
    // The nested copy carries no `cpu` of its own, so only the ancestor chain
    // says the subtree is unreachable.
    const before = {
      ...root({ p: '^1.0.0' }),
      'node_modules/p': { version: '1.0.0', optional: true, dependencies: { foo: '^1.0.0' } },
      'node_modules/p/node_modules/foo': pkg('1.0.0', { bar: '^1.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ p: '^1.0.0' }),
      'node_modules/p': {
        version: '1.1.0',
        optional: true,
        cpu: ['wasm32'],
        dependencies: { foo: '^1.0.0' },
      },
      'node_modules/p/node_modules/foo': pkg('1.1.0', { bar: '^2.0.0' }),
      'node_modules/bar': pkg('1.5.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('still reports a misfit under a consumer that stayed on disk', () => {
    // The same shape with the `cpu` left off, so the gate above cannot be
    // hiding a real failure.
    const before = {
      ...root({ foo: '^1.0.0' }),
      'node_modules/foo': { version: '1.0.0', optional: true, dependencies: { bar: '^1.0.0' } },
      'node_modules/bar': pkg('1.5.0'),
    }
    const after = {
      ...root({ foo: '^1.0.0' }),
      'node_modules/foo': { version: '1.1.0', optional: true, dependencies: { bar: '^2.0.0' } },
      'node_modules/bar': pkg('1.5.0'),
    }
    expect(lockfileFailures(before, after)).not.toEqual([])
  })

  it('does not re-report a standing pin under a consumer that stayed live', () => {
    // The other direction, and what keeps the rule above from re-reporting
    // every deliberate override the moment anything else moves: a consumer
    // that was installable on both sides keeps its baseline.
    const tree = (v) => ({
      ...root({ foo: '^1.0.0' }),
      'node_modules/foo': { version: v, dependencies: { bar: '^2.0.0' } },
      'node_modules/bar': pkg('1.5.0'),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('1.1.0'))).toEqual([])
  })

  it('honors optionalDependencies precedence over dependencies', () => {
    // npm: "entries in optionalDependencies will override entries of the same
    // name in dependencies". Reading the `dependencies` value first let an
    // unchanged decoy range mask the move in the one that actually applies.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': {
        version: '1.0.0',
        dependencies: { foo: '^1' },
        optionalDependencies: { foo: '^2' },
      },
      'node_modules/foo': pkg('2.1.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': {
        version: '1.1.0',
        dependencies: { foo: '^1' },
        optionalDependencies: { foo: '^3' },
      },
      'node_modules/foo': pkg('2.1.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('^3')
  })

  it('refuses a name two fields declare differently', () => {
    // Past the one rule npm documents there is no precedence to apply, so
    // which range it installed is not something field order can answer.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': {
        version: '1.0.0',
        dependencies: { foo: '^1.0.0' },
        peerDependencies: { foo: '^1.0.0' },
      },
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': {
        version: '1.1.0',
        dependencies: { foo: '^1.0.0' },
        peerDependencies: { foo: '^2.0.0' },
      },
      'node_modules/foo': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('peerDependencies')
  })

  it('does not call two fields ambiguous when they agree', () => {
    const tree = (a) => ({
      ...root({ a: '^1.0.0' }),
      'node_modules/a': {
        version: a,
        dependencies: { foo: '^1.0.0' },
        peerDependencies: { foo: '^1.0.0' },
      },
      'node_modules/foo': pkg('1.5.0'),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('1.1.0'))).toEqual([])
  })

  it('catches a pin whose version carries build metadata', () => {
    // Both sides used to answer null on the version alone, so the pair of
    // refusals waved through the combination this check exists to stop.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.5.0+build.1'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^2.0.0' }),
      'node_modules/foo': pkg('1.5.0+build.1'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('foo')
  })

  it('passes a bump whose resolution still satisfies the new range', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.2.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '^1.2.0' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('refuses when the new range is one it cannot check the pin against', () => {
    // Fail closed, as everywhere else here: a range this job cannot model
    // arriving over one it could is exactly where a silent pass would hide
    // the pin. `>=2.0.0` used to stand here and is modeled now, so it was
    // asserting the definite-misfit branch under this name, and so are
    // prerelease and partial comparators now; a hyphen range with partial
    // bounds is still outside the grammar.
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '^1.0.0' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { foo: '2.0 - 2.9' }),
      'node_modules/foo': pkg('1.5.0'),
    }
    const failures = lockfileFailures(before, after)
    expect(failures).not.toEqual([])
    expect(failures.join('\n')).toContain('cannot check the resolved')
  })

  it('catches an in-place transitive major', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('2.0.0'),
    }
    // Asserts that it is REJECTED and which package is named, not which of the
    // three rules produced the message. More than one rule fires here, and a
    // test pinned to one rule's phrasing reports a wording change as a
    // regression while a real miss elsewhere goes unnoticed.
    expect(lockfileFailures(before, after).join('\n')).toContain('foo')
    expect(lockfileFailures(before, after)).not.toEqual([])
  })

  // Below 1.0.0 the major is not the breaking boundary — caret semantics pin
  // the MINOR at 0.x (and the patch at 0.0.x), which is exactly what `ceil`
  // enforces for direct dependencies. Comparing bare majors here would let a
  // breaking transitive 0.5 -> 0.6 through as a "minor".
  const zeroXTree = (foo) => ({
    ...root({ a: '^1.0.0' }),
    'node_modules/a': pkg('1.0.0', { foo: '*' }),
    'node_modules/foo': pkg(foo),
  })

  it('catches a transitive 0.x minor step, which caret semantics make breaking', () => {
    const failures = lockfileFailures(zeroXTree('0.5.0'), zeroXTree('0.6.0'))
    expect(failures.join('\n')).toContain('foo')
    expect(failures).not.toEqual([])
  })

  it('passes a 0.x patch step within the minor', () => {
    expect(lockfileFailures(zeroXTree('0.5.0'), zeroXTree('0.5.1'))).toEqual([])
  })

  it('catches a 0.0.x step, where every release may break', () => {
    expect(lockfileFailures(zeroXTree('0.0.1'), zeroXTree('0.0.2'))).not.toEqual([])
  })

  // `accept-required-majors`: a crossing is taken when the dependent's own new
  // release requires it, and only then.
  describe('with acceptRequired', () => {
    const tree = ({ a = '1.0.0', range, foo, extra = {} }) => ({
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg(a, { foo: range }),
      'node_modules/foo': pkg(foo),
      ...extra,
    })
    const check = (before, after) => {
      const accepted = []
      const failures = lockfileFailures(before, after, { acceptRequired: true, accepted })
      return { failures, accepted: accepted.map(({ dep, from, to }) => `${dep} ${from} ${to}`) }
    }

    for (const [shape, was, now] of [
      ['a major', ['^1.0.0', '1.4.0'], ['^2.0.0', '2.1.0']],
      ['a 0.x minor', ['^0.5.0', '0.5.0'], ['^0.6.0', '0.6.0']],
      ['a 0.0.x step behind an exact pin', ['0.0.7', '0.0.7'], ['0.0.8', '0.0.8']],
    ]) {
      const before = tree({ range: was[0], foo: was[1] })
      const after = tree({ a: '1.1.0', range: now[0], foo: now[1] })
      it(`takes ${shape} the dependent's new release requires`, () => {
        expect(check(before, after)).toEqual({ failures: [], accepted: [`foo ${was[1]} ${now[1]}`] })
      })
      it(`still refuses ${shape} without the option`, () => {
        expect(lockfileFailures(before, after)).not.toEqual([])
      })
    }

    it('refuses a drift the new release would have been happy without', () => {
      for (const range of ['*', '>=1.0.0', '^1.0.0 || ^2.0.0']) {
        const { failures, accepted } = check(
          tree({ range, foo: '1.0.0' }),
          tree({ a: '1.1.0', range, foo: '2.0.0' }),
        )
        expect(failures.join('\n')).toContain('foo')
        expect(accepted).toEqual([])
      }
    })

    it('refuses a range that changed under a dependent that did not move', () => {
      const { failures } = check(tree({ range: '^1.0.0', foo: '1.0.0' }), tree({ range: '^2.0.0', foo: '2.0.0' }))
      expect(failures.join('\n')).toContain('now resolves foo')
    })

    it('refuses a range it cannot read', () => {
      const { failures } = check(
        tree({ range: '^1.0.0', foo: '1.0.0' }),
        tree({ a: '1.1.0', range: 'npm:foo@^2.0.0', foo: '2.0.0' }),
      )
      expect(failures.join('\n')).toContain('now resolves foo')
    })

    it('refuses a crossing of the root manifest\'s own', () => {
      const { failures } = check(
        { ...root({ foo: '^1.0.0' }), 'node_modules/foo': pkg('1.0.0') },
        { ...root({ foo: '^2.0.0' }), 'node_modules/foo': pkg('2.0.0') },
      )
      expect(failures.join('\n')).toContain('now resolves foo')
    })

    it('judges the steps beneath an accepted one on their own', () => {
      const below = (foo, range, bar) => ({
        'node_modules/foo': pkg(foo, { bar: range }),
        'node_modules/bar': pkg(bar),
      })
      const before = tree({ range: '^1.0.0', foo: '1.0.0', extra: below('1.0.0', '>=1.0.0', '1.0.0') })
      const moved = { a: '1.1.0', range: '^2.0.0', foo: '2.0.0' }
      const drift = check(before, tree({ ...moved, extra: below('2.0.0', '>=1.0.0', '2.0.0') }))
      expect(drift.accepted).toEqual(['foo 1.0.0 2.0.0'])
      expect(drift.failures.join('\n')).toContain('now resolves bar')
      const required = check(before, tree({ ...moved, extra: below('2.0.0', '^2.0.0', '2.0.0') }))
      expect(required).toEqual({ failures: [], accepted: ['foo 1.0.0 2.0.0', 'bar 1.0.0 2.0.0'] })
    })

    it('refuses when another dependent drifts onto the same copy', () => {
      const b = (foo) => ({ '': { dependencies: { a: '^1.0.0', b: '^1.0.0' } }, 'node_modules/b': pkg('1.0.0', { foo }) })
      const { failures } = check(
        { ...tree({ range: '^1.0.0', foo: '1.0.0' }), ...b('*') },
        { ...tree({ a: '1.1.0', range: '^2.0.0', foo: '2.0.0' }), ...b('*') },
      )
      expect(failures).toHaveLength(1)
      expect(failures[0]).toContain('b@1.0.0')
    })

    it('names each accepted step in the PR body, and says nothing when off', () => {
      const manifest = { dependencies: { a: '^1.0.0' } }
      const inputs = {
        manifestBefore: manifest,
        manifestAfter: manifest,
        lockBefore: { packages: tree({ range: '^1.0.0', foo: '1.4.0' }) },
        lockAfter: { packages: tree({ a: '1.1.0', range: '^2.0.0', foo: '2.1.0' }) },
      }
      expect(updateSummary({ ...inputs, acceptRequired: true })).toContain(
        '- `foo` 1.4.0 → 2.1.0, required by `a` 1.0.0 → 1.1.0 (`^2.0.0`)',
      )
      expect(updateSummary(inputs)).not.toContain('Breaking steps')
      expect(allFailures({ ...inputs, acceptRequired: true })).toEqual([])
      expect(allFailures(inputs)).not.toEqual([])
    })
  })

  // Two unparseable versions used to compare as null === null — a pass, on
  // exactly the input the walk understands least. Refusing is the direction
  // the rest of the file already leans; an UNCHANGED odd version is fine,
  // because identical strings cannot have crossed anything.
  it('refuses a changed version it cannot parse instead of comparing nulls', () => {
    const failures = lockfileFailures(zeroXTree('abc'), zeroXTree('def'))
    expect(failures.join('\n')).toContain('cannot rule out a breaking move')
  })

  it('passes an unparseable version that did not change', () => {
    expect(lockfileFailures(zeroXTree('abc'), zeroXTree('abc'))).toEqual([])
  })

  // The numeric core alone is not enough to accept a version — an unanchored
  // match would let "1.2.3abc" and "1.2.3def" both stop at the same "1.2.3"
  // prefix and compare as the SAME identity, two differently-malformed
  // strings silently waved through as "no crossing" on exactly the input
  // this walk trusts least.
  it('refuses junk immediately after the numeric core instead of matching a shared prefix', () => {
    const failures = lockfileFailures(zeroXTree('1.2.3abc'), zeroXTree('1.2.3def'))
    expect(failures.join('\n')).toContain('cannot rule out a breaking move')
  })

  it('accepts a real prerelease or build suffix after the numeric core', () => {
    expect(lockfileFailures(zeroXTree('1.2.3-beta.1'), zeroXTree('1.2.3-beta.2'))).toEqual([])
    expect(lockfileFailures(zeroXTree('1.2.3+build.1'), zeroXTree('1.2.3+build.2'))).toEqual([])
  })

  // A lookahead that only checks the character immediately after the patch
  // digit ("-" present, nothing more) still let two DIFFERENTLY malformed
  // suffixes share an identity by both starting with that one character —
  // "1.2.3-!!!" and "1.2.3-???" both satisfy "starts with -" and compared
  // equal. The whole tail has to parse as a valid prerelease/build string.
  it('refuses a malformed prerelease tail instead of matching on the leading separator', () => {
    const failures = lockfileFailures(zeroXTree('1.2.3-!!!'), zeroXTree('1.2.3-???'))
    expect(failures.join('\n')).toContain('cannot rule out a breaking move')
  })

  it('refuses a leading zero in the numeric core, which npm never publishes', () => {
    const failures = lockfileFailures(zeroXTree('01.2.3'), zeroXTree('01.2.4'))
    expect(failures.join('\n')).toContain('cannot rule out a breaking move')
  })

  // Round 32. `@tailwindcss/oxide-wasm32-wasi` declares `cpu: ["wasm32"]` and
  // is optional — and `wasm32` is not a value `process.arch` ever takes, so npm
  // skips it on every platform and it is on nobody's disk. Its dependencies are
  // BUNDLED, though, and `npm update` dissolves the bundle and re-resolves them
  // from the registry, which surfaced a 1.x -> 2.x jump (and an `@emnapi`
  // prerelease, dragged in by a sibling whose `latest` had already moved to
  // 2.x) in a batch that installs none of it. A crossing nobody can experience
  // is a standing false alarm for a weekly unattended job.
  it('ignores a crossing under a package no platform can install', () => {
    const tree = (foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        cpu: ['wasm32'],
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0'))).toEqual([])
  })

  // The other half, and the reason this is not "skip platform-gated packages".
  // arm64 IS a real Node arch, so a developer on one installs this for real — a
  // major under it has to stay caught even though CI runs linux/x64. The test
  // is "no Node target at all", not "not the runner's platform"; nothing in the
  // check knows arm64 specifically, it just appears in `process.arch`'s domain
  // where `wasm32` does not.
  it('still catches a crossing under a package some platform does install', () => {
    const tree = (foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        cpu: ['arm64'],
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0')).join('\n')).toContain('foo')
  })

  // Codex, round 32. The consumer-level skip fires too late for the parent's
  // OWN edge: root resolves the impossible package itself, and that comparison
  // happens before the package is ever popped as a consumer. The edge has to be
  // pruned where it is resolved, not where it is walked.
  it('ignores the impossible package itself crossing a major', () => {
    const tree = (gated) => ({
      ...root({ gated: '*' }),
      'node_modules/gated': { version: gated, optional: true, cpu: ['wasm32'] },
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0'))).toEqual([])
  })

  // Codex, round 32. npm's own matcher treats a lone `any` as a wildcard
  // (`npm-install-checks`: `list.length === 1 && list[0] === 'any'`), so this
  // package installs everywhere and must stay fully checked. Comparing the
  // token against the arch domain alone would prune it and its whole subtree.
  it('still catches a crossing under an `any` platform token', () => {
    const tree = (foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        cpu: ['any'],
        os: ['any'],
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0')).join('\n')).toContain('foo')
  })

  // A NON-optional package with an impossible cpu is a broken install, not one
  // npm quietly skips — worth surfacing rather than pruning.
  it('still catches a crossing under an impossible cpu that is not optional', () => {
    const tree = (foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': { version: '1.0.0', cpu: ['wasm32'], dependencies: { foo: '*' } },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0')).join('\n')).toContain('foo')
  })

  // npm's negation syntax means "anything except", which is satisfiable by
  // construction — so it is never an impossible constraint.
  it('still catches a crossing under a negated cpu constraint', () => {
    const tree = (foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        cpu: ['!arm64'],
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0')).join('\n')).toContain('foo')
  })

  // Codex, round 32. npm's checker wraps a bare string in a one-item list
  // (`typeof list === 'string'`), and a lockfile can record that shape, so
  // reading "not an array" as "unconstrained" left the false alarm in place.
  it('prunes a string cpu constraint no platform can install', () => {
    const tree = (foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        cpu: 'wasm32',
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0'))).toEqual([])
  })

  // Codex, round 32. A negation is not automatically satisfiable: npm rejects
  // the target outright when it matches a negated entry, so a list that both
  // allows and denies the same arch installs nowhere. Treating the mere
  // PRESENCE of a `!` as installable got this backwards.
  it('prunes a contradictory negated constraint', () => {
    const tree = (foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        cpu: ['arm64', '!arm64'],
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0'))).toEqual([])
  })

  // Codex, round 32. A package that BECOMES installable is real code entering
  // the tree, and its subtree has to be walked — so the prune needs both sides
  // uninstallable, not either. Pruning on the old side alone let a major under
  // a newly-installed package through.
  it('still catches a crossing under a package that becomes installable', () => {
    const tree = (cpu, foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        cpu: [cpu],
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    const failures = lockfileFailures(tree('wasm32', '1.0.0'), tree('x64', '2.0.0'))
    expect(failures.join('\n')).toContain('foo')
  })

  // The same argument reversed: a package leaving the tree is still a change
  // worth stopping on, and its subtree was installed right up until now.
  it('still catches a crossing under a package that becomes uninstallable', () => {
    const tree = (cpu, foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        cpu: [cpu],
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    const failures = lockfileFailures(tree('x64', '1.0.0'), tree('wasm32', '2.0.0'))
    expect(failures.join('\n')).toContain('foo')
  })

  // Codex, round 33. `haiku` is a real Node port and was missing from the
  // platform domain, so an optional package gated to it read as impossible and
  // was pruned along with its subtree. This is the costly direction — a missing
  // domain entry buys a missed major, where an extra one buys one comparison.
  it('still catches a crossing under a package gated to a rarely-named platform', () => {
    const tree = (foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        os: ['haiku'],
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0')).join('\n')).toContain('foo')
  })

  // Codex, round 33 again, and the sharper half: `openharmony` is in all three
  // lockfiles TODAY and is absent from `@types/node`'s union, so the types
  // package lags what npm ships and a guard against it alone would never have
  // caught this. The lockfile guard below is the one that would.
  it('still catches a crossing under a package gated to a newer platform', () => {
    const tree = (foo) => ({
      ...root({ gated: '^1.0.0' }),
      'node_modules/gated': {
        version: '1.0.0',
        optional: true,
        os: ['openharmony'],
        dependencies: { foo: '*' },
      },
      'node_modules/gated/node_modules/foo': pkg(foo),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0')).join('\n')).toContain('foo')
  })

  // Round 31's finding, and the one that retired the instance matcher. Nothing
  // is added or removed here — the same two `bar` copies exist on both sides,
  // and consumers merely REDISTRIBUTE across them: `x` stays on the nested
  // copy, `z` stays on the hoisted one, and `y` hoists out of `a` and so
  // switches from the first to the second. The two copies resolve different
  // `foo` majors, so `y`'s transitive `foo` crosses 1 -> 2.
  //
  // A matcher pairs instances one-to-one and exclusively, so both copies pair
  // with themselves, both are vouched for by the dependent that stayed, and
  // `y`'s move is not any pairing. Deriving pairs from each consumer's own
  // resolution has no such blind spot: `y` names the pair itself.
  it('catches a crossing when consumers redistribute across surviving copies', () => {
    const shared = {
      'node_modules/a': pkg('1.0.0', { x: '*', y: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/bar/node_modules/foo': pkg('1.0.0'),
      'node_modules/a/node_modules/x': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('2.0.0'),
      'node_modules/z': pkg('1.0.0', { bar: '*' }),
    }
    const before = {
      ...root({ a: '^1.0.0', z: '^1.0.0' }),
      ...shared,
      'node_modules/a/node_modules/y': pkg('1.0.0', { bar: '*' }),
    }
    const after = {
      ...root({ a: '^1.0.0', z: '^1.0.0' }),
      ...shared,
      'node_modules/y': pkg('1.0.0', { bar: '*' }),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain(
      'now resolves foo to a different major',
    )
  })

  // Round 26's finding, and a regression the previous round introduced: with
  // the two aggregate rules gone, the ONLY thing looking at a direct
  // devDependency is the root's own edge comparison — and `devDependencies`
  // was not in EDGE_FIELDS. A `*` range never changes, so the manifest check
  // is silent too, and most of what this repo declares is a devDependency.
  it('catches a direct devDependency crossing a major', () => {
    const before = {
      '': { dependencies: { keep: '^1.0.0' }, devDependencies: { beta: '*' } },
      'node_modules/beta': pkg('1.0.0'),
      'node_modules/keep': pkg('1.0.0'),
    }
    const after = {
      '': { dependencies: { keep: '^1.0.0' }, devDependencies: { beta: '*' } },
      'node_modules/beta': pkg('2.0.0'),
      'node_modules/keep': pkg('1.0.0'),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain('beta')
  })

  // The same omission from the other side: a subtree reachable ONLY through
  // the root's dev dependencies. Nothing admitted `a` as a live consumer, so
  // the whole dev-tooling tree — most of what CI actually runs — was never
  // walked. The crossing here is transitive, so the by-path rule would not
  // have covered it even before it was removed.
  it('catches a major under a dev-only subtree', () => {
    const tree = (foo) => ({
      '': { dependencies: { keep: '^1.0.0' }, devDependencies: { a: '^1.0.0' } },
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg(foo),
      'node_modules/keep': pkg('1.0.0'),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0')).join('\n')).toContain('foo')
  })

  // Round 28's finding, and an ordering bug inside round 25's fix rather than
  // a new blind spot. A consumer and its child relocate together, so liveness
  // has to be proven in chain order: root -> x -> a -> foo. Splitting a
  // rejected hypothesis inside the same loop that proves liveness meant
  // reaching `foo` first destroyed the pair that `a` was one pass away from
  // making live — and once split, each half falls through to its own
  // parent-local copy, so neither can see across `a`'s move and the crossing
  // between them vanishes.
  //
  // Splitting is now deferred until the liveness pass has otherwise converged.
  it('catches a crossing under a consumer and child that relocate together', () => {
    const before = {
      ...root({ x: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*' }),
      'node_modules/x/node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/x/node_modules/a/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0'),
    }
    const after = {
      ...root({ x: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*' }),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('2.0.0'),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain('bar')
  })

  // Round 30's finding, which refuted a claim written in the code and in
  // AGENTS.md: "containment is a partial order, so something is always
  // eligible." Containment on ONE side is a partial order; the eligibility
  // relation is a disjunction of two of them, and a union of partial orders
  // can cycle. Two wrong pairings contain each other on opposite sides here —
  // `x/nm/a` paired with `x/nm/foo/nm/a`, while its own child `x/nm/a/nm/foo`
  // is paired with `x/nm/foo` — so nothing was eligible and the outer loop
  // exited with both still pending.
  //
  // Two independent defects, both needed: the cycle stalled the split, and the
  // unpaired halves then derived their counterpart by walking up from the
  // instance's OLD directory, which is wrong precisely when the parent moved.
  it('catches a crossing where two names both relocate past unrelated newcomers', () => {
    const before = {
      ...root({ x: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*' }),
      'node_modules/x/node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/x/node_modules/a/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('2.0.0'),
    }
    const after = {
      ...root({ x: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*', foo: '*' }),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/x/node_modules/foo': pkg('1.0.0', { a: '*' }),
      'node_modules/x/node_modules/foo/node_modules/a': pkg('1.0.0'),
      'node_modules/bar': pkg('1.0.0'),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain('bar')
  })

  // The same cycle with NO leftover instances — `p` supplies a second copy of
  // each name on both sides, so the matcher pairs everything and the correct
  // pairing is reachable only by splitting. This is the fixture that proves
  // the cycle fallback: above, the real `a` and `foo` copies were left over as
  // unpaired additions and got picked up without any split, so removing the
  // fallback did not turn it red. Two defects, two fixtures.
  it('catches the same relocation when every copy has a same-name counterpart', () => {
    const before = {
      ...root({ x: '^1.0.0', p: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*' }),
      'node_modules/x/node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/x/node_modules/a/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/p': pkg('1.0.0', { a: '*', foo: '*' }),
      'node_modules/p/node_modules/a': pkg('1.0.0'),
      'node_modules/p/node_modules/foo': pkg('1.0.0'),
      'node_modules/bar': pkg('2.0.0'),
    }
    const after = {
      ...root({ x: '^1.0.0', p: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*', foo: '*' }),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/x/node_modules/foo': pkg('1.0.0', { a: '*' }),
      'node_modules/x/node_modules/foo/node_modules/a': pkg('1.0.0'),
      'node_modules/p': pkg('1.0.0', { a: '*', foo: '*' }),
      'node_modules/bar': pkg('1.0.0'),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain(
      'now resolves bar to a different major',
    )
  })

  // Round 29's finding, and the second ordering bug in the same mechanism —
  // deferring the split fixed *when* it happens, this fixes *which one*. `x`'s
  // nested `a` hoists out, but an unrelated newcomer deeper under `x` wins the
  // matcher's location affinity, so the `a` pair is a wrong guess that cannot
  // prove liveness. `foo` moved with `a` and cannot be proven until `a` is.
  // Splitting `foo` first strands both halves on parent-local copies, and the
  // crossing through the hoisted `a` is never on either side of a comparison.
  it('catches a crossing under a relocation the matcher would mis-pair', () => {
    const before = {
      ...root({ x: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*' }),
      'node_modules/x/node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/x/node_modules/a/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0'),
    }
    const after = {
      ...root({ x: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*', q: '*' }),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0', { bar: '*' }),
      'node_modules/x/node_modules/q': pkg('1.0.0', { a: '*' }),
      'node_modules/x/node_modules/q/node_modules/a': pkg('1.0.0'),
      'node_modules/bar': pkg('2.0.0'),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain('bar')
  })

  // Round 27's finding. npm splits a workspace across two lockfile entries and
  // `isPackage` rejects both: the versioned one sits at its repo path with no
  // `node_modules/` segment, and the one under `node_modules` is a bare
  // `link: true` record with no version. Nothing admitted it as a consumer, so
  // its edges — including the dev edges the previous round went to some
  // trouble to start walking — were never compared.
  //
  // These repos have no workspaces today. The fixture is here because the
  // failure mode is silence: adding one would quietly narrow what the monthly
  // job checks, with nothing red to say so.
  it('walks a workspace as a consumer', () => {
    const tree = (foo) => ({
      '': { workspaces: ['packages/*'], dependencies: { keep: '^1.0.0' } },
      'packages/a': { name: 'a', version: '1.0.0', devDependencies: { foo: '*' } },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/foo': pkg(foo),
      'node_modules/keep': pkg('1.0.0'),
    })
    expect(lockfileFailures(tree('1.0.0'), tree('2.0.0')).join('\n')).toContain('foo')
    // …and does not fire on the in-range move, so the assertion above cannot
    // pass just because seeding the workspace made everything look like a
    // crossing.
    expect(lockfileFailures(tree('1.0.0'), tree('1.4.0'))).toEqual([])
  })

  // Round 17's finding. Two copies of one consumer swap majors in opposite
  // directions, so every per-NAME aggregate is bit-for-bit identical.
  it('catches two copies of a consumer swapping majors in opposite directions', () => {
    const shared = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/b': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/b/node_modules/bar': pkg('1.0.0', { foo: '*' }),
    }
    const before = {
      ...shared,
      'node_modules/a/node_modules/bar/node_modules/foo': pkg('1.0.0'),
      'node_modules/b/node_modules/bar/node_modules/foo': pkg('2.0.0'),
    }
    const after = {
      ...shared,
      'node_modules/a/node_modules/bar/node_modules/foo': pkg('2.0.0'),
      'node_modules/b/node_modules/bar/node_modules/foo': pkg('1.0.0'),
    }

    // The aggregate this fixture is built to defeat really is unchanged.
    const majors = (tree) =>
      Object.entries(tree)
        .filter(([path]) => path.endsWith('node_modules/foo'))
        .map(([, entry]) => majorOf(entry.version))
        .sort()
    expect(majors(before)).toEqual(majors(after))

    expect(lockfileFailures(before, after)).not.toEqual([])
  })

  // Round 16's finding, and the one that keying by path misses: the consumer
  // changes location in the same batch as it crosses, so it shares no path to
  // compare and its old id looks deleted.
  it('catches a consumer that hoists as it crosses', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/foo': pkg('2.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('2.0.0'),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain('different major')
  })

  // The case neither summary rule can see: a nested foo@1 is dropped so its
  // dependent falls through to an already-hoisted foo@2, while another
  // dependent keeps its own foo@1. No shared path changed major, and the major
  // set for foo is still {1,2}. Nothing aggregate moved — but b crossed.
  it('catches a consumer falling through to a hoisted copy while the tree summary holds still', () => {
    const before = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/foo': pkg('2.0.0'),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/b': pkg('1.0.0', { foo: '*' }),
      'node_modules/b/node_modules/foo': pkg('1.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/foo': pkg('2.0.0'),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/b': pkg('1.0.0', { foo: '*' }),
    }

    // Both summaries really are identical across this update — otherwise the
    // test would pass for a reason that has nothing to do with rule (3).
    const pathMajors = (tree) =>
      Object.entries(tree)
        .filter(([path, entry]) => path.includes('node_modules/') && entry.version)
        .map(([path, entry]) => `${path}@${majorOf(entry.version)}`)
    const shared = pathMajors(before).filter((x) => pathMajors(after).includes(x))
    expect(pathMajors(before).filter((x) => !shared.includes(x))).toEqual([
      'node_modules/b/node_modules/foo@1',
    ])
    expect(new Set(pathMajors(after).map((x) => x.split('@').pop()))).toEqual(new Set(['1', '2']))

    const failures = lockfileFailures(before, after)
    expect(failures.join('\n')).toContain('different major')
    expect(failures.join('\n')).toContain('foo')
  })

  it('passes a dedupe that collapses two identical copies without changing what anyone resolves', () => {
    const before = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/b': pkg('1.0.0', { foo: '*' }),
      'node_modules/b/node_modules/foo': pkg('1.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', b: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/b': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  // The false positive that sinks a naive `name@version` identity: the
  // consumer is bumped and hoisted in the same batch while what it resolves
  // does not move at all.
  it('passes a consumer that is itself bumped and hoisted with its dependency unchanged', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.2.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.3.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  // The other half of the same trap, and the one that actually bites: with a
  // `name@version` identity this consumer goes unmatched, so its crossing is
  // never compared and the run goes green. The failure mode is silence, not a
  // false alarm — which is why it needs its own fixture rather than being
  // assumed covered by the no-false-positive case above.
  it('catches a consumer that crosses in the same batch as it is bumped and hoisted', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.2.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/foo': pkg('2.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/bar': pkg('1.3.0', { foo: '*' }),
      'node_modules/foo': pkg('2.0.0'),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain('different major')
  })

  // When two identical copies dedupe to one, the matcher pairs a single
  // survivor and leaves the other in `removed`. Comparing only the pairs threw
  // that report away, so if the copy that vanished resolved a different major
  // than the survivor does, whoever depended on it crossed unnoticed. Both
  // summaries hold still here: `c` keeps a foo@1 alive so the by-name set is
  // {1,2} either way, and the vanished path has no after-side entry for the
  // by-path rule to compare.
  it('catches a crossing carried by a consumer that deduped away', () => {
    const before = {
      ...root({ a: '^1.0.0', b: '^1.0.0', c: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('2.0.0'),
      'node_modules/b': pkg('1.0.0', { bar: '*' }),
      'node_modules/b/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/b/node_modules/foo': pkg('1.0.0'),
      'node_modules/c': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
    }
    // The two `bar` copies collapse to one hoisted copy, which resolves foo@1.
    // a's transitive foo therefore goes 2 -> 1.
    const after = {
      ...root({ a: '^1.0.0', b: '^1.0.0', c: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/foo': pkg('2.0.0'),
      'node_modules/b': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/c': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
    }

    const fooMajors = (tree) =>
      new Set(
        Object.entries(tree)
          .filter(([p, e]) => p.endsWith('node_modules/foo') && e.version)
          .map(([, e]) => majorOf(e.version)),
      )
    expect(fooMajors(before)).toEqual(fooMajors(after))

    expect(lockfileFailures(before, after).join('\n')).toContain('different major')
  })

  // The other side of the removed-instance path, and the reason it needs a
  // live-dependent test: a copy vanishing is not by itself a fall-through. Here
  // `a` legitimately DROPS bar while a hoisted bar survives for `c`. Nobody
  // lands on that hoisted copy from a's branch, so comparing the two describes
  // a hop no consumer makes — and would reject a dropped dependency as a
  // transitive major. `d` keeps a foo@1 alive so the by-name rule stays quiet
  // and this fixture isolates exactly that path.
  it('passes when a dependency is dropped rather than crossed', () => {
    const before = {
      ...root({ a: '^1.0.0', c: '^1.0.0', d: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/c': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/d': pkg('1.0.0', { foo: '*' }),
      'node_modules/d/node_modules/foo': pkg('1.0.0'),
      'node_modules/foo': pkg('2.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', c: '^1.0.0', d: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0'),
      'node_modules/c': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/d': pkg('1.0.0', { foo: '*' }),
      'node_modules/d/node_modules/foo': pkg('1.0.0'),
      'node_modules/foo': pkg('2.0.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  // The mirror of the dedupe case: a copy that APPEARS. `a` used the hoisted
  // bar@1, whose foo resolved foo@1; after the update `a` has its own nested
  // bar@1 resolving foo@2, while the hoisted copy stays for `c`. bar never
  // changes major and foo's set is {1,2} either way, so both summaries hold
  // still — but a's transitive foo went 1 -> 2.
  it('catches a crossing carried by a newly added consumer copy', () => {
    const before = {
      ...root({ a: '^1.0.0', c: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/c': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
      'node_modules/c/node_modules/foo': pkg('2.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', c: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('2.0.0'),
      'node_modules/c': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
      'node_modules/c/node_modules/foo': pkg('2.0.0'),
    }

    const fooMajors = (tree) =>
      new Set(
        Object.entries(tree)
          .filter(([p, e]) => p.endsWith('node_modules/foo') && e.version)
          .map(([, e]) => majorOf(e.version)),
      )
    expect(fooMajors(before)).toEqual(fooMajors(after))

    expect(lockfileFailures(before, after).join('\n')).toContain('different major')
  })

  // And the mirror of the dropped-dependency case. `a` ADDS a dependency on
  // bar, which lands nested while a hoisted bar stays for `c`. The new copy
  // resolves a different foo than the hoisted one does, but `a` never depended
  // on bar before, so nobody crossed — there was no previous resolution to
  // cross from. Without the was-depended test this reads as a transitive major.
  it('passes when a dependency is newly added rather than crossed', () => {
    const before = {
      ...root({ a: '^1.0.0', c: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0'),
      'node_modules/c': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
      'node_modules/c/node_modules/foo': pkg('2.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', c: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('2.0.0'),
      'node_modules/c': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
      'node_modules/c/node_modules/foo': pkg('2.0.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  // Liveness chains, so the scan has to run to a fixed point. Two levels dedupe
  // in the same update — both the `a` copies and the `bar` copies collapse — so
  // the orphaned `bar` is used only by the orphaned `a`. Asking "who still
  // depends on this" against a snapshot of the MATCHED pairs answers "nobody"
  // and drops it, while x's transitive foo goes 2 -> 1 and every summary holds
  // still.
  it('catches a crossing when two levels dedupe in the same update', () => {
    const before = {
      ...root({ x: '^1.0.0', y: '^1.0.0', z: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*' }),
      'node_modules/x/node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/x/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/x/node_modules/foo': pkg('2.0.0'),
      'node_modules/y': pkg('1.0.0', { a: '*' }),
      'node_modules/y/node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/y/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/y/node_modules/foo': pkg('1.0.0'),
      'node_modules/z': pkg('1.0.0', { foo: '*' }),
      'node_modules/z/node_modules/foo': pkg('2.0.0'),
    }
    const after = {
      ...root({ x: '^1.0.0', y: '^1.0.0', z: '^1.0.0' }),
      'node_modules/x': pkg('1.0.0', { a: '*' }),
      'node_modules/y': pkg('1.0.0', { a: '*' }),
      'node_modules/a': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('1.0.0'),
      'node_modules/z': pkg('1.0.0', { foo: '*' }),
      'node_modules/z/node_modules/foo': pkg('2.0.0'),
    }

    const fooMajors = (tree) =>
      new Set(
        Object.entries(tree)
          .filter(([p, e]) => p.endsWith('node_modules/foo') && e.version)
          .map(([, e]) => majorOf(e.version)),
      )
    expect(fooMajors(before)).toEqual(fooMajors(after))

    expect(lockfileFailures(before, after).join('\n')).toContain('different major')
  })

  // Resolution is positional, not declarative: a package resolves whatever
  // sits above it whether or not it asked for it. So "this instance was
  // resolvable from that consumer" is not evidence the consumer used it. Here
  // `q` drops bar (orphaning `a/node_modules/bar`, which only `q` ever used)
  // while `a` independently ADDS bar and gets the hoisted copy. Checking only
  // the far side of the pair lets a's brand-new edge supply liveness for an
  // instance it never depended on, and the batch is rejected for a crossing
  // nobody made.
  it('passes when an added edge coincidentally resolves to an orphaned copy', () => {
    const before = {
      ...root({ a: '^1.0.0', c: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { q: '*' }),
      'node_modules/a/node_modules/q': pkg('1.0.0', { bar: '*', foo: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/c': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('2.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', c: '^1.0.0' }),
      'node_modules/a': pkg('1.1.0', { q: '*', bar: '*' }),
      'node_modules/a/node_modules/q': pkg('1.1.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/c': pkg('1.0.0', { bar: '*' }),
      'node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/foo': pkg('2.0.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  // The matcher pairs by version when locations differ, which is a hypothesis
  // rather than a fact: `q` dropping bar@1 while `p` independently adds bar@1
  // produces exactly that shape out of two copies with nothing to do with each
  // other. Comparing them describes a move no consumer made — and since they
  // were paired, they never reach the unpaired-instance path where liveness
  // was already being checked.
  it('passes when one dependency drops a copy and another adds an unrelated one', () => {
    const before = {
      ...root({ q: '^1.0.0', p: '^1.0.0', z: '^1.0.0' }),
      'node_modules/q': pkg('1.0.0', { bar: '*' }),
      'node_modules/q/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/q/node_modules/foo': pkg('1.0.0'),
      'node_modules/p': pkg('1.0.0'),
      'node_modules/z': pkg('1.0.0', { foo: '*' }),
      'node_modules/z/node_modules/foo': pkg('1.0.0'),
      'node_modules/foo': pkg('2.0.0'),
    }
    const after = {
      ...root({ q: '^1.0.0', p: '^1.0.0', z: '^1.0.0' }),
      'node_modules/q': pkg('1.1.0'),
      'node_modules/p': pkg('1.1.0', { bar: '*' }),
      'node_modules/p/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/z': pkg('1.0.0', { foo: '*' }),
      'node_modules/z/node_modules/foo': pkg('1.0.0'),
      'node_modules/foo': pkg('2.0.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  // A rejected pairing must not take the instance down with it. `q`'s nested
  // bar disappears and `q` falls through to `a/node_modules/bar`, but the
  // matcher pairs the vanished copy with an unrelated newly added
  // `b/node_modules/bar`. That hypothesis fails liveness — correctly — and if
  // it is simply dropped, the vanished copy is never compared against the copy
  // `q` actually uses now, so its foo 2 -> 1 goes unreported with both
  // summaries unchanged.
  it('catches a crossing where a vanished copy is not the one a consumer moved to', () => {
    const before = {
      ...root({ a: '^1.0.0', z: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { q: '*', b: '*', bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/q': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/q/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/q/node_modules/foo': pkg('2.0.0'),
      'node_modules/a/node_modules/b': pkg('1.0.0'),
      'node_modules/z': pkg('1.0.0', { foo: '*' }),
      'node_modules/z/node_modules/foo': pkg('2.0.0'),
      'node_modules/foo': pkg('1.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0', z: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { q: '*', b: '*', bar: '*' }),
      'node_modules/a/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/q': pkg('1.0.0', { bar: '*' }),
      'node_modules/a/node_modules/b': pkg('1.1.0', { bar: '*' }),
      'node_modules/a/node_modules/b/node_modules/bar': pkg('1.0.0', { foo: '*' }),
      'node_modules/z': pkg('1.0.0', { foo: '*' }),
      'node_modules/z/node_modules/foo': pkg('2.0.0'),
      'node_modules/foo': pkg('1.0.0'),
    }

    const fooMajors = (tree) =>
      new Set(
        Object.entries(tree)
          .filter(([p, e]) => p.endsWith('node_modules/foo') && e.version)
          .map(([, e]) => majorOf(e.version)),
      )
    expect(fooMajors(before)).toEqual(fooMajors(after))

    expect(lockfileFailures(before, after).join('\n')).toContain('different major')
  })

  it('passes a brand-new subdependency of something that moved in range', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.2.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.3.0', { fresh: '*' }),
      'node_modules/fresh': pkg('4.0.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('catches a major the root itself resolves, even with the range untouched', () => {
    const before = {
      ...root({ alpha: '*' }),
      'node_modules/alpha': pkg('1.0.0'),
    }
    const after = {
      ...root({ alpha: '*' }),
      'node_modules/alpha': pkg('2.0.0'),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain('alpha')
    expect(lockfileFailures(before, after)).not.toEqual([])
  })

  it('ignores link and workspace records, which carry no resolved version', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': { resolved: 'packages/a', link: true },
      'packages/a': { name: 'a' },
    }
    expect(lockfileFailures(before, { ...before })).toEqual([])
  })

  it('stops when an edge declared on both sides resolves on only one', () => {
    const before = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { opt: '*' }),
      'node_modules/opt': pkg('1.0.0'),
    }
    const after = {
      ...root({ a: '^1.0.0' }),
      'node_modules/a': pkg('1.0.0', { opt: '*' }),
    }
    expect(lockfileFailures(before, after).join('\n')).toContain('resolves to a copy on only one')
  })
})

// The two shapes that retired the by-path and by-name aggregate rules. Both
// are ordinary add-and-drop batches with no consumer keeping the edge across
// the update, and both were rejected as transitive majors until liveness
// became the only test.
describe('add-and-drop is not a crossing', () => {
  const pkgL = (version, deps) => ({
    version,
    ...(deps ? { dependencies: deps } : {}),
  })

  it('passes when every dependent of a stable path turns over', () => {
    const before = {
      ...root({ q: '^1.0.0', p: '^1.0.0' }),
      'node_modules/q': pkgL('1.0.0', { bar: '*' }),
      'node_modules/p': pkgL('1.0.0'),
      'node_modules/bar': pkgL('1.0.0', { foo: '*' }),
      'node_modules/bar/node_modules/foo': pkgL('1.0.0'),
      'node_modules/foo': pkgL('2.0.0'),
    }
    const after = {
      ...root({ q: '^1.0.0', p: '^1.0.0' }),
      'node_modules/q': pkgL('1.1.0'),
      'node_modules/p': pkgL('1.1.0', { bar: '*' }),
      'node_modules/bar': pkgL('1.0.0', { foo: '*' }),
      'node_modules/foo': pkgL('2.0.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })

  it('passes when one package drops a major and another picks up a different one', () => {
    const before = {
      ...root({ q: '^1.0.0', p: '^1.0.0' }),
      'node_modules/q': pkgL('1.0.0', { bar: '*' }),
      'node_modules/p': pkgL('1.0.0'),
      'node_modules/bar': pkgL('1.0.0'),
    }
    const after = {
      ...root({ q: '^1.0.0', p: '^1.0.0' }),
      'node_modules/q': pkgL('1.1.0'),
      'node_modules/p': pkgL('1.1.0', { bar: '*' }),
      'node_modules/bar': pkgL('2.0.0'),
    }
    expect(lockfileFailures(before, after)).toEqual([])
  })
})

// The @types/node guard above is necessary but NOT sufficient, and openharmony
// is the proof: it is in every one of these lockfiles today and is absent from
// that union, so the types package lags what npm actually ships. This guard
// asks the lockfile instead — every `cpu`/`os` value a real dependency declares
// must either be a Node target we know about, or be explicitly classified as
// not one. A new platform binding entering the tree then fails CI and gets a
// deliberate decision, rather than defaulting to "impossible" and silently
// pruning its subtree.
describe('installability domains vs. this lockfile', () => {
  // This repository deliberately ships no dependencies, so there is no
  // lockfile here to classify: the two lockfile-bound tests below run in a
  // CONSUMER checkout (where ./package-lock.json exists) and skip here. The
  // syntax tests after them are pure logic and run everywhere.
  const lockUrl = new URL('./package-lock.json', import.meta.url)
  const lock = existsSync(lockUrl)
    ? JSON.parse(readFileSync(lockUrl, 'utf8'))
    : null

  // npm's syntax, read the way `checkList` reads it: a leading `!` negates a
  // target and a lone `any` is a wildcard. Both are ordinary, valid values a
  // future batch can introduce, so the raw token has to be normalized to the
  // TARGET before classifying it — comparing `!win32` against the domain would
  // fail a perfectly good lockfile and turn the weekly job red for no reason,
  // which is precisely the cry-wolf this file exists to avoid.
  const unclassified = (packages, field, domain) => {
    const targets = new Set()
    for (const entry of Object.values(packages)) {
      for (const value of [].concat(entry[field] || [])) {
        const target = String(value).replace(/^!/, '')
        if (target !== 'any') targets.add(target)
      }
    }
    return [...targets]
      .filter((t) => !domain.includes(t) && !NOT_A_NODE_TARGET.includes(t))
      .sort()
  }

  it.skipIf(!lock)('classify every cpu the lockfile declares', () => {
    expect(unclassified(lock.packages, 'cpu', NODE_ARCH)).toEqual([])
  })

  it.skipIf(!lock)('classify every os the lockfile declares', () => {
    expect(unclassified(lock.packages, 'os', NODE_PLATFORM)).toEqual([])
  })

  // The guard's own regression test: today's lockfiles carry no negation or
  // wildcard, so without this the normalization above would be unexercised.
  it('accept npm negation and wildcard syntax as classified', () => {
    const packages = {
      'node_modules/a': { version: '1.0.0', os: ['!win32'], cpu: ['!arm'] },
      'node_modules/b': { version: '1.0.0', os: ['any'], cpu: ['any'] },
    }
    expect(unclassified(packages, 'os', NODE_PLATFORM)).toEqual([])
    expect(unclassified(packages, 'cpu', NODE_ARCH)).toEqual([])
  })

  it('still reject a target that is neither known nor classified', () => {
    const packages = { 'node_modules/a': { version: '1.0.0', os: ['plan9'] } }
    expect(unclassified(packages, 'os', NODE_PLATFORM)).toEqual(['plan9'])
  })
})

// Codex's P1 on the port PR (npm-update#1): `lockBefore.packages || {}`
// silently replaced a lockfileVersion 1 file's entire graph with an empty
// object — no root consumer seeded, so an updated v2/v3 lockfile full of
// transitive majors still returned success. The checker's creed is
// fail-closed: a lockfile shape it cannot walk is a failure to report, never
// an empty result.
describe('allFailures on lockfiles it cannot walk', () => {
  const manifest = { dependencies: { foo: '^1.0.0' } }
  const v3 = {
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { foo: '^1.0.0' } },
      'node_modules/foo': { version: '1.0.0' },
    },
  }
  const v1 = { lockfileVersion: 1, dependencies: { foo: { version: '1.0.0' } } }

  it('walks a packages-bearing pair cleanly', () => {
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: v3, lockAfter: v3 }),
    ).toEqual([])
  })

  it('fails closed when the baseline lockfile has no packages section', () => {
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: v1, lockAfter: v3 }),
    ).toEqual([expect.stringContaining('no "packages" section')])
  })

  it('fails closed when the updated lockfile has no packages section', () => {
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: v3, lockAfter: v1 }),
    ).toEqual([expect.stringContaining('no "packages" section')])
  })
})

// Round two on the same fail-closed creed, both from Codex on npm-update#1.
// A `packages` map that EXISTS but has no object root record ("") seeds no
// consumer, so `{}` walked as-is is the same silent pass the missing-map
// guard just closed. And the root record is the walk's trust anchor: it is
// supposed to mirror package.json, so a lockfile-only edit that drops an
// edge from it makes the walk read a direct major crossing as a legitimate
// removal — the manifest check never sees the lockfile, and the lockfile
// walk skips dropped edges by design. The root record therefore gets
// verified against the manifest before anything is walked.
describe('allFailures on a rootless or manifest-disagreeing packages map', () => {
  const manifest = { dependencies: { foo: '^1.0.0' } }
  const lock = (rootDeps, fooVersion) => ({
    lockfileVersion: 3,
    packages: {
      '': rootDeps === null ? undefined : { dependencies: rootDeps },
      'node_modules/foo': { version: fooVersion },
    },
  })

  it('fails closed when packages has no object root record', () => {
    const empty = { lockfileVersion: 3, packages: {} }
    const good = lock({ foo: '^1.0.0' }, '1.0.0')
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: empty, lockAfter: good }),
    ).toEqual([expect.stringContaining('no root record')])
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: good, lockAfter: empty }),
    ).toEqual([expect.stringContaining('no root record')])
  })

  it('fails when the updated root record drops an edge the manifest still declares', () => {
    const before = lock({ foo: '^1.0.0' }, '1.0.0')
    const after = lock({}, '2.0.0')
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: before, lockAfter: after }),
    ).toEqual([expect.stringContaining('disagrees with package.json')])
  })

  it('fails when the root record declares an edge the manifest does not', () => {
    const before = lock({ foo: '^1.0.0' }, '1.0.0')
    const after = {
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { foo: '^1.0.0', extra: '*' } },
        'node_modules/foo': { version: '1.0.0' },
        'node_modules/extra': { version: '1.0.0' },
      },
    }
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: before, lockAfter: after }),
    ).toEqual([expect.stringContaining('disagrees with package.json')])
  })

  it('fails when the root record holds a different range than the manifest', () => {
    const before = lock({ foo: '^1.0.0' }, '1.0.0')
    const after = lock({ foo: '^2.0.0' }, '2.0.0')
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: before, lockAfter: after }),
    ).toEqual([expect.stringContaining('disagrees with package.json')])
  })

  it('passes when root record and manifest agree on every section', () => {
    const before = lock({ foo: '^1.0.0' }, '1.0.0')
    const after = lock({ foo: '^1.0.0' }, '1.1.0')
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: before, lockAfter: after }),
    ).toEqual([])
  })
})

// Codex round three, still on npm-update#1: the CLI fed allFailures only the
// ROOT manifest, so a workspace's package.json never reached
// manifestFailures — its scripts could be rewritten or a range moved outside
// its declared bounds, with the workspace's lockfile record updated to
// match, and the check still passed. The lockfile walk does not cover this:
// it accepts added and dropped edges by design, and record agreement was
// only verified for the root. So workspaces are discovered from the
// lockfiles themselves and each one's manifest is validated exactly like
// the root's — same manifest rules, same record-agreement rule.
describe('allFailures over workspace manifests', () => {
  const rootManifest = { dependencies: {}, workspaces: ['packages/a'] }
  const wsManifest = (deps, extra = {}) => ({ name: 'a', version: '1.0.0', dependencies: deps, ...extra })
  const lock = (wsDeps, fooVersion) => ({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: {}, workspaces: ['packages/a'] },
      'packages/a': { name: 'a', version: '1.0.0', dependencies: wsDeps },
      'node_modules/a': { link: true },
      'node_modules/foo': { version: fooVersion },
    },
  })
  const base = {
    manifestBefore: rootManifest,
    manifestAfter: rootManifest,
    lockBefore: lock({ foo: '^1.0.0' }, '1.0.0'),
    lockAfter: lock({ foo: '^1.0.0' }, '1.1.0'),
  }
  const ws = (before, after) => ({ 'packages/a': { manifestBefore: before, manifestAfter: after } })

  it('discovers workspace paths from a packages map', () => {
    expect(workspacePaths(base.lockBefore.packages)).toEqual(['packages/a'])
  })

  it('passes an agreeing workspace', () => {
    expect(
      allFailures({ ...base, workspaces: ws(wsManifest({ foo: '^1.0.0' }), wsManifest({ foo: '^1.0.0' })) }),
    ).toEqual([])
  })

  it('catches a workspace script rewrite', () => {
    expect(
      allFailures({
        ...base,
        workspaces: ws(
          wsManifest({ foo: '^1.0.0' }, { scripts: { test: 'vitest' } }),
          wsManifest({ foo: '^1.0.0' }, { scripts: { test: 'true' } }),
        ),
      }),
    ).toEqual([expect.stringContaining('packages/a/package.json')])
  })

  it('catches a workspace range moving outside its declared bounds', () => {
    const after = { ...base, lockAfter: lock({ foo: '^2.0.0' }, '2.0.0') }
    expect(
      allFailures({ ...after, workspaces: ws(wsManifest({ foo: '^1.0.0' }), wsManifest({ foo: '^2.0.0' })) }),
    ).toEqual([expect.stringContaining('packages/a/package.json')])
  })

  it('catches a workspace record disagreeing with its own manifest', () => {
    const after = { ...base, lockAfter: lock({ foo: '^2.0.0' }, '2.0.0') }
    expect(
      allFailures({ ...after, workspaces: ws(wsManifest({ foo: '^1.0.0' }), wsManifest({ foo: '^1.0.0' })) }),
    ).toEqual([expect.stringContaining("disagrees with packages/a/package.json")])
  })

  it('fails closed when a lockfile knows a workspace the caller did not supply', () => {
    expect(allFailures(base)).toEqual([expect.stringContaining('no manifest pair was supplied')])
  })

  it('fails closed when the workspace set itself changed', () => {
    const after = {
      lockfileVersion: 3,
      packages: { '': { dependencies: {} }, 'node_modules/foo': { version: '1.0.0' } },
    }
    expect(
      allFailures({ ...base, lockAfter: after, workspaces: ws(wsManifest({ foo: '^1.0.0' }), wsManifest({ foo: '^1.0.0' })) }),
    ).toEqual([expect.stringContaining('workspace set changed')])
  })
})

// Codex round four: npm itself omits a package from a record's `dependencies`
// map when the same name also appears in `optionalDependencies` — the
// optional entry overrides the regular one. A literal per-section comparison
// therefore flags a lockfile npm generated normally as "disagreeing", which
// would fail every weekly batch of such a project: a standing cry-wolf, the
// exact failure mode this job must not have.
describe('record agreement under the optionalDependencies override', () => {
  const manifest = {
    dependencies: { foo: '^1.0.0', bar: '^1.0.0' },
    optionalDependencies: { foo: '^1.0.0' },
  }
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { bar: '^1.0.0' }, optionalDependencies: { foo: '^1.0.0' } },
      'node_modules/foo': { version: '1.0.0' },
      'node_modules/bar': { version: '1.0.0' },
    },
  }

  it('accepts npm’s omission of an optionally-overridden dependency', () => {
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: lock, lockAfter: lock }),
    ).toEqual([])
  })

  it('still catches a genuine disagreement on the overridden name', () => {
    const wrong = JSON.parse(JSON.stringify(lock))
    wrong.packages[''].optionalDependencies.foo = '^2.0.0'
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: lock, lockAfter: wrong }),
    ).toEqual([expect.stringContaining('disagrees with package.json')])
  })
})

// Codex round five: a `file:` dependency that points OUTSIDE the repository
// (`file:../foo`) is recorded in the packages map under its relative path
// (`../foo`), which the workspace discovery read as a workspace — and the
// CLI then ran `git show HEAD:../foo/package.json`, which aborts on any such
// lockfile. An in-repo local package keeps the workspace treatment (its
// manifest is in the tree, so validating it is both possible and wanted);
// a path outside the repository cannot be validated from here, and that is
// a structural refusal, not a crash.
describe('local file: packages outside the repository', () => {
  const manifest = { dependencies: { foo: 'file:../foo' } }
  const lock = {
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { foo: 'file:../foo' } },
      '../foo': { name: 'foo', version: '1.0.0' },
      'node_modules/foo': { link: true },
    },
  }

  it('does not treat an out-of-repo path as a workspace', () => {
    expect(
      workspacePaths({ '': {}, '../foo': {}, '/opt/foo': {}, 'packages/a': {}, 'node_modules/x': {} }),
    ).toEqual(['packages/a'])
  })

  it('keeps a dot-prefixed but in-repo directory as a workspace', () => {
    expect(workspacePaths({ '': {}, '..foo': {} })).toEqual(['..foo'])
  })

  it('refuses an out-of-repo package as a structural failure, not a crash', () => {
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: lock, lockAfter: lock }),
    ).toEqual([expect.stringContaining('outside this repository')])
  })

  it('refuses an absolute-path package the same way', () => {
    const abs = JSON.parse(JSON.stringify(lock))
    delete abs.packages['../foo']
    abs.packages['/opt/foo'] = { name: 'foo', version: '1.0.0' }
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: abs, lockAfter: abs }),
    ).toEqual([expect.stringContaining('outside this repository')])
  })

  // A `..` does not have to lead the path to leave the repository, and a
  // tampered lockfile can spell separators the Windows way. Both shapes
  // used to pass the structural refusal and only failed later, by luck,
  // when git refused the interior `..`.
  it('treats interior .. segments and backslash paths as outside the repository', () => {
    expect(
      workspacePaths({
        '': {},
        'a/../../etc': {},
        '..\\foo': {},
        '\\\\server\\share': {},
        'packages/a': {},
      }),
    ).toEqual(['packages/a'])
  })
})

// The resolved-copy test has to match `node_modules` as a whole path
// segment. As a substring test it also caught an in-repo directory merely
// NAMED like it, which then counted as neither a workspace nor a resolved
// copy: excluded from record agreement, never walked, vouched for by
// nothing — the silent-skip shape the workspace comments warn about.
describe('directories merely named like node_modules', () => {
  it('treats such a directory as a workspace, not a resolved copy', () => {
    expect(
      workspacePaths({ '': {}, 'fake_node_modules/lib': {}, 'node_modules/x': {} }),
    ).toEqual(['fake_node_modules/lib'])
  })

  it('walks its edges like any other consumer', () => {
    const tree = (foo) => ({
      '': { dependencies: {} },
      'fake_node_modules/lib': { name: 'lib', version: '1.0.0', dependencies: { foo: '*' } },
      'node_modules/foo': pkg(foo),
    })
    const failures = lockfileFailures(tree('1.0.0'), tree('2.0.0'))
    expect(failures.join('\n')).toContain('foo')
    expect(failures).not.toEqual([])
  })
})

// Codex round six: record agreement covers the root and workspaces, but a
// REGISTRY package's record was still free to change its edge maps while
// keeping its name and version. That combination is impossible under npm —
// the edges come from the tarball, and the same tarball cannot change what
// it depends on — and it is exactly how a tampered lockfile unhooks a
// consumer from a dependency so the walk never reaches the copy that
// crossed a major.
describe('edge stability on unchanged registry records', () => {
  const manifest = { dependencies: { a: '^1.0.0' } }
  const mk = (aDeps, bVersion) => ({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { a: '^1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: aDeps },
      'node_modules/b': { version: bVersion },
    },
  })

  it('rejects a dropped edge on a same-version registry record', () => {
    expect(
      allFailures({
        manifestBefore: manifest,
        manifestAfter: manifest,
        lockBefore: mk({ b: '^1.0.0' }, '1.0.0'),
        lockAfter: mk({}, '2.0.0'),
      }),
    ).toEqual([expect.stringContaining('kept its version but its recorded dependencies changed')])
  })

  it('rejects an added edge on a same-version registry record', () => {
    expect(
      allFailures({
        manifestBefore: manifest,
        manifestAfter: manifest,
        lockBefore: mk({}, '1.0.0'),
        lockAfter: mk({ b: '^2.0.0' }, '2.0.0'),
      }),
    ).toEqual([expect.stringContaining('kept its version but its recorded dependencies changed')])
  })

  it('still accepts changed edges when the version moved', () => {
    const before = mk({ b: '^1.0.0' }, '1.0.0')
    const after = {
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': { version: '1.1.0', dependencies: {} },
      },
    }
    expect(
      allFailures({ manifestBefore: manifest, manifestAfter: manifest, lockBefore: before, lockAfter: after }),
    ).toEqual([])
  })
})

// The summary is the opposite of everything above: informational, never a
// gate. Its failure mode is a MISLEADING PR body — a package that moved but
// is not listed reads as "did not move" to the reviewer the PR is assigned
// to — so the cases below pin what gets listed, under which heading, and
// what happens on input the walk cannot read.
describe('installedVersions', () => {
  it('groups every installed copy by name, hoisted and nested alike', () => {
    const versions = installedVersions({
      '': { name: 'example', version: '1.0.0' },
      'node_modules/foo': pkg('2.0.0'),
      'node_modules/a': pkg('1.0.0', { foo: '*' }),
      'node_modules/a/node_modules/foo': pkg('1.0.0'),
      'node_modules/@scope/b': pkg('3.1.4'),
    })
    expect([...versions.get('foo').values()].sort()).toEqual(['1.0.0', '2.0.0'])
    expect([...versions.get('@scope/b').values()]).toEqual(['3.1.4'])
    // The root is the repo, not a dependency.
    expect(versions.get('example')).toBe(undefined)
  })

  it('skips workspace link mirrors, which carry no version', () => {
    const versions = installedVersions({
      'packages/a': { name: 'a', version: '1.0.0' },
      'node_modules/a': { link: true, resolved: 'packages/a' },
    })
    // Neither entry is an installed dependency: one is the workspace itself
    // (no node_modules/ segment), the other has no version.
    expect(versions.size).toBe(0)
  })
})

describe('updateSummary', () => {
  const lock = (packages) => ({ lockfileVersion: 3, packages })

  it('lists a direct bump with its range move and installed versions', () => {
    const out = updateSummary({
      manifestBefore: { dependencies: { alpha: '^1.2.0' } },
      manifestAfter: { dependencies: { alpha: '^1.9.9' } },
      lockBefore: lock({ '': { dependencies: { alpha: '^1.2.0' } }, 'node_modules/alpha': pkg('1.2.3') }),
      lockAfter: lock({ '': { dependencies: { alpha: '^1.9.9' } }, 'node_modules/alpha': pkg('1.9.9') }),
    })
    expect(out).toContain('### Direct')
    expect(out).toContain('- `alpha` 1.2.3 → 1.9.9 (`^1.2.0` → `^1.9.9`)')
    expect(out).toContain('Packages changed: 1 direct, 0 transitive.')
    expect(out).not.toMatch(/### Transitive/)
  })

  it('names the section for anything outside the root dependencies', () => {
    const out = updateSummary({
      manifestBefore: { devDependencies: { beta: '~3.4.5' } },
      manifestAfter: { devDependencies: { beta: '~3.4.8' } },
      lockBefore: lock({ '': { devDependencies: { beta: '~3.4.5' } }, 'node_modules/beta': pkg('3.4.5') }),
      lockAfter: lock({ '': { devDependencies: { beta: '~3.4.8' } }, 'node_modules/beta': pkg('3.4.8') }),
    })
    expect(out).toContain('- `beta` 3.4.5 → 3.4.8 (`~3.4.5` → `~3.4.8`, devDependencies)')
  })

  it('lists transitive moves the package.json diff never shows', () => {
    const manifest = { dependencies: { a: '^1.0.0' } }
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: lock({
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0', { gamma: '^2.0.0' }),
        'node_modules/gamma': pkg('2.0.1'),
      }),
      lockAfter: lock({
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0', { gamma: '^2.0.0' }),
        'node_modules/gamma': pkg('2.0.4'),
      }),
    })
    expect(out).toContain('### Transitive')
    expect(out).toContain('- `gamma` 2.0.1 → 2.0.4')
    expect(out).toContain('Packages changed: 0 direct, 1 transitive.')
    // The unmoved direct dependency earns no line at all.
    expect(out).not.toMatch(/- `a`/)
  })

  it('reports added and removed transitive copies, not just moves', () => {
    const manifest = { dependencies: { a: '^1.0.0' } }
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: lock({
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0'),
        'node_modules/epsilon': pkg('0.9.1'),
      }),
      lockAfter: lock({
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0'),
        'node_modules/delta': pkg('3.1.0'),
      }),
    })
    expect(out).toContain('- `delta` added at 3.1.0')
    expect(out).toContain('- `epsilon` removed (was 0.9.1)')
  })

  it('reports a same-version copy collapsing, which a plain version set would hide', () => {
    const manifest = { dependencies: { a: '^1.0.0' } }
    const mk = (nested) =>
      lock({
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0', { foo: '^1.0.0' }),
        'node_modules/foo': pkg('1.0.0'),
        ...(nested ? { 'node_modules/a/node_modules/foo': pkg('1.0.0') } : {}),
      })
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: mk(true),
      lockAfter: mk(false),
    })
    expect(out).toContain('- `foo` 1.0.0 ×2 → 1.0.0')
  })

  it('keeps a nested-only move under transitive even when the name is also declared direct', () => {
    const manifest = { dependencies: { foo: '^1.0.0', b: '^1.0.0' } }
    const mk = (nestedFoo) =>
      lock({
        '': { dependencies: { foo: '^1.0.0', b: '^1.0.0' } },
        'node_modules/foo': pkg('1.0.0'),
        'node_modules/b': pkg('1.0.0', { foo: '^2.0.0' }),
        'node_modules/b/node_modules/foo': pkg(nestedFoo),
      })
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: mk('2.0.0'),
      lockAfter: mk('2.1.0'),
    })
    // The copy the root resolves held still at 1.0.0; only b's nested copy
    // moved, and the direct/transitive split has to say so.
    expect(out).toContain('Packages changed: 0 direct, 1 transitive.')
    expect(out).toContain('- `foo` 2.0.0 → 2.1.0')
    expect(out).not.toMatch(/### Direct/)
  })

  it('shows the whole version set when a name has several copies', () => {
    const manifest = { dependencies: { a: '^1.0.0' } }
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: lock({
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0'),
        'node_modules/foo': pkg('9.0.0'),
      }),
      lockAfter: lock({
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0'),
        'node_modules/foo': pkg('9.0.0'),
        'node_modules/a/node_modules/foo': pkg('10.0.0'),
      }),
    })
    // Numeric-aware ordering: 10.0.0 after 9.0.0, not before it.
    expect(out).toContain('- `foo` 9.0.0 → 9.0.0, 10.0.0')
  })

  it('classifies a workspace-declared package as direct', () => {
    const rootManifest = { dependencies: {} }
    const wsBefore = { name: 'a', dependencies: { zeta: '^1.0.0' } }
    const wsAfter = { name: 'a', dependencies: { zeta: '^1.1.0' } }
    const out = updateSummary({
      manifestBefore: rootManifest,
      manifestAfter: rootManifest,
      lockBefore: lock({
        '': {},
        'packages/a': wsBefore,
        'node_modules/a': { link: true },
        'node_modules/zeta': pkg('1.0.0'),
      }),
      lockAfter: lock({
        '': {},
        'packages/a': wsAfter,
        'node_modules/a': { link: true },
        'node_modules/zeta': pkg('1.1.0'),
      }),
      workspaces: { 'packages/a': { manifestBefore: wsBefore, manifestAfter: wsAfter } },
    })
    expect(out).toContain('### Direct')
    expect(out).toContain('- `zeta` 1.0.0 → 1.1.0 (`^1.0.0` → `^1.1.0`, dependencies in packages/a)')
  })

  it('omits packages npm can never install, and the bundled tree beneath them', () => {
    // gedmap's live case: `cpu: ["wasm32"]` matches no value `process.arch`
    // can take, so npm skips the package on every platform — yet `npm update`
    // dissolves its bundle and re-resolves it, moving versions nothing
    // installs. Reporting those would be a standing weekly false alarm.
    const manifest = { optionalDependencies: { impossible: '^1.0.0' } }
    const mk = (v, bundled) =>
      lock({
        '': { optionalDependencies: { impossible: '^1.0.0' } },
        'node_modules/impossible': { version: v, optional: true, cpu: ['wasm32'] },
        'node_modules/impossible/node_modules/bundle': pkg(bundled),
      })
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: mk('1.0.0', '1.0.0'),
      lockAfter: mk('1.1.0', '2.0.0'),
    })
    expect(out).toContain('No package changes recorded.')
  })

  it('still lists an optional platform package some machine can install', () => {
    // Deliberately narrow, like the validator: the test is "no Node target
    // at all", not "not this runner" — a darwin-arm64 binary is a real
    // install on a real machine even though CI is linux/x64.
    const manifest = { optionalDependencies: { native: '^1.0.0' } }
    const mk = (v) =>
      lock({
        '': { optionalDependencies: { native: '^1.0.0' } },
        'node_modules/native': { version: v, optional: true, cpu: ['arm64'], os: ['darwin'] },
      })
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: mk('1.0.0'),
      lockAfter: mk('1.1.0'),
    })
    expect(out).toContain('- `native` 1.0.0 → 1.1.0')
  })

  it('reports consumers trading versions across stable paths, which no multiset sees', () => {
    // Two surviving foo copies swap versions: every multiset holds still,
    // but the version at each path moved — a real change for both consumers,
    // listed per path.
    const manifest = { dependencies: { a: '^1.0.0', b: '^1.0.0' } }
    const mk = (hoisted, nested) =>
      lock({
        '': { dependencies: { a: '^1.0.0', b: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0', { foo: '^1.0.0' }),
        'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
        'node_modules/foo': pkg(hoisted),
        'node_modules/b/node_modules/foo': pkg(nested),
      })
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: mk('1.1.0', '1.2.0'),
      lockAfter: mk('1.2.0', '1.1.0'),
    })
    expect(out).toContain(
      '- `foo` 1.1.0 → 1.2.0 (node_modules/foo), 1.2.0 → 1.1.0 (node_modules/b/node_modules/foo)',
    )
  })

  it('stays silent for a copy relocating at the same version', () => {
    // npm reshaping the tree without moving any version: nothing on disk
    // changed, so nothing is listed — the deliberate silence the doc names.
    const manifest = { dependencies: { a: '^1.0.0' } }
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: lock({
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0', { foo: '^1.0.0' }),
        'node_modules/foo': pkg('1.0.0'),
      }),
      lockAfter: lock({
        '': { dependencies: { a: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0', { foo: '^1.0.0' }),
        'node_modules/a/node_modules/foo': pkg('1.0.0'),
      }),
    })
    expect(out).toContain('No package changes recorded.')
  })

  it('stays silent when a relocation redistributes consumers across surviving copies', () => {
    // The nested 1.1.0 copy moves from under `a` to under `b`, so the two
    // consumers trade which surviving copy they resolve — while every
    // version at every surviving path, and every multiset, holds still.
    // Deliberately no line: the summary is an on-disk inventory, and
    // per-consumer resolution is the validator's walk, which hard-fails
    // this exact reshape whenever it crosses a major.
    const manifest = { dependencies: { a: '^1.0.0', b: '^1.0.0' } }
    const mk = (nestedUnder) =>
      lock({
        '': { dependencies: { a: '^1.0.0', b: '^1.0.0' } },
        'node_modules/a': pkg('1.0.0', { foo: '^1.0.0' }),
        'node_modules/b': pkg('1.0.0', { foo: '^1.0.0' }),
        'node_modules/foo': pkg('1.2.0'),
        [`node_modules/${nestedUnder}/node_modules/foo`]: pkg('1.1.0'),
      })
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: mk('a'),
      lockAfter: mk('b'),
    })
    expect(out).toContain('No package changes recorded.')
  })

  it('degrades to a manifest-only listing, with a note, on a lockfile it cannot read', () => {
    const out = updateSummary({
      manifestBefore: { dependencies: { alpha: '^1.2.0' } },
      manifestAfter: { dependencies: { alpha: '^1.9.9' } },
      lockBefore: { lockfileVersion: 1 },
      lockAfter: { lockfileVersion: 1 },
    })
    expect(out).toContain('- `alpha` (`^1.2.0` → `^1.9.9`)')
    expect(out).toContain('range moves are listed')
  })

  it('says so when nothing moved, rather than emitting an empty section', () => {
    const manifest = { dependencies: { a: '^1.0.0' } }
    const treeShape = lock({ '': { dependencies: { a: '^1.0.0' } }, 'node_modules/a': pkg('1.0.0') })
    const out = updateSummary({
      manifestBefore: manifest,
      manifestAfter: manifest,
      lockBefore: treeShape,
      lockAfter: treeShape,
    })
    expect(out).toContain('No package changes recorded.')
  })
})

// The CLI resolves manifests relative to the WORKING DIRECTORY (`HEAD:./…`),
// which is what lets one checked-in script serve a repository whose npm tree
// lives in a subdirectory — clothescast's functions/ backend is the consumer
// that needed it. A real git repository is the only honest fixture here: the
// regression this pins is the pathspec's cwd-relativity, and a repo-rooted
// `HEAD:package.json` would look identical to every pure-function test while
// failing from any nested directory.
describe('rebuildCandidates', () => {
  // The hold-back pass re-resolves one candidate at a time, so this list IS
  // the search space. A transitive the bulk resolve moved and this list omits
  // is a move the rebuild silently drops — which is how clothescast's first
  // batch shipped without the security fix it was meant to carry.
  // Every fixture carries a root record, because every real lockfile does
  // and the walkability guard now requires one — a rootless map is refused
  // outright, which the dedicated test below covers.
  const lock = (entries) => ({
    packages: { '': {}, ...Object.fromEntries(entries.map(([path, version]) => [path, { version }])) },
  })

  it('offers the declared names first, then the transitives the bulk moved', () => {
    expect(
      rebuildCandidates({
        manifestBefore: { dependencies: { react: '^19.0.0' } },
        lockBefore: lock([['', undefined], ['node_modules/react', '19.0.0'], ['node_modules/form-data', '2.5.5']]),
        lockAfter: lock([['', undefined], ['node_modules/react', '19.1.0'], ['node_modules/form-data', '2.5.6']]),
      }),
    ).toEqual(['react', 'form-data'])
  })

  it('leaves out a transitive that did not move, so no round is spent on it', () => {
    expect(
      rebuildCandidates({
        manifestBefore: { dependencies: { react: '^19.0.0' } },
        lockBefore: lock([['node_modules/react', '19.0.0'], ['node_modules/stable', '1.0.0']]),
        lockAfter: lock([['node_modules/react', '19.1.0'], ['node_modules/stable', '1.0.0']]),
      }),
    ).toEqual(['react'])
  })

  it('counts a nested copy appearing or vanishing as the name having moved', () => {
    // Same version, one more copy: the multiset changed, so the name is a
    // candidate. A plain set of versions would call this unchanged.
    expect(
      rebuildCandidates({
        manifestBefore: {},
        lockBefore: lock([['node_modules/dep', '1.0.0']]),
        lockAfter: lock([['node_modules/dep', '1.0.0'], ['node_modules/a/node_modules/dep', '1.0.0']]),
      }),
    ).toEqual(['dep'])
  })

  it('does not repeat a declared name that also moved as a nested copy', () => {
    expect(
      rebuildCandidates({
        manifestBefore: { dependencies: { dep: '^1.0.0' } },
        lockBefore: lock([['node_modules/dep', '1.0.0']]),
        lockAfter: lock([['node_modules/dep', '1.1.0'], ['node_modules/a/node_modules/dep', '1.0.0']]),
      }),
    ).toEqual(['dep'])
  })

  it('counts two copies trading versions between paths, whose multiset is unchanged', () => {
    // Codex's finding: comparing the sorted versions alone calls this pair
    // unmoved — the multiset is ['1.0.0', '2.0.0'] on both sides — so the
    // name is never attempted and the bulk's reshuffle is dropped in
    // silence.
    expect(
      rebuildCandidates({
        manifestBefore: {},
        lockBefore: lock([['node_modules/a/node_modules/dep', '1.0.0'], ['node_modules/b/node_modules/dep', '2.0.0']]),
        lockAfter: lock([['node_modules/a/node_modules/dep', '2.0.0'], ['node_modules/b/node_modules/dep', '1.0.0']]),
      }),
    ).toEqual(['dep'])
  })

  it('counts a copy that relocated at the same version, erring toward one wasted round', () => {
    // Coarser than the PR-body summary on purpose: it stays silent here,
    // because the inventory is identical. A missed candidate costs a
    // dropped move that nothing reports; an extra one costs an `npm update`
    // that does nothing.
    expect(
      rebuildCandidates({
        manifestBefore: {},
        lockBefore: lock([['node_modules/a/node_modules/dep', '1.0.0']]),
        lockAfter: lock([['node_modules/dep', '1.0.0']]),
      }),
    ).toEqual(['dep'])
  })

  it('sorts the transitives, so a lockfile\'s path order cannot change what ships', () => {
    expect(
      rebuildCandidates({
        manifestBefore: {},
        lockBefore: lock([['node_modules/zeta', '1.0.0'], ['node_modules/alpha', '1.0.0']]),
        lockAfter: lock([['node_modules/zeta', '1.1.0'], ['node_modules/alpha', '1.1.0']]),
      }),
    ).toEqual(['alpha', 'zeta'])
  })

  it('degrades to the declared names for a packages map with no root record', () => {
    // Codex's finding: `allFailures` refuses this shape too — a map with no
    // root record seeds no consumer — so diffing it for candidates enqueues
    // the whole readable tree ahead of a validation that fails regardless.
    const rootless = { packages: { 'node_modules/a': { version: '1.0.0' } } }
    const walkable = lock([['', undefined], ['node_modules/a', '2.0.0']])
    expect(
      rebuildCandidates({ manifestBefore: { dependencies: { react: '^19.0.0' } }, lockBefore: rootless, lockAfter: walkable }),
    ).toEqual(['react'])
  })

  it('asks the same walkability question the validator refuses on', () => {
    // The two must not drift: a shape `allFailures` calls unwalkable is one
    // whose diff means nothing. Asserted across the shapes rather than by
    // sharing a branch, since allFailures reports each with its own message.
    const manifest = { dependencies: {} }
    const shapes = [
      { lockfileVersion: 1 },
      { packages: null },
      { packages: {} },
      { packages: { 'node_modules/a': { version: '1.0.0' } } },
      { packages: { '': {} } },
      { packages: { '': {}, 'node_modules/a': { version: '1.0.0' } } },
    ]
    // The fixtures have to exercise both answers, or an assertion that every
    // shape agrees is vacuously true.
    expect(shapes.filter(isWalkableLock).length).toBe(2)
    for (const shape of shapes) {
      const refused = allFailures({
        manifestBefore: manifest,
        manifestAfter: manifest,
        lockBefore: shape,
        lockAfter: shape,
      }).some((f) => f.includes('no "packages" section') || f.includes('no root record'))
      expect(isWalkableLock(shape)).toBe(!refused)
    }
  })

  it('degrades to the declared names when only ONE side is walkable', () => {
    // Codex's finding: an empty map substituted for just the unreadable side
    // makes every package on the other side look moved — the whole tree in
    // the candidate list, a registry resolve each. Both directions, since a
    // format change can go either way.
    const walkable = lock([['node_modules/a', '1.0.0'], ['node_modules/b', '2.0.0']])
    expect(
      rebuildCandidates({ manifestBefore: { dependencies: { react: '^19.0.0' } }, lockBefore: {}, lockAfter: walkable }),
    ).toEqual(['react'])
    expect(
      rebuildCandidates({ manifestBefore: { dependencies: { react: '^19.0.0' } }, lockBefore: walkable, lockAfter: {} }),
    ).toEqual(['react'])
  })

  it('degrades to the declared names when the lockfile is not walkable', () => {
    // Not to an empty list: that would hold every package back and fail the
    // batch loudly on a lockfile shape the walk simply cannot read.
    expect(
      rebuildCandidates({
        manifestBefore: { dependencies: { react: '^19.0.0' } },
        lockBefore: {},
        lockAfter: {},
      }),
    ).toEqual(['react'])
  })
})

describe('droppedByRebuild', () => {
  // What the hold-back pass re-applies as a group after its loop, and what it
  // names as dropped. The loop re-resolves one name at a time; a package that
  // only moves TOGETHER with another (a peer-pinned pair) re-resolves to no
  // change alone, validates as unchanged, and is neither held back nor moved
  // — which is how gedmap, newshacker and readmo shipped every rebuild week
  // without vitest 4.1.11. Three lockfiles: HEAD, the bulk resolve, and the
  // tree the loop left.
  const lock = (versions, root = {}) => ({
    packages: {
      '': root,
      ...Object.fromEntries(Object.entries(versions).map(([path, entry]) => [path, typeof entry === 'string' ? { version: entry } : entry])),
    },
  })
  // a and b peer-pin each other, c is a's subdependency, r is untouched
  // and its subdependency x is the crossing the loop holds r back for.
  const manifest = { dependencies: { a: '^1.0.0', b: '~1.0.0', r: '^1.0.0' } }
  const pinned = (v, peer) => ({ version: v, peerDependencies: { [peer]: v } })
  const head = lock(
    { 'node_modules/a': pinned('1.0.0', 'b'), 'node_modules/b': pinned('1.0.0', 'a'), 'node_modules/c': '1.0.0', 'node_modules/r': '1.0.0', 'node_modules/x': '0.1.0' },
    { dependencies: { a: '^1.0.0', b: '~1.0.0', r: '^1.0.0' } },
  )
  // The bulk resolve's root record carries the ranges `npm update --save`
  // wrote: the operator kept, the floor moved.
  const bulk = lock(
    { 'node_modules/a': pinned('1.1.0', 'b'), 'node_modules/b': pinned('1.1.0', 'a'), 'node_modules/c': '1.0.1', 'node_modules/r': '1.0.0', 'node_modules/x': '0.2.0' },
    { dependencies: { a: '^1.1.0', b: '~1.1.0', r: '^1.0.0' } },
  )

  it('offers a declared pair the loop left at HEAD as a group, with the bulk\'s versions and declared ranges, and names the dropped transitives', () => {
    expect(droppedByRebuild({ manifestBefore: manifest, lockBefore: head, lockBulk: bulk, lockAfter: head, heldBack: ['r'] })).toEqual({
      direct: [
        { consumer: '.', name: 'a', version: '1.1.0', range: '^1.1.0', section: 'dependencies', path: 'node_modules/a', group: 1 },
        { consumer: '.', name: 'b', version: '1.1.0', range: '~1.1.0', section: 'dependencies', path: 'node_modules/b', group: 1 },
      ],
      transitive: ['c', 'x'],
      moved: [],
    })
  })

  it('names the manifest section that declares each member, so the range goes back where it came from', () => {
    const m = { devDependencies: { a: '^1.0.0' }, optionalDependencies: { b: '~1.0.0' } }
    const r = droppedByRebuild({ manifestBefore: m, lockBefore: head, lockBulk: bulk, lockAfter: head, heldBack: ['r'] })
    expect(r.direct.map((d) => [d.name, d.section])).toEqual([['a', 'devDependencies'], ['b', 'optionalDependencies']])
  })

  it('names optionalDependencies, not dependencies, when a manifest declares the name in both', () => {
    // npm: "entries in optionalDependencies will override entries of the
    // same name in dependencies", and its lockfile record drops the name
    // from `dependencies` accordingly. Recording `dependencies` because it
    // comes first would write the bulk's range into the entry npm ignores,
    // leave the effective one at HEAD's range, and let `npm install` keep
    // HEAD's resolution — a group member dropped with a `direct` record
    // that claims otherwise. The range is read from the effective section
    // too, so a stale range left in `dependencies` is not the one written.
    const m = { dependencies: { a: '^1.0.0', b: '^1.0.0', r: '^1.0.0' }, optionalDependencies: { a: '^1.0.0' } }
    const record = { dependencies: { a: '^1.0.0', b: '^1.1.0', r: '^1.0.0' }, optionalDependencies: { a: '^1.1.0' } }
    const bulkWithRecord = { packages: { ...bulk.packages, '': record } }
    const r = droppedByRebuild({ manifestBefore: m, lockBefore: head, lockBulk: bulkWithRecord, lockAfter: head, heldBack: ['r'] })
    expect(r.direct.map((d) => [d.name, d.section, d.range])).toEqual([
      ['a', 'optionalDependencies', '^1.1.0'],
      ['b', 'dependencies', '^1.1.0'],
    ])
  })

  it('names the record the consumer resolves in the REBUILT tree, the one to remove before the group resolves', () => {
    // The re-apply removes that record rather than trusting the range
    // write: a `~` the bulk left alone makes the write a no-op, and a bare
    // install with nothing to do keeps the lockfile's copy. The path is
    // the rebuilt tree's, which is where the copy sits at that point; the
    // bulk may have hoisted it elsewhere. `null` when HEAD (and so the
    // rebuild) resolved no copy at all — nothing to remove, and the edge
    // is already one npm must place.
    const nested = lock({ 'node_modules/a': '1.1.0', 'node_modules/b': '1.1.0', 'node_modules/c': '1.0.1', 'node_modules/r': '1.0.0', 'node_modules/r/node_modules/x': '0.2.0' })
    const headNested = lock({ 'node_modules/a': '1.0.0', 'node_modules/b': '1.0.0', 'node_modules/c': '1.0.0', 'node_modules/r': '1.0.0', 'node_modules/r/node_modules/x': '0.1.0' })
    let r = droppedByRebuild({ manifestBefore: manifest, lockBefore: headNested, lockBulk: nested, lockAfter: headNested, heldBack: ['r'] })
    expect(r.direct.map((d) => d.path)).toEqual(['node_modules/a', 'node_modules/b'])
    const without = lock({ 'node_modules/b': '1.0.0', 'node_modules/c': '1.0.0', 'node_modules/r': '1.0.0', 'node_modules/x': '0.1.0' })
    r = droppedByRebuild({ manifestBefore: manifest, lockBefore: without, lockBulk: bulk, lockAfter: without, heldBack: ['r', 'b'] })
    expect(r.direct.map((d) => [d.name, d.path])).toEqual([['a', null]])
  })

  it('falls back to the bare version when the bulk record declares no range for the name', () => {
    const noRanges = lock({ 'node_modules/a': '1.1.0', 'node_modules/b': '1.1.0', 'node_modules/c': '1.0.1', 'node_modules/r': '1.0.0', 'node_modules/x': '0.2.0' })
    const r = droppedByRebuild({ manifestBefore: manifest, lockBefore: head, lockBulk: noRanges, lockAfter: head, heldBack: ['r'] })
    expect(r.direct.map((d) => d.range)).toEqual(['1.1.0', '1.1.0'])
  })

  it('names a dropped NESTED copy of a declared name as transitive, even though the direct copy never moved', () => {
    // Codex's finding: skipping declared names in the transitive scan hid
    // this move. The root copy of foo stays at 1.0.0 on every side; the
    // copy nested under a moved 2.0.0 -> 2.1.0 in the bulk and came back.
    // Buckets are decided by resolution, as the PR-body summary decides
    // its own: the root copy is direct, the nested one is not.
    const m = { dependencies: { a: '^1.0.0', foo: '^1.0.0' } }
    const at = (nested) => lock({ 'node_modules/a': '1.0.0', 'node_modules/foo': '1.0.0', 'node_modules/a/node_modules/foo': nested })
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: at('2.0.0'), lockBulk: at('2.1.0'), lockAfter: at('2.0.0') })).toEqual({
      direct: [],
      transitive: ['foo'],
      moved: [],
    })
  })

  it('leaves out the subtree that sits only beneath a held-back name: that is the hold-back, not more drops', () => {
    // gedmap's first batch with this pass: eslint held back for taking
    // file-entry-cache across a major, and then file-entry-cache, its new
    // flat-cache tree and every other copy that moved only because eslint
    // did were each named as a dropped move of their own — two hold-backs,
    // thirty-six lines. A copy reachable from the manifests only through
    // the held record moved for the hold-back's reasons and is covered by
    // its line. One reachable some other way as well is still counted, and
    // still named when the rebuild left it behind.
    const m = { devDependencies: { eslint: '^1.0.0', other: '^1.0.0' } }
    const rootRecord = { devDependencies: { eslint: '^1.0.0', other: '^1.0.0' } }
    const tree = ({ eslint, fec, keyv, z, flat }) => lock({
      'node_modules/eslint': { version: eslint, dependencies: { 'file-entry-cache': fec === '8.0.0' ? '^8.0.0' : '^11.0.0' } },
      'node_modules/file-entry-cache': { version: fec, dependencies: { keyv: '^1.0.0', ...(flat ? { 'flat-cache': '^1.0.0' } : {}) } },
      ...(flat ? { 'node_modules/flat-cache': { version: flat } } : {}),
      // keyv is reached through eslint AND through `other`, so it counts.
      'node_modules/keyv': { version: keyv },
      'node_modules/other': { version: '1.0.0', dependencies: { keyv: '^1.0.0', z: '^1.0.0' } },
      'node_modules/z': { version: z },
    }, rootRecord)
    const before = tree({ eslint: '1.0.0', fec: '8.0.0', keyv: '1.0.0', z: '1.0.0' })
    const moved = tree({ eslint: '1.1.0', fec: '11.0.0', keyv: '1.0.1', z: '1.0.1', flat: '1.0.0' })
    // The rebuild held eslint back and did not reach keyv or z either.
    const r = droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: moved, lockAfter: before, heldBack: ['eslint'] })
    expect(r.transitive).toEqual(['keyv', 'z'])
    // Without the hold-back, eslint's subtree is nobody's to explain.
    const all = droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: moved, lockAfter: before })
    expect(all.transitive).toEqual(['file-entry-cache', 'flat-cache', 'keyv', 'z'])
  })

  it('counts a held-back name\'s subtree again once the group carried the name itself along', () => {
    // The parent's hold-back line is retracted (`moved`), so it covers
    // nothing any more; a child of it the bulk moved and the group left at
    // HEAD is a drop of its own again. With the parent still at HEAD it is
    // the parent's, as above.
    const m = { dependencies: { p: '^1.0.0' } }
    const rootRecord = { dependencies: { p: '^1.0.0' } }
    const tree = (p, child) => lock({ 'node_modules/p': { version: p, dependencies: { child: '*' } }, 'node_modules/child': child }, rootRecord)
    const before = tree('1.0.0', '1.0.0')
    const moved = tree('1.1.0', '1.1.0')
    const carried = droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: moved, lockAfter: tree('1.1.0', '1.0.0'), heldBack: ['p'] })
    expect(carried).toEqual({ direct: [], transitive: ['child'], moved: ['p'] })
    const stillHeld = droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: moved, lockAfter: before, heldBack: ['p'] })
    expect(stillHeld).toEqual({ direct: [], transitive: [], moved: [] })
  })

  it('keeps a held name\'s line when the rebuild moved a DIFFERENT copy of it than the bulk did', () => {
    // A rejected group member is held by the time of the read after the
    // group; the bulk had moved the copy the manifest resolves, the loop's
    // other re-resolves moved a nested copy instead. As multisets both
    // sides read {1.0, 1.1}, and a multiset comparison would retract the
    // only notice that the direct move failed (Codex). Copy for copy, the
    // direct one is still where HEAD had it, so the line stays.
    const m = { dependencies: { p: '^1.0.0', q: '^1.0.0' } }
    const rootRecord = { dependencies: { p: '^1.0.0', q: '^1.0.0' } }
    const tree = (direct, nested) => lock({
      'node_modules/p': direct,
      'node_modules/q': { version: '1.0.0', dependencies: { p: '1.0.0' } },
      'node_modules/q/node_modules/p': nested,
    }, rootRecord)
    const before = tree('1.0.0', '1.0.0')
    const r = droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: tree('1.1.0', '1.0.0'), lockAfter: tree('1.0.0', '1.1.0'), heldBack: ['p'] })
    expect(r.moved).toEqual([])
    // Carried exactly as the bulk had it, the line goes.
    const carried = droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: tree('1.1.0', '1.0.0'), lockAfter: tree('1.1.0', '1.0.0'), heldBack: ['p'] })
    expect(carried.moved).toEqual(['p'])
  })

  it('leaves out what sits beneath an optional dependency npm installs only on another platform', () => {
    // gedmap's first batch after the subtree rule: the bulk `npm update`,
    // a full reify, pruned the lockfile records beneath
    // @tailwindcss/oxide-wasm32-wasi — optional, cpu wasm32, never
    // installed on the linux runner — while the loop's targeted updates
    // kept them, and six wasm runtime shims were named as dropped moves
    // when nothing had moved. A record `isInstallable` refuses here, and
    // all that is reachable only through it, is outside the count on every
    // side. An optional dependency npm does install here — a plain one, or
    // one whose cpu/os lists name this runner — counts like any other
    // (Codex): what npm prunes beneath it is a real removal.
    const m = { dependencies: { native: '^1.0.0' } }
    const rootRecord = { dependencies: { native: '^1.0.0' } }
    const tree = ({ shim, wasmBuild = { optional: true, cpu: ['wasm32'] } }) => lock({
      'node_modules/native': { version: '1.0.0', optionalDependencies: { 'native-wasm32': '1.0.0' } },
      'node_modules/native-wasm32': { version: '1.0.0', ...wasmBuild, dependencies: { shim: '^1.0.0' } },
      ...(shim ? { 'node_modules/native-wasm32/node_modules/shim': { version: shim, optional: true } } : {}),
    }, rootRecord)
    const withShim = tree({ shim: '1.0.0' })
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: withShim, lockBulk: tree({ shim: null }), lockAfter: withShim })).toEqual({
      direct: [], transitive: [], moved: [],
    })
    // Without the platform list, or with one that names this runner, the
    // same pruning is a real removal the rebuild left behind, and is named.
    for (const installable of [{ optional: true }, { optional: true, cpu: [process.arch], os: [process.platform] }]) {
      expect(droppedByRebuild({ manifestBefore: m, lockBefore: tree({ shim: '1.0.0', wasmBuild: installable }), lockBulk: tree({ shim: null, wasmBuild: installable }), lockAfter: tree({ shim: '1.0.0', wasmBuild: installable }) }).transitive).toEqual(['shim'])
    }
    // A constraint npm records as a bare string is read the same way.
    const asString = { optional: true, cpu: 'wasm32' }
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: tree({ shim: '1.0.0', wasmBuild: asString }), lockBulk: tree({ shim: null, wasmBuild: asString }), lockAfter: tree({ shim: '1.0.0', wasmBuild: asString }) }).transitive).toEqual([])
  })

  it('leaves out a held-back name: it was rejected, not dropped, and is already reported', () => {
    const r = droppedByRebuild({ manifestBefore: manifest, lockBefore: head, lockBulk: bulk, lockAfter: head, heldBack: ['r', 'a', 'x'] })
    expect(r.direct.map((d) => d.name)).toEqual(['b'])
    expect(r.transitive).toEqual(['c'])
  })

  it('leaves out a package the rebuild did move, to the bulk\'s version or any other', () => {
    // a and b reached the bulk's versions, c a different one; all three
    // moved, so none is dropped. x, still at HEAD's, is.
    const rebuilt = lock({ 'node_modules/a': '1.1.0', 'node_modules/b': '1.1.0', 'node_modules/c': '1.0.2', 'node_modules/r': '1.0.0', 'node_modules/x': '0.1.0' })
    expect(droppedByRebuild({ manifestBefore: manifest, lockBefore: head, lockBulk: bulk, lockAfter: rebuilt, heldBack: ['r'] })).toEqual({
      direct: [],
      transitive: ['x'],
      moved: [],
    })
  })

  it('leaves out a declared package the bulk did not move either', () => {
    // r stayed at 1.0.0 in the bulk; only its subdependency crossed. There
    // is nothing to re-apply for it, held back or not.
    const r = droppedByRebuild({ manifestBefore: manifest, lockBefore: head, lockBulk: bulk, lockAfter: head })
    expect(r.direct.map((d) => d.name)).toEqual(['a', 'b'])
  })

  it('reads a workspace\'s dependency as that workspace resolves it, and files it under the workspace', () => {
    // npm install writes the range into the manifest of the workspace it
    // runs for, so the consumer is part of the record; the workspace's own
    // name is a local link and never something to ask the registry for.
    const ws = { 'packages/w': { manifestBefore: { name: 'w', dependencies: { dep: '^1.0.0' } } } }
    const at = (v) => lock({ 'packages/w': { name: 'w', version: '0.0.0' }, 'node_modules/w': { link: true }, 'packages/w/node_modules/dep': v })
    expect(droppedByRebuild({ manifestBefore: { dependencies: { w: '*' } }, lockBefore: at('1.0.0'), lockBulk: at('1.2.0'), lockAfter: at('1.0.0'), workspaces: ws })).toEqual({
      direct: [{ consumer: 'packages/w', name: 'dep', version: '1.2.0', range: '1.2.0', section: 'dependencies', path: 'packages/w/node_modules/dep', group: 1 }],
      transitive: [],
      moved: [],
    })
  })

  it('names a transitive with several copies when the rebuild moved only some of them', () => {
    // Codex's finding: comparing the rebuilt set against HEAD's calls
    // {1.1.0, 2.0.0} "changed" and drops the name, though the 2.0.0 copy
    // never reached the 2.1.0 the bulk chose. Dropped means a version the
    // bulk removed is still installed after the rebuild.
    const m = { dependencies: { a: '^1.0.0', b: '^1.0.0' } }
    const at = (under_a, under_b) => lock({ 'node_modules/a': '1.0.0', 'node_modules/b': '1.0.0', 'node_modules/a/node_modules/foo': under_a, 'node_modules/b/node_modules/foo': under_b })
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: at('1.0.0', '2.0.0'), lockBulk: at('1.1.0', '2.1.0'), lockAfter: at('1.1.0', '2.0.0') })).toEqual({
      direct: [],
      transitive: ['foo'],
      moved: [],
    })
    // Both copies moved, one of them past the bulk's pick: nothing left behind.
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: at('1.0.0', '2.0.0'), lockBulk: at('1.1.0', '2.1.0'), lockAfter: at('1.1.0', '2.2.0') })).toEqual({
      direct: [],
      transitive: [],
      moved: [],
    })
  })

  it('names a transitive the bulk brought in that the rebuild never installed', () => {
    // Codex's finding: a residual-version test has nothing to find when HEAD
    // had no copy at all. The bulk introduced `newdep` under a; the rebuild
    // has none.
    const m = { dependencies: { a: '^1.0.0' } }
    const head = lock({ 'node_modules/a': '1.0.0' })
    const withNew = lock({ 'node_modules/a': '1.0.0', 'node_modules/newdep': '1.0.0' })
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: head, lockBulk: withNew, lockAfter: head })).toEqual({
      direct: [],
      transitive: ['newdep'],
      moved: [],
    })
    // Present after the rebuild at some version: carried, not dropped.
    const withOther = lock({ 'node_modules/a': '1.0.0', 'node_modules/newdep': '1.0.1' })
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: head, lockBulk: withNew, lockAfter: withOther })).toEqual({
      direct: [],
      transitive: [],
      moved: [],
    })
  })

  it('counts copies, so one of two same-version copies moving and coming back is a dropped move', () => {
    // Codex's finding: as a set, {1.0.0 ×2} and {1.0.0} are the same. The
    // bulk took one of a's and b's copies of foo to 1.1.0; the rebuild left
    // both where they were.
    const m = { dependencies: { a: '^1.0.0', b: '^1.0.0' } }
    const at = (under_a, under_b) => lock({ 'node_modules/a': '1.0.0', 'node_modules/b': '1.0.0', 'node_modules/a/node_modules/foo': under_a, 'node_modules/b/node_modules/foo': under_b })
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: at('1.0.0', '1.0.0'), lockBulk: at('1.0.0', '1.1.0'), lockAfter: at('1.0.0', '1.0.0') })).toEqual({
      direct: [],
      transitive: ['foo'],
      moved: [],
    })
  })

  it('does not call a rebuild that deduped a copy the bulk kept, or moved past its pick, dropped', () => {
    // Both differ from the bulk's tally and left nothing behind.
    const m = { dependencies: { a: '^1.0.0', b: '^1.0.0' } }
    const at = (under_a, under_b) => lock({
      'node_modules/a': '1.0.0',
      'node_modules/b': '1.0.0',
      ...(under_a ? { 'node_modules/a/node_modules/foo': under_a } : {}),
      ...(under_b ? { 'node_modules/b/node_modules/foo': under_b } : {}),
    })
    const head = at('1.0.0', '1.0.0')
    const bulk = at('1.1.0', '1.1.0')
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: head, lockBulk: bulk, lockAfter: at('1.1.0', null) }).transitive).toEqual([])
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: head, lockBulk: bulk, lockAfter: at('1.2.0', '1.2.0') }).transitive).toEqual([])
  })

  it('names a held-back package the accepted group carried along after all, so its hold-back line can go', () => {
    // Codex's finding: the loop held x back (its solo re-resolve crossed),
    // then the group brought x along at a version the checker accepted. The
    // line saying x was held back would now be false.
    const m = { dependencies: { a: '^1.0.0' } }
    const at = (a, x) => lock({ 'node_modules/a': a, 'node_modules/x': x })
    const r = droppedByRebuild({ manifestBefore: m, lockBefore: at('1.0.0', '0.1.0'), lockBulk: at('1.1.0', '0.2.0'), lockAfter: at('1.1.0', '0.2.0'), heldBack: ['x'] })
    expect(r.moved).toEqual(['x'])
    // Still where HEAD had it: the line stays true, and stays.
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: at('1.0.0', '0.1.0'), lockBulk: at('1.1.0', '0.2.0'), lockAfter: at('1.0.0', '0.1.0'), heldBack: ['x'] }).moved).toEqual([])
    // Carried to a version other than the bulk's: the line is about the
    // bulk's move, which did not ship, and the summary lists the one that did.
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: at('1.0.0', '0.1.0'), lockBulk: at('1.1.0', '0.2.0'), lockAfter: at('1.1.0', '0.1.5'), heldBack: ['x'] }).moved).toEqual([])
  })

  it('keeps a held name\'s line when the rebuild moved it under a DIFFERENT copy of the same parent', () => {
    // Codex: two q@1.0.0 copies, one under a and one under b, each with its
    // own nested r. The bulk moved r under a's q; the rebuild moved r under
    // b's q. Keyed by the parent's name and version the two edges collapse
    // into one tally that reads the same on both sides; keyed by the
    // parent's path they are two edges, and a's still resolves 1 where the
    // bulk resolved 2.
    const m = { dependencies: { a: '^1.0.0', b: '^1.0.0' } }
    const rootRecord = { dependencies: { a: '^1.0.0', b: '^1.0.0' } }
    const tree = (ra, rb) => lock({
      'node_modules/a': { version: '1.0.0', dependencies: { q: '1.0.0' } },
      'node_modules/a/node_modules/q': { version: '1.0.0', dependencies: { r: '*' } },
      'node_modules/a/node_modules/r': ra,
      'node_modules/b': { version: '1.0.0', dependencies: { q: '1.0.0' } },
      'node_modules/b/node_modules/q': { version: '1.0.0', dependencies: { r: '*' } },
      'node_modules/b/node_modules/r': rb,
    }, rootRecord)
    const before = tree('1.0.0', '1.0.0')
    const bulk = tree('2.0.0', '1.0.0')
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: bulk, lockAfter: tree('1.0.0', '2.0.0'), heldBack: ['r'] }).moved).toEqual([])
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: bulk, lockAfter: tree('2.0.0', '1.0.0'), heldBack: ['r'] }).moved).toEqual(['r'])
  })

  it('keeps a held name\'s line when the rebuild only relocated the copy the bulk had moved', () => {
    // Codex: the bulk took q's nested r from 1 to 2; the rebuild kept r@1
    // and hoisted it. Path for path that reads as a change at a new path
    // and nothing left in place; by edge, q@1.0.0 -> r resolves 1 where
    // the bulk resolved 2, so the move did not ship and the line stays.
    const m = { dependencies: { q: '^1.0.0' } }
    const rootRecord = { dependencies: { q: '^1.0.0' } }
    const q = (r) => ({ version: '1.0.0', dependencies: { r } })
    const before = lock({ 'node_modules/q': q('^1.0.0'), 'node_modules/q/node_modules/r': '1.0.0' }, rootRecord)
    const moved = lock({ 'node_modules/q': q('^2.0.0'), 'node_modules/q/node_modules/r': '2.0.0' }, rootRecord)
    const hoisted = lock({ 'node_modules/q': q('^1.0.0'), 'node_modules/r': '1.0.0' }, rootRecord)
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: moved, lockAfter: hoisted, heldBack: ['r'] }).moved).toEqual([])
    // Hoisted AND at the bulk's version: the edge agrees with the bulk, so it goes.
    const hoistedMoved = lock({ 'node_modules/q': q('^2.0.0'), 'node_modules/r': '2.0.0' }, rootRecord)
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: before, lockBulk: moved, lockAfter: hoistedMoved, heldBack: ['r'] }).moved).toEqual(['r'])
  })

  it('keeps the hold-back line of a held name the group carried only partly', () => {
    // Codex's finding: a whole-name "differs from HEAD" test retracted the
    // line here, though the nested copy's 2.0.0 -> 2.1.0 move is still
    // absent — and a held name is not in the transitive scan, so nothing
    // would have replaced it. The same two dropped clauses decide.
    const m = { dependencies: { a: '^1.0.0', x: '^1.0.0' } }
    const at = (top, nested) => lock({ 'node_modules/a': '1.0.0', 'node_modules/x': top, 'node_modules/a/node_modules/x': nested })
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: at('1.0.0', '2.0.0'), lockBulk: at('1.1.0', '2.1.0'), lockAfter: at('1.1.0', '2.0.0'), heldBack: ['x'] }).moved).toEqual([])
    expect(droppedByRebuild({ manifestBefore: m, lockBefore: at('1.0.0', '2.0.0'), lockBulk: at('1.1.0', '2.1.0'), lockAfter: at('1.1.0', '2.1.0'), heldBack: ['x'] }).moved).toEqual(['x'])
  })

  it('does not call a transitive copy that only relocated at the same version dropped', () => {
    // Coarser than rebuildCandidates on purpose, in the other direction:
    // this list is read by a person, so a relocation reported as a dropped
    // move costs more than the wasted round the candidate list accepts.
    const before = lock({ 'node_modules/a': '1.0.0', 'node_modules/a/node_modules/dep': '1.0.0' })
    const moved = lock({ 'node_modules/a': '1.0.0', 'node_modules/dep': '1.0.0' })
    expect(droppedByRebuild({ manifestBefore: { dependencies: { a: '^1.0.0' } }, lockBefore: before, lockBulk: moved, lockAfter: before })).toEqual({
      direct: [],
      transitive: [],
      moved: [],
    })
  })

  it('sorts the group by consumer then name, and the transitives by name', () => {
    const m = { dependencies: { zeta: '^1.0.0', alpha: '^1.0.0' } }
    const at = (v) => lock({ 'node_modules/zeta': v, 'node_modules/alpha': v, 'node_modules/tz': v, 'node_modules/ta': v })
    const r = droppedByRebuild({ manifestBefore: m, lockBefore: at('1.0.0'), lockBulk: at('1.1.0'), lockAfter: at('1.0.0') })
    expect(r.direct.map((d) => d.name)).toEqual(['alpha', 'zeta'])
    expect(r.transitive).toEqual(['ta', 'tz'])
  })

  it('offers nothing when any of the three lockfiles is unwalkable', () => {
    // The validator refuses the batch on that shape regardless, and a diff
    // against an unreadable side would name the whole tree.
    for (const [b, k, a] of [[{}, bulk, head], [head, {}, head], [head, bulk, {}]]) {
      expect(droppedByRebuild({ manifestBefore: manifest, lockBefore: b, lockBulk: k, lockAfter: a })).toEqual({ direct: [], transitive: [], moved: [] })
    }
  })
})

describe('unresolved', () => {
  // What the group re-apply hands `npm install` instead of a name: with
  // the record gone, the edge is one npm must place afresh, at the newest
  // its range admits, in the same resolve as every other missing edge.
  const lockfile = {
    name: 'app',
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { a: '~1.0.0', b: '~1.0.0' } },
      'node_modules/a': { version: '1.0.0', dependencies: { inner: '1.0.0' } },
      'node_modules/a/node_modules/inner': { version: '1.0.0' },
      'node_modules/ab': { version: '1.0.0' },
      'node_modules/b': { version: '1.0.0' },
      'node_modules/inner': { version: '2.0.0' },
    },
  }

  it('removes the named records and every record beneath them, and nothing else', () => {
    // `node_modules/ab` shares a prefix with `node_modules/a` and stays; a's
    // nested copy of `inner` goes with a, the hoisted `inner` does not.
    const out = unresolved(lockfile, ['node_modules/a', 'node_modules/b'])
    expect(Object.keys(out.packages)).toEqual(['', 'node_modules/ab', 'node_modules/inner'])
    expect(out.name).toBe('app')
    expect(out.lockfileVersion).toBe(3)
    // The input is left alone.
    expect(Object.keys(lockfile.packages)).toHaveLength(6)
  })

  it('leaves a lockfile without a packages map as it is', () => {
    expect(unresolved({ lockfileVersion: 1 }, ['node_modules/a'])).toEqual({ lockfileVersion: 1 })
  })
})

describe('the CLI with ACCEPT_REQUIRED_MAJORS', () => {
  const CLI = fileURLToPath(new URL('./check-npm-update.mjs', import.meta.url))
  const manifest = { name: 'app', version: '1.0.0', dependencies: { a: '^1.0.0' } }
  const lock = (a, range, foo) => JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': manifest,
      'node_modules/a': { version: a, dependencies: { foo: range } },
      'node_modules/foo': { version: foo },
    },
  })

  it('validates and summarizes by the same rule, and only for exactly "true"', () => {
    const repo = mkdtempSync(join(tmpdir(), 'accept-required-'))
    try {
      const git = (...args) => execFileSync('git', [
        '-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
        '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
      ])
      writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest))
      writeFileSync(join(repo, 'package-lock.json'), lock('1.0.0', '^1.0.0', '1.0.0'))
      git('init', '-q')
      git('add', '-A')
      git('commit', '-q', '-m', 'base')
      writeFileSync(join(repo, 'package-lock.json'), lock('1.1.0', '^2.0.0', '2.0.0'))
      const run = (value, ...args) => execFileSync(process.execPath, [CLI, ...args], {
        cwd: repo, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, ACCEPT_REQUIRED_MAJORS: value },
      })
      expect(run('true')).toContain('Dependency diff validated')
      expect(run('true', 'summary')).toContain('`foo` 1.0.0 → 2.0.0, required by `a`')
      // What an unset boolean input renders as, and a stray value.
      for (const off of ['false', '', '1']) {
        let refused = ''
        try {
          run(off)
        } catch (err) {
          refused = err.stderr
        }
        expect(refused).toContain('now resolves foo')
        expect(run(off, 'summary')).not.toContain('Breaking steps')
      }
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('manifestPaths', () => {
  // The hold-back pass restores these before it re-resolves and after it
  // rejects a package. A path missing here is a file the rebuild silently
  // does not return to HEAD.
  const lock = (packages) => ({ packages })

  it('is the root pair when there are no workspaces', () => {
    expect(
      manifestPaths({ lockBefore: lock({ '': {}, 'node_modules/a': {} }), lockAfter: lock({ '': {} }) }),
    ).toEqual(['package.json', 'package-lock.json'])
  })

  it('adds every workspace manifest, from either side of the diff', () => {
    // Either side, because a workspace that only exists on one of them is
    // still a file this batch can have rewritten.
    expect(
      manifestPaths({
        lockBefore: lock({ '': {}, 'packages/a': {}, 'node_modules/dep': {} }),
        lockAfter: lock({ '': {}, 'packages/a': {}, 'packages/b': {} }),
      }),
    ).toEqual([
      'package.json',
      'package-lock.json',
      'packages/a/package.json',
      'packages/b/package.json',
    ])
  })

  it('survives a lockfile with no packages map rather than throwing', () => {
    // allFailures fails the run on that shape; this one only has to not
    // blow up before it gets there.
    expect(manifestPaths({ lockBefore: {}, lockAfter: {} })).toEqual([
      'package.json',
      'package-lock.json',
    ])
  })
})

describe('the CLI run from a nested npm tree', () => {
  const CLI = fileURLToPath(new URL('./check-npm-update.mjs', import.meta.url))

  const lockFor = (version) => JSON.stringify({
    name: 'app',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'app', version: '1.0.0', dependencies: { dep: '^1.0.0' } },
      'node_modules/dep': { version, resolved: `https://registry.example.com/dep-${version}.tgz` },
    },
  })

  const repoWithNestedTree = () => {
    const repo = mkdtempSync(join(tmpdir(), 'nested-tree-'))
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    mkdirSync(join(repo, 'backend'))
    writeFileSync(
      join(repo, 'backend', 'package.json'),
      JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { dep: '^1.0.0' } }),
    )
    writeFileSync(join(repo, 'backend', 'package-lock.json'), lockFor('1.0.0'))
    git('init', '-q')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', '-A')
    // Isolated from whatever the host has configured globally: a
    // core.hooksPath pointing at a real hook would run before either CLI
    // assertion below ever runs (a pre-commit hook that exits 1 fails the
    // fixture, not the checker), and commit.gpgSign=true would try to sign
    // this throwaway commit and fail or hang on a passphrase prompt.
    // /dev/null is not a directory, so git finds no hooks under it — the
    // same convention gradle-update.yml uses to neutralize hooks on a
    // runner nothing should have configured them on anyway.
    git(
      '-c', 'user.name=t', '-c', 'user.email=t@example.com',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
      'commit', '-q', '-m', 'base',
    )
    // The batch: dep moves within its range, exactly what a weekly run does.
    writeFileSync(join(repo, 'backend', 'package-lock.json'), lockFor('1.0.1'))
    return repo
  }

  const runFrom = (cwd, ...args) =>
    execFileSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' })

  it('validates a batch from the subdirectory', () => {
    const cwd = join(repoWithNestedTree(), 'backend')
    // A repo-rooted pathspec would abort here: HEAD:package.json names
    // nothing in this repository — the manifests live under backend/.
    expect(runFrom(cwd)).toContain('validated')
  })

  it('summarizes the same batch, naming the moved package', () => {
    const cwd = join(repoWithNestedTree(), 'backend')
    const summary = runFrom(cwd, 'summary')
    expect(summary).toContain('## Updated packages')
    expect(summary).toContain('`dep` 1.0.0 → 1.0.1')
  })

  it('lists the rebuild candidates from the same subdirectory, one per line', () => {
    const cwd = join(repoWithNestedTree(), 'backend')
    expect(runFrom(cwd, 'candidates')).toBe('dep\n')
  })

  it('lists the manifest paths from the same subdirectory', () => {
    const cwd = join(repoWithNestedTree(), 'backend')
    expect(runFrom(cwd, 'manifests')).toBe('package.json\npackage-lock.json\n')
  })

  it('reports what the rebuild dropped, against a bulk lockfile kept aside, one record per line', () => {
    const cwd = join(repoWithNestedTree(), 'backend')
    // The bulk resolve had taken dep to 1.0.2; the loop left it at HEAD's 1.0.0.
    const bulk = join(cwd, '..', 'bulk-lock.json')
    writeFileSync(bulk, lockFor('1.0.2'))
    writeFileSync(join(cwd, 'package-lock.json'), lockFor('1.0.0'))
    // Version and the bulk record's declared range, which is what the
    // workflow re-applies by (this fixture's root record keeps ^1.0.0).
    expect(runFrom(cwd, 'dropped', bulk)).toBe('direct\t.\tdep\t1.0.2\t^1.0.0\tdependencies\tnode_modules/dep\t1\n')
    // A name the loop held back is not offered again.
    expect(runFrom(cwd, 'dropped', bulk, 'dep')).toBe('')
    // And a package the loop did move is not dropped, whatever version it reached.
    writeFileSync(join(cwd, 'package-lock.json'), lockFor('1.0.1'))
    expect(runFrom(cwd, 'dropped', bulk)).toBe('')
    // A held-back name carried to where the bulk had it is reported as
    // such, so its line can go; carried elsewhere, the line stays.
    expect(runFrom(cwd, 'dropped', bulk, 'dep')).toBe('')
    writeFileSync(join(cwd, 'package-lock.json'), lockFor('1.0.2'))
    expect(runFrom(cwd, 'dropped', bulk, 'dep')).toBe('moved\tdep\n')
  })

  it('removes the named records from the lockfile in place, in npm\'s own serialization', () => {
    const cwd = join(repoWithNestedTree(), 'backend')
    expect(runFrom(cwd, 'unresolve', 'node_modules/dep')).toBe('')
    const written = readFileSync(join(cwd, 'package-lock.json'), 'utf8')
    expect(JSON.parse(written).packages).toEqual({ '': { name: 'app', version: '1.0.0', dependencies: { dep: '^1.0.0' } } })
    expect(written).toBe(JSON.stringify(JSON.parse(written), null, 2) + '\n')
  })

  it('refuses the unresolve mode with no record paths rather than rewriting the lockfile for nothing', () => {
    const cwd = join(repoWithNestedTree(), 'backend')
    const before = readFileSync(join(cwd, 'package-lock.json'), 'utf8')
    let code = 0
    try {
      execFileSync(process.execPath, [CLI, 'unresolve'], { cwd, encoding: 'utf8', stdio: 'pipe' })
    } catch (err) {
      code = err.status
    }
    expect(code).toBe(2)
    expect(readFileSync(join(cwd, 'package-lock.json'), 'utf8')).toBe(before)
  })

  it('refuses the dropped mode without a bulk lockfile rather than reading nothing as "nothing dropped"', () => {
    const cwd = join(repoWithNestedTree(), 'backend')
    let code = 0
    try {
      execFileSync(process.execPath, [CLI, 'dropped'], { cwd, encoding: 'utf8', stdio: 'pipe' })
    } catch (err) {
      code = err.status
    }
    expect(code).toBe(2)
  })

  it('refuses an unknown mode rather than falling through to validation', () => {
    const cwd = join(repoWithNestedTree(), 'backend')
    let code = 0
    try {
      execFileSync(process.execPath, [CLI, 'nmaes'], { cwd, encoding: 'utf8', stdio: 'pipe' })
    } catch (err) {
      code = err.status
    }
    expect(code).toBe(2)
  })
})

describe('directDependencyNames', () => {
  // These lead the hold-back pass's candidate list, so a name missing from
  // here is a package the pass can never move, and a name that does not
  // belong is an `npm update` the pass spends a round on for nothing.
  it('names every section the root manifest declares, sorted and deduped', () => {
    expect(
      directDependencyNames({
        manifestBefore: {
          dependencies: { vite: '^8.0.0', react: '^19.0.0' },
          devDependencies: { vitest: '^4.0.0', vite: '^8.0.0' },
          optionalDependencies: { fsevents: '^2.3.0' },
          peerDependencies: { typescript: '^6.0.0' },
        },
      }),
    ).toEqual(['fsevents', 'react', 'typescript', 'vite', 'vitest'])
  })

  it('includes what a workspace declares, since a root npm update moves it too', () => {
    expect(
      directDependencyNames({
        manifestBefore: { dependencies: { react: '^19.0.0' } },
        workspaces: {
          'packages/a': {
            manifestBefore: { name: 'a', dependencies: { lodash: '^4.0.0' } },
            manifestAfter: { name: 'a', dependencies: { lodash: '^4.0.0' } },
          },
        },
      }),
    ).toEqual(['lodash', 'react'])
  })

  it('excludes a workspace\'s own name, which npm resolves from this tree rather than the registry', () => {
    expect(
      directDependencyNames({
        manifestBefore: { dependencies: { a: '^1.0.0', react: '^19.0.0' } },
        workspaces: {
          'packages/a': {
            manifestBefore: { name: 'a', version: '1.0.0' },
            manifestAfter: { name: 'a', version: '1.0.0' },
          },
        },
      }),
    ).toEqual(['react'])
  })

  it('survives a manifest section that is absent or not an object', () => {
    expect(
      directDependencyNames({
        manifestBefore: { dependencies: null, devDependencies: { a: '^1.0.0' } },
      }),
    ).toEqual(['a'])
    expect(directDependencyNames({ manifestBefore: {} })).toEqual([])
  })
})

describe('satisfiesRange', () => {
  it('answers for the grammar it models', () => {
    expect(satisfiesRange('1.2.3', '^1.0.0')).toBe(true)
    expect(satisfiesRange('2.0.0', '^1.0.0')).toBe(false)
    expect(satisfiesRange('1.2.9', '~1.2.0')).toBe(true)
    expect(satisfiesRange('1.3.0', '~1.2.0')).toBe(false)
    expect(satisfiesRange('1.2.3', '1.2.3')).toBe(true)
    expect(satisfiesRange('1.2.4', '1.2.3')).toBe(false)
    expect(satisfiesRange('1.0.0', '^1.2.0')).toBe(false)
  })

  it('pins the minor for a caret range on 0.x, as ceil does', () => {
    expect(satisfiesRange('0.5.9', '^0.5.0')).toBe(true)
    expect(satisfiesRange('0.6.0', '^0.5.0')).toBe(false)
  })

  it('treats a wildcard and the empty range as satisfied by any release', () => {
    expect(satisfiesRange('9.9.9', '*')).toBe(true)
    expect(satisfiesRange('9.9.9', '')).toBe(true)
    expect(satisfiesRange('9.9.9', undefined)).toBe(true)
  })

  it('does not exempt a wildcard from the prerelease rule', () => {
    // `*` desugars to `>=0.0.0`, whose comparator carries no prerelease, so
    // npm's own matcher admits none either. Returning true before reaching
    // the prerelease check made the shortcut a different question.
    expect(satisfiesRange('1.5.0-beta.1', '*')).toBe(false)
    expect(satisfiesRange('1.5.0-beta.1', '')).toBe(false)
    expect(satisfiesRange('1.5.0-beta.1', undefined)).toBe(false)
  })

  it('settles the version before any range shortcut', () => {
    // A version it cannot parse is "cannot decide" whatever the range says.
    expect(satisfiesRange('not-a-version', '*')).toBe(null)
  })

  it('compares a build-metadata version by its numeric core', () => {
    // Build metadata is ignored for precedence and range matching, so this
    // answers exactly as 1.5.0 does. Refusing instead made BOTH sides of a
    // comparison unanswerable and waved the pin through.
    expect(satisfiesRange('1.5.0+build.1', '^1.0.0')).toBe(true)
    expect(satisfiesRange('1.5.0+build.1', '^2.0.0')).toBe(false)
  })

  it('answers a definite no for a prerelease no comparator names', () => {
    // npm admits a prerelease only when some comparator carries one on the
    // same numeric core.
    expect(satisfiesRange('1.5.0-beta.1', '^1.0.0')).toBe(false)
    expect(satisfiesRange('1.5.0-beta.1', '1.5.0')).toBe(false)
  })

  it('lets a union arm reject a prerelease without ending the range', () => {
    // An arm that contains the version numerically but carries no prerelease
    // comparator rejects it — that arm, not the range. npm takes the second
    // arm of `^1 || ^1.2.3-beta.1` here.
    expect(satisfiesRange('1.2.3-beta.2', '^1 || ^1.2.3-beta.1')).toBe(true)
    // A range with no prerelease-carrying arm anywhere is still a definite no.
    expect(satisfiesRange('1.2.3-beta.2', '^1')).toBe(false)
    expect(satisfiesRange('1.5.0-beta.1', '*')).toBe(false)
    expect(satisfiesRange('1.5.0-beta.1', '1.0.0 - 2.0.0')).toBe(false)
    // And a non-prerelease still answers off the first arm that admits it.
    expect(satisfiesRange('1.5.0', '^1 || >1.2')).toBe(true)
  })

  it('ignores everything after an x-range wildcard, as npm does', () => {
    // npm normalizes `1.x.2` to the `1.x` interval; reading the trailing 2
    // into the lower bound answered a definite `false` for 1.0.0 — a wrong
    // answer, not a refusal, and one that holds a fitting edge back.
    expect(satisfiesRange('1.0.0', '1.x.2')).toBe(true)
    expect(satisfiesRange('1.0.0', '1.X.9')).toBe(true)
    expect(satisfiesRange('1.0.0', '1.*.5')).toBe(true)
    expect(satisfiesRange('1.0.0', '^1.x.2')).toBe(true)
    expect(satisfiesRange('1.0.0', '~1.x.9')).toBe(true)
    // Still bounded by the part left of the wildcard.
    expect(satisfiesRange('2.0.0', '1.x.2')).toBe(false)
    expect(satisfiesRange('1.0.0', '0.x.7')).toBe(false)
  })

  it('models the forms real lockfiles actually use', () => {
    // Measured on a live batch: refusing on these would have held
    // `firebase-functions` and `protobufjs` back every week for edges that
    // fit perfectly well.
    expect(satisfiesRange('13.10.0', '^11.10.0 || ^12.0.0 || ^13.0.0')).toBe(true)
    expect(satisfiesRange('14.0.0', '^11.10.0 || ^12.0.0 || ^13.0.0')).toBe(false)
    expect(satisfiesRange('22.20.1', '>=13.7.0')).toBe(true)
    expect(satisfiesRange('12.0.0', '>=13.7.0')).toBe(false)
    expect(satisfiesRange('1.2.3', '^1')).toBe(true)
    expect(satisfiesRange('2.0.0', '^1')).toBe(false)
    expect(satisfiesRange('0.5.9', '0.x')).toBe(true)
    expect(satisfiesRange('1.0.0', '0.x')).toBe(false)
    expect(satisfiesRange('1.2.9', '~1.2')).toBe(true)
    expect(satisfiesRange('1.3.0', '~1.2')).toBe(false)
    expect(satisfiesRange('0.9.0', '<1.0.0')).toBe(true)
    expect(satisfiesRange('1.0.0', '<1.0.0')).toBe(false)
  })

  it('declines to answer outside that grammar', () => {
    // null is "cannot decide", never a pass — the caller is what turns it
    // into a refusal.
    expect(satisfiesRange('1.2.3', '1.0 - 2.0')).toBe(null)
    expect(satisfiesRange('1.2.3', '1.0.0-rc.1 - 2.0.0')).toBe(null)
    expect(satisfiesRange('1.2.3', 'v1.2.3')).toBe(null)
    expect(satisfiesRange('1.2.3', '^1.2.3+build')).toBe(null)
    expect(satisfiesRange('1.2.3', '>=1.2-beta')).toBe(null)
    expect(satisfiesRange('1.2.3', 'npm:other@^1.0.0')).toBe(null)
    expect(satisfiesRange('not-a-version', '^1.0.0')).toBe(null)
  })

  it('keeps a comparator attached to its version across whitespace', () => {
    // npm lets the operator stand apart. Splitting on whitespace first left
    // an operator with nothing to compare, which can only be refused — and a
    // refusal passes the after-only arm, so `>= 2.0.0` was a way past the
    // check entirely.
    expect(satisfiesRange('1.5.0', '>= 2.0.0')).toBe(false)
    expect(satisfiesRange('2.5.0', '>= 2.0.0')).toBe(true)
    expect(satisfiesRange('2.5.0', '< 2.0.0')).toBe(false)
    expect(satisfiesRange('1.5.0', '^ 1.0.0')).toBe(true)
    expect(satisfiesRange('2.5.0', '^ 1.0.0')).toBe(false)
  })

  it('intersects the comparators inside one disjunct', () => {
    expect(satisfiesRange('1.5.0', '>=1.0.0 <2.0.0')).toBe(true)
    expect(satisfiesRange('2.5.0', '>=1.0.0 <2.0.0')).toBe(false)
    expect(satisfiesRange('1.5.0', '>= 1.0.0 < 2.0.0')).toBe(true)
  })

  it('models a hyphen range rather than splitting it into atoms', () => {
    // Whitespace-splitting `1.0.0 - 2.0.0` reads the lower bound as an exact
    // pin and answers a definite `false` for everything above it — a wrong
    // answer, not a refusal, and one that would hold packages back.
    expect(satisfiesRange('1.2.3', '1.0.0 - 2.0.0')).toBe(true)
    expect(satisfiesRange('1.0.0', '1.0.0 - 2.0.0')).toBe(true)
    expect(satisfiesRange('2.0.0', '1.0.0 - 2.0.0')).toBe(true)
    expect(satisfiesRange('2.5.0', '1.0.0 - 2.0.0')).toBe(false)
  })

  it('reads a partial comparator the way npm desugars it', () => {
    // `@testing-library/jest-dom` peers on `vitest >= 0.32`. Refusing it
    // held every vitest release back, every week, in every consumer.
    expect(satisfiesRange('5.1.0', '>= 0.32')).toBe(true)
    expect(satisfiesRange('0.31.9', '>= 0.32')).toBe(false)
    expect(satisfiesRange('0.32.0', '>= 0.32')).toBe(true)
    // `>1.2` is `>=1.3.0`, not `>1.2.0`.
    expect(satisfiesRange('1.2.5', '>1.2')).toBe(false)
    expect(satisfiesRange('1.3.0', '>1.2')).toBe(true)
    expect(satisfiesRange('2.0.0', '>1')).toBe(true)
    expect(satisfiesRange('1.9.9', '>1')).toBe(false)
    // `<1.2` is `<1.2.0-0`, and `<=1.2` is `<1.3.0-0`.
    expect(satisfiesRange('1.1.9', '<1.2')).toBe(true)
    expect(satisfiesRange('1.2.0', '<1.2')).toBe(false)
    expect(satisfiesRange('1.2.9', '<=1.2')).toBe(true)
    expect(satisfiesRange('1.3.0', '<=1.2')).toBe(false)
    expect(satisfiesRange('1.2.9', '=1.2')).toBe(true)
    expect(satisfiesRange('1.3.0', '=1.2')).toBe(false)
    // A wildcard comparator: `<*` and `>*` admit nothing, `>=*` everything.
    expect(satisfiesRange('1.0.0', '<*')).toBe(false)
    expect(satisfiesRange('1.0.0', '>*')).toBe(false)
    expect(satisfiesRange('1.0.0', '>=*')).toBe(true)
  })

  it('reads a range that names a prerelease the way npm does', () => {
    // `@rolldown/plugin-babel` peers on `rolldown ^1.0.0-rc.5`, written
    // before 1.0.0 shipped. It is `>=1.0.0-rc.5 <2.0.0-0`: every 1.x release
    // fits, and refusing it held every rolldown release back.
    expect(satisfiesRange('1.2.16', '^1.0.0-rc.5')).toBe(true)
    expect(satisfiesRange('2.0.0', '^1.0.0-rc.5')).toBe(false)
    expect(satisfiesRange('8.1.0', '^7.29.0 || ^8.0.0-rc.1')).toBe(true)
    expect(satisfiesRange('9.0.0', '^7.29.0 || ^8.0.0-rc.1')).toBe(false)
    expect(satisfiesRange('1.2.3', '>=1.0.0-beta.1')).toBe(true)
    expect(satisfiesRange('0.9.0', '>=1.0.0-beta.1')).toBe(false)
    expect(satisfiesRange('1.2.9', '~1.2.3-beta.2')).toBe(true)
    expect(satisfiesRange('1.3.0', '~1.2.3-beta.2')).toBe(false)
  })

  it('admits a prerelease only on the core a comparator names', () => {
    // npm hands out a prerelease only to someone who named one on that
    // exact version: a later candidate of 1.0.0, never a 1.3.0 beta.
    expect(satisfiesRange('1.0.0-rc.6', '^1.0.0-rc.5')).toBe(true)
    expect(satisfiesRange('1.0.0-rc.5', '^1.0.0-rc.5')).toBe(true)
    expect(satisfiesRange('1.0.0-rc.4', '^1.0.0-rc.5')).toBe(false)
    expect(satisfiesRange('1.3.0-beta.1', '^1.0.0-rc.5')).toBe(false)
    expect(satisfiesRange('1.0.0-rc.1', '1.0.0-rc.1')).toBe(true)
    expect(satisfiesRange('1.0.0-rc.2', '1.0.0-rc.1')).toBe(false)
    // The core may come from any comparator in the disjunct.
    expect(satisfiesRange('1.2.3-beta.2', '>=1.2.3-beta.1 <2.0.0')).toBe(true)
  })

  it('orders prerelease identifiers by semver precedence', () => {
    // Numeric identifiers compare as numbers (rc.10 after rc.5, not before),
    // rank below alphanumeric ones, and a shorter list ranks first.
    expect(satisfiesRange('1.0.0-rc.10', '>=1.0.0-rc.5')).toBe(true)
    expect(satisfiesRange('1.0.0-rc.5', '>=1.0.0-rc.10')).toBe(false)
    expect(satisfiesRange('1.0.0-1', '>=1.0.0-alpha')).toBe(false)
    expect(satisfiesRange('1.0.0-alpha', '>=1.0.0-1')).toBe(true)
    expect(satisfiesRange('1.0.0-beta', '>=1.0.0-beta.1')).toBe(false)
    expect(satisfiesRange('1.0.0-beta.1', '>=1.0.0-beta')).toBe(true)
    expect(satisfiesRange('1.0.0-beta.11', '>=1.0.0-beta.2')).toBe(true)
    // A release outranks every prerelease of its core.
    expect(satisfiesRange('1.0.0', '>1.0.0-rc.5')).toBe(true)
    expect(satisfiesRange('1.0.0-rc.9', '<1.0.0')).toBe(false)
    expect(satisfiesRange('1.0.0-rc.9', '>=1.0.0-rc.1 <1.0.0')).toBe(true)
  })

  it('collapses a range to * when any disjunct admits every release', () => {
    // npm's own quirk, and the dangerous direction to miss: `* || >=1.2.3-
    // beta` admits no prerelease at all, so the named arm must not pass one.
    expect(satisfiesRange('1.2.3-beta.2', '* || >=1.2.3-beta')).toBe(false)
    expect(satisfiesRange('1.2.3-beta.2', '>=1.2.3-beta || >=0')).toBe(false)
    expect(satisfiesRange('1.2.3', '>=1.2.3-beta || x.x')).toBe(true)
    // An arm naming a 0.0.0 prerelease is not a match-all one.
    expect(satisfiesRange('0.0.0-rc.1', '>=0.0.0-0')).toBe(true)
  })

  it('drops a prerelease written after a wildcard, as npm does', () => {
    // `*.*.*-beta` is `*` and `1.x.x-beta` is `1.x`. Refusing them hid a
    // match-all arm from the collapse above, so the named arm beside it
    // passed a prerelease npm rejects.
    expect(satisfiesRange('1.2.3-beta.2', '*.*.*-beta || >=1.2.3-beta.1')).toBe(false)
    expect(satisfiesRange('1.2.3', '*.*.*-beta')).toBe(true)
    expect(satisfiesRange('1.5.0', '1.x.x-beta')).toBe(true)
    expect(satisfiesRange('2.0.0', '1.x.x-beta')).toBe(false)
    expect(satisfiesRange('1.2.0-beta', '1.2.x-beta')).toBe(false)
  })

  it('lets one modelable disjunct answer past one it cannot model', () => {
    // A union is satisfied by ANY disjunct, so an unmodelable sibling does
    // not make the whole range unanswerable when another admits the version.
    expect(satisfiesRange('1.2.3', '1.0 - 2.0 || ^1.2.0')).toBe(true)
    expect(satisfiesRange('9.9.9', '1.0 - 2.0 || ^1.2.0')).toBe(null)
  })
})

describe('lockstep pairs', () => {
  const CLI = fileURLToPath(new URL('./check-npm-update.mjs', import.meta.url))
  // The shape that broke gedmap and newshacker on 2026-09-26: react-dom
  // peers on react with a range (`^19.2.8`) that admits the react the
  // rebuild took alone, so every range check passed on a tree React refuses
  // to render with. Three lockfiles, as droppedByRebuild takes them.
  const lock = (packages, dependencies = {}) => ({ lockfileVersion: 3, packages: { '': { dependencies }, ...packages } })
  const declared = { react: '*', 'react-dom': '*', '@types/react': '*', '@types/react-dom': '*', '@babel/core': '*', '@babel/helper': '*' }
  const tree = ({ react, dom, types = '1.0.0', typesDom = '1.0.0', core = '1.0.0', helper = '1.0.0' }) =>
    lock({
      'node_modules/react': { version: react },
      'node_modules/react-dom': { version: dom, peerDependencies: { react: `^${dom}` } },
      // @types/react-dom peers on @types/react, and the bulk moves only
      // one of them: an ordinary week, not a pair.
      'node_modules/@types/react': { version: types },
      'node_modules/@types/react-dom': { version: typesDom, peerDependencies: { '@types/react': '^1.0.0' } },
      // A babel helper sits at @babel/core's version by coincidence and
      // the bulk moves only core: not a pair either.
      'node_modules/@babel/core': { version: core },
      'node_modules/@babel/helper': { version: helper, peerDependencies: { '@babel/core': '^1.0.0' } },
    }, declared)
  const head = tree({ react: '1.0.0', dom: '1.0.0' })
  const bulk = tree({ react: '1.1.0', dom: '1.1.0', types: '1.0.1', core: '1.0.1' })

  it('pairs only the copies the bulk moved to one new version together', () => {
    expect(lockstepPairs({ lockBefore: head, lockBulk: bulk })).toEqual([
      { names: ['react-dom', 'react'], directions: [['react-dom', 'react']], was: '1.0.0', to: '1.1.0' },
    ])
    expect(lockstepMembers({ lockBefore: head, lockBulk: bulk })).toEqual(['react', 'react-dom'])
  })

  it('reports a tree that takes one member without the other, in either direction', () => {
    for (const [react, dom] of [['1.1.0', '1.0.0'], ['1.0.0', '1.1.0']]) {
      const split = lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: tree({ react, dom }) })
      expect(split).toHaveLength(1)
      expect(split[0]).toContain('react-dom')
      expect(split[0]).toContain('released in lockstep')
    }
  })

  it('passes a tree that moves both, or neither', () => {
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: bulk })).toEqual([])
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: head })).toEqual([])
  })

  it('does not read an unrelated nested copy of the peer as a split', () => {
    // A nested react 0.9.0 under some other package declares no peer on
    // react-dom, so it says nothing about the pair. Checked from the peer's
    // side too, it reported a split of an unchanged pair and would reject
    // every step of a rebuild (Codex).
    const withStray = (react, dom) =>
      lock({
        ...tree({ react, dom }).packages,
        'node_modules/legacy': { version: '1.0.0', dependencies: { react: '^0.9.0' } },
        'node_modules/legacy/node_modules/react': { version: '0.9.0' },
      }, declared)
    const before = withStray('1.0.0', '1.0.0')
    const bulkStray = withStray('1.1.0', '1.1.0')
    expect(lockstepSplits({ lockBefore: before, lockBulk: bulkStray, lockAfter: before })).toEqual([])
    expect(lockstepSplits({ lockBefore: before, lockBulk: bulkStray, lockAfter: bulkStray })).toEqual([])
    // A real split beside it is still caught.
    expect(lockstepSplits({ lockBefore: before, lockBulk: bulkStray, lockAfter: withStray('1.1.0', '1.0.0') })).toHaveLength(1)
  })

  it('still catches a split after a release between dropped the peer declaration', () => {
    // react-dom 1.0.5 sits between HEAD's 1.0.0 and the bulk's 1.1.0 and
    // declares no peer. Requiring the declaration on the rebuilt copy
    // waved react-dom 1.0.5 with react 1.0.0 through (Codex).
    const head = tree({ react: '1.0.0', dom: '1.0.0' })
    const bulk = tree({ react: '1.1.0', dom: '1.1.0' })
    const after = lock({ ...head.packages, 'node_modules/react-dom': { version: '1.0.5' } })
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: after })).toHaveLength(1)
  })

  it('counts a partner npm no longer installs as a split', () => {
    // react-dom 1.0.5 drops the peer field and npm prunes react with it:
    // react-dom would ship without the react it moves with (Codex).
    const head = tree({ react: '1.0.0', dom: '1.0.0' })
    const bulk = tree({ react: '1.1.0', dom: '1.1.0' })
    const { 'node_modules/react': _, ...rest } = head.packages
    const after = lock({ ...rest, 'node_modules/react-dom': { version: '1.0.5' } })
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: after })).toHaveLength(1)
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: after })[0]).toContain('not installed')
  })

  it('lists the partner records a member resolves, for the group re-apply to remove', () => {
    const head = tree({ react: '1.0.0', dom: '1.0.0' })
    const bulk = tree({ react: '1.1.0', dom: '1.1.0' })
    // Only react-dom is in the group: its partner's record comes along.
    expect(lockstepPartnerRecords({ lockBefore: head, lockBulk: bulk, lockAfter: head, names: ['react-dom'] })).toEqual(['node_modules/react'])
    // Only react in the group, react-dom transitive: the react-dom copies
    // that resolve it come along, or react-dom stays at HEAD (Codex).
    expect(lockstepPartnerRecords({ lockBefore: head, lockBulk: bulk, lockAfter: head, names: ['react'] })).toEqual(['node_modules/react-dom'])
    // A chain a-b-c with only a named: b's and c's records both come along,
    // or c stays at HEAD and splits from b (Codex).
    const chain = (v) =>
      lock({
        'node_modules/a': { version: v, peerDependencies: { b: `^${v}` } },
        'node_modules/b': { version: v, peerDependencies: { c: `^${v}` } },
        'node_modules/c': { version: v },
      }, { a: '*' })
    expect(lockstepPartnerRecords({ lockBefore: chain('1.0.0'), lockBulk: chain('1.1.0'), lockAfter: chain('1.0.0'), names: ['a'] })).toEqual(['node_modules/b', 'node_modules/c'])
    // Both in the group: each already brings its own record.
    expect(lockstepPartnerRecords({ lockBefore: head, lockBulk: bulk, lockAfter: head, names: ['react', 'react-dom'] })).toEqual([])
    // A name in no pair brings nothing.
    expect(lockstepPartnerRecords({ lockBefore: head, lockBulk: bulk, lockAfter: head, names: ['u'] })).toEqual([])
    // An unrelated nested react-dom that never peered on react does not
    // bring the nested react it happens to resolve (Codex).
    const withUnrelated = lock({
      ...head.packages,
      'node_modules/legacy': { version: '1.0.0', dependencies: { 'react-dom': '*', react: '*' } },
      'node_modules/legacy/node_modules/react-dom': { version: '0.9.0' },
      'node_modules/legacy/node_modules/react': { version: '0.9.0' },
    }, declared)
    expect(lockstepPartnerRecords({ lockBefore: head, lockBulk: bulk, lockAfter: withUnrelated, names: ['react-dom'] })).toEqual(['node_modules/react'])
  })

  it('reads every copy of the member, holding back rather than missing a split', () => {
    // A parent-only rebuild step advances an unrelated nested react-dom that
    // never peered on react, to a mismatch neither tree had. Choosing which
    // copies "participate" by declaration or path lost real splits (Codex),
    // so every copy is read and this step is held back: over-reporting only
    // ever holds back.
    const withNested = (react, dom, nested) =>
      lock({
        ...tree({ react, dom }).packages,
        'node_modules/legacy': { version: '1.0.0', dependencies: { 'react-dom': '*' } },
        'node_modules/legacy/node_modules/react-dom': { version: nested },
      }, declared)
    const head = withNested('1.0.0', '1.0.0', '5.0.0')
    const bulk = withNested('1.1.0', '1.1.0', '5.1.0')
    expect(lockstepPairs({ lockBefore: head, lockBulk: bulk })).toHaveLength(1)
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: head })).toEqual([])
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: bulk })).toEqual([])
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: withNested('1.0.0', '1.0.0', '5.1.0') })).toHaveLength(1)
  })

  it('counts a split whose member dropped the peer field and moved', () => {
    // The rebuild takes an in-between react-dom with no peer field AND npm
    // nests it at a path neither tree had: path-based selection missed this
    // copy entirely (Codex).
    const head = tree({ react: '1.0.0', dom: '1.0.0' })
    const bulk = tree({ react: '1.1.0', dom: '1.1.0' })
    const { 'node_modules/react-dom': _, ...rest } = head.packages
    const after = lock({
      ...rest,
      'node_modules/app-shell': { version: '1.0.0', dependencies: { 'react-dom': '*' } },
      'node_modules/app-shell/node_modules/react-dom': { version: '1.0.5' },
    }, declared)
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: after })).toHaveLength(1)
  })

  it('does not count a mismatch the tree already had at HEAD', () => {
    // An old react-dom nested under another package, with no react of its
    // own, resolves the root react at a different version before and after
    // the batch alike. It is not this batch's split.
    const withOld = (react, dom) =>
      lock({
        ...tree({ react, dom }).packages,
        'node_modules/legacy': { version: '1.0.0', dependencies: { 'react-dom': '^0.9.0' } },
        'node_modules/legacy/node_modules/react-dom': { version: '0.9.0' },
      }, declared)
    const head = withOld('1.0.0', '1.0.0')
    const bulk = withOld('1.1.0', '1.1.0')
    expect(lockstepPairs({ lockBefore: head, lockBulk: bulk })).toHaveLength(1)
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: head })).toEqual([])
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: bulk })).toEqual([])
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: withOld('1.1.0', '1.0.0') })).toHaveLength(1)
  })

  it('keeps a pair two workspaces carry on different release lines', () => {
    // One workspace on react 1, another on react 2, each copy matched with
    // its own react-dom. Requiring one version for the name dropped the
    // pair, and the rebuild could then split either line (Codex).
    const lines = (one, two) =>
      lock({
        'packages/a': { name: 'a', version: '0.0.0', dependencies: { react: '*', 'react-dom': '*' } },
        'packages/b': { name: 'b', version: '0.0.0', dependencies: { react: '*', 'react-dom': '*' } },
        'packages/a/node_modules/react': { version: one },
        'packages/a/node_modules/react-dom': { version: one, peerDependencies: { react: `^${one}` } },
        'packages/b/node_modules/react': { version: two },
        'packages/b/node_modules/react-dom': { version: two, peerDependencies: { react: `^${two}` } },
      })
    const head = lines('1.0.0', '2.0.0')
    const bulk = lines('1.1.0', '2.1.0')
    expect(lockstepMembers({ lockBefore: head, lockBulk: bulk })).toEqual(['react', 'react-dom'])
    const split = lock({ ...bulk.packages, 'packages/b/node_modules/react-dom': { version: '2.0.0', peerDependencies: { react: '^2.0.0' } } })
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: split })).toHaveLength(1)
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: bulk })).toEqual([])
  })

  it('counts copies, not distinct versions, on both sides', () => {
    // Three workspaces, each with its own pair. Two at 1.0.0 and one at
    // 1.1.0 at HEAD; the bulk moves one of the 1.0.0 pairs. The distinct
    // versions read {1.0.0, 1.1.0} on both sides, and the pair was missed
    // (Codex).
    const ws = (versions) =>
      lock(Object.fromEntries(versions.flatMap((v, i) => [
        [`packages/w${i}`, { name: `w${i}`, version: '0.0.0', dependencies: { react: '*', 'react-dom': '*' } }],
        [`packages/w${i}/node_modules/react`, { version: v }],
        [`packages/w${i}/node_modules/react-dom`, { version: v, peerDependencies: { react: `^${v}` } }],
      ])))
    const head = ws(['1.0.0', '1.0.0', '1.1.0'])
    const bulk = ws(['1.1.0', '1.0.0', '1.1.0'])
    expect(lockstepMembers({ lockBefore: head, lockBulk: bulk })).toEqual(['react', 'react-dom'])

    // An old nested react-dom 1.1.0 resolving the root react 1.0.0 is a
    // mismatch at HEAD. A rebuild that newly splits the root pair the same
    // way (react-dom 1.1.0, react 1.0.0) has one more of it than HEAD did,
    // and that one is a split (Codex).
    const withOld = (react, dom) =>
      lock({
        ...tree({ react, dom }).packages,
        'node_modules/legacy': { version: '1.0.0', dependencies: { 'react-dom': '*' } },
        'node_modules/legacy/node_modules/react-dom': { version: '1.1.0' },
      }, declared)
    const before = withOld('1.0.0', '1.0.0')
    const moved = withOld('1.1.0', '1.1.0')
    expect(lockstepSplits({ lockBefore: before, lockBulk: moved, lockAfter: before })).toEqual([])
    expect(lockstepSplits({ lockBefore: before, lockBulk: moved, lockAfter: withOld('1.0.0', '1.1.0') })).toHaveLength(1)
    // And the same split with the old copy pruned in the same rebuild: the
    // count holds level, but the split is at a path that had none (Codex).
    const pruned = tree({ react: '1.0.0', dom: '1.1.0' })
    expect(lockstepSplits({ lockBefore: before, lockBulk: moved, lockAfter: pruned })).toHaveLength(1)
  })

  it('groups a pair found through nested copies even when the declared copies carry no peer field', () => {
    // The root copies declare nothing; a nested pair under `shell` is what
    // makes react/react-dom a pair. The loop skips both as a pair, so the
    // fallback must keep them in one group (Codex).
    const at = (v) =>
      lock({
        'node_modules/react': { version: v },
        'node_modules/react-dom': { version: v },
        'node_modules/shell': { version: '1.0.0', dependencies: { react: '*', 'react-dom': '*' } },
        'node_modules/shell/node_modules/react': { version: v },
        'node_modules/shell/node_modules/react-dom': { version: v, peerDependencies: { react: `^${v}` } },
      }, { react: '^1.0.0', 'react-dom': '^1.0.0', shell: '*' })
    const { direct } = droppedByRebuild({
      manifestBefore: { dependencies: { react: '^1.0.0', 'react-dom': '^1.0.0', shell: '*' } },
      lockBefore: at('1.0.0'),
      lockBulk: at('1.1.0'),
      lockAfter: at('1.0.0'),
    })
    const groupOf = Object.fromEntries(direct.map(({ name, group }) => [name, group]))
    expect(groupOf.react).toBe(groupOf['react-dom'])
  })

  it('groups two declared names chained through a transitive lockstep member', () => {
    // Direct a and c, transitive b, with pairs a-b and b-c. Grouping only
    // among declared names put a and c apart, so the fallback re-applied
    // each without the other's range and failed both (Codex).
    const at = (v) =>
      lock({
        'node_modules/a': { version: v, peerDependencies: { b: `^${v}` } },
        'node_modules/b': { version: v, peerDependencies: { c: `^${v}` } },
        'node_modules/c': { version: v },
      }, { a: '^1.0.0', c: '^1.0.0' })
    const { direct } = droppedByRebuild({
      manifestBefore: { dependencies: { a: '^1.0.0', c: '^1.0.0' } },
      lockBefore: at('1.0.0'),
      lockBulk: at('1.1.0'),
      lockAfter: at('1.0.0'),
    })
    const groupOf = Object.fromEntries(direct.map(({ name, group }) => [name, group]))
    expect(Object.keys(groupOf).sort()).toEqual(['a', 'c'])
    expect(groupOf.a).toBe(groupOf.c)
    expect(groupOf.a).toBe(1)
  })

  it('checks both directions of a pair whose members peer on each other', () => {
    // Root a and b peer on each other; a nested b under `x` resolves the
    // root a. Moving the root pair and leaving the nested b behind splits
    // only the b -> a direction; keeping one direction per pair missed it
    // (Codex).
    const tree = (root, nested) =>
      lock({
        'node_modules/a': { version: root, peerDependencies: { b: root } },
        'node_modules/b': { version: root, peerDependencies: { a: root } },
        'node_modules/x': { version: '1.0.0', dependencies: { b: '*' } },
        'node_modules/x/node_modules/b': { version: nested, peerDependencies: { a: nested } },
      }, { a: '*', b: '*', x: '*' })
    const head = tree('1.0.0', '1.0.0')
    const bulk = tree('1.1.0', '1.1.0')
    expect(lockstepPairs({ lockBefore: head, lockBulk: bulk })[0].directions).toHaveLength(2)
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: tree('1.1.0', '1.0.0') })).toHaveLength(1)
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: bulk })).toEqual([])
  })

  it('keeps a mutual pair\'s reverse direction when only the forward one moved', () => {
    // a -> b is declared only by the root a, which moves 1.0.0 -> 1.1.0.
    // b -> a is declared by the root b and by q's nested b, which trade
    // versions (1.0.0 <-> 1.1.0), so its multiset holds still. Keeping only
    // directions that moved dropped b -> a, the one view of q's copies
    // (Codex).
    const decl = { a: '*', b: '*', q: '*' }
    const at = (root, nested) =>
      lock({
        'node_modules/a': { version: root, peerDependencies: { b: root } },
        'node_modules/b': { version: root, peerDependencies: { a: root } },
        'node_modules/q': { version: '1.0.0', dependencies: { a: '*', b: '*' } },
        'node_modules/q/node_modules/a': { version: nested.a },
        'node_modules/q/node_modules/b': { version: nested.b, peerDependencies: { a: nested.b } },
      }, decl)
    const head = at('1.0.0', { a: '1.1.0', b: '1.1.0' })
    const bulk = at('1.1.0', { a: '1.0.0', b: '1.0.0' })
    const [pair] = lockstepPairs({ lockBefore: head, lockBulk: bulk })
    expect(pair.directions).toHaveLength(2)
    // q's b taken to 1.0.0 while its a stays at 1.1.0: only b -> a sees it.
    const split = at('1.1.0', { a: '1.1.0', b: '1.0.0' })
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: split })).toHaveLength(1)
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: bulk })).toEqual([])
  })

  it('does not call a split what the bulk itself took apart', () => {
    // @types/react moved alone and the babel helper stayed behind core in
    // the bulk resolve, so a tree keeping them apart is not a split.
    const after = tree({ react: '1.1.0', dom: '1.1.0', types: '1.0.1', core: '1.0.1' })
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: after })).toEqual([])
  })

  it('pairs nothing when the two were apart at HEAD', () => {
    // Converging on one version is not evidence they are released together.
    const apart = tree({ react: '1.0.0', dom: '0.9.0' })
    expect(lockstepPairs({ lockBefore: apart, lockBulk: bulk })).toEqual([])
  })

  it('finds a pair npm hoisted between the lockfiles, and a split of it', () => {
    // At HEAD the pair sits nested under the package that uses it; the bulk
    // hoisted both to the root. Matching lockfile keys finds no HEAD copy
    // at the bulk's path and no pair, and the rebuild can split them (Codex).
    const shell = { 'node_modules/shell': { version: '1.0.0', dependencies: { react: '*', 'react-dom': '*' } } }
    const nested = lock({
      ...shell,
      'node_modules/shell/node_modules/react': { version: '1.0.0' },
      'node_modules/shell/node_modules/react-dom': { version: '1.0.0', peerDependencies: { react: '^1.0.0' } },
    })
    const hoisted = (react, dom) =>
      lock({
        ...shell,
        'node_modules/react': { version: react },
        'node_modules/react-dom': { version: dom, peerDependencies: { react: `^${dom}` } },
      })
    expect(lockstepPairs({ lockBefore: nested, lockBulk: hoisted('1.1.0', '1.1.0') })).toEqual([
      { names: ['react-dom', 'react'], directions: [['react-dom', 'react']], was: '1.0.0', to: '1.1.0' },
    ])
    expect(lockstepSplits({ lockBefore: nested, lockBulk: hoisted('1.1.0', '1.1.0'), lockAfter: hoisted('1.1.0', '1.0.0') })).toHaveLength(1)
    expect(lockstepSplits({ lockBefore: nested, lockBulk: hoisted('1.1.0', '1.1.0'), lockAfter: hoisted('1.1.0', '1.1.0') })).toEqual([])
    // And the rebuild putting them back where HEAD had them, split, is
    // caught from the same dependent.
    const renested = lock({
      ...shell,
      'node_modules/shell/node_modules/react': { version: '1.1.0' },
      'node_modules/shell/node_modules/react-dom': { version: '1.0.0', peerDependencies: { react: '^1.0.0' } },
    })
    expect(lockstepSplits({ lockBefore: nested, lockBulk: hoisted('1.1.0', '1.1.0'), lockAfter: renested })).toHaveLength(1)
  })

  it('finds a pair whose dependent npm hoisted, too', () => {
    // A level further out than the member hoist above: the package that
    // uses the pair is itself nested at HEAD and hoisted by the bulk, with
    // the pair under it each time. Anchoring at a dependent's path missed
    // this (Codex); names read each lockfile on its own and cannot.
    const pair = (under, v) => ({
      [`${under}node_modules/react`]: { version: v },
      [`${under}node_modules/react-dom`]: { version: v, peerDependencies: { react: `^${v}` } },
    })
    const head = lock({
      'node_modules/app': { version: '1.0.0', dependencies: { shell: '*' } },
      'node_modules/app/node_modules/shell': { version: '1.0.0', dependencies: { react: '*', 'react-dom': '*' } },
      ...pair('node_modules/app/node_modules/shell/', '1.0.0'),
    })
    const bulk = lock({
      'node_modules/app': { version: '1.0.0', dependencies: { shell: '*' } },
      'node_modules/shell': { version: '1.0.0', dependencies: { react: '*', 'react-dom': '*' } },
      ...pair('', '1.1.0'),
    })
    expect(lockstepMembers({ lockBefore: head, lockBulk: bulk })).toEqual(['react', 'react-dom'])
  })

  it('groups a pair by name, across workspaces and the root', () => {
    // One workspace declares react-dom and resolves react from the root's
    // declaration: still one pair, and re-applying the halves apart makes
    // each fail the lockstep check (Codex). Keyed by name, both
    // workspaces' copies share the group too -- the stated cost.
    const at = (v) =>
      lock({
        '': { dependencies: { react: '^1.0.0' } },
        'packages/a': { name: 'a', version: '0.0.0', dependencies: { 'react-dom': '^1.0.0' } },
        'packages/b': { name: 'b', version: '0.0.0', dependencies: { react: '^1.0.0', 'react-dom': '^1.0.0' } },
        'node_modules/a': { link: true },
        'node_modules/b': { link: true },
        'node_modules/react': { version: v },
        'packages/a/node_modules/react-dom': { version: v, peerDependencies: { react: `^${v}` } },
        'packages/b/node_modules/react': { version: v },
        'packages/b/node_modules/react-dom': { version: v, peerDependencies: { react: `^${v}` } },
      })
    const { direct } = droppedByRebuild({
      manifestBefore: { dependencies: { react: '^1.0.0' } },
      lockBefore: at('1.0.0'),
      lockBulk: at('1.1.0'),
      lockAfter: at('1.0.0'),
      workspaces: {
        'packages/a': { manifestBefore: { name: 'a', dependencies: { 'react-dom': '^1.0.0' } } },
        'packages/b': { manifestBefore: { name: 'b', dependencies: { react: '^1.0.0', 'react-dom': '^1.0.0' } } },
      },
    })
    expect(direct.length).toBe(4)
    expect(new Set(direct.map(({ group }) => group)).size).toBe(1)
  })

  it('pairs nothing on a lockfile it cannot walk', () => {
    expect(lockstepPairs({ lockBefore: { lockfileVersion: 1 }, lockBulk: bulk })).toEqual([])
    expect(lockstepSplits({ lockBefore: head, lockBulk: bulk, lockAfter: { lockfileVersion: 1 } })).toEqual([])
  })

  it('groups the dropped members by peer link, so one pair failing need not sink another', () => {
    const at = (v) =>
      lock({
        'node_modules/react': { version: v },
        'node_modules/react-dom': { version: v, peerDependencies: { react: `^${v}` } },
        'node_modules/vitest': { version: v, peerDependencies: { '@vitest/coverage-v8': v } },
        'node_modules/@vitest/coverage-v8': { version: v, peerDependencies: { vitest: v } },
        'node_modules/lone': { version: v },
      })
    const manifest = { dependencies: { react: '^1.0.0', 'react-dom': '^1.0.0', vitest: '^1.0.0', '@vitest/coverage-v8': '^1.0.0', lone: '^1.0.0' } }
    const { direct } = droppedByRebuild({ manifestBefore: manifest, lockBefore: at('1.0.0'), lockBulk: at('1.1.0'), lockAfter: at('1.0.0') })
    const groupOf = Object.fromEntries(direct.map(({ name, group }) => [name, group]))
    expect(Object.keys(groupOf).sort()).toEqual(['@vitest/coverage-v8', 'lone', 'react', 'react-dom', 'vitest'])
    expect(groupOf.react).toBe(groupOf['react-dom'])
    expect(groupOf.vitest).toBe(groupOf['@vitest/coverage-v8'])
    expect(new Set(Object.values(groupOf)).size).toBe(3)
  })

  it('refuses a split from the command line, and lists the members', () => {
    const repo = mkdtempSync(join(tmpdir(), 'lockstep-'))
    try {
      const git = (...args) =>
        execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args])
      writeFileSync(join(repo, 'package.json'), '{}\n')
      writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(head))
      git('init', '-q')
      git('add', '-A')
      git('commit', '-q', '-m', 'base')
      const bulkPath = join(repo, 'bulk-lock.json')
      writeFileSync(bulkPath, JSON.stringify(bulk))
      const run = (...args) => execFileSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: 'utf8' })
      expect(run('lockstep-members', bulkPath)).toBe('react\nreact-dom\n')
      writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(bulk))
      expect(run('lockstep', bulkPath)).toBe('')
      writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(tree({ react: '1.1.0', dom: '1.0.0' })))
      let status = 0
      let stdout = ''
      try {
        run('lockstep', bulkPath)
      } catch (err) {
        status = err.status
        stdout = err.stdout
      }
      expect(status).toBe(1)
      expect(stdout).toContain('released in lockstep')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
