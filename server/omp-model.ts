import path from "node:path";
import { z } from "zod";

// The slice of Paseo's config.json that overrides how its omp provider starts; a malformed part is ignored
const OmpOverrideSchema = z
  .object({
    agents: z.object({
      providers: z.object({
        omp: z.object({
          command: z.array(z.string().min(1)).min(1).optional().catch(undefined),
          env: z.record(z.string(), z.unknown()).optional().catch(undefined),
        }),
      }),
    }),
  })
  .transform(({ agents }) => agents.providers.omp);

/** How to start omp: `command` with `prefixArgs` before omp's own arguments, in `env` */
export interface OmpLaunch {
  command: string;
  prefixArgs: string[];
  env: NodeJS.ProcessEnv;
}

/** What `omp update --check` reported */
export type OmpCheck =
  | { kind: "current" }
  | { kind: "available"; version: string }
  /** Another program, such as a package manager or app, keeps this omp up to date */
  | { kind: "unsupported"; reason: string };

/**
 * Resolves omp the way Paseo's omp provider does, so the omp checked and updated is the one Paseo
 * runs: the `agents.providers.omp.command` override in Paseo's config (with its `env` over this
 * process's), else OMP_COMMAND, else the installer's location, else `omp` on PATH. The installer
 * location comes before PATH because a daemon started before the install keeps a stale PATH.
 */
export function resolveOmpLaunch(
  paseoConfig: unknown,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDirectory: string,
  fileExists: (filePath: string) => boolean,
): OmpLaunch {
  const override = OmpOverrideSchema.safeParse(paseoConfig).data;
  const overrideEnv = Object.entries(override?.env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  const env: NodeJS.ProcessEnv = { ...environment, ...Object.fromEntries(overrideEnv), NO_COLOR: "1" };
  if (override?.command) return { command: override.command[0], prefixArgs: override.command.slice(1), env };
  const fromEnvironment = environment.OMP_COMMAND?.trim();
  if (fromEnvironment) return { command: fromEnvironment, prefixArgs: [], env };
  const installed = installerPath(environment, platform, homeDirectory);
  if (installed !== null && fileExists(installed)) return { command: installed, prefixArgs: [], env };
  return { command: "omp", prefixArgs: [], env };
}

/** Where omp.sh's installer puts the binary: PI_INSTALL_DIR, else %LOCALAPPDATA%\omp or ~/.local/bin */
function installerPath(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform, homeDirectory: string): string | null {
  const configured = environment.PI_INSTALL_DIR?.trim();
  if (platform === "win32") {
    const directory = configured || (environment.LOCALAPPDATA ? path.win32.join(environment.LOCALAPPDATA, "omp") : null);
    return directory ? path.win32.join(directory, "omp.exe") : null;
  }
  return path.posix.join(configured || path.posix.join(homeDirectory, ".local", "bin"), "omp");
}

/**
 * The file a launch command runs: itself when it is a path (relative ones from `workingDirectory`),
 * else the first match on the environment's PATH, with PATHEXT's extensions on Windows as cmd.exe
 * adds them. Null when no such file exists.
 */
export function findExecutable(
  command: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  workingDirectory: string,
  fileExists: (filePath: string) => boolean,
): string | null {
  const paths = platform === "win32" ? path.win32 : path.posix;
  // Windows environment names ignore case, but a copied process.env does not
  const variable = (name: string) =>
    platform === "win32"
      ? Object.entries(environment).find(([key]) => key.toUpperCase() === name)?.[1]
      : environment[name];
  const names =
    platform === "win32" && paths.extname(command) === ""
      ? (variable("PATHEXT") || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter((extension) => extension !== "")
          .map((extension) => `${command}${extension.toLowerCase()}`)
      : [command];
  const directories =
    command.includes(paths.sep) || command.includes("/")
      ? [workingDirectory]
      : (variable("PATH") ?? "").split(paths.delimiter).filter((directory) => directory !== "");
  for (const directory of directories) {
    for (const name of names) {
      const candidate = paths.resolve(directory, name);
      if (fileExists(candidate)) return candidate;
    }
  }
  return null;
}

// eslint-disable-next-line no-control-regex
const ANSI_SEQUENCE = /\u001b\[[0-9;]*[A-Za-z]/g;
const VERSION = /\d+\.\d+\.\d+[0-9A-Za-z.+-]*/;

/** The version in `omp --version` output, such as `omp/18.18.0` */
export function parseOmpVersion(stdout: string): string {
  const version = stdout.replace(ANSI_SEQUENCE, "").match(VERSION)?.[0];
  if (!version) throw new Error(`omp --version printed no version: ${stdout.trim() || "nothing"}`);
  return version;
}

/** Reads the lines `omp update --check` prints; omp has no machine-readable output for it */
export function parseOmpCheck(stdout: string): OmpCheck {
  const lines = stdout
    .replace(ANSI_SEQUENCE, "")
    .split(/\r?\n/)
    .map((line) => line.trim());
  for (const line of lines) {
    const available = /^New version available: (\S+)/.exec(line);
    if (available) return { kind: "available", version: available[1] };
    if (/Already up to date$/.test(line)) return { kind: "current" };
    const managedBy = / is installed and kept up to date by (.+?); update it from /.exec(line);
    if (managedBy) return { kind: "unsupported", reason: `is kept up to date by ${managedBy[1]}` };
  }
  throw new Error(`omp update --check printed no result: ${lines.filter((line) => line !== "").at(-1) ?? "nothing"}`);
}
