import { watch } from "node:fs";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createGit } from "./server/git";
import { installDependencies } from "./server/npm";
import { createOmpCli } from "./server/omp-cli";
import { createPaseoCli, paseoHomeDirectory } from "./server/paseo-cli";
import { PluginUpdater } from "./server/updater";
import { checkPluginsRpc, pluginsChangesRpc, pluginsStateRpc, preferences, updatePluginsRpc } from "./shared/contracts";

// NOTE: must match paseo-plugin.json: the updater reloads this plugin last, from a detached process
const SELF_PLUGIN_ID = "git-plugin-manager";

export default function contribute(server: PluginServerContext) {
  server.registerSettings(preferences);
  const updater = new PluginUpdater({
    git: createGit(),
    paseo: createPaseoCli(),
    omp: createOmpCli(),
    installDependencies,
    selfId: SELF_PLUGIN_ID,
    platform: process.platform,
    paseoHome: paseoHomeDirectory(),
    watch(directory, recursive, onChange, onError) {
      // Not persistent: watchers never keep the plugin process alive
      const watcher = watch(directory, { recursive, persistent: false }, (_event, filename) => onChange(filename));
      watcher.on("error", onError);
      return () => watcher.close();
    },
    schedule(callback, delayMs) {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
    now: Date.now,
  });
  server.handle(pluginsStateRpc, () => updater.state());
  server.handle(pluginsChangesRpc, ({ version }) => updater.changes(version));
  server.handle(checkPluginsRpc, ({ pluginId }) => ({ operationId: updater.enqueue("check", pluginId) }));
  server.handle(updatePluginsRpc, ({ pluginId }) => ({ operationId: updater.enqueue("update", pluginId) }));
  const stopAutoCheck = updater.startAutoCheck();
  return () => {
    stopAutoCheck();
    updater.dispose();
  };
}
