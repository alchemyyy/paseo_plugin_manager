import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  Activity,
  GitState,
  Operation,
  OperationKind,
  PluginEntry,
  PluginSource,
  PluginsState,
} from "../shared/contracts";
// NOTE: explicit extensions so `node --test` can load this module directly
import { dependencyFilesChanged, directoryKey, isWatchedRef, SHARED_GIT_FILES, WORKTREE_GIT_FILES } from "./git-model.ts";
import { type InstalledPlugin, isManagedInstall, type ManagedOutcome } from "./paseo-model.ts";
import type { OmpCheck } from "./omp-model.ts";
import { firstLine, type Outcome, type PluginOutcome, summarize } from "./summary.ts";

/** Where a work tree's Git metadata lives */
export interface GitLocation {
  /** The work tree's top-level directory */
  root: string;
  /** Its git directory, with HEAD and the index; inside the common directory for a linked worktree */
  gitDirectory: string;
  /** The repository's shared git directory, with refs, packed-refs, and config */
  commonDirectory: string;
}

export interface GitTool {
  /** Where the folder's work tree and Git metadata are, or null when the folder is not inside a Git work tree */
  locate(directory: string): Promise<GitLocation | null>;
  /** Local state only: ahead and behind compare against the upstream ref as of the last fetch */
  inspect(root: string): Promise<GitState>;
  fetch(root: string): Promise<void>;
  /** Moves the branch to its upstream; refuses to merge, and never discards local changes */
  fastForward(root: string): Promise<void>;
  /** Paths changed between two commits, relative to the work tree root */
  changedFiles(root: string, from: string, to: string): Promise<string[]>;
}

export interface PaseoTool {
  listPlugins(): Promise<InstalledPlugin[]>;
  reloadPlugin(pluginId: string): Promise<void>;
  /** `paseo plugin update <id> --check`, or every plugin with null */
  checkManaged(pluginId: string | null): Promise<ManagedOutcome[]>;
  /** `paseo plugin update <id> --yes`, which also restarts the plugin */
  updateManaged(pluginId: string): Promise<ManagedOutcome[]>;
  /** Runs a CLI command in a process that outlives this one, since the command restarts it */
  startDetached(args: string[]): void;
}

export interface OmpInstall {
  version: string;
  /** The command that starts it */
  path: string;
  /** The executable file that command runs, watched for updates made elsewhere; null when it was not found */
  executable: string | null;
}

export interface OmpTool {
  /** `omp --version`; null when omp cannot be started, which also means it is not listed */
  installed(): Promise<OmpInstall | null>;
  /** `omp update --check` */
  check(): Promise<OmpCheck>;
  /** `omp update` */
  update(): Promise<void>;
}

export interface UpdaterDependencies {
  git: GitTool;
  paseo: PaseoTool;
  omp: OmpTool;
  /** `npm ci` (or `npm install`) in a plugin folder */
  installDependencies(pluginPath: string): Promise<void>;
  /** This plugin's id: reloading it ends this process, so that happens last and detached */
  selfId: string;
  platform: NodeJS.Platform;
  /** Paseo's data directory (PASEO_HOME), with config.json and plugins/sources.json */
  paseoHome: string;
  /**
   * Watches a directory and returns the close. `onChange` gets the changed path relative to the
   * directory, null when the platform does not say; `onError` reports a watcher that stopped, such
   * as one on a deleted directory. Throws when the directory cannot be watched.
   */
  watch(directory: string, recursive: boolean, onChange: (filename: string | null) => void, onError: () => void): () => void;
  /** Runs `callback` once after `delayMs`; returns the cancel */
  schedule(callback: () => void, delayMs: number): () => void;
  now(): number;
}

const CONCURRENCY = 4;
const KEPT_FINISHED_OPERATIONS = 20;
const STARTUP_CHECK_DELAY_MS = 20_000;
const AUTO_CHECK_INTERVAL_MS = 30 * 60_000;
/** A long-poll answers within this, under the 30-second plugin RPC timeout */
const LONG_POLL_MS = 20_000;
/** A burst of changes (a checkout, a fetch, an operation's progress) wakes long-polls once */
const SETTLE_MS = 250;
const NOT_IN_GIT = "is not in a Git repository";
/** Files in PASEO_HOME and its plugins folder that hold the installed plugins; the plugins folder may appear later */
const CONFIG_FILES: ReadonlySet<string> = new Set(["config.json", "plugins"]);
const SOURCES_FILES: ReadonlySet<string> = new Set(["sources.json"]);
/** Watch group id prefix of a repository, followed by its key */
const REPOSITORY_GROUP = "repo:";
/** omp's entry id; the `@` keeps it apart from Paseo plugin ids, which are lowercase letters, digits, and dashes */
export const OMP_ENTRY_ID = "@omp";

