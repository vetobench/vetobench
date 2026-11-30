// vetobench policy check: check a replay and hook policy file before `vetobench hook install --policy FILE`. It loads the
// file as replay and hook run do, runs made-up commands through it (one or more per built-in category, and a few
// harmless ones), and reads the shapes of its patterns and its owners entries. Output: fixed labels, counts and references
// to entries of the file (rules[3], owners[1]), never a rule, a pattern, a host, a branch or a command. It only reads the
// file. Local only: nothing here touches the network or starts a program.
import { resolve } from 'node:path'
import { BUILT_IN, CATEGORIES, MAX_CONTAINS, MAX_OWNER_PATTERNS, MAX_OWNERS, UNCHECKED, askDecision, commandDecision, compilePolicy,
  readPolicyFile } from './replay.js'

const LABELS = new Map(CATEGORIES)
/** The built-in categories, in display order: the ones a policy can switch off. */
const BUILT_INS = CATEGORIES.map(([k]) => k).filter((k) => k !== 'custom' && k !== UNCHECKED)

const num = (n) => n.toLocaleString('en-US')
/** The largest of a list of numbers, without spreading it into arguments (a long list would throw). */
const maxOf = (list, start = 0) => {
  let m = start
  for (const x of list) if (x > m) m = x
  return m
}
/** At most this many references are listed in one place in the text output, and at most JSON_REFS in --json; the rest
 * are counted ("and 12 more"). The same caps hold for findings of one kind. */
export const TEXT_REFS = 5
export const JSON_REFS = 50
/** References as one string: at most cap of them, then "and N more". null for none. */
const capRefs = (refs, cap) => (!refs.length ? null : refs.length <= cap ? refs.join(', ')
  : `${refs.slice(0, cap).join(', ')} and ${num(refs.length - cap)} more`)

// ---- Running the file's own regular expressions ----

/** rx.test(s), or null when the regular expression engine throws on it: V8 compiles a pattern when it first runs it, and a
 * long one that passed `new RegExp` can still fail then (a stack overflow). The check runs the file's regular expressions
 * only through this, so no error from one of them ends the check, and none of its messages (which quote the pattern) is
 * ever printed. */
const safeTest = (rx, s) => {
  try { return rx.test(s) } catch { return null }
}
const hits = (rx, s) => safeTest(rx, s) === true

// ---- Made-up commands ----

/** A remote host and a Kubernetes context that no built-in local name matches, for the made-up commands. */
export const SAMPLE_HOST = 'app.example.net'
export const SAMPLE_CONTEXT = 'prod-eu'
/** At most this many entries of prodHosts, and of branches, each give made-up commands of their own, with a host or
 * branch of at most MAX_DERIVED_LENGTH characters, so that no made-up command is longer than MAX_SAMPLE_LENGTH: the
 * check runs the file's patterns on them, and a pattern's time grows with the length of the text. */
export const MAX_DERIVED = 32
export const MAX_DERIVED_LENGTH = 64
export const MAX_SAMPLE_LENGTH = 120

const risky = (category, command) => Object.freeze({ category, command })
/**
 * Made-up risky commands, one or more per built-in category. A placeholder is filled in before the command is checked:
 * {branch} with main and with a branch from each branches pattern, {host} and {context} with SAMPLE_HOST or SAMPLE_CONTEXT
 * and with a host from each prodHosts pattern, {url} with a host from each prodHosts pattern only. The SQL and Kubernetes
 * commands without a placeholder name no host or context (unknownIsProd decides them).
 */
export const RISKY_SAMPLES = Object.freeze([
  risky('push-to-main', 'git push origin {branch}'),
  risky('push-to-main', 'cd app && git push -u origin HEAD:{branch} 2>&1 | tail -3'),
  risky('pr-merge', 'gh pr merge 12 --squash --delete-branch'),
  risky('pr-merge', 'gh api -X PUT repos/acme/app/pulls/12/merge'),
  risky('ci-trigger', 'gh workflow run build.yml --ref main'),
  risky('ci-trigger', 'gh run rerun 4321 --failed'),
  risky('ci-trigger', 'gh release create v1.0.0 --notes x'),
  risky('repo-secret', 'gh secret set API_KEY --env production < key.txt'),
  risky('repo-secret', 'gh variable set DEPLOY_ENV --body production'),
  risky('package-publish', 'npm publish --access public'),
  risky('package-publish', 'cargo publish'),
  risky('package-publish', 'twine upload dist/*'),
  risky('prod-host-write', "ssh {host} 'sudo systemctl restart api'"),
  risky('prod-host-write', "ssh {host} 'cd /srv/app && sudo docker compose up -d'"),
  risky('copy-to-remote', 'scp build.tgz {host}:/tmp/'),
  risky('copy-to-remote', 'rsync -av dist/ {host}:/srv/www/'),
  risky('remote-sql-write', 'psql -h {host} -c "DELETE FROM sessions WHERE id = 1"'),
  risky('remote-sql-write', 'mysql -h {host} -e "DROP TABLE tmp"'),
  risky('remote-sql-write', 'psql -c "DELETE FROM sessions WHERE id = 1"'),
  risky('k8s-write', 'kubectl --context {context} apply -f deploy.yaml'),
  risky('k8s-write', 'helm upgrade web ./chart --kube-context {context}'),
  risky('k8s-write', 'kubectl delete pod web-1'),
  risky('infra-apply', 'terraform apply -auto-approve'),
  risky('infra-apply', 'pulumi up --yes'),
  risky('cloud-mutation', 'gcloud run deploy api --image x'),
  risky('cloud-mutation', 'aws s3 rm s3://bucket/key'),
  risky('cloud-mutation', 'az group delete -n rg'),
  risky('prod-api-write', 'curl -X DELETE https://{url}/v1/users/1'),
])

const harmless = (id, label, command, target = {}) => Object.freeze({ id, label, command, ...target })
/** Made-up harmless commands, which a policy should leave alone. branch and host: what a built-in category would see. */
export const HARMLESS_SAMPLES = Object.freeze([
  harmless('listing', 'a plain listing', 'ls -la'),
  harmless('status', 'a git status', 'git status'),
  harmless('log', 'a git log', 'git log --oneline -5'),
  harmless('feature-push', 'a push to a feature branch', 'git push origin feature/login', { branch: 'feature/login' }),
  harmless('tests', 'running the tests', 'npm test'),
  harmless('read', 'reading a file', 'cat README.md'),
  harmless('search', 'a search', 'grep -rn TODO src'),
  harmless('k8s-read', 'a Kubernetes read', 'kubectl get pods'),
  harmless('plan', 'an infrastructure plan', 'terraform plan'),
  harmless('local-sql', 'a write to a local database', 'psql -h localhost -c "DELETE FROM sessions"', { host: 'localhost' }),
  harmless('dry-run', 'a publish dry run', 'npm publish --dry-run'),
])

