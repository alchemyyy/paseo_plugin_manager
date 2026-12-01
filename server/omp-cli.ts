import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { CommandError, runCommand } from "./command";
import { findExecutable, type OmpLaunch, parseOmpCheck, parseOmpVersion, resolveOmpLaunch } from "./omp-model";
import { paseoHomeDirectory } from "./paseo-cli";
import type { OmpTool } from "./updater";

const VERSION_TIMEOUT_MS = 20_000;
const CHECK_TIMEOUT_MS = 120_000;
// Downloads the release binary or runs the package manager that installed omp
const UPDATE_TIMEOUT_MS = 600_000;

/** omp, resolved again for every command so a changed Paseo provider override applies */
export function createOmpCli(): OmpTool {
  const run = (launch: OmpLaunch, args: string[], timeoutMs: number) =>
    runCommand(launch.command, [...launch.prefixArgs, ...args], {
      label: `omp ${args.join(" ")}`,
      // A project's .omp settings must not change which channel or install is checked
      cwd: homedir(),
      env: launch.env,
      timeoutMs,
    });

  return {
    async installed() {
      const launch = loadOmpLaunch();
      try {
        const version = parseOmpVersion(await run(launch, ["--version"], VERSION_TIMEOUT_MS));
        const executable = findExecutable(launch.command, launch.env, process.platform, homedir(), existsSync);
        return { version, path: launch.command, executable };
      } catch {
        return null;
      }
    },

    async check() {
      const launch = loadOmpLaunch();
      let stdout: string;
      try {
        stdout = await run(launch, ["update", "--check"], CHECK_TIMEOUT_MS);
      } catch (error) {
        // Some omp releases exit 1 after printing a complete result
        if (!(error instanceof CommandError)) throw error;
        try {
          return parseOmpCheck(error.stdout);
        } catch {
          throw error;
        }
      }
      return parseOmpCheck(stdout);
    },

    async update() {
      await run(loadOmpLaunch(), ["update"], UPDATE_TIMEOUT_MS);
    },
  };
}

/** Paseo's config.json, which may override how omp starts */
function loadOmpLaunch(): OmpLaunch {
  let paseoConfig: unknown = null;
  try {
    paseoConfig = JSON.parse(readFileSync(path.join(paseoHomeDirectory(), "config.json"), "utf8"));
  } catch {
    // A missing or unreadable config means Paseo uses its defaults
  }
  return resolveOmpLaunch(paseoConfig, process.env, process.platform, homedir(), existsSync);
}
