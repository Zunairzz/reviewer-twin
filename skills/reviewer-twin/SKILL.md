---
name: reviewer-twin
description: Pre-reviews the user's changes the way a specific teammate would, before they open or push a PR. Learns each reviewer's habits from their past GitHub PR review comments (what they keep asking for, in their own words, and which files they watch), predicts who will review the diff, and flags what that person is likely to comment on. Use when the user is about to open a PR, push, or ask for review ("review this like Alice would", "what will my reviewer say", "pre-review my branch", "who will review this", "PR se pehle check kr lo", "lead kya bolega"), or asks how a teammate reviews.
---

# reviewer-twin

Every reviewer has habits. One always asks for a test on the failure path, another hates `any`, another wants an issue for every TODO. Their past comments say so. You read those comments, then review the user's diff as that person would, so the user fixes things before the real review.

The script is `scripts/twin.mjs` in this skill's folder. Node 18+, no dependencies. Run it from inside the user's git repo. `fetch` needs the GitHub CLI (`gh auth status` must pass); the other commands work offline from the cache in `~/.reviewer-twin/`.

## 1. Learn the history (once per repo, then now and then)

```bash
node <skill-dir>/scripts/twin.mjs fetch            # last 2000 inline review comments + summaries of the last 30 PRs
```

If there is no history yet, any other command exits 3 and tells you to fetch. Re-fetch when the cache is more than a few weeks old. It merges, so it is cheap.

## 2. Find the reviewer

If the user named someone, use that login. Otherwise:

```bash
node <skill-dir>/scripts/twin.mjs who               # ranks people by past comments on these files + CODEOWNERS
```

Tell the user who you picked and why in one line. If two people are close, review as the first and mention the second.

## 3. Read how they review

```bash
node <skill-dir>/scripts/twin.mjs profile <login>
```

Read the whole profile: recurring themes with real quotes, the folders they watch, and the **Other comments** section. Those are habits no pattern catches ("this needs idempotency, refunds get retried"). They matter most.

Then write 3–6 short lines under `## Notes (written by your agent)` in the saved profile file (path printed at the end): what this person cares about, in plain words, using their own phrases. Rebuilding the profile keeps your notes. Do not invent habits the comments don't show.

## 4. Pre-review the diff

```bash
node <skill-dir>/scripts/twin.mjs check <login>     # or: check auto
```

It diffs the branch (committed and uncommitted) against the merge base and lists findings:

| Level | Meaning |
|---|---|
| HIGH | They raised this 5+ times or in 15%+ of their comments. They will almost surely comment. |
| MED | Raised 2+ times. Likely. |
| LOW | Raised once. |

It only shows themes this reviewer actually raises. `--all` also shows the rest.

The script finds patterns. **You do the real review.** Read the diff yourself with the profile in mind and add what the script cannot see: the "Other comments" habits, the files they have commented on before (listed at the end, with their last comment), and anything that clashes with what they said in past PRs.

## 5. Report

Write it as that reviewer would, short, ranked, each with a fix:

```text
Pre-review as @alice (based on 87 of their comments)

1. src/payments/refund.ts:6  empty catch swallows gateway failures
   @alice, #812: "What happens if the gateway times out? This swallows the error."
   Fix: log and rethrow, or return a failed result.
2. src/payments/refund.ts  no test for the failure path   (asked for tests 19×)
   Fix: add a test where gateway.refund rejects.
3. ...

Likely fine: naming, types.
```

Then offer to fix them. Fix only what the user agrees to. Never post anything to the PR or tag the reviewer.

## Rules

- Quote reviewers exactly and link the PR (`#123`). Never put words in their mouth.
- A profile describes past comments, not the person. Keep it professional; no judgments about the reviewer.
- The cache lives outside the repo (`~/.reviewer-twin/`). Don't commit it or copy reviewer quotes into the repo.
- In CI or a pre-push hook: `check <login> --fail-on high` exits 1 when there are high findings.