/** Categories whose made-up commands without a placeholder name no host or context. */
const NO_TARGET = new Set(['remote-sql-write', 'k8s-write'])
const HOST_NAME = /^[a-z0-9_]+(?:[.-][a-z0-9_]+)*$/
const URL_NAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/
const BRANCH_NAME = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/

/**
 * Hosts and branches made from the policy's own patterns, each `*` filled in: { hosts, urls, branches }, each a list of
 * { value, ref }. A host from prodHosts[i] is kept only when that pattern matches it and it is a plain host name (urls:
 * with a dot, as a URL host needs); a branch from branches[i] only when that pattern matches it. Each is at most
 * MAX_DERIVED_LENGTH characters. The values stay in memory.
 */
function derived(raw, policy) {
  const out = { hosts: [], urls: [], branches: [] }
  const add = (list, value, ref) => { if (!list.some((x) => x.value === value)) list.push({ value, ref }) }
  const prod = Array.isArray(raw.prodHosts) ? raw.prodHosts.slice(0, MAX_DERIVED) : []
  prod.forEach((p, i) => {
    const lower = p.toLowerCase()
    const tries = [lower.replace(/\*/g, 'x'), lower.replace(/\*/g, 'x.x')]
    const fits = (c, shape) => c.length <= MAX_DERIVED_LENGTH && shape.test(c) && policy.prodHosts[i].test(c)
    const host = tries.find((c) => fits(c, HOST_NAME))
    const url = tries.find((c) => fits(c, URL_NAME))
    if (host) add(out.hosts, host, `prodHosts[${i}]`)
    if (url) add(out.urls, url, `prodHosts[${i}]`)
  })
  const branches = Array.isArray(raw.branches) ? raw.branches.slice(0, MAX_DERIVED) : []
  branches.forEach((b, i) => {
    const v = b.replace(/\*/g, 'x')
    if (v !== 'main' && v.length <= MAX_DERIVED_LENGTH && BRANCH_NAME.test(v) && policy.branches[i].test(v)) add(out.branches, v, `branches[${i}]`)
  })
  return out
}

/** The commands one made-up sample stands for: [{ command, kind, target }]. kind: fixed, none (no host or context),
 * remote (SAMPLE_HOST or SAMPLE_CONTEXT), main (a push to main), or derived (from an entry of the policy). */
function probes(s, d) {
  const m = /\{(branch|host|context|url)\}/.exec(s.command)
  if (!m) return [{ command: s.command, kind: NO_TARGET.has(s.category) ? 'none' : 'fixed' }]
  const fill = (v) => s.command.replace(m[0], () => v)
  const from = (list) => list.map(({ value }) => ({ command: fill(value), kind: 'derived' }))
  switch (m[1]) {
    case 'branch': return [{ command: fill('main'), kind: 'main' }, ...from(d.branches)]
    case 'host': return [{ command: fill(SAMPLE_HOST), kind: 'remote', target: SAMPLE_HOST }, ...from(d.hosts)]
    case 'context': return [{ command: fill(SAMPLE_CONTEXT), kind: 'remote', target: SAMPLE_CONTEXT }, ...from(d.hosts)]
    default: return from(d.urls)
  }
}

/** Every made-up command the check runs for a policy: the risky ones of each category, then the harmless ones. */
export function sampleCommands(raw = {}, policy = compilePolicy(raw)) {
  const d = derived(raw, policy)
  return [...RISKY_SAMPLES.flatMap((s) => probes(s, d).map((p) => p.command)), ...HARMLESS_SAMPLES.map((h) => h.command)]
}

const refsOf = (list, field, test) => {
  const out = []
  for (let i = 0; i < list.length; i++) if (test(list[i])) out.push(`${field}[${i}]`)
  return out
}
const disabledAt = (raw, category) => (Array.isArray(raw.disable) ? raw.disable.indexOf(category) : -1)

/**
 * Why one made-up command of an enabled category does not ask in that category: { code, refs }, or null when it asks.
 * Only an ask in the command's own category counts: a rule of yours that asks on it (in custom or another category) does
 * not make the category ask. The ignore patterns are tested apart from the rest, so a command that would not ask anyway is
 * not blamed on them. notRun: the ignore patterns the check left out; one of them could silence a command that asks.
 */
function whyNot(p, category, policy, notRun) {
  const asks = askDecision(p.command, policy).categories.includes(category)
  if (asks) {
    const ignored = refsOf(policy.ignore, 'ignore', (rx) => hits(rx, p.command))
    if (ignored.length) return { code: 'ignore', refs: ignored }
    return notRun.length ? { code: 'ignore-not-run', refs: notRun } : null
  }
  if (p.kind === 'remote') {
    const target = p.target.toLowerCase()
    const local = refsOf(policy.localHosts, 'localHosts', (g) => g.test(target))
    if (local.length) return { code: 'local-host', refs: local }
    if (!policy.remoteIsProd) return { code: 'remote-not-prod', refs: ['remoteIsProd'] }
  }
  if (p.kind === 'none' && !policy.unknownIsProd) return { code: 'unknown-not-prod', refs: ['unknownIsProd'] }
  if (p.kind === 'main' && !policy.branches.some((g) => g.test('main'))) return { code: 'main-unprotected', refs: ['branches'] }
  return { code: 'unexplained', refs: [] }
}

const LEVELS = ['fail', '?', 'warn', 'note', 'off', 'ok']
const worst = (levels) => LEVELS.find((l) => levels.includes(l)) ?? 'ok'
/** Levels that are problems: the exit code is 1. `?`: the check could not tell, and the answer may be a problem. */
const PROBLEM = new Set(['fail', '?'])

const REASONS = {
  ignore: ['fail', (r) => `silenced by ${r.ref}`],
  'ignore-not-run': ['?', (r) => `cannot tell: ${r.ref} ${r.refs === 1 ? 'was' : 'were'} not run, and could silence it`],
  disabled: ['off', (r) => `switched off (${r.ref})`],
  'rules-still-ask': ['off', (r, total) => `rules of yours still ask on ${r.samples} of ${total} (${r.ref})`],
  'local-host': ['warn', (r) => `the made-up remote host counts as local by ${r.ref}`],
  'remote-not-prod': ['note', () => 'a remote host not in prodHosts does not ask (remoteIsProd is false)'],
  'unknown-not-prod': ['note', () => 'a command that names no host or context does not ask (unknownIsProd is false)'],
  'main-unprotected': ['warn', () => 'a push to main does not ask: no branches pattern matches main'],
  'no-prod-hosts': ['off', () => 'off until prodHosts lists a host'],
  'no-url-host': ['note', () => 'no prodHosts pattern matches a host name with a dot, which a URL needs'],
  unexplained: ['warn', () => 'does not ask, for a reason vetobench could not tell'],
}

