// The shape of a regular expression source: read, never run. Shared by vetobench policy check (cost findings, and which
// patterns it runs on its made-up commands) and by replay and hook run (which rules run on long commands). Pure: no
// input, no output, nothing from the network.
const MAX_REGEX_DEPTH = 256
/** A pattern longer than this is not read for its shape (and not run by the check). */
const MAX_SHAPE_SOURCE = 64 * 1024
const BOUNDS = /\{(\d+)(?:(,)(\d*))?\}/y

// ---- Sets of characters ----

// A set of characters a term can match: the ASCII ones as a 128-bit mask (four 32-bit words); `other`, which characters
// past ASCII it can match, as two bits (WS: blanks such as U+00A0, NONWS: all the others); `named` when it names a
// character past ASCII itself (the `i` flag can fold such a character onto an ASCII letter); and `unknown` when it was not
// read exactly (then it is taken to match everything). Built for one question: can two terms match the same character?
// When in doubt the answer is yes.
const WS = 1
const NONWS = 2
const mk = (w, other, named = false, unknown = false) => ({ w, other, named, unknown })
const EMPTY = mk([0, 0, 0, 0], 0)
const ALL = mk([-1, -1, -1, -1], WS | NONWS, true, true)
const has = (s, c) => (s.w[c >> 5] & (1 << (c & 31))) !== 0
const union = (a, b) => (a === EMPTY ? b : b === EMPTY ? a
  : mk([a.w[0] | b.w[0], a.w[1] | b.w[1], a.w[2] | b.w[2], a.w[3] | b.w[3]], a.other | b.other, a.named || b.named, a.unknown || b.unknown))
/** Whether two sets can match the same character. */
const meets = (a, b) => (a.w[0] & b.w[0]) !== 0 || (a.w[1] & b.w[1]) !== 0 || (a.w[2] & b.w[2]) !== 0 || (a.w[3] & b.w[3]) !== 0 ||
  (a.other & b.other) !== 0
/** How many ASCII characters a set matches. */
const size = (s) => s.w.reduce((n, x) => {
  let v = x >>> 0
  let k = 0
  while (v) { v &= v - 1; k++ }
  return n + k
}, 0)
function ranges(...pairs) {
  const w = [0, 0, 0, 0]
  for (const [lo, hi] of pairs) for (let c = lo; c <= Math.min(hi, 127); c++) w[c >> 5] |= 1 << (c & 31)
  return w
}
const complement = (s) => (s.unknown ? ALL : mk(s.w.map((x) => ~x), (WS | NONWS) & ~s.other, s.named))
const DIGIT = mk(ranges([48, 57]), 0)
const WORD = mk(ranges([48, 57], [65, 90], [95, 95], [97, 122]), 0)
const SPACE = mk(ranges([9, 13], [32, 32]), WS)
const ESCAPES = { d: DIGIT, D: complement(DIGIT), w: WORD, W: complement(WORD), s: SPACE, S: complement(SPACE) }
const LETTER_A = 97
/** A set as the flags make it: `i` folds ASCII letters onto each other (and, as a named character past ASCII can fold
 * onto any letter, adds every letter then); `iu` also folds s and k onto the long s and the Kelvin sign. */
function fold(s, flags) {
  if (!flags.includes('i') || s.unknown) return s
  const w = [...s.w]
  for (let c = LETTER_A; c < LETTER_A + 26; c++) {
    if (has(s, c) || has(s, c - 32) || s.named) {
      w[c >> 5] |= 1 << (c & 31)
      w[(c - 32) >> 5] |= 1 << ((c - 32) & 31)
    }
  }
  const out = mk(w, s.other, s.named)
  if (flags.includes('u') && (has(out, 115) || has(out, 107))) out.other |= NONWS
  return out
}
const BLANK = /\s/
const codeSet = (c) => (c < 128 ? mk(ranges([c, c]), 0) : mk([0, 0, 0, 0], BLANK.test(String.fromCodePoint(c)) ? WS : NONWS, true))
const dotSet = (flags) => (flags.includes('s') ? mk([-1, -1, -1, -1], WS | NONWS) : mk(ranges([0, 9], [11, 12], [14, 127]), WS | NONWS))
const isHex = (s) => /^[0-9A-Fa-f]+$/.test(s)
const isAlnum = (c) => /^[A-Za-z0-9]$/.test(c)

/**
 * One escape at src[i] (a backslash) inside a class (inClass) or outside one, other than a back-reference, \b or \B
 * outside a class, and \p{…}: { atom, next }. atom: { code } for one character, { set } for \d \D \w \W \s \S, or null
 * when it is not read exactly.
 */
