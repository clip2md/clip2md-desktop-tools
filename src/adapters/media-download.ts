/** Stream public media into our job cache, with backpressure and atomic publication. */
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isPublicAddress, lookupWithSignal, mediaExtension } from "./network";
import { sourceRequestHeaders } from "./network";
import { decryptWechatChannelsMediaBuffer } from "./wechat-channels-decrypt";

export const MAX_SITE_MEDIA_BYTES = 1024 ** 3;
const RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_RANGE_CHUNKS = 4096;
export interface DownloadedMedia {
  path: string;
  extension: string;
  bytes: number;
  sha256: string;
}
/** Candidate-level unavailability (transport, mirror protocol/format anomaly, verification page, or size limit) may select another source-advertised representation. */
export class MediaCandidateUnavailable extends Error {
  readonly code?: string;
  constructor(message?: string, code?: string) {
    super(message);
    if (code) this.code = code;
  }
}
interface Options {
  maxBytes?: number;
  /** Only for validated topic attachments; bytes are still streamed and checked. */
  fileName?: string;
  expectedBytes?: number;
  timeoutMs?: number;
  /** Task-owned HTTP CONNECT proxy, used for sources unavailable by direct egress. */
  proxy?: string;
  /** Legacy WeChat Channels media XOR-encrypt only their leading bytes. */
  decryptKey?: string;
  /** Override bounded HTTP Range chunk size (defaults to 4 MiB). */
  rangeChunkBytes?: number;
}

function isBilibiliOverseasRangeHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    /^upos-[a-z0-9-]*ov\.bilivideo\.com$/.test(host) ||
    /^upos-[a-z0-9-]+\.akamaized\.net$/.test(host)
  );
}

function isBilibiliMediaRequest(targetHost: string, sourceHost: string): boolean {
  const host = targetHost.toLowerCase();
  const refererHost = sourceHost.toLowerCase();
  return (
    host === "bilivideo.com" ||
    host.endsWith(".bilivideo.com") ||
    host === "bilivideo.cn" ||
    host.endsWith(".bilivideo.cn") ||
    /^upos-[a-z0-9-]+\.akamaized\.net$/.test(host) ||
    refererHost === "bilibili.com" ||
    refererHost.endsWith(".bilibili.com") ||
    refererHost === "b23.tv" ||
    refererHost === "bili2233.cn"
  );
}

function parseContentRange(
  headerValue: string | string[] | undefined,
): { start: number; end: number; total: number } | undefined {
  if (typeof headerValue !== "string") return;
  const match = headerValue.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!match) return;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= 0 ||
    end >= total
  )
    return;
  return { start, end, total };
}

function httpStatusError(status: number, contentType: string): Error {
  const message = `原站媒体返回 HTTP ${status}（${contentType}），未取得完整媒体`;
  if (
    status === 404 ||
    status === 410 ||
    (status >= 500 && status <= 599 && status !== 511)
  )
    return Object.assign(new MediaCandidateUnavailable(message), { status });
  return Object.assign(new Error(message), { status });
}

async function proxyTlsSocket(
  proxyValue: string,
  target: URL,
  signal: AbortSignal,
): Promise<tls.TLSSocket> {
  const proxy = new URL(proxyValue);
  if (proxy.protocol !== "http:" || proxy.username === "" || proxy.password === "")
    throw new Error("媒体代理地址无效");
  const port = Number(proxy.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("媒体代理端口无效");
  const socket = net.connect(port, proxy.hostname);
  const stop = () => socket.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("媒体代理连接超时")), 30000);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64");
    socket.write(
      `CONNECT ${target.hostname}:${target.port || 443} HTTP/1.1\r\n` +
      `Host: ${target.hostname}:${target.port || 443}\r\n` +
      `Proxy-Authorization: Basic ${auth}\r\n\r\n`,
    );
    const header = await new Promise<string>((resolve, reject) => {
      let data = "";
      const timer = setTimeout(() => reject(new Error("媒体代理握手超时")), 30000);
      const read = (chunk: Buffer) => {
        data += chunk.toString("latin1");
        if (!data.includes("\r\n\r\n")) return;
        clearTimeout(timer);
        socket.removeListener("data", read);
        resolve(data);
      };
      socket.on("data", read);
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    if (!/^HTTP\/1\.\d\s+200\b/m.test(header)) {
      socket.destroy();
      throw new Error("媒体代理拒绝连接");
    }
    const secure = tls.connect({ socket, servername: target.hostname });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("媒体 TLS 握手超时")), 30000);
      secure.once("secureConnect", () => {
        clearTimeout(timer);
        resolve();
      });
      secure.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return secure;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
