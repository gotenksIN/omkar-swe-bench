export interface EnvSnapshot {
  readonly restore: () => void;
}

export const snapshotEnv = (keys: readonly string[]): EnvSnapshot => {
  const previous = new Map<string, string | undefined>();

  for (const key of keys) {
    previous.set(key, process.env[key]);
  }

  return {
    restore: () => {
      for (const [key, value] of previous) {
        if (value === undefined) {
          Reflect.deleteProperty(process.env, key);
        } else {
          process.env[key] = value;
        }
      }
    },
  };
};

export const overrideEnv = (
  updates: Readonly<Record<string, string | undefined>>
): EnvSnapshot => {
  const entries = Object.entries(updates);
  const snapshot = snapshotEnv(entries.map(([key]) => key));

  for (const [key, value] of entries) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }

  return snapshot;
};

export const withEnv = async <T>(
  updates: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T> | T
): Promise<T> => {
  const snapshot = overrideEnv(updates);

  try {
    return await fn();
  } finally {
    snapshot.restore();
  }
};
