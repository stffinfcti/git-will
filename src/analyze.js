#!/usr/bin/env node
/**
 * git-will — analyze a repository's ownership structure.
 *
 * Discovers:
 *  - Per-file line ownership (who authored the most lines)
 *  - Bus factor (files where ONE author holds ≥ 80% of lines)
 *  - Repo-level bus factor estimate (truck-factor style heuristic)
 *  - Expertise map (which files each author dominates)
 *  - Danger files (bus-factor-1 files with ≥ 85% single-author share)
 *
 * Modes:
 *  - blame (default): accurate line ownership via git blame (honors .mailmap)
 *  - fast: approximate ownership via git log --numstat (better for huge repos)
 *
 * Pure git commands, zero dependencies. All analysis is local and offline.
 */

"use strict";

const { execFile, execFileSync } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);
const BLAME_CONCURRENCY = 8;

const SKIP_PATTERNS = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum|Pipfile\.lock|mix\.lock)$/,
  /(^|\/)\.(gitmodules|env|env\.\w+)$/,
  /\.(min\.js|min\.css|map)$/,
  /(^|\/)(dist|build|out|coverage|\.next|\.nuxt|\.cache|\.parcel-cache|\.turbo|\.vite|node_modules|vendor|\.venv|venv|__pycache__|\.pytest_cache|target|\.gradle)(\/|$)/,
  /(^|\/)(backup|backups|\.bak|old|archive)[-_]?[\w.-]*(\/|$)/i,
  /(^|\/)\.(idea|vscode|svelte-kit|docusaurus|github|gitlab|husky|circleci)(\/|$)/,
  /\.(png|jpg|jpeg|gif|webp|ico|svg|woff|woff2|ttf|otf|eot|pdf|zip|tar|gz|pyc|so|dll|exe|lockb|node|wav|mp3|mp4|mov|avi|webm|ogg|flac)$/i,
];

function shouldSkipFile(file) {
  return SKIP_PATTERNS.some((re) => re.test(file));
}

/** Run a git command in the repo dir, return stdout. */
function git(repoDir, args) {
  try {
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr = (err.stderr || "").trim();
    throw new Error(`git ${args.join(" ")} failed: ${stderr || err.message}`);
  }
}

/** Async git — used for parallel blame workers. */
async function gitAsync(repoDir, args) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    const stderr = (err.stderr || "").trim();
    throw new Error(`git ${args.join(" ")} failed: ${stderr || err.message}`);
  }
}

/** Blame a file at HEAD. git blame applies .mailmap on its own; it has no flag for it. */
function blamePorcelain(repoDir, file) {
  return gitAsync(repoDir, ["blame", "HEAD", "--line-porcelain", "--", file]);
}

function isRepo(repoDir) {
  try {
    git(repoDir, ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

/** True when HEAD resolves to at least one commit. */
function hasCommits(repoDir) {
  try {
    const count = git(repoDir, ["rev-list", "--count", "HEAD"]).trim();
    return count !== "" && count !== "0";
  } catch {
    return false;
  }
}

/** Strip surrounding <> from porcelain author-mail values. */
function stripMailAngles(email) {
  const s = (email || "").trim();
  if (s.startsWith("<") && s.endsWith(">")) return s.slice(1, -1).trim();
  return s;
}

/** Normalize author identity: merge email aliases; casefold display names. */
function normalizeAuthor(name, email) {
  const cleanName = (name || "").trim();
  const cleanEmail = stripMailAngles(email).toLowerCase();
  // GitHub noreply addresses: 12345678+user@users.noreply.github.com -> user
  const noreplyMatch = cleanEmail.match(/^\d+\+([^@]+)@users\.noreply\.github\.com$/);
  if (noreplyMatch) return noreplyMatch[1].toLowerCase();
  // Local noreply: user@users.noreply.github.com
  const localNoreply = cleanEmail.match(/^([^@]+)@users\.noreply\.github\.com$/);
  if (localNoreply) return localNoreply[1].toLowerCase();
  // Prefer the display name if present and not garbage — casefold for stable merge
  if (cleanName && cleanName !== "(no author)" && !/^\d+$/.test(cleanName)) {
    return cleanName.toLocaleLowerCase("en-US");
  }
  // Fall back to email local part
  return (cleanEmail.split("@")[0] || "unknown").toLowerCase();
}

/** Run async work over items with a fixed concurrency cap. */
async function mapPool(items, concurrency, workerFn, onProgress) {
  const total = items.length;
  if (total === 0) return [];
  const results = new Array(total);
  let nextIndex = 0;
  let completed = 0;

  async function runWorker() {
    while (true) {
      const index = nextIndex++;
      if (index >= total) return;
      results[index] = await workerFn(items[index], index);
      completed++;
      if (onProgress) onProgress(completed, total);
    }
  }

  const poolSize = Math.min(concurrency, total);
  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
  return results;
}

function reportBlameProgress(done, total) {
  if (!process.stderr.isTTY) return;
  const label = `analyzing ${done}/${total} files`;
  process.stderr.write(`\r${label}${" ".repeat(Math.max(0, 36 - label.length))}`);
  if (done === total) process.stderr.write("\r" + " ".repeat(40) + "\r");
}

/**
 * Parse one file's --line-porcelain blame into author line counts.
 * Returns null when the file has no countable lines.
 */
function parseBlamePorcelain(text) {
  const counts = {};
  let total = 0;
  const entries = text.split("\n");
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].startsWith("author ")) {
      const name = entries[i].slice(7);
      let email = "";
      if (i + 1 < entries.length && entries[i + 1].startsWith("author-mail ")) {
        email = entries[i + 1].slice(12);
      }
      const id = normalizeAuthor(name, email);
      counts[id] = (counts[id] || 0) + 1;
      total++;
    }
  }
  if (total === 0) return null;
  return { counts, total };
}

