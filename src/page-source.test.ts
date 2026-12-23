// @vitest-environment jsdom
import vm from "node:vm";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { EventEmitter } from 'node:events';
import { SNAPSHOT_PAGE_SCRIPT, sourcePage, workIdentityFromUrl } from "./page-source";
import { AuthorizationRequired, type SiteSessions } from './auth';
import type { RenderedSnapshot } from "./adapters/rendered-sites";
import type { CommentBatch } from "./comments";
import { RendererScriptError } from "./renderer-script";
import { publicPageStates } from "./adapters/site-state";

const snapshotPage = vm.runInThisContext(
  "(" + SNAPSHOT_PAGE_SCRIPT + ")",
) as (genericWeb?: boolean) => RenderedSnapshot;

describe("snapshotPage", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("keeps Douyin inline pace state for the offline property parser", () => {
    const detail = {
      aweme_id: "123",
      desc: "正文标题",
      author: { nickname: "作者" },
    };
    document.head.innerHTML = `<script>window.__pace_f.push(${JSON.stringify([
      1,
      JSON.stringify({ videoDetail: detail }),
    ])});</script>`;
    const snapshot = snapshotPage();
    const states = publicPageStates(
      new DOMParser().parseFromString(snapshot.html, "text/html"),
    );
    expect(states).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          videoDetail: expect.objectContaining({ aweme_id: "123" }),
        }),
      ]),
    );
  });

  it("does not copy unrelated executable page scripts", () => {
    document.head.innerHTML =
      "<script>window.__private_token = 'secret'</script>";
    const snapshot = snapshotPage();
    expect(snapshot.html).not.toContain("__private_token");
  });
  it("keeps inert JSON-LD source metadata while dropping executable scripts", () => {
    document.head.innerHTML = '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"标题"}</script>';
    const snapshot = snapshotPage();
    expect(snapshot.html).toContain('application/ld+json');
    expect(snapshot.html).toContain('"headline":"标题"');
  });
  it("keeps XHS initial state for note metadata and media extraction", () => {
    document.head.innerHTML = `<script>window.__INITIAL_STATE__=${JSON.stringify({ note: { noteId: "0123456789abcdef01234567", desc: "正文" } })};</script>`;
    const snapshot = snapshotPage();
    expect(snapshot.html).toContain("__INITIAL_STATE__");
    expect(publicPageStates(new DOMParser().parseFromString(snapshot.html, "text/html"))).toEqual(
      expect.arrayContaining([expect.objectContaining({ note: expect.objectContaining({ desc: "正文" }) })]),
    );
  });
  it('preserves generic JSON-LD and records computed hidden elements without collecting media',()=>{
    document.head.innerHTML='<style>.invisible {display:none}</style><script type="application/ld+json">{"@type":"Article","author":"作者"}</script><script>window.privateToken="secret"</script>';
    document.body.innerHTML='<main>正文</main><div class="invisible">请先登录</div><video src="/private.mp4"></video>';
    const result=snapshotPage(true);
    expect(result.html).toContain('application/ld+json');expect(result.html).not.toContain('privateToken');
    expect(new DOMParser().parseFromString(result.html,'text/html').querySelector('.invisible')?.hasAttribute('hidden')).toBe(true);
    expect(result.videos).toEqual([]);expect(result.webAccess).toEqual({loginForm:false,loginOverlay:false});
  });
  it('identifies a visible modal login gate without treating a cookie dialog as login',()=>{
    const rectangles=vi.spyOn(Element.prototype,'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
    try {
      document.body.innerHTML='<main>正文</main><div role="dialog">接受 Cookie</div>';
      expect(snapshotPage(true).webAccess?.loginOverlay).toBe(false);
      document.body.innerHTML='<main>正文</main><div role="dialog">登录后继续阅读<input type="password"></div>';
      expect(snapshotPage(true).webAccess).toEqual({loginForm:true,loginOverlay:true});
    } finally {rectangles.mockRestore();}
  });
});

