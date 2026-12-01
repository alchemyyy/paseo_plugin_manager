import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitState, OperationKind } from "../shared/contracts.ts";
import type { OmpCheck } from "./omp-model.ts";
import type { InstalledPlugin, ManagedOutcome } from "./paseo-model.ts";
import { OMP_ENTRY_ID, PluginUpdater } from "./updater.ts";

interface FakeRepository {
  state: GitState;
  /** What `git diff --name-only` reports for the fast-forward */
  changed: string[];
  fastForwardError?: string;
}

interface FakeOmp {
  version: string;
  check: OmpCheck;
  /** The version `omp update` installs; unset leaves the version unchanged */
  updateTo?: string;
  updateError?: string;
}

function gitState(root: string, overrides: Partial<GitState> = {}): GitState {
  return {
    root,
    branch: "main",
    upstream: "origin/main",
    upstreamGone: false,
    head: "old",
    ahead: 0,
    behind: 0,
    changedFiles: 0,
    incoming: [],
    ...overrides,
  };
}

function plugin(id: string, path: string, overrides: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return {
    id,
    name: id.charAt(0).toUpperCase() + id.slice(1),
    path,
    enabled: true,
    status: "running",
    installation: { identity: { kind: "directory" } },
    ...overrides,
  };
}

interface FakeWatch {
  directory: string;
  recursive: boolean;
  onChange(filename: string | null): void;
  onError(): void;
  closed: boolean;
}

interface FakeTimer {
  callback(): void;
  delayMs: number;
  done: boolean;
}

const SETTLE_MS = 250;
const LONG_POLL_MS = 20_000;

