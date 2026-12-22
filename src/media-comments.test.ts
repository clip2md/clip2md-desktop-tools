import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertFFmpegCapabilities,
  parseVideoPlan,
  netscapeCookies,
  executablePath,
  runTool,
} from "./tools";
import { AuthorizationRequired, type SiteSessions } from "./auth";
import { canonicalDouyinVideoUrl, douyinWorkId } from "./adapters/sites";
import {
  collectComments,
  parseCommentBatch,
  renderComments,
  signBilibili,
  type CommentBatch,
} from "./comments";
import { RendererScriptError } from "./renderer-script";
import { sourcePage } from "./page-source";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

vi.mock("./page-source", () => ({
  sourcePage: vi.fn(),
}));

const mockedSourcePage = vi.mocked(sourcePage);
const dummySessions = {} as SiteSessions;

afterEach(() => {
  mockedSourcePage.mockReset();
});
const source = "https://www.bilibili.com/video/BV1234567890";
const video = {
  url: "https://media.example.test/video.mp4",
  protocol: "https",
  ext: "mp4",
  vcodec: "avc1",
  acodec: "none",
  height: 1080,
};
const audio = {
  url: "https://media.example.test/audio.m4a",
  protocol: "https",
  ext: "m4a",
  vcodec: "none",
  acodec: "aac",
};
describe("complete video planning", () => {
  it("requires local muxing and progress protocols before downloading video", () => {
    expect(() =>
      assertFFmpegCapabilities(
        " E matroska Matroska\n E null Null",
        "Input:\nfile\nOutput:\nfile\npipe\n",
      ),
    ).not.toThrow();
    expect(() =>
      assertFFmpegCapabilities(" E matroska Matroska", "file\npipe"),
    ).toThrow("校验");
  });
  it("selects separate complete tracks and refuses audio-only, oversized resolution, DRM and foreign works", () => {
    expect(
      parseVideoPlan(
        JSON.stringify({
          id: "BV1234567890",
          requested_formats: [video, audio],
        }),
        source,
      ).audio?.url,
    ).toContain("audio");
    for (const info of [
      { id: "BV1234567890", ...audio },
      { id: "other", requested_formats: [video, audio] },
      { id: "BV1234567890", has_drm: true, requested_formats: [video, audio] },
      {
        id: "BV1234567890",
        requested_formats: [{ ...video, height: 2160 }, audio],
      },
      {
        id: "BV1234567890",
        requested_formats: [{ ...video, fragments: [{}] }, audio],
      },
    ])
      expect(() => parseVideoPlan(JSON.stringify(info), source)).toThrow();
  });
  it("writes only user-authorized cookie data and refuses shell command paths", async () => {
    expect(
      netscapeCookies([
        {
          name: "token",
          value: "x",
          domain: ".bilibili.com",
          path: "/",
          secure: true,
        },
      ]),
    ).toContain(".bilibili.com\tTRUE\t/\tTRUE");
    expect(
      netscapeCookies([
        { name: "token\nbad", value: "x", domain: ".bilibili.com", path: "/" },
      ]),
    ).not.toContain("token");
    await expect(executablePath("ffmpeg; injected")).rejects.toThrow();
    await expect(executablePath("/tmp/tool.cmd")).rejects.toThrow();
  });
  it("terminates a real child process when cancelled", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "clipmd-process-test-"),
    );
    const controller = new AbortController();
    const running = runTool(
      process.execPath,
      ["-e", "setInterval(()=>{},1000)"],
      directory,
      controller.signal,
    );
    setTimeout(() => controller.abort(), 100);
    try {
      await expect(running).rejects.toThrow("取消");
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
describe("source-bound first-level comments", () => {
  it("accepts verified empty replies and rejects blocked responses", () => {
    expect(
      parseCommentBatch({
        platform: "bilibili",
        workId: "42",
        url: source,
        payload: { code: 0, data: { replies: null } },
      }),
    ).toEqual([]);
    expect(() =>
      parseCommentBatch({
        platform: "douyin",
        workId: "42",
        url: "https://www.douyin.com/video/42",
        payload: { status_code: 8, comments: [] },
      }),
    ).toThrow();
  });
  it("filters other works and preserves real zero likes without pretending replies are complete", () => {
    const rows = parseCommentBatch({
      platform: "douyin",
      workId: "42",
      url: "https://www.douyin.com/video/42",
      payload: {
        status_code: 0,
        comments: [
          { cid: "1", aweme_id: "other", text: "wrong" },
          {
            cid: "2",
            aweme_id: "42",
            text: "<script>source</script>",
            user: { nickname: "人" },
            digg_count: 0,
          },
        ],
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].likes).toBe(0);
    expect(
      renderComments({
        comments: rows,
        capturedAt: "2026-10-21",
        coverage: "一级评论样本，不代表全量",
      }),
    ).toContain("&lt;script&gt;");
  });
  it("parses authenticated Zhihu answer comments from the v4 comments response", () => {
    const rows = parseCommentBatch({
      platform: "zhihu",
      workId: "1956385824699552759",
      url: "https://www.zhihu.com/question/1/answer/1956385824699552759",
      payload: {
        data: [{
          id: 11304012016,
          resource_type: "answer",
          content: "<p>评论内容</p>",
          created_time: 1759299203,
          vote_count: 2,
          author: { member: { name: "知乎用户" } },
        }],
      },
    });
    expect(rows).toEqual([expect.objectContaining({ id: "11304012016", author: "知乎用户", text: "评论内容", likes: 2 })]);
  });
  it("builds a stable WBI query and removes forbidden signing characters", () => {
    const signed = signBilibili({ oid: "42", note: "a!'()*" }, "key", 1);
    expect(signed).toMatch(/^note=a&oid=42&wts=1&w_rid=[a-f0-9]{32}$/);
  });
  it("accepts a verified zero-comment Douyin payload as an empty comment list without failing", async () => {
    const workId = "7400000000000000001";
    const batch: CommentBatch = {
      platform: "douyin",
      workId,
      url: `https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=${workId}`,
      payload: { status_code: 0, comments: null, total: 0, has_more: 0 },
    };
    expect(parseCommentBatch(batch)).toEqual([]);
    expect(() =>
      parseCommentBatch({
        ...batch,
        payload: { status_code: 0, comments: null, total: 3, has_more: 1 },
      }),
    ).toThrow("未返回评论列表");
    mockedSourcePage.mockImplementationOnce(
      async (_sessions, url, _signal, onCommentBatch) => {
        onCommentBatch?.(batch);
        return { url, html: "", videos: [], audios: [] };
      },
    );
    const result = await collectComments(
      `https://www.douyin.com/video/${workId}`,
      "douyin",
      20,
      dummySessions,
      new AbortController().signal,
    );
    expect(result.comments).toEqual([]);
    expect(result.reportedTotal).toBe(0);
    expect(mockedSourcePage).toHaveBeenCalledTimes(1);
    expect(mockedSourcePage).toHaveBeenCalledWith(
      dummySessions,
      `https://www.douyin.com/video/${workId}`,
      expect.any(AbortSignal),
      expect.any(Function),
    );
  });
  it("accepts and parses Douyin /slides/<id> URLs for comment extraction", async () => {
    const workId = "7400000000000000002";
    const slidesUrl = `https://www.douyin.com/slides/${workId}?from=share`;
    expect(douyinWorkId(slidesUrl)).toBe(workId);
    expect(canonicalDouyinVideoUrl(slidesUrl)).toBe(
      `https://www.douyin.com/slides/${workId}`,
    );
    expect(
      canonicalDouyinVideoUrl(`https://www.iesdouyin.com/share/slides/${workId}/`),
    ).toBe(`https://www.douyin.com/slides/${workId}`);
    mockedSourcePage.mockImplementationOnce(
      async (_sessions, url, _signal, onCommentBatch) => {
        onCommentBatch?.({
          platform: "douyin",
          workId,
          url: `https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=${workId}`,
          payload: {
            status_code: 0,
            total: 1,
            has_more: 0,
            comments: [
              {
                cid: "c-slide-1",
                aweme_id: workId,
                text: "图文轮播评论",
                user: { nickname: "轮播用户" },
                digg_count: 5,
              },
            ],
          },
        });
        return { url, html: "", videos: [], audios: [] };
      },
    );
    const result = await collectComments(
      slidesUrl,
      "douyin",
      20,
      dummySessions,
      new AbortController().signal,
    );
    expect(mockedSourcePage).toHaveBeenCalledTimes(1);
    expect(mockedSourcePage).toHaveBeenCalledWith(
      dummySessions,
      `https://www.douyin.com/slides/${workId}`,
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(result.reportedTotal).toBe(1);
    expect(result.comments).toEqual([
      expect.objectContaining({
        id: "c-slide-1",
        author: "轮播用户",
        text: "图文轮播评论",
        likes: 5,
      }),
    ]);
    mockedSourcePage.mockReset();
    mockedSourcePage
      .mockImplementationOnce(async (_sessions, url) => ({
        url,
        html: "",
        videos: [],
        audios: [],
      }))
      .mockImplementationOnce(async (_sessions, url, _signal, onCommentBatch) => {
        onCommentBatch?.({
          platform: "douyin",
          workId,
          url: `https://www.iesdouyin.com/aweme/v1/web/comment/list/?aweme_id=${workId}`,
          payload: {
            status_code: 0,
            total: 1,
            has_more: 0,
            comments: [
              {
                cid: "c-slide-fallback",
                aweme_id: workId,
                text: "分享页回退评论",
                user: { nickname: "回退用户" },
                digg_count: 2,
              },
            ],
          },
        });
        return { url, html: "", videos: [], audios: [] };
      });
    const fallbackResult = await collectComments(
      slidesUrl,
      "douyin",
      20,
      dummySessions,
      new AbortController().signal,
    );
    expect(mockedSourcePage).toHaveBeenNthCalledWith(
      1,
      dummySessions,
      `https://www.douyin.com/slides/${workId}`,
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(mockedSourcePage).toHaveBeenNthCalledWith(
      2,
      dummySessions,
      `https://www.iesdouyin.com/share/note/${workId}/?from_ssr=1`,
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(fallbackResult.comments).toEqual([
      expect.objectContaining({
        id: "c-slide-fallback",
        text: "分享页回退评论",
      }),
    ]);
  });
  it("preserves RendererScriptError without retrying or swallowing into a generic empty-comment error", async () => {
    const scriptError = new RendererScriptError(
      "douyin.requestComments",
      "ReferenceError",
      "__name is not defined",
    );
    mockedSourcePage.mockRejectedValueOnce(scriptError);
    const failure = await collectComments(
      "https://www.douyin.com/video/7400000000000000003",
      "douyin",
      20,
      dummySessions,
      new AbortController().signal,
    ).catch((error: unknown) => error);
    expect(failure).toBe(scriptError);
    expect(failure).toBeInstanceOf(RendererScriptError);
    expect((failure as Error).message).not.toContain("原站页面未返回可核验的评论");
    expect(mockedSourcePage).toHaveBeenCalledTimes(1);
  });
  it("preserves AuthorizationRequired thrown during sourcePage instead of swallowing it", async () => {
    const authError = new AuthorizationRequired(
      "抖音原站出现验证码或访问验证，请在登录窗口完成验证后重试",
    );
    mockedSourcePage.mockRejectedValue(authError);
    const failure = await collectComments(
      "https://www.douyin.com/video/7400000000000000004",
      "douyin",
      20,
      dummySessions,
      new AbortController().signal,
    ).catch((error: unknown) => error);
    expect(failure).toBe(authError);
    expect(failure).toBeInstanceOf(AuthorizationRequired);
    expect((failure as Error).message).not.toContain("原站页面未返回可核验的评论");
  });
  it("preserves concrete network errors thrown during sourcePage instead of swallowing them", async () => {
    const networkError = new Error("net::ERR_CONNECTION_RESET");
    mockedSourcePage.mockRejectedValue(networkError);
    const failure = await collectComments(
      "https://www.douyin.com/video/7400000000000000005",
      "douyin",
      20,
      dummySessions,
      new AbortController().signal,
    ).catch((error: unknown) => error);
    expect(failure).toBe(networkError);
    expect((failure as Error).message).toBe("net::ERR_CONNECTION_RESET");
    expect((failure as Error).message).not.toContain("原站页面未返回可核验的评论");
  });
});
