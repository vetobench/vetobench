// The shape of a regular expression source: read, never run. Used by vetobench policy check (cost findings, and which
// patterns it runs on its made-up commands). Pure: no input, no output, nothing from the network.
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

// ---- Long commands: how much work a pattern can take on a crafted command ----
//
// On a command it does not match, a backtracking engine tries every way the pattern's repeats can split the text. This
// estimates how many ways (steps) there are on a crafted command at the hook's limit, n characters (a rule runs on up to
// 4 KiB, an ignore pattern on up to 32 KiB), as a power of two:
// - A run: repeats that can match the same text, side by side or apart only by required text that they can also match
//   (`\S*\S*`, `a*a*a*`, `foo.*bar.*baz`); x is the set of characters they all match (a repeated group must still fit in
//   it). An unbounded repeat can stop at about n places (n / u for a group whose rounds take at least u characters), a
//   bounded one at max - min + 1, and k unbounded ones split a text in about n^k / k! ways. Required text between two of
//   them leaves as many places as a text can hold copies of it: n / its period.
// - Tries: a rule is tried again after each command start (`;`, `&`, `|`, `(`, a line break), an ignore pattern or an
//   anywhere rule at every position. When the run's text can hold the pattern's start (each required character before
//   the run, and for a rule a command start), every try reads on over the same text: one more factor of n / the period
//   of that start, counted with the others in the factorial. A `^` at the start of every alternative (without the m flag)
//   leaves one try; with it, tries start after line breaks only. Texts that must recur this way (the start, the text
//   between repeats) and share no character take separate places, so each fits fewer times. A rule that begins with an
//   assignment (`x=`) is read behind the anchor hook run puts before it, whose own repeats can share its text.
// - Something after the run must be able to fail. Where the rest of the pattern can match nothing (`foo.*` at the end),
//   reaching it is a match, so the repeats there and after it multiply nothing.
// - Each optional part right after the run, before anything that can fail (`a+b*c*Q`), is tried again at every place the
//   run gives back, at a few steps each. The run's innermost repeat costs more per step when it is a group with
//   alternatives or repeats inside, or a counted repeat ({n,m}).
// It reads the source and never runs it: a heuristic, calibrated on measured shapes, that names shapes known to be slow.
// The engine's own shortcuts make a step cost more or less from one shape to another, so it is right to within a few
// powers of two at best.

/** The characters after which a command can start: a line break, `;`, `&`, `|` and `(` (also the one of `$(`). */
const START_CHARS = mk(ranges([10, 10], [38, 38], [40, 40], [59, 59], [124, 124]), 0)
/** The characters two sets both match. A set not read exactly matches everything. */
const intersect = (a, b) => (a.unknown ? b : b.unknown ? a
  : mk([a.w[0] & b.w[0], a.w[1] & b.w[1], a.w[2] & b.w[2], a.w[3] & b.w[3]], a.other & b.other, a.named && b.named))
/** Whether every character of b is in a, when both are read exactly and b is ASCII only (otherwise: no). */
const covers = (a, b) => !a.unknown && !b.unknown && b.other === 0 && b.w.every((x, i) => (x & ~a.w[i]) === 0)
/** Runs followed at once, per sequence: past this many, the ones with the lowest estimate so far are dropped. */
const MAX_OPEN_RUNS = 16
/** Sets kept per run for the text before it and between its repeats: past this many, the oldest are dropped, which can
 * only make the estimate larger. */
const MAX_KEPT = 32
/** Texts that must recur in a run (see record): with more than this many, they are not counted as taking separate places. */
const MAX_SPACERS = 8
/** log2 of how much more a round of a group with alternatives or repeats inside costs than one character of a class
 * (measured: `(?:a|b)+Q` against `[ab]+Q`). */
const GROUP_COST = 2
/** The same for a counted repeat ({n,m}) (measured: `a{0,20}a{0,20}a{0,20}Q`). */
const COUNTED_COST = 1.4
/** Steps an optional part after a run costs at each place the run gives back (measured: `a+b*Q` against `a+Q`). */
const AFTER_COST = 4
/** The hook's limits: rules run on up to `rule` characters, ignore patterns on up to `ignore` (MAX_RULE_TEXT and
 * MAX_IGNORE_TEXT in replay.js). policy.js passes them, with the anchor hook run puts before each rule. */