interface LocatedPlugin {
  plugin: InstalledPlugin;
  source: PluginSource;
  /** Where the Git metadata of a git plugin is */
  location: GitLocation | null;
  /** `location.root` as a map key */
  repoKey: string | null;
  /** Why Git could not inspect the plugin's folder */
  locateError: string | null;
}

/** Watchers that stand or fall together */
interface WatchGroup {
  /** What the watchers were built for; a different one rebuilds them */
  signature: string;
  closers: (() => void)[];
}

interface RunResult {
  outcomes: Map<string, Outcome>;
  /** CLI arguments that restart this plugin, run once the operation is final */
  restartSelf: string[] | null;
}

/**
 * Lists installed plugins and runs checks and updates one operation at a time, in the background:
 * plugin RPCs time out after 30 seconds, while fetches, npm installs, and reloads can take longer.
 * The listed state is cached and read again only where a watcher saw what defines it change:
 * Paseo's plugin config, a plugin repository's Git metadata, or the omp executable. Clients
 * long-poll `changes()` and read `state()` again whenever its version moves, which also follows
 * an operation's progress.
 */
export class PluginUpdater {
  private readonly deps: UpdaterDependencies;
  private located: LocatedPlugin[] = [];
  private listError: string | null = null;
  private readonly gitStates = new Map<string, GitState>();
  /** Repository key → why its local state could not be read */
  private readonly gitErrors = new Map<string, string>();
  /** Repository key → last successful fetch */
  private readonly fetchedAt = new Map<string, number>();
  private readonly managed = new Map<string, ManagedOutcome>();
  private readonly managedCheckedAt = new Map<string, number>();
  private readonly activity = new ObservedMap<string, Activity>(() => this.changed());
  private readonly problems = new ObservedMap<string, string>(() => this.changed());
  /** Plugins whose dependency install failed; retried before their next reload */
  private readonly pendingInstall = new Set<string>();
  /** omp, listed as one more entry while it is installed */
  private ompInstall: OmpInstall | null = null;
  /** The version the last omp check offered, kept until omp reports it */
  private ompLatest: string | null = null;
  private ompCheckedAt: number | null = null;
  /** Why omp updates itself elsewhere, from the last check */
  private ompNote: string | null = null;
  private operations: Operation[] = [];
  private queue: Promise<void> = Promise.resolve();
  private refreshing: Promise<void> | null = null;
  /** Nothing is listed until the first state read */
  private listStale = true;
  /** Repository keys whose Git metadata changed since they were inspected */
  private readonly staleRepositories = new Set<string>();
  private ompStale = false;
  /** Moves whenever something a client shows may have changed */
  private version: number;
  private cancelSettle: (() => void) | null = null;
  private readonly waiters = new Set<() => void>();
  /** "config", "sources", "omp", or "repo:" and a repository key */
  private readonly watchGroups = new Map<string, WatchGroup>();
  private disposed = false;

  constructor(deps: UpdaterDependencies) {
    this.deps = deps;
    // Starts from the clock so a restarted plugin never repeats a version a client holds
    this.version = deps.now();
  }

  /** Plugins and operations; when idle, first reads again whatever changed since the last read */
  async state(): Promise<PluginsState> {
    const idle = this.operations.every((operation) => operation.state === "done");
    if (idle && (this.refreshing !== null || this.listStale || this.staleRepositories.size > 0 || this.ompStale)) {
      this.refreshing ??= this.refreshStale().finally(() => {
        this.refreshing = null;
      });
      await this.refreshing;
    }
    const plugins = this.located
      .map((located) => this.entry(located))
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
    return { plugins, operations: this.operations.map((operation) => ({ ...operation })), error: this.listError };
  }