/** An updater over fake git, Paseo CLI, npm, watchers, and timers that log what they were asked to do */
function harness(options: {
  plugins: InstalledPlugin[];
  repositories: Record<string, FakeRepository>;
  managed?: ManagedOutcome[];
  failingInstalls?: Set<string>;
  /** Unset: omp is not installed */
  omp?: FakeOmp;
  /** Fetches wait for it */
  fetchGate?: Promise<void>;
}) {
  const log: string[] = [];
  /** Commands that only read state: listing, locating, inspecting, and probing omp */
  const reads: string[] = [];
  const watches: FakeWatch[] = [];
  const timers: FakeTimer[] = [];
  const restarts: { args: string[]; operationState: string | undefined }[] = [];
  const { repositories } = options;
  const updater: PluginUpdater = new PluginUpdater({
    git: {
      async locate(directory) {
        reads.push(`locate ${directory}`);
        const root = Object.keys(repositories).find((candidate) => directory === candidate || directory.startsWith(`${candidate}/`));
        return root === undefined ? null : { root, gitDirectory: `${root}/.git`, commonDirectory: `${root}/.git` };
      },
      async inspect(root) {
        reads.push(`inspect ${root}`);
        return structuredClone(repositories[root].state);
      },
      async fetch(root) {
        log.push(`fetch ${root}`);
        await options.fetchGate;
      },
      async fastForward(root) {
        log.push(`merge ${root}`);
        const repository = repositories[root];
        if (repository.fastForwardError) throw new Error(repository.fastForwardError);
        repository.state = { ...repository.state, head: "new", behind: 0, incoming: [] };
      },
      async changedFiles(root) {
        return repositories[root].changed;
      },
    },
    paseo: {
      async listPlugins() {
        reads.push("ls");
        return options.plugins;
      },
      async reloadPlugin(pluginId) {
        log.push(`reload ${pluginId}`);
      },
      async checkManaged(pluginId) {
        log.push(`check-managed ${pluginId ?? "--all"}`);
        return options.managed ?? [];
      },
      async updateManaged(pluginId) {
        log.push(`update-managed ${pluginId}`);
        return [{ id: pluginId, outcome: "updated", current: null, latest: null, error: null, warning: null }];
      },
      startDetached(args) {
        log.push(`detached ${args.join(" ")}`);
        // state() builds its snapshot synchronously here: nothing is stale, so it does not re-list
        void updater.state().then(({ operations }) => restarts.push({ args, operationState: operations.at(-1)?.state }));
      },
    },
    omp: {
      async installed() {
        reads.push("omp --version");
        return options.omp ? { version: options.omp.version, path: "/bin/omp", executable: "/bin/omp" } : null;
      },
      async check() {
        log.push("omp check");
        return options.omp!.check;
      },
      async update() {
        log.push("omp update");
        const omp = options.omp!;
        if (omp.updateTo) omp.version = omp.updateTo;
        if (omp.updateError) throw new Error(omp.updateError);
      },
    },
    async installDependencies(pluginPath) {
      log.push(`npm ${pluginPath}`);
      if (options.failingInstalls?.has(pluginPath)) throw new Error("npm ci failed: EBUSY: resource busy or locked");
    },
    selfId: "manager",
    platform: "linux",
    paseoHome: "/home/.paseo",
    watch(directory, recursive, onChange, onError) {
      const watch: FakeWatch = { directory, recursive, onChange, onError, closed: false };
      watches.push(watch);
      return () => {
        watch.closed = true;
      };
    },
    schedule(callback, delayMs) {
      const timer: FakeTimer = { callback, delayMs, done: false };
      timers.push(timer);
      return () => {
        timer.done = true;
      };
    },
    now: () => 0,
  });
  const run = async (kind: OperationKind, pluginId: string | null) => {
    const operationId = updater.enqueue(kind, pluginId);
    await updater.whenIdle();
    const state = await updater.state();
    const operation = state.operations.find(({ id }) => id === operationId);
    assert.ok(operation);
    return { state, operation, entry: (id: string) => state.plugins.find((entry) => entry.id === id)! };
  };
  /** Work-tree and Paseo changes in order; fetches run in parallel, so they are left out */
  const actions = () => log.filter((line) => !line.startsWith("fetch "));
  /** A file event from every open watcher of `directory` */
  const emit = (directory: string, filename: string | null) => {
    for (const watch of watches) if (!watch.closed && watch.directory === directory) watch.onChange(filename);
  };
  /** Fires the pending timers of one delay, as if that much time passed */
  const elapse = (delayMs: number) => {
    for (const timer of timers.filter((candidate) => !candidate.done && candidate.delayMs === delayMs)) {
      timer.done = true;
      timer.callback();
    }
  };
  const openWatches = () =>
    watches
      .filter(({ closed }) => !closed)
      .map(({ directory, recursive }) => `${directory}${recursive ? " (recursive)" : ""}`)
      .sort();
  return { updater, log, reads, restarts, run, actions, emit, elapse, openWatches, watches };
}

test("Update all fast-forwards repositories behind upstream, reinstalls dependencies only where package files changed, and reloads only changed plugins", async () => {
  const { run, actions } = harness({
    plugins: [plugin("alpha", "/a"), plugin("beta", "/b"), plugin("gamma", "/c"), plugin("delta", "/d")],
    repositories: {
      "/a": { state: gitState("/a", { behind: 2 }), changed: ["package-lock.json", "client/view.tsx"] },
      "/b": { state: gitState("/b", { behind: 1 }), changed: ["server/index.ts"] },
      "/c": { state: gitState("/c"), changed: [] },
    },
  });
  const { operation, entry } = await run("update", null);
  assert.deepEqual(actions(), ["merge /a", "npm /a", "merge /b", "reload alpha", "reload beta"]);
  assert.equal(operation.summary, "Updated Alpha, Beta");
  assert.equal(operation.variant, "success");
  assert.equal(entry("alpha").updateAvailable, false);
  assert.equal(entry("delta").source, "folder");
});

test("Updating one plugin that is already up to date still reloads it, since update also installs it", async () => {
  const { run, actions } = harness({
    plugins: [plugin("gamma", "/c"), plugin("delta", "/d")],
    repositories: { "/c": { state: gitState("/c"), changed: [] } },
  });
  assert.equal((await run("update", "gamma")).operation.summary, "Gamma is up to date; reloaded it");
  assert.equal((await run("update", "delta")).operation.summary, "Delta is not in a Git repository; reloaded it");
  assert.deepEqual(actions(), ["reload gamma", "reload delta"]);
});

