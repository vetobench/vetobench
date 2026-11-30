// Fast rules: which rules run on commands longer than 4 KiB, that they give the same answers as before, and that the
// worst ones stay quick. Every command and rule here is synthetic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CATEGORIES, FAST_RULE_TEXT, MAX_FAST_RULE_TEXT, MAX_FAST_RULES, MAX_RULE_TEXT, UNCHECKED, WHITESPACE, askDecision, compilePolicy,
  fastRuleText } from '../src/replay.js'
import { REASON_PREFIX } from '../src/hook.js'
import { MAX_FAST_SOURCE, fastRule, fastShape } from '../src/regex-shape.js'
import { checkPolicy, renderPolicyCheck } from '../src/policy.js'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'vetobench.js')
const LABEL = new Map(CATEGORIES)
const ask = (...keys) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask',
  permissionDecisionReason: REASON_PREFIX + keys.map((k) => LABEL.get(k)).join('; ') } })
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

test('fastRule: literal text first, at most one open-ended repeat, a short fixed tail; when in doubt, not fast', () => {
  const fast = [
    ['^git\\s+push\\b.*\\bmain\\b'], ['\\bterraform\\s+(apply|destroy)\\b'], ['psql\\b.*\\b(update|delete|insert)\\b'], ['^aws\\s+s3\\s+rm\\b'],
    ['(?:^|[;&|]\\s*)npm\\s+publish\\b'], ['kubectl\\s+(apply|delete)\\s.*prod'], ['deploy\\.sh\\s+prod'], ['make\\s+release\\b', 'i'],
    ['psql\\b.*\\bupdate\\b', 's'], ['psql\\b.*\\bupdate\\b', 'imsu'], ['psql\\b.*?\\bupdate\\b'], ['psql.{0,40}update'], ['psql.*'], ['psql\\s+'],
    ['git\\s+(?:-f\\s+)?push'], ['psql(?!-)\\s.*y'], ['xy'], ['(?:\\S*/)?deploy\\.sh\\s+prod\\b'], ['(?:\\S*/)?ab\\s+\\S+\\s+x'],
    ['(?:[\\w.-]*/)?make\\s+release\\b'], ['git\\s+push\\s+-\\S+\\s.*main'],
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
    // A path prefix is the costly part: nothing open-ended after it, nothing reading on in its word.
    ['(?:\\S*/)?ab.*cd', '', 'repeats'], ['(?:\\S*/)?ab\\S*\\s', '', 'repeats'], ['(?:.*/)?ab', '', 'prefix'],
  ]
  for (const [src, flags = ''] of fast) assert.equal(fastShape(src, flags), null, `${src} /${flags}`)
  for (const [src, flags, why] of slow) {
    assert.equal(fastShape(src, flags), why, `${src} /${flags}`)
    assert.equal(fastRule(src, flags), false, `${src} /${flags}`)
  }
  assert.equal(fastRule(fast[0][0]), true)
  // compilePolicy marks each rule, and counts the fast ones.
  const p = compilePolicy({ rules: [{ match: 'psql\\b.*\\bupdate\\b' }, { match: '.*deploy' }, { match: 'npm\\s+publish', anywhere: true }] })
  assert.deepEqual(p.rules.map((r) => r.fast), [true, false, true])
  assert.equal(p.fastRules, 2)
})

test('the characters vetobench takes for blanks are exactly those \\s matches, under every flag', () => {
  for (const flags of ['', 'u', 'i', 'iu']) {
    const rx = new RegExp('^\\s$', flags)
    const engine = []
    for (let c = 0; c <= 0xffff; c++) if (rx.test(String.fromCharCode(c))) engine.push(c)
    assert.deepEqual(engine, WHITESPACE, flags)
  }
})

test('the text a policy\'s fast rules run on: 16 KiB with at most 4 of them, 8 KiB with at most 20, else 4 KiB', () => {
  assert.equal(MAX_FAST_RULE_TEXT, 16 * 1024)
  assert.equal(MAX_FAST_RULES, 20)
  assert.deepEqual(FAST_RULE_TEXT, [[4, 16 * 1024], [20, 8 * 1024]])
  assert.deepEqual([0, 1, 4, 5, 20, 21].map(fastRuleText), [16384, 16384, 16384, 8192, 8192, MAX_RULE_TEXT])
})

const psql = { match: 'psql\\b.*\\b(update|delete|insert)\\b' }
const slowRule = { match: '.*deploy\\.sh\\s+prod' }
/** A command of about n characters: a long comment, then the command. */
const long = (command, n) => `# ${fill('notes ', n - command.length - 3)}\n${command}`

