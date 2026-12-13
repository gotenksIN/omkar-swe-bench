interface UnifiedDiffHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly touchedNewLines: readonly number[];
}

interface UnifiedDiffFile {
  readonly path: string;
  readonly oldPath: string | null;
  readonly isBinary: boolean;
  readonly isDeleted: boolean;
  readonly isRenamed: boolean;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly hunks: readonly UnifiedDiffHunk[];
}

interface ParsedUnifiedDiff {
  readonly files: readonly UnifiedDiffFile[];
  readonly addedLines: number;
  readonly removedLines: number;
}

interface MutableDiffHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  addedLines: number;
  removedLines: number;
  readonly touchedNewLines: number[];
}

interface MutableDiffFile {
  path: string;
  oldPath: string | null;
  isBinary: boolean;
  isDeleted: boolean;
  isRenamed: boolean;
  addedLines: number;
  removedLines: number;
  readonly hunks: MutableDiffHunk[];
}

const DIFF_FILE_HEADER = /^diff --git a\/(?<oldPath>.+) b\/(?<newPath>.+)$/u;

const DIFF_HUNK_HEADER =
  /^@@ -(?<oldStart>\d+)(?:,(?<oldCount>\d+))? \+(?<newStart>\d+)(?:,(?<newCount>\d+))? @@/u;

const parseHunkHeader = (line: string): MutableDiffHunk | null => {
  const groups = DIFF_HUNK_HEADER.exec(line)?.groups;

  if (groups?.oldStart === undefined || groups.newStart === undefined) {
    return null;
  }

  return {
    oldStart: Number(groups.oldStart),
    oldCount: groups.oldCount === undefined ? 1 : Number(groups.oldCount),
    newStart: Number(groups.newStart),
    newCount: groups.newCount === undefined ? 1 : Number(groups.newCount),
    addedLines: 0,
    removedLines: 0,
    touchedNewLines: [],
  };
};

const updateFileMetadata = (file: MutableDiffFile, line: string): void => {
  if (line.startsWith("deleted file mode ") || line === "+++ /dev/null") {
    file.isDeleted = true;
  } else if (line === "--- /dev/null") {
    file.oldPath = null;
  } else if (line.startsWith("rename from ")) {
    file.isRenamed = true;
    file.oldPath = line.slice("rename from ".length);
  } else if (line.startsWith("rename to ")) {
    file.isRenamed = true;
    file.path = line.slice("rename to ".length);
  } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
    file.isBinary = true;
  }
};

const parseFileHeader = (line: string): MutableDiffFile | null => {
  const groups = DIFF_FILE_HEADER.exec(line)?.groups;

  if (groups?.oldPath === undefined || groups.newPath === undefined) {
    return null;
  }

  return {
    path: groups.newPath,
    oldPath: groups.oldPath,
    isBinary: false,
    isDeleted: false,
    isRenamed: false,
    addedLines: 0,
    removedLines: 0,
    hunks: [],
  };
};

interface DiffParseState {
  currentFile: MutableDiffFile | null;
  currentHunk: MutableDiffHunk | null;
  currentNewLine: number;
  addedLines: number;
  removedLines: number;
}

const applyHunkLine = (state: DiffParseState, line: string): void => {
  const { currentFile, currentHunk } = state;

  if (currentHunk === null) {
    return;
  }

  if (line.startsWith("+") && !line.startsWith("+++")) {
    state.addedLines += 1;
    currentHunk.addedLines += 1;

    if (currentFile !== null) {
      currentFile.addedLines += 1;
    }

    if (state.currentNewLine > 0) {
      currentHunk.touchedNewLines.push(state.currentNewLine);
      state.currentNewLine += 1;
    }
  } else if (line.startsWith("-") && !line.startsWith("---")) {
    state.removedLines += 1;
    currentHunk.removedLines += 1;

    if (currentFile !== null) {
      currentFile.removedLines += 1;
    }
  } else if (
    state.currentNewLine > 0 &&
    !line.startsWith("-") &&
    !line.startsWith("\\")
  ) {
    state.currentNewLine += 1;
  }
};

export const isTestFile = (relPath: string): boolean =>
  /(?:^|\/)tests?\//u.test(relPath) ||
  /(?:^|\/)test_[^/]+\.py$/u.test(relPath) ||
  /\.test\.[cm]?[jt]sx?$/u.test(relPath);

export const parseUnifiedDiff = (diffText: string): ParsedUnifiedDiff => {
  const files: MutableDiffFile[] = [];

  const state: DiffParseState = {
    currentFile: null,
    currentHunk: null,
    currentNewLine: 0,
    addedLines: 0,
    removedLines: 0,
  };

  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      state.currentFile = parseFileHeader(line);

      if (state.currentFile !== null) {
        files.push(state.currentFile);
      }

      state.currentHunk = null;
      state.currentNewLine = 0;
      continue;
    }

    if (line.startsWith("## ")) {
      state.currentFile = null;
      state.currentHunk = null;
      state.currentNewLine = 0;
      continue;
    }

    if (line.startsWith("@@ ")) {
      const parsedHunk = parseHunkHeader(line);
      state.currentHunk = parsedHunk;
      state.currentNewLine = parsedHunk?.newStart ?? 0;

      if (parsedHunk !== null && state.currentFile !== null) {
        state.currentFile.hunks.push(parsedHunk);
      }

      continue;
    }

    if (state.currentHunk === null) {
      if (state.currentFile !== null) {
        updateFileMetadata(state.currentFile, line);
      }

      continue;
    }

    applyHunkLine(state, line);
  }

  return {
    files,
    addedLines: state.addedLines,
    removedLines: state.removedLines,
  };
};
