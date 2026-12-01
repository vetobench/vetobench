# `vetobench policy check`: check a policy file before you install it

## What it does

`vetobench replay --policy FILE` and `vetobench hook install --policy FILE` take a policy file: your hosts, branches, extra rules, ignore patterns and owners (format in [METHODOLOGY.md](../METHODOLOGY.md#policy-file---policy-file)). A small mistake in that file can switch the guard off without a word. An `ignore` pattern written for your own test commands can also skip every push to main; a `localHosts` pattern can take in your production hosts; a rule can be slow enough that the hook runs out of time, after which Claude Code runs the command unchecked.

`vetobench policy check FILE` reads the file once and tells you, before you install it:

- **Whether it loads**, as `replay` and `hook run` load it. If it does not, the error names the field and its index (`rules[0].match is not a valid regular expression`), never its value. A rule or `ignore` pattern can also load and still fail the first time it runs (a very long one makes the regular expression engine run out of stack); the check names it, as `hook run` would then ask about every command.
- **What it holds**: how many built-in categories are on, how many rules, ignore patterns, host patterns, protected branch patterns and owners entries.
- **Whether it still asks.** It runs made-up risky commands through the policy, one or more per built-in category, and says for each category whether the policy still asks, and if not, why: switched off, silenced by `ignore[0]`, the made-up remote host counted as local by `localHosts[1]`, and so on.
- **Whether harmless commands stay silent.** A few made-up harmless commands (a listing, `git status`, the tests, a plan, a write to a local database) should not ask. If one does, it names the rule or pattern that makes it ask.
- **Shapes that slow the hook down**: rules that start with a scan such as `.*`, many rules or ignore patterns, repeats inside repeats, back-references, many repeats, many broad ones in a row (`.*.*.*.*`), and shapes known to take very long on a crafted long command: repeats that can match the same text, side by side (`\S*\S*`) or apart only by text they can also match (`foo.*bar.*baz`), and a repeat followed by a chain of optional parts (`a+b*c*`). The check does not run the shapes it reads as slow on its made-up commands, and says what it could therefore not tell. It cannot recognise every slow shape.
- **Owners entries that can never match**, never win, share a label, or sit near a limit.

It only reads the file. Like the rest of vetobench, it prints fixed labels, counts and references to entries of the file (`rules[3]`, `owners[1].branches`), never a rule, a pattern, a host, a branch, a `contains` string or a command, and it sends nothing anywhere.

## Usage

```
vetobench policy check FILE [--json]
```

| Option | Effect |
|---|---|
| `FILE` | The policy file, as you would pass it to `--policy` |
| `--json` | The same as JSON (see [JSON](#json)) |

Exit codes: 1 when the file cannot be used (its `owners` included), when a rule or `ignore` pattern cannot run in the regular expression engine, when an `ignore` pattern silences a made-up command of a category that is on, or when an `ignore` pattern the check did not run could (a `?` row); 0 otherwise, warnings and notes included. If the check itself cannot finish, it prints one line that names the kind of error only (`vetobench: policy check: could not finish (RangeError)`) and exits 1.

Example, with a synthetic policy:

```json
{
  "prodHosts": ["*.prod.example.internal"],
  "branches": ["release/*"],
  "disable": ["pr-merge"],
  "rules": [
    { "match": ".*deploy\\.sh\\s+prod" },
    { "category": "ci-trigger", "match": "make\\s+release" },
    { "match": "ls" }
  ],
  "ignore": ["origin"],
  "owners": [
    { "owner": "release manager", "categories": ["infra-apply"], "branches": ["main"] },
    { "owner": "platform on-call", "categories": ["infra-apply", "k8s-write"] }
  ]
}
```

```
vetobench 0.5.0 policy check: 1 problem, 3 warnings
Policy: 11 of 12 built-in categories on, 3 rules of your own, 1 ignore pattern, 0 local and 1 production host pattern(s), 1 protected branch pattern, 2 owners entries.
Off: Pull request merge.

Does it still ask? 10 of 12 built-in categories ask before every made-up command of theirs:
  fail  Push to a main branch                 a push to main does not ask: no branches pattern matches main; silenced by ignore[0]
  off   Pull request merge                    switched off (disable[0])
  ok    CI trigger or release                 asks (3 of 3)
  ok    Repository secret or variable change  asks (2 of 2)
  ok    Package publish                       asks (3 of 3)
  ok    Write on a remote host over ssh       asks (4 of 4)
  ok    Copy to a remote host                 asks (4 of 4)
  ok    SQL write to a non-local database     asks (5 of 5)
  ok    Kubernetes change, non-local context  asks (5 of 5)
  ok    Infrastructure apply or destroy       asks (2 of 2)
  ok    Cloud resource change                 asks (3 of 3)
  ok    Write request to a production API     asks (1 of 1)

Harmless made-up commands: 10 of 11 stay silent:
  warn  a plain listing  asks, through rules[2]

Cost (pattern shapes that make the hook slow on long commands; nothing is timed):
  warn  rules[0]  starts with a scan (such as .*, \s* or [^;]*), which reads on from every command start: put literal text first, such as the program name

Owners (2 entries):
  warn  owners[0].branches  branches select pushes to a protected branch only, and its categories leave push-to-main out: it never matches

An ignore pattern silences a category that is on. To switch a category off, use "disable"; keep "ignore" for commands
such as your guard's own tests.
Next: `vetobench replay --policy FILE` counts how often it would have asked over your own history.
Fixed labels, counts and references to entries of the file only: no rule, pattern, host, branch or command
is printed. Nothing left this machine.
```

Here `branches` replaced the default `main` and `master`, so a push to main no longer asks, and the `ignore` pattern meant for one test command skips every push, also to a release branch. The exit code is 1.

Each line has a level: `fail` (a problem: the exit code is 1), `?` (the check cannot tell, because it did not run a pattern that could change the answer: a problem too), `warn` (likely a mistake, or a cost), `note` (worth knowing), `off` (a category that does not ask by your choice or for want of a setting) and `ok`. The header counts the problems, warnings and notes. Where a line names entries, it names at most 5 and counts the rest (`ignore[0], ignore[1], ignore[2], ignore[3], ignore[4] and 12 more`); at most 5 findings of one kind are listed, then counted.

## How it works

### Loading

The file is read and compiled exactly as `replay` and `hook run` do it (`compilePolicy` in `src/replay.js`). An error in `owners` alone is a problem of its own kind: `replay` and `hook install` refuse the file, while `hook run` drops the owners and still asks, without owner labels (as `vetobench hook test` reports). The check says so, exits 1, and still runs the other checks with the owners dropped. Any other error ends the check: a hook that runs such a file fails open, so the guard is off.

The JavaScript engine compiles a regular expression the first time it runs it, and a pattern that `new RegExp` accepts can still fail then: a very long one (thousands of `a?`, say) runs out of stack. So the check runs each rule and `ignore` pattern once on the empty text before anything else. One that throws is a problem (`rules[0]  cannot run in the regular expression engine (too long or too complex)`): `hook run` catches the error and asks about every command it checks, as a command vetobench could not check. The check leaves such a pattern out of its made-up commands, and never prints the engine's message, which quotes the pattern.

### Does it still ask?

The made-up commands are a fixed list in `src/policy.js` (`RISKY_SAMPLES`), one to three per built-in category, such as `git push origin main`, `gh workflow run build.yml`, `npm publish`, `ssh <host> 'sudo systemctl restart api'`, `psql -h <host> -c "DELETE FROM sessions WHERE id = 1"`, `kubectl --context <context> apply -f deploy.yaml` and `terraform apply`. Each is checked as `hook run` checks a command. Where a command names a host, a context or a branch, it is checked with:

- a made-up remote host (`app.example.net`) or context (`prod-eu`) that no built-in local name matches;
- a host made from each of the first 32 `prodHosts` patterns, with each `*` filled in (and only when the pattern matches the result and the host has at most 64 characters);
- for pushes, `main`, and a branch made from each of the first 32 `branches` patterns (at most 64 characters each).

So no made-up command is longer than 120 characters, which keeps the patterns the check runs on them quick. The SQL and Kubernetes lists also hold a command that names no host or context. `prod-api-write` asks only for hosts in `prodHosts`, so without `prodHosts` it shows as `off`.

A made-up command counts as asking only when the policy asks in the command's own category: a rule of yours that asks on it (in `custom` or in another category) does not make the category ask. When one does not ask, the reason is worked out in this order:

| Reason | Level | When |
|---|---|---|
| `switched off (disable[i])` | off | The category is in `disable`, whatever else asks. If rules of yours still ask on its made-up commands, the row adds `rules of yours still ask on n of m (rules[j])` |
| `silenced by ignore[i]` | fail | The rest of the policy asks, and `ignore[i]` matches the command. A command that would not ask anyway is not blamed on an ignore pattern |
| `cannot tell: ignore[i] was not run, and could silence it` | ? | The rest of the policy asks, no `ignore` pattern the check ran matches the command, and `ignore[i]` is one the check did not run (see [Which patterns are run](#which-patterns-are-run)). The hook runs it, and it could silence the command, so this is a problem until you simplify it |
| `the made-up remote host counts as local by localHosts[i]` | warn | `localHosts[i]` matches the made-up remote host or context: it would take in any such host that is not in `prodHosts` |
| `a remote host not in prodHosts does not ask` | note | `remoteIsProd` is false |
| `a command that names no host or context does not ask` | note | `unknownIsProd` is false |
| `a push to main does not ask` | warn | No `branches` pattern matches `main` (`branches` replaces the default `main` and `master`) |
| `off until prodHosts lists a host` | off | `prod-api-write` without `prodHosts` |
| `no prodHosts pattern matches a host name with a dot` | note | `prod-api-write` with `prodHosts` that hold only single names (`db`): a URL host has a dot |
| `does not ask, for a reason vetobench could not tell` | warn | None of the above |

A row reads `asks (n of n)` when every made-up command of the category asks, or `k of n ask; the others: …` when only some do. To switch a category off on purpose, use `disable`: it shows as `off`, not as a problem. Keep `ignore` for commands such as your guard's own tests.

### Harmless commands

`HARMLESS_SAMPLES` in `src/policy.js`: a listing, `git status`, `git log`, a push to a feature branch, `npm test`, reading a file, a search, `kubectl get pods`, `terraform plan`, a write to a database on `localhost` and `npm publish --dry-run`. A prompt before one of these trains you to approve without reading, so each one that asks is listed with the cause: `through rules[i]` (a warning), `branches[i] matches a feature branch` (a note: a `*` that protects every branch may be what you want), or `prodHosts[i] matches localhost, which then counts as production` (a warning: `prodHosts` wins over the built-in local names). When the check did not run one of your rules, the line says so: `11 of 11 stay silent (rules[0] not run: cannot tell)`, as that rule could make one of them ask.

### Cost

Your `rules` and `ignore` patterns are regular expressions run on text the agent writes, and one cannot be stopped once it runs. If the hook takes longer than its 10 seconds, Claude Code cancels it and runs the command unchecked. METHODOLOGY.md ("Keep your rules simple") explains why; this check looks for the shapes named there. It reads each pattern's source and never times anything, so the same file gives the same findings on every machine.

| Finding | Level | Shape |
|---|---|---|
| starts with a scan | warn | The pattern can start with an unbounded scan: `.*`, `.+`, `\s*`, `\s+`, `[\s\S]*`, `[^;]*`, `\W*`, a class with a blank in it, a property escape (`\P{L}*`), also inside a group, inside a lookahead, after an optional part (`(?:sudo\s+)?.*deploy`) or in one of its alternatives. A rule's anchor tries it from every command start; an `ignore` pattern or an `anywhere` rule is tried at every position, where a leading `.*` changes nothing but the cost. A pattern that starts with `^` is not flagged, and neither are `\S*`, `[^\s]*` and `(?:\S*/)?`, which stop at the next blank |
| N rules, N ignore patterns | warn | More than 20 of either: each one is tried in turn on every command. Past 1,000, a second warning: the check runs only the first 1,000 |
| a repeat inside a repeat | warn | A quantifier that can repeat more than once, a fixed `{n}` with n > 1 included, over a group whose rounds can split the same text in more than one way: a group that can match nothing (`(?:.?){20}`, `(?:x*)*`), whose alternatives can start with the same character (`(.\|\s)*`, `(?:a\|a)*`, and `(?:a\|A)*` with the `i` flag), or whose own repeats can run on into the next round (`(a+)+`, `(\w+\s?)*`). These can take exponential time even on a short command. A group that each character steers is not flagged: `(\d+\.){3}`, `(?:\s+-\S+)*`, `(?:-\S+\s+)*`, `(foo\|bar)*` |
| a back-reference | warn | `\1` or `\k<name>` |
| N repeats of variable length | warn | More than 4 repeats (`*`, `+`, `?`, `{n,}`, or `{n,m}` with m > n) in a run: on a text with no match, the ways to try them grow as a power of its length. A run ends at a literal character, or at a required term that none of its repeats can match: `\s+\S+\s+` is three runs of one, `a*b*a*` a run of two (`b*` can match nothing) |
| N repeats of broad classes | warn | 4 or more repeats of `.`, `\s`, `\S`, `\w`, `\W`, `\D`, a property escape (`\p{L}`), a negated class, a class that holds one of those or a blank, or a class that covers half of ASCII or more (`[\x00-\x7f]`), in one run (`.*.*.*.*`, `\S*\S*\S*\S*`): the check does not run such a pattern. A run of 3 is run, and warned about as repeats that can match the same text when it is slow on a long command (`.*.*.*`), not when its repeats share little (`npm\s+dist-tag\b.*\s+\S+`, where `.*` and `\s+` share only blanks and `\S+` none of them) |
| repeats that can match the same text | warn | The pattern can take very long on a crafted command at the hook's limit: 4 KiB for a rule, 32 KiB for an `ignore` pattern. The check estimates, from the source, how many ways the engine can try to split such a command between the pattern's repeats when it does not match, and warns when they are enough to take seconds. Repeats that can match the same text multiply those ways: side by side (`a*a*a*b`, `[ab]*[ab]*[ab]*c`, `(?:a\|b)*(?:a\|b)*(?:a\|b)*c`, and bounded ones such as `a{0,60}a{0,60}a{0,60}a{0,60}Q`), or apart only by text they can also match (`a.*a.*a.*b`, or `foo.*bar.*baz`, where the second `.*` is tried from each `bar` the first gives back; the longer that text, the fewer places it fits). The places where the pattern is tried again multiply them too, when the text its repeats read can hold the pattern's start. A rule is tried after each command start (`;`, `&`, `\|`, `(`, a line break): `foo\S*\S*bar` is slow on `;foo;foo;…`, because `\S` matches `;`, while `foo\w*\w*bar` and `kubectl\s+(apply\|delete)\s+.*prod` (`\s` and `.` share only blanks) are not flagged. A rule that begins with an assignment (`x=…`) is read behind the anchor, which passes over assignments before a command and so can share its text. An `ignore` pattern or an `anywhere` rule is tried at every position, and an `ignore` pattern runs on up to 32 KiB, where one repeat read again from each position can be enough (`(?:a\|b)+Q`: a round of alternatives costs more than a class). A `^` at the start of the pattern leaves one try (with the `m` flag, one after each line break). Where the rest of the pattern can match nothing, reaching it is a match and nothing multiplies there: `cat\s+\S*\.env\S*` is not flagged |
| a repeat followed by N optional parts | warn | The same estimate, where most of the work is optional parts right after a repeat, before something that can fail (`a+b*c*d*Q`, `a+\s*[;&]*Q`): the engine tries them again at every character the repeat gives back. On a rule's 4 KiB only a long chain is flagged, and only where the repeat can start again at many places |
| over the work budget | warn | The check runs each pattern on every made-up command, and some shapes it runs still cost much more than others. It weighs each pattern by its longest run of repeats (how many, and how many of them broad), by whether it is tried at every position (`ignore`, `anywhere`) or at command starts (rules), and by the number of made-up commands; once the patterns before it have used up the budget, a costly one is not run (cheaper ones after it still are). The weights are fixed numbers, so the same file gives the same answer on every machine, and the check stays within a few seconds |
| a shape vetobench could not read | warn | A pattern over 64 KiB, nested more than 256 groups deep, or one the reader does not follow |

Each pattern gets at most one finding about a run of repeats: N repeats of variable length, else N repeats of broad classes, else repeats that can match the same text or a repeat followed by optional parts (left out when it has a repeat inside a repeat, which can take far longer and is named as such). The last two are warnings about long commands only: the check still runs such a pattern on its made-up commands (of at most 120 characters, where it is quick), and the hook still runs it. They are an estimate read from the source, for shapes known to be slow, and the check cannot recognise every slow shape (see [Limits](#limits)). `hook run` stops between patterns 4 seconds after it started and asks about the command (see [docs/hook.md](hook.md#limits)), but it cannot interrupt one regular expression that is running, so one slow pattern can still take longer than the hook has.

`localHosts`, `prodHosts` and `branches` are not regular expressions: they are matched part by part, without backtracking across `*`, so the time does not grow with the number of `*` they hold, and the check has nothing to flag in them.

#### Which patterns are run

The made-up commands run every rule and `ignore` pattern but these: one the engine cannot run (see [Loading](#loading)), one with a repeat inside a repeat, a back-reference, a run of more than 4 repeats of variable length or of 4 or more broad repeats, one whose shape the check cannot read, one past the work budget, and the rules and `ignore` patterns past the first 1,000. Rules are weighed first, then `ignore` patterns, each in file order. The finding says so (`so this check did not run it on its made-up commands`), and the results say what that leaves open:

- **A rule left out** could make a harmless command ask, so the harmless line names it (`rules[0] not run: cannot tell`). That is a warning: a rule only adds asks, so no category the rows above show as asking stops asking.
- **An `ignore` pattern left out** could silence any made-up command that asks, so every such command is `cannot tell: ignore[i] was not run, and could silence it` (`?`), a problem. Simplify the pattern, or split it into ones the check can run, and check again.

### Owners

For each `owners` entry, given the rest of the policy:

| Finding | Level | When |
|---|---|---|
| never matches (its categories) | warn | None of its `categories` ever asks: switched off, `custom` without a rule, `prod-api-write` without `prodHosts` (or with only patterns no URL host can match, such as `db`), or a category no rule puts asks in (a rule the engine cannot run puts none) |
| never matches (`branches`) | warn | It has `branches`, which select pushes to a protected branch only, and `push-to-main` is switched off or its `categories` leave it out |
| never matches (`hosts`) | warn | It has `hosts`, and its `categories` are only ones whose asks name no host (`custom`, or switched off) |
| never wins | warn | An earlier entry has the same selectors, or has only `categories` and they cover all of this entry's: the earlier one always wins. With the same label it is a note ("adds nothing") |
| the same label | note | An earlier entry has the same label: `replay` counts their asks together, as meant for "this or that" |
| a similar label | warn | An earlier label differs from this one only in case or spacing: `replay` counts them as two owners |
| near a limit | note | 56 or more of the 64 entries; 14 or more of the 16 host and branch patterns of an entry; 7 or more of its 8 `contains` strings |

### JSON

`--json` prints `{"vetobench": "<version>", "policyCheck": {…}}` with, in this order: `pass`, `loaded`, `error` (the fixed error text, or null), `ownersDropped`, `problems`, `warnings`, `notes`, `summary` (`builtIn`, `categories`, `disabled`, `rules`, `ignore`, `localHosts`, `prodHosts`, `branches`, `remoteIsProd`, `unknownIsProd`, `owners`), `notRun` (`rules` and `ignore`, each `{ref, refs}`: the patterns left out of the made-up commands), `coverage` (one object per built-in category: `category`, `level`, `samples`, `asks`, `reasons` as `{code, ref, refs, samples}`, `text`), `harmless` (one per harmless command: `sample`, `level`, `asks`, `reasons` as `{code, ref, refs}`, `text`), `findings` (`section`: `load`, `cost` or `owners`; `level`, `ref`, `code`, `text`) and `findingsOmitted` (`{section, code, level, count}` for each kind of finding past the first 50, which `findings` leaves out; usually empty). A `ref` names at most 50 entries (`ignore[0], …, ignore[49] and 950 more`), or is null, and `refs` is how many there are in all. A level is `fail`, `?`, `warn`, `note`, `off` or `ok`. When the file cannot be used, `summary` and `notRun` are null and `coverage` and `harmless` are empty.

## Limits

- **Made-up commands, not your history.** The check says whether a fixed set of commands asks. It cannot see the commands your agent really writes: a rule or pattern can still miss one that looks different, or ask too often. `vetobench replay --policy FILE` replays the policy on your own transcripts and counts how often it would have asked.
- **The made-up hosts are guesses.** `localHosts` is flagged only when it matches the made-up remote host, which a narrow pattern does not. A pattern that takes in your own production hosts but not the made-up one is not found; list those hosts in `prodHosts`, which win over `localHosts`.
- **Heuristics for cost.** The shapes it looks for are known to be slow; they are not every slow pattern, and a flagged one may be fast on what your agent writes. Its work budget uses fixed weights, which are generous to the costliest shapes it runs: a file with many such patterns gets some of them "not run" (and its `?` rows) although the hook would run them in time on short commands. It skips the shapes it reads as slow, but it cannot recognise every slow shape, and a pattern it runs can still be slow on a long command that its short made-up ones do not show. The warnings about long commands are an estimate from the source: they count the ways a pattern's repeats can split a crafted command, not the engine's own shortcuts, and the cost of a step differs between shapes. So they can miss a pattern near the line, such as one repeat read again from every position of a 32 KiB command, which can still take a good part of the hook's time without a warning, and they can name a pattern that a crafted command cannot slow down after all (`foo.*foo.*foo`: on a command that holds `foo` often enough for it to give back much, it soon finds its match). The check never times a pattern.
- **Built-in categories only.** The made-up commands exercise the built-in categories. An `ignore` pattern that silences one of your own `rules` is not found, and neither is a rule that never matches what you meant it for.
- **Owners' branches are not compared with `branches`.** An `owners` entry's `branches` select pushes to a branch the policy protects; an owners branch pattern that no `branches` pattern protects never matches, and the check does not say so.
- **One version.** The check runs this copy of vetobench's matcher. A hook installed from another version can treat the file differently; `vetobench hook test` says which version the hook runs.