const LENGTHS = { rule: 4096, ignore: 32 * 1024 }
/** Every character the terms of a list of alternatives can match (a back-reference: any). */
function charsOf(alts) {
  let set = EMPTY
  for (const seq of alts) {
    for (const t of seq) {
      if (t.type === 'backref') return ALL
      if (inner(t)) set = union(set, charsOf(t.body))
      else if (t.set) set = union(set, t.set)
    }
  }
  return set
}

/** The fewest characters a list of alternatives can match. */
function minLength(alts) {
  let best = Infinity
  for (const seq of alts) {
    let n = 0
    for (const t of seq) {
      if (t.type === 'group') n += t.min * minLength(t.body)
      else if (atom(t)) n += t.min
    }
    best = Math.min(best, n)
  }
  return best === Infinity ? 0 : best
}
/** Whether a list of alternatives can match a nonempty text of characters of x only: one of them whose every required
 * term can (lookarounds, assertions and back-references are taken to allow it). */
const usable = (alts, x) => alts.some((seq) => seq.some((t) => t.min > 0 || variable(t)) && seq.every((t) => t.min === 0 ||
  t.type === 'assert' || t.type === 'look' || t.type === 'backref' || (t.type === 'group' ? usable(t.body, x) : meets(t.set, x))))
/** A term the engine can pass over without reading anything or testing anything: optional, or a group with an alternative
 * of such terms only. */
const optional = (t) => t.min === 0 || (t.type === 'group' && t.body.some((s) => s.every(optional)))
/** The smallest shift q at which a text made of these sets, in order, can repeat (each set meets the one q after it). */
function period(sets) {
  for (let q = 1; q < sets.length; q++) {
    let ok = true
    for (let j = 0; ok && j + q < sets.length; j++) ok = meets(sets[j], sets[j + q])
    if (ok) return q
  }
  return Math.max(1, sets.length)
}
/** log2(k!), from a table that grows as needed. */
const FACTORIALS = [0]
const log2Factorial = (k) => {
  while (FACTORIALS.length <= k) FACTORIALS.push(FACTORIALS[FACTORIALS.length - 1] + Math.log2(FACTORIALS.length))
  return FACTORIALS[k]
}
const kept = (list, more) => {
  const all = list.concat(more)
  return all.length > MAX_KEPT ? all.slice(all.length - MAX_KEPT) : all
}

const NAME_START = mk(ranges([65, 90], [95, 95], [97, 122]), 0)
const NAME_CHAR = mk(ranges([48, 57], [65, 90], [95, 95], [97, 122]), 0)
const EQUALS = mk(ranges([61, 61]), 0)
/**
 * Whether a rule begins with an assignment (`NAME=`, as `x=` or `\w+=` do): hook run's anchor passes over assignments
 * before a command (`A=1 B=2 cmd`), so its own repeat of them can then share the rule's text. Read on the characters,
 * classes and escapes at the start of each alternative: name characters, then a required `=` (alone or in a small class).
 */
function assignmentFirst(alts) {
  return alts.some((seq) => {
    let name = 0
    for (const t of seq) {
      if (t.type === 'assert' || t.type === 'look') continue
      if (!atom(t)) return false
      if (name > 0 && t.min > 0 && meets(t.set, EQUALS) && !t.set.unknown && size(t.set) <= 4) return true
      if (!meets(t.set, name === 0 ? NAME_START : NAME_CHAR)) return false
      name += 1
    }
    return false
  })
}

