# reviewer-twin

**Get reviewed by your toughest reviewer before they see your PR.**

[![CI](https://github.com/Zunairzz/reviewer-twin/actions/workflows/ci.yml/badge.svg)](https://github.com/Zunairzz/reviewer-twin/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Agent Skill](https://img.shields.io/badge/agent%20skill-SKILL.md-d97757.svg)](skills/reviewer-twin/SKILL.md)
[![Works with](https://img.shields.io/badge/works%20with-Claude%20Code%20·%20Codex%20·%20Cursor%20·%20Gemini%20·%20Copilot-555.svg)](#works-with)
![Node](https://img.shields.io/badge/node-%E2%89%A518-339933.svg)
![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)

```bash
npx skills add Zunairzz/reviewer-twin
```

That's the whole install. Then tell your agent: *"pre-review my branch"*.

## The problem

Every reviewer has habits. Alice always asks for a test on the failure path. Bob hates `any`. Your lead wants an issue for every TODO. You know this, and you still get the same comments, one review round at a time.

Generic AI review doesn't help here. It reviews like nobody in particular. The habits that matter are in your repo's PR history, written by the people who will review you.

## What it does

reviewer-twin reads your repo's past PR review comments, learns what each reviewer keeps raising, and pre-reviews your diff as that person would.

```text
$ twin who
@alice                  5 comments on these files, 2 nearby, CODEOWNERS

$ twin check auto
reviewer-twin · @alice on your diff vs main (1 files, +9 −1)
Based on 13 comments by @alice across 7 PRs (2026-03 → 2026-11)

HIGH  tests            src/payments/refund.ts  9 lines changed, no test file in this diff
                       @alice asks for tests: 5× · "This needs a regression test, it broke last month." #801
HIGH  debug logs       src/payments/refund.ts:3  console.log("refund", d);
                       @alice flags leftover logs: 3× · "nit: drop the console.log before merging" #790
HIGH  error handling   src/payments/refund.ts:6  } catch (e) {}
                       @alice checks error handling: 3× · "What happens if the gateway times out? This swallows the error." #812
MED   naming           src/payments/refund.ts:2  const d = await fetchOrder(id);
                       @alice comments on names: 1× · "`d` is not a descriptive name, call it order." #771

@alice has commented on these files before:
  src/payments/refund.ts  5 comments · last: "nit: drop the console.log before merging" #790

3 high · 1 medium · 0 low  → fix the high ones before you push
```

Then your agent reads Alice's full profile, including the comments no pattern catches ("this needs idempotency, refunds get retried"), reviews the diff in her terms, and offers to fix what she would flag.

- **Per reviewer, in their own words.** Every finding quotes a real past comment and links the PR. Nothing is made up.
- **Only what *they* care about.** Bob never comments on logs? You won't hear about logs when Bob reviews. (`--all` shows everything.)
- **Knows who will review.** `who` ranks people by their past comments on the files you touched, plus `CODEOWNERS`.
- **Remembers the files they watch.** If your reviewer commented on this file five times before, you see the last thing they said.
- **Your agent does the thinking.** The script finds patterns and quotes. The agent reads the profile and does the real review, so it catches habits a regex never could.
- **Private by default.** Review history is cached in `~/.reviewer-twin/`, outside your repo. No API key, no server, no telemetry.

## Works with

Any agent that supports [Agent Skills](https://agentskills.io): Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot, Windsurf, OpenCode and more. `npx skills add` puts it where your agent looks.

## Usage

Talk to your agent:

- *"pre-review my branch"* / *"what will my reviewer say?"*
- *"review this like @alice would"*
- *"who should review this?"*
- *"how does @bob review?"*

Or run the script yourself (it is plain Node, no install):

```bash
S=~/.agents/skills/reviewer-twin/scripts/twin.mjs

node $S fetch                 # learn from this repo's PR history (needs `gh auth login`)
node $S reviewers             # everyone who has reviewed, by comment count
node $S who                   # who will likely review your current diff
node $S profile alice         # how @alice reviews: themes, quotes, folders
node $S check alice           # pre-review your diff as @alice
node $S check auto            # pre-review as the most likely reviewer
```

### Options

| Command | Option | Default | Meaning |
|---|---|---|---|
| all | `--repo owner/name` | from `origin` | GitHub repo to learn from |
| `fetch` | `--limit N` | 2000 | newest inline review comments to fetch |
| `fetch` | `--prs N` | 30 | recent PRs whose review summaries to fetch too |
| `fetch` | `--from file.json` | | import comments from a file instead of GitHub (GitHub API format) |
| `who`, `check` | `--base ref` | `origin/HEAD`, then `main`, `master`, `develop` | what to diff against |
| `check` | `--all` | off | also show themes this reviewer has never raised |
| `check` | `--fail-on high\|medium\|low` | off | exit 1 if a finding is at or above that level (for CI or a pre-push hook) |
| `reviewers`, `who`, `profile`, `check` | `--json` | off | machine-readable output |

Exit codes: `0` ok, `1` findings at `--fail-on` level, `2` usage error, `3` no review history yet (run `fetch`).

### As a pre-push hook

```bash
# .git/hooks/pre-push
node ~/.agents/skills/reviewer-twin/scripts/twin.mjs check auto --fail-on high
```

## How it works

1. **fetch** pulls inline review comments (`GET /repos/{repo}/pulls/comments`) and review summaries of recent PRs through the GitHub CLI. Bots and authors reviewing their own PR are dropped. Results are merged into `~/.reviewer-twin/<owner>__<repo>/comments.json`.
2. **profile** tags each comment with themes (tests, debug logs, TODOs, error handling, naming, hardcoded values, type safety, null safety, commented-out code, docs, duplication, nesting, security, performance, nits). It counts how often each person raises each one, picks their clearest quotes, and keeps the comments that match no theme for the agent to read.
3. **check** diffs your branch (committed and uncommitted) against the merge base. It runs a detector for each theme on the added lines, and ranks every hit by how often *this* reviewer raised that theme: HIGH at 5+ times or 15% of their comments, MED at 2+.
4. **who** scores reviewers by comments on the exact files you changed (×3), on files in the same folders (×1), and `CODEOWNERS` (+5). You are left out.
5. The **skill** tells your agent to read the profile, write a short summary of the reviewer's style (kept across rebuilds), review the diff in their terms, and offer fixes.

## How this differs from…

| | reviewer-twin | [pr-learning](https://github.com/cameroncooke/skills) | [aios-pr-learnings](https://github.com/eddremonts86/ai-os) | CodeRabbit / Greptile learnings |
|---|---|---|---|---|
| Learns from past PR comments | ✅ | ✅ | ✅ | ✅ (its own chats) |
| **Per-reviewer profiles** ("review as @alice") | ✅ | ❌ team-wide rules | ❌ strips reviewer names | ❌ |
| **Predicts who will review** (history + CODEOWNERS) | ✅ | ❌ | ❌ | ❌ |
| **Pre-reviews your local diff** with line numbers | ✅ | ❌ writes rules to AGENTS.md | ✅ | ❌ runs on the opened PR |
| Quotes + PR link on every finding | ✅ | ✅ provenance | ❌ | ❌ |
| Files this reviewer watched before | ✅ | ❌ | ❌ | ❌ |
| CI / pre-push gate (`--fail-on`) | ✅ | ❌ | ❌ | n/a |
| GitHub | ✅ | ✅ | ❌ Bitbucket DC | ✅ |
| Runs locally, free, zero deps | ✅ | ✅ (Python) | ✅ (Python) | ❌ SaaS |

pr-learning is great for turning feedback into team rules. reviewer-twin answers a different question: *what will this specific person say about this specific diff?* They work well together.

## Roadmap

- GitLab and Bitbucket history (`glab`, Bitbucket API)
- Learn from resolved vs. dismissed threads: weight comments the author actually acted on
- Per-language detectors for Go, Java/Kotlin and Python idioms
- `twin diff-profiles alice bob`: what one reviewer catches that another misses

## Contributing

Issues and PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). The most useful contribution is a false positive or a missed habit from a real review, with the comment text.

## License

[MIT](LICENSE) © Zunair Sarwar
