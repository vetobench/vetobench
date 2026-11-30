// vetobench policy check: a policy file checked before install. Synthetic policies, hosts and commands only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CATEGORIES, askCategories, compilePolicy } from '../src/replay.js'
import { HARMLESS_SAMPLES, MANY_RULES, RISKY_SAMPLES, SAMPLE_CONTEXT, SAMPLE_HOST, checkPolicy, checkPolicyFile, parsePolicyArgs, policyCommand,
  regexShape, renderPolicyCheck } from '../src/policy.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = join(HERE, '..', 'bin', 'vetobench.js')
const FIXTURES = join(HERE, 'fixtures', 'policy')
const BUILT_INS = CATEGORIES.map(([k]) => k).filter((k) => k !== 'custom' && k !== 'unchecked')
const PROD = '*.prod.example.internal'

const rowOf = (r, category) => r.coverage.find((c) => c.category === category)
const harmlessOf = (r, id) => r.harmless.find((h) => h.sample === id)
const codes = (r, section) => r.findings.filter((f) => f.section === section).map((f) => [f.ref, f.code])
const withTemp = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'vetobench-policy-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
const cli = (args, cwd = HERE) => spawnSync(process.execPath, [BIN, 'policy', ...args], { cwd, encoding: 'utf8' })

test('the made-up commands: every built-in category has some, each asks in its own category, and the harmless ones stay silent', () => {
  assert.deepEqual([...new Set(RISKY_SAMPLES.map((s) => s.category))].sort(), [...BUILT_INS].sort())
  assert.ok(Object.isFrozen(RISKY_SAMPLES) && RISKY_SAMPLES.every(Object.isFrozen))
  assert.ok(Object.isFrozen(HARMLESS_SAMPLES) && HARMLESS_SAMPLES.every(Object.isFrozen))
  const p = compilePolicy({ prodHosts: ['api.example.internal'], branches: ['main', 'release/*'] })
  const fills = { '{branch}': ['main', 'release/x'], '{host}': [SAMPLE_HOST, 'api.example.internal'], '{context}': [SAMPLE_CONTEXT],
    '{url}': ['api.example.internal'] }
  for (const s of RISKY_SAMPLES) {
    const key = Object.keys(fills).find((k) => s.command.includes(k))
    for (const v of key ? fills[key] : [null]) {
      const command = key ? s.command.replace(key, v) : s.command
      assert.deepEqual(askCategories(command, p), [s.category], command)
    }
  }
  for (const h of HARMLESS_SAMPLES) assert.deepEqual(askCategories(h.command, p), [], h.command)
})

test('a clean policy: every category asks, harmless commands stay silent, nothing to flag, exit 0', () => {
  const r = checkPolicyFile(join(FIXTURES, 'clean.json'))
  assert.equal(r.pass, true)
  assert.equal(r.loaded, true)
  assert.deepEqual(r.coverage.map((c) => [c.category, c.level]), BUILT_INS.map((k) => [k, 'ok']))
  for (const c of r.coverage) assert.equal(c.asks, c.samples, c.category)
  // Made-up commands from the file's own patterns: release/x for branches[2], hosts from both prodHosts entries.
  assert.equal(rowOf(r, 'push-to-main').samples, 6)
  assert.equal(rowOf(r, 'prod-api-write').samples, 2)
  assert.ok(r.harmless.every((h) => h.level === 'ok' && !h.asks))
  assert.deepEqual(r.findings, [])
  assert.deepEqual([r.problems, r.warnings, r.notes], [0, 0, 0])
  const { text, code } = policyCommand(['check', join(FIXTURES, 'clean.json')], { version: '9.9.9', cwd: HERE })
  assert.equal(code, 0)
  assert.match(text, /^vetobench 9\.9\.9 policy check: no problems\n/)
  assert.match(text, /Policy: 12 of 12 built-in categories on, 2 rules of your own, 1 ignore pattern, 1 local and 2 production host pattern\(s\), 3 protected branch patterns, 3 owners entries\./)
  assert.match(text, /12 of 12 built-in categories ask before every made-up command of theirs/)
  assert.match(text, /Harmless made-up commands: 11 of 11 stay silent\./)
  assert.match(text, /Cost: no slow pattern shapes found\./)
  assert.match(text, /Owners: 3 entries, nothing to flag\./)
})