test('a fast rule runs on a long command; a rule that is not fast is left out there, as before', () => {
  const cmd = long('psql -c "update t set a = 1"', 10 * 1024)
  assert.ok(cmd.length > MAX_RULE_TEXT && cmd.length <= MAX_FAST_RULE_TEXT)
  // The fast rule asks; the built-in category for a SQL write asks too.
  assert.deepEqual(askDecision(cmd, compilePolicy({ rules: [psql], unknownIsProd: false })).categories, ['custom'])
  // A rule that is not fast is left out: nothing else asks, so the command is one vetobench could not check.
  const quiet = long('ls -la', 10 * 1024)
  assert.deepEqual(askDecision(quiet, compilePolicy({ rules: [slowRule] })), { categories: [UNCHECKED], owner: null })
  // With both, the slow one is still left out: a match of the fast one is the answer, and without one, unchecked.
  const both = compilePolicy({ rules: [psql, slowRule], unknownIsProd: false })
  assert.deepEqual(askDecision(cmd, both).categories, ['custom'])
  assert.deepEqual(askDecision(quiet, both).categories, [UNCHECKED])
  // With only fast rules, the check is complete: a harmless long command stays silent.
  assert.deepEqual(askDecision(quiet, compilePolicy({ rules: [psql] })), { categories: [], owner: null })
  // Past the fast limit, every rule is left out again.
  const longer = long('ls -la', MAX_FAST_RULE_TEXT + 10)
  assert.deepEqual(askDecision(longer, compilePolicy({ rules: [psql] })).categories, [UNCHECKED])
  // Up to 4 KiB, nothing changed: both rules run.
  assert.deepEqual(askDecision('cd /srv && ./deploy.sh prod', both).categories, ['custom'])
})

test('the tiers: 5 fast rules run on up to 8 KiB, 21 only on up to 4 KiB', () => {
  const rules = (n) => Array.from({ length: n }, (_, i) => ({ match: `tool${i}\\s+run\\b` }))
  for (const [n, size, runs] of [[4, 12 * 1024, true], [5, 12 * 1024, false], [5, 7 * 1024, true], [20, 7 * 1024, true], [21, 7 * 1024, false]]) {
    const cmd = long('tool0 run x', size)
    const want = runs ? ['custom'] : [UNCHECKED]
    assert.deepEqual(askDecision(cmd, compilePolicy({ rules: rules(n) })).categories, want, `${n} rules, ${size} characters`)
  }
})

