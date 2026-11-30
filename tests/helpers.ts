const savedEnvs = new Map<string, string | undefined>();

export function stubEnv(name: string, value: string | undefined): void {
  if (!savedEnvs.has(name)) {
    savedEnvs.set(name, process.env[name]);
  }
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

export function unstubAllEnvs(): void {
  for (const [name, original] of savedEnvs.entries()) {
    if (original === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = original;
    }
  }
  savedEnvs.clear();
}

export async function waitFor<T>(
  callback: () => T | Promise<T>,
  options: { timeout?: number; interval?: number } = {},
): Promise<T> {
  const timeout = options.timeout ?? 2_000;
  const interval = options.interval ?? 20;
  const deadline = Date.now() + timeout;
  let lastError: unknown;
  while (true) {
    try {
      return await callback();
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) throw lastError;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }
}