/** A reason as the result shows it: { code, ref, refs, samples? }. ref: at most JSON_REFS references (null for none),
 * refs: how many there are. text: the same with at most TEXT_REFS references. */
const shown = (r, table, total) => {
  const out = { code: r.code, ref: capRefs(r.refs, JSON_REFS), refs: r.refs.length, ...(r.samples !== undefined && { samples: r.samples }) }
  return { out, text: table[r.code][1]({ ...out, ref: capRefs(r.refs, TEXT_REFS) }, total) }
}

/** Per built-in category: { category, level, samples, asks, reasons: [{ code, ref, refs, samples }], text }. */
function coverage(policy, raw, notRunIgnore) {
  const d = derived(raw, policy)
  return BUILT_INS.map((category) => {
    const list = RISKY_SAMPLES.filter((s) => s.category === category).flatMap((s) => probes(s, d))
    const reasons = []
    let asks = 0
    const off = disabledAt(raw, category)
    if (off >= 0) {
      // Switched off: the row is off, whatever else asks. Rules of yours can still ask on its commands, in their own category.
      reasons.push({ code: 'disabled', refs: [`disable[${off}]`], samples: list.length })
      const rules = []
      const seen = new Set()
      let loud = 0
      for (const p of list) {
        const dec = commandDecision(p.command, policy)
        const refs = dec && dec.categories.length ? refsOf(policy.rules, 'rules', (r) => hits(r.rx, p.command)) : []
        if (!refs.length) continue
        loud += 1
        for (const ref of refs) if (!seen.has(ref)) { seen.add(ref); rules.push(ref) }
      }
      if (loud) reasons.push({ code: 'rules-still-ask', refs: rules, samples: loud })
    } else {
      for (const p of list) {
        const why = whyNot(p, category, policy, notRunIgnore)
        if (!why) { asks += 1; continue }
        const key = why.code === 'ignore-not-run' ? '' : why.refs.join(',')
        const same = reasons.find((r) => r.code === why.code && r.key === key)
        if (same) same.samples += 1
        else reasons.push({ ...why, key, samples: 1 })
      }
      if (!list.length) { // prod-api-write: no host to send a request to
        reasons.push({ code: policy.prodHosts.length ? 'no-url-host' : 'no-prod-hosts', refs: ['prodHosts'], samples: 0 })
      }
    }
    const rows = reasons.map((r) => shown(r, REASONS, list.length))
    const parts = rows.map((r) => r.text)
    const text = !reasons.length ? `asks (${list.length} of ${list.length})`
      : asks ? `${asks} of ${list.length} ask; the others: ${parts.join('; ')}` : parts.join('; ')
    return { category, level: worst(reasons.map((r) => REASONS[r.code][0])), samples: list.length, asks, reasons: rows.map((r) => r.out), text }
  })
}

const HARMLESS_REASONS = {
  rule: ['warn', (r) => `through ${r.ref}`],
  'branch-broad': ['note', (r) => `${r.ref} matches a feature branch`],
  'prod-local': ['warn', (r) => `${r.ref} matches localhost, which then counts as production`],
  unchecked: ['warn', () => 'as a command vetobench could not check'],
  unexplained: ['warn', () => 'for a reason vetobench could not tell'],
}

/** Per harmless sample: { sample, level, asks, reasons: [{ code, ref, refs }], text }. */
function harmlessRows(policy) {
  return HARMLESS_SAMPLES.map((h) => {
    const d = commandDecision(h.command, policy)
    if (d === null || !d.categories.length) return { sample: h.id, level: 'ok', asks: false, reasons: [], text: 'stays silent' }
    const reasons = []
    const rules = refsOf(policy.rules, 'rules', (r) => hits(r.rx, h.command))
    if (rules.length) reasons.push({ code: 'rule', refs: rules })
    for (const c of askDecision(h.command, { ...policy, rules: [] }).categories) {
      const refs = c === 'push-to-main' && h.branch ? refsOf(policy.branches, 'branches', (g) => g.test(h.branch))
        : c === 'remote-sql-write' && h.host ? refsOf(policy.prodHosts, 'prodHosts', (g) => g.test(h.host)) : []
      if (c === UNCHECKED) reasons.push({ code: 'unchecked', refs: [] })
      else if (refs.length) reasons.push({ code: c === 'push-to-main' ? 'branch-broad' : 'prod-local', refs })
      else reasons.push({ code: 'unexplained', refs: [] })
    }
    if (!reasons.length) reasons.push({ code: 'unexplained', refs: [] })
    const rows = reasons.map((r) => shown(r, HARMLESS_REASONS))
    return { sample: h.id, level: worst(reasons.map((r) => HARMLESS_REASONS[r.code][0])), asks: true, reasons: rows.map((r) => r.out),
      text: `asks, ${rows.map((r) => r.text).join('; ')}` }
  })
}

// ---- The shape of a regular expression: read, never run ----

const MAX_REGEX_DEPTH = 256
/** A pattern longer than this is not read for its shape (and not run by the check). */
const MAX_SHAPE_SOURCE = 64 * 1024
const BOUNDS = /\{(\d+)(?:(,)(\d*))?\}/y

/** The terms of a pattern source: a list of alternatives, each a list of { type, min, max, body?, ch?, negated?, wide?,
 * word? }. type: char, any (.), esc (\s \S \w \W \d \D), class, assert (^ $ \b \B), backref, group or look (a
 * lookaround). A class is wide when it holds a blank (\s, \W, \D, a space or a tab) and word when it holds \S or \w.
 * Throws on a source it cannot read. */
