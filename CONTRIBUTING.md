# Contributing

Thanks for helping reviews go faster.

## Setup

```bash
git clone https://github.com/Zunairzz/reviewer-twin.git
cd reviewer-twin
npm install      # only TypeScript, for the type check
npm test
npm run typecheck
```

## Layout

- `skills/reviewer-twin/SKILL.md`: what the agent reads. Keep it short and concrete.
- `skills/reviewer-twin/scripts/twin.mjs`: the script. Zero dependencies, Node 18+, type-checked through JSDoc.
- `test/twin.test.mjs`: tests with Node's built-in runner. CLI tests run in throwaway git repos; GitHub calls are faked.
- `test/fixtures/comments.json`: fictional review history in GitHub API format.

## Try your change in a real agent

```bash
npx skills add ./ -g -y -a claude-code
```

## Adding or changing a theme

Each theme in `THEMES` has two halves: `said` recognises it in a reviewer's comment, `detect` finds it in added lines of a diff. Every change needs:

- a test that the `said` pattern matches a real-looking review comment, and one that it does not fire on a nearby harmless phrase ("good catch" is not about error handling);
- a test that `detect` fires on bad code, and stays quiet on the clean-code test.

A wrong finding costs more trust than a missed one.

## Guidelines

- No runtime dependencies. The script must run with a plain `node` and nothing installed.
- Never invent quotes. Every message that names a reviewer shows their real words and a PR link.
- Review history stays outside the repo.
- Plain commit messages that say what changed.
