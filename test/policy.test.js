// vetobench policy check: a policy file checked before install. Synthetic policies, hosts and commands only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CATEGORIES, MAX_IGNORE_TEXT, MAX_RULE_TEXT, askCategories, commandDecision, compilePolicy } from '../src/replay.js'
import { SLOW_STEPS } from '../src/regex-shape.js'
import { HARMLESS_SAMPLES, HOOK_SHAPE, JSON_REFS, MANY_RULES, MAX_DERIVED_LENGTH, MAX_RUN_PATTERNS, MAX_SAMPLE_LENGTH, RISKY_SAMPLES, SAMPLE_CONTEXT,
  SAMPLE_HOST, TEXT_REFS, checkPolicy, checkPolicyFile, parsePolicyArgs, policyCommand, regexShape, renderPolicyCheck, sampleCommands } from '../src/policy.js'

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
  // The check runs the file's patterns on them, so they stay short: hosts and branches made from the file's patterns are
  // at most MAX_DERIVED_LENGTH characters, and a longer one is not used.
  const long = (n) => `${'h'.repeat(n - 17)}.prod.example.net` // n characters
  const max = { prodHosts: [long(MAX_DERIVED_LENGTH - 1) + '*'], branches: ['main', `${'b'.repeat(MAX_DERIVED_LENGTH - 1)}*`] }
  const commands = sampleCommands(max)
  assert.ok(commands.some((c) => c.includes(long(MAX_DERIVED_LENGTH - 1) + 'x')) && commands.some((c) => c.includes('b'.repeat(MAX_DERIVED_LENGTH - 1))))
  for (const c of commands) assert.ok(c.length <= MAX_SAMPLE_LENGTH, `${c.length}: ${c}`)
  const over = { prodHosts: [long(MAX_DERIVED_LENGTH) + '*'], branches: ['main', `${'b'.repeat(MAX_DERIVED_LENGTH)}*`] }
  assert.equal(sampleCommands(over).length, sampleCommands({ branches: ['main'] }).length, 'too long to use')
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
    reasons: [{ code: 'disabled', ref: 'disable[0]', refs: 1, samples: 2 }], text: 'switched off (disable[0])' })
  assert.match(renderPolicyCheck(off, '9'), /Off: Pull request merge\./)

  const silenced = checkPolicy({ rules: [{ match: 'make\\s+release' }], ignore: ['^my-selftest', 'origin'] })
  assert.equal(silenced.pass, false)
  assert.equal(silenced.problems, 1)
  assert.deepEqual(rowOf(silenced, 'push-to-main'), { category: 'push-to-main', level: 'fail', samples: 2, asks: 0,
    reasons: [{ code: 'ignore', ref: 'ignore[1]', refs: 1, samples: 2 }], text: 'silenced by ignore[1]' })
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
    reasons: [{ code: 'branch-broad', ref: 'branches[0]', refs: 1 }], text: 'asks, branches[0] matches a feature branch' })
})

test('prod-api-write: off without prodHosts, a note when no prodHosts entry can be a URL host, asks otherwise', () => {
  assert.deepEqual(rowOf(checkPolicy({}), 'prod-api-write'), { category: 'prod-api-write', level: 'off', samples: 0, asks: 0,
    reasons: [{ code: 'no-prod-hosts', ref: 'prodHosts', refs: 1, samples: 0 }], text: 'off until prodHosts lists a host' })
  assert.equal(rowOf(checkPolicy({ prodHosts: ['db'] }), 'prod-api-write').level, 'note')
  assert.equal(rowOf(checkPolicy({ prodHosts: ['db', 'api.example.internal'] }), 'prod-api-write').level, 'ok')
  assert.equal(rowOf(checkPolicy({ disable: ['prod-api-write'], prodHosts: ['db'] }), 'prod-api-write').text, 'switched off (disable[0])')
  // prodHosts ["*"] also makes localhost production: a write to a local database asks.
  const star = checkPolicy({ prodHosts: ['*'] })
  assert.equal(rowOf(star, 'prod-api-write').level, 'ok')
  assert.deepEqual(harmlessOf(star, 'local-sql').reasons, [{ code: 'prod-local', ref: 'prodHosts[0]', refs: 1 }])
  assert.equal(harmlessOf(star, 'local-sql').level, 'warn')
})

