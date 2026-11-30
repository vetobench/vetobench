// Fast rules: which rules run on commands longer than 4 KiB, that they give the same answers as before, that the worst
// ones stay quick, and the deadline of hook run. Every command and rule here is synthetic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { CATEGORIES, FAST_RULE_TEXT, MAX_FAST_RULE_TEXT, MAX_FAST_RULES, MAX_RULE_TEXT, UNCHECKED, WHITESPACE, askDecision, commandDecision,
  compilePolicy, fastRuleText } from '../src/replay.js'
import { HOOK_BUDGET_MS, REASON_PREFIX, hookDecision, runHook } from '../src/hook.js'
import { MAX_FAST_COST, MAX_FAST_SOURCE, fastCost, fastRule, fastShape, regexShape } from '../src/regex-shape.js'
import { checkPolicy, renderPolicyCheck } from '../src/policy.js'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'vetobench.js')
const LABEL = new Map(CATEGORIES)
const ask = (...keys) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask',
  permissionDecisionReason: REASON_PREFIX + keys.map((k) => LABEL.get(k)).join('; ') } })
const payload = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })
/** A text of exactly n characters: unit repeated. */
const fill = (unit, n) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n)
/** [result, milliseconds] */
function timed(f) {
  const t0 = process.hrtime.bigint()
  const r = f()
  return [r, Number(process.hrtime.bigint() - t0) / 1e6]
}
/** A seeded generator (mulberry32): the same numbers on every machine. */
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
/** Every set of the flags a rule may use (i, m, s, u); FAST_FLAGS: those a fast rule may use (not u). */
const ALL_FLAGS = ['', 'i', 'm', 's', 'u', 'im', 'is', 'iu', 'ms', 'mu', 'su', 'ims', 'imu', 'isu', 'msu', 'imsu']
const FAST_FLAGS = ALL_FLAGS.filter((f) => !f.includes('u'))

