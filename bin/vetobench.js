#!/usr/bin/env node
// vetobench: who approved your coding agent's actions? Local only: this program makes no network calls.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { GATES, SHAPES, scanAll, auditSettings } from '../src/analyze.js'
import { renderMarkdown, renderShare, renderSvg, unusedLine } from '../src/render.js'
import { loadAllowRules, attributeCommand } from '../src/attribution.js'
import { ruleScopes } from '../src/settings.js'
import { SECRET_CATEGORIES, scanSecrets } from '../src/secrets.js'
import { replayCommand } from '../src/replay.js'
import { fixCommand } from '../src/fix.js'
import { checkSettingsCommand } from '../src/check-settings.js'
import { driftCommand } from '../src/drift.js'
import { doctorCommand } from '../src/doctor.js'
import { hookCommand } from '../src/hook.js'
import { mcpCommand } from '../src/mcp.js'
import { graphCommand } from '../src/graph.js'
import { scrubCommand } from '../src/scrub.js'
import { headlessCommand } from '../src/headless.js'
import { policyCommand } from '../src/policy.js'

// One source of truth: the version in package.json (the release workflow checks the tag against it).
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const HELP = `vetobench ${VERSION}: who approved your coding agent's actions?

Usage: npx vetobench [transcripts-dir] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--rules settings.json]... [--json]

  transcripts-dir   default: ~/.claude/projects
  --since / --until window by UTC day (until is exclusive)
  --rules FILE      match approvals against this settings file's allow-rules instead of your current ones
                    (repeatable; use the settings that were in effect for the window)
  --json            aggregates as JSON (safe to share: counts only)
  --md              the card as markdown, to paste into an issue or a post
  --share           the markdown card, then a link to a prefilled GitHub issue (you open it)
  --svg FILE        also write the card as a 1200x630 SVG image; --force replaces FILE
  --secrets         also count passwords, keys and tokens left in the transcripts (reads every line: slower)

  replay            how often "ask before production writes" would have asked (vetobench replay --help)
  fix               remove secret, wildcard and never-used allow-rules; a dry run unless --write (vetobench fix --help)
  check-settings    for CI: fail on allow-rules with a secret, a broad wildcard or bare Bash (vetobench check-settings --help)
  drift             who approved your agent's actions, week by week (vetobench drift --help)
  doctor            a checkup of your permission settings in counts; --ci exits 1 on a high finding (vetobench doctor --help)
  hook              have Claude Code ask you before the commands replay counts; a dry run unless --write (vetobench hook --help)
  policy check FILE check a replay or hook policy file before you install it: which categories still ask, slow
                    patterns, owners that never match; exits 1 on a problem (vetobench policy --help)
  mcp               your MCP servers, the rules that allow their tools, and who approved their calls (vetobench mcp --help)
  graph             a local HTML report of who approved your agent's actions, day by day (vetobench graph --help)
  scrub             redact secrets left in plain text in your transcripts; a dry run unless --write (vetobench scrub --help)
  headless          who approved your agent's actions in claude -p and SDK runs, and what was refused for want of an
                    approver (vetobench headless --help)

Reads files on this machine and prints counts. Nothing is sent anywhere.`

function parseArgs(argv) {
  const o = { dir: join(homedir(), '.claude', 'projects'), since: null, until: null, rules: [], json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') o.json = true
    else if (a === '--since' || a === '--until') {
      const v = argv[++i]
      if (!v || v.startsWith('-')) throw new Error(`${a} needs a date, YYYY-MM-DD`)
      o[a.slice(2)] = v
    }
    else if (a === '--md') o.md = true
    else if (a === '--share') o.share = true
    else if (a === '--svg') o.svg = argv[++i] ?? ''
    else if (a === '--force') o.force = true
    else if (a === '--rules') {
      if (!argv[i + 1]) throw new Error('--rules needs a settings file')
      o.rules.push(argv[++i])
    }
    else if (a === '--secrets') o.secrets = true
    else if (a === '-h' || a === '--help') o.help = true
    else if (a === '--version') o.version = true
    else if (!a.startsWith('-')) {
      if (o.dirGiven) throw new Error('give one transcripts directory')
      o.dir = a
      o.dirGiven = true
    }
    else throw new Error(`unknown option: ${a}`)
  }
  for (const k of ['since', 'until']) {
    if (o[k] && !/^\d{4}-\d{2}-\d{2}$/.test(o[k])) throw new Error(`--${k} must be YYYY-MM-DD`)
  }
  if ([o.json, o.md, o.share].filter(Boolean).length > 1) throw new Error('choose one of --json, --md and --share')
  if (o.svg !== undefined && (!o.svg || o.svg.startsWith('-'))) throw new Error('--svg needs an output file, e.g. --svg card.svg')
  if (o.force && o.svg === undefined) throw new Error('--force only applies to --svg')
  return o
}