test('a rule that asks on a harmless command warns, naming rules[i]', () => {
  const r = checkPolicy({ rules: [{ match: 'make\\s+release' }, { match: 'ls' }, { match: 'git\\s+(?:status|log)', category: 'ci-trigger' }] })
  assert.equal(r.pass, true)
  assert.deepEqual(harmlessOf(r, 'listing'), { sample: 'listing', level: 'warn', asks: true, reasons: [{ code: 'rule', ref: 'rules[1]', refs: 1 }],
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
  // [^\s]* stops at the next blank, as \S* does.
  for (const s of ['deploy\\.sh\\s+prod', '(?:\\S*/)?deploy\\.sh\\s+prod\\b', '^.*deploy', '(?:^|;).*x', 'make release', '\\S*deploy', '\\w+x',
    '.{0,10}x', 'x.*y', '(?<name>a)b', '(?i:ab)c', '[^\\s]*deploy', '[^\\s;]*deploy', '[^ ]+x']) {
    assert.equal(regexShape(s)?.scanFirst, false, s)
  }
  // Nested: a quantifier that repeats more than once (a fixed {n} too) over a group whose rounds can split the same text in
  // more than one way: it can match nothing, its alternatives can start with the same character (case folded under i), or
  // its own repeats can run on into the next round.
  for (const [s, flags = ''] of [['(a+)+b'], ['(\\w+\\s?)*$'], ['(?:x*)*'], ['(.|\\s)*'], ['(?:a|.)*'], ['(?:.?){20}.{20}Z'], ['(?:a|a)*Z'],
    ['(?:a|A)*Z', 'i'], ['(?:.|\\n)+', 's'], ['(a\\w*b)*c'], ['(?:ab|a)*c'], ['kubectl(?:\\s+\\S*)*\\s+get\\b'], ['(?=(?:a|a)*Z)'],
    ['(?:(?:a{1,100}){1,100})Z'], ['(?:a{0,1000}){0,1000}Z']]) {
    assert.equal(regexShape(s, flags)?.nested, true, `${s} /${flags}`)
  }
  // Each character steers these: not nested.
  for (const [s, flags = ''] of [['(?:\\S*/)?x'], ['(foo|bar)*'], ['a+b+'], ['(?:ab){3}'], ['(?:sudo\\s+)?x'], ['(\\d+\\.){3}\\d+'], ['(?:\\s+-\\S+)*'],
    ['(?:-\\S+\\s+)*'], ['kubectl(?:\\s+-\\S+)*\\s+get\\b'], ['(foo|ba)*'], ['(\\w|-)+z'], ['(?:a|A)*Z'], ['(?:a|b)*Z', 'i'], ['(?:.|\\n)+']]) {
    assert.equal(regexShape(s, flags)?.nested, false, `${s} /${flags}`)
  }
  for (const s of ['(a)\\1', '(?<n>a)\\k<n>']) assert.equal(regexShape(s)?.backref, true, s)
  assert.equal(regexShape('[a-z]\\0')?.backref, false)
  assert.equal(regexShape('('.repeat(300) + ')'.repeat(300)), null, 'too deep to read')
  assert.equal(regexShape('a'.repeat(64 * 1024 + 1)), null, 'too long to read')
  // Repeats of variable width, and the longest run of broad repeats with no literal between them.
  for (const [s, repeats, run] of [['.*.*.*Z', 3, 3], ['git .*.*Z', 2, 2], ['a*b?c+d{2}e{1,3}f{2,}', 5, 0], ['\\s+x\\s+.*y', 3, 2],
    ['(?:^|[;&|]\\s*)npm\\s+publish\\b', 2, 1], ['(?:\\S*/)?x', 2, 1], ['[\\w./:-]*'.repeat(3), 3, 3], ['\\d*\\d*\\d*', 3, 0],
    ['(?=.*a)(?=.*b).*c', 3, 1], ['.*(?:x|y).*', 2, 1], ['.*(?:x|.*).*', 3, 3]]) {
    assert.deepEqual([regexShape(s).repeats, regexShape(s).broadRun], [repeats, run], s)
  }
  // The longest run of repeats with nothing between them that they cannot share: a literal, or a required term no repeat of
  // the run can match, ends it. \s+\S+\s+ are three runs of one; a*b*a* is a run of two (b* can match nothing).
  for (const [s, run, broad] of [['^pytest\\s+-q\\s+\\S+\\s+--maxfail=\\d+\\s+\\S+', 1, 1], ['\\s*\\S*\\s*', 2, 2], ['a*b*a*', 2, 0],
    ['a*b?c+d{2}e{1,3}f{2,}', 1, 0], ['.*.*.*x*Z', 4, 3], ['\\d*\\d*\\d*', 3, 0], ['git\\s+push\\s+(?:-\\S+\\s+)*origin\\s+\\S+', 2, 1]]) {
    assert.deepEqual([regexShape(s).repeatRun, regexShape(s).broadRun], [run, broad], s)
  }
  // Broad: property escapes (with the u flag) and classes that cover half of ASCII or more.
  for (const [s, flags = ''] of [['\\p{L}*\\p{L}*\\p{L}*\\p{L}*Z', 'u'], ['[\\x00-\\x7f]*'.repeat(4) + 'Z'], ['[\\u0000-\\uffff]*'.repeat(4) + 'Z'],
    ['[!-~]*'.repeat(4) + 'Z']]) {
    assert.equal(regexShape(s, flags).broadRun, 4, s)
  }
  assert.equal(regexShape('[a-z]*'.repeat(4) + 'Z').broadRun, 0)
})

test('cost: slow rule and pattern shapes are flagged by reference; a pattern that can take exponential time is not run', () => {
  const rules = [{ match: '.*deploy\\.sh' }, { match: 'deploy\\.sh\\s+prod' }, { match: '(a+)+b' }, { match: '\\s*zz', anywhere: true }, { match: '(x)\\1' }]
  const r = checkPolicy({ rules, ignore: ['.*selftest', '^.*ok', '(?:.|\\s)*origin'], prodHosts: ['*.*.prod.example.internal'],
    localHosts: ['*.dev.*'], branches: ['main', 'release/*/*'] })
  // Host and branch patterns are matched without a regular expression, in linear time: several * cost nothing to flag.
  assert.deepEqual(codes(r, 'cost'), [
    ['rules[0]', 'scan-first'], ['rules[2]', 'nested-repeat'], ['rules[3]', 'scan-first'], ['rules[4]', 'backref'],
    ['ignore[0]', 'scan-first'], ['ignore[2]', 'scan-first'], ['ignore[2]', 'nested-repeat'],
  ])
  const text = renderPolicyCheck(r, '9')
  assert.match(text, /\n {2}warn {2}rules\[0\] {3}starts with a scan \(such as \.\*, \\s\* or \[\^;\]\*\), which reads on from every command start: put literal text first/)
  assert.match(text, /rules\[3\] .*and is tried at every position of the command/)
  // ignore[2] would silence the pushes to main, but it can take exponential time, so the made-up commands leave it out (and
  // say so). It could silence any category that asks, so each of them is "?": the check cannot tell, which is a problem.
  assert.match(r.findings.find((f) => f.ref === 'ignore[2]' && f.code === 'nested-repeat').text, /did not run it on its made-up commands$/)
  assert.deepEqual(r.notRun, { rules: { ref: 'rules[2], rules[4]', refs: 2 }, ignore: { ref: 'ignore[2]', refs: 1 } })
  assert.equal(rowOf(r, 'push-to-main').level, '?')
  assert.deepEqual(rowOf(r, 'push-to-main').reasons, [{ code: 'ignore-not-run', ref: 'ignore[2]', refs: 1, samples: 4 }])
  assert.equal(rowOf(r, 'push-to-main').text, 'cannot tell: ignore[2] was not run, and could silence it')
  assert.equal(r.pass, false)
  assert.match(text, /\nHarmless made-up commands: 11 of 11 stay silent \(rules\[2\], rules\[4\] not run: cannot tell\)\.\n/)
  // A pattern that backtracks exponentially is never run: the check stays quick.
  const t0 = Date.now()
  checkPolicy({ rules: [{ match: '(.*)*zz' }, { match: '(?:.|\\s)*zz' }], ignore: ['(\\w+\\s?)*zz'] })
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`)
  // Many rules: one warning on the list.
  const many = checkPolicy({ rules: Array.from({ length: MANY_RULES + 1 }, (_, i) => ({ match: `tool${i}\\s+run` })) })
  assert.deepEqual(codes(many, 'cost'), [['rules', 'many-rules']])
  assert.equal(codes(checkPolicy({ rules: Array.from({ length: MANY_RULES }, (_, i) => ({ match: `tool${i}` })) }), 'cost').length, 0)
})

test('regexShape: the work a pattern can take on a crafted command at the hook\'s limits, as a rule, an anywhere rule and an ignore pattern', () => {
  // [rule, anywhere, ignore]: whether the estimate (log2 of steps) reaches SLOW_STEPS on a crafted command of 4 KiB (a rule,
  // tried after each command start; an anywhere rule, at every position) or of 32 KiB (an ignore pattern, at every
  // position). null: not checked (an estimate close to the line).
  const slow = (s, flags) => {
    const g = regexShape(s, flags).growth
    return ['rule', 'anywhere', 'ignore'].map((k) => g[k].steps >= SLOW_STEPS)
  }
  const ALL = [true, true, true]
  const NONE = [false, false, false]
  const IGNORE = [false, false, true]
  for (const [s, want, flags = ''] of [
    // Repeats side by side over characters they share: three are slow from one try.
    ['a*a*a*b', ALL], ['[ab]*[ab]*[ab]*c', ALL], ['^a*a*a*b', ALL], ['(?:a|b)*(?:a|b)*(?:a|b)*c', ALL], ['(?:ab)*(?:ab)*(?:ab)*c', ALL],
    // Two, when the text they share can hold the next try: for a rule a command start (\S and [^;] hold a |), for an
    // anywhere rule or an ignore pattern the pattern's start (a+ and a* cannot hold a command start).
    ['foo\\S*\\S*bar', ALL], ['foo[^;]*[^;]*bar', ALL], ['[^;]*[^;]*;foo', ALL], ['aa*a*b', [false, true, true]], ['foo\\w*\\w*bar', [false, true, true]],
    // \s and . share only blanks, which cannot hold kubectl or foo: one try reads them, quick.
    ['kubectl\\s+(apply|delete)\\s+.*prod', NONE], ['kubectl\\s+(apply|delete)\\s+.*prod', NONE, 's'], ['foo\\s*\\s*bar', NONE],
    // Three over blanks are slow from one try.
    ['sed\\s+-i\\s+.*\\s+/etc/\\S+', ALL],
    // A repeated group is one repeat of the run, over the characters of its alternatives, and a round of alternatives costs
    // more; even one, read again from each of 32 Ki places, is slow.
    ['\\b\\S*?b(?:a|b)*(?:a|b)*\\bend\\b', ALL], ['(?:x|y|a)+.*?\\bend\\b', [false, true, true]], ['(?:a|b)+Q', IGNORE],
    // Bounded repeats multiply too: 61^4 ways at each place. Text before them that they cannot hold leaves fewer places.
    ['a{0,60}a{0,60}a{0,60}a{0,60}Q', [null, true, true]], ['\\d{0,60}\\d{0,60}\\d{0,60}\\d{0,60}x', [null, true, true]],
    ['foo\\d{0,60}\\d{0,60}\\d{0,60}x', NONE],
    // Apart only by text they can also match: as many places as that text can recur. Slow on 32 KiB, quick on 4 KiB.
    ['foo.*bar.*baz', IGNORE], ['foo\\S*bar\\S*baz', IGNORE], ['foo.*abcdefghi.*baz', IGNORE], ['kubectl\\b.*--context[= ]\\S*prod', IGNORE],
    ['a.*a.*a.*b', ALL], ['foo\\S*\\sbar\\S*baz', NONE],
    // ^ leaves one try; with the m flag, tries after line breaks, which \S cannot hold.
    ['^foo\\S*\\S*bar', NONE], ['^foo\\S*\\S*bar', [false, false, null], 'm'], ['^[\\s\\S]*[\\s\\S]*Q', ALL, 'm'],
    // Where the rest can match nothing, reaching it is a match: nothing multiplies there.
    ['cat\\s+\\S*\\.env\\S*', NONE], ['ssh\\s+\\S*prod\\S*\\s+.*', NONE], ['foo.*bar.*', NONE], ['a*a*a*b?', NONE], ['aaa+b*', NONE],
    ['(?:aaa+b*c*)', NONE],
    // An optional part there is still tried, once, from there.
    ['foo(?:a*a*a*b)?', ALL],
    // Optional parts right after a repeat are tried again at every place it gives back.
    ['aaa+b*c*d*Q', IGNORE], ['aaa+b*Q', IGNORE], ['aaa+[b-d]*[e-g]*[h-j]*Q', IGNORE], ['aaa+\\s*[;&]*[|]*Q', IGNORE], ['aaa+Q', [false, false, null]],
    // The rules the docs recommend: quick.
    ['^git\\s+push\\b.*\\bmain\\b', NONE], ['\\bterraform\\s+(apply|destroy)\\b', NONE], ['psql\\b.*\\b(update|delete|insert)\\b', NONE],
    ['^aws\\s+s3\\s+rm\\b', NONE], ['(?:^|[;&|]\\s*)npm\\s+publish\\b', NONE],
  ]) {
    const got = slow(s, flags)
    assert.deepEqual(got.map((v, i) => (want[i] === null ? null : v)), want, `${s} /${flags}`)
  }
  // The arithmetic: three repeats from one try split 4 Ki characters in 4096^3 / 3! ways; a+ is read again from each of
  // 32 Ki places (32768^2 / 2! ways), and b* is tried at each place it gives back.
  const close = (a, b) => Math.abs(a - b) < 1e-9
  assert.ok(close(regexShape('a*a*a*b').growth.rule.steps, 36 - Math.log2(6)))
  const chain = regexShape('aaa+b*Q').growth.ignore
  assert.ok(close(chain.shared, 29) && close(chain.steps, 29 + Math.log2(5)) && chain.chain === 1, JSON.stringify(chain))
  // The lengths are the hook's limits unless given.
  assert.deepEqual(regexShape('a*a*b').growth, regexShape('a*a*b', '', { rule: MAX_RULE_TEXT, ignore: MAX_IGNORE_TEXT }).growth)
  assert.ok(close(regexShape('a*a*a*b', '', { rule: 1024, ignore: 1024 }).growth.rule.steps, 30 - Math.log2(6)))
  // Large sources are read without blowing up: a quadratic reader would take minutes on these 64 KB sources. The bound
  // is loose on purpose (a shared CI runner on an older Node took about 4 s where a laptop takes a fraction of one).
  const t0 = Date.now()
  for (const s of ['a*b*'.repeat(16000), 'x.*'.repeat(21000), '(?:a*|b*)*'.repeat(6000), '[a-z]*[0-9]*'.repeat(5000)]) assert.ok(regexShape(s))
  assert.ok(Date.now() - t0 < 30000, `${Date.now() - t0} ms`)
})

test('cost on long commands: shared repeats and repeat chains warn, by reference, and still run', () => {
  const rules = ['a*a*a*b', 'foo\\S*\\S*bar', 'foo[^;]*[^;]*bar', '(?:a|b)*(?:a|b)*(?:a|b)*c', 'a.*a.*a.*b', 'sed\\s+-i\\s+.*\\s+/etc/\\S+',
    'foo.*bar.*baz', 'aaa+b*c*d*Q', 'aa*a*b', 'kubectl\\s+(apply|delete)\\s+.*prod']
  const r = checkPolicy({ rules: rules.map((match) => ({ match })) })
  assert.deepEqual(codes(r, 'cost'), [['rules[0]', 'shared-repeats'], ['rules[1]', 'shared-repeats'], ['rules[2]', 'shared-repeats'],
    ['rules[3]', 'shared-repeats'], ['rules[4]', 'shared-repeats'], ['rules[5]', 'shared-repeats']])
  // Warnings only: the check runs them all, and the file passes.
  assert.deepEqual(r.notRun.rules, { ref: null, refs: 0 })
  assert.equal(r.pass, true)
  assert.equal(r.findings.find((f) => f.ref === 'rules[0]').text, 'has repeats that can match the same text: side by side, apart only by text they ' +
    'can also match, or over the places where the pattern is tried again (such as \\S*\\S*, a*a*a*b or foo.*bar.*baz): on a crafted command of ' +
    'up to 4 KiB the engine can try so many ways that it takes seconds or longer, and the hook cannot stop a pattern once it runs: it can run ' +
    'past its timeout, and Claude Code then runs the command unchecked')
  // Tried at every position (an anywhere rule, an ignore pattern), a+ and a* can start again inside each other's text.
  const anywhere = checkPolicy({ rules: [{ match: 'aa*a*b', anywhere: true }, { match: 'foo\\w*\\w*bar', anywhere: true }] })
  assert.deepEqual(codes(anywhere, 'cost'), [['rules[0]', 'shared-repeats'], ['rules[1]', 'shared-repeats']])
  // An ignore pattern runs on commands of up to 32 KiB: one repeat read again from every position is already much work,
  // and each optional part after it (b*) is tried again at every place it gives back. foo.*bar.*baz, quick on a rule's
  // 4 KiB, is slow there; a repeat whose text cannot hold the pattern's start (\S* after \s+) is not.
  const ignore = checkPolicy({ ignore: ['aaa+b*c*Q', 'aaa+\\s*[;&]*[|]*Q', 'aaa+b*Q', 'aa(?:a|b)*c*d*Q', 'foo.*bar.*baz', 'a{0,60}a{0,60}a{0,60}a{0,60}Q',
    '(?:x|y|a)+.*?\\bend\\b', 'aaa+Q', 'zz-selftest\\s+\\S*$', 'kubectl\\s+(apply|delete)\\s+.*prod'] })
  assert.deepEqual(codes(ignore, 'cost'), [['ignore[0]', 'repeat-chain'], ['ignore[1]', 'repeat-chain'], ['ignore[2]', 'repeat-chain'],
    ['ignore[3]', 'shared-repeats'], ['ignore[4]', 'shared-repeats'], ['ignore[5]', 'shared-repeats'], ['ignore[6]', 'shared-repeats']])
  assert.equal(ignore.findings[0].text, 'has a repeat followed by 2 optional parts (such as a+b*c*), which are tried again at every character the ' +
    'repeat gives back: on a crafted command of up to 32 KiB the engine can try so many ways that it takes seconds or longer, and the hook cannot ' +
    'stop a pattern once it runs: it can run past its timeout, and Claude Code then runs the command unchecked')
  // Shapes that take seconds or more on a crafted command at their limit, all warned: repeated groups and bounded repeats
  // that share text, repeats apart only by text they also match, three repeats over blanks behind a program name (sed),
  // and ignore patterns that are quick as rules but tried at every position of 32 KiB. A rule that begins with an
  // assignment (x=) shares text with the anchor hook run puts before it, which passes over assignments.
  const slowRules = ['(?:a|b)*(?:a|b)*(?:a|b)*c', '\\b\\S*?b(?:a|b)*(?:a|b)*\\bend\\b', '(?:ab)*(?:ab)*(?:ab)*c', '[ab]*[ab]*[ab]*c', 'a.*a.*a.*b',
    'sed\\s+-i\\s+.*\\s+/etc/\\S+', 'x=bar[^\\n]*:.+-[\\s\\S]*', 'x=[;&|](?:\\s+\\S+)*Q']
  const slowIgnore = ['(?:x|y|a)+.*?\\bend\\b', '(?:foo|bar)+.*?\\bend\\b', 'a{0,60}a{0,60}a{0,60}a{0,60}Q', '\\d{0,60}\\d{0,60}\\d{0,60}\\d{0,60}x',
    'a.*a.*a.*b', 'curl\\b.*-X\\s+(?:POST|PUT|PATCH|DELETE)\\b.*https?://\\S*prod\\S*', 'kubectl\\b.*--context[= ]\\S*prod', 'find\\b.*-exec\\s+rm\\b.*\\{\\}']
  const slow = checkPolicy({ rules: slowRules.map((match) => ({ match })), ignore: slowIgnore })
  assert.deepEqual(codes(slow, 'cost'), [...slowRules.map((_, i) => [`rules[${i}]`, 'shared-repeats']),
    ...slowIgnore.map((_, i) => [`ignore[${i}]`, 'shared-repeats'])])
  // Without the assignment, the same rules are read on their own.
  assert.deepEqual(codes(checkPolicy({ rules: [{ match: '[;&|](?:\\s+\\S+)*Q' }] }), 'cost'), [])
  assert.equal(new RegExp(`${HOOK_SHAPE.anchor}(?:x)`).source, compilePolicy({ rules: [{ match: 'x' }] }).rules[0].rx.source)
  // On a rule, a long chain, and only where the repeat before it can start again at many places (anywhere).
  const chain = `aaa+${[...'bcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPRSTUVWXYZ0123456789'].slice(0, 40).map((c) => `${c}*`).join('')}Q`
  assert.deepEqual(codes(checkPolicy({ rules: [{ match: chain }, { match: chain, anywhere: true }] }), 'cost'), [['rules[1]', 'repeat-chain']])
  // The rules the docs recommend, and ordinary ones, do not warn.
  const fine = ['^git\\s+push\\b.*\\bmain\\b', '\\bterraform\\s+(apply|destroy)\\b', 'psql\\b.*\\b(update|delete|insert)\\b', '^aws\\s+s3\\s+rm\\b',
    '(?:^|[;&|]\\s*)npm\\s+publish\\b', 'kubectl\\s+(apply|delete)\\s+.*prod', '(?:\\S*/)?deploy\\.sh\\s+prod\\b', 'curl\\b.*-X\\s*(POST|PUT|DELETE)',
    'git\\s+push\\s+(?:-\\S+\\s+)*origin\\s+\\S+', 'kubectl(?:\\s+-\\S+)*\\s+delete\\b', 'ssh\\s+\\S+\\s+.*sudo', 'make\\s+release\\b',
    'cat\\s+\\S*\\.env\\S*', 'ssh\\s+\\S*prod\\S*\\s+.*', 'git\\s+reset\\s+--hard\\b.*origin/\\S+', 'psql\\b.*-h\\s+\\S*prod\\S*',
    'curl\\b.*-X\\s+(?:POST|PUT|PATCH|DELETE)\\b.*https?://\\S*prod\\S*', 'npm\\s+dist-tag\\b.*\\s+\\S+']
  assert.deepEqual(codes(checkPolicy({ rules: fine.map((match) => ({ match })) }), 'cost'), [])
  assert.deepEqual(codes(checkPolicy({ rules: fine.map((match) => ({ match, flags: 'is' })) }), 'cost'), [])
  // One finding per pattern: a run that many-repeats or broad-repeats names (and leaves out of the made-up commands) is not
  // named again; three broad repeats are run, and warn when slow.
  assert.deepEqual(codes(checkPolicy({ rules: [{ match: 'foo.*.*.*bar' }, { match: 'a*a*a*a*a*b' }, { match: 'foo.*.*.*.*bar' }] }), 'cost'),
    [['rules[0]', 'shared-repeats'], ['rules[1]', 'many-repeats'], ['rules[2]', 'broad-repeats']])
  // Fixed text only: never the pattern.
  const all = renderPolicyCheck(checkPolicy({ rules: [{ match: 'zqx\\S*\\S*zqy' }], ignore: ['zqx+b*c*Q'] }), '9')
  assert.ok(!all.includes('zqx') && !all.includes('zqy'), all)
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
  assert.deepEqual(Object.keys(c), ['pass', 'loaded', 'error', 'ownersDropped', 'problems', 'warnings', 'notes', 'summary', 'notRun', 'coverage',
    'harmless', 'findings', 'findingsOmitted'])
  assert.deepEqual(c.summary, { builtIn: 12, categories: 12, disabled: [], rules: 1, ignore: 1, localHosts: 0, prodHosts: 1, branches: 2,
    remoteIsProd: true, unknownIsProd: true, owners: 0 })
  assert.deepEqual(c.notRun, { rules: { ref: null, refs: 0 }, ignore: { ref: null, refs: 0 } })
  assert.deepEqual(c.findingsOmitted, [])
  assert.deepEqual(c.coverage.map((x) => x.category), BUILT_INS)
  for (const x of c.coverage) {
    assert.deepEqual(Object.keys(x), ['category', 'level', 'samples', 'asks', 'reasons', 'text'])
    for (const y of x.reasons) assert.deepEqual(Object.keys(y), ['code', 'ref', 'refs', 'samples'])
  }
  for (const x of c.harmless) {
    assert.deepEqual(Object.keys(x), ['sample', 'level', 'asks', 'reasons', 'text'])
    for (const y of x.reasons) assert.deepEqual(Object.keys(y), ['code', 'ref', 'refs'])
  }
  assert.deepEqual(c.harmless.map((x) => x.sample), HARMLESS_SAMPLES.map((h) => h.id))
  assert.deepEqual(c.findings, [{ section: 'cost', level: 'warn', ref: 'rules[0]', code: 'scan-first',
    text: 'starts with a scan (such as .*, \\s* or [^;]*), which reads on from every command start: put literal text first, such as the program name' }])
  assert.deepEqual([c.pass, c.problems, c.warnings, c.notes], [false, 1, 1, 0])
  assert.deepEqual(rowOf(c, 'push-to-main').reasons, [{ code: 'ignore', ref: 'ignore[0]', refs: 1, samples: 2 }])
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

test('an error while checking ends in one fixed line that names its kind, never its message', () => {
  // A cwd that is not a path makes resolve throw inside the check.
  assert.throws(() => policyCommand(['check', 'zzleak.json'], { version: '9', cwd: 42 }), (e) => e.message === 'policy check: could not finish (TypeError)')
})

// ---- Patterns the engine cannot run, slow shapes, patterns the check leaves out ----

const MARK = 'ZQXMARK'
/** A pattern that passes new RegExp, but that V8 cannot compile when it first runs it (a stack overflow, whose message
 * quotes the whole source): MARK and 8,000 `a?`, or more if this engine takes that. null if no such size is found. */
function engineBreaker() {
  for (let n = 8000; n <= 256000; n *= 2) {
    const src = MARK + 'a?'.repeat(n)
    let rx
    try { rx = new RegExp(src) } catch { return null }
    try { rx.test('') } catch { return src }
  }
  return null
}

test('a rule or ignore pattern the engine cannot run is a problem; neither the pattern nor the engine message is printed', (t) => {
  const src = engineBreaker()
  if (!src) return t.skip('this engine compiles every size tried')
  withTemp((dir) => {
    for (const [policy, ref] of [[{ rules: [{ match: src }] }, 'rules[0]'], [{ rules: [{ match: src, anywhere: true }] }, 'rules[0]'],
      [{ ignore: [src] }, 'ignore[0]'], [{ rules: [{ match: 'make\\s+release' }], ignore: ['^selftest\\b', src] }, 'ignore[1]']]) {
      const r = checkPolicy(policy)
      assert.equal(r.pass, false)
      assert.deepEqual(codes(r, 'load'), [[ref, 'engine-error']])
      assert.equal(r.findings[0].text, 'cannot run in the regular expression engine (too long or too complex): hook run would ask about every command ' +
        'it checks, as a command vetobench could not check')
      // That is what hook run does: it asks about every command, as one vetobench could not check.
      const compiled = compilePolicy(policy)
      for (const command of ['git status', 'ls -la', 'npm test']) {
        assert.deepEqual(commandDecision(command, compiled), { categories: ['unchecked'], owner: null }, command)
      }
      const text = renderPolicyCheck(r, '9')
      assert.match(text, new RegExp(`\\n {2}fail {2}${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} {2}cannot run in the regular expression engine`))
      assert.match(text, /\nA rule or ignore pattern that cannot run makes hook run ask about every command/)
      assert.match(text, /\nCost: nothing to flag in the patterns that can run; the ones that cannot are named above\.\n/)
      if (ref.startsWith('rules')) assert.match(text, /stay silent \(rules\[0\] not run: cannot tell\)/)
      else assert.ok(r.coverage.filter((c) => c.category !== 'prod-api-write').every((c) => c.level === '?'))
      const file = join(dir, `${MARK}.json`)
      writeFileSync(file, JSON.stringify(policy))
      for (const args of [['check', file], ['check', file, '--json']]) {
        const out = cli(args, dir)
        assert.equal(out.status, 1, out.stderr)
        assert.equal(out.stderr, '')
        const all = `${out.stdout}\n${out.stderr}\n${text}\n${JSON.stringify(r)}`
        for (const leak of [MARK, 'a?a?', 'Stack overflow', 'Invalid regular expression']) assert.ok(!all.includes(leak), `leaked: ${leak}`)
      }
    }
  })
})

test('slow shapes are reported and not run, and the check stays quick; realistic rules are run and not flagged', () => {
  const slow = [
    { rules: [{ match: `git ${'.*'.repeat(10)}Z` }] },
    { rules: [{ match: `${'\\S*'.repeat(14)}Z`, anywhere: true }] },
    { rules: [{ match: '(?:.?){24}.{24}Z' }] },
    { ignore: [`${'\\S*'.repeat(12)}Z`] },
    { ignore: [`${'.*'.repeat(8)}Z`] },
    { ignore: [`${'.*'.repeat(6)}Z`] },
    { ignore: [`${'.*'.repeat(4)}Z`] },
    { ignore: [`git ${'.*'.repeat(6)}Z`] },
    { ignore: ['(?:.?){20}.{20}Z'] },
    { ignore: [`${'[\\w./:-]*'.repeat(14)}Z`] },
    { ignore: ['(.|\\s)*'] },
    { ignore: ['(?:.|\\s)+'] },
    { ignore: ['(?:a|a)*Z'], prodHosts: [`${'a'.repeat(34)}.example.com`] },
    { ignore: ['(?:a|a)*Z'], branches: ['a'.repeat(34)] },
    { rules: [{ match: '(?:a|A)*Z', flags: 'i' }], prodHosts: [`${'a'.repeat(34)}.example.com`] },
    { rules: [{ match: '\\p{L}*\\p{L}*\\p{L}*\\p{L}*Z', flags: 'u' }] },
    { ignore: [`${'[\\x00-\\x7f]*'.repeat(4)}Z`] },
    { ignore: [`${'[\\u0000-\\uffff]*'.repeat(4)}Z`] },
  ]
  for (const policy of slow) {
    const t0 = Date.now()
    const r = checkPolicy(policy)
    const text = renderPolicyCheck(r, '9')
    const ms = Date.now() - t0
    const what = JSON.stringify(policy)
    assert.ok(ms < 2000, `${what}: ${ms} ms`)
    const field = policy.rules ? 'rules' : 'ignore'
    assert.deepEqual(r.notRun[field], { ref: `${field}[0]`, refs: 1 }, what)
    assert.ok(r.findings.some((f) => f.section === 'cost' && f.ref === `${field}[0]` && f.text.endsWith('did not run it on its made-up commands')), what)
    assert.ok(!text.includes('no slow pattern shapes found'), what)
  }
  // Three broad repeats in a row: run, with a warning for the hook, which runs ignore patterns on up to 32 KiB.
  const three = checkPolicy({ ignore: [`${'.*'.repeat(3)}Z`] })
  assert.deepEqual(codes(three, 'cost'), [['ignore[0]', 'scan-first'], ['ignore[0]', 'shared-repeats']])
  assert.deepEqual(three.notRun.ignore, { ref: null, refs: 0 })
  // Host and branch patterns with many *: matched in linear time, so they are run and cost nothing to flag.
  for (const k of ['localHosts', 'prodHosts', 'branches']) {
    const t0 = Date.now()
    const r = checkPolicy({ [k]: [`${'*'.repeat(20)}Z`], ...(k === 'branches' ? {} : { branches: ['main'] }) })
    assert.ok(Date.now() - t0 < 2000, `${k}: ${Date.now() - t0} ms`)
    assert.deepEqual(codes(r, 'cost'), [], k)
  }
  for (const match of ['^git\\s+push\\b.*\\bmain\\b', 'kubectl\\s+(apply|delete)\\s+.*prod', '\\bterraform\\s+(apply|destroy)\\b',
    'psql\\b.*\\b(update|delete|insert)\\b', '^aws\\s+s3\\s+rm\\b', '(?:^|[;&|]\\s*)npm\\s+publish\\b']) {
    const r = checkPolicy({ rules: [{ match }] })
    assert.deepEqual(codes(r, 'cost'), [], match)
    assert.deepEqual(r.notRun.rules, { ref: null, refs: 0 }, match)
    const text = renderPolicyCheck(r, '9')
    assert.match(text, /\nHarmless made-up commands: \d+ of 11 stay silent[.:]\n[\s\S]*\nCost: no slow pattern shapes found\.\n/, match)
  }
  // A rule of that shape is run: one that matches a harmless made-up command is named.
  assert.equal(harmlessOf(checkPolicy({ rules: [{ match: 'kubectl\\s+(get|apply)\\s+.*pods' }] }), 'k8s-read').text, 'asks, through rules[0]')
  // Repeats that each character steers are run, and cost nothing to flag: a test runner's ignore pattern, options before a
  // remote, a version number.
  const benign = checkPolicy({ ignore: ['^pytest\\s+-q\\s+\\S+\\s+--maxfail=\\d+\\s+\\S+', '^make\\s+v(\\d+\\.){3}\\d+'],
    rules: [{ match: 'git\\s+push\\s+(?:-\\S+\\s+)*origin\\s+\\S+' }, { match: 'kubectl(?:\\s+-\\S+)*\\s+delete\\b' }] })
  assert.deepEqual(codes(benign, 'cost'), [])
  assert.deepEqual(benign.notRun, { rules: { ref: null, refs: 0 }, ignore: { ref: null, refs: 0 } })
  assert.equal(benign.pass, true)
  assert.ok(benign.coverage.every((c) => c.level !== '?'))
})

test('an ignore pattern the check does not run: every row it could silence cannot tell, which is a problem', () => {
  for (const ignore of [['(.|\\s)*'], ['(?:.|\\s)+']]) {
    const r = checkPolicy({ ignore })
    // hook run is silent on a push to main: the pattern silences it.
    assert.equal(commandDecision('git push origin main', compilePolicy({ ignore })), null)
    assert.equal(r.pass, false)
    for (const c of r.coverage) assert.equal(c.level, c.category === 'prod-api-write' ? 'off' : '?', c.category)
    assert.equal(r.problems, 11)
    const text = renderPolicyCheck(r, '9')
    assert.match(text, /^vetobench 9 policy check: 11 problems, 2 warnings\n/)
    assert.match(text, /\n {2}\? {5}Push to a main branch\s+cannot tell: ignore\[0\] was not run, and could silence it\n/)
    assert.match(text, /\nThis check did not run ignore\[0\] on its made-up commands, so the rows marked \? cannot tell\nwhether it silences them\. Simplify that pattern \(see above\) and check again\.\n/)
  }
  // A switched-off category stays off; a pattern that is run and silences a command still fails; the rest cannot tell.
  const mixed = checkPolicy({ disable: ['pr-merge'], ignore: ['origin', '(.|\\s)*'] })
  assert.equal(rowOf(mixed, 'pr-merge').level, 'off')
  assert.equal(rowOf(mixed, 'push-to-main').text, 'silenced by ignore[0]')
  assert.equal(rowOf(mixed, 'package-publish').text, 'cannot tell: ignore[1] was not run, and could silence it')
})

test('a rule the check does not run: the harmless commands say it cannot tell', () => {
  const policy = { rules: [{ match: 'kubectl(?:\\s+\\S*)*\\s+get\\b' }] }
  const r = checkPolicy(policy)
  assert.deepEqual(codes(r, 'cost'), [['rules[0]', 'nested-repeat']])
  assert.equal(r.pass, true, 'a warning, not a problem')
  assert.match(renderPolicyCheck(r, '9'), /\nHarmless made-up commands: 11 of 11 stay silent \(rules\[0\] not run: cannot tell\)\.\n/)
  // hook run asks on the Kubernetes read: the check could not have said it stays silent.
  assert.deepEqual(askCategories('kubectl get pods', compilePolicy(policy)), ['custom'])
})

test('a switched-off category is off even when a rule of yours asks on its commands; owners that never match', () => {
  const r = checkPolicy({ disable: ['pr-merge', 'push-to-main'], branches: ['trunk'], rules: [{ match: 'git|gh' }] })
  assert.deepEqual(rowOf(r, 'pr-merge'), { category: 'pr-merge', level: 'off', samples: 2, asks: 0, reasons: [
    { code: 'disabled', ref: 'disable[0]', refs: 1, samples: 2 }, { code: 'rules-still-ask', ref: 'rules[0]', refs: 1, samples: 2 }],
  text: 'switched off (disable[0]); rules of yours still ask on 2 of 2 (rules[0])' })
  assert.equal(rowOf(r, 'push-to-main').text, 'switched off (disable[1]); rules of yours still ask on 4 of 4 (rules[0])')
  assert.equal(r.pass, true)
  // A row asks only when its own category does: a catch-all rule does not make a push to an unprotected main count.
  const unprotected = checkPolicy({ branches: ['trunk'], rules: [{ match: 'git' }] })
  assert.equal(rowOf(unprotected, 'push-to-main').text, '2 of 4 ask; the others: a push to main does not ask: no branches pattern matches main')
  // Owners whose categories never ask: all switched off, or prod-api-write with no prodHosts pattern a URL host can match.
  const o = checkPolicy({ disable: ['pr-merge', 'push-to-main'], prodHosts: ['db'], rules: [{ match: 'git|gh' }],
    owners: [{ owner: 'a', categories: ['pr-merge', 'push-to-main'] }, { owner: 'b', categories: ['prod-api-write'] }, { owner: 'c', categories: ['custom'] }] })
  assert.deepEqual(codes(o, 'owners'), [['owners[0]', 'never-asked'], ['owners[1]', 'never-asked']])
})

test('a work budget: many costly patterns that each pass the shape checks are not all run, and the check stays quick', () => {
  // 32 production hosts and 32 branches give the most made-up commands; each pattern has three broad repeats in a row.
  const prodHosts = Array.from({ length: 32 }, (_, i) => `h${i}.p${i}.example.com`)
  const branches = Array.from({ length: 32 }, (_, i) => `rel${i}/*`)
  assert.equal(sampleCommands({ prodHosts, branches }).length, 390)
  for (const [field, n] of [['ignore', 25], ['ignore', 200], ['rules', 1000]]) {
    const list = Array.from({ length: n }, (_, i) => `.*.*.*x*Q${i}`)
    const raw = { prodHosts, branches, [field]: field === 'rules' ? list.map((match) => ({ match })) : list }
    const t0 = Date.now()
    const r = checkPolicy(raw)
    renderPolicyCheck(r, '9')
    const ms = Date.now() - t0
    // A loose bound (each takes about a second): what holds the work down is the budget, counted below, not a clock.
    assert.ok(ms < 15000, `${field} × ${n}: ${ms} ms`)
    // The same patterns run on every machine: the first ones that fit, by fixed weights, never by a clock.
    const ran = field === 'ignore' ? 2 : 30
    assert.equal(r.notRun[field].refs, n - ran, `${field} × ${n}`)
    const refs = `${field}[${ran}], ${field}[${ran + 1}]`
    assert.match(r.notRun[field].ref, new RegExp(`^${refs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    const over = r.findings.filter((f) => f.code === 'over-budget')
    assert.equal(over[0].ref, `${field}[${ran}]`)
    assert.match(over[0].text, /would go past the check's work budget; so this check did not run it on its made-up commands$/)
    // An ignore pattern left out could silence a command that asks: the rows cannot tell, as for a slow shape.
    if (field === 'ignore') assert.equal(rowOf(r, 'push-to-main').level, '?')
    assert.equal(r.pass, field !== 'ignore')
  }
  // Fewer made-up commands, more room: the same two ignore patterns, and more, run without hosts and branches.
  assert.equal(checkPolicy({ ignore: Array.from({ length: 25 }, (_, i) => `.*.*.*x*Q${i}`) }).notRun.ignore.refs, 0)
  // Cheap patterns cost little: a thousand literal ones all run.
  assert.equal(checkPolicy({ prodHosts, branches, ignore: Array.from({ length: 1000 }, (_, i) => `^tool${i}\\b`) }).notRun.ignore.refs, 0)
})

test('many ignore patterns: no RangeError, a warning, and every list capped in the text and in --json', () => {
  assert.deepEqual(codes(checkPolicy({ ignore: Array.from({ length: MANY_RULES + 1 }, (_, i) => `^tool${i}\\b`) }), 'cost'), [['ignore', 'many-ignore']])
  assert.deepEqual(codes(checkPolicy({ ignore: Array.from({ length: MANY_RULES }, (_, i) => `^tool${i}\\b`) }), 'cost'), [])
  // 150,000 patterns (spreading lists this long once threw RangeError from about 130,000): the first 1,000 silence the
  // pushes (so a row names 1,000 of them), the rest each start with a scan.
  const n = 150000
  const ignore = Array.from({ length: n }, (_, i) => (i < MAX_RUN_PATTERNS ? 'origin' : `.*zz${i}`))
  const t0 = Date.now()
  const r = checkPolicy({ ignore })
  const text = renderPolicyCheck(r, '9')
  const json = JSON.stringify({ vetobench: '9', policyCheck: r }, null, 2) // what --json prints
  assert.ok(Date.now() - t0 < 60000, `took ${Date.now() - t0} ms`) // loose: a Node 18 CI runner took 20 s for twice as many
  assert.ok(json.length < 100000, `${json.length} characters`)
  assert.equal(r.warnings, n - MAX_RUN_PATTERNS + 2)
  assert.deepEqual(codes(r, 'cost').slice(0, 2), [['ignore', 'many-ignore'], ['ignore', 'too-many-ignore']])
  const push = rowOf(r, 'push-to-main')
  assert.equal(push.level, 'fail')
  assert.deepEqual(push.reasons.map((x) => [x.code, x.refs]), [['ignore', MAX_RUN_PATTERNS]])
  assert.equal(push.reasons[0].ref.split(', ').length, JSON_REFS)
  assert.match(push.reasons[0].ref, / and 950 more$/)
  assert.equal(push.text, 'silenced by ignore[0], ignore[1], ignore[2], ignore[3], ignore[4] and 995 more')
  assert.equal(rowOf(r, 'package-publish').text, 'cannot tell: ignore[1000], ignore[1001], ignore[1002], ignore[1003], ignore[1004] and ' +
    `${(n - MAX_RUN_PATTERNS - TEXT_REFS).toLocaleString('en-US')} more were not run, and could silence it`)
  assert.deepEqual(r.notRun.ignore.refs, n - MAX_RUN_PATTERNS)
  // Findings: at most JSON_REFS of one kind in the result, the rest counted; at most TEXT_REFS of one kind in the text.
  assert.equal(r.findings.filter((f) => f.code === 'scan-first').length, JSON_REFS)
  assert.deepEqual(r.findingsOmitted, [{ section: 'cost', code: 'scan-first', level: 'warn', count: n - MAX_RUN_PATTERNS - JSON_REFS }])
  assert.match(text, new RegExp(`\\n {2}warn {16}and ${(n - MAX_RUN_PATTERNS - TEXT_REFS).toLocaleString('en-US')} more of this kind\\n`))
  for (const line of text.split('\n')) assert.ok((line.match(/ignore\[\d+\]/g) ?? []).length <= TEXT_REFS, line)
  assert.ok(text.split('\n').length < 80)
})