/** Tracked paths under repoDir, relative to it. */
function listTracked(repoDir) {
  return git(repoDir, ["ls-files", "-z"]).split("\0").filter(Boolean);
}

/**
 * Build a per-file line-ownership map using git blame (parallel, capped).
 * Honors .mailmap.
 */
async function blameOwnership(repoDir) {
  const tracked = listTracked(repoDir);
  const files = tracked.filter((f) => !shouldSkipFile(f));
  const ownership = {};
  const skipped = tracked.length - files.length;

  const parsed = await mapPool(
    files,
    BLAME_CONCURRENCY,
    async (file) => {
      let text;
      try {
        // Blame HEAD, not the working tree — otherwise uncommitted edits
        // produce a phantom "Not Committed Yet" author.
        text = await blamePorcelain(repoDir, file);
      } catch {
        return null; // binary or unblamable — skip
      }
      return parseBlamePorcelain(text);
    },
    reportBlameProgress
  );
  // Fill in file order, not completion order, so repeated scans give the same output.
  files.forEach((file, i) => {
    if (parsed[i]) ownership[file] = parsed[i];
  });

  return { ownership, skippedFiles: skipped };
}

/**
 * Fast approximate ownership from git log --numstat (added lines per author/file).
 * Less accurate than blame, much faster on large repos. Honors .mailmap.
 *
 * Only files that are still tracked count. Lines added before a rename are
 * credited to the file's current path.
 */
function numstatOwnership(repoDir) {
  const tracked = listTracked(repoDir);
  const files = new Set(tracked.filter((f) => !shouldSkipFile(f)));
  // -z keeps paths unquoted; --relative matches the paths ls-files gives in a subdirectory.
  const raw = git(repoDir, [
    "log",
    "HEAD",
    "--use-mailmap",
    "-M",
    "-z",
    "--relative",
    "--numstat",
    "--pretty=format:AUTHOR\t%aN\t%aE",
  ]);

  const ownership = {};
  const currentPath = new Map(); // old path -> path today (log runs newest first)
  let currentAuthor = "unknown";

  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    let token = tokens[i];
    if (token.startsWith("AUTHOR\t")) {
      // The commit's first numstat entry follows its header after a newline.
      const [header, ...rest] = token.split("\n");
      const [, name, email] = header.split("\t");
      currentAuthor = normalizeAuthor(name, email);
      token = rest.join("\n");
    }
    // adds \t dels \t path, or for a rename: adds \t dels \t NUL old NUL new
    const match = token.match(/^(\d+|-)\t(?:\d+|-)\t([\s\S]*)$/);
    if (!match) continue;
    let file = match[2];
    if (file === "") {
      const oldPath = tokens[++i];
      const newPath = tokens[++i];
      file = currentPath.get(newPath) || newPath;
      currentPath.set(oldPath, file);
    } else {
      file = currentPath.get(file) || file;
    }
    const adds = parseInt(match[1], 10); // NaN for binary files ("-")
    if (!(adds > 0) || !files.has(file)) continue;
    if (!ownership[file]) ownership[file] = { counts: {}, total: 0 };
    ownership[file].counts[currentAuthor] = (ownership[file].counts[currentAuthor] || 0) + adds;
    ownership[file].total += adds;
  }

  return { ownership, skippedFiles: tracked.length - files.size };
}

/**
 * Compute bus factor per file: 1 if a single author owns >= 80% of lines.
 * Returns { file: { topAuthor, topShare, busFactor, total } }
 */
function busFactorAnalysis(ownership) {
  const result = {};
  for (const [file, { counts, total }] of Object.entries(ownership)) {
    const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    if (entries.length === 0 || total <= 0) continue;
    const [topAuthor, topLines] = entries[0];
    const topShare = topLines / total;
    const busFactor = topShare >= 0.8 ? 1 : topShare >= 0.6 ? 2 : 3;
    result[file] = { topAuthor, topLines, topShare, busFactor, total };
  }
  return result;
}