test("Updating one plugin reloads every plugin of its repository, installing only where package files changed", async () => {
  const { run, actions } = harness({
    plugins: [plugin("alpha", "/mono/alpha"), plugin("beta", "/mono/beta")],
    repositories: { "/mono": { state: gitState("/mono", { behind: 1 }), changed: ["alpha/package.json"] } },
  });
  const { operation } = await run("update", "alpha");
  assert.deepEqual(actions(), ["merge /mono", "npm /mono/alpha", "reload alpha", "reload beta"]);
  assert.equal(operation.summary, "Updated Alpha (1 commit)");
});

test("The plugin manager reloads itself last, from a detached process, once its operation is done", async () => {
  const { run, actions, restarts } = harness({
    plugins: [plugin("manager", "/m"), plugin("alpha", "/a")],
    repositories: {
      "/m": { state: gitState("/m", { behind: 1 }), changed: ["client/plugins-item.tsx"] },
      "/a": { state: gitState("/a", { behind: 1 }), changed: [] },
    },
  });
  const { operation } = await run("update", null);
  assert.deepEqual(actions(), ["merge /m", "merge /a", "reload alpha", "detached plugin reload manager"]);
  assert.deepEqual(restarts, [{ args: ["plugin", "reload", "manager"], operationState: "done" }]);
  assert.equal(operation.summary, "Updated Manager, Alpha");
});

test("A failed fast-forward reports git's reason and skips the reload", async () => {
  const { run, actions } = harness({
    plugins: [plugin("alpha", "/a")],
    repositories: {
      "/a": {
        state: gitState("/a", { behind: 2, ahead: 1 }),
        changed: [],
        fastForwardError: "git merge failed: fatal: Not possible to fast-forward, aborting.",
      },
    },
  });
  const { operation, entry } = await run("update", "alpha");
  assert.deepEqual(actions(), ["merge /a"]);
  assert.equal(operation.variant, "error");
  assert.equal(operation.summary, "Could not update Alpha: git merge failed: fatal: Not possible to fast-forward, aborting.");
  assert.match(entry("alpha").problem ?? "", /Not possible to fast-forward/);
  assert.equal(entry("alpha").updateAvailable, true);
});

test("A failed dependency install leaves the plugin unreloaded and is retried before its next reload", async () => {
  const failingInstalls = new Set(["/a"]);
  const { run, actions } = harness({
    plugins: [plugin("alpha", "/a")],
    repositories: { "/a": { state: gitState("/a", { behind: 1 }), changed: ["package.json"] } },
    failingInstalls,
  });
  const first = await run("update", "alpha");
  assert.deepEqual(actions(), ["merge /a", "npm /a"]);
  assert.equal(first.operation.variant, "error");
  assert.match(first.entry("alpha").problem ?? "", /Paseo keeps running the previous version: npm ci failed/);

  failingInstalls.clear();
  const second = await run("update", "alpha");
  assert.deepEqual(actions(), ["merge /a", "npm /a", "npm /a", "reload alpha"]);
  assert.equal(second.entry("alpha").problem, null);
});

test("Check fetches tracked repositories and reports updates without touching work trees", async () => {
  const { run, log, actions } = harness({
    plugins: [plugin("alpha", "/a"), plugin("gamma", "/c"), plugin("epsilon", "/e")],
    repositories: {
      "/a": { state: gitState("/a", { behind: 3, incoming: [{ hash: "abc1234", subject: "Fix" }] }), changed: [] },
      "/c": { state: gitState("/c"), changed: [] },
      "/e": { state: gitState("/e", { upstream: null }), changed: [] },
    },
  });
  const { operation, entry } = await run("check", null);
  assert.deepEqual(log.filter((line) => line.startsWith("fetch ")).sort(), ["fetch /a", "fetch /c"]);
  assert.deepEqual(actions(), []);
  assert.equal(operation.summary, "1 plugin update available: Alpha");
  assert.equal(entry("alpha").updateAvailable, true);
  assert.equal(entry("alpha").checkedAt, 0);
  assert.equal(entry("epsilon").updateAvailable, false);
});

