// The deadline of hook run: past it, the check stops between patterns and asks about the command as one vetobench could
// not check. replay, policy check and hook test have none, so their answers never depend on time. Every command and rule
// here is synthetic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { BUILT_IN, CATEGORIES, UNCHECKED, askDecision, commandDecision, compilePolicy, replayCommand } from '../src/replay.js'
import { HOOK_BUDGET_MS, HOOK_TIMEOUT, REASON_PREFIX, hookDecision, runHook } from '../src/hook.js'
import { checkPolicy, renderPolicyCheck } from '../src/policy.js'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'replay')
const LABEL = new Map(CATEGORIES)
const ask = (...keys) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask',
  permissionDecisionReason: REASON_PREFIX + keys.map((k) => LABEL.get(k)).join('; ') } })
const payload = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })
const NOT_CHECKED = { categories: [UNCHECKED], owner: null }
/** [result, milliseconds] */
function timed(f) {
  const t0 = process.hrtime.bigint()
  const r = f()
  return [r, Number(process.hrtime.bigint() - t0) / 1e6]
}
/** Runs f while Date.now() jumps an hour forward on every call: a clock that any deadline would notice at once. */
async function racingClock(f) {
  const real = Date.now
  let t = real()
  Date.now = () => (t += 3600 * 1000)
  try {
    return await f()
  } finally {
    Date.now = real
  }
}
/** Counts the patterns of a compiled policy that run (its rules and ignore patterns), and calls tick after each one. */
function counted(policy, tick = () => {}) {
  const count = { runs: 0 }
  const wrap = (rx) => {
    const test = rx.test.bind(rx)
    rx.test = (s) => {
      count.runs += 1
      try {
        return test(s)
      } finally {
        tick()
      }
    }
  }
  for (const r of policy.rules) wrap(r.rx)
  for (const rx of policy.ignore) wrap(rx)
  return count
}

// Many rules that are each a little slow on this command (two broad repeats in a row, a few milliseconds each), then one
// that matches. With no deadline the last rule always answers.
const CMD = 'a'.repeat(3000)
const RULES = [...Array.from({ length: 40 }, (_, i) => ({ match: `\\S*\\S*Z${i}` })), { match: 'aaa' }]

test('the budget sits well inside the time Claude Code gives the hook', () => {
  assert.ok(HOOK_BUDGET_MS >= 1000 && HOOK_BUDGET_MS * 2 <= HOOK_TIMEOUT * 1000, `${HOOK_BUDGET_MS}`)
})

test('a deadline already past: the check stops before its first step and asks, even where something would have matched', () => {
  const past = Date.now() - 1
  // A push to main, which a built-in category asks about: the answer is the ask for a command vetobench could not check.
  assert.deepEqual(askDecision('git push origin main', compilePolicy({}), { deadline: past }), NOT_CHECKED)
  // A command an ignore pattern would skip: the deadline comes first, so it is asked about, never let through.
  assert.deepEqual(commandDecision('ls', compilePolicy({ ignore: ['^ls$'] }), { deadline: past }), NOT_CHECKED)
  assert.deepEqual(hookDecision(payload('ls'), compilePolicy({}), { deadline: past }), ask(UNCHECKED))
  // With every category off and no rules, the last check before the answer still stops it.
  const allOff = compilePolicy({ disable: CATEGORIES.map(([k]) => k).slice(0, BUILT_IN) })
  assert.equal(allOff.detectors.length, 0)
  assert.deepEqual(askDecision('ls', allOff, { deadline: past }), NOT_CHECKED)
  // What the hook never checks stays silent: another tool, an empty command.
  assert.equal(hookDecision({ ...payload('ls'), tool_name: 'Read' }, compilePolicy({}), { deadline: past }), null)
  assert.equal(hookDecision(payload('  '), compilePolicy({}), { deadline: past }), null)
  // A deadline far away changes nothing.
  const later = Date.now() + 60 * 60 * 1000
  for (const cmd of ['git push origin main', 'ls', 'npm publish']) {
    assert.deepEqual(commandDecision(cmd, compilePolicy({}), { deadline: later }), commandDecision(cmd, compilePolicy({})), cmd)
  }
})