/**
 * The work a pattern can take on a crafted command it does not match, at the hook's limits, as log2 of steps:
 * { rule, anywhere, ignore }, each { steps, shared, chain }: a rule tried after command starts on up to hook.rule
 * characters, an anywhere rule tried at every position on as many, an ignore pattern at every position on up to
 * hook.ignore. steps: the largest estimate of a run (see above); shared: the largest without the optional parts after
 * runs; chain: how many optional parts the run of the largest estimate has. wrapped: the alternatives of the rule as
 * hook run tests it, behind the anchor (hook.anchor), whose own repeats (blanks, NAME=value) can share text with the
 * rule's; without it, a rule is read on its own.
 */
function lengthGrowth(alts, flags, hook, wrapped) {
  const multiline = flags.includes('m')
  const caret = alts.every((seq) => {
    const t = seq.find((x) => x.type !== 'look')
    return t?.type === 'assert' && t.ch === '^'
  })
  const lengths = hook
  const RULE = ['rule', hook.rule, true]
  const OTHERS = [['anywhere', hook.rule, false], ['ignore', hook.ignore, false]]
  /** The kinds the runs of the walk under way are recorded for. */
  let kinds = wrapped ? OTHERS : [RULE, ...OTHERS]
  const out = {}
  for (const kind of ['rule', 'anywhere', 'ignore']) out[kind] = { steps: 0, shared: 0, chain: 0 }
  /** Whether the tries of the pattern can start inside the run's text: then they all read on over it. */
  const restarts = (r, anchored) => {
    if (r.once || (caret && !multiline)) return false
    if (caret && !has(r.x, 10)) return false
    if (anchored && !meets(r.x, START_CHARS)) return false
    return r.pre.every((s) => meets(s, r.x))
  }
  const record = (r) => {
    for (const [kind, n, anchored] of kinds) {
      const log = Math.log2(n)
      const again = restarts(r, anchored)
      let bits = r.unbounded * log - r.unboundedRound + (n === lengths.rule ? r.boundedRule : r.boundedIgnore) - r.apart -
        log2Factorial(r.unbounded + (again ? 1 : 0)) + (r.heavy ? GROUP_COST : 0) + (r.counted ? COUNTED_COST : 0)
      if (again) bits += log - Math.log2(anchored ? r.preRulePeriod : r.prePeriod)
      // No repeat that reads on and no tries inside the text: as many tries as stretches of the run's longest text fit.
      else if (r.unbounded === 0 && !r.once) bits += Math.max(0, log - Math.log2(r.span + r.pre.length + 1))
      // Texts that must recur (the start of each try, the text between two repeats) and share no character take
      // separate places: k of them fit n / k times less often each.
      const spacers = again ? [...r.spacers, anchored ? r.preRuleChars : r.preChars] : r.spacers
      if (spacers.length > 1 && spacers.length <= MAX_SPACERS && spacers.every((a, i) => spacers.every((b, j) => j <= i || !meets(a, b)))) {
        bits -= spacers.length * Math.log2(spacers.length)
      }
      const o = out[kind]
      const steps = bits + Math.log2(1 + AFTER_COST * r.after)
      if (bits > o.shared) o.shared = bits
      if (steps > o.steps) { o.steps = steps; o.chain = r.after }
    }
  }
  /** What a repeat adds to a run (read once per term). */
  const repeats = new Map()
  const repeatOf = (t) => {
    if (repeats.has(t)) return repeats.get(t)
    const round = t.type === 'group' ? Math.max(1, minLength(t.body)) : 1
    const heavy = t.type === 'group' && (t.body.length > 1 || anyTerm(t.body, variable))
    const ways = t.max - t.min + 1
    const a = t.max === Infinity
      ? { unbounded: 1, unboundedRound: Math.log2(round), boundedRule: 0, boundedIgnore: 0, span: 0, heavy, counted: false }
      : { unbounded: 0, unboundedRound: 0, boundedRule: Math.log2(Math.min(ways, lengths.rule / round)),
        boundedIgnore: Math.log2(Math.min(ways, lengths.ignore / round)), span: t.max * round, heavy, counted: t.max > 1 }
    repeats.set(t, a)
    return a
  }
  const unionOf = (sets) => sets.reduce(union, EMPTY)
  // heavy and counted: of the run's last repeat, the innermost loop, which takes most of the steps.
  const open = (t, x, ctx) => ({ ...repeatOf(t), x, groups: t.type === 'group' ? [t.body] : [], apart: 0, between: [], gap: [], spacers: [],
    after: 0, failed: false, once: ctx.once, pre: ctx.pre, prePeriod: period(ctx.pre), preRulePeriod: period([START_CHARS, ...ctx.pre]),
    preChars: unionOf(ctx.pre), preRuleChars: union(START_CHARS, unionOf(ctx.pre)) })
  /** A run with t as one more of its repeats (set: the characters t can match), or null when they share no text: x, the
   * text between them, and every repeated group of the run must still fit in the characters they all match. */
  const join = (r, t, set) => {
    const x = intersect(r.x, set)
    if (!meets(x, x) || !r.between.every((s) => meets(s, x)) || !r.gap.every((s) => meets(s, x))) return null
    if (t.type === 'group' && !usable(t.body, x)) return null
    if (x !== r.x && !r.groups.every((body) => usable(body, x))) return null
    const a = repeatOf(t)
    return { ...r, x, unbounded: r.unbounded + a.unbounded, unboundedRound: r.unboundedRound + a.unboundedRound,
      boundedRule: r.boundedRule + a.boundedRule, boundedIgnore: r.boundedIgnore + a.boundedIgnore, span: Math.min(r.span + a.span, lengths.ignore),
      heavy: a.heavy, counted: a.counted, groups: t.type === 'group' ? kept(r.groups, [t.body]) : r.groups,
      apart: r.apart + (r.gap.length ? Math.log2(period(r.gap)) : 0), between: kept(r.between, r.gap),
      spacers: r.gap.length && r.spacers.length <= MAX_SPACERS ? r.spacers.concat([unionOf(r.gap)]) : r.spacers, gap: [], after: 0, failed: false }
  }
  /** A run past a term that is not one of its repeats: required text (set, min times), or an optional part it passes over,
   * which the engine tries at every place the run gives back until something there can fail. */
  const pass = (r, t, set) => ({ ...r, gap: t.min > 0 ? kept(r.gap, new Array(Math.min(t.min, MAX_KEPT)).fill(set)) : r.gap,
    after: r.after + (t.min === 0 && !r.failed ? 1 : 0), failed: r.failed || (t.min > 0 && !covers(set, r.x)) })
  const rank = (r) => r.unbounded * 16 - r.unboundedRound + r.boundedIgnore - r.apart + (r.heavy ? GROUP_COST : 0) + Math.log2(1 + AFTER_COST * r.after)
  const trim = (runs) => (runs.length <= MAX_OPEN_RUNS ? runs : [...runs].sort((a, b) => rank(b) - rank(a)).slice(0, MAX_OPEN_RUNS))
  /**
   * Walk a sequence from the runs open before it; returns the runs open after it. ctx: pre, the required sets before it;
   * end, whether what follows it can match nothing (then past its last required term a match is certain); once, whether
   * it is tried at one place only.
   */
  const walk = (seq, runs, ctx) => {
    let cut = seq.length
    if (ctx.end) while (cut > 0 && optional(seq[cut - 1])) cut--
    let live = runs
    let { pre } = ctx
    for (let k = 0; k < seq.length; k++) {
      const t = seq[k]
      if (k >= cut) {
        // A match is certain here: the runs end, and the parts left are tried once, from here.
        if (inner(t)) for (const s of t.body) walk(s, [], { pre: [], end: true, once: true })
        continue
      }
      if (t.type === 'assert' || t.type === 'backref') { for (const r of live) record(r); continue }
      if (t.type === 'look') {
        // Tried where the pattern got to: after the same required text.
        for (const r of live) record(r)
        for (const s of t.body) walk(s, [], { pre, end: true, once: ctx.once })
        continue
      }
      if (t.type === 'group') {
        const set = charsOf(t.body)
        let next = []
        // Once through its alternatives, then, repeated, as a repeat of its own.
        const end = ctx.end && k + 1 >= cut && t.min <= 1
        for (const s of t.body) next = next.concat(walk(s, live, { pre, end, once: ctx.once }))
        if (t.min === 0) next = next.concat(live.map((r) => pass(r, t, set)))
        if (variable(t) && t.max > 1) {
          for (const r of live) {
            const j = join(r, t, set)
            if (j) next.push(j)
          }
          next.push(open(t, set, { pre, once: ctx.once }))
        }
        live = trim(next)
        continue
      }
      const next = []
      for (const r of live) {
        if (t.min > 0 && !covers(t.set, r.x)) record(r)
        const j = variable(t) && meets(t.set, r.x) ? join(r, t, t.set) : null
        if (j) next.push(j)
        if (t.min === 0 || meets(t.set, r.x)) next.push(pass(r, t, t.set))
      }
      if (variable(t)) next.push(open(t, t.set, { pre, once: ctx.once }))
      live = trim(next)
      if (t.min > 0) pre = kept(pre, new Array(Math.min(t.min, MAX_KEPT)).fill(t.set))
    }
    return cut < seq.length ? [] : live
  }
  for (const seq of alts) walk(seq, [], { pre: [], end: true, once: false })
  if (wrapped) {
    kinds = [RULE]
    for (const seq of wrapped) walk(seq, [], { pre: [], end: true, once: false })
  }
  return out
}