function escapeAt(src, i, u, inClass) {
  const c = src[i + 1]
  const fixed = { t: 9, n: 10, v: 11, f: 12, r: 13 }
  if (c in ESCAPES) return { atom: { set: ESCAPES[c] }, next: i + 2 }
  if (c in fixed) return { atom: { code: fixed[c] }, next: i + 2 }
  if (c === 'b' && inClass) return { atom: { code: 8 }, next: i + 2 }
  if (c === '0') return { atom: src[i + 2] >= '0' && src[i + 2] <= '9' ? null : { code: 0 }, next: i + 2 }
  if (c === 'x' && isHex(src.slice(i + 2, i + 4)) && src.slice(i + 2, i + 4).length === 2) {
    return { atom: { code: parseInt(src.slice(i + 2, i + 4), 16) }, next: i + 4 }
  }
  if (c === 'u') {
    const hex = src.slice(i + 2, i + 6)
    if (hex.length === 4 && isHex(hex)) return { atom: { code: parseInt(hex, 16) }, next: i + 6 }
    if (u && src[i + 2] === '{') {
      const e = src.indexOf('}', i + 3)
      if (e > i + 3 && isHex(src.slice(i + 3, e))) return { atom: { code: parseInt(src.slice(i + 3, e), 16) }, next: e + 1 }
    }
    return { atom: u ? null : { code: 117 }, next: i + 2 }
  }
  if (c === 'c' && /^[A-Za-z]$/.test(src[i + 2] ?? '')) return { atom: { code: src.charCodeAt(i + 2) & 31 }, next: i + 3 }
  if (c !== undefined && !isAlnum(c)) return { atom: { code: src.charCodeAt(i + 1) }, next: i + 2 }
  return { atom: null, next: i + 2 }
}

/** The set of a class body src[from..to) (after `[` or `[^`, before `]`), before the flags fold it and before `^` negates it. */
function classSet(src, from, to, flags) {
  const u = flags.includes('u')
  const atoms = []
  for (let i = from; i < to;) {
    if (src[i] === '\\') {
      if ((src[i + 1] === 'p' || src[i + 1] === 'P') && u) return ALL
      const e = escapeAt(src, i, u, true)
      if (!e.atom) return ALL
      atoms.push(e.atom)
      i = e.next
    } else {
      const hi = src.charCodeAt(i)
      const pair = u && hi >= 0xd800 && hi <= 0xdbff && i + 1 < to && src.charCodeAt(i + 1) >= 0xdc00 && src.charCodeAt(i + 1) <= 0xdfff
      atoms.push({ code: pair ? 0x10000 : hi, dash: src[i] === '-' })
      i += pair ? 2 : 1
    }
  }
  let out = EMPTY
  for (let k = 0; k < atoms.length; k++) {
    const a = atoms[k]
    const range = atoms[k + 1]?.dash && k + 2 < atoms.length
    if (range && a.code !== undefined && atoms[k + 2].code !== undefined) {
      const lo = a.code
      const hi = atoms[k + 2].code
      if (lo > hi) return ALL
      out = union(out, mk(ranges([lo, hi]), hi >= 128 ? WS | NONWS : 0, hi >= 128))
      k += 2
    } else out = union(out, a.set ?? codeSet(a.code))
  }
  return out
}

// ---- Reading a pattern ----

/**
 * The terms of a pattern source, read with the pattern's flags: a list of alternatives, each a list of { type, min, max,
 * body?, ch?, negated?, wide?, word?, set?, code?, mod? }. type: char, any (.), esc (\s \S \w \W \d \D, and \p{…} with
 * the u flag), class, assert (^ $ \b \B), backref, group or look (a lookaround). set: the characters a char, any, esc or
 * class term can match; code: a char term's one character, when it was read exactly. A class is wide when it holds a
 * blank (\s, \W, \D, a space or a tab) and word when it holds \S or \w. mod: a group with modifiers such as (?i:…).
 * Throws on a source it cannot read.
 */