const pct = (n, d) => (d ? ((n / d) * 100).toFixed(n / d < 0.001 && n > 0 ? 3 : 1) + '%' : '-')
const num = (n) => n.toLocaleString('en-US')

/** "python3 12 · ssh 3 · +2 more": the largest families first. Keys are fixed names from BROAD, never commands. */
function familyList(byFamily, top = 5) {
  const f = Object.entries(byFamily).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const shown = f.slice(0, top).map(([k, n]) => `${k} ${num(n)}`)
  if (f.length > top) shown.push(`+${f.length - top} more`)
  return shown.join(' · ')
}

function render(t, rules) {
  const d = t.withDecision
  const g = (k) => t.gates[k] || 0
  const staticTotal = g('rule') + g('rules-compound') + g('static-other')
  const lines = []
  lines.push(`vetobench ${VERSION}: who approved your agent's actions`)
  lines.push(`${num(t.files)} transcripts · ${t.firstTs || '?'} to ${t.lastTs || '?'} · ${num(d)} of ${num(t.toolResults)} tool calls carry a recorded decision`)
  lines.push('')
  if (!d) {
    lines.push('No recorded permission decisions found. Claude Code records them from about v2.1.306 onward.')
    lines.push(...secretLines(t.secrets, t.files))
    return lines.join('\n')
  }
  const width = Math.max(...GATES.map(([, label]) => label.length))
  for (const [key, label] of GATES) {
    if (!g(key)) continue
    lines.push(`  ${label.padEnd(width)}  ${num(g(key)).padStart(9)}  ${pct(g(key), d).padStart(7)}`)
  }
  lines.push('')
  lines.push(`Static rules approved ${pct(staticTotal, d)}, the AI classifier ${pct(g('classifier'), d)}, you ${num(g('human'))} action(s).`)
  if (g('answer')) lines.push(`(${num(g('answer'))} answers to the agent's own questions are not counted as approvals.)`)
  if (t.repeats) lines.push(`(${num(t.repeats)} repeated record(s) of the same tool call, copied into another transcript, were counted once.)`)
  const wc = t.wildcard
  // The lower of the two matchings (plain prefix, word boundary) is the honest "at least".
  const wcAtLeast = Math.min(wc.actions, wc.wordBoundary ?? wc.actions)
  if (wcAtLeast) {
    lines.push(`At least ${num(wcAtLeast)} static-approved shell action${wcAtLeast === 1 ? '' : 's'} relied on a wildcard ` +
      `interpreter or remote rule (${familyList(wc.byFamily)}).`)
  }
  const shapes = SHAPES.filter(([k]) => t.byShape[k].withDecision)
  if (shapes.length > 1) {
    lines.push('')
    lines.push('Where the agent was running:')
    const w = Math.max(...shapes.map(([, label]) => label.length))
    for (const [key, label] of shapes) {
      const s = t.byShape[key]
      const sg = (k) => s.gates[k] || 0
      const st = sg('rule') + sg('rules-compound') + sg('static-other')
      lines.push(`  ${label.padEnd(w)}  ${num(s.withDecision).padStart(9)}  ${pct(s.withDecision, d).padStart(7)}   ` +
        `rules ${pct(st, s.withDecision)} · classifier ${pct(sg('classifier'), s.withDecision)} · you ${num(sg('human'))}`)
    }
  }
  const unused = unusedLine(t.ruleUse)
  if (rules.files || unused) lines.push('')
  if (rules.files) {
    lines.push(`Your allow-rules now: ${num(rules.allow)} allow in ${num(rules.files)} settings file(s) · ${num(rules.deny)} deny · ` +
      `${num(rules.ask)} ask · ${num(rules.wildcard)} wildcard interpreter/remote rule(s) · ${num(rules.secret)} with a secret inline`)
  }
  if (unused) lines.push(unused)
  lines.push(...secretLines(t.secrets, t.files))
  lines.push(...nextSteps(t, rules))
  lines.push('')
  lines.push('Not counted: approvals you give in chat. Nothing left this machine.')
  return lines.join('\n')
}

