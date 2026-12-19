import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT, NOTES_HEADING, buildProfile, check, extractNotes, fetchComments, fromGitHub, isBot, level, main,
  ownsPath, parseDiff, parseRemote, predictReviewers, profileMarkdown, reviewers, themesOf, THEMES,
} from "../skills/reviewer-twin/scripts/twin.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(readFileSync(join(here, "fixtures", "comments.json"), "utf8"));
const comments = raw.map(fromGitHub).filter((c) => !isBot(c.login));

const sh = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
};

/** A throwaway git repo on main with one commit, then a feature branch with the given files. */
function repo(base, change) {
  const root = mkdtempSync(join(tmpdir(), "reviewer-twin-"));
  const write = (files) => {
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), body);
    }
  };
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.email", "t@example.com");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "commit.gpgsign", "false");
  write(base);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "base");
  sh(root, "checkout", "-qb", "feature");
  write(change);
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "change");
  return root;
}

function capture() {
  const out = [];
  const errs = [];
  return { out, errs, io: { log: (s) => out.push(s), err: (s) => errs.push(s) } };
}

const BAD_REFUND = `export async function refund(id) {
  const d = await fetchOrder(id);
  console.log("refund", d);
  try {
    await gateway.refund(d.total);
  } catch (e) {}
  // TODO: handle partial refunds
  return d;
}
`;

// --- themes ----------------------------------------------------------------

test("themesOf recognises what a reviewer is talking about", () => {
  assert.deepEqual(themesOf("Can we get a test for the failure path?").sort(), ["errors", "tests"]);
  assert.ok(themesOf("nit: drop the console.log before merging").includes("logging"));
  assert.ok(themesOf("nit: drop the console.log before merging").includes("style"));
  assert.ok(themesOf("Avoid `any` here, use the Order type.").includes("types"));
  assert.deepEqual(themesOf("LGTM"), []);
});

test("themesOf avoids common false positives", () => {
  assert.deepEqual(themesOf("Good catch!"), []);
  assert.deepEqual(themesOf("we don't need node since it's not using any specific node api"), []);
  assert.deepEqual(themesOf("The cache key should include the locale"), []);
});

test("themesOf ignores words inside code blocks", () => {
  assert.deepEqual(themesOf("Looks good\n```ts\nconst test = 1;\n```"), []);
});

test("every theme has a unique id", () => {
  assert.equal(new Set(THEMES.map((t) => t.id)).size, THEMES.length);
});

test("bots are filtered out", () => {
  assert.ok(isBot("dependabot[bot]"));
  assert.ok(isBot("github-actions"));
  assert.ok(isBot("coderabbitai"));
  assert.ok(!isBot("alice"));
});

// --- parsing ---------------------------------------------------------------

test("parseRemote reads ssh and https GitHub remotes", () => {
  assert.equal(parseRemote("git@github.com:acme/shop.git"), "acme/shop");
  assert.equal(parseRemote("https://github.com/acme/shop"), "acme/shop");
  assert.equal(parseRemote("https://github.com/acme/shop.git\n"), "acme/shop");
  assert.equal(parseRemote("https://gitlab.com/acme/shop.git"), null);
});

test("parseDiff tracks new line numbers and the previous added line", () => {
  const files = parseDiff([
    "diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts",
    "@@ -3,0 +4,2 @@", "+/** Adds. */", "+export function add() {}", "-old",
    "diff --git a/gone.ts b/gone.ts", "--- a/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-x",
  ].join("\n"));
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "src/a.ts");
  assert.deepEqual(files[0].added.map((l) => l.line), [4, 5]);
  assert.equal(files[0].added[1].prev, "/** Adds. */");
  assert.equal(files[0].removed, 1);
});

test("fromGitHub normalises an API comment", () => {
  const c = fromGitHub(raw[0]);
  assert.equal(c.login, "alice");
  assert.equal(c.pr, 812);
  assert.equal(c.kind, "inline");
  assert.equal(c.path, "src/payments/refund.ts");
});

// --- profiles --------------------------------------------------------------

test("buildProfile ranks a reviewer's recurring themes with real quotes", () => {
  const p = buildProfile(comments, "alice");
  assert.equal(p.comments, 13);
  assert.equal(p.themes[0].id, "tests");
  assert.equal(p.themes[0].count, 5);
  assert.ok(p.themes[0].examples.every((e) => e.login === "alice"));
  assert.ok(p.areas.some((a) => a.dir === "src/payments"));
  assert.ok(p.unthemed.some((c) => c.body.includes("idempotency")), "unmatched comments are kept for the agent to read");
});

