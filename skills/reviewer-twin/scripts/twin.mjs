#!/usr/bin/env node
// @ts-check
/**
 * reviewer-twin: learn how each reviewer reviews from their past PR comments,
 * then pre-review your diff the way they would, before they see it.
 *
 *   node twin.mjs fetch     [--repo owner/name] [--limit 2000] [--prs 30] [--from file.json]
 *   node twin.mjs reviewers [--json]
 *   node twin.mjs who       [--base main] [--json]
 *   node twin.mjs profile   <login> [--json]
 *   node twin.mjs check     <login|auto> [--base main] [--all] [--json] [--fail-on high|medium|low]
 *
 * Zero dependencies. Node 18+. Uses the GitHub CLI (`gh`) only for `fetch`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT = { OK: 0, FINDINGS: 1, USAGE: 2, NO_DATA: 3 };
export const NOTES_HEADING = "## Notes (written by your agent)";

/**
 * @typedef {{ id: string, login: string, body: string, path: string | null, pr: number | null,
 *   url: string, createdAt: string, kind: "inline" | "review" }} Comment
 * @typedef {{ file: string, line: number, text: string, prev: string }} AddedLine
 * @typedef {{ path: string, added: AddedLine[], removed: number }} FileDiff
 * @typedef {{ file: string, line: number | null, text: string }} Hit
 * @typedef {{ id: string, label: string, said: RegExp, asks: string,
 *   detect?: (files: FileDiff[]) => Hit[] }} Theme
 * @typedef {{ theme: string, label: string, level: "high" | "medium" | "low" | "never",
 *   count: number, hit: Hit, quote: Comment | null, asks: string }} Finding
 */

// --- themes ------------------------------------------------------------------
// Each theme has a pattern that recognises it in what reviewers SAID, and an
// optional detector that finds it in what the diff ADDS. A theme scores high
// for a reviewer only if that reviewer keeps raising it.

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|specs)\/|[._-](test|spec)\.[a-z]+$|_test\.go$|Test\.(java|kt|swift)$|^test_.*\.py$|\/test_[^/]*\.py$/i;
const CODE_FILE = /\.(m?[jt]sx?|cjs|py|go|rb|java|kt|swift|rs|cs|php|c|cc|cpp|h|hpp|scala|dart|vue|svelte)$/i;
const isCode = (/** @type {string} */ p) => CODE_FILE.test(p) && !TEST_FILE.test(p) && !/(^|\/)(dist|build|vendor|node_modules|generated)\//.test(p);

/** @param {FileDiff[]} files @param {RegExp} re @param {(l: AddedLine, f: FileDiff) => boolean} [extra] */
function lines(files, re, extra) {
  /** @type {Hit[]} */
  const hits = [];
  for (const f of files) {
    if (!CODE_FILE.test(f.path)) continue;
    for (const l of f.added) if (re.test(l.text) && (!extra || extra(l, f))) hits.push({ file: f.path, line: l.line, text: l.text.trim() });
  }
  return hits;
}

const SHORT_OK = new Set(["i", "j", "k", "n", "x", "y", "z", "id", "ok", "db", "io", "fs", "os", "ui", "_", "e", "t", "el", "ev", "cb", "fn", "op", "up", "ip", "to", "at"]);
const VAGUE = new Set(["data", "temp", "tmp", "foo", "bar", "baz", "obj", "val", "stuff", "thing", "things", "flag", "res2", "data2", "temp2", "helper", "mgr", "info2", "result2", "dummy", "test1", "aaa", "xxx"]);
const DECL = /\b(?:const|let|var|def|function|func|fun|val|auto|int|long|String|bool|boolean|double|float)\s+([A-Za-z_]\w*)/g;

