export function pnpmCommand(options?: { entry?: string; platform?: string; node?: string }): {
  cmd: string;
  prefix: string[];
};
export function setup(
  pnpm: (args: string[], cwd: string, options?: { capture?: boolean }) => string,
  warn: (message: string) => void,
): void;