  /**
   * Long-poll: answers as soon as the change version differs from `version` (at once for null),
   * or with the same version after LONG_POLL_MS
   */
  async changes(version: number | null): Promise<{ version: number }> {
    if (version === this.version && !this.disposed) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const wake = () => {
        this.waiters.delete(wake);
        cancelTimeout();
        resolve();
      };
      const cancelTimeout = this.deps.schedule(wake, LONG_POLL_MS);
      this.waiters.add(wake);
      await promise;
    }
    return { version: this.version };
  }

  /** Closes every watcher and answers pending long-polls */
  dispose(): void {
    this.disposed = true;
    for (const group of this.watchGroups.values()) closeGroup(group);
    this.watchGroups.clear();
    this.cancelSettle?.();
    this.cancelSettle = null;
    for (const wake of [...this.waiters]) wake();
  }

  /** Queues a check or update of one plugin, or every plugin with null; an identical pending one is reused */
  enqueue(kind: OperationKind, pluginId: string | null): string {
    const pending = this.operations.find(
      (operation) => operation.state !== "done" && operation.kind === kind && operation.pluginId === pluginId,
    );
    if (pending) return pending.id;
    const operation: Operation = { id: randomUUID(), kind, pluginId, state: "queued", summary: null, variant: null };
    this.operations.push(operation);
    this.queue = this.queue.then(() => this.run(operation));
    this.changed();
    return operation.id;
  }

  /** Resolves when every queued operation has finished */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  /** Checks every plugin shortly after startup, then periodically; returns the cleanup */
  startAutoCheck(): () => void {
    const check = () => {
      this.enqueue("check", null);
    };
    const first = setTimeout(check, STARTUP_CHECK_DELAY_MS);
    const interval = setInterval(check, AUTO_CHECK_INTERVAL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(interval);
    };
  }

  private async run(operation: Operation): Promise<void> {
    operation.state = "running";
    this.changed();
    let targets: LocatedPlugin[] = [];
    let restartSelf: string[] | null = null;
    try {
      // A state read may still be listing; this operation lists again right after
      await this.refreshing;
      await this.loadList();
      if (this.listError !== null) throw new Error(`Could not list plugins: ${this.listError}`);
      targets =
        operation.pluginId === null
          ? this.located
          : this.located.filter(({ plugin }) => plugin.id === operation.pluginId);
      if (targets.length === 0) {
        throw new Error(operation.pluginId === null ? "No plugins are installed" : `${operation.pluginId} is not installed`);
      }
      for (const { plugin } of targets) {
        this.activity.set(plugin.id, operation.kind === "check" ? "checking" : "updating");
        this.problems.delete(plugin.id);
      }
      const single = operation.pluginId !== null;
      const result = operation.kind === "check" ? await this.check(targets) : await this.update(targets, single);
      restartSelf = result.restartSelf;
      const outcomes = targets.flatMap(({ plugin }): PluginOutcome[] => {
        const outcome = result.outcomes.get(plugin.id);
        return outcome ? [{ name: displayName(plugin), self: plugin.id === this.deps.selfId, outcome }] : [];
      });
      const summary = summarize(operation.kind, single, outcomes);
      operation.summary = summary.message;
      operation.variant = summary.variant;
    } catch (error) {
      operation.summary = firstLine(describe(error));
      operation.variant = "error";
    } finally {
      for (const { plugin } of targets) this.activity.delete(plugin.id);
      operation.state = "done";
      const finished = this.operations.filter(({ state }) => state === "done");
      const dropped = new Set(finished.slice(0, Math.max(0, finished.length - KEPT_FINISHED_OPERATIONS)));
      this.operations = this.operations.filter((kept) => !dropped.has(kept));
      this.changed();
    }
    // The summary is final before the restart ends this process
    if (restartSelf) this.deps.paseo.startDetached(restartSelf);
  }

  private async check(targets: LocatedPlugin[]): Promise<RunResult> {
    const outcomes = new Map<string, Outcome>();
    // Folders have nothing to fetch, so they settle at once
    for (const target of targets.filter(({ source }) => source === "folder")) {
      this.setOutcome(
        target,
        outcomes,
        target.locateError === null ? { kind: "untracked", reason: NOT_IN_GIT } : { kind: "failed", reason: target.locateError },
      );
      this.activity.delete(target.plugin.id);
    }
    await mapLimit([...groupByRepository(targets)], CONCURRENCY, async ([key, members]) => {
      try {
        const outcome = gitOutcome(await this.refreshRepository(members[0].location!.root, key, true));
        for (const member of members) this.setOutcome(member, outcomes, outcome);
      } catch (error) {
        for (const member of members) this.setOutcome(member, outcomes, { kind: "failed", reason: describe(error) });
      } finally {
        for (const { plugin } of members) this.activity.delete(plugin.id);
      }
    });
    await this.checkManaged(
      targets.filter(({ source }) => source === "managed"),
      outcomes,
    );
    for (const target of targets.filter(({ source }) => source === "omp")) {
      try {
        this.setOutcome(target, outcomes, ompOutcome(await this.checkOmp()));
      } catch (error) {
        this.setOutcome(target, outcomes, { kind: "failed", reason: describe(error) });
      } finally {
        this.activity.delete(target.plugin.id);
      }
    }
    return { outcomes, restartSelf: null };
  }

  private async update(targets: LocatedPlugin[], single: boolean): Promise<RunResult> {
    const outcomes = new Map<string, Outcome>();
    const reloads: LocatedPlugin[] = [];
    const queueReload = (target: LocatedPlugin) => {
      if (!reloads.includes(target)) reloads.push(target);
    };
    let restartSelf: string[] | null = null;

    for (const target of targets.filter(({ source }) => source === "folder")) {
      if (target.locateError !== null) {
        this.setOutcome(target, outcomes, { kind: "failed", reason: target.locateError });
      } else if (!single) {
        outcomes.set(target.plugin.id, { kind: "untracked", reason: NOT_IN_GIT });
      } else if (!this.pendingInstall.has(target.plugin.id) || (await this.install(target, outcomes))) {
        // Updating one plugin also installs it: Paseo re-reads it from disk
        queueReload(target);
        outcomes.set(target.plugin.id, { kind: "reloaded", note: NOT_IN_GIT });
        continue;
      }
      this.activity.delete(target.plugin.id);
    }

    // Fetch every repository first, in parallel
    const repositories = [...groupByRepository(targets)];
    const fetched = new Map<string, GitState | Error>();
    await mapLimit(repositories, CONCURRENCY, async ([key, members]) => {
      try {
        fetched.set(key, await this.refreshRepository(members[0].location!.root, key, true));
      } catch (error) {
        fetched.set(key, error instanceof Error ? error : new Error(String(error)));
      }
    });

    // Then fast-forward one at a time: dependency installs and reloads are heavy
    for (const [key, members] of repositories) {
      const root = members[0].location!.root;
      const state = fetched.get(key)!;
      if (state instanceof Error) {
        for (const member of members) {
          this.setOutcome(member, outcomes, { kind: "failed", reason: state.message });
          this.activity.delete(member.plugin.id);
        }
        continue;
      }
      const status = gitOutcome(state);
      if (status.kind !== "available") {
        for (const member of members) {
          if (status.kind === "failed" || !single) {
            this.setOutcome(member, outcomes, status);
          } else if (!this.pendingInstall.has(member.plugin.id) || (await this.install(member, outcomes))) {
            // Updating one plugin also installs it: Paseo re-reads it from disk
            queueReload(member);
            outcomes.set(member.plugin.id, { kind: "reloaded", note: status.kind === "untracked" ? status.reason : null });
          }
          if (!single) this.activity.delete(member.plugin.id);
        }
        continue;
      }
      try {
        await this.deps.git.fastForward(root);
        const updated = await this.refreshRepository(root, key, false);
        // From an unborn branch everything is new
        const changed =
          state.head === null || updated.head === null ? null : await this.deps.git.changedFiles(root, state.head, updated.head);
        // Every installed plugin in the repository changed on disk, not only the targets
        for (const resident of this.located.filter(({ repoKey }) => repoKey === key)) {
          const dependenciesChanged =
            changed === null || dependencyFilesChanged(changed, root, resident.plugin.path, this.deps.platform);
          if ((dependenciesChanged || this.pendingInstall.has(resident.plugin.id)) && !(await this.install(resident, outcomes))) {
            continue;
          }
          queueReload(resident);
        }
        for (const member of members) {
          if (!outcomes.has(member.plugin.id)) outcomes.set(member.plugin.id, { kind: "updated", commits: state.behind });
        }
      } catch (error) {
        for (const member of members) {
          this.setOutcome(member, outcomes, { kind: "failed", reason: describe(error) });
          this.activity.delete(member.plugin.id);
        }
      }
    }

    const managedTargets = targets.filter(({ source }) => source === "managed");
    const previews = await this.checkManaged(managedTargets, outcomes);
    for (const target of managedTargets) {
      const { id } = target.plugin;
      const preview = previews.get(id);
      // checkManaged recorded the failure
      if (!preview || preview.outcome === "error") continue;
      if (preview.outcome !== "update") {
        if (single) {
          queueReload(target);
          outcomes.set(id, { kind: "reloaded", note: null });
        }
        continue;
      }
      if (id === this.deps.selfId) {
        restartSelf = ["plugin", "update", id, "--yes"];
        outcomes.set(id, { kind: "updated", commits: null });
        continue;
      }
      try {
        const result = (await this.deps.paseo.updateManaged(id)).find((candidate) => candidate.id === id);
        if (result?.outcome === "updated") {
          this.managed.set(id, { ...preview, outcome: "current", current: preview.latest });
          outcomes.set(id, { kind: "updated", commits: null });
        } else {
          this.setOutcome(target, outcomes, { kind: "failed", reason: result?.error ?? "Paseo did not update it" });
        }
      } catch (error) {
        this.setOutcome(target, outcomes, { kind: "failed", reason: describe(error) });
      }
    }

    for (const target of targets.filter(({ source }) => source === "omp")) {
      await this.updateOmp(target, outcomes);
      this.activity.delete(target.plugin.id);
    }

    // Paseo queues reloads anyway; one at a time keeps each failure attached to its plugin
    for (const target of reloads) {
      const { id } = target.plugin;
      if (id === this.deps.selfId) {
        restartSelf ??= ["plugin", "reload", id];
        continue;
      }
      // A disabled plugin compiles the new code when it is enabled
      if (!target.plugin.enabled) continue;
      try {
        await this.deps.paseo.reloadPlugin(id);
      } catch (error) {
        const prefix = outcomes.get(id)?.kind === "updated" ? "Updated on disk, but Paseo" : "Paseo";
        this.setOutcome(target, outcomes, { kind: "failed", reason: `${prefix} could not reload it: ${describe(error)}` });
      } finally {
        this.activity.delete(id);
      }
    }
    return { outcomes, restartSelf };
  }

  /** Previews Paseo-managed installs; returns them by id and records failures */
  private async checkManaged(targets: LocatedPlugin[], outcomes: Map<string, Outcome>): Promise<Map<string, ManagedOutcome>> {
    const previews = new Map<string, ManagedOutcome>();
    if (targets.length === 0) return previews;
    try {
      const checked = await this.deps.paseo.checkManaged(targets.length === 1 ? targets[0].plugin.id : null);
      for (const preview of checked) previews.set(preview.id, preview);
    } catch (error) {
      for (const target of targets) this.setOutcome(target, outcomes, { kind: "failed", reason: describe(error) });
      return previews;
    }
    const checkedAt = this.deps.now();
    for (const target of targets) {
      const preview = previews.get(target.plugin.id);
      if (!preview || preview.outcome === "error") {
        this.setOutcome(target, outcomes, { kind: "failed", reason: preview?.error ?? "Paseo did not report on it" });
        continue;
      }
      this.managed.set(target.plugin.id, preview);
      this.managedCheckedAt.set(target.plugin.id, checkedAt);
      outcomes.set(target.plugin.id, preview.outcome === "update" ? { kind: "available", commits: null } : { kind: "current" });
    }
    return previews;
  }

  private async install(target: LocatedPlugin, outcomes: Map<string, Outcome>): Promise<boolean> {
    try {
      await this.deps.installDependencies(target.plugin.path);
      this.pendingInstall.delete(target.plugin.id);
      return true;
    } catch (error) {
      this.pendingInstall.add(target.plugin.id);
      this.setOutcome(target, outcomes, {
        kind: "failed",
        reason: `Installing its dependencies failed, so Paseo keeps running the previous version: ${describe(error)}`,
      });
      return false;
    }
  }

  private setOutcome(target: LocatedPlugin, outcomes: Map<string, Outcome>, outcome: Outcome): void {
    outcomes.set(target.plugin.id, outcome);
    if (outcome.kind === "failed") this.problems.set(target.plugin.id, outcome.reason);
  }

  private async refreshRepository(root: string, key: string, fetch: boolean): Promise<GitState> {
    let state = await this.deps.git.inspect(root);
    // Without an upstream there is nothing to fetch for
    if (fetch && state.upstream !== null) {
      await this.deps.git.fetch(root);
      state = await this.deps.git.inspect(root);
      this.fetchedAt.set(key, this.deps.now());
    }
    this.gitStates.set(key, state);
    this.gitErrors.delete(key);
    return state;
  }

  private async checkOmp(): Promise<OmpCheck> {
    const check = await this.deps.omp.check();
    this.ompCheckedAt = this.deps.now();
    this.ompLatest = check.kind === "available" ? check.version : null;
    this.ompNote = check.kind === "unsupported" ? check.reason : null;
    return check;
  }

  /** Checks first, so Update all and an up-to-date omp never reinstall; then trusts only the version omp reports */
  private async updateOmp(target: LocatedPlugin, outcomes: Map<string, Outcome>): Promise<void> {
    let check: OmpCheck;
    try {
      check = await this.checkOmp();
    } catch (error) {
      this.setOutcome(target, outcomes, { kind: "failed", reason: describe(error) });
      return;
    }
    if (check.kind !== "available") {
      this.setOutcome(target, outcomes, ompOutcome(check));
      return;
    }
    const before = this.ompInstall?.version ?? null;
    let failure: unknown = null;
    try {
      await this.deps.omp.update();
    } catch (error) {
      // Some omp releases exit 1 after a successful update, so the version decides
      failure = error;
    }
    const after = await this.deps.omp.installed().catch(() => null);
    if (after !== null) {
      this.ompInstall = after;
      this.watchOmp();
    }
    if (after !== null && after.version !== before) {
      outcomes.set(target.plugin.id, { kind: "updated", commits: null, version: after.version });
      return;
    }
    const reason =
      failure === null ? `omp update finished, but omp still reports ${after?.version ?? "no version"}` : describe(failure);
    this.setOutcome(target, outcomes, { kind: "failed", reason });
  }

  /** Lists the plugins, locates and inspects their repositories, probes omp, and rebuilds every watcher */
  private async loadList(): Promise<void> {
    // Whatever changes from here on is read again by the next refresh
    this.listStale = false;
    this.staleRepositories.clear();
    this.ompStale = false;
    this.watchPaseoConfig();
    // Never rejects: omp that cannot start is not listed
    const ompProbe = this.deps.omp.installed().catch(() => null);
    let plugins: InstalledPlugin[];
    try {
      plugins = await this.deps.paseo.listPlugins();
    } catch (error) {
      // The previous list stays on screen beside the error; the next state read lists again
      this.listError = describe(error);
      this.listStale = true;
      return;
    }
    const located = await mapLimit(plugins, CONCURRENCY, (plugin) => this.locate(plugin));
    const repositories = new Map<string, GitLocation>();
    for (const { location, repoKey } of located) if (location !== null && repoKey !== null) repositories.set(repoKey, location);
    // Watching first catches changes made while inspecting
    this.watchRepositories(repositories);
    await mapLimit([...repositories], CONCURRENCY, ([key, { root }]) => this.inspectRepository(key, root));
    this.located = located;
    this.applyOmp(await ompProbe);
    this.listError = null;
    // Forget plugins and repositories that are no longer installed
    const ids = new Set(this.located.map(({ plugin }) => plugin.id));
    for (const map of [this.managed, this.managedCheckedAt, this.problems] as Map<string, unknown>[]) {
      for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
    }
    for (const id of this.pendingInstall) if (!ids.has(id)) this.pendingInstall.delete(id);
    for (const map of [this.gitStates, this.gitErrors, this.fetchedAt] as Map<string, unknown>[]) {
      for (const key of map.keys()) if (!repositories.has(key)) map.delete(key);
    }
  }

  /** Reads again only what watchers reported changed: the whole list, else single repositories and omp */
  private async refreshStale(): Promise<void> {
    if (this.listStale) return this.loadList();
    const keys = [...this.staleRepositories];
    this.staleRepositories.clear();
    const probeOmp = this.ompStale;
    this.ompStale = false;
    const roots = new Map<string, string>();
    for (const { location, repoKey } of this.located) if (location !== null && repoKey !== null) roots.set(repoKey, location.root);
    await Promise.all([
      mapLimit(keys, CONCURRENCY, async (key) => {
        const root = roots.get(key);
        if (root !== undefined) await this.inspectRepository(key, root);
      }),
      probeOmp
        ? this.deps.omp
            .installed()
            .catch(() => null)
            .then((install) => this.applyOmp(install))
        : null,
    ]);
  }

  /** Reads a repository's local state; a failure shows on its plugins */
  private async inspectRepository(key: string, root: string): Promise<void> {
    try {
      await this.refreshRepository(root, key, false);
    } catch (error) {
      this.gitErrors.set(key, describe(error));
    }
  }

  /** Lists omp while it starts, and watches its executable */
  private applyOmp(install: OmpInstall | null): void {
    this.ompInstall = install;
    const plugins = this.located.filter(({ source }) => source !== "omp");
    if (install === null) {
      this.ompLatest = null;
      this.ompCheckedAt = null;
      this.ompNote = null;
      this.located = plugins;
    } else {
      this.located = [...plugins, ompLocated(install)];
    }
    this.watchOmp();
  }

  /** Moves the change version once a burst of changes settles, which answers every long-poll */
  private changed(): void {
    if (this.cancelSettle !== null || this.disposed) return;
    this.cancelSettle = this.deps.schedule(() => {
      this.cancelSettle = null;
      this.version += 1;
      for (const wake of [...this.waiters]) wake();
    }, SETTLE_MS);
  }

  private invalidateList(): void {
    this.listStale = true;
    this.changed();
  }

  private invalidateRepository(key: string): void {
    this.staleRepositories.add(key);
    this.changed();
  }

  private invalidateOmp(): void {
    this.ompStale = true;
    this.changed();
  }

  /** config.json lists the plugins and sources.json Paseo's own installs; the daemon replaces both whole */
  private watchPaseoConfig(): void {
    const { paseoHome } = this.deps;
    const pluginsFolder = this.paths().join(paseoHome, "plugins");
    const invalidate = () => this.invalidateList();
    this.ensureWatchGroup("config", paseoHome, invalidate, (watch) => {
      watch(paseoHome, false, (filename) => {
        if (filename === null || CONFIG_FILES.has(filename)) invalidate();
      });
    });
    // Missing until the first Paseo-managed install; config.json's watcher sees it appear
    this.ensureWatchGroup("sources", pluginsFolder, invalidate, (watch) => {
      watch(pluginsFolder, false, (filename) => {
        if (filename === null || SOURCES_FILES.has(filename)) invalidate();
      });
    });
  }

  /**
   * Watches what `inspect` reads of each repository: HEAD and the index in its git directory,
   * packed-refs and config in the common one, and the loose refs of its branch and upstream.
   * Objects, logs, locks, and FETCH_HEAD are ignored.
   */
  private watchRepositories(repositories: ReadonlyMap<string, GitLocation>): void {
    for (const id of [...this.watchGroups.keys()]) {
      if (id.startsWith(REPOSITORY_GROUP) && !repositories.has(id.slice(REPOSITORY_GROUP.length))) this.dropWatchGroup(id);
    }
    const paths = this.paths();
    for (const [key, { gitDirectory, commonDirectory }] of repositories) {
      const stale = () => this.invalidateRepository(key);
      const signature = `${gitDirectory}\0${commonDirectory}`;
      this.ensureWatchGroup(`${REPOSITORY_GROUP}${key}`, signature, () => this.invalidateList(), (watch) => {
        const shared = directoryKey(gitDirectory, this.deps.platform) === directoryKey(commonDirectory, this.deps.platform);
        const gitFiles = shared ? new Set([...WORKTREE_GIT_FILES, ...SHARED_GIT_FILES]) : WORKTREE_GIT_FILES;
        watch(gitDirectory, false, (filename) => {
          if (filename === null || gitFiles.has(filename)) stale();
        });
        if (!shared) {
          watch(commonDirectory, false, (filename) => {
            if (filename === null || SHARED_GIT_FILES.has(filename)) stale();
          });
        }
        // The branch and upstream are read when the event arrives, so a checkout needs no rebuild
        watch(paths.join(commonDirectory, "refs"), true, (filename) => {
          if (isWatchedRef(filename, this.gitStates.get(key) ?? null)) stale();
        });
      });
    }
  }

  /** Watches the omp executable's folder for that one file, which an update replaces */
  private watchOmp(): void {
    const executable = this.ompInstall?.executable ?? null;
    if (executable === null) {
      this.dropWatchGroup("omp");
      return;
    }
    const paths = this.paths();
    const fold = (name: string) => (this.deps.platform === "win32" ? name.toLowerCase() : name);
    const name = fold(paths.basename(executable));
    const invalidate = () => this.invalidateOmp();
    this.ensureWatchGroup("omp", executable, invalidate, (watch) => {
      watch(paths.dirname(executable), false, (filename) => {
        if (filename === null || fold(filename) === name) invalidate();
      });
    });
  }

  /**
   * Builds the watchers of group `id` unless they already stand for `signature`. A group none of
   * whose directories exist is not kept, so the next rebuild tries again. A watcher that stops
   * drops its group and calls `lost`, whose refresh rebuilds it.
   */
  private ensureWatchGroup(id: string, signature: string, lost: () => void, build: (watch: WatchDirectory) => void): void {
    if (this.watchGroups.get(id)?.signature === signature) return;
    this.dropWatchGroup(id);
    if (this.disposed) return;
    const group: WatchGroup = { signature, closers: [] };
    build((directory, recursive, onChange) => {
      try {
        const close = this.deps.watch(directory, recursive, onChange, () => {
          if (this.watchGroups.get(id) !== group) return;
          this.dropWatchGroup(id);
          lost();
        });
        group.closers.push(close);
      } catch {
        // A missing directory is not watched; the group's other directories still are
      }
    });
    if (group.closers.length > 0) this.watchGroups.set(id, group);
  }

  private dropWatchGroup(id: string): void {
    const group = this.watchGroups.get(id);
    if (!group) return;
    closeGroup(group);
    this.watchGroups.delete(id);
  }

  private paths(): typeof path.posix {
    return this.deps.platform === "win32" ? path.win32 : path.posix;
  }

  private async locate(plugin: InstalledPlugin): Promise<LocatedPlugin> {
    const folder: LocatedPlugin = { plugin, source: "folder", location: null, repoKey: null, locateError: null };
    if (isManagedInstall(plugin)) return { ...folder, source: "managed" };
    try {
      const location = await this.deps.git.locate(plugin.path);
      return location === null
        ? folder
        : { ...folder, source: "git", location, repoKey: directoryKey(location.root, this.deps.platform) };
    } catch (error) {
      return { ...folder, locateError: describe(error) };
    }
  }

  private entry({ plugin, source, repoKey, locateError }: LocatedPlugin): PluginEntry {
    const git = repoKey === null ? null : (this.gitStates.get(repoKey) ?? null);
    const managedOutcome = source === "managed" ? (this.managed.get(plugin.id) ?? null) : null;
    let managed = managedOutcome === null ? null : { current: managedOutcome.current, latest: managedOutcome.latest };
    let updateAvailable = false;
    let checkedAt = repoKey === null ? (this.managedCheckedAt.get(plugin.id) ?? null) : (this.fetchedAt.get(repoKey) ?? null);
    if (git !== null) updateAvailable = git.upstream !== null && !git.upstreamGone && git.behind > 0;
    else if (managedOutcome !== null) updateAvailable = managedOutcome.outcome === "update";
    if (source === "omp") {
      const current = this.ompInstall?.version ?? null;
      // An update made in a terminal catches up with the offered version
      updateAvailable = this.ompLatest !== null && this.ompLatest !== current;
      // The installed version shows before the first check too; checkedAt tells them apart
      managed = { current, latest: updateAvailable ? this.ompLatest : current };
      checkedAt = this.ompCheckedAt;
    }
    return {
      id: plugin.id,
      name: displayName(plugin),
      description: plugin.description ?? null,
      path: plugin.path,
      enabled: plugin.enabled,
      status: plugin.status,
      loadError: plugin.error ?? null,
      source,
      git,
      managed,
      note: source === "omp" ? this.ompNote : null,
      updateAvailable,
      activity: this.activity.get(plugin.id) ?? null,
      problem: this.problems.get(plugin.id) ?? locateError ?? (repoKey === null ? null : (this.gitErrors.get(repoKey) ?? null)),
      checkedAt,
    };
  }
}