test("profile lookup ignores @ and case", () => {
  assert.equal(buildProfile(comments, "ALICE").comments, 13);
});

test("level needs repetition before calling something high", () => {
  assert.equal(level(5, 0.05), "high");
  assert.equal(level(1, 0.2), "high");
  assert.equal(level(2, 0.01), "medium");
  assert.equal(level(1, 0.01), "low");
  assert.equal(level(0, 0), "never");
});

test("agent notes survive a profile rebuild", () => {
  const md = profileMarkdown(buildProfile(comments, "alice"), "Cares most about refunds being idempotent.");
  assert.ok(md.includes(NOTES_HEADING));
  assert.equal(extractNotes(md), "Cares most about refunds being idempotent.");
  assert.equal(extractNotes(profileMarkdown(buildProfile(comments, "alice"))), "");
});

test("reviewers counts people, not bots", () => {
  const rs = reviewers(fromAll());
  assert.deepEqual(rs.map((r) => r.login), ["alice", "bob"]);
  function fromAll() { return raw.map(fromGitHub); }
});

// --- check -----------------------------------------------------------------

test("check flags what this reviewer raises, with their own words", () => {
  const files = parseDiff([
    "+++ b/src/payments/refund.ts", "@@ -0,0 +1,9 @@", ...BAD_REFUND.trimEnd().split("\n").map((l) => `+${l}`),
  ].join("\n"));
  const r = check(files, comments, "alice");
  const byTheme = Object.fromEntries(r.findings.map((f) => [f.theme, f]));
  assert.equal(byTheme.tests.level, "high");
  assert.equal(byTheme.logging.level, "high"); // 3 of 13 comments
  assert.equal(byTheme.logging.hit.line, 3);
  assert.equal(byTheme.errors.hit.line, 6);
  assert.equal(byTheme.naming.hit.line, 2);
  assert.ok(byTheme.tests.quote.body.length > 0);
  assert.equal(r.findings[0].level, "high", "high findings come first");
  assert.equal(r.history[0].file, "src/payments/refund.ts");
  assert.equal(r.history[0].count, 5);
});

test("check skips themes the reviewer never raised unless --all", () => {
  const files = parseDiff(["+++ b/src/x.ts", "@@ -0,0 +1 @@", "+  // TODO later"].join("\n"));
  assert.equal(check(files, comments, "bob").findings.filter((f) => f.theme === "todo").length, 0);
  assert.equal(check(files, comments, "bob", { all: true }).findings.find((f) => f.theme === "todo")?.level, "never");
});

test("detectors stay quiet on clean code", () => {
  const clean = `/** Total of the cart in cents. */
export function cartTotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}
`;
  const files = parseDiff(["+++ b/src/cart/total.ts", "@@ -0,0 +1,4 @@", ...clean.trimEnd().split("\n").map((l) => `+${l}`),
    "+++ b/test/total.test.ts", "@@ -0,0 +1 @@", "+test('sums', () => {});"].join("\n"));
  const r = check(files, comments, "alice", { all: true });
  assert.deepEqual(r.findings.map((f) => f.theme), []);
});

// --- reviewer prediction ---------------------------------------------------

test("ownsPath follows CODEOWNERS globbing", () => {
  assert.ok(ownsPath("/src/payments/", "src/payments/refund.ts"));
  assert.ok(ownsPath("*.ts", "src/deep/a.ts"));
  assert.ok(ownsPath("docs/**", "docs/a/b.md"));
  assert.ok(!ownsPath("/src/payments/", "lib/src/payments/a.ts"));
  assert.ok(!ownsPath("*.go", "a.ts"));
});

test("predictReviewers ranks by history on these files and skips me", () => {
  const files = parseDiff(["+++ b/src/payments/refund.ts", "@@ -0,0 +1 @@", "+x"].join("\n"));
  assert.equal(predictReviewers(files, comments)[0].login, "alice");
  assert.equal(predictReviewers(files, comments, { me: "alice" }).length, 0);
});

// --- fetch -----------------------------------------------------------------