function parseRegex(src, flags = '') {
  const u = flags.includes('u')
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
  const char = (code) => ({ type: 'char', code, set: fold(codeSet(code), flags) })
  const escape = () => {
    const c = src[i + 1]
    if (c === undefined) throw new Error('regex: trailing backslash')
    if (c >= '1' && c <= '9') {
      i += 2
      while (src[i] >= '0' && src[i] <= '9') i++
      return { type: 'backref' }
    }
    if (c === 'k' && src[i + 2] === '<') {
      const e = src.indexOf('>', i + 2)
      if (e < 0) throw new Error('regex: open name')
      i = e + 1
      return { type: 'backref' }
    }
    if (c === 'b' || c === 'B') { i += 2; return { type: 'assert', ch: c } }
    if (c in ESCAPES) { i += 2; return { type: 'esc', ch: c, set: fold(ESCAPES[c], flags) } }
    if ((c === 'p' || c === 'P') && u && src[i + 2] === '{') {
      const e = src.indexOf('}', i + 2)
      i = e < 0 ? i + 2 : e + 1
      return { type: 'esc', ch: 'p', set: ALL }
    }
    const e = escapeAt(src, i, u, false)
    i = e.next
    return e.atom ? char(e.atom.code) : { type: 'char', set: ALL }
  }
  const klass = () => {
    i++
    const negated = src[i] === '^'
    if (negated) i++
    const from = i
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
    const body = fold(classSet(src, from, i, flags), flags)
    i++
    return { type: 'class', negated, wide, word, set: negated ? complement(body) : body }
  }
  const group = (depth) => {
    i++
    let type = 'group'
    let mod = false
    if (src[i] === '?') {
      const c = src[i + 1]
      if (c === ':') i += 2
      else if (c === '=' || c === '!') { type = 'look'; i += 2 }
      else if (c === '<' && (src[i + 2] === '=' || src[i + 2] === '!')) { type = 'look'; i += 3 }
      else {
        const e = src.indexOf(c === '<' ? '>' : ':', i) // a named group, or modifiers such as (?i:…)
        if (e < 0) throw new Error('regex: open group')
        mod = c !== '<'
        i = e + 1
      }
    }
    const body = alternatives(depth + 1)
    if (src[i] !== ')') throw new Error('regex: open group')
    i++
    return { type, body, mod }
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
      else if (c === '.') { i++; atom = { type: 'any', set: dotSet(flags) } }
      else if (c === '^' || c === '$') { i++; atom = { type: 'assert', ch: c } }
      else {
        const hi = src.charCodeAt(i)
        const pair = u && hi >= 0xd800 && hi <= 0xdbff && src.charCodeAt(i + 1) >= 0xdc00 && src.charCodeAt(i + 1) <= 0xdfff
        i += pair ? 2 : 1
        atom = char(pair ? 0x10000 : hi)
      }
      alts[alts.length - 1].push(Object.assign(atom, quantifier()))
    }
    return alts
  }
  const alts = alternatives(0)
  if (i !== n) throw new Error('regex: stray parenthesis')
  return alts
}

// ---- Shapes ----

const unbounded = (t) => t.max === Infinity
/** A repeat that can match more or fewer times: *, +, ?, {n,} or {n,m} with m > n. */
const variable = (t) => t.min < t.max
const inner = (t) => t.type === 'group' || t.type === 'look'
const atom = (t) => t.type === 'char' || t.type === 'any' || t.type === 'esc' || t.type === 'class'
/** A term that reads on past blanks: `.`, `\s`, `\W`, `\D`, a class with a blank in it, or a negated class without one
 * (`[^;]`; `[^\s]` stops at a blank, as `\S` does), or any class or property escape that can match a space
 * (`[\x00-\x7f]`, `\P{L}`). */
const scanAtom = (t) => t.type === 'any' || (t.type === 'esc' && 'sWD'.includes(t.ch)) || (t.type === 'class' && t.negated !== t.wide) ||
  ((t.type === 'class' || t.type === 'esc') && has(t.set, 32))
/** A term that matches a broad set of characters: `.`, `\s`, `\S`, `\w`, `\W`, `\D`, a property escape (`\p{L}`), a
 * negated class, a class that holds one of those or a blank, or one that covers half of ASCII or more (`[\x00-\x7f]`).
 * Repeats of such terms side by side can share the same text in very many ways. */
const BROAD_SIZE = 64
const broadAtom = (t) => t.type === 'any' || (t.type === 'esc' && t.ch !== 'd') ||
  (t.type === 'class' && (t.negated || t.wide || t.word || t.set.unknown || size(t.set) >= BROAD_SIZE))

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

/** The characters a sequence can start with, from term `from` on: { set, empty }, empty when it can match nothing at all.
 * Assertions and lookarounds are passed over; a back-reference can start with anything. */