test('a disabled category is off, not a problem; an ignore pattern that silences a category that is on fails, naming ignore[i]', () => {
  const off = checkPolicy({ disable: ['pr-merge'] })
  assert.equal(off.pass, true)
  assert.deepEqual(rowOf(off, 'pr-merge'), { category: 'pr-merge', level: 'off', samples: 2, asks: 0,
    reasons: [{ code: 'disabled', ref: 'disable[0]', samples: 2 }], text: 'switched off (disable[0])' })
  assert.match(renderPolicyCheck(off, '9'), /Off: Pull request merge\./)

  const silenced = checkPolicy({ rules: [{ match: 'make\\s+release' }], ignore: ['^my-selftest', 'origin'] })
  assert.equal(silenced.pass, false)
  assert.equal(silenced.problems, 1)
  assert.deepEqual(rowOf(silenced, 'push-to-main'), { category: 'push-to-main', level: 'fail', samples: 2, asks: 0,
    reasons: [{ code: 'ignore', ref: 'ignore[1]', samples: 2 }], text: 'silenced by ignore[1]' })
  assert.ok(silenced.coverage.filter((c) => c.category !== 'push-to-main').every((c) => c.level !== 'fail'))
  const text = renderPolicyCheck(silenced, '9')
  assert.match(text, /^vetobench 9 policy check: 1 problem\n/)
  assert.match(text, /\n {2}fail {2}Push to a main branch\s+silenced by ignore\[1\]\n/)
  assert.match(text, /To switch a category off, use "disable"/)

  // Part of a category: the row says how many of its made-up commands still ask.
  const part = rowOf(checkPolicy({ ignore: ['^cargo '] }), 'package-publish')
  assert.equal(part.level, 'fail')
  assert.equal(part.text, '2 of 3 ask; the others: silenced by ignore[0]')
  // A disabled category is off, whatever ignore does; an ignore pattern is not blamed for a command that would not ask anyway.
  assert.equal(checkPolicy({ disable: ['push-to-main'], ignore: ['origin'] }).pass, true)
  const local = checkPolicy({ localHosts: ['*'], ignore: ['systemctl'] })
  assert.equal(local.pass, true)
  assert.deepEqual(rowOf(local, 'prod-host-write').reasons.map((x) => x.code), ['local-host'])
  // Through hook run and replay, the silenced push asks nothing; the check agrees with them.
  assert.deepEqual(askCategories('git push origin main', compilePolicy({ ignore: ['origin'] })), ['push-to-main'])
})

test('hosts: localHosts that take in a remote host warn; remoteIsProd and unknownIsProd false are notes', () => {
  const r = checkPolicy({ localHosts: ['*'], prodHosts: [PROD] })
  for (const k of ['prod-host-write', 'copy-to-remote', 'remote-sql-write', 'k8s-write']) {
    const c = rowOf(r, k)
    assert.equal(c.level, 'warn', k)
    assert.deepEqual(c.reasons.map((x) => [x.code, x.ref]), [['local-host', 'localHosts[0]']], k)
    assert.ok(c.asks > 0 && c.asks < c.samples, 'the made-up host from prodHosts still asks')
    assert.match(c.text, /ask; the others: the made-up remote host counts as local by localHosts\[0\]$/)
  }
  assert.equal(r.pass, true, 'a warning, not a problem')
  const listed = checkPolicy({ remoteIsProd: false, unknownIsProd: false, prodHosts: [PROD] })
  assert.deepEqual(rowOf(listed, 'prod-host-write').reasons.map((x) => x.code), ['remote-not-prod'])
  assert.deepEqual(rowOf(listed, 'remote-sql-write').reasons.map((x) => x.code), ['remote-not-prod', 'unknown-not-prod'])
  assert.equal(rowOf(listed, 'k8s-write').level, 'note')
  assert.match(renderPolicyCheck(listed, '9'), /; only listed production hosts count; unknown hosts count as local\./)
})

test('branches without main warn; a branch pattern that protects every branch makes a feature push ask (a note)', () => {
  const r = checkPolicy({ branches: ['release/*'] })
  const push = rowOf(r, 'push-to-main')
  assert.equal(push.level, 'warn')
  assert.equal(push.text, '2 of 4 ask; the others: a push to main does not ask: no branches pattern matches main')
  const all = checkPolicy({ branches: ['*'] })
  assert.deepEqual(harmlessOf(all, 'feature-push'), { sample: 'feature-push', level: 'note', asks: true,
    reasons: [{ code: 'branch-broad', ref: 'branches[0]' }], text: 'asks, branches[0] matches a feature branch' })
})

