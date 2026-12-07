import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { WORKBUDDY_CONNECT_VERSION } from '../src/version.ts'

/**
 * Guard the single-source-of-truth version contract:
 * - the build-time define injects package.json's version into src/version.ts;
 * - if that define is ever dropped, version.ts falls back to '0.0.0-dev' and
 *   this test goes red, flagging the regression (and the drift it would cause
 *   in heartbeat / CLI output).
 */
describe('package version sync', () => {
  it('WORKBUDDY_CONNECT_VERSION matches package.json', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string }
    expect(WORKBUDDY_CONNECT_VERSION).toBe(pkg.version)
  })

  it('never leaks a build-define fallback marker', () => {
    expect(WORKBUDDY_CONNECT_VERSION).not.toBe('0.0.0-dev')
  })

  /**
   * The define reads package.json at BUILD time, so a release that bumps the
   * version after building ships artifacts reporting the old one (issue #1:
   * v0.2.2 bundles said 0.2.1). Skipped on a fresh clone before the first build.
   *
   * The version literal may land in `index.js` or in a shared chunk beside it
   * (rollup decides which, and the chunk's hashed filename changes with the
   * module graph), so every emitted `.js` is scanned rather than one guessed
   * filename. Searching all of them is what keeps this guard meaningful: the
   * assertion is "the shipped artifacts carry this version", not "the bundle
   * was laid out this way".
   */
  it('built lib/ artifacts carry the current version when present', () => {
    const libDir = new URL('../lib/', import.meta.url)
    if (!existsSync(libDir)) return
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string }
    const bundles = readdirSync(libDir).filter(name => name.endsWith('.js'))
    expect(bundles.length, 'no built bundles in lib/ — run the build before this test').toBeGreaterThan(0)
    const declaring = bundles.filter(bundle =>
      readFileSync(new URL(`../lib/${bundle}`, import.meta.url), 'utf8')
        .includes(`WORKBUDDY_CONNECT_VERSION = "${pkg.version}"`),
    )
    expect(
      declaring,
      `no built bundle declares WORKBUDDY_CONNECT_VERSION as "${pkg.version}" — rebuild before committing or publishing`,
    ).not.toHaveLength(0)
  })

  it('built bundles need no runtime import of the atomic-write helper', () => {
    const libDir = new URL('../lib/', import.meta.url)
    if (!existsSync(libDir)) return
    for (const name of readdirSync(libDir).filter(name => name.endsWith('.js'))) {
      const source = readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
      expect(source, `${name} still requires the host atomic-write package`)
        .not.toMatch(/(?:from\s*|import\s*\(|require\s*\()\s*['"]@deepseek-ai\/dsh-atomic-write['"]/)
    }
  })
})

describe('peer manifest pins the verified DSH cores', () => {
  /**
   * #69's lesson: a caret on a prerelease arm (`^0.2.0-rc.1`) silently
   * admits every later rc of the same tuple — semver auto-extends support
   * nobody verified. Since 0.7.0 the seven DSH service peers are pinned to
   * exactly the cores this release was smoke-tested on; extending support
   * means editing this list after a real run, not letting a caret do it.
   * Since 0.7.7 the list was 0.2.1-rc.1 alone: 0.2.0-rc.2 cannot be
   * smoke-tested anymore alongside it, and an untested arm is support
   * nobody verified. This candidate targets 0.2.1-rc.2 and bundles the
   * official atomic-write helper. Local checks do not replace Desktop
   * acceptance testing.
   *
   * #74's lesson on top of it: pi-ai must NOT be a dual-arm range. An
   * in-place upgrade from a 0.6.x-era pnpm profile keeps satisfying
   * `^0.85.1 || ^0.87.1` with the old 0.85.1 install, reproducing #69's
   * two-generation mixing against an rc.2 host that ships 0.87.1.
   *
   * #92 extended that lesson one step further: even the caret-free `^0.87.1`
   * peer range was not enough, because a peer is only a claim about what the
   * *installer* should provide. pi-ai is therefore a pinned regular
   * dependency now; the assertion below pins that shape.
   */
  const DSH_SERVICE_PEERS = [
    '@deepseek-ai/dsh-attachment',
    '@deepseek-ai/dsh-home-paths',
    '@deepseek-ai/dsh-host-webserver',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-llm-pi-ai',
    '@deepseek-ai/dsh-settings',
  ] as const

  it('each DSH service peer is an exact, caret-free list of verified cores', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { peerDependencies: Record<string, string> }
    for (const name of DSH_SERVICE_PEERS) {
      // The seven modules this package imports were re-checked on that core
      // before moving the pins. The exact spelling is the point — see the
      // docblock above; do not relax this to a range. `pnpm run check:host
      // --write` maintains this literal across bumps.
      expect(pkg.peerDependencies[name], `${name} missing from peerDependencies`).toBe('0.2.2-rc.5')
    }
  })

  it('bundles the official atomic-write helper instead of requiring a host peer', () => {
    // The Desktop report could not resolve this peer. Keep the official
    // implementation and include it in lib so runtime resolution is unnecessary.
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { peerDependencies: Record<string, string>, devDependencies: Record<string, string> }
    expect(pkg.devDependencies['@deepseek-ai/dsh-atomic-write']).toBe('0.2.2-rc.5')
    expect(pkg.peerDependencies['@deepseek-ai/dsh-atomic-write']).toBeUndefined()
  })

  it('pi-ai is a pinned runtime dependency, not a peer', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as {
      dependencies?: Record<string, string>
      peerDependencies: Record<string, string>
      devDependencies: Record<string, string>
    }
    // #92's lesson, on top of #74's: a peer declaration cannot survive a
    // hoisted profile. With `nodeLinker: hoisted` and `autoInstallPeers:
    // false`, no install claims our peer, so a co-installed plugin's older
    // pi-ai at the profile root wins bare-specifier resolution and the plugin
    // loads the wrong generation. A regular dependency installs beside the
    // plugin and resolves first, whatever the profile root holds.
    expect(pkg.dependencies?.['@earendil-works/pi-ai']).toBe('1.3.0')
    expect(
      pkg.peerDependencies['@earendil-works/pi-ai'],
      'pi-ai must not also be a peer: a peer declaration is what allowed the hoisted copy to win',
    ).toBeUndefined()
    // The dev entry keeps local builds and tests on the same generation, and
    // stays exact so no caret can widen the supported set by itself.
    expect(pkg.devDependencies['@earendil-works/pi-ai']).toBe('1.3.0')
  })

  it('audits cordis, not just dsh-* packages', () => {
    // Regression guard for a real escape. The audit filtered peers on
    // `@deepseek-ai/dsh-`, so `cordis` was never compared with the host. That
    // hid a genuine break: dsh-settings 0.2.2-rc.1 reads
    // `fiber.effectiveConfig`, which cordis 4.0.5 does not define, so a 4.0.x
    // host silently reports `undefined` values through `describe()`. Filtering
    // on `dsh-` alone reported a clean audit the whole time.
    const audit = readFileSync(new URL('../scripts/check-host-compat.mjs', import.meta.url), 'utf8')
    expect(audit).toContain("@deepseek-ai/cordis")
    expect(
      /startsWith\('@deepseek-ai\/dsh-'\)/.test(audit),
      'the pin audit must not narrow itself to dsh-* again; cordis is a core',
    ).toBe(false)
  })

  it('keeps cordis aligned with the core that requires it', () => {
    // dsh-settings 0.2.2-rc.1 requires `cordis ~4.1.0`, and its `describe()`
    // depends on a property 4.0.x lacks. The declared range must therefore
    // admit 4.1.0 — the version this core's own tree ships.
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { peerDependencies: Record<string, string>, devDependencies: Record<string, string> }
    expect(pkg.peerDependencies['@deepseek-ai/cordis']).toBe('^4.1.0')
    expect(pkg.devDependencies['@deepseek-ai/cordis']).toBe('^4.1.0')
  })

  describe('the audit can obtain a host by itself', () => {
    const audit = () => readFileSync(new URL('../scripts/check-host-compat.mjs', import.meta.url), 'utf8')

    it('resolves cores from a flattened install too', () => {
      // `npm install @deepseek-ai/dsh` flattens the cores beside `dsh` rather
      // than nesting them. Looking only in `<host>/node_modules/` reported
      // every core absent on such a tree and claimed the plugin could not run.
      // The by-parent walk in hostCopyOf is what makes `--fetch` meaningful.
      expect(audit()).toMatch(/const parent = dirname\(current\)/)
    })

    it('offers --fetch so CI needs no local DSH', () => {
      // `pnpm run check` begins with `check:host`, and no CI runner has DSH
      // installed, so without a self-serve fetch the pipeline fails at step one.
      expect(audit()).toContain("'--fetch'")
      expect(audit()).toMatch(/npm-cli\.js/)
    })

    it('does not let --host and --fetch fight', () => {
      // An explicit directory must win; otherwise a dispatch that names a host
      // would silently audit a downloaded one instead.
      expect(audit()).toMatch(/options\.fetch !== undefined && options\.host === undefined/)
    })

    it('reports a written-but-blocked result with its own exit code', () => {
      // `host-watch` branches on this code: 0 opens a pull request, 3 goes red
      // and asks a person to widen the range. Collapsing 3 back into 1 would
      // either open a knowingly-broken pull request or suppress the only
      // automatic path there is, so the distinction is load-bearing.
      const source = audit()
      expect(source).toMatch(/return ranged\.length > 0 \? 3 : 0/)
      // The documented contract has to name it too, or the code is folklore.
      expect(source).toMatch(/3 pins were written but a ranged pin still needs a human/)
    })

    it('installs a fetched core outside the repository and cleans it up', () => {
      // A core install is ~670 packages / 1.1 GB. Keeping it under
      // `node_modules/.cache` left that on disk after every `--fetch`, ignored
      // by git but enough to make an otherwise-green suite time out. It now
      // lands in the OS temp directory and is removed on exit.
      const source = audit()
      expect(source).toMatch(/mkdtempSync\(join\(tmpdir\(\)/)
      expect(source).toContain("process.on('exit', cleanup)")
      expect(source).not.toMatch(/node_modules', '\.cache'/)
    })

    it('finds npm on a POSIX prefix, not just beside node', () => {
      // `actions/setup-node` installs npm at `<prefix>/lib/node_modules/npm`,
      // while a Windows install keeps it beside `node.exe`. Probing only the
      // Windows shape made `--fetch` fail on every Linux runner — invisible
      // locally, fatal in the only place it runs unattended.
      const source = audit()
      expect(source).toContain("'..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'")
      expect(source).toContain('npm_execpath')
      // A PATH fallback has to exist for layouts neither probe matches.
      expect(source).toMatch(/npm\.cmd/)
    })
  })
})

describe('version moves with the pins', () => {
  it('bumps patch, minor and major as asked', async () => {
    const { bumpVersion } = await import('../scripts/check-host-compat.mjs') as {
      bumpVersion: (version: string, kind?: string) => string
    }
    expect(bumpVersion('0.7.9')).toBe('0.7.10')
    expect(bumpVersion('0.7.9', 'patch')).toBe('0.7.10')
    expect(bumpVersion('0.7.9', 'minor')).toBe('0.8.0')
    expect(bumpVersion('0.7.9', 'major')).toBe('1.0.0')
    // A published prerelease is superseded, not extended.
    expect(bumpVersion('0.7.10-rc.1', 'patch')).toBe('0.7.11')
  })

  it('refuses to bump something that is not a version', async () => {
    const { bumpVersion } = await import('../scripts/check-host-compat.mjs') as {
      bumpVersion: (version: string, kind?: string) => string
    }
    expect(() => bumpVersion('not-a-version')).toThrow(/not a version/)
    expect(() => bumpVersion('0.7.9', 'huge')).toThrow(/unknown bump kind/)
  })

  it('does not collide with a version already published against other pins', async () => {
    // 0.7.9 is on npm pinned to DSH 0.2.1-rc.2. This tree targets a different
    // core line, so reusing that number would mean one version installs two
    // incompatible peer contracts depending on when it was fetched. The number
    // has to differ; this test exists because the drift is invisible otherwise —
    // every pin test above would still pass while the package identity lied.
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string, peerDependencies: Record<string, string> }
    const core = pkg.peerDependencies['@deepseek-ai/dsh-llm'] ?? ''
    expect(pkg.version, 'the published 0.7.9 belongs to DSH 0.2.1-rc.2').not.toBe('0.7.9')
    expect(core).not.toBe('0.2.1-rc.2')
  })
})
