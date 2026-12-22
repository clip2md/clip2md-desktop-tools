import { describe, expect, it, vi } from "vitest";
import { clearAllJobs, clearFailedJobs, enqueue, jobKey, jobOutcome, jobStateLabel, readQueueState, pauseQueueForUpdate, queueCounts, serializeQueueState, MAX_QUEUE_SERIALIZED_BYTES } from "./queue";
import { normalizeSettings, platformFor, supportsFeature } from "./config";
import type { TaskContext } from "./companion-protocol";
const context: TaskContext = {
  bindingScope: "a".repeat(64),
  taskId: 42,
  sourceUrl: "https://www.bilibili.com/video/BV1234567890",
  contentVersion: "1:1",
  notePath: "Notes/a.md",
  daily: false,
};
describe("durable companion queue", () => {
  it("keeps platforms opt-in and gives generic pages only article defaults", () => {
    const settings = normalizeSettings({});
    expect(
      Object.entries(settings.platforms).filter(([platform])=>platform!=='web')
        .flatMap(([,flags])=>Object.values(flags))
        .every((v) => v === false),
    ).toBe(true);
    expect(Object.values(settings.platformEnabled).every(value=>!value)).toBe(true);
    expect(settings.platforms.web).toEqual({metadata:true,article:true,images:true,video:false,comments:false,subtitles:false,files:false});
    expect(platformFor("https://bilibili.com.evil.test/video/42")).toBe("web");
    expect(platformFor(context.sourceUrl)).toBe("bilibili");
    expect(supportsFeature("web", "comments")).toBe(false);
    expect(normalizeSettings({ commentLimit: 9999 }).commentLimit).toBe(1000);
  });
  it("deduplicates events, remembers completed downloads and permits explicit refresh", () => {
    const state = readQueueState(null);
    expect(enqueue(state, context, "video")).toBe(true);
    expect(enqueue(state, context, "video")).toBe(true);
    expect(state.jobs).toHaveLength(1);
    state.jobs[0].status = "complete";
    expect(enqueue(state, context, "video")).toBe(false);
    expect(enqueue(state, context, "video", true)).toBe(true);
    expect(
      enqueue(state, { ...context, bindingScope: "b".repeat(64) }, "video"),
    ).toBe(true);
    expect(state.jobs).toHaveLength(2);
  });
  it("recovers an interrupted job but leaves authorization and cancellation decisions intact", () => {
    const state = readQueueState(null);
    enqueue(state, context, "metadata");
    state.jobs[0].status = "running";
    expect(readQueueState(state).jobs[0].status).toBe("queued");
    state.jobs[0].status = "waiting-auth";
    expect(readQueueState(state).jobs[0].status).toBe("waiting-auth");
    state.jobs[0].status = "cancelled";
    expect(enqueue(state, context, "metadata")).toBe(false);
  });
  it("rejects corrupt identities and does not reconstruct a queue from malformed state", () => {
    const state = readQueueState(null);
    enqueue(state, context, "comments");
    state.jobs[0].key = "fake";
    expect(() => readQueueState(state)).toThrow();
    expect(() =>
      readQueueState({ version: 1, jobs: "bad", properties: {} }),
    ).toThrow();
    expect(jobKey(context, "metadata")).not.toBe(jobKey(context, "comments"));
  });
  it("requeues changed metadata without automatically redownloading completed video", () => {
    const state = readQueueState(null);
    enqueue(state, context, "metadata");
    state.jobs[0].status = "complete";
    expect(
      enqueue(state, { ...context, contentVersion: "1:2" }, "metadata"),
    ).toBe(true);
    expect(state.jobs[0].context.contentVersion).toBe("1:2");
  });
});

describe("update pause", () => {
  it.each([true, false])(
    "only requeues interrupted work when its binding is still current (%s)",
    async (current) => {
      const state = readQueueState(null);
      enqueue(state, context, "video");
      state.jobs[0].status = "running";
      const controller = new AbortController();
      controller.signal.addEventListener("abort", () => {
        state.jobs[0].status = "cancelled";
      });
      await pauseQueueForUpdate(
        state,
        controller,
        Promise.resolve(),
        () => current,
      );
      expect(state.jobs[0].status).toBe(current ? "queued" : "cancelled");
    },
  );
  it("preserves a user cancellation that happened before the update pause", async () => {
    const state = readQueueState(null);
    enqueue(state, context, "video");
    state.jobs[0].status = "cancelled";
    const controller = new AbortController();
    controller.abort();
    await pauseQueueForUpdate(state, controller, Promise.resolve(), () => true);
    expect(state.jobs[0].status).toBe("cancelled");
  });
});