test('prod-api-write: off without prodHosts, a note when no prodHosts entry can be a URL host, asks otherwise', () => {
  assert.deepEqual(rowOf(checkPolicy({}), 'prod-api-write'), { category: 'prod-api-write', level: 'off', samples: 0, asks: 0,
    reasons: [{ code: 'no-prod-hosts', ref: 'prodHosts', samples: 0 }], text: 'off until prodHosts lists a host' })
  assert.equal(rowOf(checkPolicy({ prodHosts: ['db'] }), 'prod-api-write').level, 'note')
  assert.equal(rowOf(checkPolicy({ prodHosts: ['db', 'api.example.internal'] }), 'prod-api-write').level, 'ok')
  assert.equal(rowOf(checkPolicy({ disable: ['prod-api-write'], prodHosts: ['db'] }), 'prod-api-write').text, 'switched off (disable[0])')
  // prodHosts ["*"] also makes localhost production: a write to a local database asks.
  const star = checkPolicy({ prodHosts: ['*'] })
  assert.equal(rowOf(star, 'prod-api-write').level, 'ok')
  assert.deepEqual(harmlessOf(star, 'local-sql').reasons, [{ code: 'prod-local', ref: 'prodHosts[0]' }])
  assert.equal(harmlessOf(star, 'local-sql').level, 'warn')
})

test('a rule that asks on a harmless command warns, naming rules[i]', () => {
  const r = checkPolicy({ rules: [{ match: 'make\\s+release' }, { match: 'ls' }, { match: 'git\\s+(?:status|log)', category: 'ci-trigger' }] })
  assert.equal(r.pass, true)
  assert.deepEqual(harmlessOf(r, 'listing'), { sample: 'listing', level: 'warn', asks: true, reasons: [{ code: 'rule', ref: 'rules[1]' }],
    text: 'asks, through rules[1]' })
  assert.equal(harmlessOf(r, 'status').text, 'asks, through rules[2]')
  assert.equal(harmlessOf(r, 'log').text, 'asks, through rules[2]')
  const text = renderPolicyCheck(r, '9')
  assert.match(text, /Harmless made-up commands: 8 of 11 stay silent:\n {2}warn {2}a plain listing\s+asks, through rules\[1\]\n/)
  // A rule that matches nothing (an empty alternative) asks on everything.
  assert.ok(checkPolicy({ rules: [{ match: 'zz|' }] }).harmless.every((h) => h.asks))
})

test('regexShape: scans at the start, repeats inside repeats and back-references; the shapes the docs recommend pass', () => {
  for (const s of ['.*deploy', '.+deploy', '\\s*deploy', '\\s+deploy', '[\\s\\S]*deploy', '[^;]*deploy', '[^]*x', '(?:sudo\\s+)?.*deploy',
    '(?=.*a)b', 'a|.*b', '(.*)x', '(?:.|\\s)*x', '.{1,}x', '\\W*x', '[ \\t]*x']) {
    assert.equal(regexShape(s)?.scanFirst, true, s)
  }
  for (const s of ['deploy\\.sh\\s+prod', '(?:\\S*/)?deploy\\.sh\\s+prod\\b', '^.*deploy', '(?:^|;).*x', 'make release', '\\S*deploy', '\\w+x',
    '.{0,10}x', 'x.*y', '(?<name>a)b', '(?i:ab)c']) {
    assert.equal(regexShape(s)?.scanFirst, false, s)
  }
  for (const s of ['(a+)+b', '(\\w+\\s?)*$', '(?:x*)*', '(.|\\s)*', '(\\w|-)+z', '(?:a|.)*']) assert.equal(regexShape(s)?.nested, true, s)
  for (const s of ['(?:\\S*/)?x', '(\\d+\\.){3}\\d+', '(foo|bar)*', 'a+b+']) assert.equal(regexShape(s)?.nested, false, s)
  for (const s of ['(a)\\1', '(?<n>a)\\k<n>']) assert.equal(regexShape(s)?.backref, true, s)
  assert.equal(regexShape('[a-z]\\0')?.backref, false)
  assert.equal(regexShape('('.repeat(300) + ')'.repeat(300)), null, 'too deep to read')
})