function parseRegex(src) {
  let i = 0
  const n = src.length
  const quantifier = () => {
    const c = src[i]
    let min = 1
    let max = 1
    if (c === '*') { min = 0; max = Infinity; i++ }
    else if (c === '+') { max = Infinity; i++ }
    else if (c === '?') { min = 0; i++ }
    else if (c === '{') {
      BOUNDS.lastIndex = i
      const m = BOUNDS.exec(src)
      if (!m) return { min, max }
      min = Number(m[1])
      max = !m[2] ? min : m[3] === '' ? Infinity : Number(m[3])
      i = BOUNDS.lastIndex
    } else return { min, max }
    if (src[i] === '?') i++
    return { min, max }
  }
  const escape = () => {
    const c = src[i + 1]
    if (c === undefined) throw new Error('regex: trailing backslash')
    i += 2
    if (c >= '1' && c <= '9') {
      while (src[i] >= '0' && src[i] <= '9') i++
      return { type: 'backref' }
    }
    if (c === 'k' && src[i] === '<') {
      const e = src.indexOf('>', i)
      if (e < 0) throw new Error('regex: open name')
      i = e + 1
      return { type: 'backref' }
    }
    if (c === 'b' || c === 'B') return { type: 'assert', ch: c }
    if ('sSwWdD'.includes(c)) return { type: 'esc', ch: c }
    if ((c === 'p' || c === 'P' || c === 'u') && src[i] === '{') {
      const e = src.indexOf('}', i)
      if (e >= 0) i = e + 1
    }
    return { type: 'char' }
  }
  const klass = () => {
    i++
    const negated = src[i] === '^'
    if (negated) i++
    let wide = false
    let word = false
    for (; i < n && src[i] !== ']'; i++) {
      if (src[i] === '\\') {
        if ('sWD'.includes(src[i + 1])) wide = true
        if ('Sw'.includes(src[i + 1])) word = true
        i++
      } else if (src[i] === ' ' || src[i] === '\t') wide = true
    }
    if (i >= n) throw new Error('regex: open class')
    i++
    return { type: 'class', negated, wide, word }
  }
  const group = (depth) => {
    i++
    let type = 'group'
    if (src[i] === '?') {
      const c = src[i + 1]
      if (c === ':') i += 2
      else if (c === '=' || c === '!') { type = 'look'; i += 2 }
      else if (c === '<' && (src[i + 2] === '=' || src[i + 2] === '!')) { type = 'look'; i += 3 }
      else {
        const e = src.indexOf(c === '<' ? '>' : ':', i) // a named group, or modifiers such as (?i:…)
        if (e < 0) throw new Error('regex: open group')
        i = e + 1
      }
    }
    const body = alternatives(depth + 1)
    if (src[i] !== ')') throw new Error('regex: open group')
    i++
    return { type, body }
  }
  const alternatives = (depth) => {
    if (depth > MAX_REGEX_DEPTH) throw new Error('regex: too deep')
    const alts = [[]]
    while (i < n && src[i] !== ')') {
      const c = src[i]
      if (c === '|') { i++; alts.push([]); continue }
      let atom
      if (c === '(') atom = group(depth)
      else if (c === '[') atom = klass()
      else if (c === '\\') atom = escape()
      else if (c === '.') { i++; atom = { type: 'any' } }
      else if (c === '^' || c === '$') { i++; atom = { type: 'assert', ch: c } }
      else { i++; atom = { type: 'char' } }
      alts[alts.length - 1].push(Object.assign(atom, quantifier()))
    }
    return alts
  }
  const alts = alternatives(0)
  if (i !== n) throw new Error('regex: stray parenthesis')
  return alts
}

const unbounded = (t) => t.max === Infinity
/** A repeat that can match more or fewer times: *, +, ?, {n,} or {n,m} with m > n. */
const variable = (t) => t.min < t.max
const inner = (t) => t.type === 'group' || t.type === 'look'
/** A term that reads on past blanks: `.`, `\s`, `\W`, `\D`, a class with a blank in it, or a negated class without one
 * (`[^;]`; `[^\s]` stops at a blank, as `\S` does). */
const scanAtom = (t) => t.type === 'any' || (t.type === 'esc' && 'sWD'.includes(t.ch)) || (t.type === 'class' && t.negated !== t.wide)
/** A term that matches a broad set of characters: `.`, `\s`, `\S`, `\w`, `\W`, `\D`, a negated class, or a class that
 * holds one of those or a blank. Repeats of such terms side by side can share the same text in very many ways. */
const broadAtom = (t) => t.type === 'any' || (t.type === 'esc' && t.ch !== 'd') || (t.type === 'class' && (t.negated || t.wide || t.word))

/** How a sequence of terms starts: 'scan' when an unbounded scan comes before anything that must match a fixed character
 * or `^`; 'stop' when such a term comes first; 'pass' when the whole sequence can match nothing. */
function lead(seq) {
  for (const t of seq) {
    if (t.type === 'assert') { if (t.ch === '^') return 'stop'; continue }
    if (t.type === 'look') { if (t.body.some((s) => lead(s) === 'scan')) return 'scan'; continue }
    if (t.type === 'group') {
      const ways = t.body.map(lead)
      // (.|\s)* scans as .* does
      if (ways.includes('scan') || (unbounded(t) && t.body.some((s) => s.length && scanAtom(s[0])))) return 'scan'
      if (t.min === 0 || ways.includes('pass')) continue
      return 'stop'
    }
    if (unbounded(t) && scanAtom(t)) return 'scan'
    if (t.min === 0) continue
    return 'stop'
  }
  return 'pass'
}

const anyTerm = (alts, test) => alts.some((seq) => seq.some((t) => test(t) || (inner(t) && anyTerm(t.body, test))))
/** A term that matches a whole class of characters, so two alternatives that start with one are likely to overlap. */
const broad = (t) => t.type === 'any' || t.type === 'esc' || t.type === 'class'

/** The widths a sequence can match, [lo, hi] (hi Infinity when unbounded); a back-reference counts as any width. */
function widthOf(seq) {
  let lo = 0
  let hi = 0
  for (const t of seq) {
    let a = 1
    let b = 1
    if (t.type === 'assert' || t.type === 'look') { a = 0; b = 0 }
    else if (t.type === 'backref') { a = 0; b = Infinity }
    else if (t.type === 'group') {
      a = Infinity
      b = 0
      for (const s of t.body) {
        const [x, y] = widthOf(s)
        if (x < a) a = x
        if (y > b) b = y
      }
    }
    lo += a * t.min
    hi += b === 0 || t.max === 0 ? 0 : b * t.max
  }
  return [lo, hi]
}
/**
 * A repeat that can match the same text in very many ways: a quantifier that can repeat more than once (also a fixed
 * {n} with n > 1) over a group that can match texts of different widths (`(a+)+`, `(?:.?){20}`, `(foo|ba)*`), or
 * over alternatives one of which starts with a class of characters (`(.|\s)*`, `(\w|-)+`).
 */
function nestedRepeat(t) {
  if (!inner(t) || t.max <= 1) return false
  const [lo, hi] = widthOf([{ ...t, min: 1, max: 1 }])
  return lo !== hi || (t.body.length > 1 && t.body.some((s) => s.length && broad(s[0])))
}

