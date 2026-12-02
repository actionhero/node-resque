import { Worker } from "./worker";
import { Connection } from "./connection";
import { ParsedJob, Queue } from "./queue";

export abstract class Plugin {
  name: string;
  worker: Connection | Worker | any;
  queueObject: Queue;
  queue: string;
  func: string;
  job: ParsedJob;
  args: Array<any>;
  options: {
    [key: string]: any;
  };

  constructor(
    worker: Queue | Worker,
    func: string,
    queue: string,
    job: ParsedJob,
    args: Array<any>,
    options: {
      [key: string]: any;
    },
  ) {
    this.name = this?.constructor?.name || "Node Resque Plugin";
    this.worker = worker;
    this.queue = queue;
    this.func = func;
    this.job = job;
    this.args = args;
    this.options = options;

    if (this.worker && this.worker.queueObject) {
      this.queueObject = this.worker.queueObject;
    } else {
      this.queueObject = this.worker;
    }
  }

  abstract beforeEnqueue?(): Promise<boolean>;
  abstract afterEnqueue?(): Promise<boolean>;
  abstract beforePerform?(): Promise<boolean>;
  abstract afterPerform?(): Promise<boolean>;

  /**
   * Optional. Called when another plugin's `beforeEnqueue` returned `false` after this plugin's
   * `beforeEnqueue` returned `true`, so the job was not enqueued. Use it to undo anything
   * `beforeEnqueue` claimed (e.g. a lock key).
   */
  enqueueRefused?(): Promise<void>;

  /**
   * Optional. Called on every plugin of a job when a plugin's `beforePerform` returned `false`:
   * the job has been taken off the queue and will not run, and `afterPerform` will not be called.
   * This plugin's own `beforePerform` may or may not have run (plugins after the one that refused
   * are skipped), so implementations should be safe to call either way.
   */
  performRefused?(): Promise<void>;
}