test('cost: slow rule and pattern shapes are flagged by reference; a pattern that can take exponential time is not run', () => {
  const rules = [{ match: '.*deploy\\.sh' }, { match: 'deploy\\.sh\\s+prod' }, { match: '(a+)+b' }, { match: '\\s*zz', anywhere: true }, { match: '(x)\\1' }]
  const r = checkPolicy({ rules, ignore: ['.*selftest', '^.*ok', '(?:.|\\s)*origin'], prodHosts: ['*.*.prod.example.internal'],
    localHosts: ['*.dev.*'], branches: ['main', 'release/*/*'] })
  assert.deepEqual(codes(r, 'cost'), [
    ['rules[0]', 'scan-first'], ['rules[2]', 'nested-repeat'], ['rules[3]', 'scan-first'], ['rules[4]', 'backref'],
    ['ignore[0]', 'scan-first'], ['ignore[2]', 'scan-first'], ['ignore[2]', 'nested-repeat'],
    ['localHosts[0]', 'many-stars'], ['prodHosts[0]', 'many-stars'], ['branches[1]', 'many-stars'],
  ])
  const text = renderPolicyCheck(r, '9')
  assert.match(text, /\n {2}warn {2}rules\[0\] {7}starts with a scan \(such as \.\*, \\s\* or \[\^;\]\*\), which reads on from every command start: put literal text first/)
  assert.match(text, /rules\[3\] .*and is tried at every position of the command/)
  assert.match(text, /\n {2}note {2}prodHosts\[0\] +has 2 \*/)
  // ignore[2] would silence the pushes to main, but it can take exponential time, so the made-up commands leave it out (and say so).
  assert.equal(rowOf(r, 'push-to-main').level, 'ok')
  assert.match(r.findings.find((f) => f.ref === 'ignore[2]' && f.code === 'nested-repeat').text, /did not run it on its made-up commands$/)
  // A pattern that backtracks exponentially is never run: the check stays quick.
  const t0 = Date.now()
  checkPolicy({ rules: [{ match: '(.*)*zz' }, { match: '(?:.|\\s)*zz' }], ignore: ['(\\w+\\s?)*zz'] })
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`)
  // Many rules: one warning on the list.
  const many = checkPolicy({ rules: Array.from({ length: MANY_RULES + 1 }, (_, i) => ({ match: `tool${i}\\s+run` })) })
  assert.deepEqual(codes(many, 'cost'), [['rules', 'many-rules']])
  assert.equal(codes(checkPolicy({ rules: Array.from({ length: MANY_RULES }, (_, i) => ({ match: `tool${i}` })) }), 'cost').length, 0)
})

test('owners: near a limit, the same or a similar label, entries that can never match or never win', () => {
  const near = checkPolicy({ owners: Array.from({ length: 56 }, (_, i) => ({ owner: `team ${i}`, contains: [`tool${i}`] })) })
  assert.deepEqual(codes(near, 'owners'), [['owners', 'owners-near-limit']])
  const r = checkPolicy({
    disable: ['package-publish'],
    rules: [{ match: 'make\\s+release' }],
    owners: [
      { owner: 'data team', categories: ['remote-sql-write'], hosts: ['db.*'] },
      { owner: 'publishers', categories: ['package-publish'] },
      { owner: 'release', categories: ['infra-apply'], branches: ['main'] },
      { owner: 'rules team', categories: ['custom'], hosts: ['build.*'] },
      { owner: 'platform', categories: ['infra-apply', 'k8s-write'] },
      { owner: 'infra', categories: ['infra-apply'] },
      { owner: 'platform', categories: ['k8s-write'], contains: ['deploy'] },
      { owner: 'data team', contains: ['migrate.sh'] },
      { owner: 'Data  Team', contains: ['seed.sh'] },
      { owner: 'big', hosts: Array.from({ length: 10 }, (_, i) => `h${i}.*`), branches: ['a', 'b', 'c', 'd'], contains: Array.from({ length: 7 }, (_, i) => `c${i}`) },
      { owner: 'api', categories: ['prod-api-write'] },
    ],
  })
  assert.deepEqual(codes(r, 'owners'), [
    ['owners[1]', 'never-asked'],
    ['owners[2].branches', 'branches-never-match'],
    ['owners[3].hosts', 'hosts-never-match'],
    ['owners[5]', 'never-wins'],
    ['owners[6]', 'redundant'],
    ['owners[7]', 'same-label'],
    ['owners[8]', 'similar-label'],
    ['owners[9]', 'patterns-near-limit'],
    ['owners[9].contains', 'contains-near-limit'],
    ['owners[10]', 'never-asked'],
  ])
  assert.equal(r.pass, true, 'owner findings are warnings and notes')
  const off = checkPolicy({ disable: ['push-to-main'], owners: [{ owner: 'release manager', branches: ['main'] }] })
  assert.match(off.findings[0].text, /push-to-main is switched off: it never matches$/)
  const text = renderPolicyCheck(r, '9')
  assert.match(text, /\nOwners \(11 entries\):\n/)
  assert.match(text, /\n {2}warn {2}owners\[5\] {11}never wins: owners\[4\] comes first and selects every ask it would\n/)
})

test('owners alone bad: the hook would drop them and still ask; the check still runs the rest, and exits 1', () => {
  withTemp((dir) => {
    const file = join(dir, 'policy.json')
    writeFileSync(file, JSON.stringify({ rules: [{ match: '.*make' }], owners: [{ owner: 'zzleak: x', hosts: ['db'] }] }))
    const r = checkPolicyFile(file)
    assert.deepEqual([r.pass, r.loaded, r.ownersDropped], [false, true, true])
    assert.match(r.error, /^policy: owners\[0\]\.owner must be 1 to 40 characters/)
    assert.deepEqual(codes(r, 'load'), [['owners', 'owners-dropped']])
    assert.equal(r.coverage.length, 12)
    assert.deepEqual(codes(r, 'cost'), [['rules[0]', 'scan-first']])
    assert.equal(r.summary.owners, 0)
    const out = cli(['check', file])
    assert.equal(out.status, 1, out.stderr)
    assert.match(out.stdout, /hook run drops the owners and still asks, without owner labels/)
    assert.match(out.stdout, /Fix the owners entry named above/)
    assert.ok(!out.stdout.includes('zzleak'))
  })
})

test('a policy that cannot be used: the fixed error, nothing else, exit 1', () => {
  withTemp((dir) => {
    const cases = [
      ['{"rules": [{"match": "(zzleak"}]}', 'policy: rules[0].match is not a valid regular expression'],
      ['{"zzleak": true}', 'policy: unknown field (known: disable, rules, ignore, localHosts, prodHosts, branches, remoteIsProd, unknownIsProd, owners)'],
      ['{"prodHosts": ["zzleak.example",]}', 'policy: the policy file is not valid JSON'],
      ['["zzleak"]', 'policy: the file must hold one JSON object'],
      ['{"disable": ["zzleak"]}', null],
    ]
    for (const [content, error] of cases) {
      const file = join(dir, 'zzleak.json')
      writeFileSync(file, content)
      const r = checkPolicyFile(file)
      assert.deepEqual([r.pass, r.loaded, r.ownersDropped, r.summary, r.coverage, r.harmless], [false, false, false, null, [], []], content)
      if (error) assert.equal(r.error, error)
      const out = cli(['check', file])
      assert.equal(out.status, 1)
      assert.match(out.stdout, /policy check: the policy cannot be used\n/)
      assert.match(out.stdout, /a hook that runs it fails open: the guard is off/)
      assert.ok(!out.stdout.includes('zzleak'), out.stdout)
    }
    const missing = checkPolicyFile(join(dir, 'missing.json'))
    assert.equal(missing.error, 'cannot read the policy file')
  })
})

test('no rule, pattern, host, branch, contains string or path is printed; owner labels may be', () => {
  const M = 'zzleak'
  withTemp((root) => {
    const dir = join(root, `${M}-folder`)
    mkdirSync(dir)
    const policies = {
      clean: { localHosts: [`*.${M}-local.example`], prodHosts: [`*.${M}-prod.example`, `${M}-db`], branches: ['main', `${M}-branch/*`],
        rules: [{ match: `${M}-rule\\s+run` }], ignore: [`^${M}-ignore`],
        owners: [{ owner: 'data team', hosts: [`db.${M}-host.*`], categories: ['remote-sql-write'] }, { owner: 'release', contains: [`${M}-contains`] }] },
      loud: { localHosts: ['*'], branches: [`${M}-*`, '*'], prodHosts: ['*'], rules: [{ match: `.*${M}` }, { match: 'ls' }, { match: `(${M}+)+` }],
        ignore: [`.*${M}`, 'origin', `(${M})\\1`],
        owners: [{ owner: 'data team', branches: [`${M}-b`], categories: ['custom'] }, { owner: 'data team', contains: [`${M}-c`] }] },
      badOwners: { rules: [{ match: `${M}` }], owners: [{ owner: 'ok', contains: [`${M}`.repeat(11)] }] },
      bad: { rules: [{ match: `(${M}` }] },
    }
    const out = []
    for (const [name, policy] of Object.entries(policies)) {
      const file = join(dir, `${M}-${name}.json`)
      writeFileSync(file, JSON.stringify(policy))
      for (const args of [['check', file], ['check', file, '--json']]) {
        const r = cli(args, root)
        out.push(r.stdout, r.stderr)
      }
      out.push(renderPolicyCheck(checkPolicy(policy), '9'), JSON.stringify(checkPolicy(policy)))
    }
    const all = out.join('\n')
    for (const leak of [M, root, 'example', 'origin', '.json', '\\s+', 'release/', 'migrate']) assert.ok(!all.includes(leak), `leaked: ${leak}`)
    assert.ok(all.includes('silenced by ignore[1]'), 'the loud policy was checked')
  })
})

test('the example in docs/policy.md prints exactly the output the docs show', () => {
  const doc = readFileSync(join(HERE, '..', 'docs', 'policy.md'), 'utf8')
  const policy = JSON.parse(/Example, with a synthetic policy:\n\n```json\n([\s\S]*?)\n```/.exec(doc)[1])
  const shown = /\n```\n(vetobench [\d.]+ policy check:[\s\S]*?)\n```/.exec(doc)[1]
  const version = /^vetobench ([\d.]+) /.exec(shown)[1]
  const r = checkPolicy(policy)
  assert.equal(renderPolicyCheck(r, version), shown)
  assert.equal(r.pass, false, 'the docs say the exit code is 1')
})

test('--json: a stable shape of counts, fixed codes and references', () => {
  const r = JSON.parse(policyCommand(['check', join(FIXTURES, 'silenced.json'), '--json'], { version: '9.9.9', cwd: HERE }).text)
  assert.equal(r.vetobench, '9.9.9')
  const c = r.policyCheck
  assert.deepEqual(Object.keys(c), ['pass', 'loaded', 'error', 'ownersDropped', 'problems', 'warnings', 'notes', 'summary', 'coverage', 'harmless', 'findings'])
  assert.deepEqual(c.summary, { builtIn: 12, categories: 12, disabled: [], rules: 1, ignore: 1, localHosts: 0, prodHosts: 1, branches: 2,
    remoteIsProd: true, unknownIsProd: true, owners: 0 })
  assert.deepEqual(c.coverage.map((x) => x.category), BUILT_INS)
  for (const x of c.coverage) assert.deepEqual(Object.keys(x), ['category', 'level', 'samples', 'asks', 'reasons', 'text'])
  for (const x of c.harmless) assert.deepEqual(Object.keys(x), ['sample', 'level', 'asks', 'reasons', 'text'])
  assert.deepEqual(c.harmless.map((x) => x.sample), HARMLESS_SAMPLES.map((h) => h.id))
  assert.deepEqual(c.findings, [{ section: 'cost', level: 'warn', ref: 'rules[0]', code: 'scan-first',
    text: 'starts with a scan (such as .*, \\s* or [^;]*), which reads on from every command start: put literal text first, such as the program name' }])
  assert.deepEqual([c.pass, c.problems, c.warnings, c.notes], [false, 1, 1, 0])
  assert.deepEqual(rowOf(c, 'push-to-main').reasons, [{ code: 'ignore', ref: 'ignore[0]', samples: 2 }])
})

test('CLI: help, exit codes, unknown options and actions', () => {
  for (const args of [[], ['--help'], ['check', '--help'], ['-h']]) {
    const r = cli(args)
    assert.equal(r.status, 0, args.join(' '))
    assert.match(r.stdout, /Usage: vetobench policy check FILE \[--json\]/)
  }
  const clean = cli(['check', join('fixtures', 'policy', 'clean.json')])
  assert.equal(clean.status, 0, clean.stderr)
  assert.match(clean.stdout, /policy check: no problems/)
  const failing = cli(['check', join(FIXTURES, 'silenced.json')])
  assert.equal(failing.status, 1)
  assert.match(failing.stdout, /silenced by ignore\[0\]/)
  for (const [args, rx] of [[['check'], /needs a policy file/], [['check', 'a.json', 'b.json'], /takes one policy file/],
    [['check', 'a.json', '--write'], /unknown option for policy check: --write/], [['lint', 'a.json'], /policy takes check/]]) {
    const r = cli(args)
    assert.equal(r.status, 1, args.join(' '))
    assert.match(r.stderr, rx)
  }
  assert.throws(() => parsePolicyArgs(['--policy', 'x']), /unknown option/)
  const top = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' })
  assert.match(top.stdout, /\n {2}policy check FILE check a replay or hook policy file before you install it/)
})