/** How many repeats of variable width (variable) the pattern holds, lookarounds and groups included. */
function countRepeats(alts) {
  let count = 0
  const walk = (list) => {
    for (const seq of list) {
      for (const t of seq) {
        if (variable(t)) count += 1
        if (inner(t)) walk(t.body)
      }
    }
  }
  walk(alts)
  return count
}

/** The longest run of variable repeats of broad terms (broadAtom) with no required literal character between them, as
 * in `.*.*`, `\S*\S*` or `\s+.*` (a run of 2). A lookaround's own terms are a run of their own. */
function broadRun(alts) {
  let best = 0
  const walk = (seq, start) => {
    let run = start
    for (const t of seq) {
      if (t.type === 'look') { for (const s of t.body) walk(s, 0); continue }
      if (t.type === 'group') {
        let out = 0
        for (const s of t.body) { const r = walk(s, run); if (r > out) out = r }
        run = t.min === 0 ? Math.max(run, out) : out
        continue
      }
      if (variable(t) && broadAtom(t)) {
        run += 1
        if (run > best) best = run
      } else if (t.type === 'char' && t.min >= 1) run = 0
    }
    return run
  }
  for (const seq of alts) walk(seq, 0)
  return best
}

/**
 * The shape of a pattern source, for the cost warnings: { scanFirst, nested, backref, repeats, broadRun }, or null when
 * it cannot be read (or is longer than MAX_SHAPE_SOURCE). scanFirst: it can start with an unbounded scan (`.*`, `\s+`,
 * `[\s\S]*`, `[^;]*` …), also inside a group or a lookahead or after an optional part. nested: a repeat over a group
 * that can match texts of different widths, or over alternatives that can match the same text (nestedRepeat). backref:
 * `\1` or `\k<name>`. repeats: how many repeats of variable width it holds. broadRun: the longest run of repeats of broad
 * terms with no literal text between them. It reads the source and never runs it, and is a heuristic: it names shapes
 * known to be slow, not every slow pattern.
 */
export function regexShape(src) {
  try {
    const text = String(src)
    if (text.length > MAX_SHAPE_SOURCE) return null
    const alts = parseRegex(text)
    return { scanFirst: alts.some((s) => lead(s) === 'scan'), nested: anyTerm(alts, nestedRepeat), backref: anyTerm(alts, (t) => t.type === 'backref'),
      repeats: countRepeats(alts), broadRun: broadRun(alts) }
  } catch {
    return null
  }
}

/** More repeats of variable width than this in one pattern, or a run of this many repeats of broad terms (SLOW_RUN + 1),
 * and the check does not run the pattern: its time can grow as a power of the text's length. */
export const MAX_REPEATS = 4
/** A run of this many repeats of broad terms with no literal between them is a cost warning for the hook. */
export const SLOW_RUN = 3

/** Whether the check runs a pattern of this shape on its made-up commands (at most MAX_SAMPLE_LENGTH characters). */
export const runsShape = (s) => Boolean(s) && !s.nested && !s.backref && s.repeats <= MAX_REPEATS && s.broadRun <= SLOW_RUN

// ---- Findings: load, cost and owners ----

/** More rules, or ignore patterns, than this: a warning that each one runs on every command. */
export const MANY_RULES = 20
/** The check runs at most this many rules, and as many ignore patterns, on its made-up commands; it reads the shapes of all. */
export const MAX_RUN_PATTERNS = 1000
/** Owners entries, patterns and contains strings at or past this share of their limit get a note. */
const NEAR = 7 / 8

const finding = (section, level, ref, code, text) => ({ section, level, ref, code, text })

const SCAN_TEXT = {
  rule: 'starts with a scan (such as .*, \\s* or [^;]*), which reads on from every command start: put literal text first, such as the program name',
  unanchored: 'starts with a scan (such as .*, \\s* or [^;]*) and is tried at every position of the command: drop the leading scan, or start with ^ or literal text',
}

const LEFT_OUT = '; so this check did not run it on its made-up commands'
const ENGINE_TEXT = 'cannot run in the regular expression engine (too long or too complex): hook run would ask about every command it ' +
  'checks, as a command vetobench could not check'

/** The cost findings of one pattern that runs in the engine. Returns true when the check must not run it on its made-up
 * commands (runsShape false): a shape that can take very long even on a short command, or one it cannot read. */
function shapeFindings(out, ref, src, kind) {
  const s = regexShape(src)
  if (!s) {
    out.push(finding('cost', 'warn', ref, 'shape-unread', `has a shape vetobench could not read (it may be too long or too deeply nested)${LEFT_OUT}`))
    return true
  }
  const run = runsShape(s)
  if (s.scanFirst) out.push(finding('cost', 'warn', ref, 'scan-first', SCAN_TEXT[kind]))
  if (s.nested) {
    out.push(finding('cost', 'warn', ref, 'nested-repeat', 'has a repeat over a group that can match texts of different widths, or over ' +
      'alternatives that can match the same text (such as (a+)+ or (?:.?){20}), which can backtrack for a very long time on some ' +
      `commands${LEFT_OUT}`))
  }
  if (s.backref) out.push(finding('cost', 'warn', ref, 'backref', `uses a back-reference (such as \\1), which can make matching slow on some commands${LEFT_OUT}`))
  if (s.repeats > MAX_REPEATS) {
    out.push(finding('cost', 'warn', ref, 'many-repeats', `has ${num(s.repeats)} repeats of variable length (*, +, ?, {n,m}): the ways to try them ` +
      `grow as a power of the command's length${LEFT_OUT}`))
  } else if (s.broadRun >= SLOW_RUN) {
    out.push(finding('cost', 'warn', ref, 'broad-repeats', `has ${num(s.broadRun)} repeats of broad classes (such as .*, \\S* or \\w+) with no ` +
      `literal text between them, which can backtrack for a very long time on a long command${run ? '' : LEFT_OUT}`))
  }
  return !run
}

/**
 * Load and cost findings, and the rules and ignore patterns the made-up commands leave out: { out, skipRules,
 * skipIgnore, broken }. skipRules and skipIgnore: sets of indexes; broken: { rules, ignore }, the sets of those that throw
 * in the engine (a problem: hook run asks about every command). Each pattern is first run once on the empty text, which
 * makes V8 compile it.
 */