test("Paseo-managed installs update through paseo plugin update, which restarts them itself", async () => {
  const { run, actions } = harness({
    plugins: [plugin("remote", "/home/.paseo/plugins/remote", { installation: { identity: { kind: "git" } } })],
    repositories: {},
    managed: [{ id: "remote", outcome: "update", current: "aaa", latest: "bbb", error: null, warning: null }],
  });
  const { operation, entry } = await run("update", null);
  assert.deepEqual(actions(), ["check-managed remote", "update-managed remote"]);
  assert.equal(operation.summary, "Updated Remote");
  assert.equal(entry("remote").updateAvailable, false);
  assert.deepEqual(entry("remote").managed, { current: "bbb", latest: "bbb" });
});

test("omp is listed only while it is installed", async () => {
  const without = harness({ plugins: [plugin("gamma", "/c")], repositories: { "/c": { state: gitState("/c"), changed: [] } } });
  assert.deepEqual((await without.run("check", null)).state.plugins.map(({ id }) => id), ["gamma"]);

  const omp: FakeOmp = { version: "18.18.0", check: { kind: "current" } };
  const listed = harness({ plugins: [plugin("gamma", "/c")], repositories: { "/c": { state: gitState("/c"), changed: [] } }, omp });
  const { state, entry } = await listed.run("check", null);
  assert.deepEqual(state.plugins.map(({ id }) => id).sort(), [OMP_ENTRY_ID, "gamma"].sort());
  assert.equal(entry(OMP_ENTRY_ID).source, "omp");
  assert.equal(entry(OMP_ENTRY_ID).checkedAt, 0);
  assert.deepEqual(entry(OMP_ENTRY_ID).managed, { current: "18.18.0", latest: "18.18.0" });
});

test("Checking finds a newer omp; Update all installs it and reports the version omp then runs", async () => {
  const omp: FakeOmp = { version: "18.18.0", check: { kind: "available", version: "18.19.0" }, updateTo: "18.19.0" };
  const { run, actions } = harness({ plugins: [], repositories: {}, omp });
  const checked = await run("check", null);
  assert.equal(checked.operation.summary, "1 plugin update available: Oh My Pi");
  assert.equal(checked.entry(OMP_ENTRY_ID).updateAvailable, true);
  assert.deepEqual(checked.entry(OMP_ENTRY_ID).managed, { current: "18.18.0", latest: "18.19.0" });
  assert.equal((await run("check", OMP_ENTRY_ID)).operation.summary, "Oh My Pi: 18.19.0 available");

  const updated = await run("update", OMP_ENTRY_ID);
  assert.deepEqual(actions(), ["omp check", "omp check", "omp check", "omp update"]);
  assert.equal(updated.operation.summary, "Updated Oh My Pi to 18.19.0");
  assert.equal(updated.entry(OMP_ENTRY_ID).updateAvailable, false);
});

test("Updating an omp that is up to date or kept up to date elsewhere runs no omp update", async () => {
  const omp: FakeOmp = { version: "18.18.0", check: { kind: "current" } };
  const { run, actions } = harness({ plugins: [], repositories: {}, omp });
  assert.equal((await run("update", OMP_ENTRY_ID)).operation.summary, "Oh My Pi is up to date");

  omp.check = { kind: "unsupported", reason: "is kept up to date by Homebrew" };
  const { operation, entry } = await run("update", null);
  assert.deepEqual(actions(), ["omp check", "omp check"]);
  assert.equal(operation.summary, "All plugins are up to date");
  assert.equal(entry(OMP_ENTRY_ID).note, "is kept up to date by Homebrew");
  assert.equal(entry(OMP_ENTRY_ID).problem, null);
});