/** Aggregate authorship: total lines per author across all files. */
function authorTotals(ownership) {
  const totals = {};
  for (const { counts } of Object.values(ownership)) {
    for (const [author, n] of Object.entries(counts)) {
      totals[author] = (totals[author] || 0) + n;
    }
  }
  return totals;
}

/**
 * Expertise map: files where an author is the dominant owner.
 * lonelyFiles = bus-factor-1 files (top author owns ≥ 80% of lines).
 */
function expertiseMap(analysis) {
  const map = {};
  const lonelyFiles = [];
  for (const [file, info] of Object.entries(analysis)) {
    if (info.busFactor === 1) {
      lonelyFiles.push({ file, ...info });
    }
    if (!map[info.topAuthor]) map[info.topAuthor] = [];
    map[info.topAuthor].push({ file, share: info.topShare, lines: info.topLines });
  }
  return { map, lonelyFiles };
}

/**
 * Repo-level bus factor estimate (truck-factor style heuristic).
 * A contributor "owns" a file when they hold ≥ 50% of its counted lines.
 * Authors are removed greedily (most owned files first) until ≤ 50% of
 * owned files retain an owner. The number removed is the estimate.
 * Documented heuristic — not a research-grade truck-factor implementation.
 */
function estimateRepoBusFactor(fileAnalysis) {
  const owned = [];
  const authorFiles = new Map();
  for (const [file, info] of Object.entries(fileAnalysis)) {
    if (info.topShare < 0.5) continue;
    owned.push(file);
    if (!authorFiles.has(info.topAuthor)) authorFiles.set(info.topAuthor, []);
    authorFiles.get(info.topAuthor).push(file);
  }
  if (owned.length === 0) return 0;

  const ranking = [...authorFiles.entries()].sort((a, b) => b[1].length - a[1].length);
  const remaining = new Set(owned);
  const half = owned.length / 2;
  let removed = 0;
  for (const [, files] of ranking) {
    if (remaining.size <= half) break;
    for (const f of files) remaining.delete(f);
    removed++;
  }
  return Math.max(removed, 1);
}

/** Top-level repo metadata. */
function repoMeta(repoDir) {
  const remote = (() => {
    try {
      return git(repoDir, ["config", "--get", "remote.origin.url"]).trim();
    } catch {
      return "";
    }
  })();
  const branch = (() => {
    try {
      return git(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    } catch {
      return "HEAD";
    }
  })();
  const commitCount = (() => {
    try {
      return git(repoDir, ["rev-list", "--count", "HEAD"]).trim();
    } catch {
      return "?";
    }
  })();
  return { remote, branch, commitCount };
}

/**
 * Full analysis pipeline.
 * opts: { mode?: "blame" | "fast" }
 */
async function analyze(repoDir, opts = {}) {
  if (!isRepo(repoDir)) {
    throw new Error(`${repoDir} is not a git repository`);
  }
  if (!hasCommits(repoDir)) {
    throw new Error("no commits to analyze");
  }

  const mode = opts.mode === "fast" ? "fast" : "blame";
  const { ownership, skippedFiles } =
    mode === "fast" ? numstatOwnership(repoDir) : await blameOwnership(repoDir);

  const analysis = busFactorAnalysis(ownership);
  const totals = authorTotals(ownership);
  const { map, lonelyFiles } = expertiseMap(analysis);
  const meta = repoMeta(repoDir);
  const repoBusFactor = estimateRepoBusFactor(analysis);

  // Danger files: bus-factor-1 files with ≥ 85% single-author share (no size floor)
  const dangerFiles = lonelyFiles
    .filter((f) => f.topShare >= 0.85)
    .sort((a, b) => b.total - a.total);

  const lonelySorted = lonelyFiles.sort((a, b) => b.total - a.total);

  return {
    meta: { ...meta, mode, repoBusFactor },
    authors: Object.entries(totals)
      .map(([name, lines]) => ({ name, lines }))
      .sort((a, b) => b.lines - a.lines),
    lonelyFiles: lonelySorted,
    dangerFiles,
    expertise: map,
    skippedFiles,
    repoBusFactor,
    totals: {
      files: Object.keys(ownership).length,
      totalLines: Object.values(ownership).reduce((s, f) => s + f.total, 0),
    },
  };
}

module.exports = {
  analyze,
  isRepo,
  hasCommits,
  blameOwnership,
  numstatOwnership,
  busFactorAnalysis,
  authorTotals,
  normalizeAuthor,
  stripMailAngles,
  estimateRepoBusFactor,
  shouldSkipFile,
};