describe("queue clearing", () => {
  it("clears the visible failed bucket, including cancelled jobs, only for the selected binding", () => {
    const state = readQueueState(null);
    enqueue(state, context, "video");
    enqueue(state, { ...context, bindingScope: "b".repeat(64) }, "video");
    enqueue(state, context, "images");
    state.jobs[0].status = "failed";
    state.jobs[1].status = "cancelled";
    state.jobs[2].status = "complete";
    expect(queueCounts(state.jobs.filter(job => job.context.bindingScope === context.bindingScope))).toEqual({
      "in-progress": 0,
      failed: 1,
      complete: 1,
    });
    const cleared = clearFailedJobs(state.jobs, context.bindingScope);
    expect(cleared).toHaveLength(2);
    expect(cleared.map(job => job.status)).toEqual(["cancelled", "complete"]);
  });
  it("aborts active work and clears every task in the selected binding", () => {
    const state = readQueueState(null);
    enqueue(state, context, "video");
    enqueue(state, context, "article");
    enqueue(state, { ...context, bindingScope: "b".repeat(64) }, "video");
    const abort = vi.fn();
    expect(clearAllJobs(state.jobs, context.bindingScope, abort)).toHaveLength(1);
    expect(abort).toHaveBeenCalledOnce();
  });
});

describe("queue persistence limits", () => {
  it("rejects a serialized queue larger than the local storage budget", () => {
    const state = readQueueState(null);
    state.properties = Object.fromEntries(
      Array.from({ length: 500 }, (_, index) => [
        `source_title_${index}`,
        { source_title: "x".repeat(10000) },
      ]),
    );
    expect(() => serializeQueueState(state)).toThrow("本机素材队列过大");
    expect(MAX_QUEUE_SERIALIZED_BYTES).toBe(4 * 1024 * 1024);
  });
});

