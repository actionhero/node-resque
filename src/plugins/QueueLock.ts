// If a job with the same name, queue, and args is already in the queue, do not enqueue it again

import { Plugin } from "..";

export class QueueLock extends Plugin {
  async beforeEnqueue() {
    const key = this.key();
    const now = Math.round(new Date().getTime() / 1000);
    const timeout = now + this.lockTimeout() + 1;
    const set = await this.queueObject.connection.redis.setnx(key, timeout);

    //@ts-ignore
    if (set === true || set === 1) {
      await this.queueObject.connection.redis.expire(key, this.lockTimeout());
      return true;
    }

    const redisTimeout = await this.queueObject.connection.redis.get(key);
    const redisTimeoutInt = redisTimeout ? parseInt(redisTimeout) : 0;
    if (now <= redisTimeoutInt) {
      return false;
    }

    await this.queueObject.connection.redis.set(key, timeout);
    await this.queueObject.connection.redis.expire(key, this.lockTimeout());
    return true;
  }

  async afterEnqueue() {
    return true;
  }

  async beforePerform() {
    const key = this.key();
    await this.queueObject.connection.redis.del(key);
    return true;
  }

  async afterPerform() {
    return true;
  }

  async enqueueRefused() {
    // A later plugin refused the job after this one claimed the lock, so nothing was enqueued.
    await this.queueObject.connection.redis.del(this.key());
  }

  async performRefused() {
    // The job was taken off the queue but won't run, so it is no longer queued. If this plugin ran
    // after the one that refused, beforePerform never got to delete the lock.
    await this.queueObject.connection.redis.del(this.key());
  }

  lockTimeout() {
    if (this.options.lockTimeout) {
      return this.options.lockTimeout;
    } else {
      return 3600; // in seconds
    }
  }

  key() {
    if (this.options.key) {
      return typeof this.options.key === "function"
        ? this.options.key.apply(this)
        : this.options.key;
    } else {
      const flattenedArgs = JSON.stringify(this.args);
      return this.queueObject.connection.key(
        "lock",
        this.func,
        this.queue,
        flattenedArgs,
      );
    }
  }
}