test('fastRule: literal text first, at most one open-ended repeat, little after it, a small cost; when in doubt, not fast', () => {
  const fast = [
    ['^git\\s+push\\b.*\\bmain\\b'], ['\\bterraform\\s+(apply|destroy)\\b'], ['psql\\b.*\\b(update|delete|insert)\\b'], ['^aws\\s+s3\\s+rm\\b'],
    ['(?:^|[;&|]\\s*)npm\\s+publish\\b'], ['kubectl\\s+(apply|delete)\\s.*prod'], ['deploy\\.sh\\s+prod'], ['make\\s+release\\b', 'i'],
    ['psql\\b.*\\bupdate\\b', 's'], ['psql\\b.*\\bupdate\\b', 'ims'], ['psql\\b.*?\\bupdate\\b'], ['psql.{0,40}update'], ['psql.*'], ['psql\\s+'],
    ['git\\s+(?:-f\\s+)?push'], ['psql(?!-)\\s.*y'], ['xy'], ['\\./deploy\\.sh\\s+prod\\b'], ['ab\\s+\\S+\\s+x'], ['git\\s+push\\s+-\\S+\\s.*main'],
    ['(?:^|[;&|]\\s*|\\b)sudo\\s+rm\\b'], ['rm\\s+-rf\\s.*/'],
  ]
  const slow = [
    // [source, flags, reason]
    ['.*foo', '', 'no-literal'], ['\\s*foo', '', 'no-literal'], ['[\\s\\S]*foo', '', 'no-literal'], ['.*foo.*bar', '', 'no-literal'],
    ['(a+)+b', '', 'prefix'], ['(?:.?){20}x', '', 'prefix'], ['(\\w+\\s?)*$', '', 'prefix'], ['(x)\\1', '', 'backref'],
    ['(?<n>xy)\\k<n>', '', 'backref'], ['a.*b.*c.*d', '', 'no-literal'], ['ab.*c.*d', '', 'repeats'], ['x', '', 'no-literal'],
    [' xy', '', 'no-literal'], ['^\\s*git', '', 'no-literal'],
    // Two repeats that share the blanks: \s+ then .*
    ['kubectl\\s+(apply|delete)\\s+.*prod', '', 'repeats'], ['psql.*update\\s+where', '', 'repeats'], ['psql(?=.*x).*y', '', 'lookaround'],
    ['(?i:psql)x', '', 'modifiers'], ['psql\\b.*\\b(update|delete|insert)\\b|rm', '', 'alternatives'], ['git(?:\\s+-\\S+)*\\s+push', '', 'group'],
    ['psql' + 'x'.repeat(MAX_FAST_SOURCE), '', 'too-long'], ['(', '', 'unreadable'],
    // A tail that tries too much at one place: alternatives that start alike each try what follows them.
    ['ab.*(?:aaa|aab|aac)a{10}z', '', 'tail'], ['ab.*' + 'c'.repeat(30), '', 'tail'],
    // The u flag: with a character past Latin-1 in the command, the engine runs these shapes several times slower.
    ['psql\\b.*\\bupdate\\b', 'u', 'unicode'], ['psql\\b.*\\bupdate\\b', 'imsu', 'unicode'], ['deploy\\.sh', 'iu', 'unicode'],
    // A path prefix reads on to the end of the word from every place in it: never fast (with \S{128} or .{9999} after
    // it, it took seconds and grew as the cube of the length).
    ['(?:\\S*/)?deploy\\.sh\\s+prod\\b', '', 'prefix'], ['(?:\\S*/)?ab\\S{128}x', '', 'prefix'], ['(?:\\S*/)?ab.{9999}c', '', 'prefix'],
    ['(?:[^\\s]*/)?kk.{12}\\s{2}[^ ]+(?=a)', '', 'prefix'], ['(?:[\\w.-]*/)?make\\s+release\\b', '', 'prefix'], ['(?:.*/)?ab', '', 'prefix'],
    // A prefix alternative of blanks only: a match could start on any blank, and read the run of blanks from there.
    ['(?:^|\\s+)ab', '', 'prefix'], ['(?:^|\\s*)ab', '', 'prefix'], ['(?:^|[ \\t]*)ab', '', 'prefix'], ['(?:;|\\s+)ab', '', 'prefix'],
    ['(?:\\n\\s*|;)ab', '', 'prefix'],
    // A fixed part that reads too much, and lookarounds that try too much or come after a repeat that reads far.
    ['ab\\S{128}x', '', 'width'], ['ab.{9999}c', '', 'width'], ['ab(?:\\S\\S){33}x', '', 'width'], ['ab(?:(?:\\S{4}){4}){4}x', '', 'width'],
    ['ab\\S{0,9999}\\s', '', 'width'], ['ab.{0,9999}c', '', 'width'], ['ab(?:\\S{0,40}\\s){60}x', '', 'width'],
    ['ab(?=.{64}Q)', '', 'lookaround'], ['ab(?=.{13})', '', 'lookaround'], ['ab\\S+(?=.{11})\\s', '', 'lookaround'],
    ['kk.{12}\\s{2}[^ ]+(?=a)', '', 'lookaround'], ['ab.*(?=c)c', '', 'lookaround'], ['ab\\S+(?:(?=x)\\s)', '', 'lookaround'],
    ['ab(?:(?=.{12})\\S)+\\s', '', 'lookaround'],
    // Cost: the literal text can occur at every place (`aa`), or the tail can match at every place (`.{10}`, `a{11}`).
    ['aa.*.{10}c', '', 'cost'], ['ab.*.{10}c', '', 'cost'], ['ab.*a{11}c', '', 'cost'], ['aa.*c', '', 'cost'], ['ab.*.{4}c', '', 'cost'],
    ['aa\\S*\\S{10}c', '', 'cost'], ['ab[^c]*[^c]{10}c', '', 'cost'], ['aa\\w*\\w{10}c', '', 'cost'],
  ]
  for (const [src, flags = ''] of fast) assert.equal(fastShape(src, flags), null, `${src} /${flags}`)
  for (const [src, flags, why] of slow) {
    assert.equal(fastShape(src, flags), why, `${src} /${flags}`)
    assert.equal(fastRule(src, flags), false, `${src} /${flags}`)
    assert.equal(fastCost(src, flags), null, `${src} /${flags}`)
  }
  assert.equal(fastRule(fast[0][0]), true)
  // compilePolicy marks each rule, and counts the fast ones and their costs.
  const p = compilePolicy({ rules: [{ match: 'psql\\b.*\\bupdate\\b' }, { match: '.*deploy' }, { match: 'npm\\s+publish', anywhere: true }] })
  assert.deepEqual(p.rules.map((r) => r.fast), [true, false, true])
  assert.deepEqual([p.fastRules, p.fastRulesCost], [2, 1.37])
})

