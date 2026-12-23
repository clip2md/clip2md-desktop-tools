import { zsxqRead, type ZsxqReadOptions } from "./adapters/zsxq-browser";
import { withAbort } from "./async";
import type { RenderedSnapshot } from "./adapters/rendered-sites";
import { SiteSessions, AuthorizationRequired, type SiteWindow } from "./auth";
import { platformFor, taobaoItemId } from "./config";
import {
  TAOBAO_LOAD_STEP_SCRIPT,
  type TaobaoLoadStepResult,
} from "./taobao-page";
import type { CommentBatch } from "./comments";
import {
  parseZsxqResponse,
  zsxqArticleId,
  zsxqCommentEndpoint,
  zsxqTopicEndpoint,
  zsxqTopicId,
} from "./adapters/zsxq";
import {
  wechatChannelsPlayableAddress,
  wechatChannelsPlayableFromParse,
  wechatChannelsShareAddress,
} from "./adapters/wechat-channels";
import {
  DOUYIN_DOM_COMMENTS_SCRIPT,
  OPEN_CSDN_COMMENTS_SCRIPT,
  OPEN_DOUYIN_COMMENTS_SCRIPT,
  OPEN_ZHIHU_COMMENTS_SCRIPT,
  PAGE_COMMENTS_SCRIPT,
  REQUEST_DOUYIN_COMMENTS_SCRIPT,
  REQUEST_DOUYIN_DETAIL_SCRIPT,
  REQUEST_WECHAT_FINDER_FEED_SCRIPT,
  REQUEST_WECHAT_FINDER_PLAYABLE_SCRIPT,
  REQUEST_XHS_DETAIL_SCRIPT,
  REQUEST_ZHIHU_COMMENTS_SCRIPT,
  SCROLL_COMMENTS_SCRIPT,
  SNAPSHOT_PAGE_SCRIPT,
} from "./page-source-scripts";
import {
  RendererScriptError,
  attachConsoleCapture,
  executeRendererScript,
  isTransientRendererError,
  type RendererWebContents,
} from "./renderer-script";

export * from "./page-source-scripts";

const CHECK_XHS_COMMENTS_READY_SCRIPT = `function checkXhsCommentsReady() {
  return Boolean(document.querySelector('[class*="comment-container"], [class*="comment-list"], [data-e2e="comment-list"]'));
}`;

const CHECK_CSDN_COMMENTS_TRIGGER_SCRIPT = `function checkCsdnCommentsTrigger() {
  return Boolean(document.querySelector('.go-side-comment, [data-report-click*="comment"]'));
}`;

const COUNT_CSDN_COMMENTS_SCRIPT = `function countCsdnComments() {
  return document.querySelectorAll('.comment-list-box .comment-list-item').length;
}`;

interface CdpNetworkParams {
  requestId?: string;
  response?: {
    url?: string;
    status?: number;
    mimeType?: string;
  };
}

interface PendingCommentRequest {
  url: string;
  awemeId: string | null;
}

interface BufferedDouyinCommentBatch {
  url: string;
  awemeId: string | null;
  payload: unknown;
}

interface DirectDouyinCommentsResult {
  url?: unknown;
  payload?: unknown;
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      signal.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Execute a pure ES2020 renderer script via `executeRendererScript`.
 * Deterministic `RendererScriptError`s fail fast with stage/console details
 * (except the transient pre-DOM readiness check during reload); transient
 * Electron navigation/context errors retry up to 3 times.
 */
async function executePageScript<T>(
  web: SiteWindow["webContents"],
  stage: string,
  scriptExpr: string,
  args: unknown[],
  signal: AbortSignal,
  getConsoleErrors?: () => string[],
): Promise<T> {
  let failure: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await withAbort(
        executeRendererScript<T>(
          web as RendererWebContents,
          stage,
          scriptExpr,
          args,
          getConsoleErrors,
          false,
        ),
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      failure = error;
      if (error instanceof RendererScriptError) {
        if (attempt >= 3 || !/页面文档尚未就绪/.test(error.message)) {
          throw error;
        }
      } else {
        const message = error instanceof Error ? error.message : String(error);
        if (
          attempt >= 3 ||
          (!isTransientRendererError(error) &&
            !/Script failed to execute|(?:frame|context).*(?:destroy|navigat)/i.test(
              message,
            ))
        ) {
          throw error;
        }
      }
      await pause(350, signal);
    }
  }
  throw failure instanceof Error ? failure : new Error("页面脚本执行失败");
}

function isDouyinCommentPathname(pathname: string): boolean {
  return /^\/aweme\/v1\/web\/comment\/list\/?$/.test(pathname);
}