it('passes the main-document HTTP status through the generic rendered snapshot',async()=>{
  vi.useFakeTimers();
  const url='https://example.com/private';
  const web=Object.assign(new EventEmitter(),{getURL:()=>url,executeJavaScript:vi.fn(async()=>({url,html:'<title>登录</title>',videos:[]}))});
  const win={webContents:web,loadURL:vi.fn(async()=>{web.emit('did-navigate',{},url,401);})};
  const sessions={targetFor:()=> 'web:example.com',open:vi.fn(async()=>win),allowed:()=>true,release:vi.fn()};
  try {
    const result=sourcePage(sessions as unknown as SiteSessions,url,new AbortController().signal);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({httpStatus:401});expect(sessions.release).toHaveBeenCalled();
    expect(web.listenerCount('did-navigate')).toBe(0);
    expect(web.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining(')(true)'),false);
  } finally {vi.useRealTimers();}
});

describe("workIdentityFromUrl", () => {
  it.each([
    ["https://www.zhihu.com/question/433226615/answer/107204764383", "107204764383"],
    ["https://www.douyin.com/video/7698659081447329050", "7698659081447329050"],
    ["https://www.douyin.com/slides/7698659081447329050", "7698659081447329050"],
    ["https://www.douyin.com/note/7698659081447329050", "7698659081447329050"],
    ["https://www.douyin.com/jingxuan?modal_id=7698659081447329050", "7698659081447329050"],
    ["https://www.douyin.com/jingxuan?aweme_id=7698659081447329050", "7698659081447329050"],
    ["https://www.bilibili.com/opus/1261621092485693461/", "1261621092485693461"],
  ])("selects the work identity from %s", (url, identity) => {
    expect(workIdentityFromUrl(url)).toBe(identity);
  });
});

describe('Taobao local page loading',()=>{
  const url='https://item.taobao.com/item.htm?id=123';
  function pageFixture(challenge=false,changing=false){
    let steps=0;
    const snapshot={url,html:'<h1>商品</h1><div id="description">详情</div>',videos:[]};
    const web=Object.assign(new EventEmitter(),{getURL:()=>url,executeJavaScript:vi.fn(async(script:string)=>{
      if(script.includes('taobaoLoadStep'))return {ready:true,blocked:challenge,signature:changing?String(++steps):'stable'};
      return snapshot;
    })});
    const win={webContents:web,loadURL:vi.fn(async()=>{})};
    const sessions={targetFor:()=> 'taobao',open:vi.fn(async()=>win),allowed:()=>true,release:vi.fn()};
    return {sessions,web};
  }
  it.each([false,true])('bounds lazy-loading with changing=%s and takes a DOM-only snapshot',async changing=>{
    vi.useFakeTimers();
    const f=pageFixture(false,changing);
    try{
      const pending=sourcePage(f.sessions as unknown as SiteSessions,url,new AbortController().signal);
      await vi.runAllTimersAsync();
      expect((await pending).url).toBe(url);
      const calls=f.web.executeJavaScript.mock.calls;
      expect(calls.filter(([script])=>script.includes('taobaoLoadStep')).length).toBeLessThanOrEqual(25);
      expect(calls.at(-1)?.[0]).toContain(')(true)');
      expect(f.sessions.release).toHaveBeenCalled();
      expect(f.web.listenerCount('did-navigate')).toBe(0);
    }finally{vi.useRealTimers();}
  });
  it('stops at a verification page and releases the hidden window',async()=>{
    const f=pageFixture(true);
    await expect(sourcePage(f.sessions as unknown as SiteSessions,url,new AbortController().signal)).rejects.toThrow('人工');
    expect(f.web.executeJavaScript).toHaveBeenCalledOnce();expect(f.sessions.release).toHaveBeenCalled();
  });
  it('captures the rendered product when optional lazy loading reaches its budget',async()=>{
    vi.useFakeTimers();const f=pageFixture(false,true);const budget=new AbortController();
    const timeout=vi.spyOn(AbortSignal,'timeout').mockReturnValueOnce(budget.signal);
    try {
      const pending=sourcePage(f.sessions as unknown as SiteSessions,url,new AbortController().signal);
      await vi.advanceTimersByTimeAsync(1000);budget.abort(new DOMException('budget','TimeoutError'));
      await vi.runAllTimersAsync();
      expect((await pending).url).toBe(url);
      expect(f.web.executeJavaScript.mock.calls.at(-1)?.[0]).toContain(')(true)');
      expect(f.sessions.release).toHaveBeenCalled();
    }finally{timeout.mockRestore();vi.useRealTimers();}
  });
  it('rejects a search page before opening a capture session',async()=>{
    const f=pageFixture();
    await expect(sourcePage(f.sessions as unknown as SiteSessions,'https://s.taobao.com/search?q=test',new AbortController().signal)).rejects.toThrow('详情链接');
    expect(f.sessions.open).not.toHaveBeenCalled();
  });
  it('cancels pending lazy loading and releases the session',async()=>{
    vi.useFakeTimers();const f=pageFixture(false,true);const controller=new AbortController();
    try{
      const pending=sourcePage(f.sessions as unknown as SiteSessions,url,controller.signal);
      const rejected=expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(1000);controller.abort();await rejected;
      expect(f.sessions.release).toHaveBeenCalled();
    }finally{vi.useRealTimers();}
  });
});

