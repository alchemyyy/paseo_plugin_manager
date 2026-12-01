import assert from "node:assert/strict";
import { test } from "node:test";
import { findExecutable, parseOmpCheck, parseOmpVersion, resolveOmpLaunch } from "./omp-model.ts";

const noFiles = () => false;

test("omp starts as Paseo's provider does: config override, then OMP_COMMAND, then the installer's folder, then PATH", () => {
  const config = { agents: { providers: { omp: { command: ["D:\\omp.exe", "--profile", "work"], env: { OMP_PROFILE: "work", BAD: 1 } } } } };
  const overridden = resolveOmpLaunch(config, { OMP_COMMAND: "ignored", PATH: "x" }, "win32", "C:\\Users\\me", noFiles);
  assert.equal(overridden.command, "D:\\omp.exe");
  assert.deepEqual(overridden.prefixArgs, ["--profile", "work"]);
  assert.equal(overridden.env.OMP_PROFILE, "work");
  assert.equal(overridden.env.BAD, undefined);
  assert.equal(overridden.env.PATH, "x");

  assert.equal(resolveOmpLaunch(null, { OMP_COMMAND: "E:\\omp.exe" }, "win32", "C:\\Users\\me", noFiles).command, "E:\\omp.exe");
  const exists = () => true;
  assert.equal(resolveOmpLaunch(null, { LOCALAPPDATA: "C:\\Local" }, "win32", "C:\\Users\\me", exists).command, "C:\\Local\\omp\\omp.exe");
  assert.equal(resolveOmpLaunch(null, { PI_INSTALL_DIR: "D:\\tools" }, "win32", "C:\\Users\\me", exists).command, "D:\\tools\\omp.exe");
  assert.equal(resolveOmpLaunch(null, {}, "linux", "/home/me", exists).command, "/home/me/.local/bin/omp");
  assert.equal(resolveOmpLaunch(null, {}, "linux", "/home/me", noFiles).command, "omp");
  // A malformed override is ignored rather than breaking the lookup
  assert.equal(resolveOmpLaunch({ agents: { providers: { omp: { command: [""] } } } }, {}, "linux", "/home/me", noFiles).command, "omp");
});

test("omp update --check output maps to current, available, or kept up to date elsewhere", () => {
  assert.deepEqual(parseOmpCheck("Current version: 18.18.0\nCurrent channel: canary\n✔ Already up to date\n"), { kind: "current" });
  assert.deepEqual(parseOmpCheck("Current version: 18.18.0\r\n\u001b[36mNew version available: 18.19.0\u001b[39m\r\n"), {
    kind: "available",
    version: "18.19.0",
  });
  assert.deepEqual(
    parseOmpCheck("/opt/homebrew/bin/omp is installed and kept up to date by Homebrew; update it from Homebrew.\n"),
    { kind: "unsupported", reason: "is kept up to date by Homebrew" },
  );
  assert.throws(() => parseOmpCheck("Current version: 18.18.0\n"), /printed no result: Current version: 18.18.0/);
});

test("The version is read from omp --version", () => {
  assert.equal(parseOmpVersion("omp/18.18.0\n"), "18.18.0");
  assert.equal(parseOmpVersion("omp/18.19.0-canary.3\n"), "18.19.0-canary.3");
  assert.throws(() => parseOmpVersion(""), /printed no version/);
});

test("The omp executable is the command itself when it is a path, else the first match on PATH", () => {
  const files = new Set(["C:\\Tools\\omp.cmd", "C:\\Bin\\omp.exe", "/usr/local/bin/omp"]);
  const exists = (filePath: string) => files.has(filePath);
  assert.equal(findExecutable("C:\\Bin\\omp.exe", {}, "win32", "C:\\Users\\me", exists), "C:\\Bin\\omp.exe");
  assert.equal(
    findExecutable("omp", { Path: "C:\\Missing;C:\\Bin;C:\\Tools", PATHEXT: ".COM;.EXE;.CMD" }, "win32", "C:\\Users\\me", exists),
    "C:\\Bin\\omp.exe",
  );
  assert.equal(findExecutable("omp", { PATH: "C:\\Tools" }, "win32", "C:\\Users\\me", exists), "C:\\Tools\\omp.cmd");
  assert.equal(findExecutable("omp", { PATH: "/usr/bin:/usr/local/bin" }, "linux", "/home/me", exists), "/usr/local/bin/omp");
  assert.equal(findExecutable("omp", { PATH: "/usr/bin" }, "linux", "/home/me", exists), null);
});