export async function sourcePage(
  sessions: SiteSessions,
  url: string,
  signal: AbortSignal,
  onCommentBatch?: (batch: CommentBatch) => void,
  zsxqOptions?: ZsxqReadOptions,
): Promise<RenderedSnapshot> {
  const platform = platformFor(url);
  if (platform === "taobao" && !taobaoItemId(url)) {
    throw new Error("请使用包含商品 ID 的 HTTPS 淘宝/天猫电脑端详情链接");
  }
  const needsCommentLoad =
    !!onCommentBatch ||
    [
      "twitter",
      "weibo",
      "douban",
      "wechat",
      "kuaishou",
      "toutiao",
      "xiaoyuzhou",
    ].includes(platform);
  const target = sessions.targetFor(url);
  signal.throwIfAborted();
  const win = await sessions.open(target, false);
  const stop = () => sessions.release(win);
  let consoleCapture: ReturnType<typeof attachConsoleCapture> | undefined;
  const getConsoleErrors = () => consoleCapture?.errors() ?? [];
  let httpStatus: number | undefined;
  let attached = false;
  let trackingNavigation = false;
  const capturedMediaUrls: string[] = [];
  const bodies: Promise<void>[] = [];
  let received = 0;
  let commentBatchCount = 0;
  let captureError: unknown;
  const pending = new Map<string, PendingCommentRequest>();
  const bufferedDouyinBatches: BufferedDouyinCommentBatch[] = [];
  const zsxqPending = new Map<
    string,
    {
      topicId: string;
      status: number;
      detail: boolean;
      comments: boolean;
      videoId?: string;
    }
  >();
  const zsxqTopics: NonNullable<RenderedSnapshot["zsxqTopics"]> = [];
  const zsxqComments: NonNullable<RenderedSnapshot["zsxqComments"]> = [];
  let zsxqReceived = 0;
  const zsxqVideoUrls: NonNullable<RenderedSnapshot["zsxqVideoUrls"]> = [];
  let documentReady: (() => void) | undefined;
  const workIdFromUrl = workIdentityFromUrl;
  // Short links (for example v.douyin.com) do not contain the aweme id until
  // the renderer follows the redirect. Keep the requested id mutable and
  // flush any early comment batches as soon as the final URL reveals it.
  let workId = workIdFromUrl(url);
  const flushBufferedDouyinBatches = () => {
    if (
      !onCommentBatch ||
      platform !== "douyin" ||
      !workId ||
      !bufferedDouyinBatches.length
    ) {
      return;
    }
    const ready = bufferedDouyinBatches.splice(0, bufferedDouyinBatches.length);
    for (const item of ready) {
      if (item.awemeId && item.awemeId !== workId) continue;
      commentBatchCount++;
      onCommentBatch({
        platform,
        workId,
        payload: item.payload,
        url: item.url,
      });
    }
  };
  const refreshWorkId = (candidateUrl?: unknown) => {
    if (typeof candidateUrl !== "string" || !candidateUrl) return;
    const resolved = workIdFromUrl(candidateUrl);
    if (resolved && !workId) {
      workId = resolved;
      flushBufferedDouyinBatches();
    }
  };
  const navigated = (_event: unknown, navUrl: string, status: number) => {
    if (platform === "web" || platform === "zsxq" || platform === "taobao") {
      httpStatus = status;
    }
    refreshWorkId(navUrl);
  };
  const redirected = (_event: unknown, navUrl: string) => {
    refreshWorkId(navUrl);
  };
  const trackNavigation =
    platform === "web" ||
    platform === "zsxq" ||
    platform === "taobao" ||
    platform === "douyin";
  const captureNetworkMedia = [
    "douyin",
    "twitter",
    "wechat",
    "wechat-channel",
    "kuaishou",
    "toutiao",
  ].includes(platform);
  const settlePendingBodies = async () => {
    if (!bodies.length) return;
    const pendingBodies = bodies.splice(0, bodies.length);
    await withAbort(Promise.all(pendingBodies), signal);
  };
  const emitDirectDouyinComments = (
    direct: DirectDouyinCommentsResult | undefined,
  ) => {
    if (
      !onCommentBatch ||
      !workId ||
      commentBatchCount > 0 ||
      !direct ||
      typeof direct !== "object" ||
      !direct.payload ||
      typeof direct.payload !== "object"
    ) {
      return;
    }
    const directUrl =
      typeof direct.url === "string" && direct.url
        ? direct.url
        : `https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=${encodeURIComponent(workId)}`;
    commentBatchCount++;
    onCommentBatch({
      platform: "douyin",
      workId,
      payload: direct.payload,
      url: directUrl,
    });
  };
  try {
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) {
      stop();
      signal.throwIfAborted();
    }
    consoleCapture = attachConsoleCapture(
      win.webContents as RendererWebContents,
    );
    if (trackNavigation) {
      win.webContents.on("did-navigate", navigated);
      win.webContents.on("did-redirect-navigation", redirected);
      trackingNavigation = true;
    }
    if (onCommentBatch || captureNetworkMedia || platform === "zsxq") {
      win.webContents.debugger.attach("1.3");
      attached = true;
      win.webContents.debugger.on(
        "message",
        (_event: unknown, method: string, rawParams: unknown) => {
          const params = (rawParams ?? {}) as CdpNetworkParams;
          const requestId =
            typeof params.requestId === "string" ? params.requestId : "";
          const responseUrl =
            typeof params.response?.url === "string" ? params.response.url : "";
          const responseStatus = Number(params.response?.status ?? 0);
          if (platform === "zsxq") {
            if (
              method === "Network.responseReceived" &&
              zsxqReceived < 100 &&
              requestId &&
              responseUrl
            ) {
              const commentId = onCommentBatch
                ? zsxqCommentEndpoint(responseUrl)
                : undefined;
              const endpoint = new URL(responseUrl);
              const videoId =
                endpoint.protocol === "https:" &&
                endpoint.hostname === "api.zsxq.com" &&
                !endpoint.port &&
                !endpoint.username &&
                !endpoint.password
                  ? endpoint.pathname.match(
                      /^\/v2\/videos\/([1-9]\d{0,24})\/url$/,
                    )?.[1]
                  : undefined;
              const topicId =
                zsxqTopicEndpoint(responseUrl) ||
                commentId ||
                (videoId ? workId : undefined);
              if (topicId && (!workId || workId === topicId)) {
                zsxqReceived++;
                zsxqPending.set(requestId, {
                  topicId,
                  status: responseStatus,
                  detail: !endpoint.pathname.endsWith("/info"),
                  comments: !!commentId,
                  videoId,
                });
              }
            }
            if (
              method === "Network.loadingFinished" &&
              requestId &&
              zsxqPending.has(requestId)
            ) {
              const source = zsxqPending.get(requestId)!;
              zsxqPending.delete(requestId);
              bodies.push(
                (async () => {
                  const body = await win.webContents.debugger.sendCommand(
                    "Network.getResponseBody",
                    { requestId },
                  );
                  if (signal.aborted) return;
                  if (typeof body.body !== "string" || body.base64Encoded) {
                    throw new Error("知识星球主题响应格式无效");
                  }
                  const captured = {
                    topicId: source.topicId,
                    status: source.status,
                    detail: source.detail,
                    payload: parseZsxqResponse(body.body),
                  };
                  if (source.videoId) {
                    const payload = captured.payload as {
                      succeeded?: boolean;
                      resp_data?: { url?: string };
                    };
                    zsxqVideoUrls.push({
                      id: source.videoId,
                      url:
                        source.status === 200 && payload.succeeded === true
                          ? payload.resp_data?.url
                          : undefined,
                    });
                  } else if (source.comments) {
                    zsxqComments.push(captured);
                  } else {
                    zsxqTopics.push(captured);
                  }
                })().catch((error) => {
                  captureError = error;
                }),
              );
            }
          }
          if (
            captureNetworkMedia &&
            method === "Network.responseReceived" &&
            capturedMediaUrls.length < 16 &&
            responseUrl
          ) {
            try {
              const media = new URL(responseUrl);
              const mimeType = String(params.response?.mimeType || "");
              const hls =
                /^(?:video\/|application\/(?:vnd\.apple\.mpegurl|x-mpegurl))/i.test(
                  mimeType,
                ) || /\.m3u8(?:\?|$)/i.test(media.pathname);
              if (
                media.protocol === "https:" &&
                ((platform === "douyin" &&
                  /(?:douyinvod\.com|bytecdn\.cn|byteimg\.com|douyinstatic\.com|douyinpic\.com|pstatp\.com|zjcdn\.com|snssdk\.com|bytedance\.com|bytedance\.net|byted\.org|ixigua\.com|douyincdn\.com|amemv\.com|muscdn\.com)$/i.test(
                    media.hostname,
                  )) ||
                  (platform === "twitter" &&
                    /(?:^|\.)twimg\.com$/i.test(media.hostname)) ||
                  ((platform === "wechat" || platform === "wechat-channel") &&
                    /(?:^|\.)finder\.video\.qq\.com$/i.test(media.hostname)) ||
                  (platform === "kuaishou" &&
                    /(?:^|\.)(?:ks-cdn|kwimgs|kwaicdn|gifshow)\.com$/i.test(
                      media.hostname,
                    )) ||
                  (platform === "toutiao" &&
                    /(?:^|\.)(?:toutiaoimg\.cn|ixigua\.com|byteimg\.com|pstatp\.com)$/i.test(
                      media.hostname,
                    ))) &&
                (responseStatus === 200 || responseStatus === 206) &&
                (/^(?:video\/|application\/(?:vnd\.apple\.mpegurl|x-mpegurl))/i.test(
                  mimeType,
                ) ||
                  /\.m3u8(?:\?|$)/i.test(media.pathname) ||
                  /\.(?:mp4|webm)(?:\?|$)/i.test(media.pathname) ||
                  /(?:video|play|media)/i.test(media.pathname))
              ) {
                const captured = hls ? `${media.href}#clip2md-hls` : media.href;
                if (hls) capturedMediaUrls.unshift(captured);
                else capturedMediaUrls.push(captured);
              }
            } catch {
              /* Ignore malformed or non-media response URLs. */
            }
          }
          if (!onCommentBatch) return;
          if (platform !== "douyin" && !workId) return;
          if (
            method === "Network.responseReceived" &&
            received < 50 &&
            requestId &&
            responseUrl
          ) {
            let endpoint: URL;
            try {
              endpoint = new URL(responseUrl);
            } catch {
              return;
            }
            const matchesPath =
              platform === "douyin"
                ? isDouyinCommentPathname(endpoint.pathname)
                : endpoint.pathname === "/api/sns/web/v2/comment/page";
            const id = endpoint.searchParams.get(
              platform === "douyin" ? "aweme_id" : "note_id",
            );
            const matchesId = workId
              ? id === workId
              : platform === "douyin" &&
                (!id || /^[1-9]\d{0,19}$/.test(id));
            if (
              matchesPath &&
              matchesId &&
              platformFor(endpoint.href) === platform &&
              responseStatus === 200
            ) {
              received++;
              pending.set(requestId, { url: endpoint.href, awemeId: id });
            }
          }
          if (
            method !== "Network.loadingFinished" ||
            !requestId ||
            !pending.has(requestId)
          ) {
            return;
          }
          const entry = pending.get(requestId)!;
          pending.delete(requestId);
          bodies.push(
            (async () => {
              const body = await win.webContents.debugger.sendCommand(
                "Network.getResponseBody",
                { requestId },
              );
              if (
                !signal.aborted &&
                typeof body.body === "string" &&
                body.body.length <= 8 * 1024 * 1024 &&
                !body.base64Encoded
              ) {
                let payload: unknown;
                try {
                  payload = JSON.parse(body.body);
                } catch {
                  throw new Error("原站评论响应格式无效");
                }
                refreshWorkId(win.webContents.getURL?.());
                if (workId) {
                  if (!entry.awemeId || entry.awemeId === workId) {
                    commentBatchCount++;
                    onCommentBatch({
                      platform,
                      workId,
                      payload,
                      url: entry.url,
                    });
                  }
                } else if (platform === "douyin") {
                  bufferedDouyinBatches.push({
                    url: entry.url,
                    awemeId: entry.awemeId,
                    payload,
                  });
                }
              }
            })().catch((error) => {
              captureError = error;
            }),
          );
        },
      );
      // Give CDP a short opportunity to enable network events before
      // navigation. A renderer that never acknowledges must not block login or
      // page capture indefinitely.
      const enabled = win.webContents.debugger
        .sendCommand("Network.enable", {
          maxResourceBufferSize: 8 * 1024 * 1024,
          maxTotalBufferSize: 32 * 1024 * 1024,
        })
        .catch(() => undefined);
      await withAbort(
        Promise.race([
          enabled,
          new Promise<void>((resolve) => setTimeout(resolve, 150)),
        ]),
        signal,
      );
    }
    await withAbort(
      new Promise<void>((resolve, reject) => {
        documentReady = () => {
          const current: unknown = win.webContents.getURL?.();
          refreshWorkId(current);
          if (typeof current === "string" && sessions.allowed(target, current)) {
            resolve();
          }
        };
        win.webContents.on("dom-ready", documentReady);
        void win.loadURL(url).then(resolve, reject);
      }),
      signal,
    );
    signal.throwIfAborted();
    refreshWorkId(win.webContents.getURL?.());
    // Restoring Douyin/XHS localStorage triggers one reload from the
    // SiteSessions dom-ready handler. Let that reload settle BEFORE opening
    // comment drawers or scrolling so comment work runs on the final page.
    if (
      (platform === "douyin" || platform === "xiaohongshu") &&
      sessions.hasLocalStorageAuthorization?.(platform) === true
    ) {
      await pause(1000, signal);
      refreshWorkId(win.webContents.getURL?.());
    }
    if (onCommentBatch && platform === "xiaohongshu") {
      // The XHS note shell resolves navigation before its comment component
      // mounts; wait for the real list instead of scrolling the page shell.
      for (let attempt = 0; attempt < 20; attempt++) {
        const ready = await executePageScript<boolean>(
          win.webContents,
          "check-xhs-comments-ready",
          CHECK_XHS_COMMENTS_READY_SCRIPT,
          [],
          signal,
          getConsoleErrors,
        );
        if (ready) break;
        await pause(500, signal);
      }
    }
    if (onCommentBatch && platform === "douyin") {
      const opened = await executePageScript<boolean>(
        win.webContents,
        "open-douyin-comments",
        OPEN_DOUYIN_COMMENTS_SCRIPT,
        [],
        signal,
        getConsoleErrors,
      );
      if (opened) await pause(800, signal);
    }
    if (onCommentBatch && platform === "zhihu" && workId) {
      await executePageScript<boolean>(
        win.webContents,
        "open-zhihu-comments",
        OPEN_ZHIHU_COMMENTS_SCRIPT,
        [workId],
        signal,
        getConsoleErrors,
      );
      await pause(2500, signal);
    }
    if (onCommentBatch && platform === "csdn") {
      // CSDN's static HTML contains the side-panel button before its comment
      // script attaches the click handler. Give the page a short settling
      // window, then retry until a real row is rendered.
      await pause(2200, signal);
      for (let attempt = 0; attempt < 12; attempt++) {
        const ready = await executePageScript<boolean>(
          win.webContents,
          "check-csdn-comments-trigger",
          CHECK_CSDN_COMMENTS_TRIGGER_SCRIPT,
          [],
          signal,
          getConsoleErrors,
        );
        if (ready) break;
        await pause(500, signal);
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        await executePageScript<boolean>(
          win.webContents,
          "open-csdn-comments",
          OPEN_CSDN_COMMENTS_SCRIPT,
          [],
          signal,
          getConsoleErrors,
        );
        await pause(1200, signal);
        const rows = await executePageScript<number>(
          win.webContents,
          "count-csdn-comments",
          COUNT_CSDN_COMMENTS_SCRIPT,
          [],
          signal,
          getConsoleErrors,
        );
        if (rows > 0) break;
      }
    }
    if (platform === "taobao") {
      // At most 6 s for hydration, then 8.4 s for lazy detail images. Stop on
      // three unchanged snapshots; never scroll a review feed or click SKUs.
      const detailSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      const step = (scroll: boolean) =>
        executePageScript<TaobaoLoadStepResult>(
          win.webContents,
          "taobao-load-step",
          TAOBAO_LOAD_STEP_SCRIPT,
          [scroll],
          detailSignal,
          getConsoleErrors,
        );
      try {
        for (let attempt = 0; attempt < 20; attempt++) {
          const state = await step(false);
          if (state.blocked) {
            throw new AuthorizationRequired(
              "淘宝/天猫需要人工完成原站登录或安全验证",
            );
          }
          if (state.ready) break;
          await pause(300, detailSignal);
        }
        let previous = "";
        let unchanged = 0;
        for (let attempt = 0; attempt < 24; attempt++) {
          const state = await step(true);
          if (state.blocked) {
            throw new AuthorizationRequired(
              "淘宝/天猫需要人工完成原站登录或安全验证",
            );
          }
          unchanged = state.signature === previous ? unchanged + 1 : 0;
          if (unchanged >= 3) break;
          previous = state.signature;
          await pause(350, detailSignal);
        }
      } catch (error) {
        // The lazy-loading budget limits optional work. Keep the rendered
        // product when it expires; extraction still validates login and title.
        signal.throwIfAborted();
        if (error instanceof AuthorizationRequired || !detailSignal.aborted) {
          throw error;
        }
      }
    }
    for (
      let i = 0;
      i < (platform === "taobao" ? 0 : needsCommentLoad ? 12 : 3);
      i++
    ) {
      await pause(1000, signal);
      if (needsCommentLoad) {
        await executePageScript<void>(
          win.webContents,
          "scroll-comments",
          SCROLL_COMMENTS_SCRIPT,
          [],
          signal,
          getConsoleErrors,
        );
      }
    }
    if (onCommentBatch && platform === "zhihu" && workId) {
      const payload = await executePageScript<
        Record<string, unknown> | undefined
      >(
        win.webContents,
        "request-zhihu-comments",
        REQUEST_ZHIHU_COMMENTS_SCRIPT,
        [workId],
        signal,
        getConsoleErrors,
      );
      if (payload) {
        commentBatchCount++;
        onCommentBatch({
          platform,
          workId,
          payload,
          url: `https://www.zhihu.com/api/v4/answers/${encodeURIComponent(workId)}/comments`,
        });
      }
    }
    if (onCommentBatch && platform === "xiaohongshu" && workId) {
      // The XHS API can deliver the next page before CDP emits its loading
      // event. The rendered top-level rows are an identity-safe fallback and
      // include every page that the authenticated scroller has visibly loaded.
      const rows = await executePageScript<Array<Record<string, unknown>>>(
        win.webContents,
        "page-comments",
        PAGE_COMMENTS_SCRIPT,
        [],
        signal,
        getConsoleErrors,
      );
      if (Array.isArray(rows) && rows.length) {
        commentBatchCount++;
        onCommentBatch({
          platform,
          workId,
          payload: { success: true, data: { comments: rows } },
          url: `https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?note_id=${encodeURIComponent(workId)}`,
        });
      }
    }
    if (onCommentBatch && platform === "douyin") {
      await settlePendingBodies();
      refreshWorkId(win.webContents.getURL?.());
      flushBufferedDouyinBatches();
    }
    if (onCommentBatch && platform === "douyin" && workId) {
      try {
        const direct = await executePageScript<
          DirectDouyinCommentsResult | undefined
        >(
          win.webContents,
          "request-douyin-comments",
          REQUEST_DOUYIN_COMMENTS_SCRIPT,
          [workId],
          signal,
          getConsoleErrors,
        );
        await pause(500, signal);
        await settlePendingBodies();
        flushBufferedDouyinBatches();
        emitDirectDouyinComments(direct);
      } catch (error) {
        if (signal.aborted || error instanceof RendererScriptError) throw error;
        // The page may not expose its signer; the normal scroll/request path
        // remains authoritative and will report a precise empty-response state.
      }
    }
    if (platform === "zsxq" && !zsxqArticleId(url)) {
      for (
        let attempt = 0;
        attempt < 12 && !zsxqTopics.length && !captureError;
        attempt++
      ) {
        await pause(500, signal);
      }
    }
    let snapshot = await executePageScript<RenderedSnapshot>(
      win.webContents,
      "snapshot-page",
      SNAPSHOT_PAGE_SCRIPT,
      [platform === "web" || platform === "zsxq" || platform === "taobao"],
      signal,
      getConsoleErrors,
    );
    if (platform === "web" || platform === "zsxq" || platform === "taobao") {
      snapshot.httpStatus = httpStatus;
    }
    if (platform === "wechat-channel") {
      const shareUrl = wechatChannelsShareAddress(url);
      if (!shareUrl) throw new Error("无法识别视频号分享链接");
      // Yuanbao alone issues the short-lived token-bearing playback page.
      // Keep that credential in a separate official page, matching the page
      // boundary used by qiaomu-clipper.
      const yuanbao = await sessions.open("wechat-channel", false);
      const stopYuanbao = () => sessions.release(yuanbao);
      let yuanbaoConsole: ReturnType<typeof attachConsoleCapture> | undefined;
      try {
        signal.addEventListener("abort", stopYuanbao, { once: true });
        if (signal.aborted) {
          stopYuanbao();
          signal.throwIfAborted();
        }
        yuanbaoConsole = attachConsoleCapture(
          yuanbao.webContents as RendererWebContents,
        );
        await withAbort(yuanbao.loadURL("https://yuanbao.tencent.com/"), signal);
        const parsedResponse = await executePageScript<Record<string, unknown>>(
          yuanbao.webContents,
          "request-wechat-finder-playable",
          REQUEST_WECHAT_FINDER_PLAYABLE_SCRIPT,
          [shareUrl],
          signal,
          () => yuanbaoConsole?.errors() ?? [],
        );
        const parsed = wechatChannelsPlayableFromParse(parsedResponse);
        if (parsed.state === "login") {
          throw new AuthorizationRequired(
            "腾讯元宝登录状态已失效，请重新登录后继续视频号采集",
          );
        }
        if (parsed.state !== "ready") {
          throw new Error(
            "腾讯元宝未返回视频号播放地址，分享链接可能已失效或当前账号无权观看",
          );
        }
        if (!wechatChannelsPlayableAddress(parsed.address)) {
          throw new Error("腾讯元宝返回的视频号播放地址无效");
        }
        const player = await sessions.open("wechat-channel", false);
        const stopPlayer = () => sessions.release(player);
        let playerConsole: ReturnType<typeof attachConsoleCapture> | undefined;
        try {
          signal.addEventListener("abort", stopPlayer, { once: true });
          if (signal.aborted) {
            stopPlayer();
            signal.throwIfAborted();
          }
          playerConsole = attachConsoleCapture(
            player.webContents as RendererWebContents,
          );
          await withAbort(player.loadURL(parsed.address), signal);
          const detailResponse = await executePageScript<
            Record<string, unknown>
          >(
            player.webContents,
            "request-wechat-finder-feed",
            REQUEST_WECHAT_FINDER_FEED_SCRIPT,
            [parsed.address],
            signal,
            () => playerConsole?.errors() ?? [],
          );
          const status = Number(detailResponse.status || 0);
          if (
            status === 401 ||
            status === 403 ||
            (status >= 300 && status < 400)
          ) {
            throw new AuthorizationRequired(
              "视频号播放授权已失效，请重新登录腾讯元宝后继续采集",
            );
          }
          if (detailResponse.state === "unavailable") {
            throw new Error("视频号播放页未返回可核验的数据");
          }
          const node = `<script type="application/json" data-clip2md-live-state="wechat-finder">${JSON.stringify(detailResponse).replace(/</g, "\\u003c")}</script>`;
          snapshot.html += node;
        } finally {
          playerConsole?.detach();
          signal.removeEventListener("abort", stopPlayer);
          sessions.release(player);
        }
      } finally {
        yuanbaoConsole?.detach();
        signal.removeEventListener("abort", stopYuanbao);
        sessions.release(yuanbao);
      }
    }
    let douyinDetail: Record<string, unknown> | undefined;
    let xhsDetail: Record<string, unknown> | undefined;
    const xhsWorkId =
      platform === "xiaohongshu"
        ? new URL(url).pathname.match(
            /^\/(?:zh\/)?(?:explore|discovery\/item)\/([a-f0-9]{24})(?:\/|$)/i,
          )?.[1]
        : undefined;
    if (xhsWorkId) {
      const parsed = new URL(url);
      xhsDetail = await executePageScript<Record<string, unknown> | undefined>(
        win.webContents,
        "request-xhs-detail",
        REQUEST_XHS_DETAIL_SCRIPT,
        [xhsWorkId, parsed.searchParams.get("xsec_token") || ""],
        signal,
        getConsoleErrors,
      );
      if (xhsDetail) {
        const node = `<script type="application/json" data-clip2md-live-state="xiaohongshu-api">${JSON.stringify(xhsDetail).replace(/</g, "\\u003c")}</script>`;
        if (
          !onCommentBatch &&
          /(?:请先登录|请登录后查看|登录后查看|登录后继续访问|安全验证|访问验证|访问环境异常|验证码|滑块验证)/.test(
            snapshot.html,
          )
        ) {
          snapshot = {
            url,
            html: `<html><head><title>小红书笔记</title></head><body>${node}</body></html>`,
            audios: [],
            videos: [],
          };
        } else {
          snapshot.html += node;
        }
      }
    }
    if (platform === "douyin" && workId) {
      const challenge =
        /(?:验证码中间页|安全验证|访问验证|请完成验证|滑块验证)/.test(
          snapshot.html,
        );
      if (challenge) {
        // The challenge shell blocks detail and comment endpoints. The same
        // authenticated partition can still access them after loading the
        // public feed, so keep the debugger listener alive and switch briefly.
        await withAbort(win.loadURL("https://www.douyin.com/"), signal);
        await pause(1000, signal);
      }
      douyinDetail = await executePageScript<
        Record<string, unknown> | undefined
      >(
        win.webContents,
        "request-douyin-detail",
        REQUEST_DOUYIN_DETAIL_SCRIPT,
        [workId],
        signal,
        getConsoleErrors,
      );
      if (douyinDetail) {
        const node = `<script type="application/json" data-clip2md-live-state="douyin-api">${JSON.stringify(douyinDetail).replace(/</g, "\\u003c")}</script>`;
        if (challenge) {
          if (onCommentBatch) {
            const direct = await executePageScript<
              DirectDouyinCommentsResult | undefined
            >(
              win.webContents,
              "request-douyin-comments-after-challenge",
              REQUEST_DOUYIN_COMMENTS_SCRIPT,
              [workId],
              signal,
              getConsoleErrors,
            );
            await pause(1000, signal);
            await settlePendingBodies();
            flushBufferedDouyinBatches();
            emitDirectDouyinComments(direct);
          }
          snapshot = {
            url,
            html: `<html><head><title>抖音作品</title></head><body>${node}</body></html>`,
            audios: [],
            videos: [],
          };
        } else {
          snapshot.html += node;
        }
      }
      if (onCommentBatch && !challenge && commentBatchCount === 0) {
        await settlePendingBodies();
        flushBufferedDouyinBatches();
        if (commentBatchCount === 0) {
          const domComments = await executePageScript<
            Array<Record<string, unknown>>
          >(
            win.webContents,
            "douyin-dom-comments",
            DOUYIN_DOM_COMMENTS_SCRIPT,
            [workId],
            signal,
            getConsoleErrors,
          );
          if (Array.isArray(domComments) && domComments.length > 0) {
            const currentUrl =
              typeof win.webContents.getURL === "function" &&
              win.webContents.getURL()
                ? win.webContents.getURL()
                : snapshot.url || url;
            commentBatchCount++;
            onCommentBatch({
              platform: "douyin",
              workId,
              payload: {
                status_code: 0,
                comments: domComments,
                has_more: 0,
              },
              url: currentUrl,
            });
          }
        }
      }
    }
    if (capturedMediaUrls.length) {
      snapshot.videos = [
        ...capturedMediaUrls.map((src) => ({
          src,
          playing: false,
          visible: true,
          area: 0,
          identities: workId ? [workId] : [],
        })),
        ...snapshot.videos,
      ].slice(0, 32);
    }
    if (
      platform === "taobao" &&
      taobaoItemId(snapshot.url) &&
      taobaoItemId(snapshot.url) !== taobaoItemId(url)
    ) {
      throw new Error("淘宝/天猫已跳转到其他商品，未读取目标内容");
    }
    const snapshotWorkId = workIdFromUrl(snapshot.url);
    const isDouyinJingxuanRoot =
      platform === "douyin" &&
      Boolean(workId) &&
      !snapshotWorkId &&
      /^\/(?:jingxuan)?$/.test(new URL(snapshot.url).pathname);
    if (
      !sessions.allowed(target, snapshot.url) ||
      platformFor(snapshot.url) !== platform ||
      ((platform === "douyin" || platform === "xiaohongshu") &&
        new URL(url).pathname !== "/" &&
        !snapshotWorkId &&
        !isDouyinJingxuanRoot) ||
      (platform !== "zsxq" &&
        workId &&
        snapshotWorkId !== workId &&
        !isDouyinJingxuanRoot)
    ) {
      throw platform === "web"
        ? new Error("页面跳转到授权域名以外，未读取目标内容")
        : new AuthorizationRequired(
            "页面跳转到登录或其他作品，请在原站授权后重试",
          );
    }
    if (
      platform === "douyin" &&
      /(?:验证码中间页|安全验证|访问验证|请完成验证|滑块验证)/.test(
        snapshot.html,
      ) &&
      !douyinDetail
    ) {
      throw new AuthorizationRequired(
        "抖音原站出现验证码或访问验证，请在登录窗口完成验证后重试",
      );
    }
    await settlePendingBodies();
    flushBufferedDouyinBatches();
    signal.throwIfAborted();
    if (captureError) {
      throw captureError instanceof Error
        ? captureError
        : new Error("评论采集失败");
    }
    if (platform === "zsxq") {
      snapshot.zsxqVideoUrls = zsxqVideoUrls;
      snapshot.zsxqTopics = zsxqTopics.filter(
        (row) => !workId || row.topicId === workId,
      );
      snapshot.zsxqComments = zsxqComments.filter(
        (row) => !workId || row.topicId === workId,
      );
      if (zsxqOptions) {
        await zsxqRead(win.webContents, snapshot, url, signal, zsxqOptions);
        if (zsxqOptions.players) {
          for (let attempt = 0; attempt < 8 && zsxqPending.size; attempt++) {
            await pause(250, signal);
          }
          await settlePendingBodies();
          if (captureError) {
            throw captureError instanceof Error
              ? captureError
              : new Error("知识星球播放器响应读取失败");
          }
        }
      }
    }
    return snapshot;
  } finally {
    consoleCapture?.detach();
    if (trackingNavigation) {
      win.webContents.removeListener("did-navigate", navigated);
      win.webContents.removeListener("did-redirect-navigation", redirected);
    }
    if (documentReady) {
      win.webContents.removeListener("dom-ready", documentReady);
    }
    signal.removeEventListener("abort", stop);
    if (attached && !win.isDestroyed()) {
      try {
        win.webContents.debugger.detach();
      } catch {
        /* Window already stopped. */
      }
    }
    sessions.release(win);
  }
}

/** Select a route-specific work identity without confusing a containing page. */
export function workIdentityFromUrl(value: string): string | undefined {
  try {
    if (platformFor(value) === "zsxq") return zsxqTopicId(value);
    const parsed = new URL(value);
    // Answer URLs can also contain broad article or video path segments.
    const answerId = parsed.pathname.match(
      /\/answer\/([1-9]\d{0,19})(?:\/|$)/,
    )?.[1];
    const pathId = parsed.pathname.match(
      /\/(?:video|explore|discovery\/item|status|article|article\/details|p|note|slides|short-video|opus)\/([A-Za-z0-9]+)/,
    )?.[1];
    const modalId =
      parsed.searchParams.get("modal_id") ||
      parsed.searchParams.get("aweme_id");
    return (
      answerId ||
      pathId ||
      (/^[1-9]\d{0,19}$/.test(modalId || "") ? modalId || undefined : undefined)
    );
  } catch {
    return;
  }
}
