// The shape of a regular expression source: read, never run. Shared by vetobench policy check (cost findings, and which
// patterns it runs on its made-up commands) and replay and hook run. Pure: no input, no output, nothing from the network.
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