/** @type {Theme[]} */
export const THEMES = [
  {
    id: "tests", label: "tests", asks: "asks for tests",
    said: /\b(unit |integration |regression )?tests?\b|\bcoverage\b|\bspecs?\b|test case|test for/i,
    detect: (files) => {
      if (files.some((f) => TEST_FILE.test(f.path))) return [];
      return files.filter((f) => isCode(f.path) && f.added.length >= 3)
        .map((f) => ({ file: f.path, line: null, text: `${f.added.length} lines changed, no test file in this diff` }));
    },
  },
  {
    id: "logging", label: "debug logs", asks: "flags leftover logs",
    said: /console\.log|debug (log|print|output)|print statements?|leftover (log|print)|remove (the |this )?(log|print)|println|logging/i,
    detect: (files) => lines(files, /\bconsole\.(log|debug)\(|^\s*print\(|System\.out\.print|fmt\.Print|\bdebugger\b|\bvar_dump\(|\bdd\(|\bputs\s|Log\.d\(/),
  },
  {
    id: "todo", label: "TODOs", asks: "pushes back on TODOs",
    said: /\btodo\b|\bfixme\b|ticket for (this|it)|track (this|it)|follow[- ]up/i,
    detect: (files) => lines(files, /\b(TODO|FIXME|XXX|HACK)\b/),
  },
  {
    id: "errors", label: "error handling", asks: "checks error handling",
    said: /error handling|swallow|empty catch|catch (block|all|clause)|exception|handle (the |this )?(error|failure|case)|what happens (if|when)|fails?\b|failure path|\bthrows?\b/i,
    detect: (files) => lines(files, /catch\s*(\([^)]*\))?\s*\{\s*\}|except(\s+\w+(\s+as\s+\w+)?)?\s*:\s*(pass)?\s*$|\.catch\(\s*\(\s*\w*\s*\)\s*=>\s*(\{\s*\}|null|undefined)\s*\)|_\s*=\s*err\b|catch\s*\(\s*\w+\s*\)\s*\{\s*\/\//),
  },
  {
    id: "naming", label: "naming", asks: "comments on names",
    said: /\bnam(e|es|ed|ing)\b|\brename\b|descriptive|unclear what|self[- ]explanatory|what does \w+ mean/i,
    detect: (files) => {
      /** @type {Hit[]} */
      const hits = [];
      for (const f of files) {
        if (!CODE_FILE.test(f.path)) continue;
        for (const l of f.added) {
          for (const m of l.text.matchAll(DECL)) {
            const name = m[1];
            if ((name.length <= 2 && !SHORT_OK.has(name)) || VAGUE.has(name.toLowerCase())) {
              hits.push({ file: f.path, line: l.line, text: l.text.trim() });
              break;
            }
          }
        }
      }
      return hits;
    },
  },
  {
    id: "magic", label: "hardcoded values", asks: "flags magic numbers and hardcoded values",
    said: /magic (number|string|value)|hard[- ]?coded|\bconstant\b|config(urable)?\b|env(ironment)? var/i,
    detect: (files) => lines(files, /(?<![\w.$#'"-])\d{3,}(?![\w.%'"-])|['"]https?:\/\/(?!localhost|127\.0\.0\.1|example\.)/,
      (l) => !/^\s*(\/\/|#|\*|\/\*)/.test(l.text) && !/\b(const|final|static|readonly|enum|#define)\b|^\s*[A-Z][A-Z0-9_]+\s*[:=]/.test(l.text) && !/\b(19|20)\d\d\b/.test(l.text) && !/(status|code|port|version|width|height|timeout_ms)\s*[:=]?\s*\d/i.test(l.text)),
  },
  {
    id: "types", label: "type safety", asks: "pushes for proper types",
    said: /:\s*any\b|\bas any\b|`any`|\bany type|type safety|\btyped\b|\b(the |a |this |proper |wrong |return |union )types?\b|typing|\bcasts?\b|ts-ignore|type: ignore|generics?\b|interface\{\}/i,
    detect: (files) => lines(files, /:\s*any\b|\bas any\b|<any>|@ts-ignore|@ts-nocheck|#\s*type:\s*ignore|@SuppressWarnings\("unchecked"\)|\binterface\{\}/),
  },
  {
    id: "null", label: "null safety", asks: "asks what happens on null or empty",
    said: /\bnull\b|\bundefined\b|\bnil\b|\bnone\b check|optional chaining|\bnpe\b|nullable|empty (list|string|array|response)|could be (missing|empty)/i,
    detect: (files) => lines(files, /\w[)\]]?!\.(?!=)|\w!!(?!=)|\.get\(\)\.|\bOptional\.get\(\)/),
  },
  {
    id: "dead-code", label: "commented-out code", asks: "wants dead code removed",
    said: /commented[- ]out|dead code|\bunused\b|remove (this|it) (if|since)|leftover/i,
    detect: (files) => lines(files, /^\s*(\/\/|#)\s*\S.*(;\s*$|\)\s*\{?\s*$|\s=\s.+|^\s*(\/\/|#)\s*(return|if|for|const|let|var|import|def|await)\b)/,
      (l) => !/^\s*(\/\/|#)\s*(eslint|prettier|noqa|type:|@ts-|TODO|FIXME|NOTE|HACK|XXX|!)/.test(l.text) && !/^\s*#!/.test(l.text)),
  },
  {
    id: "docs", label: "docs", asks: "asks for docs on public code",
    said: /docstring|javadoc|jsdoc|kdoc|\bdocs?\b|document (this|it|why)|explain (why|what)|comment (explaining|on why)|readme/i,
    detect: (files) => lines(files, /^\s*(export\s+(default\s+)?(async\s+)?(function|class)\s+\w|public\s+(static\s+)?[\w<>[\],\s]+\s+\w+\s*\(|def\s+[a-z]\w*\s*\(|pub\s+fn\s+\w)/,
      (l) => !/(\*\/|"""|'''|^\s*\/\/\/|^\s*#|^\s*\*|^\s*@\w+)\s*$/.test(l.prev) && !/^\s*def\s+_/.test(l.text) && !/^\s*def\s+test/.test(l.text)),
  },
  {
    id: "duplication", label: "duplication", asks: "spots duplication and code that already exists",
    said: /duplicat|already exists|\breuse\b|existing (helper|util|function)|\bdry\b|copy[- ]?paste|same as/i,
    detect: (files) => {
      /** @type {Map<string, Hit[]>} */
      const seen = new Map();
      for (const f of files) {
        if (!CODE_FILE.test(f.path)) continue;
        for (const l of f.added) {
          const key = l.text.trim();
          if (key.length < 30 || /^[\s{}()[\];,]*$/.test(key) || /^(import|from|#include|using)\b/.test(key)) continue;
          seen.set(key, [...(seen.get(key) || []), { file: f.path, line: l.line, text: key }]);
        }
      }
      return [...seen.values()].filter((h) => h.length >= 3).map((h) => ({ ...h[0], text: `${h[0].text}  (×${h.length} in this diff)` }));
    },
  },
  {
    id: "complexity", label: "nesting and complexity", asks: "asks to flatten or split complex code",
    said: /too (long|big|complex)|split (this|it|up)|\bnest(ed|ing)\b|complex|simplif|early return|guard clause|extract (a |this |into )|readab/i,
    detect: (files) => {
      /** @type {Hit[]} */
      const hits = [];
      for (const f of files) {
        if (!CODE_FILE.test(f.path)) continue;
        let elseIfs = 0;
        let reported = false;
        for (const l of f.added) {
          const indent = (l.text.match(/^[ \t]*/) || [""])[0].replace(/\t/g, "    ").length;
          if (!reported && indent >= 20 && /\b(if|for|while|else|switch|case|try)\b/.test(l.text)) {
            hits.push({ file: f.path, line: l.line, text: `deep nesting: ${l.text.trim()}` });
            reported = true;
          }
          if (/\belse\s+if\b|\belif\b/.test(l.text)) {
            elseIfs++;
            if (elseIfs === 3) hits.push({ file: f.path, line: l.line, text: "3+ else-if branches added in this file" });
          }
        }
      }
      return hits;
    },
  },
  {
    id: "security", label: "security", asks: "watches for security issues",
    said: /secret|\btoken\b|password|injection|saniti[sz]|escap(e|ing)|\bxss\b|credential|api[ _-]?key|\bauth\b|vulnerab|permission/i,
    detect: (files) => lines(files, /(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['"][^'"\s]{6,}['"]|\beval\(|\.innerHTML\s*=|dangerouslySetInnerHTML|\b(SELECT|INSERT|UPDATE|DELETE)\b[^;]*['"`]\s*\+\s*\w|\$\{[^}]+\}[^`]*\b(WHERE|VALUES)\b|shell\s*=\s*True|\bexec\(\s*[^'"]/i),
  },
  {
    id: "perf", label: "performance", asks: "watches performance",
    said: /\bperf(ormance)?\b|\bn\s*\+\s*1\b|\bslow\b|\bcach(e|ing) (this|it|the result)|memoi[sz]|allocation|in a loop|every (render|call|request)|o\(n/i,
    detect: (files) => lines(files, /\.forEach\(\s*async\b|for\s*\(.*\)\s*\{?\s*await\b|\bawait\b.*\b(find|query|fetch|get)\w*\(.*\bfor\b/),
  },
  {
    id: "style", label: "nits and style", asks: "leaves style nits",
    said: /^\s*nit\b|\bnit:|formatting|whitespace|\btypo\b|spelling|\bindent/i,
    detect: (files) => lines(files, /\S[ \t]+$/),
  },
];

const BOT = /\[bot\]$|^(github-actions|dependabot|renovate|codecov|sonarcloud|vercel|netlify|coderabbitai|copilot|greptile|sourcery-ai|deepsource|linear|changeset-bot)/i;
export const isBot = (/** @type {string} */ login) => BOT.test(login);

/** Theme ids a comment raises. @param {string} body */
export function themesOf(body) {
  const text = body.replace(/```[\s\S]*?```/g, " ").replace(/\b(good|nice|great) catch\b/gi, " ");
  return THEMES.filter((t) => t.said.test(text)).map((t) => t.id);
}

// --- storage -----------------------------------------------------------------

/** @param {string} repo */
export function storeDir(repo) {
  const base = process.env.REVIEWER_TWIN_HOME || join(homedir(), ".reviewer-twin");
  return join(base, repo.replace(/[^\w.-]+/g, "__"));
}

/** @param {string} repo @returns {Comment[]} */
export function loadComments(repo) {
  const file = join(storeDir(repo), "comments.json");
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8"));
}

/** @param {string} repo @param {Comment[]} comments */
export function saveComments(repo, comments) {
  const dir = storeDir(repo);
  mkdirSync(dir, { recursive: true });
  const byId = new Map(loadComments(repo).map((c) => [c.id, c]));
  for (const c of comments) byId.set(c.id, c);
  const all = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  writeFileSync(join(dir, "comments.json"), JSON.stringify(all, null, 1));
  return all;
}

// --- git and GitHub ----------------------------------------------------------

/** @param {string[]} args @param {string} cwd */
function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** owner/name from a git remote URL. @param {string} url */
export function parseRemote(url) {
  const m = url.trim().match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** @param {string} cwd @param {string | undefined} flag */
export function detectRepo(cwd, flag) {
  if (flag) return flag;
  const url = git(["remote", "get-url", "origin"], cwd);
  return (url && parseRemote(url)) || null;
}

/** Turns a GitHub API pull-request review comment into a Comment. @param {any} c @returns {Comment} */
export function fromGitHub(c) {
  const pr = c.pull_request_url ? Number(String(c.pull_request_url).split("/").pop()) : (c.pr ?? null);
  return {
    id: String(c.id), login: c.user?.login ?? c.login ?? "unknown", body: c.body ?? "",
    path: c.path ?? null, pr: Number.isFinite(pr) ? pr : null, url: c.html_url ?? c.url ?? "",
    createdAt: c.created_at ?? c.submitted_at ?? c.createdAt ?? "", kind: c.path ? "inline" : (c.kind ?? "review"),
  };
}

/** @param {string[]} args @returns {any} */
function ghJson(args) {
  const r = spawnSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error("GitHub CLI (gh) not found. Install it from https://cli.github.com and run `gh auth login`.");
  if (r.status !== 0) throw new Error(`gh api ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return JSON.parse(r.stdout || "null");
}

/**
 * Fetches inline review comments (newest first, up to `limit`) and the review
 * summaries of the last `prs` pull requests.
 * @param {{ repo: string, limit?: number, prs?: number, gh?: (args: string[]) => any }} o
 * @returns {Comment[]}
 */
export function fetchComments({ repo, limit = 2000, prs = 30, gh = ghJson }) {
  /** @type {Comment[]} */
  const out = [];
  for (let page = 1; out.length < limit; page++) {
    const batch = gh([`repos/${repo}/pulls/comments?per_page=100&page=${page}&sort=created&direction=desc`]);
    if (!Array.isArray(batch) || batch.length === 0) break;
    out.push(...batch.map(fromGitHub));
    if (batch.length < 100) break;
  }
  out.length = Math.min(out.length, limit);
  if (prs > 0) {
    const pulls = gh([`repos/${repo}/pulls?state=all&per_page=${Math.min(prs, 100)}&sort=updated&direction=desc`]) || [];
    for (const p of pulls.slice(0, prs)) {
      const author = p.user?.login;
      for (const r of gh([`repos/${repo}/pulls/${p.number}/reviews?per_page=100`]) || []) {
        if (!r.body || !r.body.trim() || r.user?.login === author) continue;
        out.push({ ...fromGitHub(r), id: `review-${r.id}`, pr: p.number, path: null, kind: "review" });
      }
    }
  }
  return out.filter((c) => c.body.trim() && !isBot(c.login));
}

// --- diff --------------------------------------------------------------------

/** Parses `git diff --unified=0` output. @param {string} text @returns {FileDiff[]} */
export function parseDiff(text) {
  /** @type {FileDiff[]} */
  const files = [];
  /** @type {FileDiff | null} */
  let cur = null;
  let line = 0;
  let prev = "";
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git")) { cur = null; continue; }
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).replace(/^b\//, "");
      cur = p === "/dev/null" ? null : { path: p, added: [], removed: 0 };
      if (cur) files.push(cur);
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    const h = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { line = Number(h[1]); prev = ""; continue; }
    if (!cur) continue;
    if (raw.startsWith("+")) { const t = raw.slice(1); cur.added.push({ file: cur.path, line, text: t, prev }); prev = t; line++; }
    else if (raw.startsWith("-")) cur.removed++;
  }
  return files;
}

/** Finds the base to diff against. @param {string} cwd @param {string | undefined} base */
export function resolveBase(cwd, base) {
  const candidates = base ? [base] : ["origin/HEAD", "origin/main", "origin/master", "origin/develop", "main", "master", "develop"];
  for (const c of candidates) {
    const mb = git(["merge-base", "HEAD", c], cwd);
    if (mb) return { ref: c, sha: mb.trim() };
  }
  return null;
}

/** Committed and uncommitted changes since the merge base. @param {string} cwd @param {string | undefined} base */
export function currentDiff(cwd, base) {
  const b = resolveBase(cwd, base);
  if (!b) throw new Error(`Could not find a base branch${base ? ` "${base}"` : ""}. Pass --base <branch>.`);
  const text = git(["diff", "--unified=0", "--no-color", "--no-ext-diff", b.sha], cwd) || "";
  return { base: b.ref, files: parseDiff(text) };
}

// --- analysis ----------------------------------------------------------------

/** @param {Comment[]} comments */
export function reviewers(comments) {
  /** @type {Map<string, { login: string, comments: number, prs: Set<number>, last: string }>} */
  const m = new Map();
  for (const c of comments) {
    if (isBot(c.login)) continue;
    const r = m.get(c.login) || { login: c.login, comments: 0, prs: new Set(), last: "" };
    r.comments++;
    if (c.pr != null) r.prs.add(c.pr);
    if (c.createdAt > r.last) r.last = c.createdAt;
    m.set(c.login, r);
  }
  return [...m.values()].sort((a, b) => b.comments - a.comments)
    .map((r) => ({ login: r.login, comments: r.comments, prs: r.prs.size, last: r.last.slice(0, 10) }));
}

/** @param {Comment} c */
const quoteScore = (c) => {
  const len = c.body.trim().length;
  return (len >= 25 && len <= 220 ? 0 : 1000) + Math.abs(90 - len) - (c.kind === "inline" ? 5 : 0);
};

/** @param {string} body */
export function oneLine(body, max = 110) {
  const t = body.replace(/```[\s\S]*?```/g, "[code]").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Builds a reviewer's profile from their comments. @param {Comment[]} all @param {string} login */
export function buildProfile(all, login) {
  const mine = all.filter((c) => c.login.toLowerCase() === login.toLowerCase());
  /** @type {Map<string, Comment[]>} */
  const byTheme = new Map();
  /** @type {Comment[]} */
  const unthemed = [];
  for (const c of mine) {
    const ts = themesOf(c.body);
    if (!ts.length) unthemed.push(c);
    for (const t of ts) byTheme.set(t, [...(byTheme.get(t) || []), c]);
  }
  const themes = THEMES.filter((t) => byTheme.has(t.id)).map((t) => {
    const cs = /** @type {Comment[]} */ (byTheme.get(t.id));
    const examples = [...cs].sort((a, b) => quoteScore(a) - quoteScore(b)).slice(0, 3);
    return { id: t.id, label: t.label, asks: t.asks, count: cs.length, share: mine.length ? cs.length / mine.length : 0, examples };
  }).sort((a, b) => b.count - a.count);
  /** @type {Map<string, number>} */
  const dirs = new Map();
  for (const c of mine) if (c.path) { const d = posix.dirname(c.path); dirs.set(d, (dirs.get(d) || 0) + 1); }
  const areas = [...dirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([dir, count]) => ({ dir, count }));
  const nits = mine.filter((c) => /^\s*(nit|minor|optional|nitpick)\b/i.test(c.body)).length;
  const questions = mine.filter((c) => /\?\s*$/.test(c.body.trim().split("\n")[0])).length;
  const dates = mine.map((c) => c.createdAt).filter(Boolean).sort();
  return {
    login: mine[0]?.login ?? login, comments: mine.length, prs: new Set(mine.map((c) => c.pr).filter((p) => p != null)).size,
    from: (dates[0] || "").slice(0, 10), to: (dates[dates.length - 1] || "").slice(0, 10),
    nitShare: mine.length ? nits / mine.length : 0, questionShare: mine.length ? questions / mine.length : 0,
    themes, areas, unthemed: [...unthemed].sort((a, b) => quoteScore(a) - quoteScore(b)).slice(0, 8),
  };
}

/** @typedef {ReturnType<typeof buildProfile>} Profile */

/** How likely this reviewer is to raise a theme. @param {number} count @param {number} share */
export function level(count, share) {
  if (count >= 5 || share >= 0.15) return "high";
  if (count >= 2 || share >= 0.05) return "medium";
  return count >= 1 ? "low" : "never";
}

/**
 * Pre-reviews a diff through one reviewer's eyes.
 * @param {FileDiff[]} files @param {Comment[]} all @param {string} login @param {{ all?: boolean }} [opts]
 */
export function check(files, all, login, opts = {}) {
  const profile = buildProfile(all, login);
  /** @type {Finding[]} */
  const findings = [];
  for (const t of THEMES) {
    if (!t.detect) continue;
    const pt = profile.themes.find((x) => x.id === t.id);
    const lv = /** @type {Finding["level"]} */ (level(pt?.count ?? 0, pt?.share ?? 0));
    if (lv === "never" && !opts.all) continue;
    for (const hit of t.detect(files).slice(0, 5)) {
      findings.push({ theme: t.id, label: t.label, level: lv, count: pt?.count ?? 0, hit, quote: pt?.examples[0] ?? null, asks: t.asks });
    }
  }
  const order = { high: 0, medium: 1, low: 2, never: 3 };
  findings.sort((a, b) => order[a.level] - order[b.level] || b.count - a.count);
  const mine = all.filter((c) => c.login.toLowerCase() === login.toLowerCase() && c.path);
  const history = files.map((f) => {
    const exact = mine.filter((c) => c.path === f.path).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { file: f.path, count: exact.length, last: exact[0] ?? null };
  }).filter((h) => h.count > 0).sort((a, b) => b.count - a.count);
  return { profile, findings, history };
}

/** Minimal CODEOWNERS glob matcher. @param {string} pattern @param {string} file */
export function ownsPath(pattern, file) {
  let p = pattern.trim();
  if (!p) return false;
  const anchored = p.startsWith("/") || p.slice(0, -1).includes("/");
  p = p.replace(/^\//, "");
  if (p.endsWith("/")) p += "**";
  const re = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp(`${anchored ? "^" : "(^|/)"}${re}(/.*)?$`).test(file);
}

/** @param {string} cwd @param {string[]} paths */
export function codeowners(cwd, paths) {
  /** @type {Map<string, string[]>} */
  const owners = new Map();
  const file = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].map((p) => join(cwd, p)).find((p) => existsSync(p));
  if (!file) return owners;
  const rules = readFileSync(file, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean)
    .map((l) => { const [pattern, ...who] = l.split(/\s+/); return { pattern, who: who.map((w) => w.replace(/^@/, "")) }; });
  for (const path of paths) {
    const rule = [...rules].reverse().find((r) => ownsPath(r.pattern, path));
    if (rule) owners.set(path, rule.who);
  }
  return owners;
}

/**
 * Who is most likely to review these files, from review history and CODEOWNERS.
 * @param {FileDiff[]} files @param {Comment[]} all @param {{ cwd?: string, me?: string | null }} [o]
 */
export function predictReviewers(files, all, o = {}) {
  const paths = files.map((f) => f.path);
  const dirs = new Set(paths.map((p) => posix.dirname(p)));
  /** @type {Map<string, { login: string, score: number, exact: number, nearby: number, owner: boolean }>} */
  const m = new Map();
  const get = (/** @type {string} */ login) => m.get(login.toLowerCase()) || { login, score: 0, exact: 0, nearby: 0, owner: false };
  for (const c of all) {
    if (!c.path || isBot(c.login) || (o.me && c.login.toLowerCase() === o.me.toLowerCase())) continue;
    const r = get(c.login);
    if (paths.includes(c.path)) { r.exact++; r.score += 3; }
    else if (dirs.has(posix.dirname(c.path))) { r.nearby++; r.score += 1; }
    else continue;
    m.set(c.login.toLowerCase(), r);
  }
  if (o.cwd) {
    for (const who of codeowners(o.cwd, paths).values()) {
      for (const w of who) {
        if (o.me && w.toLowerCase() === o.me.toLowerCase()) continue;
        const r = get(w);
        if (!r.owner) { r.owner = true; r.score += 5; }
        m.set(w.toLowerCase(), r);
      }
    }
  }
  return [...m.values()].sort((a, b) => b.score - a.score).slice(0, 5);
}

// --- output ------------------------------------------------------------------

const pct = (/** @type {number} */ n) => `${Math.round(n * 100)}%`;
const ref = (/** @type {Comment | null} */ c) => (c ? (c.pr != null ? `#${c.pr}` : c.url) : "");

/** @param {Profile} p @param {string} [notes] */
export function profileMarkdown(p, notes = "") {
  const out = [`# How @${p.login} reviews`, "",
    `${p.comments} comments on ${p.prs} PRs, ${p.from} to ${p.to}. ${pct(p.nitShare)} are marked nit or minor; ${pct(p.questionShare)} are questions.`, ""];
  out.push("## What they keep raising", "");
  if (!p.themes.length) out.push("_No recurring themes found. Read the samples below._", "");
  for (const t of p.themes) {
    out.push(`### ${t.label} · ${t.count}× (${pct(t.share)})`);
    for (const e of t.examples) out.push(`- "${oneLine(e.body)}" ${ref(e)}${e.path ? ` \`${e.path}\`` : ""}`);
    out.push("");
  }
  if (p.areas.length) {
    out.push("## Where they comment most", "");
    for (const a of p.areas) out.push(`- \`${a.dir}/\` · ${a.count}`);
    out.push("");
  }
  if (p.unthemed.length) {
    out.push("## Other comments (read these: they hold the habits no pattern catches)", "");
    for (const c of p.unthemed) out.push(`- "${oneLine(c.body, 160)}" ${ref(c)}`);
    out.push("");
  }
  out.push(NOTES_HEADING, "", notes.trim() || "_Your agent writes a short summary of this reviewer's style here. Kept when the profile is rebuilt._", "");
  return out.join("\n");
}

/** Keeps the agent-written notes section across rebuilds. @param {string} existing */
export function extractNotes(existing) {
  const i = existing.indexOf(NOTES_HEADING);
  if (i < 0) return "";
  const notes = existing.slice(i + NOTES_HEADING.length).trim();
  return notes.startsWith("_Your agent writes") ? "" : notes;
}

const TAG = { high: "HIGH", medium: "MED ", low: "LOW ", never: "    " };

/** @param {ReturnType<typeof check>} r @param {{ base: string, files: FileDiff[] }} d */
export function checkText(r, d) {
  const p = r.profile;
  const add = d.files.reduce((n, f) => n + f.added.length, 0);
  const del = d.files.reduce((n, f) => n + f.removed, 0);
  const out = [`reviewer-twin · @${p.login} on your diff vs ${d.base} (${d.files.length} files, +${add} −${del})`,
    `Based on ${p.comments} comments by @${p.login} across ${p.prs} PRs${p.from ? ` (${p.from.slice(0, 7)} → ${p.to.slice(0, 7)})` : ""}`, ""];
  for (const f of r.findings) {
    const where = f.hit.line != null ? `${f.hit.file}:${f.hit.line}` : f.hit.file;
    out.push(`${TAG[f.level]}  ${f.label.padEnd(16)} ${where}  ${oneLine(f.hit.text, 70)}`);
    out.push(f.count
      ? `${" ".repeat(23)}@${p.login} ${f.asks}: ${f.count}× · "${oneLine(f.quote?.body ?? "", 70)}" ${ref(f.quote)}`
      : `${" ".repeat(23)}(@${p.login} has never raised this)`);
  }
  if (!r.findings.length) out.push("No pattern-level findings. Now read the profile and review the diff in their voice.");
  if (r.history.length) {
    out.push("", `@${p.login} has commented on these files before:`);
    for (const h of r.history.slice(0, 6)) out.push(`  ${h.file}  ${h.count} comment${h.count > 1 ? "s" : ""} · last: "${oneLine(h.last?.body ?? "", 70)}" ${ref(h.last)}`);
  }
  const n = (/** @type {string} */ l) => r.findings.filter((f) => f.level === l).length;
  out.push("", `${n("high")} high · ${n("medium")} medium · ${n("low")} low${n("high") ? "  → fix the high ones before you push" : ""}`);
  return out.join("\n");
}

// --- CLI ---------------------------------------------------------------------

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {string[]} */
  const pos = [];
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") && !["json", "all"].includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const USAGE = `reviewer-twin: pre-review your diff the way your reviewer would.

  twin fetch     [--repo owner/name] [--limit 2000] [--prs 30] [--from file.json]
  twin reviewers [--json]
  twin who       [--base main] [--json]
  twin profile   <login> [--json]
  twin check     <login|auto> [--base main] [--all] [--json] [--fail-on high|medium|low]
`;

/** @param {string} cwd */
function me(cwd) {
  const r = spawnSync("gh", ["api", "user", "--jq", ".login"], { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * @param {string[]} argv @param {{ cwd?: string, log?: (s: string) => void, err?: (s: string) => void, gh?: (args: string[]) => any, login?: string | null }} [io]
 * @returns {number} exit code
 */
export function main(argv, io = {}) {
  const cwd = io.cwd ?? process.cwd();
  const log = io.log ?? ((s) => process.stdout.write(`${s}\n`));
  const err = io.err ?? ((s) => process.stderr.write(`${s}\n`));
  const { pos, flags } = parseArgs(argv);
  const [cmd, arg] = pos;
  const json = Boolean(flags.json);
  if (!cmd || cmd === "help" || flags.help) { log(USAGE); return cmd ? EXIT.OK : EXIT.USAGE; }

  const repo = detectRepo(cwd, typeof flags.repo === "string" ? flags.repo : undefined)
    || (typeof flags.from === "string" ? "local" : null);
  if (!repo) { err("Could not tell which GitHub repo this is. Pass --repo owner/name."); return EXIT.USAGE; }

  try {
    if (cmd === "fetch") {
      /** @type {Comment[]} */
      let got;
      if (typeof flags.from === "string") {
        const raw = JSON.parse(readFileSync(resolve(cwd, flags.from), "utf8"));
        got = (Array.isArray(raw) ? raw : raw.comments || []).map(fromGitHub).filter((/** @type {Comment} */ c) => c.body.trim() && !isBot(c.login));
      } else {
        got = fetchComments({ repo, limit: Number(flags.limit) || 2000, prs: flags.prs === undefined ? 30 : Number(flags.prs), gh: io.gh });
      }
      const all = saveComments(repo, got);
      const rs = reviewers(all);
      log(`Fetched ${got.length} review comments for ${repo}. ${all.length} stored, ${rs.length} reviewers.`);
      log(`Top reviewers: ${rs.slice(0, 5).map((r) => `@${r.login} (${r.comments})`).join(", ") || "none"}`);
      log(`Stored in ${storeDir(repo)}`);
      return EXIT.OK;
    }

    const all = loadComments(repo);
    if (!all.length) { err(`No review history for ${repo} yet. Run: twin fetch`); return EXIT.NO_DATA; }

    if (cmd === "reviewers") {
      const rs = reviewers(all);
      if (json) log(JSON.stringify(rs, null, 2));
      else for (const r of rs) log(`@${r.login.padEnd(22)} ${String(r.comments).padStart(5)} comments  ${String(r.prs).padStart(4)} PRs  last ${r.last}`);
      return EXIT.OK;
    }

    if (cmd === "profile") {
      if (!arg) { err("Usage: twin profile <login>"); return EXIT.USAGE; }
      const p = buildProfile(all, arg.replace(/^@/, ""));
      if (!p.comments) { err(`No comments by @${arg} in ${repo}. Try: twin reviewers`); return EXIT.NO_DATA; }
      if (json) { log(JSON.stringify(p, null, 2)); return EXIT.OK; }
      const file = join(storeDir(repo), "profiles", `${p.login}.md`);
      const md = profileMarkdown(p, existsSync(file) ? extractNotes(readFileSync(file, "utf8")) : "");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, md);
      log(md);
      log(`Saved to ${file}`);
      return EXIT.OK;
    }

    if (cmd === "who" || cmd === "check") {
      const d = currentDiff(cwd, typeof flags.base === "string" ? flags.base : undefined);
      if (!d.files.length) { log(`No changes against ${d.base}.`); return EXIT.OK; }
      const login = io.login !== undefined ? io.login : (cmd === "who" || arg === "auto" ? me(cwd) : null);
      if (cmd === "who" || arg === "auto") {
        const ranked = predictReviewers(d.files, all, { cwd, me: login });
        if (cmd === "who") {
          if (json) log(JSON.stringify(ranked, null, 2));
          else if (!ranked.length) log("No one has reviewed these files before and CODEOWNERS has no match.");
          else for (const r of ranked) {
            const why = [r.exact && `${r.exact} comments on these files`, r.nearby && `${r.nearby} nearby`, r.owner && "CODEOWNERS"].filter(Boolean).join(", ");
            log(`@${r.login.padEnd(22)} ${why}`);
          }
          return EXIT.OK;
        }
        if (!ranked.length) { err("Could not guess the reviewer. Pass a login: twin check <login>"); return EXIT.USAGE; }
        const r = check(d.files, all, ranked[0].login, { all: Boolean(flags.all) });
        return finish(r, d);
      }
      if (!arg) { err("Usage: twin check <login|auto>"); return EXIT.USAGE; }
      const r = check(d.files, all, arg.replace(/^@/, ""), { all: Boolean(flags.all) });
      if (!r.profile.comments) { err(`No comments by @${arg} in ${repo}. Try: twin reviewers`); return EXIT.NO_DATA; }
      return finish(r, d);
    }

    err(`Unknown command: ${cmd}\n\n${USAGE}`);
    return EXIT.USAGE;
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return EXIT.USAGE;
  }

  /** @param {ReturnType<typeof check>} r @param {{ base: string, files: FileDiff[] }} d */
  function finish(r, d) {
    if (json) log(JSON.stringify({ reviewer: r.profile.login, base: d.base, findings: r.findings, history: r.history }, null, 2));
    else log(checkText(r, d));
    const failOn = typeof flags["fail-on"] === "string" ? flags["fail-on"] : null;
    const rank = { high: 0, medium: 1, low: 2, never: 3 };
    if (failOn && failOn in rank && r.findings.some((f) => rank[f.level] <= rank[/** @type {"high"} */ (failOn)])) return EXIT.FINDINGS;
    return EXIT.OK;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}

