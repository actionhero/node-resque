import specHelper from "../utils/specHelper";
import { Queue, Job, Plugin, Worker } from "../../src";
import { CustomPlugin } from "../utils/custom-plugin";

describe("plugins", () => {
  describe("custom plugins", () => {
    test("runs a custom plugin outside of the plugins directory", async () => {
      const jobs = {
        //@ts-ignore
        myJob: {
          plugins: [CustomPlugin],
          perform: async () => {
            throw new Error("should not get here");
          },
        } as Job<any>,
      };

      const queue = new Queue(
        {
          connection: specHelper.cleanConnectionDetails(),
          queue: specHelper.queue,
        },
        jobs,
      );

      await queue.connect();
      const enqueueResponse = await queue.enqueue(
        specHelper.queue,
        "myJob",
        [1, 2],
      );
      expect(enqueueResponse).toBe(false);
      const length = await queue.length(specHelper.queue);
      expect(length).toBe(0);
      await queue.end();
    });

    describe("refused hooks", () => {
      let calls: string[] = [];

      const recorder = (id: string, refuse: "enqueue" | "perform" | null) =>
        class extends Plugin {
          async beforeEnqueue() {
            calls.push(`${id}:beforeEnqueue`);
            return refuse !== "enqueue";
          }
          async afterEnqueue() {
            return true;
          }
          async beforePerform() {
            calls.push(`${id}:beforePerform`);
            return refuse !== "perform";
          }
          async afterPerform() {
            calls.push(`${id}:afterPerform`);
            return true;
          }
          async enqueueRefused() {
            calls.push(`${id}:enqueueRefused`);
          }
          async performRefused() {
            calls.push(`${id}:performRefused`);
          }
        };

      const jobs = {
        refusedOnEnqueue: {
          plugins: [
            recorder("a", null),
            recorder("b", "enqueue"),
            recorder("c", null),
          ],
          perform: async () => {},
        } as Job<any>,
        refusedOnPerform: {
          plugins: [
            recorder("a", null),
            recorder("b", "perform"),
            recorder("c", null),
          ],
          perform: async () => {
            throw new Error("should not get here");
          },
        } as Job<any>,
      };

      beforeEach(() => {
        calls = [];
      });

      test("enqueueRefused is called on the plugins that allowed the job before one refused", async () => {
        const queue = new Queue(
          { connection: specHelper.cleanConnectionDetails() },
          jobs,
        );
        await queue.connect();
        const enqueued = await queue.enqueue(
          specHelper.queue,
          "refusedOnEnqueue",
          [],
        );
        await queue.end();

        expect(enqueued).toBe(false);
        expect(calls).toEqual([
          "a:beforeEnqueue",
          "b:beforeEnqueue",
          "a:enqueueRefused",
        ]);
      });

      test("performRefused is called on every plugin when one refuses to perform", async () => {
        const worker = new Worker(
          { connection: specHelper.cleanConnectionDetails() },
          jobs,
        );
        await worker.connect();
        await worker.performInline("refusedOnPerform", []);
        await worker.end();

        expect(calls).toEqual([
          "a:beforePerform",
          "b:beforePerform",
          "a:performRefused",
          "b:performRefused",
          "c:performRefused",
        ]);
      });
    });
  });
});