test('many moderately slow rules: past the deadline the check stops between them and asks, instead of running on', async () => {
  const policy = compilePolicy({ rules: RULES })
  // One rule's time, warm (the fastest of three tries).
  const one = Math.min(...[0, 1, 2].map((k) => timed(() => askDecision(CMD, compilePolicy({ rules: [RULES[k]] })))[1]))
  // Without a deadline the last rule answers, however long the others take.
  assert.deepEqual(askDecision(CMD, policy), { categories: ['custom'], owner: null })
  assert.deepEqual(commandDecision(CMD, policy), { categories: ['custom'], owner: null })
  // A deadline that passes while the rules run (about three rules' time, of the 40): the ask for a command vetobench
  // could not check, not the last rule's category, and not silence. It stops before the last rule (counted, not timed:
  // about three run, and all 40 would need each to run more than ten times faster than it just did). The next test
  // counts exactly where it stops, on a clock of its own.
  const budget = Math.max(5, Math.ceil(3 * one))
  const ran = counted(policy)
  assert.deepEqual(askDecision(CMD, policy, { deadline: Date.now() + budget }), NOT_CHECKED)
  assert.ok(ran.runs < RULES.length, `${ran.runs} of ${RULES.length} rules ran`)
  // Through ignore patterns too: many slow ones that never match (anchored with ^, as a rule is at command starts), then
  // the rules.
  const ignoring = compilePolicy({ ignore: RULES.slice(0, 40).map((r) => `^${r.match}`), rules: [RULES[40]] })
  assert.deepEqual(commandDecision(CMD, ignoring), { categories: ['custom'], owner: null })
  const skipped = counted(ignoring)
  assert.deepEqual(commandDecision(CMD, ignoring, { deadline: Date.now() + budget }), NOT_CHECKED)
  assert.ok(skipped.runs < 40, `${skipped.runs} of 40 ignore patterns ran`)
  // hook run itself, with that budget from its own start (reading its input and the policy file included).
  const dir = mkdtempSync(join(tmpdir(), 'vetobench-deadline-'))
  try {
    const file = join(dir, 'policy.json')
    writeFileSync(file, JSON.stringify({ rules: RULES }))
    const stdin = () => Readable.from([JSON.stringify(payload(CMD))])
    assert.deepEqual(JSON.parse(await runHook(['--policy', file], { stdin, budget })), ask(UNCHECKED))
    // With its own budget, which these rules stay well inside, hook run gives the last rule's answer.
    assert.deepEqual(JSON.parse(await runHook(['--policy', file], { stdin })), ask('custom'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the deadline is checked before each rule and ignore pattern: on a clock that moves only as they run, exactly the ones before it run', () => {
  const real = Date.now
  let t = 0
  Date.now = () => t
  try {
    // Each pattern takes one second of this clock. With the deadline at 3.5 s, the first four start in time (at 0, 1, 2
    // and 3 s); the fifth would start at 4 s, so the check stops there and asks.
    const policy = compilePolicy({ rules: RULES })
    const ran = counted(policy, () => { t += 1000 })
    assert.deepEqual(askDecision('aaa', policy, { deadline: 3500 }), NOT_CHECKED)
    assert.equal(ran.runs, 4)
    t = 0
    const ignoring = compilePolicy({ ignore: RULES.slice(0, 40).map((r) => `^${r.match}`), rules: [RULES[40]] })
    const skipped = counted(ignoring, () => { t += 1000 })
    assert.deepEqual(commandDecision('aaa', ignoring, { deadline: 3500 }), NOT_CHECKED)
    assert.equal(skipped.runs, 4)
    // Without a deadline every rule runs, and the last one answers.
    t = 0
    ran.runs = 0
    assert.deepEqual(askDecision('aaa', policy), { categories: ['custom'], owner: null })
    assert.equal(ran.runs, RULES.length)
  } finally {
    Date.now = real
  }
})

test('replay, policy check and the hook without a deadline give the same answers on a clock that races', async () => {
  const policy = compilePolicy({ rules: RULES, ignore: ['^zzskip\\b'] })
  const commands = [CMD, 'git push origin main', 'zzskip now', 'ls -la', 'npm publish']
  const want = commands.map((c) => [askDecision(c, policy), commandDecision(c, policy), hookDecision(payload(c), policy)])
  const opts = { version: '9.9.9', defaultDir: FIXTURES }
  const replay = [await replayCommand([], opts), await replayCommand(['--json'], opts)]
  const raw = { rules: RULES.slice(0, 3), ignore: ['^zzskip\\b'], branches: ['main', 'release/*'] }
  const check = renderPolicyCheck(checkPolicy(raw), '9')
  await racingClock(async () => {
    // The clock does move: a deadline an hour away has passed by the first check.
    assert.deepEqual(askDecision('ls', compilePolicy({}), { deadline: Date.now() + 60 * 1000 }), NOT_CHECKED)
    assert.deepEqual(commands.map((c) => [askDecision(c, policy), commandDecision(c, policy), hookDecision(payload(c), policy)]), want)
    assert.deepEqual([await replayCommand([], opts), await replayCommand(['--json'], opts)], replay)
    assert.equal(renderPolicyCheck(checkPolicy(raw), '9'), check)
  })
})