test('fast rules give the same answers as their anchored regular expression, on generated text (all flags)', () => {
  const ALPHA = ['zq', 'zq', 'ZQ', ' ', '  ', '\t', '\n', '\r', ' ', ' ', '\v', ';', '&', '|', '(', '$(', ')', 'A=', 'x=1', 'B_2=a;b', '=',
    'a', 'do', 'DO', 'then', 'else', 'elſe', 'sudo', 'SUDO', 'ſudo', 'command', 'Command', 'timeout', 'TIMEOUT', '5', '10s', '3m', '9S',
    'ſ', 'K', '-', '😀', '\ud800', 'zq=1', ';zq', 'x;y=', '$', 'ab', '/', 'a/zq', '/zq']
  const RULES = ['zq', '\\bzq', '(?:^|[;&|]\\s*)zq', 'zq\\b.*\\bab', 'zq\\s+zq', '(?:\\S*/)?zq\\s+ab']
  const FLAGS = ['', 'i', 'm', 's', 'u', 'iu', 'imsu']
  const pairs = []
  for (const match of RULES) {
    for (const flags of FLAGS) {
      const p = compilePolicy({ rules: [{ match, flags }] })
      assert.equal(p.rules[0].fast, true, `${match} /${flags}`)
      pairs.push([`${match} /${flags}`, p, p.rules[0].rx])
    }
  }
  const r = rng(20261130)
  let matched = 0
  for (let i = 0; i < 2500; i++) {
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
  // A run of NAME=value whose names are the rule's literal text, cut off from any command start: the rule matches at each
  // name, and the anchor walked back through the whole run from each (seconds at 16 KiB); now each place is looked up
  // once. With `;` in the values, every name is behind a command start, and the anchored expression tried the rule from
  // each of them: about 0.3 s at 4 KiB and over ten seconds at 16 KiB.
  for (const [text, want] of [['-' + fill('psql=1 ', 16 * 1024 - 8) + ' update', []], [fill('psql=; ', 16 * 1024 - 7) + ' update', ['custom']],
    [fill('psql=; ', 16 * 1024 - 7), []]]) {
    const [d, ms] = timed(() => askDecision(text, compilePolicy({ rules: [psql] })))
    assert.deepEqual(d.categories, want)
    assert.ok(ms < 3000, `${ms} ms`)
  }
  // The costliest shapes: a two-character literal with a tail that matches a long way into runs of its own character,
  // and a path prefix, which reads to the end of the word from every place in it.
  for (const [worst, runs] of [[(i) => ({ match: `ab.*a{11}${String.fromCharCode(99 + i)}` }), (n) => fill('ab' + 'aaa'.repeat(4), n)],
    [(i) => ({ match: `(?:\\S*/)?ab\\s+${String.fromCharCode(98 + i)}` }), (n) => `x${fill('/ab', n - 1)}`]]) {
    for (const [count, n] of [[1, 16 * 1024], [4, 16 * 1024], [20, 8 * 1024]]) {
      const policy = compilePolicy({ rules: Array.from({ length: count }, (_, i) => worst(i)) })
      assert.equal(policy.fastRules, count)
      const [d, ms] = timed(() => askDecision(runs(n), policy))
      assert.deepEqual(d.categories, [], `${count} rules`)
      assert.ok(ms < (count === 1 ? 3000 : 5000), `${count} rules at ${n} characters: ${ms} ms`)
    }
  }
})

test('hook run on a long command: a fast rule asks, a rule that is not fast makes it a command vetobench could not check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vetobench-long-'))
  try {
    const run = (rules, command) => {
      const file = join(dir, 'policy.json')
      writeFileSync(file, JSON.stringify({ rules, unknownIsProd: false }))
      const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })
      const r = spawnSync(process.execPath, [BIN, 'hook', 'run', '--policy', file], { input, encoding: 'utf8' })
      assert.deepEqual([r.status, r.stderr], [0, ''])
      return r.stdout === '' ? null : JSON.parse(r.stdout)
    }
    const cmd = long('cd /srv && ./deploy.sh prod', 12 * 1024)
    assert.deepEqual(run([{ match: '(?:\\S*/)?deploy\\.sh\\s+prod\\b' }], cmd), ask('custom'))
    assert.deepEqual(run([{ match: '.*deploy\\.sh\\s+prod' }], cmd), ask(UNCHECKED))
    assert.equal(run([{ match: '(?:\\S*/)?deploy\\.sh\\s+prod\\b' }], long('ls -la', 12 * 1024)), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('policy check says which rules run on long commands, by reference only', () => {
  const r = checkPolicy({ rules: [psql, slowRule, { match: '(?:\\S*/)?deploy\\.sh\\s+prod\\b' }, { match: 'zzleak\\s.*x\\s.*y' }] })
  assert.deepEqual(r.longCommands, { limit: 16384, rules: 4, fast: 2, shortOnly: { ref: 'rules[1], rules[3]', refs: 2 } })
  assert.deepEqual(r.findings.filter((f) => f.section === 'long').map((f) => [f.ref, f.code, f.level]),
    [['rules[1]', 'short-commands-only', 'note'], ['rules[3]', 'short-commands-only', 'note']])
  const text = renderPolicyCheck(r, '9')
  assert.match(text, /\nLong commands: 2 of 4 rules run on commands of up to 16 KiB, the others on up to 4 KiB \(heredoc bodies cut out\):\n {2}note {2}rules\[1\] {2}runs only on commands of up to 4 KiB: on a longer one the hook asks "Command vetobench could not check" unless something else asks; to run it on longer commands, start it with literal text and use at most one open-ended repeat\n/)
  assert.ok(!text.includes('zzleak') && !JSON.stringify(r).includes('zzleak'))
  // All fast: one line. Too many fast rules for any tier: a note on the list, and every rule runs on up to 4 KiB.
  assert.match(renderPolicyCheck(checkPolicy({ rules: [psql] }), '9'), /\nLong commands: every rule runs on commands of up to 16 KiB \(heredoc bodies cut out\)\.\n/)
  const many = checkPolicy({ rules: Array.from({ length: 21 }, (_, i) => ({ match: `tool${i}\\s+run` })) })
  assert.deepEqual(many.longCommands, { limit: 4096, rules: 21, fast: 21, shortOnly: { ref: null, refs: 0 } })
  assert.deepEqual(many.findings.filter((f) => f.section === 'long').map((f) => [f.ref, f.code]), [['rules', 'too-many-fast-rules']])
  assert.match(renderPolicyCheck(many, '9'), /\nLong commands: every rule runs only on commands of up to 4 KiB \(heredoc bodies cut out\):\n {2}note {2}rules {2}21 rules could run on longer commands, more than 20: so every rule runs only on commands of up to 4 KiB\n/)
  // No rules, no section.
  assert.equal(checkPolicy({}).longCommands, null)
  assert.ok(!renderPolicyCheck(checkPolicy({}), '9').includes('Long commands'))
})