it('retries the first Douyin snapshot when restored localStorage reloads the renderer', async () => {
  vi.useFakeTimers();
  const url = 'https://www.douyin.com/video/1234567890123456789';
  const snapshot = { url, html: '<main>视频</main>', videos: [] };
  const executeJavaScript = vi.fn()
    .mockRejectedValueOnce(new Error('Script failed to execute, this normally means an error was thrown.'))
    .mockResolvedValue(snapshot);
  const web = Object.assign(new EventEmitter(), {
    getURL: () => url,
    executeJavaScript,
    debugger: {
      attach: vi.fn(),
      detach: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
      sendCommand: vi.fn(async () => ({})),
    },
  });
  const win = { webContents: web, loadURL: vi.fn(async () => {}), isDestroyed: () => false, destroy: vi.fn() };
  const sessions = {
    targetFor: () => 'douyin',
    open: vi.fn(async () => win),
    allowed: () => true,
    release: vi.fn(),
  };
  try {
    const pending = sourcePage(sessions as unknown as SiteSessions, url, new AbortController().signal);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ url });
    expect(executeJavaScript.mock.calls.filter(([script]) => String(script).includes('function snapshotPage')).length).toBe(2);
    expect(sessions.release).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

describe("renderer script error handling (BUG-04)", () => {
  it("fails fast on the first attempt with RendererScriptError for deterministic failure envelopes", async () => {
    vi.useFakeTimers();
    const url = "https://example.com/article";
    const executeJavaScript = vi.fn(async () => ({
      __clip2mdRendererResult: true,
      ok: false,
      stage: "snapshot-page",
      name: "ReferenceError",
      message: "__name is not defined",
    }));
    const web = Object.assign(new EventEmitter(), {
      getURL: () => url,
      executeJavaScript,
    });
    const win = {
      webContents: web,
      loadURL: vi.fn(async () => {}),
      isDestroyed: () => false,
      destroy: vi.fn(),
    };
    const sessions = {
      targetFor: () => "web:example.com",
      open: vi.fn(async () => win),
      allowed: () => true,
      release: vi.fn(),
    };
    try {
      const pending = sourcePage(
        sessions as unknown as SiteSessions,
        url,
        new AbortController().signal,
      );
      const caught = pending.then(
        () => undefined,
        (error) => error,
      );
      await vi.runAllTimersAsync();
      const error = await caught;
      expect(error).toBeInstanceOf(RendererScriptError);
      expect((error as Error).message).toContain(
        "[snapshot-page] ReferenceError: __name is not defined",
      );
      expect(executeJavaScript).toHaveBeenCalledTimes(1);
      expect(sessions.release).toHaveBeenCalled();
      expect(web.listenerCount("console-message")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries when a snapshot failure envelope reports 页面文档尚未就绪 and succeeds on the next attempt", async () => {
    vi.useFakeTimers();
    const url = "https://example.com/article";
    const snapshot = { url, html: "<main>正文</main>", videos: [] };
    const executeJavaScript = vi
      .fn()
      .mockResolvedValueOnce({
        __clip2mdRendererResult: true,
        ok: false,
        stage: "snapshot-page",
        name: "Error",
        message: "页面文档尚未就绪",
      })
      .mockResolvedValueOnce({
        __clip2mdRendererResult: true,
        ok: true,
        value: snapshot,
      });
    const web = Object.assign(new EventEmitter(), {
      getURL: () => url,
      executeJavaScript,
    });
    const win = {
      webContents: web,
      loadURL: vi.fn(async () => {}),
      isDestroyed: () => false,
      destroy: vi.fn(),
    };
    const sessions = {
      targetFor: () => "web:example.com",
      open: vi.fn(async () => win),
      allowed: () => true,
      release: vi.fn(),
    };
    try {
      const pending = sourcePage(
        sessions as unknown as SiteSessions,
        url,
        new AbortController().signal,
      );
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ url, html: "<main>正文</main>" });
      expect(executeJavaScript).toHaveBeenCalledTimes(2);
      expect(sessions.release).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Douyin comment capture and identity guards (ISSUE-01)", () => {
  interface DouyinFixtureOptions {
    initialUrl: string;
    snapshotUrl?: string;
    snapshotHtml?: string;
    bodiesByRequestId?: Record<string, { body: string; base64Encoded?: boolean }>;
    onLoadURL?: (ctx: {
      web: EventEmitter & { getURL: () => string };
      cdp: EventEmitter & { sendCommand: ReturnType<typeof vi.fn> };
      setCurrentUrl: (next: string) => void;
    }) => Promise<void>;
    executeScript?: (script: string) => Promise<unknown>;
  }

  function createDouyinFixture(options: DouyinFixtureOptions) {
    let currentUrl = options.initialUrl;
    const cdp = Object.assign(new EventEmitter(), {
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: vi.fn(
        async (method: string, params?: Record<string, unknown>) => {
          if (method === "Network.getResponseBody") {
            const reqId = String(params?.requestId ?? "");
            return options.bodiesByRequestId?.[reqId] ?? { body: "", base64Encoded: false };
          }
          return {};
        },
      ),
    });
    const executeJavaScript = vi.fn(async (script: string) => {
      if (options.executeScript) {
        const custom = await options.executeScript(script);
        if (custom !== undefined) return custom;
      }
      if (script.includes('stage: "open-douyin-comments"')) {
        return { __clip2mdRendererResult: true, ok: true, value: true };
      }
      if (script.includes('stage: "scroll-comments"')) {
        return { __clip2mdRendererResult: true, ok: true, value: undefined };
      }
      if (script.includes('stage: "request-douyin-comments"')) {
        return { __clip2mdRendererResult: true, ok: true, value: undefined };
      }
      if (script.includes('stage: "snapshot-page"')) {
        return {
          __clip2mdRendererResult: true,
          ok: true,
          value: {
            url: options.snapshotUrl ?? currentUrl,
            html: options.snapshotHtml ?? "<main>视频</main>",
            videos: [],
          },
        };
      }
      if (script.includes('stage: "request-douyin-detail"')) {
        return { __clip2mdRendererResult: true, ok: true, value: undefined };
      }
      if (script.includes('stage: "douyin-dom-comments"')) {
        return { __clip2mdRendererResult: true, ok: true, value: [] };
      }
      return { __clip2mdRendererResult: true, ok: true, value: undefined };
    });
    const web = Object.assign(new EventEmitter(), {
      getURL: () => currentUrl,
      executeJavaScript,
      debugger: cdp,
    });
    const win = {
      webContents: web,
      loadURL: vi.fn(async () => {
        if (options.onLoadURL) {
          await options.onLoadURL({
            web,
            cdp,
            setCurrentUrl: (next: string) => {
              currentUrl = next;
            },
          });
        }
      }),
      isDestroyed: () => false,
      destroy: vi.fn(),
    };
    const sessions = {
      targetFor: () => "douyin",
      open: vi.fn(async () => win),
      allowed: () => true,
      release: vi.fn(),
    };
    return { sessions, win, web, cdp, executeJavaScript };
  }

  it("enables CDP Network with raised 8 MiB resource and 32 MiB total buffer sizes", async () => {
    vi.useFakeTimers();
    const url = "https://www.douyin.com/video/7698659081447329050";
    const fixture = createDouyinFixture({ initialUrl: url });
    try {
      const pending = sourcePage(
        fixture.sessions as unknown as SiteSessions,
        url,
        new AbortController().signal,
        () => {},
      );
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ url });
      expect(fixture.cdp.sendCommand).toHaveBeenCalledWith("Network.enable", {
        maxResourceBufferSize: 8 * 1024 * 1024,
        maxTotalBufferSize: 32 * 1024 * 1024,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("intercepts /aweme/v1/web/comment/list without trailing slash while ignoring /reply", async () => {
    vi.useFakeTimers();
    const workId = "7698659081447329050";
    const url = `https://www.douyin.com/video/${workId}`;
    const listUrl = `https://www.douyin.com/aweme/v1/web/comment/list?aweme_id=${workId}&cursor=0`;
    const replyUrl = `https://www.douyin.com/aweme/v1/web/comment/list/reply?aweme_id=${workId}&comment_id=1`;
    const listPayload = {
      status_code: 0,
      comments: [{ cid: "c1", text: "无斜杠接口主评论" }],
    };
    const batches: CommentBatch[] = [];
    const fixture = createDouyinFixture({
      initialUrl: url,
      bodiesByRequestId: {
        "req-list": { body: JSON.stringify(listPayload), base64Encoded: false },
        "req-reply": {
          body: JSON.stringify({ status_code: 0, comments: [{ cid: "r1", text: "子回复" }] }),
          base64Encoded: false,
        },
      },
      onLoadURL: async ({ cdp }) => {
        cdp.emit("message", {}, "Network.responseReceived", {
          requestId: "req-list",
          response: { url: listUrl, status: 200 },
        });
        cdp.emit("message", {}, "Network.responseReceived", {
          requestId: "req-reply",
          response: { url: replyUrl, status: 200 },
        });
        cdp.emit("message", {}, "Network.loadingFinished", { requestId: "req-list" });
        cdp.emit("message", {}, "Network.loadingFinished", { requestId: "req-reply" });
      },
    });
    try {
      const pending = sourcePage(
        fixture.sessions as unknown as SiteSessions,
        url,
        new AbortController().signal,
        (batch) => batches.push(batch),
      );
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ url });
      expect(batches).toEqual([
        {
          platform: "douyin",
          workId,
          url: listUrl,
          payload: listPayload,
        },
      ]);
      expect(fixture.cdp.sendCommand).toHaveBeenCalledWith(
        "Network.getResponseBody",
        { requestId: "req-list" },
      );
      expect(fixture.cdp.sendCommand).not.toHaveBeenCalledWith(
        "Network.getResponseBody",
        { requestId: "req-reply" },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("buffers early comment batches for v.douyin.com short links and flushes only the matching aweme_id after redirect", async () => {
    vi.useFakeTimers();
    const shortUrl = "https://v.douyin.com/iShortLink/";
    const targetWorkId = "7698659081447329050";
    const otherWorkId = "1111111111111111111";
    const resolvedUrl = `https://www.douyin.com/video/${targetWorkId}`;
    const matchingCommentUrl = `https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=${targetWorkId}&cursor=0`;
    const mismatchedCommentUrl = `https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=${otherWorkId}&cursor=0`;
    const matchingPayload = {
      status_code: 0,
      comments: [{ cid: "match-1", text: "短链重定向后的匹配评论" }],
    };
    const batches: CommentBatch[] = [];
    const fixture = createDouyinFixture({
      initialUrl: shortUrl,
      bodiesByRequestId: {
        "req-match": { body: JSON.stringify(matchingPayload), base64Encoded: false },
        "req-other": {
          body: JSON.stringify({
            status_code: 0,
            comments: [{ cid: "other-1", text: "其他作品评论" }],
          }),
          base64Encoded: false,
        },
      },
      onLoadURL: async ({ web, cdp, setCurrentUrl }) => {
        // Early comment responses arrive while still on v.douyin.com (workId unresolved).
        cdp.emit("message", {}, "Network.responseReceived", {
          requestId: "req-other",
          response: { url: mismatchedCommentUrl, status: 200 },
        });
        cdp.emit("message", {}, "Network.responseReceived", {
          requestId: "req-match",
          response: { url: matchingCommentUrl, status: 200 },
        });
        cdp.emit("message", {}, "Network.loadingFinished", { requestId: "req-other" });
        cdp.emit("message", {}, "Network.loadingFinished", { requestId: "req-match" });
        // Allow Network.getResponseBody microtasks to complete into the buffer.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(batches).toHaveLength(0);

        // Redirect reveals the target workId and flushes buffered matching batches.
        setCurrentUrl(resolvedUrl);
        web.emit("did-redirect-navigation", {}, resolvedUrl);
        expect(batches).toHaveLength(1);
      },
    });
    try {
      const pending = sourcePage(
        fixture.sessions as unknown as SiteSessions,
        shortUrl,
        new AbortController().signal,
        (batch) => batches.push(batch),
      );
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ url: resolvedUrl });
      expect(batches).toEqual([
        {
          platform: "douyin",
          workId: targetWorkId,
          url: matchingCommentUrl,
          payload: matchingPayload,
        },
      ]);
      expect(fixture.web.listenerCount("did-redirect-navigation")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits the direct { url, payload } backup from REQUEST_DOUYIN_COMMENTS_SCRIPT when CDP captured 0 batches", async () => {
    vi.useFakeTimers();
    const workId = "7698659081447329050";
    const url = `https://www.douyin.com/video/${workId}`;
    const directUrl = `https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=${workId}&cursor=0`;
    const directPayload = {
      status_code: 0,
      comments: [{ cid: "direct-1", text: "直连备份评论", user: { nickname: "作者甲" } }],
      has_more: 0,
    };
    const batches: CommentBatch[] = [];
    const fixture = createDouyinFixture({
      initialUrl: url,
      executeScript: async (script) => {
        if (script.includes('stage: "request-douyin-comments"')) {
          return {
            __clip2mdRendererResult: true,
            ok: true,
            value: { url: directUrl, payload: directPayload },
          };
        }
        return undefined;
      },
    });
    try {
      const pending = sourcePage(
        fixture.sessions as unknown as SiteSessions,
        url,
        new AbortController().signal,
        (batch) => batches.push(batch),
      );
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ url });
      expect(batches).toEqual([
        {
          platform: "douyin",
          workId,
          url: directUrl,
          payload: directPayload,
        },
      ]);
      const scripts = fixture.executeJavaScript.mock.calls.map(([script]) => String(script));
      expect(scripts.some((script) => script.includes('stage: "douyin-dom-comments"'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to identity-verified DOUYIN_DOM_COMMENTS_SCRIPT when CDP and direct request capture 0 batches", async () => {
    vi.useFakeTimers();
    const workId = "7698659081447329050";
    const url = `https://www.douyin.com/video/${workId}`;
    const initialPath = location.pathname + location.search;
    document.body.innerHTML = `
      <div data-e2e="comment-list">
        <div data-e2e="comment-item" data-cid="dom-101">
          <a href="/user/abc" data-e2e="comment-item-user-name">观众乙</a>
          <div data-e2e="comment-item-content">页面 DOM 兜底评论</div>
          <span data-e2e="comment-time" datetime="1700000000">2023-11-15 · 北京</span>
          <span data-e2e="digg-count">12</span>
        </div>
      </div>
    `;
    try {
      // 1) Matching page URL passes identity verification and emits the DOM fallback batch.
      history.replaceState({}, "", `/video/${workId}`);
      const matchedBatches: CommentBatch[] = [];
      const matchedFixture = createDouyinFixture({
        initialUrl: url,
        executeScript: async (script) => {
          if (script.includes('stage: "douyin-dom-comments"')) {
            return await vm.runInThisContext(script);
          }
          return undefined;
        },
      });
      const matchedPending = sourcePage(
        matchedFixture.sessions as unknown as SiteSessions,
        url,
        new AbortController().signal,
        (batch) => matchedBatches.push(batch),
      );
      await vi.runAllTimersAsync();
      await expect(matchedPending).resolves.toMatchObject({ url });
      expect(matchedBatches).toEqual([
        {
          platform: "douyin",
          workId,
          url,
          payload: {
            status_code: 0,
            has_more: 0,
            comments: [
              expect.objectContaining({
                cid: "dom-101",
                text: "页面 DOM 兜底评论",
                user: { nickname: "观众乙" },
                digg_count: 12,
                ip_label: "北京",
              }),
            ],
          },
        },
      ]);

      // 2) Mismatched page URL fails DOM script identity verification and emits 0 batches.
      history.replaceState({}, "", "/video/9999999999999999999");
      const mismatchedBatches: CommentBatch[] = [];
      const mismatchedFixture = createDouyinFixture({
        initialUrl: url,
        executeScript: async (script) => {
          if (script.includes('stage: "douyin-dom-comments"')) {
            return await vm.runInThisContext(script);
          }
          return undefined;
        },
      });
      const mismatchedPending = sourcePage(
        mismatchedFixture.sessions as unknown as SiteSessions,
        url,
        new AbortController().signal,
        (batch) => mismatchedBatches.push(batch),
      );
      await vi.runAllTimersAsync();
      await expect(mismatchedPending).resolves.toMatchObject({ url });
      expect(mismatchedBatches).toHaveLength(0);
    } finally {
      history.replaceState({}, "", initialPath || "/");
      document.body.innerHTML = "";
      vi.useRealTimers();
    }
  });

  it("accepts a Douyin /jingxuan root snapshot for a known workId", async () => {
    vi.useFakeTimers();
    const url = "https://www.douyin.com/video/7698659081447329050";
    const fixture = createDouyinFixture({
      initialUrl: url,
      snapshotUrl: "https://www.douyin.com/jingxuan",
    });
    try {
      const pending = sourcePage(
        fixture.sessions as unknown as SiteSessions,
        url,
        new AbortController().signal,
      );
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({
        url: "https://www.douyin.com/jingxuan",
      });
      expect(fixture.sessions.release).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects /jingxuan?modal_id=999999999 for a different work with AuthorizationRequired", async () => {
    vi.useFakeTimers();
    const url = "https://www.douyin.com/video/7698659081447329050";
    const fixture = createDouyinFixture({
      initialUrl: url,
      snapshotUrl: "https://www.douyin.com/jingxuan?modal_id=999999999",
    });
    try {
      const pending = sourcePage(
        fixture.sessions as unknown as SiteSessions,
        url,
        new AbortController().signal,
      );
      const caught = pending.then(
        () => undefined,
        (error) => error,
      );
      await vi.runAllTimersAsync();
      const error = await caught;
      expect(error).toBeInstanceOf(AuthorizationRequired);
      expect(fixture.sessions.release).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the hidden window immediately if aborted while sessions.open is resolving", async () => {
    const url = "https://www.douyin.com/video/7698659081447329050";
    const fixture = createDouyinFixture({ initialUrl: url });
    const controller = new AbortController();
    fixture.sessions.open.mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled during open"));
      return fixture.win;
    });
    await expect(
      sourcePage(
        fixture.sessions as unknown as SiteSessions,
        url,
        controller.signal,
      ),
    ).rejects.toThrow("cancelled during open");
    expect(fixture.sessions.release).toHaveBeenCalledWith(fixture.win);
    expect(fixture.win.loadURL).not.toHaveBeenCalled();
  });
});