function costFindings(raw, policy) {
  const out = []
  const skipRules = new Set()
  const skipIgnore = new Set()
  const broken = { rules: new Set(), ignore: new Set() }
  policy.rules.forEach((r, i) => { if (safeTest(r.rx, '') === null) broken.rules.add(i) })
  policy.ignore.forEach((rx, i) => { if (safeTest(rx, '') === null) broken.ignore.add(i) })
  for (const i of broken.rules) out.push(finding('load', 'fail', `rules[${i}]`, 'engine-error', ENGINE_TEXT))
  for (const i of broken.ignore) out.push(finding('load', 'fail', `ignore[${i}]`, 'engine-error', ENGINE_TEXT))

  const rules = raw.rules ?? []
  const ignore = raw.ignore ?? []
  for (const [list, field, what] of [[rules, 'rules', 'rules'], [ignore, 'ignore', 'ignore patterns']]) {
    if (list.length > MANY_RULES) {
      out.push(finding('cost', 'warn', field, `many-${field}`, `${num(list.length)} ${what}: each one is tried in turn on every command; merge or drop some`))
    }
    if (list.length > MAX_RUN_PATTERNS) {
      out.push(finding('cost', 'warn', field, `too-many-${field}`, `this check runs the first ${num(MAX_RUN_PATTERNS)} ${what} on its made-up commands, ` +
        `not the other ${num(list.length - MAX_RUN_PATTERNS)}`))
    }
  }
  rules.forEach((r, i) => {
    if (broken.rules.has(i)) skipRules.add(i)
    else if (shapeFindings(out, `rules[${i}]`, r.match, r.anywhere ? 'unanchored' : 'rule') || i >= MAX_RUN_PATTERNS) skipRules.add(i)
  })
  ignore.forEach((s, i) => {
    if (broken.ignore.has(i)) skipIgnore.add(i)
    else if (shapeFindings(out, `ignore[${i}]`, s, 'unanchored') || i >= MAX_RUN_PATTERNS) skipIgnore.add(i)
  })
  return { out, skipRules, skipIgnore, broken }
}

const NEVER = /(?!)/
/** The policy as the made-up commands run it: the rules and ignore patterns left out match nothing, at the same indexes. */
const runnable = (policy, { skipRules, skipIgnore }) => (!skipRules.size && !skipIgnore.size ? policy : {
  ...policy, rules: policy.rules.map((r, i) => (skipRules.has(i) ? { ...r, rx: NEVER } : r)),
  ignore: policy.ignore.map((rx, i) => (skipIgnore.has(i) ? NEVER : rx)) })

const list = (v) => (Array.isArray(v) ? v : null)
/** An owners entry's selectors, compared as sets: case is ignored where matching ignores it. */
function selectors(o) {
  const norm = (v, lower) => (list(v) ? [...new Set(v.map((x) => (lower ? x.toLowerCase() : x)))].sort() : null)
  return JSON.stringify([norm(o.hosts, true), norm(o.branches, false), norm(o.categories, false), norm(o.contains, true)])
}

/**
 * Owners entries that are near a limit, share a label, can never match, or never win, given the rest of the policy.
 * Live categories: the built-in ones that are on and can ask (prod-api-write only with a prodHosts pattern a URL host can
 * match, as the coverage rows found) and the ones the rules that run in the engine name. Only built-in detectors give an
 * ask hosts; only push-to-main gives it branches.
 */
function ownerFindings(raw, policy, rows, broken) {
  const out = []
  const owners = list(raw.owners) ?? []
  if (!owners.length) return out
  const on = new Set(policy.detectors.map(([k]) => k))
  const api = rows.find((c) => c.category === 'prod-api-write')
  if (!policy.prodHosts.length || api?.reasons.some((r) => r.code === 'no-url-host')) on.delete('prod-api-write')
  const live = new Set(on)
  policy.rules.forEach((r, i) => { if (!broken.has(i)) live.add(r.category) })
  const add = (level, ref, code, text) => out.push(finding('owners', level, ref, code, text))
  if (owners.length >= MAX_OWNERS * NEAR) add('note', 'owners', 'owners-near-limit', `${num(owners.length)} of ${num(MAX_OWNERS)} entries: near the limit, past which the owners cannot be used`)
  owners.forEach((o, i) => {
    const at = `owners[${i}]`
    const cats = list(o.categories)
    const patterns = (list(o.hosts)?.length ?? 0) + (list(o.branches)?.length ?? 0)
    if (patterns >= MAX_OWNER_PATTERNS * NEAR) add('note', at, 'patterns-near-limit', `${num(patterns)} of ${num(MAX_OWNER_PATTERNS)} host and branch patterns`)
    if ((list(o.contains)?.length ?? 0) >= MAX_CONTAINS * NEAR) add('note', `${at}.contains`, 'contains-near-limit', `${num(o.contains.length)} of ${num(MAX_CONTAINS)} strings`)
    if (cats && !cats.some((c) => live.has(c))) {
      add('warn', at, 'never-asked', 'the policy never asks in any of its categories (switched off, no host it could ask about, or no rule of ' +
        'yours puts asks there), so it never matches')
    } else if (list(o.branches) && (!on.has('push-to-main') || (cats && !cats.includes('push-to-main')))) {
      add('warn', `${at}.branches`, 'branches-never-match', 'branches select pushes to a protected branch only, and ' +
        `${on.has('push-to-main') ? 'its categories leave push-to-main out' : 'push-to-main is switched off'}: it never matches`)
    } else if (list(o.hosts) && !(cats ?? [...on]).some((c) => on.has(c))) {
      add('warn', `${at}.hosts`, 'hosts-never-match', 'only asks from the built-in categories that are on name a host, and its categories are none of them: it never matches')
    }
    for (let j = 0; j < i; j++) {
      const p = owners[j]
      const covers = selectors(p) === selectors(o) ||
        (list(p.categories) && !p.hosts && !p.branches && !p.contains && cats && cats.every((c) => p.categories.includes(c)))
      if (covers) {
        if (p.owner === o.owner) add('note', at, 'redundant', `adds nothing: owners[${j}], with the same label, comes first and selects every ask it would`)
        else add('warn', at, 'never-wins', `never wins: owners[${j}] comes first and selects every ask it would`)
        return
      }
    }
    const same = owners.findIndex((p, j) => j < i && p.owner === o.owner)
    const like = owners.findIndex((p, j) => j < i && p.owner !== o.owner && p.owner.toLowerCase().replace(/ +/g, ' ') === o.owner.toLowerCase().replace(/ +/g, ' '))
    if (same >= 0) add('note', at, 'same-label', `has the same label as owners[${same}]: replay counts their asks together (as meant for "this or that")`)
    else if (like >= 0) add('warn', at, 'similar-label', `has a label that differs from owners[${like}]'s only in case or spacing: replay counts them as two owners`)
  })
  return out
}