describe("granular job outcomes and backwards compatibility", () => {
  it("derives jobOutcome and jobStateLabel across collected, skipped, saved-unlinked, retrying, failed and active states", () => {
    const now = 1_700_000_000_000;
    expect(jobOutcome({ status: "complete" }, now)).toBe("collected");
    expect(jobStateLabel({ status: "complete" }, now)).toBe("已采集");

    expect(
      jobOutcome(
        {
          status: "complete",
          saved: { skipped: true, skipReason: "图文不含视频", properties: {}, assets: [], files: [] },
        },
        now,
      ),
    ).toBe("skipped");
    expect(
      jobStateLabel(
        {
          status: "complete",
          saved: { skipped: true, skipReason: "图文不含视频", properties: {}, assets: [], files: [] },
        },
        now,
      ),
    ).toBe("已跳过");
    expect(jobOutcome({ status: "complete", outcome: "skipped" }, now)).toBe("skipped");
    expect(jobStateLabel({ status: "complete", outcome: "skipped" }, now)).toBe("已跳过");

    expect(jobOutcome({ status: "complete", outcome: "saved-unlinked" }, now)).toBe("saved-unlinked");
    expect(jobStateLabel({ status: "complete", outcome: "saved-unlinked" }, now)).toBe("已保存未关联");
    expect(jobOutcome({ status: "waiting-write" }, now)).toBe("saved-unlinked");
    expect(jobStateLabel({ status: "waiting-write" }, now)).toBe("已保存未关联");

    expect(jobOutcome({ status: "queued", retryCount: 1 }, now)).toBe("retrying");
    expect(jobStateLabel({ status: "queued", retryCount: 1 }, now)).toBe("待重试");
    expect(jobOutcome({ status: "queued", retryCount: 0, nextAttemptAt: now + 60_000 }, now)).toBe("retrying");
    expect(jobStateLabel({ status: "queued", retryCount: 0, nextAttemptAt: now + 60_000 }, now)).toBe("待重试");

    expect(jobOutcome({ status: "queued", retryCount: 0 }, now)).toBeUndefined();
    expect(jobStateLabel({ status: "queued", retryCount: 0 }, now)).toBe("排队中");
    expect(jobOutcome({ status: "running" }, now)).toBeUndefined();
    expect(jobStateLabel({ status: "running" }, now)).toBe("采集中");
    expect(jobOutcome({ status: "waiting-auth" }, now)).toBeUndefined();
    expect(jobStateLabel({ status: "waiting-auth" }, now)).toBe("等待授权");
    expect(jobOutcome({ status: "cancelled" }, now)).toBeUndefined();
    expect(jobStateLabel({ status: "cancelled" }, now)).toBe("已停止");
    expect(jobOutcome({ status: "failed" }, now)).toBe("failed");
    expect(jobStateLabel({ status: "failed" }, now)).toBe("失败");
  });

  it("persists saved.skipped, saved.skipReason and outcome while rejecting invalid values", () => {
    const state = readQueueState(null);
    enqueue(state, context, "video");
    state.jobs[0].status = "complete";
    state.jobs[0].outcome = "skipped";
    state.jobs[0].message = "抖音图文作品不含视频，已跳过视频采集。";
    state.jobs[0].saved = {
      skipped: true,
      skipReason: "抖音图文作品不含视频，已跳过视频采集。",
      properties: {},
      assets: ["Notes/_local/42/42-本地资料.md"],
      files: [],
    };
    const roundTripped = readQueueState(JSON.parse(serializeQueueState(state)));
    expect(roundTripped.jobs[0].outcome).toBe("skipped");
    expect(roundTripped.jobs[0].saved?.skipped).toBe(true);
    expect(roundTripped.jobs[0].saved?.skipReason).toBe("抖音图文作品不含视频，已跳过视频采集。");

    // Re-enqueuing clears the previous outcome.
    expect(enqueue(roundTripped, context, "video", true)).toBe(true);
    expect(roundTripped.jobs[0].outcome).toBeUndefined();

    // Validation rejects malformed outcome, skipped flag and oversized skipReason.
    const badOutcome = JSON.parse(serializeQueueState(state));
    badOutcome.jobs[0].outcome = "unknown-outcome";
    expect(() => readQueueState(badOutcome)).toThrow();

    const badSkipped = JSON.parse(serializeQueueState(state));
    badSkipped.jobs[0].saved.skipped = "yes";
    expect(() => readQueueState(badSkipped)).toThrow();

    const longSkipReason = JSON.parse(serializeQueueState(state));
    longSkipReason.jobs[0].saved.skipReason = "x".repeat(513);
    expect(() => readQueueState(longSkipReason)).toThrow();
  });

  it("reads legacy persisted queue JSON that omits outcome, saved.skipped, saved.skipReason, retryCount and cloudStatus", () => {
    const legacyJson = {
      version: 1,
      properties: {},
      jobs: [
        {
          key: jobKey(context, "images"),
          context,
          feature: "images",
          status: "complete",
          message: "素材与关联已保存",
          attempts: 1,
          saved: {
            properties: {},
            assets: ["Notes/_local/42/42-image-aaaaaaaaaaaaaaaa.jpg"],
            files: [
              {
                path: "Notes/_local/42/42-image-aaaaaaaaaaaaaaaa.jpg",
                sha256: "a".repeat(64),
              },
            ],
          },
        },
      ],
    };
    const restored = readQueueState(legacyJson);
    expect(restored.jobs).toHaveLength(1);
    expect(restored.jobs[0].outcome).toBeUndefined();
    expect(restored.jobs[0].saved?.skipped).toBeUndefined();
    expect(restored.jobs[0].saved?.skipReason).toBeUndefined();
    expect(restored.jobs[0].retryCount).toBe(0);
    expect(restored.jobs[0].cloudStatus).toBe("unknown");
    expect(jobOutcome(restored.jobs[0])).toBe("collected");
    expect(jobStateLabel(restored.jobs[0])).toBe("已采集");
  });
});
