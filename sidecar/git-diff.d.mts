export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  additions: number;
  deletions: number;
}

export interface GitDiffFile {
  path: string;
  oldPath?: string;
  status: "M" | "A" | "D" | "R" | "??" | string;
  additions: number;
  deletions: number;
  patch: string;
  hunks?: GitDiffHunk[];
  hunkCount?: number;
  truncated?: boolean;
}

export interface GitDiffCommit {
  hash: string;
  shortHash: string;
  author: string;
  at: number;
  subject: string;
}

export type GitDiffMode = "all" | "unstaged" | "staged" | "commits";

export interface GitDiffOptions {
  mode?: GitDiffMode;
  commit?: string;
  totalBytes?: number;
  fileBytes?: number;
  maxFiles?: number;
}

export interface GitDiffResult {
  isGitRepo: boolean;
  root?: string;
  cwd: string;
  mode?: GitDiffMode;
  head?: string;
  branch?: string;
  commit?: string;
  files: GitDiffFile[];
  recentCommits?: GitDiffCommit[];
  truncated: boolean;
  bytes: number;
  fileCount?: number;
  error?: string;
}

export declare const GIT_DIFF_TOTAL_BYTES: number;
export declare const GIT_DIFF_FILE_BYTES: number;
export declare const GIT_DIFF_MAX_FILES: number;
export declare const GIT_DIFF_MODES: readonly string[];
export declare function collectGitDiff(cwd: string, options?: GitDiffOptions): Promise<GitDiffResult>;