test('fastCost: where the literal text can occur, times what a repeat that reads far tries at each place it gives back', () => {
  for (const [src, cost] of [
    // No repeat that reads past a blank: the time grows as the length.
    ['xy', 0], ['deploy\\.sh\\s+prod', 0], ['\\bterraform\\s+(apply|destroy)\\b', 0], ['(?:^|[;&|]\\s*)npm\\s+publish\\b', 0], ['psql\\s+', 0],
    // A repeat the next character decides: two tries per place, over the places the literal text can occur.
    ['psql.*', 0.5], ['ab\\S+\\s', 1], ['aa\\S+\\s', 2],
    // The open-ended repeat: two, plus what the part after it tries at a place (one per way, then 1/period per character).
    ['ab.*c', 2], ['psql\\b.*\\bupdate\\b', 1.37], ['^git\\s+push\\b.*\\bmain\\b', 1.7], ['kubectl\\s+(apply|delete)\\s.*prod', 0.73],
    ['psql\\b.*\\b(update|delete|insert)\\b', 2.47], ['ab.*.{2}c', 3], ['abcd.*.{8}c', 3],
  ]) assert.equal(fastCost(src), cost, src)
  assert.equal(MAX_FAST_COST, 3)
  // The same under every flag a fast rule may use: the i flag folds letters, which can only shorten a period.
  for (const flags of FAST_FLAGS) assert.equal(fastCost('ab.*c', flags), 2, flags)
  assert.equal(fastCost('aB.*c', 'i'), 2)
  assert.equal(fastCost('aA.*c', 'i'), null, 'aA with the i flag can occur at every place')
})

test('a fast rule never starts with a scan, so policy check never says both of one rule', () => {
  const r = rng(20261201)
  const pick = (a) => a[Math.floor(r() * a.length)]
  const PREFIX = ['', '', '^', '\\b', '(?:^|[;&|]\\s*)', '(?:^|\\s+)', '(?:^|\\s*)', '(?:\\s|;)', '(?:\\S*/)?', '(?:^|;)', '\\s*', '.*', '[^;]*']
  const LIT = ['ab', 'psql', 'zq', 'a', ' ab', '\\.x', 'aa']
  const BODY = ['', '\\s+', '.*', '\\S+\\s', '\\b', '.*\\bx\\b', '\\s+-\\S+', '(?:x|y)', '.{3}z', '\\s*$', '(?=x)', '[^;]*;']
  let fast = 0
  for (let i = 0; i < 4000; i++) {
    const src = pick(PREFIX) + pick(LIT) + pick(BODY) + pick(BODY)
    const flags = pick(FAST_FLAGS)
    if (!fastRule(src, flags)) continue
    fast++
    assert.equal(regexShape(src, flags).scanFirst, false, `${src} /${flags}`)
  }
  assert.ok(fast > 500, `${fast} fast`)
})

test('the characters vetobench takes for blanks are exactly those \\s matches, under every flag', () => {
  for (const flags of ['', 'u', 'i', 'iu']) {
    const rx = new RegExp('^\\s$', flags)
    const engine = []
    for (let c = 0; c <= 0xffff; c++) if (rx.test(String.fromCharCode(c))) engine.push(c)
    assert.deepEqual(engine, WHITESPACE, flags)
  }
})