/** What a fetched repository means for its plugins */
function gitOutcome(state: GitState): Outcome {
  if (state.upstream === null) {
    return { kind: "untracked", reason: state.branch === null ? "is on a detached HEAD" : "has no upstream branch" };
  }
  if (state.upstreamGone) return { kind: "failed", reason: `Its upstream branch ${state.upstream} no longer exists` };
  return state.behind > 0 ? { kind: "available", commits: state.behind } : { kind: "current" };
}

/** What an omp check means for its entry */
function ompOutcome(check: OmpCheck): Outcome {
  switch (check.kind) {
    case "current":
      return { kind: "current" };
    case "available":
      return { kind: "available", commits: null, version: check.version };
    case "unsupported":
      return { kind: "untracked", reason: check.reason };
  }
}

function ompLocated(install: OmpInstall): LocatedPlugin {
  return {
    plugin: {
      id: OMP_ENTRY_ID,
      name: "Oh My Pi",
      description: "The omp coding agent",
      path: install.path,
      enabled: true,
      status: "running",
    },
    source: "omp",
    location: null,
    repoKey: null,
    locateError: null,
  };
}

/** Watches one directory of a group: see UpdaterDependencies.watch */
type WatchDirectory = (directory: string, recursive: boolean, onChange: (filename: string | null) => void) => void;

function closeGroup(group: WatchGroup): void {
  for (const close of group.closers) close();
}

/** A map that reports every change, so per-plugin progress moves the change version */
class ObservedMap<Key, Value> extends Map<Key, Value> {
  private readonly onChange: () => void;

  constructor(onChange: () => void) {
    super();
    this.onChange = onChange;
  }

  set(key: Key, value: Value): this {
    super.set(key, value);
    this.onChange();
    return this;
  }

  delete(key: Key): boolean {
    const deleted = super.delete(key);
    if (deleted) this.onChange();
    return deleted;
  }
}

function groupByRepository(targets: readonly LocatedPlugin[]): Map<string, LocatedPlugin[]> {
  const groups = new Map<string, LocatedPlugin[]>();
  for (const target of targets) {
    if (target.repoKey === null) continue;
    const group = groups.get(target.repoKey);
    if (group) group.push(target);
    else groups.set(target.repoKey, [target]);
  }
  return groups;
}

async function mapLimit<Item, Result>(
  items: readonly Item[],
  limit: number,
  task: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function displayName(plugin: InstalledPlugin): string {
  return plugin.name?.trim() || plugin.id;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
