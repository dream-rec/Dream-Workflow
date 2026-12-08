import { basename } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { asyncCache, CACHE_NAMESPACES } from "./cache.js";
import type { GitInfo, StatuslineConfig } from "./types.js";

const CACHE_TTL_MS = 2000;
export const SSH_GIT_REFRESH_MS = 5000;
export const SSH_MODE = process.argv.some((arg) => arg === "--ssh" || arg.startsWith("--ssh="));
const SSH_GIT_RETRY_MS = 30000;

export const EMPTY_GIT_INFO: GitInfo = {
  branch: null,
  sha: null,
  root: null,
  staged: 0,
  unstaged: 0,
  untracked: 0,
  insertions: 0,
  deletions: 0,
  ahead: 0,
  behind: 0,
  remote: null,
  isRepo: false,
};

interface GitFetch {
  pi: ExtensionAPI;
  cwd: string;
  branchHint: string | null;
}

interface SshGitReader {
  key: string;
  exec(command: string): ReturnType<ExtensionAPI["exec"]>;
}

const SSH_GIT_COMMAND = String.raw`
export LC_ALL=C GIT_OPTIONAL_LOCKS=0
root=$(git rev-parse --show-toplevel) || exit 1
printf 'pi-git\000%s\000' "$root"
(git symbolic-ref --quiet --short HEAD || git rev-parse --abbrev-ref HEAD) 2>/dev/null
printf '\000'
git rev-parse --short HEAD 2>/dev/null
printf '\000'
git -c core.fsmonitor=false status --porcelain=v1 || exit 1
printf '\000'
git diff --no-ext-diff --no-textconv --shortstat HEAD -- 2>/dev/null
printf '\000'
git rev-list --left-right --count '@{upstream}...HEAD' 2>/dev/null
printf '\000'
git remote get-url origin 2>/dev/null
printf '\000'
`;

let sshRetry: { reader: SshGitReader; after: number } | undefined;

function sshGitReader(): SshGitReader | undefined {
  return (globalThis as { __piSshGit?: SshGitReader }).__piSshGit;
}

// SWR read for the live footer: returns the cached (possibly stale) value immediately, kicks an
// async refresh through asyncCache, and repaints via requestRender when fresh data lands. Stays
// off the render path's critical section — the git subprocesses run async via pi.exec.
export function getGitInfo(
  pi: ExtensionAPI,
  cwd: string,
  branchHint: string | null,
  requestRender: () => void,
): GitInfo {
  if (SSH_MODE) {
    const reader = sshGitReader();
    if (!reader || (sshRetry?.reader === reader && Date.now() < sshRetry.after)) return EMPTY_GIT_INFO;
    return asyncCache.get(
      CACHE_NAMESPACES.git,
      `ssh:${reader.key}`,
      SSH_GIT_REFRESH_MS,
      reader,
      fetchSshGitInfo,
      requestRender,
    ) ?? EMPTY_GIT_INFO;
  }
  return (
    asyncCache.get(
      CACHE_NAMESPACES.git,
      `${cwd}:${branchHint ?? ""}`,
      CACHE_TTL_MS,
      { pi, cwd, branchHint },
      fetchGitInfo,
      requestRender,
    ) ?? EMPTY_GIT_INFO
  );
}

// Awaitable git fetch for callers that can block (e.g. the config-UI preview command). Same work
// the SWR fetcher does, exposed directly so a one-shot snapshot can await real data.
export function loadGitInfo(
  pi: ExtensionAPI,
  cwd: string,
  branchHint: string | null,
): Promise<GitInfo> {
  const reader = SSH_MODE ? sshGitReader() : undefined;
  if (SSH_MODE) return reader ? fetchSshGitInfo(reader) : Promise.resolve(EMPTY_GIT_INFO);
  return fetchGitInfo({ pi, cwd, branchHint }).then((info) => info ?? EMPTY_GIT_INFO);
}