test('the text a policy\'s fast rules run on: by what their costs add up to, and at most 20 of them', () => {
  assert.equal(MAX_FAST_RULE_TEXT, 16 * 1024)
  assert.equal(MAX_FAST_RULES, 20)
  assert.deepEqual(FAST_RULE_TEXT, [[2, 16 * 1024], [8, 8 * 1024]])
  assert.deepEqual([[1, 0], [20, 0], [20, 2], [1, 2.01], [3, 8], [4, 8.01], [21, 0]].map(([n, c]) => fastRuleText(n, c)),
    [16384, 16384, 16384, 8192, 8192, MAX_RULE_TEXT, MAX_RULE_TEXT])
})

const psql = { match: 'psql\\b.*\\b(update|delete|insert)\\b' }
const slowRule = { match: '.*deploy\\.sh\\s+prod' }
/** A command of about n characters: a long comment, then the command. */
const long = (command, n) => `# ${fill('notes ', n - command.length - 3)}\n${command}`

test('a fast rule runs on a long command; a rule that is not fast is left out there, as before', () => {
  const cmd = long('psql -c "update t set a = 1"', 6 * 1024)
  assert.ok(cmd.length > MAX_RULE_TEXT && cmd.length <= 8 * 1024)
  // The fast rule asks; the built-in category for a SQL write asks too.
  assert.deepEqual(askDecision(cmd, compilePolicy({ rules: [psql], unknownIsProd: false })).categories, ['custom'])
  // A rule that is not fast is left out: nothing else asks, so the command is one vetobench could not check.
  const quiet = long('ls -la', 6 * 1024)
  assert.deepEqual(askDecision(quiet, compilePolicy({ rules: [slowRule] })), { categories: [UNCHECKED], owner: null })
  // With both, the slow one is still left out: a match of the fast one is the answer, and without one, unchecked.
  const both = compilePolicy({ rules: [psql, slowRule], unknownIsProd: false })
  assert.deepEqual(askDecision(cmd, both).categories, ['custom'])
  assert.deepEqual(askDecision(quiet, both).categories, [UNCHECKED])
  // With only fast rules, the check is complete: a harmless long command stays silent.
  assert.deepEqual(askDecision(quiet, compilePolicy({ rules: [psql] })), { categories: [], owner: null })
  // psql's rule costs 2.47: up to 8 KiB, not 16. A rule that costs 0 runs on up to 16 KiB.
  assert.deepEqual(askDecision(long('ls -la', 12 * 1024), compilePolicy({ rules: [psql] })).categories, [UNCHECKED])
  assert.deepEqual(askDecision(long('ls -la', 12 * 1024), compilePolicy({ rules: [{ match: 'psql\\s+-c\\s+update\\b' }] })).categories, [])
  // Past the fast limit, every rule is left out again.
  const longer = long('ls -la', MAX_FAST_RULE_TEXT + 10)
  assert.deepEqual(askDecision(longer, compilePolicy({ rules: [{ match: 'xy' }] })).categories, [UNCHECKED])
  // Up to 4 KiB, nothing changed: both rules run.
  assert.deepEqual(askDecision('cd /srv && ./deploy.sh prod', both).categories, ['custom'])
})

test('the tiers: fast rules run on up to 16 KiB while their costs add up to 2, on up to 8 KiB to 8, and never past 20 of them', () => {
  // ab\S+\s and its kin cost 1 each (a two-letter literal text that cannot overlap itself, a repeat the next character decides).
  const costly = (n) => Array.from({ length: n }, (_, i) => ({ match: `a${String.fromCharCode(98 + i)}\\S+\\sQ` }))
  const free = (n) => Array.from({ length: n }, (_, i) => ({ match: `tool${i}\\s+run\\b` }))
  // On `tool0 run x` after a long comment: a policy whose rules run there asks through tool0's rule, or stays silent
  // without it; one whose rules are left out asks as a command vetobench could not check.
  for (const [rules, size, runs] of [[costly(2), 12 * 1024, true], [costly(3), 12 * 1024, false], [costly(3), 7 * 1024, true],
    [costly(8), 7 * 1024, true], [costly(9), 7 * 1024, false], [free(20), 15 * 1024, true], [free(21), 7 * 1024, false],
    [[...free(18), ...costly(2)], 15 * 1024, true], [[...free(19), ...costly(2)], 7 * 1024, false]]) {
    const p = compilePolicy({ rules })
    assert.equal(p.fastRules, rules.length)
    const want = !runs ? [UNCHECKED] : rules.some((r) => r.match.startsWith('tool0')) ? ['custom'] : []
    assert.deepEqual(askDecision(long('tool0 run x', size), p).categories, want, `${rules.length} rules costing ${p.fastRulesCost}, ${size} characters`)
  }
})

