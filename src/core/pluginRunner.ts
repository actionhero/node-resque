import { Job } from "../types/job";
import { Worker } from "./worker";
import { Queue } from "./queue";
import { Plugin } from "./plugin";

type PluginConstructor<T> = new (...args: any[]) => T & {
  [key: string]: Plugin;
};

export async function RunPlugins(
  self: Queue | Worker,
  type: string,
  func: string,
  queue: string,
  job: Job<unknown>,
  args: Array<any>,
): Promise<boolean> {
  const refusedAt = await RunPluginsUntilRefused(
    self,
    type,
    func,
    queue,
    job,
    args,
  );
  return refusedAt === -1;
}

/**
 * Run a hook on each of a job's plugins in order, stopping at the first plugin that returns `false`.
 * Returns the index of that plugin in `job.plugins`, or -1 if no plugin refused.
 */
export async function RunPluginsUntilRefused(
  self: Queue | Worker,
  type: string,
  func: string,
  queue: string,
  job: Job<unknown>,
  args: Array<any>,
): Promise<number> {
  if (!job || !job.plugins) return -1;

  for (let i = 0; i < job.plugins.length; i++) {
    const toRun = await RunPlugin(
      self,
      job.plugins[i],
      type,
      func,
      queue,
      job,
      args,
    );
    if (toRun === false) return i;
  }

  return -1;
}

/**
 * Run a cleanup hook (`enqueueRefused` or `performRefused`) on the plugins at `pluginIndexes`.
 * Every listed plugin is called, even if an earlier one throws; the first error is re-thrown at the end.
 */
export async function RunRefusedHooks(
  self: Queue | Worker,
  type: "enqueueRefused" | "performRefused",
  func: string,
  queue: string,
  job: Job<unknown>,
  args: Array<any>,
  pluginIndexes: Array<number>,
) {
  if (!job || !job.plugins) return;

  let firstError: unknown;
  for (const i of pluginIndexes) {
    try {
      await RunPlugin(self, job.plugins[i], type, func, queue, job, args);
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }

  if (firstError !== undefined) throw firstError;
}

export async function RunPlugin(
  self: Queue | Worker,
  PluginReference: string | PluginConstructor<unknown>,
  type: string,
  func: string,
  queue: string,
  job: Job<unknown>,
  args: Array<any>,
): Promise<boolean> {
  if (!job) return true;

  let pluginName: string;
  if (typeof PluginReference === "function") {
    // @ts-ignore
    pluginName = new PluginReference(self, func, queue, job, args, {}).name;
  } else if (typeof PluginReference === "string") {
    pluginName = PluginReference;
  } else {
    throw new Error("Plugin must be the constructor name or an object");
  }

  let pluginOptions = null;

  if (
    self.jobs[func].pluginOptions &&
    self.jobs[func].pluginOptions[pluginName]
  ) {
    pluginOptions = self.jobs[func].pluginOptions[pluginName];
  } else {
    pluginOptions = {};
  }

  let plugin: { [key: string]: Plugin };
  if (typeof PluginReference === "string") {
    const PluginConstructor = require(`./../plugins/${PluginReference}`)[
      PluginReference
    ];
    plugin = new PluginConstructor(self, func, queue, job, args, pluginOptions);
  } else if (typeof PluginReference === "function") {
    // @ts-ignore
    plugin = new PluginReference(self, func, queue, job, args, pluginOptions);
  } else {
    throw new Error("Plugin must be the constructor name or an object");
  }

  if (
    plugin[type] === null ||
    plugin[type] === undefined ||
    typeof plugin[type] !== "function"
  ) {
    return true;
  }

  // @ts-ignore
  return plugin[type]();
}