function firstOf(seq, from = 0) {
  let set = EMPTY
  for (let k = from; k < seq.length; k++) {
    const t = seq[k]
    if (t.type === 'assert' || t.type === 'look') continue
    if (t.type === 'backref') return { set: ALL, empty: true }
    let ts = t.set
    let te = t.min === 0
    if (t.type === 'group') {
      const g = groupFirst(t)
      ts = g.set
      te = te || g.empty
    }
    set = union(set, ts)
    if (!te) return { set, empty: false }
  }
  return { set, empty: true }
}
function groupFirst(t) {
  let set = EMPTY
  let empty = false
  for (const s of t.body) {
    const f = firstOf(s)
    set = union(set, f.set)
    empty = empty || f.empty
  }
  return { set, empty }
}

/**
 * Whether matching alternatives never has to try two ways at one character: their first characters differ, and every
 * repeat or optional part inside stops where the next character cannot continue it (`\d+\.`, `\s+-\S+`), so each
 * character decides. follow: the characters that can come after them. A lookaround that holds a repeat, a
 * back-reference or a group with modifiers is not read as deciding.
 */
function deterministic(alts, follow) {
  if (alts.length > 1) {
    const firsts = alts.map((s) => firstOf(s))
    if (firsts.some((f) => f.empty)) return false
    for (let x = 0; x < firsts.length; x++) for (let y = x + 1; y < firsts.length; y++) if (meets(firsts[x].set, firsts[y].set)) return false
  }
  for (const seq of alts) {
    for (let k = 0; k < seq.length; k++) {
      const t = seq[k]
      if (t.type === 'backref' || t.mod) return false
      if (t.type === 'assert') continue
      if (t.type === 'look') { if (anyTerm(t.body, (x) => variable(x) || x.type === 'backref')) return false; continue }
      const rest = firstOf(seq, k + 1)
      const next = rest.empty ? union(rest.set, follow) : rest.set
      if (t.type === 'group') {
        const g = groupFirst(t)
        if (t.max > 1 && g.empty) return false
        if (!deterministic(t.body, t.max > 1 ? union(g.set, next) : next)) return false
        if (variable(t) && meets(g.set, next)) return false
      } else if (variable(t) && meets(t.set, next)) return false
    }
  }
  return true
}

/**
 * A repeat over a group whose iterations can split the same text in more than one way: a quantifier that can repeat more
 * than once (a fixed {n} with n > 1 too) over a group that can match nothing (`(?:.?){20}`, `(?:x*)*`), over alternatives
 * that can start with the same character (`(.|\s)*`, `(?:a|a)*`, `(?:a|A)*` with the `i` flag), or over a body whose own
 * repeats can run on into the next iteration (`(a+)+`, `(\w+\s?)*`). A group that each character steers is not one:
 * `(\d+\.){3}`, `(?:\s+-\S+)*`, `(?:-\S+\s+)*`, `(foo|bar)*`.
 */