// What to do about the card: one line per command, shown only when the card found something it would change.
// No counts here: fix and scrub judge with their own rules, so their numbers can differ from the card's.
function nextSteps(t, rules) {
  const out = []
  if ((t.ruleUse && t.ruleUse.unused) || rules.wildcard || rules.secret) {
    out.push('  npx vetobench fix        shows which allow-rules it would remove: never used, broad wildcards, secrets inside.')
    out.push('                           Nothing changes until you add --write; every file is backed up first.')
  }
  if (t.secrets && Object.values(t.secrets.byCategory || {}).some(Boolean)) {
    out.push('  npx vetobench scrub      shows which secret values it would redact in your transcripts (rotate them anyway).')
  }
  out.push(`  npx vetobench doctor     a checkup of your permission settings${rules.files && !rules.deny ? ' (you have no deny rules)' : ''}.`)
  out.push('  vetobench hook install   asks you before production writes, CI triggers and pushes to main.')
  return ['', 'What you can do next:', ...out]
}

// Counts per fixed category, never values. Without --secrets, one line says how to get them.
function secretLines(s, files) {
  if (!s) return ['', 'Run with --secrets to also count passwords, keys and tokens left in your transcripts.']
  const rows = SECRET_CATEGORIES.filter(([k]) => s.byCategory[k])
  if (!rows.length) return ['', 'Secrets left in your transcripts: none of the known shapes found.']
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0)
  const w = Math.max(...rows.map(([, label]) => label.length))
  return ['', `Secrets left in your transcripts: ${num(sum(s.byCategory))} occurrence(s) of ${num(sum(s.distinctByCategory))} distinct ` +
    `value(s), in ${num(s.transcriptsWithSecrets)} of ${num(files)} transcripts`,
  ...rows.map(([k, label]) => `  ${label.padEnd(w)}  ${num(s.byCategory[k]).padStart(9)}  ${num(s.distinctByCategory[k]).padStart(7)} distinct`),
  'These sit in plain text in ~/.claude/projects. Consider rotating them and lowering cleanupPeriodDays.']
}

const SVG_EXISTS = 'the --svg file already exists; pass --force to replace it'

// 'wx' refuses an existing file atomically. Errors name the code only, not the path.
function writeSvg(file, svg, force) {
  try {
    writeFileSync(file, svg, { flag: force ? 'w' : 'wx' })
  } catch (e) {
    throw new Error(e.code === 'EEXIST' ? SVG_EXISTS : `could not write the --svg file (${e.code || 'error'})`)
  }
  console.error('vetobench: wrote the 1200x630 SVG card. Look it over before you post it.')
}