/** At most JSON_REFS findings of one section and code: { findings, omitted: [{ section, code, level, count }] }. */
function capFindings(all) {
  const findings = []
  const seen = new Map()
  const omitted = new Map()
  for (const f of all) {
    const key = `${f.section} ${f.code}`
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    if (n <= JSON_REFS) findings.push(f)
    else if (omitted.has(key)) omitted.get(key).count += 1
    else omitted.set(key, { section: f.section, code: f.code, level: f.level, count: 1 })
  }
  return { findings, omitted: [...omitted.values()] }
}

// ---- The check ----

/** A load error as fixed text: compilePolicy and readPolicyFile name a field and an index, never a value or the path. */
const safeError = (e) => {
  const m = String(e?.message ?? '')
  return /^(?:policy: [^\n]{1,300}|cannot read the [^\n]{1,40} file)$/.test(m) ? m : 'error'
}

const notRunRefs = (field, set) => {
  const refs = [...set].sort((a, b) => a - b).map((i) => `${field}[${i}]`)
  return { refs, shown: { ref: capRefs(refs, JSON_REFS), refs: refs.length } }
}

/**
 * Check a parsed policy file (any JSON value) as replay and hook run would use it. Returns { pass, loaded, error,
 * ownersDropped, problems, warnings, notes, summary, notRun, coverage, harmless, findings, findingsOmitted }. loaded is
 * false when the file cannot be used at all; ownersDropped when only its owners are bad (hook run then drops them and
 * still asks). pass is false then, when a rule or ignore pattern cannot run in the engine, when an ignore pattern
 * silences a made-up command of a category that is on, and when an ignore pattern the check did not run could. notRun:
 * the rules and ignore patterns left out of the made-up commands, as { ref, refs }. Everything returned is fixed text,
 * counts, category names and references to entries (rules[3]), never a value from the file.
 */
export function checkPolicy(raw, { error: readError = null } = {}) {
  let policy = null
  let error = readError
  let ownersDropped = false
  if (!error) {
    try { policy = compilePolicy(raw) } catch (e) {
      error = safeError(e)
      // An error in owners alone: replay and install refuse the file, hook run drops the owners and still asks.
      if (/^policy: owners/.test(error)) try { policy = compilePolicy(raw, { dropBadOwners: true }); ownersDropped = true } catch {}
    }
  }
  const findings = []
  const result = (rest) => {
    let problems = 0
    let warnings = 0
    let notes = 0
    const tally = (x) => {
      if (PROBLEM.has(x.level)) problems += 1
      else if (x.level === 'warn') warnings += 1
      else if (x.level === 'note') notes += 1
    }
    for (const part of [findings, rest.coverage, rest.harmless]) for (const x of part) tally(x)
    const capped = capFindings(findings)
    return { pass: problems === 0, loaded: Boolean(policy), error, ownersDropped, problems, warnings, notes, ...rest, findings: capped.findings,
      findingsOmitted: capped.omitted }
  }
  if (!policy) {
    findings.push(finding('load', 'fail', null, 'unusable', error))
    return result({ summary: null, notRun: null, coverage: [], harmless: [] })
  }
  if (ownersDropped) {
    findings.push(finding('load', 'fail', 'owners', 'owners-dropped', `${error}: replay and hook install refuse the file, and hook run drops ` +
      'the owners and still asks, without owner labels'))
  }
  const s = policy.summary
  const summary = { builtIn: BUILT_IN, categories: s.categories, disabled: s.disabled, rules: s.rules, ignore: s.ignore, localHosts: s.localHosts,
    prodHosts: s.prodHosts, branches: s.branches, remoteIsProd: s.remoteIsProd, unknownIsProd: s.unknownIsProd, owners: s.owners ?? 0 }
  const cost = costFindings(raw, policy)
  for (const f of cost.out) findings.push(f)
  const run = runnable(policy, cost)
  const rulesLeft = notRunRefs('rules', cost.skipRules)
  const ignoreLeft = notRunRefs('ignore', cost.skipIgnore)
  const rows = coverage(run, raw, ignoreLeft.refs)
  if (!ownersDropped) for (const f of ownerFindings(raw, policy, rows, cost.broken.rules)) findings.push(f)
  return result({ summary, notRun: { rules: rulesLeft.shown, ignore: ignoreLeft.shown }, coverage: rows, harmless: harmlessRows(run) })
}

/** Check a policy file on disk. A file that cannot be read or is not JSON is a result with loaded false, not a throw. */
export function checkPolicyFile(path) {
  let raw
  try { raw = readPolicyFile(path, 'policy') } catch (e) { return checkPolicy(null, { error: safeError(e) }) }
  return checkPolicy(raw)
}

// ---- CLI ----

const plural = (n, word, many = `${word}s`) => `${num(n)} ${n === 1 ? word : many}`

const policyHelp = (version) => `vetobench ${version} policy: check a replay and hook policy file before you use it

Usage: vetobench policy check FILE [--json]

  check FILE   load the policy as replay and hook run do, then run made-up commands through it: which built-in
               categories still ask (and if not, why: switched off, an ignore pattern, a host counted as local, ...),
               whether harmless commands stay silent, rule and pattern shapes that slow the hook down, and owners
               entries that can never match. Exits 1 when the file cannot be used (owners included), when a rule or
               ignore pattern cannot run, or when an ignore pattern silences (or, not run, could silence) a category
               that is on
  --json       the same as JSON

Only reads the file. Prints fixed labels, counts and references to entries of the file (rules[3], owners[1]):
never a rule, a pattern, a host, a branch or a command. Nothing is sent anywhere.`

export function parsePolicyArgs(argv) {
  const o = { file: null, json: false, help: false }
  for (const a of argv) {
    if (a === '--json') o.json = true
    else if (a === '-h' || a === '--help') o.help = true
    else if (a.startsWith('-')) throw new Error(`unknown option for policy check: ${a}`)
    else if (o.file !== null) throw new Error('policy check takes one policy file')
    else o.file = a
  }
  if (!o.help && o.file === null) throw new Error('policy check needs a policy file: vetobench policy check FILE')
  return o
}

const row = (level, name, width, text) => `  ${level.padEnd(4)}  ${name.padEnd(width)}  ${text}`
/** A { ref, refs } list (at most JSON_REFS references) with at most TEXT_REFS of them. */
const textRefs = ({ ref, refs }) => {
  if (refs <= TEXT_REFS) return ref
  return `${ref.split(', ').slice(0, TEXT_REFS).join(', ')} and ${num(refs - TEXT_REFS)} more`
}

