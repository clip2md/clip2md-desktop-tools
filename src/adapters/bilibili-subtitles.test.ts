import { describe, expect, it, vi } from "vitest";
import { bilibiliSubtitleMarkdown } from "./bilibili-subtitles";
import { bilibiliLink, bilibiliVideoPlan, orderBilibiliMediaUrls, resolveSiteLink, type SiteReaders } from "./site-link";

const cue = (from: number, to: number, content = "来源字幕") => ({
  from,
  to,
  content,
});
const url = "https://www.bilibili.com/video/BV17x411w7KC?p=2";
const signal = () => new AbortController().signal;
function readers(payloads: any[]): SiteReaders {
  return { page: vi.fn(), json: vi.fn(async () => payloads.shift()) };
}
const view = () => ({
  code: 0,
  data: {
    bvid: "BV17x411w7KC",
    cid: 1,
    title: "原视频",
    duration: 999,
    pages: [
      { page: 1, cid: 1, duration: 300 },
      { page: 2, cid: 2, duration: 10 },
    ],
  },
});
const player = (
  tracks: any[] = [
    { lan: "zh-CN", subtitle_url: "https://cdn.example/one.json" },
  ],
) => ({ code: 0, data: { cid: 2, subtitle: { subtitles: tracks } } });

describe("Bilibili source subtitle timeline", () => {
  it("keeps fractional cue starts, overlapping cues and a silent tail without inventing coverage", () => {
    expect(
      bilibiliSubtitleMarkdown({ body: [cue(1.9, 4), cue(3, 5)] }, 100),
    ).toBe("[00:00:01] 来源字幕\n\n[00:00:03] 来源字幕");
  });
  it("allows equal cue starts and a one-second source-duration rounding margin", () => {
    expect(
      bilibiliSubtitleMarkdown({ body: [cue(9, 10.8), cue(9, 11)] }, 10),
    ).toBeTruthy();
  });
  it("preserves escaping and multi-hour timestamps in existing subtitle notes", () => {
    expect(
      bilibiliSubtitleMarkdown({
        body: [cue(360001, 360002, "<原文> [引用] *字* `码`")],
      }),
    ).toBe("[100:00:01] \\<原文\\> \\[引用\\] \\*字\\* \\`码\\`");
  });
  it.each([undefined, NaN, Infinity, 0, -1])(
    "does not fabricate a duration bound when the selected duration is unknown: %s",
    (duration) => {
      expect(
        bilibiliSubtitleMarkdown({ body: [cue(100, 102)] }, duration),
      ).toBeTruthy();
    },
  );
  it.each([
    [cue(12, 13)],
    [cue(9, 11.01)],
    [cue(4, 5), cue(3, 4)],
    [cue(-1, 2)],
    [cue(1, 0)],
    [cue(NaN, 3)],
    [cue(1, Infinity)],
    [cue(1e100, 1e100)],
    [cue(1, 2, " ")],
    [null],
    [{ from: "1", to: 2, content: "来源字幕" }],
    [cue(0, 1), { to: 3, content: "缺时间" }],
  ])(
    "rejects an invalid track as a whole rather than silently dropping a bad cue: %#",
    (...rows) => {
      expect(bilibiliSubtitleMarkdown({ body: rows }, 10)).toBeUndefined();
    },
  );
  it.each([
    {},
    { body: [] },
    { body: "not an array" },
    { body: new Array(100001).fill(cue(0, 1)) },
  ])("does not accept an empty or over-budget transcript %#", (payload) => {
    expect(bilibiliSubtitleMarkdown(payload)).toBeUndefined();
  });
  it("tries the next advertised track after a timeline exceeds the selected part, skipping malformed descriptors", async () => {
    const io = readers([
      view(),
      player([
        null,
        { lan: "en", subtitle_url: "https://cdn.example/two.json" },
        { lan: "zh-CN", subtitle_url: "https://cdn.example/one.json" },
      ]),
      { body: [cue(15, 16, "其他分P字幕")] },
      { body: [cue(1, 3, "当前分P字幕")] },
    ]);
    const result = await bilibiliLink(url, signal(), io);
    expect(result.content.markdown).toContain("当前分P字幕");
    expect(result.content.markdown).not.toContain("其他分P");
    expect(result.content.duration_seconds).toBe(10);
    expect(result.content.transcription_source).toBe("bilibili_subtitles");
    expect(result.content.warnings).toHaveLength(1);
    expect(result.media).toBeUndefined();
    expect(
      vi
        .mocked(io.json)
        .mock.calls.map((call) => call[0])
        .slice(2),
    ).toEqual(["https://cdn.example/one.json", "https://cdn.example/two.json"]);
  });
  it("falls back to public media after a malformed timeline without retaining any partial subtitle body", async () => {
    const io = readers([
      view(),
      player(),
      { body: [cue(0, 1, "不应保留"), cue(30, 31)] },
      {
        code: 0,
        data: {
          cid: 2,
          dash: { audio: [{ baseUrl: "https://cdn.example/full.m4a" }] },
        },
      },
    ]);
    const result = await bilibiliLink(url, signal(), io);
    expect(result.content.markdown).toBe("");
    expect(result.content.transcription_source).toBeUndefined();
    expect(result.media?.url).toBe("https://cdn.example/full.m4a");
    expect(result.media?.expectedDurationSeconds).toBe(10);
    expect(result.content.warnings).toHaveLength(1);
  });
  it("does not use total collection duration when the selected part lacks duration", async () => {
    const data = view();
    delete (data.data.pages[1] as any).duration;
    const io = readers([data, player(), { body: [cue(1000, 1002)] }]);
    const result = await bilibiliLink(url, signal(), io);
    expect(result.content.duration_seconds).toBeUndefined();
    expect(result.content.transcription_source).toBe("bilibili_subtitles");
    expect(result.content.warnings).toBeUndefined();
  });
  it("prioritizes UPOS mirror URLs ahead of PCDN hosts while preserving PCDN as fallback", async () => {
    expect(
      orderBilibiliMediaUrls([
        "https://xy123.mcdn.bilivideo.cn/a.m4s",
        "https://cn-gd-ct.bilivideo.com/b.m4s",
        "https://upos-sz-mirrorcos.bilivideo.com/c.m4s",
      ]),
    ).toEqual([
      "https://upos-sz-mirrorcos.bilivideo.com/c.m4s",
      "https://cn-gd-ct.bilivideo.com/b.m4s",
      "https://xy123.mcdn.bilivideo.cn/a.m4s",
    ]);
    const io = readers([
      view(),
      player([]),
      {
        code: 0,
        data: {
          cid: 2,
          dash: {
            audio: [
              {
                bandwidth: 64000,
                baseUrl: "https://xy123.mcdn.bilivideo.cn/audio.m4s",
                backupUrl: ["https://upos-sz-mirrorcos.bilivideo.com/audio.m4s"],
              },
            ],
          },
        },
      },
    ]);
    const result = await bilibiliLink(url, signal(), io);
    expect(result.media?.url).toBe("https://upos-sz-mirrorcos.bilivideo.com/audio.m4s");
    expect(result.media?.alternatives).toEqual([
      "https://xy123.mcdn.bilivideo.cn/audio.m4s",
    ]);
  });
  it("builds a Bilibili video plan from playurl with UPOS backup mirrors prioritized over PCDN", async () => {
    const io: SiteReaders = {
      page: vi.fn(),
      resolve: vi.fn(async () => "https://www.bilibili.com/video/BV17x411w7KC?p=2"),
      json: vi.fn()
        .mockResolvedValueOnce(view())
        .mockResolvedValueOnce({
          code: 0,
          data: {
            cid: 2,
            dash: {
              video: [
                {
                  height: 2160,
                  codecs: "avc1.640033",
                  bandwidth: 9000000,
                  baseUrl: "https://upos-sz-mirrorcos.bilivideo.com/4k.m4s",
                },
                {
                  height: 1080,
                  codecs: "av01.0.08M.08",
                  bandwidth: 1500000,
                  baseUrl: "https://xy99.mcdn.bilivideo.cn/1080-av1.m4s",
                  backupUrl: ["https://upos-sz-mirrorhw.bilivideo.com/1080-av1.m4s"],
                },
                {
                  height: 1080,
                  codecs: "avc1.640033",
                  bandwidth: 1800000,
                  baseUrl: "https://xy88.mcdn.bilivideo.cn/1080-avc.m4s",
                  backupUrl: ["https://upos-sz-mirrorcos.bilivideo.com/1080-avc.m4s"],
                },
              ],
              audio: [
                {
                  bandwidth: 128000,
                  baseUrl: "https://xy77.mcdn.bilivideo.cn/audio.m4s",
                  backupUrl: ["https://upos-sz-estgoss.bilivideo.com/audio.m4s"],
                },
              ],
            },
          },
        }),
    };
    const plan = await bilibiliVideoPlan("https://bili2233.cn/50uAK4Q", signal(), io);
    expect(plan.duration).toBe(10);
    expect(plan.video.url).toBe("https://upos-sz-mirrorcos.bilivideo.com/1080-avc.m4s");
    expect(plan.video.alternatives).toEqual([
      "https://upos-sz-mirrorhw.bilivideo.com/1080-av1.m4s",
      "https://xy88.mcdn.bilivideo.cn/1080-avc.m4s",
      "https://xy99.mcdn.bilivideo.cn/1080-av1.m4s",
    ]);
    expect(plan.audio?.url).toBe("https://upos-sz-estgoss.bilivideo.com/audio.m4s");
    expect(plan.audio?.alternatives).toEqual([
      "https://xy77.mcdn.bilivideo.cn/audio.m4s",
    ]);
  });
  it("resolves bili2233.cn short links through the Bilibili adapter", async () => {
    const io: SiteReaders = {
      page: vi.fn(async () => ({
        url: "https://www.bilibili.com/video/BV17x411w7KC?p=2",
        html: "<html></html>",
      })),
      json: vi.fn()
        .mockResolvedValueOnce(view())
        .mockResolvedValueOnce(player())
        .mockResolvedValueOnce({ body: [cue(1, 3, "短链字幕")] }),
    };
    const result = await resolveSiteLink("https://bili2233.cn/50uAK4Q", signal(), false, io);
    expect(result.content.markdown).toContain("短链字幕");
    expect(io.page).toHaveBeenCalledWith("https://bili2233.cn/50uAK4Q", expect.any(AbortSignal));
  });
  it("prioritizes fitting video+audio DASH streams under maxBytes and preserves lower quality tiers despite many 1080p mirrors", async () => {
    const MiB = 1024 * 1024;
    const tenSecondsToBps = (bytes: number) => Math.ceil((bytes * 8) / 10);
    const makeIo = () =>
      readers([
        view(),
        {
          code: 0,
          data: {
            cid: 2,
            dash: {
              video: [
                {
                  id: 80,
                  height: 1080,
                  codecs: "avc1.640033",
                  bandwidth: tenSecondsToBps(9 * MiB),
                  baseUrl: "https://upos-sz-mirrorcos.bilivideo.com/1080-1.m4s",
                  backupUrl: [
                    "https://upos-sz-mirrorcos.bilivideo.com/1080-2.m4s",
                    "https://upos-sz-mirrorcos.bilivideo.com/1080-3.m4s",
                    "https://upos-sz-mirrorcos.bilivideo.com/1080-4.m4s",
                    "https://upos-sz-mirrorcos.bilivideo.com/1080-5.m4s",
                    "https://upos-sz-mirrorcos.bilivideo.com/1080-6.m4s",
                    "https://upos-sz-mirrorcos.bilivideo.com/1080-7.m4s",
                    "https://upos-sz-mirrorcos.bilivideo.com/1080-8.m4s",
                  ],
                },
                {
                  id: 64,
                  height: 720,
                  codecs: "avc1.64001f",
                  bandwidth: tenSecondsToBps(8.5 * MiB),
                  baseUrl: "https://upos-sz-mirrorhw.bilivideo.com/720-1.m4s",
                },
                {
                  id: 32,
                  height: 480,
                  codecs: "avc1.64001e",
                  bandwidth: tenSecondsToBps(5 * MiB),
                  baseUrl: "https://upos-sz-estgoss.bilivideo.com/480-1.m4s",
                  backupUrl: ["https://upos-sz-mirrorcos.bilivideo.com/480-2.m4s"],
                },
                {
                  id: 16,
                  height: 360,
                  codecs: "avc1.64001e",
                  bandwidth: tenSecondsToBps(3 * MiB),
                  baseUrl: "https://upos-sz-mirrorcos.bilivideo.com/360-1.m4s",
                },
              ],
              audio: [
                {
                  id: 30280,
                  bandwidth: tenSecondsToBps(2 * MiB),
                  baseUrl: "https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s",
                },
              ],
            },
          },
        },
      ]);
    // With maxBytes = 10 MiB: 1080p (9 MiB + 2 MiB) and 720p (8.5 + 2) overflow,
    // so 480p (5 + 2 <= 10) is ordered first ahead of 360p and oversized tiers.
    const budgeted = await bilibiliVideoPlan(url, signal(), makeIo(), {
      maxBytes: 10 * MiB,
    });
    const budgetedUrls = [budgeted.video.url, ...(budgeted.video.alternatives || [])];
    expect(budgeted.video.url).toBe("https://upos-sz-estgoss.bilivideo.com/480-1.m4s");
    expect(budgetedUrls.indexOf("https://upos-sz-estgoss.bilivideo.com/480-1.m4s")).toBeLessThan(
      budgetedUrls.indexOf("https://upos-sz-mirrorcos.bilivideo.com/1080-1.m4s"),
    );
    expect(budgetedUrls).toContain("https://upos-sz-mirrorcos.bilivideo.com/360-1.m4s");
    expect(budgetedUrls.length).toBeLessThanOrEqual(8);

    // Even without maxBytes, 8 mirrors of 1080p must NOT evict 720p/480p/360p tiers.
    const unbudgeted = await bilibiliVideoPlan(url, signal(), makeIo());
    const unbudgetedUrls = [
      unbudgeted.video.url,
      ...(unbudgeted.video.alternatives || []),
    ];
    expect(unbudgeted.video.url).toBe("https://upos-sz-mirrorcos.bilivideo.com/1080-1.m4s");
    expect(unbudgetedUrls).toContain("https://upos-sz-mirrorhw.bilivideo.com/720-1.m4s");
    expect(unbudgetedUrls).toContain("https://upos-sz-estgoss.bilivideo.com/480-1.m4s");
    expect(unbudgetedUrls).toContain("https://upos-sz-mirrorcos.bilivideo.com/360-1.m4s");
    expect(unbudgetedUrls).toHaveLength(8);
  });
  it.each([
    [
      cue(0, 2, "♪ 音乐 ♪"),
      cue(3, 5, "♪ 音乐 ♪"),
      cue(6, 9, "♪ 音乐 ♪"),
    ],
    [cue(0, 2, "[背景音乐]"), cue(3, 5, "（BGM）"), cue(6, 8, "[Applause]")],
    [cue(0, 2, "🎵 🎶"), cue(3, 5, "(Music)"), cue(6, 8, "...")],
  ])(
    "rejects music-only or non-speech Bilibili subtitle tracks: %#",
    (...rows) => {
      expect(bilibiliSubtitleMarkdown({ body: rows }, 10)).toBeUndefined();
    },
  );
  it("keeps Bilibili subtitle tracks that combine music markers with real spoken cues", () => {
    expect(
      bilibiliSubtitleMarkdown(
        {
          body: [
            cue(0, 2, "♪ 音乐 ♪"),
            cue(3, 6, "这首音乐非常适合用来演示字幕过滤"),
            cue(7, 9, "♪ 音乐 ♪"),
          ],
        },
        10,
      ),
    ).toContain("这首音乐非常适合用来演示字幕过滤");
  });
  it("falls back from a music-only Bilibili subtitle track to audio media for local transcription", async () => {
    const io = readers([
      view(),
      player(),
      {
        body: [
          cue(0, 2, "♪ 音乐 ♪"),
          cue(3, 5, "♪ 音乐 ♪"),
          cue(6, 9, "♪ 音乐 ♪"),
        ],
      },
      {
        code: 0,
        data: {
          cid: 2,
          dash: {
            audio: [
              {
                baseUrl: "https://upos-sz-mirrorcosov.bilivideo.com/audio.m4s",
              },
            ],
          },
        },
      },
    ]);
    const result = await bilibiliLink(url, signal(), io);
    expect(result.content.markdown).toBe("");
    expect(result.content.transcription_source).toBeUndefined();
    expect(result.media?.url).toBe(
      "https://upos-sz-mirrorcosov.bilivideo.com/audio.m4s",
    );
    expect(result.content.warnings).toHaveLength(1);
  });
});