async function main() {
  if (process.argv[2] === 'replay') {
    return console.log(await replayCommand(process.argv.slice(3), { version: VERSION, defaultDir: join(homedir(), '.claude', 'projects') }))
  }
  if (process.argv[2] === 'fix') {
    const { text, code } = await fixCommand(process.argv.slice(3), { version: VERSION, defaultDir: join(homedir(), '.claude', 'projects'),
      home: homedir(), cwd: process.cwd() })
    console.log(text)
    process.exitCode = code
    return
  }
  if (process.argv[2] === 'check-settings') {
    const { text, code } = checkSettingsCommand(process.argv.slice(3), { version: VERSION, cwd: process.cwd() })
    console.log(text)
    process.exitCode = code
    return
  }
  if (process.argv[2] === 'drift') {
    return console.log(await driftCommand(process.argv.slice(3), { version: VERSION, defaultDir: join(homedir(), '.claude', 'projects') }))
  }
  if (process.argv[2] === 'doctor') {
    const { text, code } = await doctorCommand(process.argv.slice(3), { version: VERSION, defaultDir: join(homedir(), '.claude', 'projects'),
      home: homedir(), cwd: process.cwd() })
    console.log(text)
    process.exitCode = code
    return
  }
  if (process.argv[2] === 'hook') {
    // `hook run` is the Claude Code hook itself: it prints the "ask" JSON or nothing, and always exits 0.
    const { text, code } = await hookCommand(process.argv.slice(3), { version: VERSION, home: homedir(), cwd: process.cwd(), stdin: () => process.stdin })
    if (text) console.log(text)
    process.exitCode = code
    return
  }
  if (process.argv[2] === 'policy') {
    const { text, code } = policyCommand(process.argv.slice(3), { version: VERSION, cwd: process.cwd() })
    console.log(text)
    process.exitCode = code
    return
  }
  if (process.argv[2] === 'mcp') {
    return console.log(await mcpCommand(process.argv.slice(3), { version: VERSION, defaultDir: join(homedir(), '.claude', 'projects'), home: homedir(), cwd: process.cwd() }))
  }
  if (process.argv[2] === 'graph') {
    return console.log(await graphCommand(process.argv.slice(3), { version: VERSION, defaultDir: join(homedir(), '.claude', 'projects') }))
  }
  if (process.argv[2] === 'headless') {
    return console.log(await headlessCommand(process.argv.slice(3), { version: VERSION, defaultDir: join(homedir(), '.claude', 'projects') }))
  }
  if (process.argv[2] === 'scrub') {
    const { text, code } = await scrubCommand(process.argv.slice(3), { version: VERSION, defaultDir: join(homedir(), '.claude', 'projects'), home: homedir() })
    console.log(text)
    process.exitCode = code
    return
  }
  const o = parseArgs(process.argv.slice(2))
  if (o.help) return console.log(HELP)
  if (o.version) return console.log(VERSION)
  if (!existsSync(o.dir) || !statSync(o.dir).isDirectory()) throw new Error(`no transcripts directory at ${o.dir}`)
  if (o.svg && !o.force && existsSync(o.svg)) throw new Error(SVG_EXISTS) // fail before a long scan
  // Current settings: the global file, the files of this folder, and the files of every project a counted session ran in
  // (found from the folder each transcript records). Paths are never echoed: folder names can carry project names.
  const scopes = ruleScopes({ home: homedir(), fallback: process.cwd(), load: loadAllowRules })
  const given = o.rules.length ? loadAllowRules(o.rules) : null
  if (given && given.unreadable) throw new Error(`--rules: ${given.unreadable} of ${o.rules.length} file(s) could not be read as JSON`)
  // A session's commands are matched against the rules in effect for it: global plus its own project's, or the
  // --rules files pooled. used collects every rule that matched, to count the ones that never approved anything.
  const used = new Set()
  const attribute = given ? (c) => attributeCommand(c, given.rules, used) : (c, cwd) => attributeCommand(c, scopes.rulesFor(cwd), used)
  const totals = await scanAll(o.dir, { since: o.since, until: o.until, attribute })
  for (const cwd of totals.state.cwds) scopes.rulesFor(cwd) // also read projects that had no rule-approved shell command
  const shell = given ? given.rules : scopes.rules()
  totals.ruleUse = { shellRules: shell.length, unused: shell.filter((r) => !used.has(r)).length, from: given ? 'rules' : 'settings' }
  if (o.secrets) totals.secrets = await scanSecrets(o.dir, { since: o.since, until: o.until }) // the md/share cards read it too
  const rules = auditSettings(scopes.files())
  if (o.svg) writeSvg(o.svg, renderSvg(totals, { version: VERSION }), o.force)
  if (o.md) return console.log(renderMarkdown(totals, rules, { version: VERSION }))
  if (o.share) return console.log(renderShare(totals, rules, { version: VERSION }))
  if (o.json) {
    const { files, toolResults, withDecision, repeats, gates, humanByTool, firstTs, lastTs, byShape, shapeFiles, secrets, ruleUse } = totals
    const wildcard = { ...totals.wildcard, rules: shell.length }
    return console.log(JSON.stringify({ vetobench: VERSION, files, toolResults, withDecision, repeats, firstTs, lastTs, gates, humanByTool, byShape, shapeFiles, rules, ruleUse, wildcard,
      ...(secrets && { secrets }) }, null, 2))
  }
  console.log(render(totals, rules))
}

main().catch((e) => {
  console.error(`vetobench: ${e.message}`)
  process.exit(1)
})