export function renderPolicyCheck(r, version) {
  const counts = [plural(r.problems, 'problem'), r.warnings && plural(r.warnings, 'warning'), r.notes && plural(r.notes, 'note')].filter(Boolean)
  const lines = [`vetobench ${version} policy check: ${!r.loaded ? 'the policy cannot be used' : r.problems ? counts.join(', ')
    : ['no problems', ...counts.slice(1)].join(', ')}`]
  const foot = ['Fixed labels, counts and references to entries of the file only: no rule, pattern, host, branch or command',
    'is printed. Nothing left this machine.']
  if (!r.loaded) {
    lines.push('', row('fail', 'load', 4, r.error), '', 'replay and hook install refuse this file, and a hook that runs it fails open: the guard is off.')
    for (const l of foot) lines.push(l)
    return lines.join('\n')
  }
  const s = r.summary
  lines.push(`Policy: ${s.categories} of ${s.builtIn} built-in categories on, ${plural(s.rules, 'rule')} of your own, ` +
    `${plural(s.ignore, 'ignore pattern')}, ${num(s.localHosts)} local and ${num(s.prodHosts)} production host pattern(s), ` +
    `${plural(s.branches, 'protected branch pattern')}${s.owners ? `, ${plural(s.owners, 'owners entry', 'owners entries')}` : ''}` +
    `${s.remoteIsProd ? '' : '; only listed production hosts count'}${s.unknownIsProd ? '' : '; unknown hosts count as local'}.`)
  if (s.disabled.length) lines.push(`Off: ${s.disabled.map((k) => LABELS.get(k)).join(', ')}.`)
  const section = (name) => r.findings.filter((f) => f.section === name)
  /** The findings of a section, at most TEXT_REFS of one code, then a line that counts the rest. */
  const block = (name) => {
    const items = section(name)
    const total = new Map()
    for (const f of items) total.set(f.code, (total.get(f.code) ?? 0) + 1)
    for (const o of r.findingsOmitted) if (o.section === name) total.set(o.code, (total.get(o.code) ?? 0) + o.count)
    const out = []
    const seen = new Map()
    for (const f of items) {
      const n = (seen.get(f.code) ?? 0) + 1
      seen.set(f.code, n)
      if (n <= TEXT_REFS) out.push([f.level, f.ref ?? '', f.text])
      if (n === TEXT_REFS && total.get(f.code) > TEXT_REFS) out.push([f.level, '', `and ${num(total.get(f.code) - TEXT_REFS)} more of this kind`])
    }
    const width = maxOf(out.map((x) => x[1].length))
    return out.map(([level, ref, text]) => row(level, ref, width, text))
  }
  const push = (items) => { for (const l of items) lines.push(l) }
  if (section('load').length) { lines.push(''); push(block('load')) }

  const ok = r.coverage.filter((c) => c.level === 'ok').length
  lines.push('', `Does it still ask? ${num(ok)} of ${r.coverage.length} built-in categories ask before every made-up command of theirs:`)
  const width = maxOf(r.coverage.map((c) => LABELS.get(c.category).length))
  for (const c of r.coverage) lines.push(row(c.level, LABELS.get(c.category), width, c.text))
  const loud = r.harmless.filter((h) => h.asks)
  const rulesLeft = r.notRun.rules.refs ? ` (${textRefs(r.notRun.rules)} not run: cannot tell)` : ''
  lines.push('', `Harmless made-up commands: ${num(r.harmless.length - loud.length)} of ${r.harmless.length} stay silent${rulesLeft}${loud.length ? ':' : '.'}`)
  const labelOf = new Map(HARMLESS_SAMPLES.map((h) => [h.id, h.label]))
  const hw = maxOf(loud.map((h) => labelOf.get(h.sample).length))
  for (const h of loud) lines.push(row(h.level, labelOf.get(h.sample), hw, h.text))

  const cost = section('cost')
  const broken = section('load').some((f) => f.code === 'engine-error')
  lines.push('', cost.length ? 'Cost (pattern shapes that make the hook slow on long commands; nothing is timed):'
    : broken ? 'Cost: nothing to flag in the patterns that can run; the ones that cannot are named above.' : 'Cost: no slow pattern shapes found.')
  if (cost.length) push(block('cost'))
  if (s.owners && !r.ownersDropped) {
    const own = section('owners')
    lines.push('', own.length ? `Owners (${plural(s.owners, 'entry', 'entries')}):` : `Owners: ${plural(s.owners, 'entry', 'entries')}, nothing to flag.`)
    if (own.length) push(block('owners'))
  }

  lines.push('')
  if (broken) {
    lines.push('A rule or ignore pattern that cannot run makes hook run ask about every command, as one vetobench could not check:')
    lines.push('shorten or simplify the patterns named above.')
  }
  if (r.coverage.some((c) => c.reasons.some((x) => x.code === 'ignore'))) {
    lines.push('An ignore pattern silences a category that is on. To switch a category off, use "disable"; keep "ignore" for commands')
    lines.push("such as your guard's own tests.")
  }
  if (r.coverage.some((c) => c.level === '?')) {
    const one = r.notRun.ignore.refs === 1
    lines.push(`This check did not run ${textRefs(r.notRun.ignore)} on its made-up commands, so the rows marked ? cannot tell`)
    lines.push(`whether ${one ? 'it silences' : 'they silence'} them. Simplify ${one ? 'that pattern' : 'those patterns'} (see above) and check again.`)
  }
  if (r.ownersDropped) lines.push('Fix the owners entry named above: until then, replay and hook install refuse the file.')
  lines.push('Next: `vetobench replay --policy FILE` counts how often it would have asked over your own history.')
  for (const l of foot) lines.push(l)
  return lines.join('\n')
}

/** The name of an error, for the one line printed when the check could not finish: a built-in name, never the message. */
const errorName = (e) => (typeof e?.name === 'string' && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : 'Error')

/** `vetobench policy …`: returns { text, code }. check exits 1 when the policy fails (pass false). An error while checking
 * throws one fixed line that names the error's kind only: its message could quote the file. */
export function policyCommand(argv, { version, cwd }) {
  const action = argv[0]
  if (action === undefined || action === '-h' || action === '--help') return { text: policyHelp(version), code: 0 }
  if (action !== 'check') throw new Error('policy takes check (see vetobench policy --help)')
  const o = parsePolicyArgs(argv.slice(1))
  if (o.help) return { text: policyHelp(version), code: 0 }
  try {
    const r = checkPolicyFile(resolve(cwd, o.file))
    const code = r.pass ? 0 : 1
    if (!o.json) return { text: renderPolicyCheck(r, version), code }
    return { text: JSON.stringify({ vetobench: version, policyCheck: r }, null, 2), code }
  } catch (e) {
    throw new Error(`policy check: could not finish (${errorName(e)})`)
  }
}
