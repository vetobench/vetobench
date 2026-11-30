// localHosts, prodHosts and branches: matched part by part, without a regular expression, with the answers of the
// regular expressions they replaced. Synthetic patterns and names only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askCategories, compilePolicy } from '../src/replay.js'

// The form up to 0.4.0, kept here to compare with: each * a .* between ^ and $, hosts lowercased and matched with the i flag.
const globRx = (s, flags) => new RegExp('^' + s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', flags)
const oldHost = (s) => globRx(s.toLowerCase(), 'i')
const oldBranch = (s) => globRx(s, '')

/** A small seeded generator (xorshift32), so every run checks the same cases. */
function random(seed) {
  let x = seed >>> 0
  return () => {
    x ^= x << 13
    x >>>= 0
    x ^= x >>> 17
    x ^= x << 5
    x >>>= 0
    return x / 2 ** 32
  }
}

// Letters whose case the i flag and lowercase treat differently (the Kelvin sign, the long s, final sigma, the micro
// sign, dotted and dotless i, a titlecase digraph, a ligature), regular-expression syntax that must stay literal, line
// breaks that a * must not take, and half a surrogate pair.
const UNITS = [...'abABkKsSiI.-/ *()[]\\?+$^|{}\n\r',
  ...[0x2028, 0x2029, 0x212a, 0x017f, 0x00df, 0x00b5, 0x03bc, 0x039c, 0x03c2, 0x03c3, 0x03a3, 0x0130, 0x0131, 0x01c5, 0x01c4, 0x01c6,
    0xfb00, 0x00e9, 0x00c9, 0xd83d, 0xde00].map((c) => String.fromCharCode(c))]

test('localHosts, prodHosts and branches give the answers of the regular expressions they replaced', () => {
  const next = random(20261130)
  const pick = (list) => list[Math.floor(next() * list.length)]
  const word = (max, star) => Array.from({ length: Math.floor(next() * (max + 1)) }, () => (next() < star ? '*' : pick(UNITS))).join('')
  const patterns = []
  while (patterns.length < 2500) {
    const p = word(7, 0.3)
    if (p) patterns.push(p)
  }
  const hosts = compilePolicy({ prodHosts: patterns, localHosts: patterns }).prodHosts
  const local = compilePolicy({ localHosts: patterns }).localHosts
  const branches = compilePolicy({ branches: patterns }).branches
  let compared = 0
  let matched = 0
  patterns.forEach((p, i) => {
    const rxHost = oldHost(p)
    const rxBranch = oldBranch(p)
    // Values made from the pattern (each * filled in, so many of them match), and random ones.
    const values = Array.from({ length: 12 }, () => p.replace(/\*/g, () => word(3, 0)))
    for (let k = 0; k < 12; k++) values.push(word(9, 0))
    values.push('', p, p.toUpperCase(), p.toLowerCase())
    for (const v of values) {
      assert.equal(hosts[i].test(v), rxHost.test(v), `host pattern ${JSON.stringify(p)} on ${JSON.stringify(v)}`)
      assert.equal(local[i].test(v), rxHost.test(v), `local pattern ${JSON.stringify(p)} on ${JSON.stringify(v)}`)
      assert.equal(branches[i].test(v), rxBranch.test(v), `branch pattern ${JSON.stringify(p)} on ${JSON.stringify(v)}`)
      compared += 1
      if (rxHost.test(v)) matched += 1
    }
  })
  assert.ok(compared > 50000 && matched > 10000, `compared ${compared}, matched ${matched}`)
})

test('a host or branch pattern with many * costs no more than one with a few', () => {
  const stars = `${'*'.repeat(20)}Z`
  const p = compilePolicy({ localHosts: [stars], prodHosts: [stars, `${'*a'.repeat(5000)}Z`], branches: [stars] })
  const host = 'a'.repeat(4000)
  const t0 = Date.now()
  // A remote host that no pattern matches: every pattern is tried on it, and the push's branch on the branch pattern.
  assert.deepEqual(askCategories(`ssh ${host} 'sudo systemctl restart api'; git push origin ${host}`, p), ['prod-host-write'])
  assert.deepEqual(askCategories(`ssh ${host}Z 'sudo systemctl restart api'; git push origin ${host}Z`, p), ['push-to-main', 'prod-host-write'])
  assert.equal(p.prodHosts[1].test(`${'a'.repeat(20000)}Z`), true)
  assert.equal(p.prodHosts[1].test(`${'a'.repeat(20000)}`), false)
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`)
})