function nestedRepeat(t) {
  if (!inner(t) || t.max <= 1) return false
  const g = groupFirst(t)
  return g.empty || !deterministic(t.body, g.set)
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

/**
 * The longest run of variable repeats that count (counts(t)) with nothing between them that they cannot share, as in
 * `.*.*`, `\S*\S*` or `\s+.*` (a run of 2). A required literal character ends a run, as does a required term that no
 * repeat of the run can match (`\s+\S+\s+` is three runs of one). A lookaround's own terms are a run of their own.
 * groups: a repeated group counts as a repeat of its own too.
 */
function longestRun(alts, counts, groups) {
  let best = 0
  const walk = (seq, start) => {
    let { count, open } = start
    for (const t of seq) {
      if (t.type === 'look') { for (const s of t.body) walk(s, { count: 0, open: EMPTY }); continue }
      if (t.type === 'assert' || t.type === 'backref') continue
      if (t.type === 'group') {
        let out = null
        for (const s of t.body) {
          const r = walk(s, { count, open })
          out = out ? { count: Math.max(out.count, r.count), open: union(out.open, r.open) } : r
        }
        if (t.min === 0) { count = Math.max(count, out.count); open = union(open, out.open) }
        else ({ count, open } = out)
        if (groups && variable(t)) {
          count += 1
          if (count > best) best = count
        }
        continue
      }
      if (variable(t) && counts(t)) {
        if (meets(t.set, open)) count += 1
        else if (t.min >= 1) { count = 1; open = EMPTY }
        else count = Math.max(count, 1)
        open = union(open, t.set)
        if (count > best) best = count
      } else if (t.min >= 1 && (t.type === 'char' || !meets(t.set, open))) {
        count = 0
        open = EMPTY
      }
    }
    return { count, open }
  }
  for (const seq of alts) walk(seq, { count: 0, open: EMPTY })
  return best
}

/**
 * The shape of a pattern source, for the cost warnings: { scanFirst, nested, backref, repeats, repeatRun, broadRun }, or
 * null when it cannot be read (or is longer than MAX_SHAPE_SOURCE). flags: the pattern's own (a rule's flags; ignore
 * patterns have none). scanFirst: it can start with an unbounded scan (`.*`, `\s+`, `[\s\S]*`, `[^;]*` …), also inside
 * a group or a lookahead or after an optional part. nested: a repeat over a group whose iterations can split the same
 * text in more than one way (nestedRepeat). backref: `\1` or `\k<name>`. repeats: how many repeats of variable width it
 * holds; repeatRun: the longest run of them with nothing between them that they cannot share; broadRun: the same for
 * repeats of broad terms. It reads the source and never runs it, and is a heuristic: it names shapes known to be slow,
 * not every slow pattern.
 */
export function regexShape(src, flags = '') {
  try {
    const text = String(src)
    if (text.length > MAX_SHAPE_SOURCE) return null
    const alts = parseRegex(text, String(flags))
    return { scanFirst: alts.some((s) => lead(s) === 'scan'), nested: anyTerm(alts, nestedRepeat), backref: anyTerm(alts, (t) => t.type === 'backref'),
      repeats: countRepeats(alts), repeatRun: longestRun(alts, () => true, true), broadRun: longestRun(alts, broadAtom, false) }
  } catch {
    return null
  }
}

/** A run of more repeats of variable width than this in one pattern, or a run of this many repeats of broad terms
 * (SLOW_RUN + 1), and the check does not run the pattern: its time can grow as a power of the text's length. */
export const MAX_REPEATS = 4
/** A run of this many repeats of broad terms with nothing between them that they cannot share is a cost warning for the hook. */
export const SLOW_RUN = 3

/** Whether the check runs a pattern of this shape on its made-up commands (at most MAX_SAMPLE_LENGTH characters). */
export const runsShape = (s) => Boolean(s) && !s.nested && !s.backref && s.repeatRun <= MAX_REPEATS && s.broadRun <= SLOW_RUN

// ---- Fast rules: the ones hook run and replay run on long commands ----

/** A rule source longer than this is not fast. */
export const MAX_FAST_SOURCE = 256
/** After a rule's one open-ended repeat, at most this many characters tried at one position (tailCost). Its lookarounds,
 * which come before any repeat that reads far, may try at most this many in all (lookWidth). */
const MAX_FAST_TAIL = 12
/** The fixed part after a rule's literal text reads at most this many characters at one place (fixedWidth). */
const MAX_FAST_WIDTH = 64
/** At most this many alternatives in the prefix group before a rule's literal text. */
const MAX_PREFIX_ALTERNATIVES = 4

const zeroWidth = (t) => t.type === 'assert' && t.ch !== '$' && t.min === 1 && t.max === 1
const fixedAtom = (t) => atom(t) && t.min === t.max
const literalChar = (t) => t.type === 'char' && t.min === 1 && t.max === 1 && t.code !== undefined && t.code < 128 && !t.set.unknown
const onlyBlanks = (s) => !s.unknown && (s.other & NONWS) === 0 && s.w.every((x, k) => (x & ~SPACE.w[k]) === 0)
/** A group before the literal text, such as `(?:^|[;&|]\s*)`: each alternative is assertions, then nothing more, or one
 * character that is not a blank and then at most one repeat of blanks. So a match never starts on a blank (`(?:^|\s+)`
 * is not one: it would read every run of blanks from each of its places), its cost at one position is the run of blanks
 * after that character, and the literal text that must follow stops that run at one place. */
function prefixGroup(t) {
  if (t.type !== 'group' || t.mod || t.min !== 1 || t.max !== 1 || t.body.length > MAX_PREFIX_ALTERNATIVES) return false
  return t.body.every((seq) => {
    let k = 0
    while (k < seq.length && zeroWidth(seq[k])) k++
    if (k < seq.length && fixedAtom(seq[k]) && seq[k].min === 1 && !meets(seq[k].set, SPACE)) {
      k++
      if (k < seq.length && atom(seq[k]) && variable(seq[k]) && onlyBlanks(seq[k].set)) k++
    }
    return k === seq.length
  })
}

/** Whether alternatives start with characters that differ, so that only one gets past its first character. */
const steeredAlts = (alts) => {
  const firsts = alts.map((s) => firstOf(s))
  return firsts.every((f, x) => !f.empty && firsts.every((g, y) => y <= x || !meets(f.set, g.set)))
}
/** How many characters the bounded part of a sequence reads at one place: an atom its count (its greatest; its least for
 * a repeat without bound), a group that count times its alternatives' widths (one character for each but the widest
 * when they start with different characters, as only one gets on; their sum otherwise), a lookaround what it can try
 * (tailCost). What a repeat without bound reads past its least count is left to the cost (readsFar, fastCost). */
function fixedWidth(seq) {
  let w = 0
  for (const t of seq) {
    if (t.type === 'backref' || t.mod) return Infinity
    const count = t.max === Infinity ? t.min : t.max
    if (t.type === 'look') w += tailCost(t.body)
    else if (t.type === 'group' && count) {
      const ws = t.body.map(fixedWidth)
      w += count * (t.body.length > 1 && steeredAlts(t.body) ? t.body.length - 1 + Math.max(...ws) : ws.reduce((a, b) => a + b, 0))
    } else if (atom(t)) w += count
    if (w > MAX_FAST_WIDTH) return w
  }
  return w
}

/** The least shift q ≥ 1 at which a sequence of sets can overlap itself (each set meets the one q places on), or its
 * length. Two places where the sequence matches are at least this far apart, so it matches at most once per q
 * characters: `ab` at most at every second place, `aa`, `.` and `\S{4}` at every place. */
function period(sets) {
  for (let q = 1; q < sets.length; q++) {
    let overlaps = true
    for (let i = 0; i + q < sets.length && overlaps; i++) overlaps = meets(sets[i], sets[i + q])
    if (overlaps) return q
  }
  return sets.length
}
const MAX_TAIL_WAYS = 64
const cross = (a, b) => a.flatMap((x) => b.map((y) => [...x, ...y]))
/** The plain sequences of sets that terms of a fixed count can match, one per way through their groups (assertions left
 * out): null for any other term, or past MAX_TAIL_WAYS ways. */
function ways(seq) {
  let out = [[]]
  for (const t of seq) {
    if (t.type === 'assert') continue
    let each
    if (variable(t) || t.min > MAX_FAST_WIDTH) return null
    if (atom(t)) each = [Array(t.min).fill(t.set)]
    else if (t.type === 'group') {
      const one = []
      for (const s of t.body) {
        const w = ways(s)
        if (!w) return null
        one.push(...w)
      }
      each = [[]]
      for (let r = 0; r < t.min && each.length <= MAX_TAIL_WAYS; r++) each = cross(each, one)
    } else return null
    out = cross(out, each)
    if (out.length > MAX_TAIL_WAYS) return null
  }
  return out
}
/** What the part after the open-ended repeat tries at one place, on average over the places of any text, at most: one
 * try per way, and for each k, the share of places where the first k sets of a way can match (1/period: `main` tries
 * 1 + 1/2 + 1/3 + 1/4 characters, `.{4}` four). When the ways start with characters that differ, they share the places
 * (at most all of them for each k). Infinity when it cannot be read so. */
function tailWork(seq) {
  const ps = ways(seq)
  if (!ps) return Infinity
  const apart = ps.length > 1 && ps.every((p) => p.length) && ps.every((p, x) => ps.every((q, y) => y <= x || !meets(p[0], q[0])))
  let work = ps.length
  for (let k = 1; k <= Math.max(...ps.map((p) => p.length)); k++) {
    let share = 0
    for (const p of ps) if (p.length >= k) share += 1 / period(p.slice(0, k))
    work += apart ? Math.min(1, share) : share
  }
  return work
}
/** What the lookarounds of a sequence, in groups too, can try in all at one place (tailCost each). */
function lookWidth(alts) {
  let w = 0
  for (const seq of alts) {
    for (const t of seq) {
      if (t.type === 'look') w += tailCost(t.body)
      else if (t.type === 'group') w += lookWidth(t.body)
    }
  }
  return w
}

/** How many characters the part after the open-ended repeat can try at one position, or Infinity when it can repeat:
 * atoms of fixed count, assertions, and groups and lookarounds of those, counted from the end. Alternatives that start
 * with different characters cost one character each and then the longest one with what follows (only one gets past its
 * first character); alternatives that can start alike each cost themselves and what follows. `then`: the cost of what
 * follows the alternatives. */
function tailCost(alts, then = 0) {
  const seqCost = (seq) => {
    let w = then
    for (let k = seq.length - 1; k >= 0; k--) {
      const t = seq[k]
      if (t.type === 'assert' && t.min === 1 && t.max === 1) continue
      if (t.type === 'backref' || t.mod || variable(t)) return Infinity
      if (t.type === 'look') w += tailCost(t.body)
      else if (t.type === 'group') for (let r = 0; r < t.max && w <= MAX_FAST_TAIL; r++) w = tailCost(t.body, w)
      else if (atom(t)) w += t.max
      else return Infinity
      if (w > MAX_FAST_TAIL) return w
    }
    return w
  }
  const costs = alts.map(seqCost)
  if (alts.length < 2) return costs[0] ?? then
  const firsts = alts.map((s) => firstOf(s))
  const steered = firsts.every((f, x) => !f.empty && firsts.every((g, y) => y <= x || !meets(f.set, g.set)))
  return steered ? alts.length - 1 + Math.max(...costs) : costs.reduce((a, b) => a + b, 0)
}

/**
 * Whether a rule is fast: its worst-case time on a text of n characters is about n times the number of places where its
 * literal text occurs, times a small fixed factor, with one scan. True only for this shape, read from the source and
 * never run:
 *
 * - at most MAX_FAST_SOURCE characters, one alternative at the top, no back-reference, no group with modifiers, and not
 *   the u flag (with it, and a character past Latin-1 in the command, the engine runs these shapes several times slower);
 * - first, optionally, assertions (`^`, `\b`, `\B`) and one group of the shape `(?:^|[;&|]\s*)` (prefixGroup): each
 *   alternative starts with a character that is not a blank, or holds assertions only, so a match never starts on a
 *   blank;
 * - then literal text: two or more plain ASCII characters, the first not a blank (`psql`, `deploy\.sh`);
 * - then any terms, of which at most one is a repeat that the next character cannot decide (the open-ended repeat, such
 *   as `.*`): every other repeat or optional part must stop where the text that follows it cannot continue it (`\s+`
 *   before `push`, `\S+` before `\s`), and every group before the open-ended repeat must be steered by its first
 *   character (`(apply|destroy)`);
 * - after the open-ended repeat, only terms of a fixed count (literals, classes, assertions, groups of those), trying at
 *   most MAX_FAST_TAIL characters at one position (tailCost);
 * - after the literal text, terms of a bounded count read at most MAX_FAST_WIDTH characters in all (fixedWidth:
 *   `\S{128}`, `.{9999}`, `\S{0,9999}` and `(?:\S\S){64}` are too many), and lookarounds hold no repeat, try at most
 *   MAX_FAST_TAIL characters in all (lookWidth) and come before any repeat that reads on past blanks;
 * - its cost (fastCost) is at most MAX_FAST_COST. From each place its literal text occurs, a repeat that reads on past
 *   blanks (`.*`, `\S+`) can read to the end of the text and give it all back, place by place, so its time grows as the
 *   square of the length. The cost is that square's factor, read from the source: the places the literal text can occur
 *   (one in period(literal): `ab` at most every second place, `aa` at every place), times two, plus what the open-ended
 *   repeat tries after each place it gives back (tailWork: `\bmain\b` little, `.{10}` or `a{10}` ten characters). A rule
 *   without such a repeat costs 0: its time grows as the length.
 *
 * So `^git\s+push\b.*\bmain\b`, `psql\b.*\b(update|delete|insert)\b`, `\bterraform\s+(apply|destroy)\b` and
 * `(?:^|[;&|]\s*)npm\s+publish\b` are fast; `.*foo`, `\s*foo`, `(?:^|\s+)foo`, `.*foo.*bar`, `(a+)+b`, `aa.*b`, a path
 * prefix such as `(?:\S*\/)?deploy` (it reads on to the end of the word from every place in it) and
 * `kubectl\s+apply\s+.*prod` (`\s+` then `.*`: two repeats that share the blanks) are not. When in doubt, not fast.
 * flags: the rule's (i, m, s, u).
 */
export const fastRule = (source, flags = '') => fastShape(source, flags) === null

/** Why a rule is not fast (see fastRule), as a fixed code, or null when it is: too-long, unreadable, unicode (the u
 * flag), alternatives (a | at the top), backref, modifiers, lookaround (one that holds a repeat, comes after a repeat
 * that reads far, or lookarounds that try too much in all), prefix (a group before the literal text that is not like
 * `(?:^|[;&|]\s*)`, a path prefix among them), no-literal (it does not start with two literal characters), width (a
 * fixed part that reads too much), group (a group before the open-ended repeat that its first character does not
 * steer), repeats (a second open-ended repeat, or any repeat after it), tail (too much after it) or cost (fastCost over
 * MAX_FAST_COST). */
export const fastShape = (source, flags = '') => readFast(source, flags).why

/** A fast rule's cost (see fastRule): the factor of the square of the text's length in its worst-case time, read from
 * the source; 0 for a rule whose time grows as the length. null for a rule that is not fast. */
export function fastCost(source, flags = '') {
  const r = readFast(source, flags)
  return r.why === null ? r.cost : null
}

/** A fast rule's cost is at most this. Timed on text made to slow such rules down (docs/hook.md). */
export const MAX_FAST_COST = 3

function readFast(source, flags) {
  let alts
  const src = String(source)
  const f = String(flags)
  if (src.length > MAX_FAST_SOURCE) return { why: 'too-long' }
  try {
    if (!/^[imsu]*$/.test(f)) return { why: 'unreadable' }
    alts = parseRegex(src, f)
  } catch {
    return { why: 'unreadable' }
  }
  if (f.includes('u')) return { why: 'unicode' }
  if (alts.length !== 1) return { why: 'alternatives' }
  if (anyTerm(alts, (t) => t.type === 'backref')) return { why: 'backref' }
  if (anyTerm(alts, (t) => t.mod)) return { why: 'modifiers' }
  if (anyTerm(alts, (t) => t.type === 'look' && anyTerm(t.body, (x) => variable(x) || x.type === 'look'))) return { why: 'lookaround' }
  const seq = alts[0]
  let k = 0
  while (k < seq.length && zeroWidth(seq[k])) k++
  if (k < seq.length && seq[k].type === 'group') {
    if (!prefixGroup(seq[k])) return { why: 'prefix' }
    k++
    while (k < seq.length && zeroWidth(seq[k])) k++
  }
  let lit = 0
  while (k + lit < seq.length && literalChar(seq[k + lit])) lit++
  if (lit < 2 || meets(seq[k].set, SPACE)) return { why: 'no-literal' }
  // Kept apart from the cost findings' reading, which must agree: a fast rule never starts with a scan.
  if (lead(seq) === 'scan') return { why: 'prefix' }
  const literal = seq.slice(k, k + lit).map((t) => t.set)
  const body = seq.slice(k + lit)
  if (lookWidth([body]) > MAX_FAST_TAIL) return { why: 'lookaround' }
  if (fixedWidth(body) > MAX_FAST_WIDTH) return { why: 'width' }
  // The cost: from each place where the literal text occurs (at most one per period of it), a repeat that reads on past
  // blanks can read to the end of the text and give it back place by place; at each such place a repeat the next
  // character decides costs one try, the open-ended repeat the work of what follows it (tailWork).
  let far = false
  for (let j = 0; j < body.length; j++) {
    const t = body[j]
    if (t.type === 'assert') continue
    // A lookaround after a repeat that reads far would run again at every place it gives back.
    if (far && anyTerm([[t]], (x) => x.type === 'look')) return { why: 'lookaround' }
    if (t.type === 'look') continue
    const rest = firstOf(body, j + 1)
    if (inner(t)) {
      // A group before the open-ended repeat: steered by its first character, inside and out.
      const g = groupFirst(t)
      if ((t.max > 1 && g.empty) || !deterministic(t.body, t.max > 1 ? union(g.set, rest.set) : rest.set) ||
        (variable(t) && meets(g.set, rest.set))) return { why: 'group' }
      if (readsFar(t)) {
        // Its own lookarounds would run again in every round.
        if (anyTerm(t.body, (x) => x.type === 'look')) return { why: 'lookaround' }
        far = true
      }
      continue
    }
    if (!variable(t)) continue
    // A repeat the next character decides (or the last term), or else the one open-ended repeat: after it, fixed terms
    // only, and few of them.
    const after = body.slice(j + 1)
    const decided = (!rest.empty && !meets(t.set, rest.set)) || (rest.empty && after.every((x) => x.type === 'assert' || x.type === 'look'))
    if (decided) {
      if (readsFar(t)) far = true
      continue
    }
    if (anyTerm([after], (x) => x.type === 'look')) return { why: 'lookaround' }
    const tail = tailCost([after])
    if (tail === Infinity) return { why: 'repeats' }
    if (tail > MAX_FAST_TAIL) return { why: 'tail' }
    return costly((2 + tailWork(after)) / period(literal))
  }
  return costly(far ? 2 / period(literal) : 0)
}
/** The cost in hundredths, rounded up, so that costs add up exactly. */
const costly = (raw) => {
  const cost = raw > 0 ? Math.ceil(raw * 100 - 1e-9) / 100 : 0
  return cost > MAX_FAST_COST ? { why: 'cost', cost } : { why: null, cost }
}
/** A term that can read to the end of the text: an unbounded repeat of anything but blanks, or a group that holds one or
 * repeats without bound. */
const readsFar = (t) => (unbounded(t) && !(atom(t) && onlyBlanks(t.set))) || (inner(t) && anyTerm(t.body, readsFar))