async function fetchSshGitInfo(reader: SshGitReader): Promise<GitInfo> {
  try {
    const { stdout, code, killed } = await reader.exec(SSH_GIT_COMMAND);
    const fields = stdout.split("\0");
    if (!killed && code === 0 && fields.length === 9 && fields[0].endsWith("pi-git") && fields[1] && fields[8] === "") {
      const [, root, branch, sha, porcelain, shortstat, aheadBehind, remote] = fields;
      if (sshRetry?.reader === reader) sshRetry = undefined;
      return {
        branch: branch.trimEnd() || null,
        sha: sha.trimEnd() || null,
        root: basename(root),
        ...parsePorcelain(porcelain),
        ...parseShortstat(shortstat),
        ...parseAheadBehind(aheadBehind.trim()),
        remote: remote.trimEnd() || null,
        isRepo: true,
      };
    }
  } catch {
    // 远端不可用时隐藏 Git 段，避免把本地仓库误显示为远端。
  }
  sshRetry = { reader, after: Date.now() + SSH_GIT_RETRY_MS };
  return EMPTY_GIT_INFO;
}

async function fetchGitInfo({ pi, cwd, branchHint }: GitFetch): Promise<GitInfo | null> {
  const rootPath = await git(pi, cwd, ["rev-parse", "--show-toplevel"]);
  if (!rootPath) return EMPTY_GIT_INFO;

  const [branch, sha, porcelain, shortstat, aheadBehind, remote] = await Promise.all([
    branchHint ? Promise.resolve(branchHint) : git(pi, cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(pi, cwd, ["rev-parse", "--short", "HEAD"]),
    git(pi, cwd, ["status", "--porcelain=v1"]),
    git(pi, cwd, ["diff", "--shortstat", "HEAD"]),
    git(pi, cwd, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]),
    git(pi, cwd, ["remote", "get-url", "origin"]),
  ]);

  return {
    branch,
    sha,
    root: basename(rootPath),
    ...parsePorcelain(porcelain),
    ...parseShortstat(shortstat),
    ...parseAheadBehind(aheadBehind),
    remote,
    isRepo: true,
  };
}

async function git(pi: ExtensionAPI, cwd: string, args: string[]): Promise<string | null> {
  const { stdout, code, killed } = await pi.exec("git", args, { cwd, timeout: 500 });
  // trimEnd, not trim: `status --porcelain=v1` encodes staged vs unstaged in columns 1/2, so the
  // leading space of the first line is significant. trim() would strip it and miscount that file.
  return code !== 0 || killed ? null : stdout.trimEnd() || null;
}

function parsePorcelain(output: string | null): Pick<GitInfo, "staged" | "unstaged" | "untracked"> {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;

  for (const line of output?.split("\n") ?? []) {
    if (line.length < 2) continue;
    const x = line[0];
    const y = line[1];
    if (x === "?" && y === "?") {
      untracked += 1;
      continue;
    }
    if (x !== " " && x !== undefined) staged += 1;
    if (y !== " " && y !== undefined) unstaged += 1;
  }

  return { staged, unstaged, untracked };
}

function parseShortstat(output: string | null): Pick<GitInfo, "insertions" | "deletions"> {
  const insertions = /([0-9]+) insertion/.exec(output ?? "")?.[1];
  const deletions = /([0-9]+) deletion/.exec(output ?? "")?.[1];
  return {
    insertions: insertions ? Number(insertions) : 0,
    deletions: deletions ? Number(deletions) : 0,
  };
}

function parseAheadBehind(output: string | null): Pick<GitInfo, "ahead" | "behind"> {
  const [behind, ahead] = output?.split(/\s+/).map(Number) ?? [];
  return {
    ahead: Number.isFinite(ahead) ? (ahead ?? 0) : 0,
    behind: Number.isFinite(behind) ? (behind ?? 0) : 0,
  };
}

export function hasEnabledGitWidgets(config: Pick<StatuslineConfig, "lines">): boolean {
  return config.lines.some((line) =>
    line.some((widget) => widget.enabled && widget.type.startsWith("git-")),
  );
}