/**
 * The shape of a pattern source, for the cost warnings: { scanFirst, nested, backref, repeats, repeatRun, broadRun,
 * growth }, or null when it cannot be read (or is longer than MAX_SHAPE_SOURCE). flags: the pattern's own (a rule's
 * flags; ignore patterns have none). scanFirst: it can start with an unbounded scan (`.*`, `\s+`, `[\s\S]*`, `[^;]*` …),
 * also inside a group or a lookahead or after an optional part. nested: a repeat over a group whose iterations can split
 * the same text in more than one way (nestedRepeat). backref: `\1` or `\k<name>`. repeats: how many repeats of variable
 * width it holds; repeatRun: the longest run of them with nothing between them that they cannot share; broadRun: the same
 * for repeats of broad terms. growth: the work it can take on a crafted command at the hook's limits (lengthGrowth;
 * hook: { rule, ignore }, the limits in characters, and anchor, the source hook run puts before a rule, if any). It reads
 * the source and never runs it, and is a heuristic: it names shapes known to be slow, not every slow pattern.
 */
export function regexShape(src, flags = '', hook = LENGTHS) {
  try {
    const text = String(src)
    if (text.length > MAX_SHAPE_SOURCE) return null
    const f = String(flags)
    const alts = parseRegex(text, f)
    const wrapped = hook.anchor && assignmentFirst(alts) ? parseRegex(`${hook.anchor}(?:${text})`, f) : null
    return { scanFirst: alts.some((s) => lead(s) === 'scan'), nested: anyTerm(alts, nestedRepeat), backref: anyTerm(alts, (t) => t.type === 'backref'),
      repeats: countRepeats(alts), repeatRun: longestRun(alts, () => true, true), broadRun: longestRun(alts, broadAtom, false),
      growth: lengthGrowth(alts, f, hook, wrapped) }
  } catch {
    return null
  }
}

/** A run of more repeats of variable width than this in one pattern, or a run of more than SLOW_RUN repeats of broad
 * terms, and the check does not run the pattern: its time can grow as a power of the text's length. */
export const MAX_REPEATS = 4
/** At most this many repeats of broad terms in a run, and the check still runs the pattern (whether it is slow on a long
 * command is for lengthGrowth to say). */
export const SLOW_RUN = 3
/** An estimate of this many steps (log2) or more on a crafted command at the hook's limit is a cost warning: about the
 * work that takes a second on a fast machine. */
export const SLOW_STEPS = 29.5

/** Whether the check runs a pattern of this shape on its made-up commands (at most MAX_SAMPLE_LENGTH characters). */
export const runsShape = (s) => Boolean(s) && !s.nested && !s.backref && s.repeatRun <= MAX_REPEATS && s.broadRun <= SLOW_RUN
