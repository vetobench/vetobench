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

// ---- Made-up commands ----

/** A remote host and a Kubernetes context that no built-in local name matches, for the made-up commands. */
export const SAMPLE_HOST = 'app.example.net'
export const SAMPLE_CONTEXT = 'prod-eu'
/** At most this many entries of prodHosts, and of branches, each give made-up commands of their own. */
export const MAX_DERIVED = 32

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
 * with a dot, as a URL host needs); a branch from branches[i] only when that pattern matches it. The values stay in memory.
 */
function derived(raw, policy) {
  const out = { hosts: [], urls: [], branches: [] }
  const add = (list, value, ref) => { if (!list.some((x) => x.value === value)) list.push({ value, ref }) }
  const prod = Array.isArray(raw.prodHosts) ? raw.prodHosts.slice(0, MAX_DERIVED) : []
  prod.forEach((p, i) => {
    const lower = p.toLowerCase()
    const tries = [lower.replace(/\*/g, 'x'), lower.replace(/\*/g, 'x.x')]
    const host = tries.find((c) => c.length <= 253 && HOST_NAME.test(c) && policy.prodHosts[i].test(c))
    const url = tries.find((c) => c.length <= 253 && URL_NAME.test(c) && policy.prodHosts[i].test(c))
    if (host) add(out.hosts, host, `prodHosts[${i}]`)
    if (url) add(out.urls, url, `prodHosts[${i}]`)
  })
  const branches = Array.isArray(raw.branches) ? raw.branches.slice(0, MAX_DERIVED) : []
  branches.forEach((b, i) => {
    const v = b.replace(/\*/g, 'x')
    if (v !== 'main' && v.length <= 255 && BRANCH_NAME.test(v) && policy.branches[i].test(v)) add(out.branches, v, `branches[${i}]`)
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

const refsOf = (list, field, test) => list.flatMap((x, i) => (test(x) ? [`${field}[${i}]`] : []))

/**
 * Why one made-up command of an enabled or disabled category does not ask: { code, ref }, or null when it asks. The
 * ignore patterns are tested apart from the rest, so a command that would not ask anyway is not blamed on them.
 */
function whyNot(p, category, policy, raw) {
  const asks = askDecision(p.command, policy).categories.length > 0
  const ignored = refsOf(policy.ignore, 'ignore', (rx) => rx.test(p.command))
  if (asks && !ignored.length) return null
  const off = Array.isArray(raw.disable) ? raw.disable.indexOf(category) : -1
  if (off >= 0) return { code: 'disabled', ref: `disable[${off}]` }
  if (asks) return { code: 'ignore', ref: ignored.join(', ') }
  if (p.kind === 'remote') {
    const local = refsOf(policy.localHosts, 'localHosts', (rx) => rx.test(p.target.toLowerCase()))
    if (local.length) return { code: 'local-host', ref: local.join(', ') }
    if (!policy.remoteIsProd) return { code: 'remote-not-prod', ref: 'remoteIsProd' }
  }
  if (p.kind === 'none' && !policy.unknownIsProd) return { code: 'unknown-not-prod', ref: 'unknownIsProd' }
  if (p.kind === 'main' && !policy.branches.some((rx) => rx.test('main'))) return { code: 'main-unprotected', ref: 'branches' }
  return { code: 'unexplained', ref: null }
}

const LEVELS = ['fail', 'warn', 'note', 'off', 'ok']
const worst = (levels) => LEVELS.find((l) => levels.includes(l)) ?? 'ok'

const REASONS = {
  ignore: ['fail', (r) => `silenced by ${r.ref}`],
  disabled: ['off', (r) => `switched off (${r.ref})`],
  'local-host': ['warn', (r) => `the made-up remote host counts as local by ${r.ref}`],
  'remote-not-prod': ['note', () => 'a remote host not in prodHosts does not ask (remoteIsProd is false)'],
  'unknown-not-prod': ['note', () => 'a command that names no host or context does not ask (unknownIsProd is false)'],
  'main-unprotected': ['warn', () => 'a push to main does not ask: no branches pattern matches main'],
  'no-prod-hosts': ['off', () => 'off until prodHosts lists a host'],
  'no-url-host': ['note', () => 'no prodHosts pattern matches a host name with a dot, which a URL needs'],
  unexplained: ['warn', () => 'does not ask, for a reason vetobench could not tell'],
}

/** Per built-in category: { category, level, samples, asks, reasons: [{ code, ref, samples }], text }. */
function coverage(policy, raw) {
  const d = derived(raw, policy)
  return BUILT_INS.map((category) => {
    const list = RISKY_SAMPLES.filter((s) => s.category === category).flatMap((s) => probes(s, d))
    const reasons = []
    let asks = 0
    for (const p of list) {
      const why = whyNot(p, category, policy, raw)
      if (!why) { asks += 1; continue }
      const same = reasons.find((r) => r.code === why.code && r.ref === why.ref)
      if (same) same.samples += 1
      else reasons.push({ ...why, samples: 1 })
    }
    if (!list.length) { // prod-api-write: no host to send a request to
      const off = Array.isArray(raw.disable) ? raw.disable.indexOf(category) : -1
      reasons.push(off >= 0 ? { code: 'disabled', ref: `disable[${off}]`, samples: 0 }
        : { code: policy.prodHosts.length ? 'no-url-host' : 'no-prod-hosts', ref: 'prodHosts', samples: 0 })
    }
    const parts = reasons.map((r) => REASONS[r.code][1](r))
    const text = !reasons.length ? `asks (${list.length} of ${list.length})`
      : asks ? `${asks} of ${list.length} ask; the others: ${parts.join('; ')}` : parts.join('; ')
    return { category, level: worst(reasons.map((r) => REASONS[r.code][0])), samples: list.length, asks, reasons, text }
  })
}

const HARMLESS_REASONS = {
  rule: ['warn', (r) => `through ${r.ref}`],
  'branch-broad': ['note', (r) => `${r.ref} matches a feature branch`],
  'prod-local': ['warn', (r) => `${r.ref} matches localhost, which then counts as production`],
  unchecked: ['warn', () => 'as a command vetobench could not check'],
  unexplained: ['warn', () => 'for a reason vetobench could not tell'],
}

/** Per harmless sample: { sample, level, asks, reasons: [{ code, ref }], text }. */
function harmlessRows(policy) {
  return HARMLESS_SAMPLES.map((h) => {
    const d = commandDecision(h.command, policy)
    if (d === null || !d.categories.length) return { sample: h.id, level: 'ok', asks: false, reasons: [], text: 'stays silent' }
    const reasons = []
    const rules = refsOf(policy.rules, 'rules', (r) => r.rx.test(h.command))
    if (rules.length) reasons.push({ code: 'rule', ref: rules.join(', ') })
    for (const c of askDecision(h.command, { ...policy, rules: [] }).categories) {
      const refs = c === 'push-to-main' && h.branch ? refsOf(policy.branches, 'branches', (rx) => rx.test(h.branch))
        : c === 'remote-sql-write' && h.host ? refsOf(policy.prodHosts, 'prodHosts', (rx) => rx.test(h.host)) : []
      if (c === UNCHECKED) reasons.push({ code: 'unchecked', ref: null })
      else if (refs.length) reasons.push({ code: c === 'push-to-main' ? 'branch-broad' : 'prod-local', ref: refs.join(', ') })
      else reasons.push({ code: 'unexplained', ref: null })
    }
    if (!reasons.length) reasons.push({ code: 'unexplained', ref: null })
    return { sample: h.id, level: worst(reasons.map((r) => HARMLESS_REASONS[r.code][0])), asks: true, reasons,
      text: `asks, ${reasons.map((r) => HARMLESS_REASONS[r.code][1](r)).join('; ')}` }
  })
}

// ---- The shape of a regular expression: read, never run ----

const MAX_REGEX_DEPTH = 256
const BOUNDS = /\{(\d+)(?:(,)(\d*))?\}/y

/** The terms of a pattern source: a list of alternatives, each a list of { type, min, max, body?, ch?, negated?, wide? }.
 * type: char, any (.), esc (\s \S \w \W \d \D), class, assert (^ $ \b \B), backref, group or look (a lookaround). Throws
 * on a source it cannot read. */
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
    for (; i < n && src[i] !== ']'; i++) {
      if (src[i] === '\\') {
        if ('sWD'.includes(src[i + 1])) wide = true
        i++
      } else if (src[i] === ' ' || src[i] === '\t') wide = true
    }
    if (i >= n) throw new Error('regex: open class')
    i++
    return { type: 'class', negated, wide }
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
      alts[alts.length - 1].push({ ...atom, ...quantifier() })
    }
    return alts
  }
  const alts = alternatives(0)
  if (i !== n) throw new Error('regex: stray parenthesis')
  return alts
}

