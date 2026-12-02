import specHelper from "../utils/specHelper";
import { Queue, Plugin, Plugins, Worker, ParsedJob, Job } from "../../src";

let queue: Queue;
const jobDelay = 1000;

class RefusePerformPlugin extends Plugin {
  async beforeEnqueue() {
    return true;
  }
  async afterEnqueue() {
    return true;
  }
  async beforePerform() {
    return false;
  }
  async afterPerform() {
    return true;
  }
}

// performInline runs jobs on a per-worker "direct" queue, which is part of the lock key
let activeQueue = specHelper.queue;
const lockKey = (jobName: string, args: Array<any> = []) =>
  `${specHelper.namespace}:workerslock:${jobName}:${activeQueue}:${JSON.stringify(args)}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Observations made from inside running jobs
let observed: { ttl?: number; exists?: number } = {};
let worker1: Worker;
let worker2: Worker;

const jobs = {
  slowAdd: {
    plugins: [Plugins.JobLock],
    pluginOptions: { jobLock: {} },
    perform: async (a: number, b: number) => {
      const answer = a + b;
      await new Promise((resolve) => {
        setTimeout(resolve, jobDelay);
      });
      return answer;
    },
  },
  withoutReEnqueue: {
    plugins: [Plugins.JobLock],
    pluginOptions: { JobLock: { reEnqueue: false } },
    perform: async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, jobDelay);
      });
    },
  },
  lockTakenMidRun: {
    plugins: [Plugins.JobLock],
    perform: async () => {
      // simulate this worker's lock expiring and another worker taking it
      await specHelper.redis.set(lockKey("lockTakenMidRun"), "someone-else");
    },
  },
  renewedLock: {
    plugins: [Plugins.JobLock],
    pluginOptions: { JobLock: { lockTimeout: 1, renewLock: true } },
    perform: async () => {
      await sleep(2500);
      observed.exists = await specHelper.redis.exists(lockKey("renewedLock"));
      observed.ttl = await specHelper.redis.ttl(lockKey("renewedLock"));
    },
  },
  unrenewedLock: {
    plugins: [Plugins.JobLock],
    pluginOptions: { JobLock: { lockTimeout: 1 } },
    perform: async () => {
      await sleep(2500);
      observed.exists = await specHelper.redis.exists(lockKey("unrenewedLock"));
    },
  },
  lockThenRefuse: {
    plugins: [Plugins.JobLock, RefusePerformPlugin],
    perform: async () => {
      throw new Error("should not run");
    },
  },
};

describe("plugins", () => {
  beforeAll(async () => {
    await specHelper.connect();
    await specHelper.cleanup();
    queue = new Queue(
      {
        connection: specHelper.cleanConnectionDetails(),
        queue: [specHelper.queue],
      },
      jobs,
    );
    await queue.connect();
  });

  afterEach(async () => {
    await specHelper.cleanup();
  });

  afterAll(async () => {
    await queue.end();
    await specHelper.disconnect();
  });

  describe("jobLock", () => {
    test("will not lock jobs since arg objects are different", async () => {
      worker1 = new Worker(
        {
          connection: specHelper.cleanConnectionDetails(),
          timeout: specHelper.timeout,
          queues: [specHelper.queue],
        },
        jobs,
      );
      worker2 = new Worker(
        {
          connection: specHelper.cleanConnectionDetails(),
          timeout: specHelper.timeout,
          queues: [specHelper.queue],
        },
        jobs,
      );

      worker1.on("error", (error) => {
        throw error;
      });
      worker2.on("error", (error) => {
        throw error;
      });

      await worker1.connect();
      await worker2.connect();

      await new Promise((resolve) => {
        const startTime = new Date().getTime();
        let completed = 0;

        const onComplete = function () {
          completed++;
          if (completed === 2) {
            worker1.end();
            worker2.end();
            expect(new Date().getTime() - startTime).toBeLessThan(jobDelay * 3);
            resolve(null);
          }
        };

        worker1.on("success", onComplete);
        worker2.on("success", onComplete);

        queue.enqueue(specHelper.queue, "slowAdd", [
          { name: "Walter White" },
          2,
        ]);
        queue.enqueue(specHelper.queue, "slowAdd", [
          { name: "Jesse Pinkman" },
          2,
        ]);

        worker1.start();
        worker2.start();
      });
    });

    test("allows the key to be specified as a function", async () => {
      await new Promise(async (resolve) => {
        let calls = 0;

        const functionJobs = {
          //@ts-ignore
          jobLockAdd: {
            plugins: [Plugins.JobLock],
            pluginOptions: {
              JobLock: {
                key: function () {
                  // Once to create, once to delete
                  if (++calls === 2) {
                    worker1.end();
                    resolve(null);
                  }
                  const key = this.worker.connection.key(
                    "customKey",
                    Math.max.apply(Math.max, this.args),
                  );
                  return key;
                },
              },
            },
            perform: (a: number, b: number) => {
              return a + b;
            },
          } as Job<any>,
        };

        worker1 = new Worker(
          {
            connection: specHelper.cleanConnectionDetails(),
            timeout: specHelper.timeout,
            queues: [specHelper.queue],
          },
          functionJobs,
        );
        worker1.on("error", (error) => {
          throw error;
        });
        await worker1.connect();
        await queue.enqueue(specHelper.queue, "jobLockAdd", [1, 2]);
        worker1.start();
      });
    });

    test("will not run 2 jobs with the same args at the same time", async () => {
      await new Promise(async (resolve) => {
        let count = 0;
        worker1 = new Worker(
          {
            connection: specHelper.cleanConnectionDetails(),
            timeout: specHelper.timeout,
            queues: [specHelper.queue],
          },
          jobs,
        );
        worker2 = new Worker(
          {
            connection: specHelper.cleanConnectionDetails(),
            timeout: specHelper.timeout,
            queues: [specHelper.queue],
          },
          jobs,
        );

        worker1.on("error", (error) => {
          throw error;
        });
        worker2.on("error", (error) => {
          throw error;
        });

        await worker1.connect();
        await worker2.connect();

        const onComplete = async () => {
          count++;
          expect(count).toBe(1);
          await worker1.end();
          await worker2.end();

          const timestamps = await queue.timestamps();
          let str = await specHelper.redis.lpop(
            specHelper.namespace +
              ":delayed:" +
              Math.round(timestamps[0] / 1000),
          );
          expect(str).toBeDefined();
          const dealyedJob = JSON.parse(str!) as ParsedJob;
          expect(dealyedJob.class).toBe("slowAdd");
          expect(dealyedJob.args).toEqual([1, 2]);

          resolve(null);
        };

        worker1.on("success", onComplete);
        worker2.on("success", onComplete);

        await queue.enqueue(specHelper.queue, "slowAdd", [1, 2]);
        await queue.enqueue(specHelper.queue, "slowAdd", [1, 2]);

        worker1.start();
        worker2.start();
      });
    });

    test("can be configured not to re-enqueue a duplicate task", async () => {
      await new Promise(async (resolve) => {
        let count = 0;
        worker1 = new Worker(
          {
            connection: specHelper.cleanConnectionDetails(),
            timeout: specHelper.timeout,
            queues: [specHelper.queue],
          },
          jobs,
        );
        worker2 = new Worker(
          {
            connection: specHelper.cleanConnectionDetails(),
            timeout: specHelper.timeout,
            queues: [specHelper.queue],
          },
          jobs,
        );

        worker1.on("error", (error) => {
          throw error;
        });
        worker2.on("error", (error) => {
          throw error;
        });

        await worker1.connect();
        await worker2.connect();

        const onComplete = async () => {
          count++;
          expect(count).toBe(1);
          await worker1.end();
          await worker2.end();

          const timestamps = await queue.timestamps();
          expect(timestamps).toEqual([]);

          resolve(null);
        };

        worker1.on("success", onComplete);
        worker2.on("success", onComplete);

        await queue.enqueue(specHelper.queue, "withoutReEnqueue");
        await queue.enqueue(specHelper.queue, "withoutReEnqueue");

        worker1.start();
        worker2.start();
      });
    });

    test("will run 2 jobs with the different args at the same time", async () => {
      await new Promise(async (resolve) => {
        worker1 = new Worker(
          {
            connection: specHelper.cleanConnectionDetails(),
            timeout: specHelper.timeout,
            queues: [specHelper.queue],
          },
          jobs,
        );
        worker2 = new Worker(
          {
            connection: specHelper.cleanConnectionDetails(),
            timeout: specHelper.timeout,
            queues: [specHelper.queue],
          },
          jobs,
        );

        worker1.on("error", (error) => {
          throw error;
        });
        worker2.on("error", (error) => {
          throw error;
        });

        await worker1.connect();
        await worker2.connect();

        const startTime = new Date().getTime();
        let completed = 0;

        const onComplete = async function () {
          completed++;
          if (completed === 2) {
            await worker1.end();
            await worker2.end();
            const delta = new Date().getTime() - startTime;
            expect(delta).toBeLessThan(jobDelay * 3);
            resolve(null);
          }
        };

        worker1.on("success", onComplete);
        worker2.on("success", onComplete);

        await queue.enqueue(specHelper.queue, "slowAdd", [1, 2]);
        await queue.enqueue(specHelper.queue, "slowAdd", [3, 4]);

        worker1.start();
        worker2.start();
      });
    });

    describe("lock ownership", () => {
      beforeEach(async () => {
        observed = {};
        worker1 = new Worker(
          {
            connection: specHelper.cleanConnectionDetails(),
            timeout: specHelper.timeout,
            queues: [specHelper.queue],
          },
          jobs,
        );
        await worker1.connect();
        activeQueue = `_direct-queue-${worker1.name}`;
      });

      afterEach(async () => {
        await worker1.end();
        activeQueue = specHelper.queue;
      });

      test("stores a token naming the worker that holds the lock", async () => {
        let value: string | null = null;
        const inspectJobs = {
          inspectLock: {
            plugins: [Plugins.JobLock],
            perform: async () => {
              value = await specHelper.redis.get(lockKey("inspectLock"));
            },
          },
        };
        const worker = new Worker(
          { connection: specHelper.cleanConnectionDetails() },
          inspectJobs,
        );
        await worker.connect();
        activeQueue = `_direct-queue-${worker.name}`;
        await worker.performInline("inspectLock", []);
        await worker.end();

        expect(value!.startsWith(`${worker.name}:`)).toBe(true);
        expect(value!.slice(worker.name.length + 1)).toMatch(/^[0-9a-f]{16}$/);
        expect(await specHelper.redis.exists(lockKey("inspectLock"))).toBe(0);
      });

      test("does not delete a lock that another worker took over", async () => {
        await worker1.performInline("lockTakenMidRun", []);
        expect(await specHelper.redis.get(lockKey("lockTakenMidRun"))).toBe(
          "someone-else",
        );
      });

      test("with renewLock, keeps the lock while a job runs longer than lockTimeout", async () => {
        await worker1.performInline("renewedLock", []);
        expect(observed.exists).toBe(1);
        expect(observed.ttl).toBeGreaterThan(0);
        // released once the job finishes
        expect(await specHelper.redis.exists(lockKey("renewedLock"))).toBe(0);
      });

      test("without renewLock, the lock expires after lockTimeout", async () => {
        await worker1.performInline("unrenewedLock", []);
        expect(observed.exists).toBe(0);
      });

      test("leaves another worker's lock alone when it refuses a job", async () => {
        await specHelper.redis.set(lockKey("withoutReEnqueue"), "other-worker");
        await worker1.performInline("withoutReEnqueue", []);
        expect(await specHelper.redis.get(lockKey("withoutReEnqueue"))).toBe(
          "other-worker",
        );
      });

      test("releases its lock when a later plugin refuses the job", async () => {
        await worker1.performInline("lockThenRefuse", []);
        expect(await specHelper.redis.exists(lockKey("lockThenRefuse"))).toBe(
          0,
        );
      });

      test("stops renewing once the job finishes", async () => {
        await worker1.performInline("renewedLock", []);
        // another worker takes the lock after us; our timer must not extend it
        await specHelper.redis.set(
          lockKey("renewedLock"),
          "next-worker",
          "EX",
          1,
        );
        await sleep(1500);
        expect(await specHelper.redis.exists(lockKey("renewedLock"))).toBe(0);
      });
    });
  });
});
