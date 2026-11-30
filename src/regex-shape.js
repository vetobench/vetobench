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

// ---- Long commands: how the time can grow with the command's length ----
//
// On a command with no match, a backtracking engine tries every way the pattern's repeats can split the text. One repeat
// that reads on (`.*`) from each place the pattern is tried costs about the length of the text there; each further
// repeat that can share that text (`\S*\S*`, or `.*bar.*` where `.*` can also read `bar`) multiplies it by the length
// again. And the places it is tried add one more factor when the text one try reads can hold the start of another: a
// rule is tried after each command start (`;`, `&`, `|`, `(`, a line break), an `ignore` pattern or an `anywhere` rule at
// every position. Two repeats that share text and a text that holds further starts make the time grow as the cube of
// the length (`foo\S*\S*bar` on `;foo;foo;…`), three repeats at least as the cube from one start (`a*a*a*b`).

/** A repeat that can read on for long: unbounded, or more than LONG_REPEAT characters. */
const LONG_REPEAT = 64
const longRepeat = (t) => atom(t) && t.max > LONG_REPEAT
/** The characters after which a command can start: a line break, `;`, `&`, `|` and `(` (also the one of `$(`). */
const START_CHARS = mk(ranges([10, 10], [38, 38], [40, 40], [59, 59], [124, 124]), 0)
/** At most this many required characters between two repeats, and a run of repeats can still share text across them
 * (`foo.*bar.*baz`: three). Longer literal text between them makes each try rarer. */
export const SHORT_GAP = 8
/** The characters two sets both match. A set not read exactly matches everything. */
const intersect = (a, b) => (a.unknown ? b : b.unknown ? a
  : mk([a.w[0] & b.w[0], a.w[1] & b.w[1], a.w[2] & b.w[2], a.w[3] & b.w[3]], a.other & b.other, a.named && b.named))
/** Runs followed at once, per sequence: past this many, the ones with the fewest repeats are dropped. */
const MAX_OPEN_RUNS = 16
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

/**
 * The growth of a pattern's time with the length of a command it does not match: { shared, spread, chain }, each
 * { rule, unanchored }: for a rule tried after command starts, and for an ignore pattern or an anywhere rule tried at
 * every position.
 * - shared and spread: the highest power of the length a run of long repeats that can share text gives (degree): one per
 *   repeat of the run, plus one when the text the run shares can hold the pattern's first character and, for a rule, a
 *   command start (so the run, tried from each start, reads on over the next ones). A `^` at the start of every
 *   alternative (without the m flag) leaves a rule one place to start. shared: runs of repeats side by side, nothing
 *   required between them (`\S*\S*`, `a*a*a*`); spread: runs whose repeats are kept apart only by at most SHORT_GAP
 *   required characters that they can also match (`.*bar.*`).
 * - chain: the longest chain of optional repeats right after a long repeat that can start again at many places (as
 *   above, with that repeat alone), before something that can fail (`a+b*c*d*Q`): the engine tries the chain again at
 *   every character that repeat gives back.
 */
