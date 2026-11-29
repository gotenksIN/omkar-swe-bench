import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

export const createTempDir = (prefix: string): string => {
  mkdirSync("/tmp/opencode", { recursive: true });

  return mkdtempSync(`/tmp/opencode/${prefix}`);
};

export const removeTempDir = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true });
};

export const withTempDir = async <T>(
  prefix: string,
  run: (dir: string) => Promise<T> | T
): Promise<T> => {
  const dir = createTempDir(prefix);

  try {
    return await run(dir);
  } finally {
    removeTempDir(dir);
  }
};

export const writeRelativeFile = (
  root: string,
  relativePath: string,
  content: string
): string => {
  const file = nodePath.join(root, relativePath);

  mkdirSync(nodePath.dirname(file), { recursive: true });
  writeFileSync(file, content);

  return file;
};
