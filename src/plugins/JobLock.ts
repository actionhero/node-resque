// If a job with the same name, queue, and args is already running, put this job back in the queue and try later
import { randomBytes } from "crypto";
import { Plugin } from "..";

type HeldLock = { token: string; timer?: ReturnType<typeof setInterval> };

// Plugin instances are created fresh for every hook call, so the locks a worker holds (and their
// renewal timers) are tracked here, per worker, keyed by lock key.
const heldLocks = new WeakMap<object, Map<string, HeldLock>>();

// Only touch the lock if it still holds our token, so a worker whose lock already expired
// can't delete or extend a lock that another worker has since taken.
const RELEASE_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
const RENEW_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("expire", KEYS[1], ARGV[2]) else return 0 end`;

export class JobLock extends Plugin {
  async beforeEnqueue() {
    return true;
  }

  async afterEnqueue() {
    return true;
  }

  async beforePerform() {
    const key = this.key();
    const token = `${this.worker?.name ?? "worker"}:${randomBytes(8).toString("hex")}`;

    const lockedByMe = await this.queueObject.connection.redis.set(
      key,
      token,
      "EX",
      this.lockTimeout(),
      "NX",
    );
    if (lockedByMe && lockedByMe.toString().toUpperCase() === "OK") {
      this.trackLock(key, token);
      return true;
    } else {
      const options = this.job.pluginOptions;
      const toReEnqueue = options?.JobLock
        ? options.JobLock.reEnqueue !== null &&
          options.JobLock.reEnqueue !== undefined
          ? options.JobLock.reEnqueue
          : true
        : true;

      if (toReEnqueue) await this.reEnqueue();
      return false;
    }
  }

  async afterPerform() {
    await this.releaseLock(this.key());
    return true;
  }

  async performRefused() {
    // Another plugin refused the job after this one took the lock; give it back.
    await this.releaseLock(this.key());
  }

  private trackLock(key: string, token: string) {
    let locks = heldLocks.get(this.worker);
    if (!locks) {
      locks = new Map();
      heldLocks.set(this.worker, locks);
    }

    const held: HeldLock = { token };
    locks.set(key, held);

    if (this.options.renewLock) {
      const lockTimeout = this.lockTimeout();
      const redis = this.queueObject.connection.redis;
      held.timer = setInterval(
        () => {
          redis
            .eval(RENEW_SCRIPT, 1, key, token, lockTimeout)
            .then((renewed) => {
              // The lock expired or was taken by someone else; stop renewing it.
              if (renewed !== 1 && held.timer) clearInterval(held.timer);
            })
            .catch(() => {
              // Try again on the next tick; the lock is still valid until it expires.
            });
        },
        Math.max(Math.floor((lockTimeout * 1000) / 3), 1),
      );
      held.timer.unref?.();
    }
  }

  private async releaseLock(key: string) {
    const locks = heldLocks.get(this.worker);
    const held = locks?.get(key);
    if (!locks || !held) return;

    if (held.timer) clearInterval(held.timer);
    locks.delete(key);
    await this.queueObject.connection.redis.eval(
      RELEASE_SCRIPT,
      1,
      key,
      held.token,
    );
  }

  async reEnqueue() {
    await this.queueObject.enqueueIn(
      this.enqueueTimeout(),
      this.queue,
      this.func,
      this.args,
    );
  }

  lockTimeout() {
    if (this.options.lockTimeout) {
      return this.options.lockTimeout;
    } else {
      return 3600; // in seconds
    }
  }

  enqueueTimeout() {
    if (this.options.enqueueTimeout) {
      return this.options.enqueueTimeout;
    } else {
      return 1001; // in ms
    }
  }

  key() {
    if (this.options.key) {
      return typeof this.options.key === "function"
        ? this.options.key.apply(this)
        : this.options.key;
    } else {
      const flattenedArgs = JSON.stringify(this.args);
      return this.worker.connection.key(
        "workerslock",
        this.func,
        this.queue,
        flattenedArgs,
      );
    }
  }
}