test("fetchComments pages, adds review summaries, drops bots and self-reviews", () => {
  const calls = [];
  const gh = (args) => {
    const url = args[0];
    calls.push(url);
    if (url.includes("pulls/comments")) return url.includes("page=1&") ? raw : [];
    if (url.includes("/reviews")) return [
      { id: 1, user: { login: "carol" }, body: "Please split this PR, it is too big.", submitted_at: "2026-11-01T00:00:00Z", html_url: "u" },
      { id: 2, user: { login: "dave" }, body: "self note", submitted_at: "2026-11-01T00:00:00Z" },
      { id: 3, user: { login: "carol" }, body: "", submitted_at: "2026-11-01T00:00:00Z" },
    ];
    return [{ number: 900, user: { login: "dave" } }];
  };
  const got = fetchComments({ repo: "acme/shop", prs: 1, gh });
  assert.ok(got.some((c) => c.login === "carol" && c.kind === "review" && c.pr === 900));
  assert.ok(!got.some((c) => c.login === "dave"), "the PR author's own review is not a review");
  assert.ok(!got.some((c) => isBot(c.login)));
  assert.equal(calls.filter((u) => u.includes("pulls/comments")).length, 1, "stops when a page is short");
});

// --- CLI end to end --------------------------------------------------------

test("CLI: fetch --from, reviewers, profile, who, check", () => {
  process.env.REVIEWER_TWIN_HOME = mkdtempSync(join(tmpdir(), "twin-home-"));
  const root = repo(
    { "src/payments/refund.ts": "export const x = 1;\n", ".github/CODEOWNERS": "/src/payments/ @alice\n" },
    { "src/payments/refund.ts": BAD_REFUND },
  );
  writeFileSync(join(root, "history.json"), JSON.stringify(raw));
  const opts = { cwd: root, login: null };

  let c = capture();
  assert.equal(main(["fetch", "--from", "history.json", "--repo", "acme/shop"], { ...opts, ...c.io }), EXIT.OK);
  assert.match(c.out.join("\n"), /2 reviewers/);

  c = capture();
  assert.equal(main(["fetch", "--from", join(root, "history.json"), "--repo", "acme/shop"], { ...opts, ...c.io }), EXIT.OK, "absolute --from path");

  c = capture();
  assert.equal(main(["reviewers", "--repo", "acme/shop", "--json"], { ...opts, ...c.io }), EXIT.OK);
  assert.equal(JSON.parse(c.out[0])[0].login, "alice");

  c = capture();
  assert.equal(main(["profile", "@alice", "--repo", "acme/shop"], { ...opts, ...c.io }), EXIT.OK);
  assert.match(c.out[0], /# How @alice reviews/);
  const saved = join(process.env.REVIEWER_TWIN_HOME, "acme__shop", "profiles", "alice.md");
  assert.ok(existsSync(saved));

  c = capture();
  assert.equal(main(["who", "--repo", "acme/shop"], { ...opts, ...c.io }), EXIT.OK);
  assert.match(c.out[0], /@alice .*CODEOWNERS/);

  c = capture();
  assert.equal(main(["check", "alice", "--repo", "acme/shop"], { ...opts, ...c.io }), EXIT.OK);
  const text = c.out.join("\n");
  assert.match(text, /HIGH {2}tests/);
  assert.match(text, /src\/payments\/refund\.ts:3/);
  assert.match(text, /has commented on these files before/);

  c = capture();
  assert.equal(main(["check", "alice", "--repo", "acme/shop", "--fail-on", "high"], { ...opts, ...c.io }), EXIT.FINDINGS);

  c = capture();
  assert.equal(main(["check", "auto", "--repo", "acme/shop"], { ...opts, ...c.io }), EXIT.OK);
  assert.match(c.out[0], /@alice/);

  c = capture();
  assert.equal(main(["check", "nobody", "--repo", "acme/shop"], { ...opts, ...c.io }), EXIT.NO_DATA);
});

test("CLI: helpful errors with no history or no command", () => {
  process.env.REVIEWER_TWIN_HOME = mkdtempSync(join(tmpdir(), "twin-home-"));
  const root = repo({ "a.ts": "1\n" }, { "a.ts": "2\n" });
  let c = capture();
  assert.equal(main(["check", "alice", "--repo", "acme/empty"], { cwd: root, ...c.io }), EXIT.NO_DATA);
  assert.match(c.errs[0], /twin fetch/);
  c = capture();
  assert.equal(main([], { cwd: root, ...c.io }), EXIT.USAGE);
  c = capture();
  assert.equal(main(["profile"], { cwd: root, ...c.io }), EXIT.USAGE);
});

test("script runs as a CLI", () => {
  const script = join(here, "..", "skills", "reviewer-twin", "scripts", "twin.mjs");
  const r = spawnSync(process.execPath, [script, "help"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /pre-review your diff/);
});