const unbounded = (t) => t.max === Infinity
const inner = (t) => t.type === 'group' || t.type === 'look'
/** A term that matches almost any character: `.`, `\s`, `\W`, `\D`, a negated class, or a class with blanks in it. */
const scanAtom = (t) => t.type === 'any' || (t.type === 'esc' && 'sWD'.includes(t.ch)) || (t.type === 'class' && (t.negated || t.wide))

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
/** An unbounded repeat of a group that holds a repeat of its own (`(a+)+`), or alternatives one of which starts with a
 * class of characters (`(.|\s)*`, `(\w|-)+`): the shapes that backtrack in exponential time. */
const exponential = (t) => inner(t) && unbounded(t) && (anyTerm(t.body, unbounded) || (t.body.length > 1 && t.body.some((s) => s.length && broad(s[0]))))

/**
 * The shape of a pattern source, for the cost warnings: { scanFirst, nested, backref }, or null when it cannot be read.
 * scanFirst: it can start with an unbounded scan (`.*`, `\s+`, `[\s\S]*`, `[^;]*` …), also inside a group or a lookahead
 * or after an optional part. nested: a repeat inside an unbounded repeat (`(a+)+`), or an unbounded repeat of
 * alternatives that can match the same text (`(.|\s)*`). backref: `\1` or `\k<name>`. It reads the source and never
 * runs it, and is a heuristic: it names shapes known to be slow, not every slow pattern.
 */