test('fast rules give the same answers as their anchored regular expression, on generated text, under every flag set a fast rule can have', () => {
  const ALPHA = ['zq', 'zq', 'ZQ', ' ', '  ', '\t', '\n', '\r', ' ', ' ', '\v', ';', '&', '|', '(', '$(', ')', 'A=', 'x=1', 'B_2=a;b', '=',
    'a', 'do', 'DO', 'then', 'else', 'elſe', 'sudo', 'SUDO', 'ſudo', 'command', 'Command', 'timeout', 'TIMEOUT', '5', '10s', '3m', '9S',
    'ſ', 'K', '-', '😀', '\ud800', 'zq=1', ';zq', 'x;y=', '$', 'ab', '/', 'a/zq', '/zq']
  const RULES = ['zq', '\\bzq', '(?:^|[;&|]\\s*)zq', 'zq\\b.*\\bab', 'zq\\s+zq', '^zq\\s*ab', 'zq\\S+\\s+ab', '(?:^|;|\\b)zq']
  const pairs = []
  // FAST_FLAGS covers every key of the anchor a fast rule can have: '', i, m and im.
  for (const match of RULES) {
    for (const flags of FAST_FLAGS) {
      const p = compilePolicy({ rules: [{ match, flags }] })
      assert.equal(p.rules[0].fast, true, `${match} /${flags}`)
      pairs.push([`${match} /${flags}`, p, p.rules[0].rx])
    }
  }
  const r = rng(20261130)
  let matched = 0
  for (let i = 0; i < 2000; i++) {
    let s = ''
    for (let j = 1 + Math.floor(r() * 60); j > 0; j--) s += ALPHA[Math.floor(r() * ALPHA.length)]
    for (const [name, p, rx] of pairs) {
      const want = rx.test(s)
      const d = askDecision(s, p)
      if (want) matched++
      assert.equal(d.categories.includes('custom'), want, `${name} on ${JSON.stringify(s)}`)
    }
  }
  assert.ok(matched > 10000, `${matched} matches`)
})

test('the worst fast rules stay quick on text made to slow them down', () => {
  // Bounds are 10 to 100 times what these take on the machine the tiers were timed on, so a slower one does not fail.
  // A run of NAME=value whose names are the rule's literal text, cut off from any command start: the rule matches at each
  // name, and the anchor walked back through the whole run from each (seconds at 16 KiB); now each place is looked up
  // once. With `;` in the values, every name is behind a command start, and the anchored expression tried the rule from
  // each of them: about 0.3 s at 4 KiB and over ten seconds at 16 KiB. psql's rule costs 2.47, so 8 KiB.
  for (const [text, want] of [['-' + fill('psql=1 ', 8 * 1024 - 8) + ' update', []], [fill('psql=; ', 8 * 1024 - 7) + ' update', ['custom']],
    [fill('psql=; ', 8 * 1024 - 7), []]]) {
    const [d, ms] = timed(() => askDecision(text, compilePolicy({ rules: [psql] })))
    assert.deepEqual(d.categories, want)
    assert.ok(ms < 2000, `${ms} ms`)
  }
  // The costliest shapes at their tier's sum, at half the tier's length (a quarter of the time): a four-letter literal
  // text, the open-ended repeat and a tail of \w that matches at every place, on text of that literal text repeated.
  for (const [rules, n] of [[[{ match: 'abcdef.*\\w{8}Q' }], 8 * 1024], [Array.from({ length: 4 }, (_, i) => ({ match: `abcdef.*\\w{8}${'QRST'[i]}` })), 4 * 1024]]) {
    const policy = compilePolicy({ rules })
    assert.equal(policy.fastText, n * 2)
    const [d, ms] = timed(() => askDecision(fill('abcdef', n), policy))
    assert.deepEqual(d.categories, [], `${rules.length} rules`)
    assert.ok(ms < 3000, `${rules.length} rules at ${n} characters: ${ms} ms`)
  }
})