test("The version omp reports after omp update decides success, whatever omp update's exit code", async () => {
  const omp: FakeOmp = {
    version: "18.18.0",
    check: { kind: "available", version: "18.19.0" },
    updateTo: "18.19.0",
    updateError: "omp update failed: exit code 1",
  };
  const { run } = harness({ plugins: [], repositories: {}, omp });
  assert.equal((await run("update", OMP_ENTRY_ID)).operation.summary, "Updated Oh My Pi to 18.19.0");

  omp.check = { kind: "available", version: "18.20.0" };
  omp.updateTo = undefined;
  const failed = await run("update", OMP_ENTRY_ID);
  assert.equal(failed.operation.variant, "error");
  assert.equal(failed.operation.summary, "Could not update Oh My Pi: omp update failed: exit code 1");
  assert.equal(failed.entry(OMP_ENTRY_ID).updateAvailable, true);

  omp.updateError = undefined;
  const unchanged = await run("update", OMP_ENTRY_ID);
  assert.equal(unchanged.operation.summary, "Could not update Oh My Pi: omp update finished, but omp still reports 18.19.0");
});

/** Two git plugins and omp, read once */
async function loaded() {
  const plugins = [plugin("alpha", "/a"), plugin("beta", "/b")];
  const omp: FakeOmp = { version: "18.18.0", check: { kind: "current" } };
  const h = harness({
    plugins,
    repositories: {
      "/a": { state: gitState("/a"), changed: [] },
      "/b": { state: gitState("/b", { branch: "dev", upstream: "upstream/dev" }), changed: [] },
    },
    omp,
  });
  await h.updater.state();
  assert.deepEqual([...h.reads].sort(), ["inspect /a", "inspect /b", "locate /a", "locate /b", "ls", "omp --version"]);
  h.reads.length = 0;
  return { ...h, plugins, omp };
}

test("After the first read, state reads run no commands until a watcher reports what defines the list changing", async () => {
  const { updater, reads, emit, openWatches } = await loaded();
  assert.deepEqual(openWatches(), [
    "/a/.git",
    "/a/.git/refs (recursive)",
    "/b/.git",
    "/b/.git/refs (recursive)",
    "/bin",
    "/home/.paseo",
    "/home/.paseo/plugins",
  ]);
  await updater.state();
  // Noise: logs, fetch results, objects, locks, other branches, and omp's neighbors
  emit("/home/.paseo", "daemon.log");
  emit("/home/.paseo", "config.json.tmp-123");
  emit("/home/.paseo/plugins", "remote");
  emit("/a/.git", "FETCH_HEAD");
  emit("/a/.git", "index.lock");
  emit("/a/.git", "objects");
  emit("/a/.git/refs", "heads/other");
  emit("/a/.git/refs", "heads/main.lock");
  emit("/b/.git/refs", "remotes/origin/dev");
  emit("/bin", "omp-installer.log");
  await updater.state();
  assert.deepEqual(reads, []);
});

test("A config change re-lists everything; a repository change re-inspects only it; an omp change re-probes only omp", async () => {
  const { updater, reads, emit, omp } = await loaded();
  emit("/home/.paseo", "config.json");
  await updater.state();
  assert.deepEqual([...reads].sort(), ["inspect /a", "inspect /b", "locate /a", "locate /b", "ls", "omp --version"]);

  reads.length = 0;
  emit("/home/.paseo/plugins", "sources.json");
  await updater.state();
  assert.ok(reads.includes("ls"));

  reads.length = 0;
  emit("/a/.git", "HEAD");
  emit("/a/.git", "index");
  await updater.state();
  assert.deepEqual(reads, ["inspect /a"]);

  reads.length = 0;
  emit("/b/.git/refs", "remotes/upstream/dev");
  await updater.state();
  assert.deepEqual(reads, ["inspect /b"]);

  reads.length = 0;
  emit("/a/.git", "packed-refs");
  emit("/b/.git/refs", "heads\\dev");
  await updater.state();
  assert.deepEqual([...reads].sort(), ["inspect /a", "inspect /b"]);

  reads.length = 0;
  omp.version = "18.19.0";
  emit("/bin", "omp");
  const state = await updater.state();
  assert.deepEqual(reads, ["omp --version"]);
  assert.deepEqual(state.plugins.find(({ id }) => id === OMP_ENTRY_ID)?.managed, { current: "18.19.0", latest: "18.19.0" });
});