export async function downloadPublicMedia(
  value: string,
  signal: AbortSignal,
  referer: string,
  directory: string,
  progress: (bytes: number, total?: number) => void = () => undefined,
  options: Options = {},
): Promise<DownloadedMedia> {
  signal.throwIfAborted();
  const maxBytes = options.maxBytes ?? MAX_SITE_MEDIA_BYTES,
    timeoutMs = options.timeoutMs ?? 15 * 60 * 1000,
    rangeChunkBytes = options.rangeChunkBytes ?? RANGE_CHUNK_BYTES;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 10 * MAX_SITE_MEDIA_BYTES ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120 * 60 * 1000 ||
    !Number.isSafeInteger(rangeChunkBytes) ||
    rangeChunkBytes < 1 ||
    rangeChunkBytes > 64 * 1024 * 1024
  )
    throw new Error("媒体下载预算无效");
  const source = new URL(referer);
  if (
    !["https:", "http:"].includes(source.protocol) ||
    source.username ||
    source.password
  )
    throw new Error("媒体来源页面无效");
  const controller = new AbortController(),
    stop = () => controller.abort(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("站点媒体下载超过15分钟，请稍后重试")),
    timeoutMs,
  );
  const staged = path.join(directory, `.media-download-${randomUUID()}.tmp`);
  const decryptKey = options.decryptKey?.trim() || "";
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let activeResponse: IncomingMessage | undefined;
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    controller.signal.throwIfAborted();
    const openMediaResponse = async (
      targetValue: string,
      rangeHeader?: string,
    ): Promise<{ response: IncomingMessage; finalUrl: URL; status: number }> => {
      let response: IncomingMessage | undefined;
      let url = new URL(targetValue);
      for (let redirects = 0; redirects <= 5; redirects++) {
        controller.signal.throwIfAborted();
        if (
          !["https:", "http:"].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw new Error("媒体链接或重定向无效");
        const host = url.hostname.replace(/^\[|\]$/g, "");
        const addresses = net.isIP(host)
          ? [{ address: host, family: net.isIP(host) }]
          : await lookupWithSignal(host, controller.signal);
        controller.signal.throwIfAborted();
        if (
          !addresses.length ||
          addresses.some((row) => !isPublicAddress(row.address))
        )
          throw new Error("站点媒体仅支持公网来源");
        const pinned = addresses[0];
        const headers = await sourceRequestHeaders(url.href, source.origin + "/");
        // Signed googlevideo URLs carry their own authorization. Forwarding a
        // stale browser cookie can make YouTube reject an otherwise valid URL.
        if (/(?:^|\.)googlevideo\.com$/i.test(url.hostname)) delete headers.Cookie;
        if (rangeHeader) headers.Range = rangeHeader;
        response = await new Promise<IncomingMessage>((resolve, reject) => {
          const start = async () => {
            let request: http.ClientRequest;
            if (options.proxy && url.protocol === "https:") {
              const secure = await proxyTlsSocket(options.proxy, url, controller.signal);
              request = https.get(url, {
                agent: false,
                createConnection: () => secure,
                signal: controller.signal,
                timeout: 30000,
                headers,
              }, (res) => {
                activeResponse = res;
                res.on("error", () => undefined);
                resolve(res);
              });
            } else {
              request = (url.protocol === "https:" ? https : http).get(
                url,
                {
                  signal: controller.signal,
                  timeout: 30000,
                  headers,
                  lookup: (_host, lookupOptions, callback) => {
                    if (lookupOptions.all)
                      (
                        callback as unknown as (
                          error: null,
                          rows: Array<{ address: string; family: number }>,
                        ) => void
                      )(null, [pinned]);
                    else callback(null, pinned.address, pinned.family);
                  },
                },
                (res) => {
                  activeResponse = res;
                  res.on("error", () => undefined);
                  resolve(res);
                },
              );
            }
            request.on("timeout", () =>
              request.destroy(
                Object.assign(new Error("站点媒体连接超时"), { code: "ETIMEDOUT" }),
              ),
            );
            request.on("error", reject);
          };
          void start().catch(reject);
        });
        controller.signal.throwIfAborted();
        const terminalResponse = response;
        const status = terminalResponse.statusCode || 0;
        if (status >= 300 && status < 400 && terminalResponse.headers.location) {
          const next = new URL(terminalResponse.headers.location, url);
          terminalResponse.destroy();
          response = undefined;
          if (redirects === 5) throw new Error("媒体重定向次数过多");
          url = next;
          continue;
        }
        return { response: terminalResponse, finalUrl: url, status };
      }
      throw new Error("未取得站点媒体");
    };
    const validateMediaResponseHeaders = (mediaResponse: IncomingMessage): void => {
      if (
        /text\/html|application\/(?:json|xhtml)/i.test(
          String(mediaResponse.headers["content-type"] || ""),
        )
      )
        throw new MediaCandidateUnavailable(
          "原站媒体返回访问验证页",
          "MEDIA_VERIFICATION_PAGE",
        );
      const encoding = String(
        mediaResponse.headers["content-encoding"] || "",
      ).trim().toLowerCase();
      if (encoding && encoding !== "identity")
        throw new MediaCandidateUnavailable(
          "原站未提供可直接下载的媒体字节",
          "INVALID_MEDIA",
        );
    };
    const initialUrl = new URL(value);
    let useBoundedRange = isBilibiliOverseasRangeHost(initialUrl.hostname);
    let targetUrl = value;
    let total: number | undefined;
    let bytes = 0;
    let signature = Buffer.alloc(0);
    let encryptedHead = Buffer.alloc(0);
    let headPublished = false;
    const hash = createHash("sha256");
    const ensureHandle = async () => {
      if (!handle) handle = await fs.open(staged, "wx", 0o600);
      return handle;
    };
    const writeChunk = async (chunk: Buffer, reportedTotal?: number) => {
      bytes += chunk.length;
      if (bytes > maxBytes)
        throw new MediaCandidateUnavailable(
          "站点媒体超过本次下载大小限制",
          "MEDIA_SIZE_LIMIT",
        );
      if (signature.length < 4096)
        signature = Buffer.concat([
          signature,
          chunk.subarray(0, 4096 - signature.length),
        ]);
      let output = chunk;
      if (decryptKey && !headPublished) {
        const needed = 131072 - encryptedHead.length;
        encryptedHead = Buffer.concat([
          encryptedHead,
          output.subarray(0, needed),
        ]);
        output = output.subarray(needed);
        if (encryptedHead.length === 131072) {
          const head = decryptWechatChannelsMediaBuffer(
            encryptedHead,
            decryptKey,
          );
          hash.update(head);
          await (await ensureHandle()).writeFile(head);
          headPublished = true;
        }
      }
      if (decryptKey && !headPublished) output = Buffer.alloc(0);
      if (output.length) {
        hash.update(output);
        await (await ensureHandle()).writeFile(output);
      }
      progress(bytes, reportedTotal);
    };
    const streamFullResponse = async (mediaResponse: IncomingMessage) => {
      try {
        validateMediaResponseHeaders(mediaResponse);
        const length = mediaResponse.headers["content-length"];
        if (length !== undefined && !/^\d+$/.test(length))
          throw new MediaCandidateUnavailable(
            "站点媒体格式或完整长度不正确",
            "INVALID_MEDIA",
          );
        const contentLength = length !== undefined ? Number(length) : undefined;
        if (
          contentLength !== undefined &&
          (!Number.isSafeInteger(contentLength) || contentLength > maxBytes)
        )
          throw new MediaCandidateUnavailable(
            "站点媒体超过本次下载大小限制",
            "MEDIA_SIZE_LIMIT",
          );
        if (
          contentLength !== undefined &&
          (contentLength <= 0 ||
            (options.expectedBytes !== undefined &&
              contentLength !== options.expectedBytes))
        )
          throw new MediaCandidateUnavailable(
            "站点媒体格式或完整长度不正确",
            "INVALID_MEDIA",
          );
        total = contentLength;
        await ensureHandle();
        for await (const chunkValue of mediaResponse) {
          controller.signal.throwIfAborted();
          await writeChunk(Buffer.from(chunkValue), total);
        }
      } finally {
        mediaResponse.destroy();
      }
    };
    if (!useBoundedRange) {
      const opened = await openMediaResponse(targetUrl);
      if (opened.status === 200) {
        await streamFullResponse(opened.response);
      } else {
        const contentType = String(opened.response.headers["content-type"] || "unknown");
        opened.response.destroy();
        if (
          (opened.status === 403 || opened.status === 567) &&
          isBilibiliMediaRequest(opened.finalUrl.hostname, source.hostname)
        ) {
          useBoundedRange = true;
          targetUrl = opened.finalUrl.href;
        } else {
          throw httpStatusError(opened.status, contentType);
        }
      }
    }
    if (useBoundedRange) {
      let offset = 0;
      let knownTotal: number | undefined;
      let expectedEtag: string | undefined;
      const maxChunks = Math.max(
        MAX_RANGE_CHUNKS,
        Math.ceil(maxBytes / rangeChunkBytes) * 4 + 16,
      );
      let chunks = 0;
      for (;;) {
        controller.signal.throwIfAborted();
        if (++chunks > maxChunks)
          throw new MediaCandidateUnavailable(
            "原站媒体分片数量异常，未取得完整媒体",
            "INVALID_RANGE",
          );
        const requestedEnd =
          knownTotal !== undefined
            ? Math.min(offset + rangeChunkBytes - 1, knownTotal - 1)
            : Math.min(offset + rangeChunkBytes - 1, maxBytes - 1);
        const opened = await openMediaResponse(
          targetUrl,
          `bytes=${offset}-${requestedEnd}`,
        );
        if (offset === 0) targetUrl = opened.finalUrl.href;
        if (offset === 0 && opened.status === 200) {
          await streamFullResponse(opened.response);
          break;
        }
        if (opened.status !== 206) {
          const contentType = String(opened.response.headers["content-type"] || "unknown");
          opened.response.destroy();
          if (opened.status === 200 || opened.status === 416)
            throw Object.assign(
              new MediaCandidateUnavailable(
                `原站媒体返回 HTTP ${opened.status}（${contentType}），未取得完整媒体`,
                "INVALID_RANGE",
              ),
              { status: opened.status },
            );
          throw httpStatusError(opened.status, contentType);
        }
        const mediaResponse = opened.response;
        try {
          validateMediaResponseHeaders(mediaResponse);
          const range = parseContentRange(mediaResponse.headers["content-range"]);
          if (!range || range.start !== offset || range.end > requestedEnd)
            throw new MediaCandidateUnavailable(
              "原站媒体分片范围不正确",
              "INVALID_RANGE",
            );
          if (range.total > maxBytes)
            throw new MediaCandidateUnavailable(
              "站点媒体超过本次下载大小限制",
              "MEDIA_SIZE_LIMIT",
            );
          if (knownTotal === undefined) {
            knownTotal = range.total;
            total = range.total;
            if (options.expectedBytes !== undefined && knownTotal !== options.expectedBytes)
              throw new MediaCandidateUnavailable(
                "站点媒体格式或完整长度不正确",
                "INVALID_MEDIA",
              );
          } else if (range.total !== knownTotal) {
            throw new MediaCandidateUnavailable(
              "原站媒体分片总长度不一致",
              "INVALID_RANGE",
            );
          }
          const etag = typeof mediaResponse.headers.etag === "string"
            ? mediaResponse.headers.etag.trim()
            : "";
          if (etag) {
            if (!expectedEtag) expectedEtag = etag;
            else if (etag !== expectedEtag)
              throw new MediaCandidateUnavailable(
                "原站媒体分片版本不一致",
                "INVALID_RANGE",
              );
          }
          const expectedChunkBytes = range.end - range.start + 1;
          const lengthHeader = mediaResponse.headers["content-length"];
          if (lengthHeader !== undefined) {
            if (!/^\d+$/.test(lengthHeader) || Number(lengthHeader) !== expectedChunkBytes)
              throw new MediaCandidateUnavailable(
                "原站媒体分片长度不正确",
                "INVALID_RANGE",
              );
          }
          await ensureHandle();
          let chunkBytes = 0;
          for await (const chunkValue of mediaResponse) {
            controller.signal.throwIfAborted();
            const chunk = Buffer.from(chunkValue);
            chunkBytes += chunk.length;
            if (chunkBytes > expectedChunkBytes)
              throw new MediaCandidateUnavailable(
                "原站媒体分片返回超出声明长度",
                "INVALID_RANGE",
              );
            await writeChunk(chunk, knownTotal);
          }
          if (chunkBytes !== expectedChunkBytes)
            throw new MediaCandidateUnavailable(
              "原站媒体分片未完整返回",
              "INCOMPLETE_RANGE",
            );
          offset = range.end + 1;
        } finally {
          mediaResponse.destroy();
        }
        if (offset >= knownTotal) break;
      }
    }
    if (decryptKey && !headPublished) {
      const head = decryptWechatChannelsMediaBuffer(
        encryptedHead,
        decryptKey,
      );
      hash.update(head);
      await (await ensureHandle()).writeFile(head);
    }
    controller.signal.throwIfAborted();
    const extension = options.fileName ? attachmentExtension(signature,options.fileName) : mediaExtension(
      decryptKey
        ? decryptWechatChannelsMediaBuffer(signature, decryptKey)
        : signature,
    );
    if (!extension || !bytes || (total !== undefined && bytes !== total) || (options.expectedBytes !== undefined && bytes !== options.expectedBytes))
      throw new MediaCandidateUnavailable(
        "站点媒体格式或完整长度不正确",
        "INVALID_MEDIA",
      );
    if (handle) {
      await handle.sync();
      await handle.close();
      handle = undefined;
    }
    controller.signal.throwIfAborted();
    const target = path.join(directory, `site-input.${extension}`);
    await fs.rename(staged, target);
    return { path: target, extension, bytes, sha256: hash.digest("hex") };
  } catch (error) {
    controller.signal.throwIfAborted();
    if (
      [
        "ECONNRESET",
        "ECONNREFUSED",
        "ETIMEDOUT",
        "EPIPE",
        "ERR_STREAM_PREMATURE_CLOSE",
      ].includes((error as NodeJS.ErrnoException)?.code || "")
    ) {
      throw new MediaCandidateUnavailable("原站媒体连接中断或暂不可用");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    activeResponse?.destroy();
    if (handle) await handle.close();
    await fs.rm(staged, { force: true });
  }
}

/** Reject login/error documents even when the CDN labels them octet-stream. */
export function attachmentExtension(head:Buffer,name:string):string {
  const prefix=head.toString('utf8').trimStart();
  if(/^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<form\b|<script\b|<\?xml|<Error\b|\{\s*"(?:error|code|succeeded|message)"\s*:)/i.test(prefix))throw new Error('附件地址返回了登录页或错误响应');
  const extension=name.match(/\.([a-z0-9]{1,12})$/i)?.[1].toLowerCase();
  if(/^(?:AccessDenied|Forbidden|Unauthorized|Error:)/i.test(prefix))throw new Error('附件地址返回了错误响应');
  if(extension==='pdf' && !prefix.startsWith('%PDF-'))throw new Error('PDF 附件格式无效');
  if(['docx','xlsx','pptx','epub','zip'].includes(extension||'') && !head.subarray(0,2).equals(Buffer.from('PK')))throw new Error('压缩附件格式无效');
  return extension || 'bin';
}