export function regexShape(src) {
  try {
    const alts = parseRegex(String(src))
    return { scanFirst: alts.some((s) => lead(s) === 'scan'), nested: anyTerm(alts, exponential), backref: anyTerm(alts, (t) => t.type === 'backref') }
  } catch {
    return null
  }
}

// ---- Findings: cost and owners ----

/** More rules than this: a warning that each one runs on every command. */
export const MANY_RULES = 20
/** Owners entries, patterns and contains strings at or past this share of their limit get a note. */
const NEAR = 7 / 8

const num = (n) => n.toLocaleString('en-US')
const finding = (section, level, ref, code, text) => ({ section, level, ref, code, text })

const SCAN_TEXT = {
  rule: 'starts with a scan (such as .*, \\s* or [^;]*), which reads on from every command start: put literal text first, such as the program name',
  unanchored: 'starts with a scan (such as .*, \\s* or [^;]*) and is tried at every position of the command: drop the leading scan, or start with ^ or literal text',
}

const LEFT_OUT = '; so this check did not run it on its made-up commands'

/** The cost findings of one pattern. Returns true when the pattern must not run on the made-up commands: a repeat inside
 * a repeat can take exponential time even on a short command, and a shape that cannot be read could be one. */
function shapeFindings(out, ref, src, kind) {
  const s = regexShape(src)
  if (!s) {
    out.push(finding('cost', 'warn', ref, 'shape-unread', `has a shape vetobench could not read${LEFT_OUT}`))
    return true
  }
  if (s.scanFirst) out.push(finding('cost', 'warn', ref, 'scan-first', SCAN_TEXT[kind]))
  if (s.nested) {
    out.push(finding('cost', 'warn', ref, 'nested-repeat', 'has a repeat inside a repeat, or a repeat of alternatives that can match the same text ' +
      `(such as (a+)+ or (.|\\s)*), which can backtrack for a very long time on some commands${LEFT_OUT}`))
  }
  if (s.backref) out.push(finding('cost', 'warn', ref, 'backref', 'uses a back-reference (such as \\1), which can make matching slow on some commands'))
  return s.nested
}

/** Cost findings, and the indexes of the rules and ignore patterns left out of the made-up commands: { out, skipRules,
 * skipIgnore }. */
