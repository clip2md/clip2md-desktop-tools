import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import dns from "node:dns/promises";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
const get = vi.hoisted(() => vi.fn());
vi.mock("node:https", () => ({ default: { get } }));
import {
  downloadPublicMedia,
  MediaCandidateUnavailable,
} from "./media-download";
import { downloadMediaCandidates } from "../collector";
import { generateWechatChannelsDecryptorBytes } from "./wechat-channels-decrypt";
const directories: string[] = [];
const header = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.alloc(4),
  Buffer.from("WAVE"),
  Buffer.alloc(52),
]);
async function directory() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clip2md-stream-"));
  directories.push(dir);
  return dir;
}
function sources(
  rows: Array<{
    status?: number;
    headers?: Record<string, string>;
    chunks: AsyncIterable<Buffer> | Buffer[];
  }>,
) {
  const responses: Array<
    Readable & { statusCode: number; headers: Record<string, string> }
  > = [];
  get.mockImplementation((_url: any, options: any, callback: any) => {
    const row = rows.shift();
    if (!row) throw new Error("unexpected request");
    const response = Object.assign(
      Readable.from(row.chunks, { signal: options.signal }),
      {
        statusCode: row.status ?? 200,
        headers: row.headers ?? { "content-type": "audio/wav" },
      },
    );
    responses.push(response);
    const request = Object.assign(new EventEmitter(), {
      destroy: (error: Error) => {
        response.destroy(error);
      },
    });
    queueMicrotask(() => callback(response));
    return request;
  });
  return responses;
}
beforeEach(() => {
  get.mockReset();
  vi.spyOn(dns, "lookup").mockImplementation(
    async () => [{ address: "8.8.8.8", family: 4 }] as never,
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0))
    await fs.rm(dir, { recursive: true, force: true });
});
it("streams a media file larger than 50 MiB to disk, reports real byte progress and verifies its exact digest", async () => {
  const dir = await directory(),
    chunk = Buffer.alloc(64 * 1024, 17),
    expected = createHash("sha256").update(header);
  async function* chunks() {
    yield header;
    for (let i = 0; i < 832; i++) {
      expected.update(chunk);
      yield chunk;
    }
  }
  sources([{ chunks: chunks() }]);
  const progress = vi.fn();
  const result = await downloadPublicMedia(
    "https://media.example/file",
    new AbortController().signal,
    "https://source.example/post?secret=no",
    dir,
    progress,
  );
  expect(result.bytes).toBe(header.length + 832 * chunk.length);
  expect(result.bytes).toBeGreaterThan(50 * 1024 ** 2);
  expect(result.sha256).toBe(expected.digest("hex"));
  expect((await fs.stat(result.path)).size).toBe(result.bytes);
  expect(progress.mock.calls.at(-1)?.[0]).toBe(result.bytes);
  expect(await fs.readdir(dir)).toEqual(["site-input.wav"]);
  expect(get.mock.calls[0][1].headers.Referer).toBe("https://source.example/");
});
it("uses the YouTube browser profile when downloading googlevideo media", async () => {
  const dir = await directory();
  sources([{ chunks: [header] }]);
  await downloadPublicMedia(
    "https://rr3---sn.googlevideo.com/videoplayback?mime=video%2Fmp4",
    new AbortController().signal,
    "https://www.youtube.com/watch?v=video",
    dir,
  );
  expect(get.mock.calls[0][1].headers).toMatchObject({
    Referer: "https://www.youtube.com/",
    "User-Agent": expect.stringContaining("Chrome/150.0.7871.250"),
  });
});
it("decrypts the leading bytes of a WeChat Channels media stream", async () => {
  const dir = await directory();
  const plain = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.alloc(131_072 - 12, 0x2a),
    Buffer.alloc(64, 0x7f),
  ]);
  const key = "987654321";
  const encrypted = Buffer.from(plain);
  const stream = generateWechatChannelsDecryptorBytes(key, 131_072);
  for (let index = 0; index < stream.length; index++)
    encrypted[index] ^= stream[index];
  sources([
    {
      headers: { "content-type": "video/mp4" },
      chunks: [
        encrypted.subarray(0, 17),
        encrypted.subarray(17, 65_537),
        encrypted.subarray(65_537),
      ],
    },
  ]);
  const result = await downloadPublicMedia(
    "https://finder.video.qq.com/251/20302/stodownload?token=signed",
    new AbortController().signal,
    "https://channels.weixin.qq.com/",
    dir,
    undefined,
    { decryptKey: key },
  );
  expect(result.extension).toBe("mp4");
  expect(result.bytes).toBe(plain.length);
  expect(result.sha256).toBe(createHash("sha256").update(plain).digest("hex"));
  expect(await fs.readFile(result.path)).toEqual(plain);
});
it.each(["length", "overflow", "html", "partial", "truncated"])(
  "does not replace an existing cache or publish partial media on %s",
  async (mode) => {
    const dir = await directory(),
      prior = path.join(dir, "site-input.wav");
    await fs.writeFile(prior, "previous cache");
    sources([
      {
        status: mode === "partial" ? 206 : 200,
        headers: {
          "content-type": mode === "html" ? "text/html" : "audio/wav",
          ...(mode === "length"
            ? { "content-length": "9999" }
            : mode === "truncated"
              ? { "content-length": "100" }
              : {}),
        },
        chunks: [header],
      },
    ]);
    await expect(
      downloadPublicMedia(
        "https://media.example/file",
        new AbortController().signal,
        "https://source.example/",
        dir,
        () => undefined,
        { maxBytes: mode === "overflow" ? 32 : 1024 },
      ),
    ).rejects.toThrow();
    expect(await fs.readFile(prior, "utf8")).toBe("previous cache");
    expect(await fs.readdir(dir)).toEqual(["site-input.wav"]);
  },
);
it("stops a download after progress without publishing its partial bytes", async () => {
  const dir = await directory(),
    controller = new AbortController();
  sources([{ chunks: [header, Buffer.alloc(4096)] }]);
  await expect(
    downloadPublicMedia(
      "https://media.example/file",
      controller.signal,
      "https://source.example/",
      dir,
      () => controller.abort(new Error("停止下载")),
    ),
  ).rejects.toThrow();
  expect(await fs.readdir(dir)).toEqual([]);
});
it("validates every redirect and refuses a private target before connecting to it", async () => {
  const dir = await directory();
  vi.mocked(dns.lookup).mockImplementation(
    async (host: any) =>
      [
        {
          address: host === "private.example" ? "127.0.0.1" : "8.8.8.8",
          family: 4,
        },
      ] as never,
  );
  sources([
    {
      status: 302,
      headers: { location: "https://private.example/file" },
      chunks: [],
    },
  ]);
  await expect(
    downloadPublicMedia(
      "https://media.example/file",
      new AbortController().signal,
      "https://source.example/",
      dir,
    ),
  ).rejects.toThrow("公网");
  expect(get).toHaveBeenCalledTimes(1);
});
it("bounds DNS waiting and never opens a late request after the deadline", async () => {
  const dir = await directory();
  let finish!: (rows: any) => void;
  vi.mocked(dns.lookup).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }) as never,
  );
  await expect(
    downloadPublicMedia(
      "https://media.example/file",
      new AbortController().signal,
      "https://source.example/",
      dir,
      () => undefined,
      { timeoutMs: 30 },
    ),
  ).rejects.toThrow("超过");
  finish([{ address: "8.8.8.8", family: 4 }]);
  await Promise.resolve();
  expect(get).not.toHaveBeenCalled();
  expect(await fs.readdir(dir)).toEqual([]);
});
it.each([404, 410, 500, 502, 503, 504])(
  "classifies HTTP %s as unavailable and removes only its own staging file",
  async (status) => {
    const dir = await directory();
    await fs.writeFile(
      path.join(dir, "site-input.wav"),
      "prior verified cache",
    );
    sources([{ status, chunks: [] }]);
    await expect(
      downloadPublicMedia(
        "https://media.example/file",
        new AbortController().signal,
        "https://source.example/",
        dir,
      ),
    ).rejects.toBeInstanceOf(MediaCandidateUnavailable);
    expect(await fs.readdir(dir)).toEqual(["site-input.wav"]);
    expect(await fs.readFile(path.join(dir, "site-input.wav"), "utf8")).toBe(
      "prior verified cache",
    );
  },
);
it.each([401, 403, 412, 429, 451, 511, 206])(
  "keeps HTTP %s as a hard failure rather than a mirror-retry signal",
  async (status) => {
    const dir = await directory();
    sources([{ status, chunks: [] }]);
    try {
      await downloadPublicMedia(
        "https://media.example/file",
        new AbortController().signal,
        "https://source.example/",
        dir,
      );
      throw new Error("expected status failure");
    } catch (error) {
      expect(error).not.toBeInstanceOf(MediaCandidateUnavailable);
      expect((error as Error).message).toContain(`HTTP ${status}`);
    }
  },
);
it.each(["text/html", "application/xhtml+xml", "application/json"])(
  "classifies an HTTP 200 %s verification page as candidate unavailable without corrupting prior cache",
  async (contentType) => {
    const dir = await directory();
    const prior = path.join(dir, "site-input.wav");
    await fs.writeFile(prior, "prior verified cache");
    const responses = sources([
      {
        headers: { "content-type": contentType },
        chunks: [Buffer.from("请完成验证")],
      },
    ]);
    try {
      await downloadPublicMedia(
        "https://media.example/file",
        new AbortController().signal,
        "https://source.example/",
        dir,
      );
      throw new Error("expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(MediaCandidateUnavailable);
      expect((error as MediaCandidateUnavailable).code).toBe(
        "MEDIA_VERIFICATION_PAGE",
      );
      expect((error as Error).message).toBe("原站媒体返回访问验证页");
    }
    expect(responses[0].destroyed).toBe(true);
    expect(await fs.readdir(dir)).toEqual(["site-input.wav"]);
    expect(await fs.readFile(prior, "utf8")).toBe("prior verified cache");
  },
);
it("classifies Content-Length exceeding maxBytes as candidate unavailable and cleans up without touching prior cache", async () => {
  const dir = await directory();
  const prior = path.join(dir, "site-input.wav");
  await fs.writeFile(prior, "prior verified cache");
  const responses = sources([
    {
      headers: { "content-type": "video/mp4", "content-length": "4096" },
      chunks: [header],
    },
  ]);
  try {
    await downloadPublicMedia(
      "https://media.example/high-bitrate.mp4",
      new AbortController().signal,
      "https://source.example/",
      dir,
      undefined,
      { maxBytes: 1024 },
    );
    throw new Error("expected size limit failure");
  } catch (error) {
    expect(error).toBeInstanceOf(MediaCandidateUnavailable);
    expect((error as MediaCandidateUnavailable).code).toBe("MEDIA_SIZE_LIMIT");
    expect((error as Error).message).toBe("站点媒体超过本次下载大小限制");
  }
  expect(responses[0].destroyed).toBe(true);
  expect(await fs.readdir(dir)).toEqual(["site-input.wav"]);
  expect(await fs.readFile(prior, "utf8")).toBe("prior verified cache");
});
it("classifies streamed bytes exceeding maxBytes as candidate unavailable and removes staged temp files", async () => {
  const dir = await directory();
  const responses = sources([
    {
      headers: { "content-type": "audio/wav" },
      chunks: [header, Buffer.alloc(1024)],
    },
  ]);
  try {
    await downloadPublicMedia(
      "https://media.example/streamed-oversize.wav",
      new AbortController().signal,
      "https://source.example/",
      dir,
      undefined,
      { maxBytes: 128 },
    );
    throw new Error("expected streamed size limit failure");
  } catch (error) {
    expect(error).toBeInstanceOf(MediaCandidateUnavailable);
    expect((error as MediaCandidateUnavailable).code).toBe("MEDIA_SIZE_LIMIT");
    expect((error as Error).message).toBe("站点媒体超过本次下载大小限制");
  }
  expect(responses[0].destroyed).toBe(true);
  expect(await fs.readdir(dir)).toEqual([]);
});
it("classifies a connection reset without exposing the underlying signed URL", async () => {
  const dir = await directory();
  get.mockImplementation(() => {
    const request = new EventEmitter();
    queueMicrotask(() =>
      request.emit(
        "error",
        Object.assign(new Error("https://cdn.example/?token=private"), {
          code: "ECONNRESET",
        }),
      ),
    );
    return request;
  });
  await expect(
    downloadPublicMedia(
      "https://media.example/file",
      new AbortController().signal,
      "https://source.example/",
      dir,
    ),
  ).rejects.toThrow("连接中断");
  expect(await fs.readdir(dir)).toEqual([]);
});

it('streams an ordinary topic document with source length and SHA256 validation',async()=>{
  const bytes=Buffer.from('%PDF-1.7\nA document attachment'),dir=await directory();
  sources([{headers:{'content-type':'application/pdf','content-length':String(bytes.length)},chunks:[bytes.subarray(0,8),bytes.subarray(8)]}]);
  const result=await downloadPublicMedia('https://files.zsxq.com/document',new AbortController().signal,'https://wx.zsxq.com/topic/123',dir,undefined,{fileName:'原始文件名.pdf',expectedBytes:bytes.length});
  expect(result.extension).toBe('pdf');expect(result.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));expect(await fs.readFile(result.path)).toEqual(bytes);
});
it('rejects an octet-stream login page and mismatched original attachment size atomically',async()=>{
  const dir=await directory();
  sources([{headers:{'content-type':'application/octet-stream'},chunks:[Buffer.from('<!doctype html><html>登录</html>')]}]);
  await expect(downloadPublicMedia('https://files.zsxq.com/document',new AbortController().signal,'https://wx.zsxq.com/topic/123',dir,undefined,{fileName:'document.pdf'})).rejects.toThrow('错误响应');
  expect(await fs.readdir(dir)).toEqual([]);
  sources([{headers:{'content-type':'application/pdf'},chunks:[Buffer.from('%PDF-1.7')]}]);
  await expect(downloadPublicMedia('https://files.zsxq.com/document',new AbortController().signal,'https://wx.zsxq.com/topic/123',dir,undefined,{fileName:'document.pdf',expectedBytes:100})).rejects.toThrow('完整长度');
  expect(await fs.readdir(dir)).toEqual([]);
});
it("attaches numeric HTTP status on non-200 media errors and sends Bilibili headers for bilivideo.cn", async () => {
  const dir = await directory();
  sources([
    { status: 403, headers: { "content-type": "text/html" }, chunks: [] },
    { status: 403, headers: { "content-type": "text/html" }, chunks: [] },
    { status: 503, headers: { "content-type": "text/plain; charset=UTF-8" }, chunks: [] },
  ]);
  await expect(
    downloadPublicMedia(
      "https://xy1.mcdn.bilivideo.cn/video.m4s",
      new AbortController().signal,
      "https://www.bilibili.com/video/BV1Layaz2EiC/",
      dir,
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect(get.mock.calls[0][1].headers).toMatchObject({
    Referer: "https://www.bilibili.com/",
  });
  expect(get.mock.calls[0][1].headers.Range).toBeUndefined();
  expect(get.mock.calls[1][1].headers.Range).toBe("bytes=0-4194303");
  let secondError: unknown;
  try {
    await downloadPublicMedia(
      "https://xy1.mcdn.bilivideo.cn/video.m4s",
      new AbortController().signal,
      "https://www.bilibili.com/video/BV1Layaz2EiC/",
      dir,
    );
  } catch (error) {
    secondError = error;
  }
  expect(secondError).toBeInstanceOf(MediaCandidateUnavailable);
  expect((secondError as { status?: number }).status).toBe(503);
});
it("streams Bilibili overseas UPOS mirrors via bounded 206 Range chunks with exact SHA-256", async () => {
  const dir = await directory();
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.alloc(308, 0x3b),
  ]);
  sources([
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 0-127/${mp4.length}`,
        "content-length": "128",
        etag: '"v1"',
      },
      chunks: [mp4.subarray(0, 64), mp4.subarray(64, 128)],
    },
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 128-255/${mp4.length}`,
        "content-length": "128",
        etag: '"v1"',
      },
      chunks: [mp4.subarray(128, 256)],
    },
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 256-${mp4.length - 1}/${mp4.length}`,
        "content-length": String(mp4.length - 256),
        etag: '"v1"',
      },
      chunks: [mp4.subarray(256)],
    },
  ]);
  const progress = vi.fn();
  const result = await downloadPublicMedia(
    "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/video.m4s?token=signed",
    new AbortController().signal,
    "https://www.bilibili.com/video/BV1TiCQzQEq7/",
    dir,
    progress,
    { rangeChunkBytes: 128 },
  );
  expect(get.mock.calls.map((call) => call[1].headers.Range)).toEqual([
    "bytes=0-127",
    "bytes=128-255",
    `bytes=256-${mp4.length - 1}`,
  ]);
  expect(get.mock.calls[0][1].headers.Referer).toBe("https://www.bilibili.com/");
  expect(result.extension).toBe("mp4");
  expect(result.bytes).toBe(mp4.length);
  expect(result.sha256).toBe(createHash("sha256").update(mp4).digest("hex"));
  expect(progress.mock.calls.at(-1)).toEqual([mp4.length, mp4.length]);
  expect(await fs.readFile(result.path)).toEqual(mp4);
});
it("retries a Bilibili CDN HTTP 567 or 403 bare GET with bounded 206 Range chunks", async () => {
  const dir = await directory();
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypiso5"),
    Buffer.alloc(200, 0x51),
  ]);
  sources([
    { status: 567, headers: { "content-type": "text/html; charset=UTF-8" }, chunks: [] },
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 0-${mp4.length - 1}/${mp4.length}`,
        "content-length": String(mp4.length),
      },
      chunks: [mp4],
    },
  ]);
  const result = await downloadPublicMedia(
    "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/video.m4s",
    new AbortController().signal,
    "https://www.bilibili.com/video/BV1TiCQzQEq7/",
    dir,
    undefined,
    { rangeChunkBytes: 512 },
  );
  expect(get).toHaveBeenCalledTimes(2);
  expect(get.mock.calls[0][1].headers.Range).toBeUndefined();
  expect(get.mock.calls[1][1].headers.Range).toBe("bytes=0-511");
  expect(result.extension).toBe("mp4");
  expect(result.bytes).toBe(mp4.length);
  expect(await fs.readFile(result.path)).toEqual(mp4);
});
it("accepts HTTP 200 on the first bounded Range request and rejects HTTP 200 on subsequent chunks", async () => {
  const dir = await directory();
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.alloc(120, 0x12),
  ]);
  sources([
    {
      status: 200,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(mp4.length),
      },
      chunks: [mp4],
    },
  ]);
  const full = await downloadPublicMedia(
    "https://upos-sz-mirrorcosov.bilivideo.com/video.m4s",
    new AbortController().signal,
    "https://www.bilibili.com/video/BV1TiCQzQEq7/",
    dir,
    undefined,
    { rangeChunkBytes: 64 },
  );
  expect(full.bytes).toBe(mp4.length);
  sources([
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 0-63/${mp4.length}`,
        "content-length": "64",
      },
      chunks: [mp4.subarray(0, 64)],
    },
    {
      status: 200,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(mp4.length),
      },
      chunks: [mp4],
    },
  ]);
  await expect(
    downloadPublicMedia(
      "https://upos-sz-mirrorcosov.bilivideo.com/video.m4s",
      new AbortController().signal,
      "https://www.bilibili.com/video/BV1TiCQzQEq7/",
      dir,
      undefined,
      { rangeChunkBytes: 64 },
    ),
  ).rejects.toMatchObject({ status: 200 });
});
it("enforces maxBytes and rejects malformed, truncated, or inconsistent 206 Range chunks atomically", async () => {
  const dir = await directory();
  const prior = path.join(dir, "site-input.wav");
  await fs.writeFile(prior, "prior verified cache");
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.alloc(244, 0x44),
  ]);
  // 1. Total exceeds maxBytes -> MEDIA_SIZE_LIMIT before reading body
  sources([
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": "bytes 0-63/4096",
        "content-length": "64",
      },
      chunks: [mp4.subarray(0, 64)],
    },
  ]);
  await expect(
    downloadPublicMedia(
      "https://upos-sz-mirrorcosov.bilivideo.com/oversize.m4s",
      new AbortController().signal,
      "https://www.bilibili.com/video/BV1TiCQzQEq7/",
      dir,
      undefined,
      { maxBytes: 128, rangeChunkBytes: 64 },
    ),
  ).rejects.toMatchObject({ code: "MEDIA_SIZE_LIMIT" });
  // 2. Truncated chunk -> MediaCandidateUnavailable
  sources([
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 0-63/${mp4.length}`,
        "content-length": "64",
      },
      chunks: [mp4.subarray(0, 32)],
    },
  ]);
  await expect(
    downloadPublicMedia(
      "https://upos-sz-mirrorcosov.bilivideo.com/truncated.m4s",
      new AbortController().signal,
      "https://www.bilibili.com/video/BV1TiCQzQEq7/",
      dir,
      undefined,
      { rangeChunkBytes: 64 },
    ),
  ).rejects.toBeInstanceOf(MediaCandidateUnavailable);
  // 3. Mismatched total across chunks
  sources([
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 0-63/${mp4.length}`,
        "content-length": "64",
      },
      chunks: [mp4.subarray(0, 64)],
    },
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 64-127/${mp4.length + 1}`,
        "content-length": "64",
      },
      chunks: [mp4.subarray(64, 128)],
    },
  ]);
  await expect(
    downloadPublicMedia(
      "https://upos-sz-mirrorcosov.bilivideo.com/mismatched.m4s",
      new AbortController().signal,
      "https://www.bilibili.com/video/BV1TiCQzQEq7/",
      dir,
      undefined,
      { rangeChunkBytes: 64 },
    ),
  ).rejects.toThrow("总长度不一致");
  expect(await fs.readdir(dir)).toEqual(["site-input.wav"]);
  expect(await fs.readFile(prior, "utf8")).toBe("prior verified cache");
});
it("classifies 206 range protocol violations as MediaCandidateUnavailable and cleans up staged temp files", async () => {
  const dir = await directory();
  const prior = path.join(dir, "site-input.wav");
  await fs.writeFile(prior, "prior verified cache");
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.alloc(244, 0x55),
  ]);
  const cases: Array<{
    name: string;
    rows: Array<{
      status?: number;
      headers?: Record<string, string>;
      chunks: Buffer[];
    }>;
    code: string;
    message: string;
    expectedBytes?: number;
  }> = [
    {
      name: "missing Content-Range on HTTP 206",
      rows: [
        {
          status: 206,
          headers: { "content-type": "video/mp4", "content-length": "64" },
          chunks: [mp4.subarray(0, 64)],
        },
      ],
      code: "INVALID_RANGE",
      message: "原站媒体分片范围不正确",
    },
    {
      name: "mismatched Content-Range start offset",
      rows: [
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 16-63/${mp4.length}`,
            "content-length": "48",
          },
          chunks: [mp4.subarray(16, 64)],
        },
      ],
      code: "INVALID_RANGE",
      message: "原站媒体分片范围不正确",
    },
    {
      name: "mismatched Content-Range total across chunks",
      rows: [
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-63/${mp4.length}`,
            "content-length": "64",
          },
          chunks: [mp4.subarray(0, 64)],
        },
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 64-127/${mp4.length + 10}`,
            "content-length": "64",
          },
          chunks: [mp4.subarray(64, 128)],
        },
      ],
      code: "INVALID_RANGE",
      message: "原站媒体分片总长度不一致",
    },
    {
      name: "mismatched Content-Length on 206 chunk",
      rows: [
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-63/${mp4.length}`,
            "content-length": "128",
          },
          chunks: [mp4.subarray(0, 64)],
        },
      ],
      code: "INVALID_RANGE",
      message: "原站媒体分片长度不正确",
    },
    {
      name: "ETag mismatch across 206 chunks",
      rows: [
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-63/${mp4.length}`,
            "content-length": "64",
            etag: '"v1"',
          },
          chunks: [mp4.subarray(0, 64)],
        },
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 64-127/${mp4.length}`,
            "content-length": "64",
            etag: '"v2"',
          },
          chunks: [mp4.subarray(64, 128)],
        },
      ],
      code: "INVALID_RANGE",
      message: "原站媒体分片版本不一致",
    },
    {
      name: "206 chunk stream exceeding declared Content-Range length",
      rows: [
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-63/${mp4.length}`,
            "content-length": "64",
          },
          chunks: [mp4.subarray(0, 64), Buffer.alloc(16, 0xaa)],
        },
      ],
      code: "INVALID_RANGE",
      message: "原站媒体分片返回超出声明长度",
    },
    {
      name: "truncated 206 chunk",
      rows: [
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-63/${mp4.length}`,
            "content-length": "64",
          },
          chunks: [mp4.subarray(0, 32)],
        },
      ],
      code: "INCOMPLETE_RANGE",
      message: "原站媒体分片未完整返回",
    },
    {
      name: "unsupported Content-Encoding on 206 chunk",
      rows: [
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-encoding": "gzip",
            "content-range": `bytes 0-63/${mp4.length}`,
            "content-length": "64",
          },
          chunks: [mp4.subarray(0, 64)],
        },
      ],
      code: "INVALID_MEDIA",
      message: "原站未提供可直接下载的媒体字节",
    },
    {
      name: "known total mismatching expectedBytes",
      rows: [
        {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-63/${mp4.length}`,
            "content-length": "64",
          },
          chunks: [mp4.subarray(0, 64)],
        },
      ],
      code: "INVALID_MEDIA",
      message: "站点媒体格式或完整长度不正确",
      expectedBytes: mp4.length + 1,
    },
  ];
  for (const item of cases) {
    const responses = sources(item.rows);
    let caught: unknown;
    try {
      await downloadPublicMedia(
        "https://upos-sz-mirrorcosov.bilivideo.com/protocol-check.m4s",
        new AbortController().signal,
        "https://www.bilibili.com/video/BV1TiCQzQEq7/",
        dir,
        undefined,
        {
          rangeChunkBytes: 64,
          ...(item.expectedBytes !== undefined
            ? { expectedBytes: item.expectedBytes }
            : {}),
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught, item.name).toBeInstanceOf(MediaCandidateUnavailable);
    expect((caught as MediaCandidateUnavailable).code, item.name).toBe(item.code);
    expect((caught as Error).message, item.name).toBe(item.message);
    for (const response of responses) expect(response.destroyed, item.name).toBe(true);
    expect(await fs.readdir(dir), item.name).toEqual(["site-input.wav"]);
    expect(await fs.readFile(prior, "utf8"), item.name).toBe("prior verified cache");
  }
});
it("classifies excessive bounded range chunks as MediaCandidateUnavailable and cleans up temp files", async () => {
  const dir = await directory();
  const totalBytes = 4097;
  let offset = 0;
  get.mockImplementation((_url: unknown, options: { signal: AbortSignal }, callback: (res: Readable) => void) => {
    const current = offset++;
    const response = Object.assign(
      Readable.from([Buffer.from([current & 0xff])], { signal: options.signal }),
      {
        statusCode: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes ${current}-${current}/${totalBytes}`,
          "content-length": "1",
        },
      },
    );
    const request = Object.assign(new EventEmitter(), {
      destroy: (error: Error) => {
        response.destroy(error);
      },
    });
    queueMicrotask(() => callback(response));
    return request;
  });
  let caught: unknown;
  try {
    await downloadPublicMedia(
      "https://upos-sz-mirrorcosov.bilivideo.com/tiny-chunks.m4s",
      new AbortController().signal,
      "https://www.bilibili.com/video/BV1TiCQzQEq7/",
      dir,
      undefined,
      { maxBytes: totalBytes, rangeChunkBytes: totalBytes },
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MediaCandidateUnavailable);
  expect((caught as MediaCandidateUnavailable).code).toBe("INVALID_RANGE");
  expect((caught as Error).message).toBe("原站媒体分片数量异常，未取得完整媒体");
  expect(offset).toBe(4096);
  expect(await fs.readdir(dir)).toEqual([]);
});
it("falls back to the next Bilibili mirror end-to-end when mirror 1 returns HTTP 206 without Content-Range", async () => {
  const dir = await directory();
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.alloc(244, 0x62),
  ]);
  const requestedUrls: string[] = [];
  const responsesByMirror: Array<{
    status: number;
    headers: Record<string, string>;
    chunks: Buffer[];
  }> = [
    // Mirror 1 returns HTTP 206 WITHOUT Content-Range header
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-length": "64",
      },
      chunks: [mp4.subarray(0, 64)],
    },
    // Mirror 2 returns valid 206 chunk for full media
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 0-${mp4.length - 1}/${mp4.length}`,
        "content-length": String(mp4.length),
      },
      chunks: [mp4],
    },
  ];
  get.mockImplementation((url: URL, options: { signal: AbortSignal }, callback: (res: Readable) => void) => {
    requestedUrls.push(url.href);
    const row = responsesByMirror.shift();
    if (!row) throw new Error(`unexpected request for ${url.href}`);
    const response = Object.assign(
      Readable.from(row.chunks, { signal: options.signal }),
      { statusCode: row.status, headers: row.headers },
    );
    const request = Object.assign(new EventEmitter(), {
      destroy: (error: Error) => {
        response.destroy(error);
      },
    });
    queueMicrotask(() => callback(response));
    return request;
  });
  const result = await downloadMediaCandidates(
    [
      "https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/broken-206.m4s?token=SECRET1",
      "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/healthy.m4s?token=SECRET2",
    ],
    new AbortController().signal,
    "https://www.bilibili.com/video/BV1TiCQzQEq7/",
    dir,
    { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
  );
  expect(requestedUrls).toEqual([
    "https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/broken-206.m4s?token=SECRET1",
    "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/healthy.m4s?token=SECRET2",
  ]);
  expect(result.extension).toBe("mp4");
  expect(result.bytes).toBe(mp4.length);
  expect(result.sha256).toBe(createHash("sha256").update(mp4).digest("hex"));
  expect(await fs.readdir(dir)).toEqual(["site-input.mp4"]);
});
it("falls back cleanly to mirror 2 after mirror 1 fails mid-range with mismatched Content-Range total without leaking temp files", async () => {
  const dir = await directory();
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.alloc(244, 0x6a),
  ]);
  const requestedUrls: string[] = [];
  const rows: Array<{
    status: number;
    headers: Record<string, string>;
    chunks: Buffer[];
  }> = [
    // Mirror 1 chunk 1 writes to staged temp file
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 0-63/${mp4.length}`,
        "content-length": "64",
      },
      chunks: [mp4.subarray(0, 64)],
    },
    // Mirror 1 chunk 2 returns inconsistent total
    {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": `bytes 64-127/${mp4.length + 12}`,
        "content-length": "64",
      },
      chunks: [mp4.subarray(64, 128)],
    },
    // Mirror 2 succeeds with HTTP 200 full body on first bounded Range request
    {
      status: 200,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(mp4.length),
      },
      chunks: [mp4],
    },
  ];
  get.mockImplementation((url: URL, options: { signal: AbortSignal }, callback: (res: Readable) => void) => {
    requestedUrls.push(url.href);
    const row = rows.shift();
    if (!row) throw new Error(`unexpected request for ${url.href}`);
    const response = Object.assign(
      Readable.from(row.chunks, { signal: options.signal }),
      { statusCode: row.status, headers: row.headers },
    );
    const request = Object.assign(new EventEmitter(), {
      destroy: (error: Error) => {
        response.destroy(error);
      },
    });
    queueMicrotask(() => callback(response));
    return request;
  });
  const result = await downloadMediaCandidates(
    [
      "https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/mid-break.m4s",
      "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/healthy.m4s",
    ],
    new AbortController().signal,
    "https://www.bilibili.com/video/BV1TiCQzQEq7/",
    dir,
    { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
  );
  expect(requestedUrls).toEqual([
    "https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/mid-break.m4s",
    "https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/mid-break.m4s",
    "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/healthy.m4s",
  ]);
  expect(result.bytes).toBe(mp4.length);
  expect(result.sha256).toBe(createHash("sha256").update(mp4).digest("hex"));
  expect(await fs.readdir(dir)).toEqual(["site-input.mp4"]);
});
it("classifies full-response truncation, invalid media bytes, and unsupported Content-Encoding as INVALID_MEDIA while keeping SSRF hard-failing", async () => {
  const dir = await directory();
  sources([
    {
      status: 200,
      headers: { "content-type": "video/mp4", "content-encoding": "gzip" },
      chunks: [header],
    },
  ]);
  await expect(
    downloadPublicMedia(
      "https://media.example/encoded.mp4",
      new AbortController().signal,
      "https://source.example/",
      dir,
    ),
  ).rejects.toMatchObject({
    code: "INVALID_MEDIA",
    message: "原站未提供可直接下载的媒体字节",
  });
  sources([
    {
      status: 200,
      headers: { "content-type": "audio/wav", "content-length": "100" },
      chunks: [header],
    },
  ]);
  await expect(
    downloadPublicMedia(
      "https://media.example/truncated.wav",
      new AbortController().signal,
      "https://source.example/",
      dir,
    ),
  ).rejects.toMatchObject({
    code: "INVALID_MEDIA",
    message: "站点媒体格式或完整长度不正确",
  });
  vi.mocked(dns.lookup).mockImplementationOnce(
    async () => [{ address: "127.0.0.1", family: 4 }] as never,
  );
  let ssrfError: unknown;
  try {
    await downloadMediaCandidates(
      ["https://private.example/a.mp4", "https://media.example/b.mp4"],
      new AbortController().signal,
      "https://source.example/",
      dir,
      { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
    );
  } catch (error) {
    ssrfError = error;
  }
  expect(ssrfError).toBeInstanceOf(Error);
  expect(ssrfError).not.toBeInstanceOf(MediaCandidateUnavailable);
  expect((ssrfError as Error).message).toContain("公网");
  expect(get).toHaveBeenCalledTimes(2);
  expect(await fs.readdir(dir)).toEqual([]);
});
it("cleans up mirror 1 partial temp file and summarizes INVALID_RANGE hosts when all mirrors return malformed 206 chunks", async () => {
  const dir = await directory();
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.alloc(244, 0x73),
  ]);
  sources([
    // Mirror 1: HTTP 206 without Content-Range
    {
      status: 206,
      headers: { "content-type": "video/mp4", "content-length": "64" },
      chunks: [mp4.subarray(0, 64)],
    },
    // Mirror 2: HTTP 206 without Content-Range
    {
      status: 206,
      headers: { "content-type": "video/mp4", "content-length": "64" },
      chunks: [mp4.subarray(0, 64)],
    },
  ]);
  let caught: unknown;
  try {
    await downloadMediaCandidates(
      [
        "https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/v1.m4s?token=SECRET_A",
        "https://upos-hz-mirrorakam.akamaized.net/upgcxcode/v2.m4s?token=SECRET_B",
      ],
      new AbortController().signal,
      "https://www.bilibili.com/video/BV1TiCQzQEq7/",
      dir,
      { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MediaCandidateUnavailable);
  expect((caught as MediaCandidateUnavailable).code).toBe("INVALID_RANGE");
  const message = (caught as Error).message;
  expect(message).toContain("原站媒体分片范围不正确");
  expect(message).toContain(
    "共尝试 2 个节点：upos-sz-mirrorcosov.bilivideo.com:INVALID_RANGE，upos-hz-mirrorakam.akamaized.net:INVALID_RANGE",
  );
  expect(message).not.toMatch(/SECRET_|upgcxcode|https?:\/\//);
  expect(await fs.readdir(dir)).toEqual([]);
});