function lengthGrowth(alts, flags) {
  let first = EMPTY
  for (const seq of alts) first = union(first, firstOf(seq).set)
  const caret = !flags.includes('m') && alts.every((seq) => {
    const t = seq.find((x) => x.type !== 'look')
    return t?.type === 'assert' && t.ch === '^'
  })
  const crossRule = (x) => !caret && meets(x, first) && meets(x, START_CHARS)
  const crossAny = (x) => meets(x, first)
  const out = { shared: { rule: 0, unanchored: 0 }, spread: { rule: 0, unanchored: 0 }, chain: { rule: 0, unanchored: 0 } }
  const record = (d, k, x) => {
    d.rule = Math.max(d.rule, k + (crossRule(x) ? 1 : 0))
    d.unanchored = Math.max(d.unanchored, k + (crossAny(x) ? 1 : 0))
  }
  const trim = (runs) => {
    if (runs.length <= MAX_OPEN_RUNS) return runs
    return [...runs].sort((a, b) => b.k - a.k).slice(0, MAX_OPEN_RUNS)
  }
  /** Walk a sequence from the runs open before it; returns the runs open after it. gapMax: 0 for shared, SHORT_GAP for spread. */
  const walk = (seq, runs, gapMax, d) => {
    let open = runs
    for (const t of seq) {
      if (t.type === 'look') { for (const s of t.body) walk(s, [], gapMax, d); continue }
      if (t.type === 'assert' || t.type === 'backref') continue
      if (t.type === 'group') {
        let after = []
        for (const s of t.body) after = after.concat(walk(s, open, gapMax, d))
        open = trim(t.min === 0 ? open.concat(after) : after)
        continue
      }
      if (longRepeat(t)) {
        const next = [{ k: 1, x: t.set, gap: 0 }]
        for (const r of open) {
          if (meets(t.set, r.x)) next.push({ k: r.k + 1, x: intersect(r.x, t.set), gap: 0 })
          else if (t.min === 0) next.push(r) // it can match nothing: the run goes on past it
        }
        for (const r of next) if (r.k > 1) record(d, r.k, r.x)
        open = trim(next)
      } else if (t.min >= 1) {
        open = open.filter((r) => r.gap + t.min <= gapMax && meets(t.set ?? ALL, r.x)).map((r) => ({ ...r, gap: r.gap + t.min }))
      }
    }
    return open
  }
  for (const seq of alts) walk(seq, [], 0, out.shared)
  for (const seq of alts) walk(seq, [], SHORT_GAP, out.spread)
  // Chains of optional repeats after a long repeat (of a character, a class or a group: `(?:a|b)*`), in every sequence;
  // top: whether the sequence ends the pattern (then a chain at its end matches, and nothing is tried again).
  const chains = (seq, top) => {
    // optional[i]: how many optional repeats in a row start at term i; toEnd[i]: whether they reach the end of seq.
    const optional = new Array(seq.length + 1).fill(0)
    const toEnd = new Array(seq.length + 1).fill(true)
    for (let i = seq.length - 1; i >= 0; i--) {
      const opt = variable(seq[i]) && seq[i].min === 0
      optional[i] = opt ? optional[i + 1] + 1 : 0
      toEnd[i] = opt && toEnd[i + 1]
    }
    for (let i = 0; i < seq.length; i++) {
      const t = seq[i]
      // A group that ends the pattern, once: its alternatives end it too.
      if (inner(t)) for (const s of t.body) chains(s, top && t.type === 'group' && t.max === 1 && toEnd[i + 1])
      if (!(longRepeat(t) || (t.type === 'group' && t.max > LONG_REPEAT))) continue
      const n = optional[i + 1]
      if (n === 0 || (toEnd[i + 1] && top)) continue
      const set = t.type === 'group' ? charsOf(t.body) : t.set
      if (crossRule(set)) out.chain.rule = Math.max(out.chain.rule, n)
      if (crossAny(set)) out.chain.unanchored = Math.max(out.chain.unanchored, n)
    }
  }
  for (const seq of alts) chains(seq, true)
  return out
}

/**
 * The shape of a pattern source, for the cost warnings: { scanFirst, nested, backref, repeats, repeatRun, broadRun,
 * shared, spread, chain }, or null when it cannot be read (or is longer than MAX_SHAPE_SOURCE). flags: the pattern's own
 * (a rule's flags; ignore patterns have none). scanFirst: it can start with an unbounded scan (`.*`, `\s+`, `[\s\S]*`,
 * `[^;]*` …), also inside a group or a lookahead or after an optional part. nested: a repeat over a group whose
 * iterations can split the same text in more than one way (nestedRepeat). backref: `\1` or `\k<name>`. repeats: how
 * many repeats of variable width it holds; repeatRun: the longest run of them with nothing between them that they cannot
 * share; broadRun: the same for repeats of broad terms. shared, spread and chain: how its time can grow with the length
 * of a long command (lengthGrowth). It reads the source and never runs it, and is a heuristic: it names shapes known to
 * be slow, not every slow pattern.
 */
export function regexShape(src, flags = '') {
  try {
    const text = String(src)
    if (text.length > MAX_SHAPE_SOURCE) return null
    const alts = parseRegex(text, String(flags))
    return { scanFirst: alts.some((s) => lead(s) === 'scan'), nested: anyTerm(alts, nestedRepeat), backref: anyTerm(alts, (t) => t.type === 'backref'),
      repeats: countRepeats(alts), repeatRun: longestRun(alts, () => true, true), broadRun: longestRun(alts, broadAtom, false),
      ...lengthGrowth(alts, String(flags)) }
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