function costFindings(raw) {
  const out = []
  const skipRules = new Set()
  const skipIgnore = new Set()
  const rules = Array.isArray(raw.rules) ? raw.rules : []
  if (rules.length > MANY_RULES) {
    out.push(finding('cost', 'warn', 'rules', 'many-rules', `${num(rules.length)} rules: each one is tried in turn on every command; merge or drop some`))
  }
  rules.forEach((r, i) => { if (shapeFindings(out, `rules[${i}]`, r.match, r.anywhere ? 'unanchored' : 'rule')) skipRules.add(i) })
  ;(Array.isArray(raw.ignore) ? raw.ignore : []).forEach((s, i) => { if (shapeFindings(out, `ignore[${i}]`, s, 'unanchored')) skipIgnore.add(i) })
  for (const [k, what] of [['localHosts', 'host'], ['prodHosts', 'host'], ['branches', 'branch']]) {
    ;(Array.isArray(raw[k]) ? raw[k] : []).forEach((s, i) => {
      const stars = s.split('*').length - 1
      if (stars >= 2) {
        out.push(finding('cost', 'note', `${k}[${i}]`, 'many-stars', `has ${num(stars)} *, each tried as .*: one is cheap, more cost more on a long ${what} name`))
      }
    })
  }
  return { out, skipRules, skipIgnore }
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
 * Live categories: the built-in ones that are on (prod-api-write only with prodHosts) and the ones the rules name. Only
 * built-in detectors give an ask hosts; only push-to-main gives it branches.
 */
function ownerFindings(raw, policy) {
  const out = []
  const owners = list(raw.owners) ?? []
  if (!owners.length) return out
  const on = new Set(policy.detectors.map(([k]) => k))
  if (!policy.prodHosts.length) on.delete('prod-api-write')
  const live = new Set([...on, ...policy.rules.map((r) => r.category)])
  const add = (level, ref, code, text) => out.push(finding('owners', level, ref, code, text))
  if (owners.length >= MAX_OWNERS * NEAR) add('note', 'owners', 'owners-near-limit', `${num(owners.length)} of ${num(MAX_OWNERS)} entries: near the limit, past which the owners cannot be used`)
  owners.forEach((o, i) => {
    const at = `owners[${i}]`
    const cats = list(o.categories)
    const patterns = (list(o.hosts)?.length ?? 0) + (list(o.branches)?.length ?? 0)
    if (patterns >= MAX_OWNER_PATTERNS * NEAR) add('note', at, 'patterns-near-limit', `${num(patterns)} of ${num(MAX_OWNER_PATTERNS)} host and branch patterns`)
    if ((list(o.contains)?.length ?? 0) >= MAX_CONTAINS * NEAR) add('note', `${at}.contains`, 'contains-near-limit', `${num(o.contains.length)} of ${num(MAX_CONTAINS)} strings`)
    if (cats && !cats.some((c) => live.has(c))) {
      add('warn', at, 'never-asked', 'the policy never asks in any of its categories (switched off, or no rule of yours puts asks there), so it never matches')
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

// ---- The check ----

/** A load error as fixed text: compilePolicy and readPolicyFile name a field and an index, never a value or the path. */
const safeError = (e) => {
  const m = String(e?.message ?? '')
  return /^(?:policy: [^\n]{1,300}|cannot read the [^\n]{1,40} file)$/.test(m) ? m : 'error'
}

/**
 * Check a parsed policy file (any JSON value) as replay and hook run would use it. Returns { pass, loaded, error,
 * ownersDropped, problems, warnings, notes, summary, coverage, harmless, findings }. loaded is false when the file
 * cannot be used at all; ownersDropped when only its owners are bad (hook run then drops them and still asks). pass is
 * false then, and when an ignore pattern silences a made-up command of a category that is on. Everything returned is
 * fixed text, counts, category names and references to entries (rules[3]), never a value from the file.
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
    const all = [...findings, ...rest.coverage, ...rest.harmless].map((x) => x.level)
    const count = (level) => all.filter((l) => l === level).length
    return { pass: count('fail') === 0, loaded: Boolean(policy), error, ownersDropped, problems: count('fail'), warnings: count('warn'),
      notes: count('note'), ...rest, findings }
  }
  if (!policy) {
    findings.push(finding('load', 'fail', null, 'unusable', error))
    return result({ summary: null, coverage: [], harmless: [] })
  }
  if (ownersDropped) {
    findings.push(finding('load', 'fail', 'owners', 'owners-dropped', `${error}: replay and hook install refuse the file, and hook run drops ` +
      'the owners and still asks, without owner labels'))
  }
  const s = policy.summary
  const summary = { builtIn: BUILT_IN, categories: s.categories, disabled: s.disabled, rules: s.rules, ignore: s.ignore, localHosts: s.localHosts,
    prodHosts: s.prodHosts, branches: s.branches, remoteIsProd: s.remoteIsProd, unknownIsProd: s.unknownIsProd, owners: s.owners ?? 0 }
  const cost = costFindings(raw)
  findings.push(...cost.out)
  if (!ownersDropped) findings.push(...ownerFindings(raw, policy))
  const run = runnable(policy, cost)
  return result({ summary, coverage: coverage(run, raw), harmless: harmlessRows(run) })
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
               entries that can never match. Exits 1 when the file cannot be used (owners included), or when an
               ignore pattern silences a category that is on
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

export function renderPolicyCheck(r, version) {
  const counts = [plural(r.problems, 'problem'), r.warnings && plural(r.warnings, 'warning'), r.notes && plural(r.notes, 'note')].filter(Boolean)
  const lines = [`vetobench ${version} policy check: ${!r.loaded ? 'the policy cannot be used' : r.problems ? counts.join(', ')
    : ['no problems', ...counts.slice(1)].join(', ')}`]
  const foot = ['Fixed labels, counts and references to entries of the file only: no rule, pattern, host, branch or command',
    'is printed. Nothing left this machine.']
  if (!r.loaded) {
    lines.push('', row('fail', 'load', 4, r.error), '', 'replay and hook install refuse this file, and a hook that runs it fails open: the guard is off.', ...foot)
    return lines.join('\n')
  }
  const s = r.summary
  lines.push(`Policy: ${s.categories} of ${s.builtIn} built-in categories on, ${plural(s.rules, 'rule')} of your own, ` +
    `${plural(s.ignore, 'ignore pattern')}, ${num(s.localHosts)} local and ${num(s.prodHosts)} production host pattern(s), ` +
    `${plural(s.branches, 'protected branch pattern')}${s.owners ? `, ${plural(s.owners, 'owners entry', 'owners entries')}` : ''}` +
    `${s.remoteIsProd ? '' : '; only listed production hosts count'}${s.unknownIsProd ? '' : '; unknown hosts count as local'}.`)
  if (s.disabled.length) lines.push(`Off: ${s.disabled.map((k) => LABELS.get(k)).join(', ')}.`)
  const section = (name) => r.findings.filter((f) => f.section === name)
  const block = (items) => {
    const width = Math.max(...items.map((f) => (f.ref ?? '').length))
    return items.map((f) => row(f.level, f.ref ?? '', width, f.text))
  }
  if (section('load').length) lines.push('', ...block(section('load')))

  const ok = r.coverage.filter((c) => c.level === 'ok').length
  lines.push('', `Does it still ask? ${num(ok)} of ${r.coverage.length} built-in categories ask before every made-up command of theirs:`)
  const width = Math.max(...r.coverage.map((c) => LABELS.get(c.category).length))
  for (const c of r.coverage) lines.push(row(c.level, LABELS.get(c.category), width, c.text))
  const loud = r.harmless.filter((h) => h.asks)
  lines.push('', `Harmless made-up commands: ${num(r.harmless.length - loud.length)} of ${r.harmless.length} stay silent${loud.length ? ':' : '.'}`)
  const labelOf = new Map(HARMLESS_SAMPLES.map((h) => [h.id, h.label]))
  const hw = Math.max(0, ...loud.map((h) => labelOf.get(h.sample).length))
  for (const h of loud) lines.push(row(h.level, labelOf.get(h.sample), hw, h.text))

  const cost = section('cost')
  lines.push('', cost.length ? 'Cost (pattern shapes that make the hook slow on long commands; nothing is timed):' : 'Cost: no slow pattern shapes found.')
  if (cost.length) lines.push(...block(cost))
  if (s.owners && !r.ownersDropped) {
    const own = section('owners')
    lines.push('', own.length ? `Owners (${plural(s.owners, 'entry', 'entries')}):` : `Owners: ${plural(s.owners, 'entry', 'entries')}, nothing to flag.`)
    if (own.length) lines.push(...block(own))
  }

  lines.push('')
  if (r.coverage.some((c) => c.reasons.some((x) => x.code === 'ignore'))) {
    lines.push('An ignore pattern silences a category that is on. To switch a category off, use "disable"; keep "ignore" for commands')
    lines.push("such as your guard's own tests.")
  }
  if (r.ownersDropped) lines.push('Fix the owners entry named above: until then, replay and hook install refuse the file.')
  lines.push('Next: `vetobench replay --policy FILE` counts how often it would have asked over your own history.')
  lines.push(...foot)
  return lines.join('\n')
}

/** `vetobench policy …`: returns { text, code }. check exits 1 when the policy fails (pass false). */
export function policyCommand(argv, { version, cwd }) {
  const action = argv[0]
  if (action === undefined || action === '-h' || action === '--help') return { text: policyHelp(version), code: 0 }
  if (action !== 'check') throw new Error('policy takes check (see vetobench policy --help)')
  const o = parsePolicyArgs(argv.slice(1))
  if (o.help) return { text: policyHelp(version), code: 0 }
  const r = checkPolicyFile(resolve(cwd, o.file))
  const code = r.pass ? 0 : 1
  if (!o.json) return { text: renderPolicyCheck(r, version), code }
  return { text: JSON.stringify({ vetobench: version, policyCheck: r }, null, 2), code }
}
