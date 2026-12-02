import { Queue, Worker, Scheduler, Job, Plugins } from "../../src";
import specHelper from "../utils/specHelper";

// import * as RedisMock from "ioredis-mock"; // TYPE HACK!
import Redis from "ioredis";
const RedisMock: typeof Redis = require("ioredis-mock");

// for ioredis-mock, we need to re-use a shared connection
// setting "pkg" is important!
const REDIS = new RedisMock();
const connectionDetails = { redis: REDIS, pkg: "ioredis-mock" };

let lockValueDuringJob: string | null = null;

const jobs = {
  lockedJob: {
    plugins: [Plugins.JobLock],
    pluginOptions: { JobLock: { lockTimeout: 1, renewLock: true } },
    perform: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const keys = await REDIS.keys("*workerslock:lockedJob*");
      lockValueDuringJob = keys.length > 0 ? await REDIS.get(keys[0]) : null;
    },
  } as Job<any>,
  add: {
    perform: async (a, b) => {
      const response = a + b;
      return response;
    },
  } as Job<any>,
};

describe("testing with ioredis-mock package", () => {
  let queue: Queue;
  let scheduler: Scheduler;
  let worker: Worker;

  afterAll(async () => {
    await queue.end();
    await scheduler.end();
    await worker.end();
  });

  test("a queue can be created", async () => {
    queue = new Queue({ connection: connectionDetails }, jobs);
    await queue.connect();
  });

  test("a scheduler can be created", async () => {
    scheduler = new Scheduler({ connection: connectionDetails }, jobs);
    await scheduler.connect();
    // await scheduler.start();
  });

  test("a worker can be created", async () => {
    worker = new Worker(
      {
        connection: connectionDetails,
        queues: ["math"],
        timeout: specHelper.timeout,
      },
      jobs,
    );
    await worker.connect();
    // worker.start();
  });

  test("a job can be enqueued", async () => {
    await queue.enqueueIn(1, "math", "add", [1, 2]);
    const times = await queue.scheduledAt("math", "add", [1, 2]);
    expect(times.length).toBe(1);
  });

  test("the scheduler can promote the job", async () => {
    await scheduler.poll();
    const times = await queue.scheduledAt("math", "add", [1, 2]);
    expect(times.length).toBe(0);
    const jobsLength = await queue.length("math");
    expect(jobsLength).toBe(1);
  });

  test("the worker can work the job", async () => {
    await new Promise(async (resolve) => {
      await worker.start();
      worker.on("success", async (q, job, result, duration) => {
        expect(q).toBe("math");
        expect(job.class).toBe("add");
        expect(result).toBe(3);
        expect(worker.result).toBe(result);
        expect(duration).toBeGreaterThanOrEqual(0);

        worker.removeAllListeners("success");
        resolve(null);
      });
    });
  });

  test("JobLock can take, renew, and release its lock", async () => {
    const inlineWorker = new Worker({ connection: connectionDetails }, jobs);
    await inlineWorker.connect();
    await inlineWorker.performInline("lockedJob", []);
    await inlineWorker.end();

    expect(lockValueDuringJob).toMatch(/:[0-9a-f]{16}$/);
    expect(await REDIS.keys("*workerslock:lockedJob*")).toHaveLength(0);
  });
});
