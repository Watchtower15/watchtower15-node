#!/usr/bin/env node
import { runCli } from './run.js';

const proc = (
  globalThis as unknown as {
    process: {
      argv: string[];
      env: Record<string, string | undefined>;
      exitCode?: number;
      stdout: { write(t: string): void };
      stderr: { write(t: string): void };
    };
  }
).process;

void runCli(proc.argv.slice(2), proc.env, {
  out: (text) => void proc.stdout.write(text),
  err: (text) => void proc.stderr.write(text),
}).then((code) => {
  proc.exitCode = code;
});
