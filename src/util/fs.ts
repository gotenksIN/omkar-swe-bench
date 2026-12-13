import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import nodePath from "node:path";

import { Effect } from "effect";

export const HARNESS_ROOT = nodePath.resolve(import.meta.dir, "../..");

const writeExclusiveFile = (
  filePath: string,
  content: string | Uint8Array,
  mode: number
): void => {
  const fd = openSync(filePath, "wx", 0o600);

  try {
    try {
      writeFileSync(fd, content);
      fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    unlinkSync(filePath);
    throw error;
  }
};

/** Create a private file without replacing an existing entry. The parent must exist. */
export const writePrivateFile0600 = (
  filePath: string,
  content: string | Uint8Array
): void => {
  writeExclusiveFile(filePath, content, 0o600);
};

/**
 * Create missing directories with private permissions and set the target to mode 0700.
 * The path must not contain parent components.
 */
export const ensureDir0700 = (dirPath: string): void => {
  assertNoParentComponents(dirPath);
  const target = nodePath.resolve(dirPath);
  mkdirSync(target, { recursive: true, mode: 0o700 });

  if (!lstatSync(target).isDirectory()) {
    throw new Error(`Expected a directory: ${dirPath}`);
  }

  chmodSync(target, 0o700);
};

/**
 * Replace a file atomically in an existing parent directory.
 * The path must not contain parent components.
 */
export const atomicWriteFile = (
  filePath: string,
  content: string | Uint8Array,
  mode = 0o600
): void => {
  assertNoParentComponents(filePath);

  const tempPath = nodePath.join(
    nodePath.dirname(filePath),
    `.atomic-${randomUUID()}.tmp`
  );

  writeExclusiveFile(tempPath, content, mode);

  try {
    renameSync(tempPath, filePath);
  } catch (error) {
    unlinkSync(tempPath);
    throw error;
  }
};

/**
 * Check existing entries from stopAt (or the root) through targetPath, inclusive.
 * This check does not prevent concurrent changes to the path.
 */
export const assertNoSymlinkBoundary = (
  targetPath: string,
  stopAt?: string
): void => {
  assertNoParentComponents(targetPath);

  if (stopAt !== undefined) {
    assertNoParentComponents(stopAt);
  }

  const target = nodePath.resolve(targetPath);

  const boundary =
    stopAt === undefined
      ? nodePath.parse(target).root
      : nodePath.resolve(stopAt);

  const components = [target];
  let current = target;

  while (current !== boundary) {
    const parent = nodePath.dirname(current);

    if (parent === current) {
      throw new Error(
        `Symlink boundary ${boundary} is not an ancestor of ${target}.`
      );
    }

    components.push(parent);
    current = parent;
  }

  for (const component of components.toReversed()) {
    if (lstatSync(component).isSymbolicLink()) {
      throw new Error(`Unexpected symlink at ${component}.`);
    }
  }
};

const assertNoParentComponents = (path: string): void => {
  if (path.split(nodePath.sep).includes("..")) {
    throw new Error(`Path must not contain parent components: ${path}`);
  }
};

export interface WalkRegularFilesOptions {
  readonly skipDirs?: ReadonlySet<string>;
  readonly onSymlink?: "skip" | "throw";
  readonly filter?: (entryName: string, relPath: string) => boolean;
  readonly sort?: boolean;
  readonly ignoreMissing?: boolean;
}

/**
 * Recursively collect regular files under rootDir without following symlinks.
 */
export const walkRegularFiles = (
  rootDir: string,
  options: WalkRegularFilesOptions = {}
): string[] => {
  const {
    skipDirs,
    onSymlink = "skip",
    filter,
    sort = true,
    ignoreMissing = false,
  } = options;

  const files: string[] = [];

  const visit = (dir: string, relPrefix: string): void => {
    let entries;

    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (
        ignoreMissing &&
        relPrefix === "" &&
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return;
      }

      throw error;
    }

    const ordered = sort
      ? entries.toSorted((left, right) => left.name.localeCompare(right.name))
      : entries;

    for (const entry of ordered) {
      const fullPath = nodePath.join(dir, entry.name);

      const relPath =
        relPrefix === "" ? entry.name : nodePath.join(relPrefix, entry.name);

      if (entry.isSymbolicLink()) {
        if (onSymlink === "throw") {
          throw new Error(`Unexpected symlink at ${relPath}.`);
        }

        continue;
      }

      if (entry.isDirectory()) {
        if (skipDirs?.has(entry.name) === true) {
          continue;
        }

        visit(fullPath, relPath);
      } else if (
        entry.isFile() &&
        (filter === undefined || filter(entry.name, relPath))
      ) {
        files.push(fullPath);
      }
    }
  };

  const rootStat = lstatSync(rootDir, { throwIfNoEntry: false });

  if (rootStat === undefined) {
    if (ignoreMissing) {
      return [];
    }
  } else if (rootStat.isSymbolicLink()) {
    if (onSymlink === "throw") {
      throw new Error(`Unexpected symlink at ${rootDir}.`);
    }

    return [];
  }

  visit(rootDir, "");

  return files;
};

/**
 * Create a temporary directory with `mkdtemp`, run `use`, and remove it on exit.
 */
export const withTempDir = async <T>(
  prefix: string,
  use: (dir: string) => Promise<T>
): Promise<T> =>
  await Effect.runPromise(
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => await mkdtemp(prefix),
        catch: (error) => error,
      }),
      (dir) =>
        Effect.tryPromise({
          try: async () => await use(dir),
          catch: (error) => error,
        }),
      (dir) =>
        Effect.promise(async () => {
          await rm(dir, { recursive: true, force: true });
        })
    )
  );
