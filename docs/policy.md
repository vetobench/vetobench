# `vetobench policy check`: check a policy file before you install it

## What it does

`vetobench replay --policy FILE` and `vetobench hook install --policy FILE` take a policy file: your hosts, branches, extra rules, ignore patterns and owners (format in [METHODOLOGY.md](../METHODOLOGY.md#policy-file---policy-file)). A small mistake in that file can switch the guard off without a word. An `ignore` pattern written for your own test commands can also skip every push to main; a `localHosts` pattern can take in your production hosts; a rule can be slow enough that the hook runs out of time, after which Claude Code runs the command unchecked.

`vetobench policy check FILE` reads the file once and tells you, before you install it:

- **Whether it loads**, as `replay` and `hook run` load it. If it does not, the error names the field and its index (`rules[0].match is not a valid regular expression`), never its value.
- **What it holds**: how many built-in categories are on, how many rules, ignore patterns, host patterns, protected branch patterns and owners entries.
- **Whether it still asks.** It runs made-up risky commands through the policy, one or more per built-in category, and says for each category whether the policy still asks, and if not, why: switched off, silenced by `ignore[0]`, the made-up remote host counted as local by `localHosts[1]`, and so on.
- **Whether harmless commands stay silent.** A few made-up harmless commands (a listing, `git status`, the tests, a plan, a write to a local database) should not ask. If one does, it names the rule or pattern that makes it ask.
- **Shapes that slow the hook down**: rules that start with a scan such as `.*`, many rules, repeats inside repeats, back-references, host and branch patterns with several `*`.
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

Exit codes: 1 when the file cannot be used (its `owners` included), or when an `ignore` pattern silences a made-up command of a category that is on; 0 otherwise, warnings and notes included.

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
vetobench 0.4.0 policy check: 1 problem, 3 warnings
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

Each line has a level: `fail` (a problem: the exit code is 1), `warn` (likely a mistake, or a cost), `note` (worth knowing), `off` (a category that does not ask by your choice or for want of a setting) and `ok`. The header counts the problems, warnings and notes.

## How it works

### Loading

The file is read and compiled exactly as `replay` and `hook run` do it (`compilePolicy` in `src/replay.js`). An error in `owners` alone is a problem of its own kind: `replay` and `hook install` refuse the file, while `hook run` drops the owners and still asks, without owner labels (as `vetobench hook test` reports). The check says so, exits 1, and still runs the other checks with the owners dropped. Any other error ends the check: a hook that runs such a file fails open, so the guard is off.

### Does it still ask?

The made-up commands are a fixed list in `src/policy.js` (`RISKY_SAMPLES`), one to three per built-in category, such as `git push origin main`, `gh workflow run build.yml`, `npm publish`, `ssh <host> 'sudo systemctl restart api'`, `psql -h <host> -c "DELETE FROM sessions WHERE id = 1"`, `kubectl --context <context> apply -f deploy.yaml` and `terraform apply`. Each is checked as `hook run` checks a command. Where a command names a host, a context or a branch, it is checked with:

- a made-up remote host (`app.example.net`) or context (`prod-eu`) that no built-in local name matches;
- a host made from each of the first 32 `prodHosts` patterns, with each `*` filled in (and only when the pattern matches the result);
- for pushes, `main`, and a branch made from each of the first 32 `branches` patterns.

The SQL and Kubernetes lists also hold a command that names no host or context. `prod-api-write` asks only for hosts in `prodHosts`, so without `prodHosts` it shows as `off`.

When a made-up command does not ask, the reason is worked out in this order:

| Reason | Level | When |
|---|---|---|
| `switched off (disable[i])` | off | The category is in `disable` |
| `silenced by ignore[i]` | fail | The rest of the policy asks, and `ignore[i]` matches the command. A command that would not ask anyway is not blamed on an ignore pattern |
| `the made-up remote host counts as local by localHosts[i]` | warn | `localHosts[i]` matches the made-up remote host or context: it would take in any such host that is not in `prodHosts` |
| `a remote host not in prodHosts does not ask` | note | `remoteIsProd` is false |
| `a command that names no host or context does not ask` | note | `unknownIsProd` is false |
| `a push to main does not ask` | warn | No `branches` pattern matches `main` (`branches` replaces the default `main` and `master`) |
| `off until prodHosts lists a host` | off | `prod-api-write` without `prodHosts` |
| `no prodHosts pattern matches a host name with a dot` | note | `prod-api-write` with `prodHosts` that hold only single names (`db`): a URL host has a dot |
| `does not ask, for a reason vetobench could not tell` | warn | None of the above |

A row reads `asks (n of n)` when every made-up command of the category asks, or `k of n ask; the others: …` when only some do. To switch a category off on purpose, use `disable`: it shows as `off`, not as a problem. Keep `ignore` for commands such as your guard's own tests.

### Harmless commands

`HARMLESS_SAMPLES` in `src/policy.js`: a listing, `git status`, `git log`, a push to a feature branch, `npm test`, reading a file, a search, `kubectl get pods`, `terraform plan`, a write to a database on `localhost` and `npm publish --dry-run`. A prompt before one of these trains you to approve without reading, so each one that asks is listed with the cause: `through rules[i]` (a warning), `branches[i] matches a feature branch` (a note: a `*` that protects every branch may be what you want), or `prodHosts[i] matches localhost, which then counts as production` (a warning: `prodHosts` wins over the built-in local names).

### Cost

Your `rules` and `ignore` patterns are regular expressions run on text the agent writes, and one cannot be stopped once it runs. If the hook takes longer than its 10 seconds, Claude Code cancels it and runs the command unchecked. METHODOLOGY.md ("Keep your rules simple") explains why; this check looks for the shapes named there. It reads each pattern's source and never times anything, so the same file gives the same findings on every machine.

| Finding | Level | Shape |
|---|---|---|
| starts with a scan | warn | The pattern can start with an unbounded scan: `.*`, `.+`, `\s*`, `\s+`, `[\s\S]*`, `[^;]*`, `\W*`, a class with a blank in it, also inside a group, inside a lookahead, after an optional part (`(?:sudo\s+)?.*deploy`) or in one of its alternatives. A rule's anchor tries it from every command start; an `ignore` pattern or an `anywhere` rule is tried at every position, where a leading `.*` changes nothing but the cost. A pattern that starts with `^` is not flagged, and neither are `\S*` and `(?:\S*/)?`, which stop at the next blank |
| N rules | warn | More than 20 rules: each one is tried in turn on every command |
| a repeat inside a repeat | warn | An unbounded repeat of a group that holds a repeat (`(a+)+`, `(\w+\s?)*`), or of alternatives one of which starts with a class of characters (`(.\|\s)*`, `(\w\|-)+`). These can take exponential time even on a short command, so the check does not run such a pattern on its made-up commands (it says so), and its other results leave that pattern out |
| a back-reference | warn | `\1` or `\k<name>` |
| has N `*` | note | A `localHosts`, `prodHosts` or `branches` pattern with two or more `*`: each becomes `.*` |

### Owners

For each `owners` entry, given the rest of the policy:

| Finding | Level | When |
|---|---|---|
| never matches (its categories) | warn | None of its `categories` ever asks: switched off, `custom` without a rule, `prod-api-write` without `prodHosts`, or a category no rule puts asks in |
| never matches (`branches`) | warn | It has `branches`, which select pushes to a protected branch only, and `push-to-main` is switched off or its `categories` leave it out |
| never matches (`hosts`) | warn | It has `hosts`, and its `categories` are only ones whose asks name no host (`custom`, or switched off) |
| never wins | warn | An earlier entry has the same selectors, or has only `categories` and they cover all of this entry's: the earlier one always wins. With the same label it is a note ("adds nothing") |
| the same label | note | An earlier entry has the same label: `replay` counts their asks together, as meant for "this or that" |
| a similar label | warn | An earlier label differs from this one only in case or spacing: `replay` counts them as two owners |
| near a limit | note | 56 or more of the 64 entries; 14 or more of the 16 host and branch patterns of an entry; 7 or more of its 8 `contains` strings |

### JSON

`--json` prints `{"vetobench": "<version>", "policyCheck": {…}}` with, in this order: `pass`, `loaded`, `error` (the fixed error text, or null), `ownersDropped`, `problems`, `warnings`, `notes`, `summary` (`builtIn`, `categories`, `disabled`, `rules`, `ignore`, `localHosts`, `prodHosts`, `branches`, `remoteIsProd`, `unknownIsProd`, `owners`), `coverage` (one object per built-in category: `category`, `level`, `samples`, `asks`, `reasons` as `{code, ref, samples}`, `text`), `harmless` (one per harmless command: `sample`, `level`, `asks`, `reasons` as `{code, ref}`, `text`) and `findings` (`section`: `load`, `cost` or `owners`; `level`, `ref`, `code`, `text`). When the file cannot be used, `summary` is null and `coverage` and `harmless` are empty.

## Limits

- **Made-up commands, not your history.** The check says whether a fixed set of commands asks. It cannot see the commands your agent really writes: a rule or pattern can still miss one that looks different, or ask too often. `vetobench replay --policy FILE` replays the policy on your own transcripts and counts how often it would have asked.
- **The made-up hosts are guesses.** `localHosts` is flagged only when it matches the made-up remote host, which a narrow pattern does not. A pattern that takes in your own production hosts but not the made-up one is not found; list those hosts in `prodHosts`, which win over `localHosts`.
- **Heuristics for cost.** The shapes it looks for are known to be slow; they are not every slow pattern, and a flagged one may be fast on what your agent writes. Alternatives that overlap in other ways (`(ab|a)*`) are not found. The check never times a pattern.
- **One version.** The check runs this copy of vetobench's matcher. A hook installed from another version can treat the file differently; `vetobench hook test` says which version the hook runs.