test("Repository watchers follow the list: removed plugins' repositories stop being watched, kept ones are not rebuilt", async () => {
  const { updater, emit, plugins, watches, openWatches } = await loaded();
  const alphaWatches = watches.filter(({ directory }) => directory.startsWith("/a/"));
  plugins.pop();
  emit("/home/.paseo", "config.json");
  await updater.state();
  assert.deepEqual(openWatches(), ["/a/.git", "/a/.git/refs (recursive)", "/bin", "/home/.paseo", "/home/.paseo/plugins"]);
  assert.ok(alphaWatches.every(({ closed }) => !closed));

  // A watcher that stops (its repository deleted) re-lists, which watches again
  const [refs] = watches.filter(({ directory, closed }) => directory === "/a/.git/refs" && !closed);
  refs.onError();
  assert.deepEqual(openWatches(), ["/bin", "/home/.paseo", "/home/.paseo/plugins"]);
  await updater.state();
  assert.deepEqual(openWatches(), ["/a/.git", "/a/.git/refs (recursive)", "/bin", "/home/.paseo", "/home/.paseo/plugins"]);

  updater.dispose();
  assert.deepEqual(openWatches(), []);
});

test("The change version moves once per burst of changes; a long-poll answers on change, or with the same version on timeout", async () => {
  const { updater, emit, elapse } = await loaded();
  const { version } = await updater.changes(null);

  const timedOut = updater.changes(version);
  elapse(LONG_POLL_MS);
  assert.deepEqual(await timedOut, { version });

  const woken = updater.changes(version);
  emit("/a/.git", "HEAD");
  emit("/a/.git", "index");
  emit("/bin", "omp");
  elapse(SETTLE_MS);
  assert.deepEqual(await woken, { version: version + 1 });
  // Ignored events move nothing
  emit("/a/.git", "FETCH_HEAD");
  elapse(SETTLE_MS);
  assert.deepEqual(await updater.changes(null), { version: version + 1 });

  const disposed = updater.changes(version + 1);
  updater.dispose();
  assert.deepEqual(await disposed, { version: version + 1 });
});

test("An operation's progress moves the change version while it runs, without re-reading anything", async () => {
  const gate = Promise.withResolvers<void>();
  const h = harness({
    plugins: [plugin("alpha", "/a")],
    repositories: { "/a": { state: gitState("/a", { behind: 1 }), changed: [] } },
    fetchGate: gate.promise,
  });
  await h.updater.state();
  const { version } = await h.updater.changes(null);

  const operationId = h.updater.enqueue("check", "alpha");
  // Let the operation list and start fetching
  await new Promise((resolve) => setImmediate(resolve));
  h.elapse(SETTLE_MS);
  const running = await h.updater.changes(version);
  assert.ok(running.version > version);
  const midway = await h.updater.state();
  assert.equal(midway.operations.find(({ id }) => id === operationId)?.state, "running");
  assert.equal(midway.plugins[0].activity, "checking");

  gate.resolve();
  await h.updater.whenIdle();
  h.elapse(SETTLE_MS);
  const finished = await h.updater.changes(running.version);
  assert.ok(finished.version > running.version);
  h.reads.length = 0;
  const done = await h.updater.state();
  assert.deepEqual(h.reads, []);
  assert.equal(done.operations.find(({ id }) => id === operationId)?.summary, "Alpha: 1 new commit available");
  assert.equal(done.plugins[0].activity, null);
});