test('hook run on a long command: a fast rule asks, a rule that is not fast makes it a command vetobench could not check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vetobench-long-'))
  try {
    const run = (rules, command) => {
      const file = join(dir, 'policy.json')
      writeFileSync(file, JSON.stringify({ rules, unknownIsProd: false }))
      const r = spawnSync(process.execPath, [BIN, 'hook', 'run', '--policy', file], { input: JSON.stringify(payload(command)), encoding: 'utf8' })
      assert.deepEqual([r.status, r.stderr], [0, ''])
      return r.stdout === '' ? null : JSON.parse(r.stdout)
    }
    const cmd = long('cd /srv && ./deploy.sh prod', 12 * 1024)
    assert.deepEqual(run([{ match: '\\./deploy\\.sh\\s+prod\\b' }], cmd), ask('custom'))
    assert.deepEqual(run([{ match: '.*deploy\\.sh\\s+prod' }], cmd), ask(UNCHECKED))
    assert.deepEqual(run([{ match: '(?:\\S*/)?deploy\\.sh\\s+prod\\b' }], cmd), ask(UNCHECKED))
    assert.equal(run([{ match: '\\./deploy\\.sh\\s+prod\\b' }], long('ls -la', 12 * 1024)), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hook run stops checking past its deadline and asks; replay and policy check never use one', async () => {
  assert.ok(HOOK_BUDGET_MS >= 1000 && HOOK_BUDGET_MS <= 5000, `${HOOK_BUDGET_MS}`)
  // Many rules that are each a little slow on this command (two broad repeats, about 10 ms each at 4,000 characters on
  // the machine this was written on), then one that matches.
  const cmd = 'a'.repeat(4000)
  const rules = [...Array.from({ length: 30 }, (_, i) => ({ match: `\\S*\\S*Z${i}` })), { match: 'aaa' }]
  const policy = compilePolicy({ rules })
  const [one, t1] = timed(() => askDecision(cmd, compilePolicy({ rules: [rules[0]] })))
  assert.deepEqual(one.categories, [])
  // Without a deadline the last rule answers, however long the others take: replay's answers never depend on time.
  assert.deepEqual(askDecision(cmd, policy), { categories: ['custom'], owner: null })
  assert.deepEqual(commandDecision(cmd, policy), { categories: ['custom'], owner: null })
  // A deadline already past: the check stops before its first step.
  const past = Date.now() - 1
  assert.deepEqual(askDecision('git push origin main', compilePolicy({}), { deadline: past }), { categories: [UNCHECKED], owner: null })
  assert.deepEqual(commandDecision('ls', compilePolicy({ ignore: ['^ls$'] }), { deadline: past }), { categories: [UNCHECKED], owner: null })
  assert.deepEqual(hookDecision(payload('ls'), compilePolicy({}), { deadline: past }), ask(UNCHECKED))
  // A deadline that passes while the rules run (a few rules' time, of the 30): the ask for a command vetobench could not
  // check, not the last rule's category, and not silence.
  const budget = Math.max(5, Math.ceil(3 * t1))
  assert.deepEqual(askDecision(cmd, policy, { deadline: Date.now() + budget }), { categories: [UNCHECKED], owner: null })
  // hook run itself, with the same budget from its start.
  const dir = mkdtempSync(join(tmpdir(), 'vetobench-deadline-'))
  try {
    const file = join(dir, 'policy.json')
    writeFileSync(file, JSON.stringify({ rules }))
    const out = await runHook(['--policy', file], { stdin: () => Readable.from([JSON.stringify(payload(cmd))]), budget })
    assert.deepEqual(JSON.parse(out), ask(UNCHECKED))
    // With its own budget, which these rules stay well inside, hook run gives the last rule's answer.
    assert.deepEqual(JSON.parse(await runHook(['--policy', file], { stdin: () => Readable.from([JSON.stringify(payload(cmd))]) })), ask('custom'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  // policy check runs without a deadline: the same findings whatever the time.
  assert.deepEqual(checkPolicy({ rules }).findings, checkPolicy({ rules }).findings)
})

test('policy check says which rules run on long commands, by reference only', () => {
  const r = checkPolicy({ rules: [psql, slowRule, { match: '(?:\\S*/)?deploy\\.sh\\s+prod\\b' }, { match: 'zzleak\\s.*x\\s.*y' }, { match: 'deploy\\.sh\\s+prod\\b' }] })
  assert.deepEqual(r.longCommands, { limit: 8192, rules: 5, fast: 2, cost: 2.47, shortOnly: { ref: 'rules[1], rules[2], rules[3]', refs: 3 } })
  assert.deepEqual(r.findings.filter((f) => f.section === 'long').map((f) => [f.ref, f.code, f.level]),
    [['rules[1]', 'short-commands-only', 'note'], ['rules[2]', 'short-commands-only', 'note'], ['rules[3]', 'short-commands-only', 'note']])
  const text = renderPolicyCheck(r, '9')
  assert.match(text, /\nLong commands: 2 of 5 rules run on commands of up to 8 KiB, the others on up to 4 KiB \(heredoc bodies cut out\):\n {2}note {2}rules\[1\] {2}runs only on commands of up to 4 KiB: on a longer one the hook asks "Command vetobench could not check" unless something else asks; to run it on longer commands, start it with literal text and use at most one open-ended repeat, with little after it\n/)
  assert.ok(!text.includes('zzleak') && !JSON.stringify(r).includes('zzleak'))
  // All fast: one line. Too many fast rules for any tier, or fast rules that cost too much together: a note on the list,
  // and every rule runs on up to 4 KiB.
  assert.match(renderPolicyCheck(checkPolicy({ rules: [{ match: 'deploy\\.sh\\s+prod\\b' }] }), '9'),
    /\nLong commands: every rule runs on commands of up to 16 KiB \(heredoc bodies cut out\)\.\n/)
  const many = checkPolicy({ rules: Array.from({ length: 21 }, (_, i) => ({ match: `tool${i}\\s+run` })) })
  assert.deepEqual(many.longCommands, { limit: 4096, rules: 21, fast: 21, cost: 0, shortOnly: { ref: null, refs: 0 } })
  assert.deepEqual(many.findings.filter((f) => f.section === 'long').map((f) => [f.ref, f.code]), [['rules', 'too-many-fast-rules']])
  assert.match(renderPolicyCheck(many, '9'), /\nLong commands: every rule runs only on commands of up to 4 KiB \(heredoc bodies cut out\):\n {2}note {2}rules {2}21 rules could run on longer commands, more than 20: so every rule runs only on commands of up to 4 KiB\n/)
  const dear = checkPolicy({ rules: Array.from({ length: 4 }, () => psql) })
  assert.deepEqual(dear.longCommands, { limit: 4096, rules: 4, fast: 4, cost: 9.88, shortOnly: { ref: null, refs: 0 } })
  assert.match(renderPolicyCheck(dear, '9'), /\n {2}note {2}rules {2}the 4 rules that could run on longer commands cost 9\.88 together, more than 8: so every rule runs only on commands of up to 4 KiB\n/)
  // No rules, no section.
  assert.equal(checkPolicy({}).longCommands, null)
  assert.ok(!renderPolicyCheck(checkPolicy({}), '9').includes('Long commands'))
})
