/**
 * Pure browser ES2020 JavaScript strings executed in owned Electron renderers.
 *
 * Kept as plain string constants instead of `.toString()`-serialized functions
 * so esbuild (`keepNames: true`) never injects `__name(...)` or other bundler
 * helpers into code sent to `webContents.executeJavaScript`.
 */

export const SNAPSHOT_PAGE_SCRIPT = `function snapshotPage(genericWeb = false) {
  if (!document.documentElement) throw new Error('页面文档尚未就绪');
  if (genericWeb) {
    const clone = document.documentElement.cloneNode(true);
    const originals = Array.from(document.documentElement.querySelectorAll('*'));
    const copies = Array.from(clone.querySelectorAll('*'));
    let loginForm = false;
    let loginOverlay = false;
    const demand = /(?:请先?登录|登录后(?:查看|阅读|继续|访问|解锁)|登录(?:以|即可)(?:查看|阅读|继续|访问)|(?:sign|log)\\s*in\\s+to\\s+(?:continue|read|view|access))/i;
    for (const [index, original] of originals.entries()) {
      const style = getComputedStyle(original);
      const visible = !original.closest('[hidden],[aria-hidden="true"]')
        && style.display !== 'none'
        && style.visibility !== 'hidden'
        && style.opacity !== '0';
      if (!visible && copies[index]) copies[index].setAttribute('hidden', '');
      if (!visible || !original.getClientRects().length) continue;
      if (original.matches('input[type="password"]')) loginForm = true;
      const bounds = original.getBoundingClientRect();
      const coversPage = ['fixed', 'absolute'].includes(style.position)
        && bounds.width * bounds.height >= innerWidth * innerHeight * 0.2;
      if (
        (original.matches('[role="dialog"],dialog[open],[aria-modal="true"]') || coversPage)
        && (demand.test(original.textContent || '') || Boolean(original.querySelector('input[type="password"]')))
      ) {
        loginOverlay = true;
      }
    }
    clone.querySelectorAll('script:not([type="application/ld+json"])').forEach((node) => node.remove());
    return {
      url: location.href,
      html: clone.outerHTML,
      videos: [],
      audios: [],
      webAccess: { loginForm, loginOverlay },
    };
  }
  const isXhs = /(?:^|\\.)(?:xiaohongshu|rednote)\\.com$/i.test(location.hostname);
  const xhsNoteState = () => {
    if (!isXhs) return;
    const globals = globalThis;
    const id = location.pathname.match(/\\/(?:zh\\/)?(?:explore|discovery\\/item)\\/([a-f0-9]{24})(?:\\/|$)/i)?.[1];
    if (!id) return;
    const root = globals.__INITIAL_STATE__;
    const queue = [{ value: root, depth: 0 }];
    const seen = new WeakSet();
    const cloneValue = (value, depth) => {
      if (value === null || typeof value !== 'object') {
        return typeof value === 'bigint' ? String(value) : value;
      }
      if (depth > 24 || seen.has(value)) return undefined;
      seen.add(value);
      if (Array.isArray(value)) return value.slice(0, 128).map((item) => cloneValue(item, depth + 1));
      const result = {};
      for (const [key, item] of Object.entries(value).slice(0, 256)) {
        if (typeof item === 'function') continue;
        const copied = cloneValue(item, depth + 1);
        if (copied !== undefined) result[key] = copied;
      }
      return result;
    };
    for (let index = 0; index < queue.length && index < 100000; index++) {
      const { value, depth } = queue[index];
      if (!value || typeof value !== 'object' || depth > 40) continue;
      if (!Array.isArray(value)) {
        const row = value;
        const rowId = row.noteId ?? row.note_id ?? row.id;
        if (
          String(rowId || '') === id
          && (row.desc || row.imageList || row.image_list || row.video || row.videoInfo || row.video_info)
        ) {
          const copied = cloneValue(row, 0);
          if (copied && typeof copied === 'object') return { noteId: id, ...copied };
        }
      }
      for (const child of Object.values(value)) {
        if (child && typeof child === 'object' && !seen.has(child)) {
          queue.push({ value: child, depth: depth + 1 });
        }
      }
    }
  };
  const inlineStateScripts = [];
  let inlineStateBytes = 0;
  for (const script of Array.from(document.scripts)) {
    if (
      script.src
      || (script.type && !['text/javascript', 'application/javascript', 'module'].includes(script.type))
      || ['__NEXT_DATA__', 'RENDER_DATA'].includes(script.id)
    ) {
      continue;
    }
    const text = script.textContent || '';
    if (
      !text
      || text.length > 2 * 1024 * 1024
      || !/(?:__pace_f|_ROUTER_DATA|__NEXT_DATA__|__INITIAL_STATE__|videoDetail|aweme_detail|awemeDetail)/.test(text)
      || inlineStateBytes + text.length > 4 * 1024 * 1024
    ) {
      continue;
    }
    if (isXhs && /__INITIAL_STATE__/.test(text)) continue;
    inlineStateScripts.push(script);
    inlineStateBytes += text.length;
    if (inlineStateScripts.length >= 64) break;
  }
  const clone = document.documentElement.cloneNode(true);
  clone.querySelectorAll('script').forEach((node) => node.remove());
  const globals = globalThis;
  for (const name of [
    '__INITIAL_STATE__',
    '_ROUTER_DATA',
    '__NEXT_DATA__',
    '__INITIAL_DATA__',
    '__pace_f',
  ]) {
    try {
      const text = JSON.stringify(globals[name]);
      if (!text || text.length > 2 * 1024 * 1024) continue;
      const node = document.createElement('div');
      node.setAttribute('data-clip2md-state-type', 'json');
      node.setAttribute('data-clip2md-live-state', name);
      node.textContent = text.replace(/</g, '\\\\u003c');
      clone.append(node);
    } catch {
      /* Unserializable state is not source data. */
    }
  }
  if (isXhs) {
    try {
      const state = xhsNoteState();
      if (state !== undefined) {
        const node = document.createElement('div');
        node.setAttribute('data-clip2md-state-type', 'json');
        node.setAttribute('data-clip2md-live-state', 'xiaohongshu-note');
        node.textContent = JSON.stringify(state).replace(/</g, '\\\\u003c');
        clone.append(node);
      }
    } catch {
      /* Cyclic client state is common; the DOM fallback remains available. */
    }
  }
  for (const node of Array.from(
    document.querySelectorAll('script#__NEXT_DATA__,script#RENDER_DATA,script[type="application/json"]'),
  ).slice(0, 64)) {
    if ((node.textContent?.length || 0) < 2 * 1024 * 1024) {
      clone.append(node.cloneNode(true));
    }
  }
  for (const node of Array.from(
    document.querySelectorAll('script[type="application/ld+json"]'),
  ).slice(0, 32)) {
    if ((node.textContent?.length || 0) < 1024 * 1024) {
      clone.append(node.cloneNode(true));
    }
  }
  for (const node of inlineStateScripts) clone.append(node.cloneNode(true));
  const liveImages = Array.from(document.querySelectorAll('img'));
  clone.querySelectorAll('img').forEach((node, index) => {
    const src = liveImages[index]?.currentSrc;
    if (src) node.setAttribute('src', src);
  });
  const html = clone.outerHTML;
  if (html.length > 8 * 1024 * 1024) throw new Error('来源页面过大');
  return {
    url: location.href,
    html,
    audios: Array.from(document.querySelectorAll('audio')).slice(0, 16).map((v) => ({
      src: v.currentSrc || v.src,
      playing: !v.paused && !v.ended,
      visible: v.getBoundingClientRect().width > 0,
      area: 0,
      identities: [],
    })),
    videos: Array.from(document.querySelectorAll('video')).slice(0, 16).map((v) => ({
      src: v.currentSrc || v.src,
      playing: !v.paused && !v.ended,
      visible: v.getBoundingClientRect().width > 0,
      area: Math.max(0, v.getBoundingClientRect().width * v.getBoundingClientRect().height),
      identities: [],
    })),
  };
}`;

export const SCROLL_COMMENTS_SCRIPT = `function scrollComments() {
  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const findScrollableAncestor = (start) => {
    for (let node = start; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (
        node.scrollHeight > node.clientHeight + 4
        && /(?:auto|scroll|overlay)/i.test(style.overflowY + ' ' + style.overflow)
      ) {
        return node;
      }
    }
    return null;
  };
  const selector = '.comment-mainContent, [data-e2e="comment-list"], [class*="comment-mainContent"], [class*="comment-container"], [class*="comment-list"]';
  const candidates = Array.from(document.querySelectorAll(selector));
  const ordered = candidates.filter(isVisible).concat(candidates.filter((el) => !isVisible(el)));
  let scroller = null;
  for (const candidate of ordered) {
    scroller = findScrollableAncestor(candidate);
    if (scroller) break;
  }
  if (!scroller) {
    const douyinContainers = Array.from(
      document.querySelectorAll('.comment-mainContent, [data-e2e="comment-list"], [class*="comment-mainContent"]'),
    );
    scroller = douyinContainers.find((el) => isVisible(el) && el.scrollHeight > el.clientHeight + 4)
      || douyinContainers.find((el) => el.scrollHeight > el.clientHeight + 4)
      || null;
  }
  if (!scroller) scroller = document.querySelector('.note-scroller');
  if (!scroller) scroller = document.scrollingElement;
  if (!scroller) return;
  scroller.scrollTop = scroller.scrollHeight;
  scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
}`;

export const PAGE_COMMENTS_SCRIPT = `function pageComments() {
  return Array.from(document.querySelectorAll('.parent-comment'))
    .map((parent) => {
      const item = parent.querySelector(':scope > .comment-item');
      const id = item?.id.match(/^comment-([A-Za-z0-9_-]+)$/)?.[1];
      const author = item?.querySelector('.author .name')?.textContent?.trim() || '';
      const text = item?.querySelector('.content .note-text, .content')?.textContent?.trim() || '';
      const likeText = item?.querySelector(':scope > .comment-inner-container .like .count')?.textContent?.trim() || '';
      const likes = /^\\d+$/.test(likeText) ? Number(likeText) : 0;
      return id && author && text && text.length <= 10000
        ? { id, content: text, user_info: { nickname: author }, like_count: likes }
        : undefined;
    })
    .filter((value) => Boolean(value));
}`;

export const OPEN_DOUYIN_COMMENTS_SCRIPT = `function openDouyinComments() {
  const commentItems = Array.from(document.querySelectorAll('[data-e2e="comment-item"]'));
  const triggerSelectors = [
    '[data-e2e="feed-comment-icon"]',
    '[data-e2e="comment-icon"]',
    '[aria-label*="评论"]',
    '[data-e2e*="comment"]',
  ];
  const allCandidates = commentItems.concat(
    triggerSelectors.flatMap((sel) => Array.from(document.querySelectorAll(sel))),
  );
  const hasLayout = Boolean(
    (document.documentElement && document.documentElement.getBoundingClientRect().width > 0)
    || allCandidates.some((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0;
    }),
  );
  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    if (el.closest('[hidden],[aria-hidden="true"]')) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    if (hasLayout) {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }
    return true;
  };
  if (commentItems.some(isVisible)) return true;
  const isTriggerCandidate = (el, broad) => {
    const tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (el instanceof HTMLElement && el.isContentEditable)) {
      return false;
    }
    if (!broad) return true;
    const e2e = (el.getAttribute('data-e2e') || '').toLowerCase();
    if (
      e2e === 'comment-list'
      || e2e === 'comment-item'
      || e2e.includes('input')
      || e2e.includes('editor')
      || e2e.includes('container')
      || e2e.includes('content')
      || e2e.includes('list')
      || e2e.includes('item')
    ) {
      return false;
    }
    return !el.querySelector('[data-e2e="comment-list"], [data-e2e="comment-item"]');
  };
  for (let i = 0; i < triggerSelectors.length; i++) {
    const broad = i === triggerSelectors.length - 1;
    const nodes = Array.from(document.querySelectorAll(triggerSelectors[i]));
    const target = nodes.find((el) => isVisible(el) && isTriggerCandidate(el, broad));
    if (target) {
      const clickable = target instanceof HTMLElement
        ? target
        : target.closest('button, [role="button"], a, div, span');
      if (clickable && typeof clickable.click === 'function') {
        clickable.click();
        return true;
      }
    }
  }
  const commentList = document.querySelector(
    '[data-e2e="comment-list"], .comment-mainContent, [class*="comment-mainContent"]',
  );
  return Boolean(commentList && isVisible(commentList));
}`;

export const DOUYIN_DOM_COMMENTS_SCRIPT = `function douyinDomComments(expectedWorkId) {
  const expected = expectedWorkId === undefined || expectedWorkId === null ? '' : String(expectedWorkId).trim();
  if (expected) {
    let currentId = '';
    try {
      const parsed = new URL(location.href);
      const modalId = parsed.searchParams.get('modal_id') || parsed.searchParams.get('aweme_id') || '';
      const pathMatch = parsed.pathname.match(/\\/(?:share\\/)?(?:video|note|slides)\\/([A-Za-z0-9_-]+)(?:\\/|$)/i);
      const pathId = pathMatch ? pathMatch[1] : '';
      currentId = /^[A-Za-z0-9_-]+$/.test(modalId) ? modalId : pathId;
    } catch {
      return [];
    }
    if (currentId !== expected) return [];
  }
  const rawItems = Array.from(document.querySelectorAll('[data-e2e="comment-item"]')).filter(
    (item) => !(item.parentElement && item.parentElement.closest('[data-e2e="comment-item"]')),
  );
  if (!rawItems.length) return [];
  const hasLayout = Boolean(
    (document.documentElement && document.documentElement.getBoundingClientRect().width > 0)
    || rawItems.some((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0;
    }),
  );
  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    if (el.closest('[hidden],[aria-hidden="true"]')) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    if (hasLayout) {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }
    return true;
  };
  const parseCount = (raw) => {
    if (!raw) return 0;
    const cleaned = String(raw).replace(/,/g, '').trim();
    const match = cleaned.match(/(\\d+(?:\\.\\d+)?)\\s*([万wW千kK])?/);
    if (!match) return 0;
    const num = Number(match[1]);
    if (!Number.isFinite(num) || num < 0) return 0;
    const unit = match[2];
    if (unit === '万' || unit === 'w' || unit === 'W') return Math.round(num * 10000);
    if (unit === '千' || unit === 'k' || unit === 'K') return Math.round(num * 1000);
    return Math.round(num);
  };
  const parseTimeSeconds = (raw) => {
    if (!raw) return 0;
    const value = String(raw).trim();
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    if (/^刚刚/.test(value)) return nowSec;
    let m = value.match(/(\\d+)\\s*秒前/);
    if (m) return Math.max(0, nowSec - Number(m[1]));
    m = value.match(/(\\d+)\\s*分钟前/);
    if (m) return Math.max(0, nowSec - Number(m[1]) * 60);
    m = value.match(/(\\d+)\\s*小时前/);
    if (m) return Math.max(0, nowSec - Number(m[1]) * 3600);
    m = value.match(/(\\d+)\\s*天前/);
    if (m) return Math.max(0, nowSec - Number(m[1]) * 86400);
    m = value.match(/(\\d+)\\s*周前/);
    if (m) return Math.max(0, nowSec - Number(m[1]) * 7 * 86400);
    m = value.match(/(\\d+)\\s*个?月前/);
    if (m) return Math.max(0, nowSec - Number(m[1]) * 30 * 86400);
    m = value.match(/(\\d+)\\s*年前/);
    if (m) return Math.max(0, nowSec - Number(m[1]) * 365 * 86400);
    m = value.match(/^昨天(?:\\s*(\\d{1,2}):(\\d{2}))?/);
    if (m) {
      const d = new Date(nowMs - 86400 * 1000);
      if (m[1] !== undefined && m[2] !== undefined) {
        d.setHours(Number(m[1]), Number(m[2]), 0, 0);
      }
      return Math.floor(d.getTime() / 1000);
    }
    m = value.match(/(\\d{4})[-/.年](\\d{1,2})[-/.月](\\d{1,2})日?(?:\\s+(\\d{1,2}):(\\d{2})(?::(\\d{2}))?)?/);
    if (m) {
      const d = new Date(
        Number(m[1]),
        Number(m[2]) - 1,
        Number(m[3]),
        m[4] ? Number(m[4]) : 0,
        m[5] ? Number(m[5]) : 0,
        m[6] ? Number(m[6]) : 0,
      );
      const sec = Math.floor(d.getTime() / 1000);
      return Number.isFinite(sec) && sec > 0 && sec <= nowSec ? sec : 0;
    }
    m = value.match(/(?:^|\\s)(\\d{1,2})[-/.月](\\d{1,2})日?(?:\\s+(\\d{1,2}):(\\d{2}))?/);
    if (m) {
      const nowDate = new Date(nowMs);
      const year = nowDate.getFullYear();
      let d = new Date(
        year,
        Number(m[1]) - 1,
        Number(m[2]),
        m[3] ? Number(m[3]) : 0,
        m[4] ? Number(m[4]) : 0,
        0,
      );
      if (d.getTime() > nowMs) {
        d = new Date(
          year - 1,
          Number(m[1]) - 1,
          Number(m[2]),
          m[3] ? Number(m[3]) : 0,
          m[4] ? Number(m[4]) : 0,
          0,
        );
      }
      const sec = Math.floor(d.getTime() / 1000);
      return Number.isFinite(sec) && sec > 0 && sec <= nowSec ? sec : 0;
    }
    return 0;
  };
  const toHex = (value) => {
    const hex = '0123456789abcdef';
    let out = '';
    for (let shift = 28; shift >= 0; shift -= 4) {
      out += hex[(value >>> shift) & 15];
    }
    return out;
  };
  const hashId = (input) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
      const ch = input.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 0x01000193);
      h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
    }
    return 'dom_' + toHex(h1) + toHex(h2);
  };
  const timeLinePattern = /^(?:刚刚|\\d+\\s*(?:秒|分钟|小时|天|周|个?月|年)前|昨天(?:\\s*\\d{1,2}:\\d{2})?|前天(?:\\s*\\d{1,2}:\\d{2})?|\\d{4}[-/.年]\\d{1,2}[-/.月]\\d{1,2}日?(?:\\s+\\d{1,2}:\\d{2}(?::\\d{2})?)?|\\d{1,2}[-/.月]\\d{1,2}日?(?:\\s+\\d{1,2}:\\d{2})?)(?:\\s*[·•]\\s*[^\\s·•]{1,20})?$/;
  const noisePattern = /^(?:作者|置顶|置顶评论|作者赞过|回复|赞|踩|分享|举报|收起|展开|更多|关注|已关注|朋友|转发|收藏|复制|删除|展开\\s*\\d+(?:\\.\\d+)?\\s*[万wW]?\\s*条回复|查看\\s*\\d+(?:\\.\\d+)?\\s*[万wW]?\\s*条回复|展开更多回复|\\d+(?:\\.\\d+)?\\s*[万wW]?\\s*条回复)$/;
  const seenIds = new Set();
  const results = [];
  for (const item of rawItems) {
    if (!isVisible(item)) continue;
    const ownAll = (selector) => Array.from(item.querySelectorAll(selector)).filter(
      (el) => el.closest('[data-e2e="comment-item"]') === item,
    );
    const ownEl = (selector) => ownAll(selector)[0] || null;
    const authorEl = ownEl(
      '[data-e2e="comment-item-user-name"], [data-e2e*="user-name"], [data-e2e*="nickname"], [data-e2e*="author"], [class*="user-name"], [class*="username"], [class*="nickname"], [class*="author-name"]',
    ) || ownAll('a[href*="/user/"]').find((link) => Boolean(link.textContent && link.textContent.trim())) || null;
    const nickname = (authorEl?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200);

    let metaEl = ownEl('[data-e2e*="time"], [class*="comment-time"], [class*="time"], [class*="date"], time');
    if (!metaEl) {
      metaEl = ownAll('span, div').find((el) => {
        if (el === authorEl || (authorEl && authorEl.contains(el)) || el.children.length > 1) return false;
        const t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
        return Boolean(t && t.length <= 40 && timeLinePattern.test(t));
      }) || null;
    }
    let createTime = 0;
    let ipLabel = '';
    if (metaEl) {
      const attrTime = metaEl.getAttribute('datetime') || metaEl.getAttribute('data-create-time') || '';
      if (/^\\d{9,13}$/.test(attrTime)) {
        const num = Number(attrTime);
        createTime = num > 1e11 ? Math.floor(num / 1000) : num;
      } else if (attrTime) {
        const parsedMs = Date.parse(attrTime);
        if (Number.isFinite(parsedMs) && parsedMs > 0) createTime = Math.floor(parsedMs / 1000);
      }
      const metaText = (metaEl.textContent || '').replace(/\\s+/g, ' ').trim();
      const parts = metaText.split(/[·•]/).map((part) => part.trim()).filter(Boolean);
      if (!createTime && parts.length) createTime = parseTimeSeconds(parts[0]);
      if (parts.length > 1) {
        ipLabel = parts[parts.length - 1].replace(/^IP\\s*属地[:：]?\\s*/i, '').trim().slice(0, 64);
      }
    }
    const ipEl = ownEl('[data-e2e*="ip"], [class*="ip-label"], [class*="ipLocation"], [class*="location"]');
    if (!ipLabel && ipEl) {
      ipLabel = (ipEl.textContent || '').replace(/\\s+/g, ' ').replace(/^[·•]\\s*/, '').replace(/^IP\\s*属地[:：]?\\s*/i, '').trim().slice(0, 64);
    }

    const likeEl = ownEl('[data-e2e*="digg"], [data-e2e*="like-count"], [data-e2e*="like"], [class*="digg"], [class*="like-count"], [class*="like"]');
    const diggCount = likeEl ? parseCount(likeEl.textContent) : 0;

    const replyEl = ownEl('[data-e2e*="reply-count"], [data-e2e*="reply"], [class*="reply-count"], [class*="expand-reply"]');
    let replyTotal = 0;
    if (replyEl) {
      const rm = (replyEl.textContent || '').match(/(?:展开|查看)?\\s*(\\d+(?:\\.\\d+)?\\s*[万wW]?)\\s*条回复/);
      if (rm) replyTotal = parseCount(rm[1]);
      else if (/^\\s*\\d+(?:\\.\\d+)?\\s*[万wW]?\\s*$/.test(replyEl.textContent || '')) replyTotal = parseCount(replyEl.textContent);
    }
    if (!replyTotal) {
      for (const el of ownAll('span, button, div')) {
        if (el.children.length > 1) continue;
        const rm = (el.textContent || '').match(/(?:展开|查看)?\\s*(\\d+(?:\\.\\d+)?\\s*[万wW]?)\\s*条回复/);
        if (rm) {
          replyTotal = parseCount(rm[1]);
          break;
        }
      }
    }

    const contentEl = ownEl(
      '[data-e2e="comment-item-content"], [data-e2e*="comment-content"], [data-e2e*="comment-text"], [class*="comment-item-content"], [class*="comment-content"], [class*="comment-text"]',
    );
    let text = '';
    if (contentEl) {
      text = (contentEl.textContent || '').replace(/\\s+/g, ' ').trim();
    } else {
      const chunks = [];
      const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
      let current = walker.nextNode();
      while (current) {
        const parent = current.parentElement;
        if (
          parent
          && parent.closest('[data-e2e="comment-item"]') === item
          && !parent.closest('script, style, svg, button')
          && !(authorEl && authorEl.contains(parent))
          && !(metaEl && metaEl.contains(parent))
          && !(ipEl && ipEl.contains(parent))
          && !(likeEl && likeEl.contains(parent))
          && !(replyEl && replyEl.contains(parent))
        ) {
          const piece = (current.nodeValue || '').replace(/\\s+/g, ' ').trim();
          if (
            piece
            && piece !== nickname
            && !noisePattern.test(piece)
            && !timeLinePattern.test(piece)
            && !/^IP\\s*属地[:：]?/i.test(piece)
            && !/^\\d+(?:\\.\\d+)?\\s*[万wW千kK]?$/.test(piece)
          ) {
            chunks.push(piece);
          }
        }
        current = walker.nextNode();
      }
      text = chunks.join(' ').replace(/\\s+/g, ' ').trim();
    }

    if (!text || text.length > 10000) continue;

    const rawCidAttr = (
      item.getAttribute('data-cid')
      || item.getAttribute('data-comment-id')
      || item.getAttribute('data-id')
      || item.getAttribute('id')
      || ''
    ).trim().replace(/^comment[-_]/i, '');
    const cid = /^[A-Za-z0-9_-]{1,128}$/.test(rawCidAttr)
      ? rawCidAttr
      : hashId(nickname + '\\u0000' + text);
    if (seenIds.has(cid)) continue;
    seenIds.add(cid);

    results.push({
      cid,
      text,
      user: { nickname },
      create_time: createTime,
      digg_count: diggCount,
      reply_comment_total: replyTotal,
      ip_label: ipLabel,
    });
  }
  return results;
}`;

export const OPEN_ZHIHU_COMMENTS_SCRIPT = `function openZhihuComments(answerId) {
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(answerId)
    : String(answerId).replace(/[^A-Za-z0-9_-]/g, '');
  const answer = document.querySelector(
    '.AnswerItem[name="' + escaped + '"], .AnswerItem[data-zop*="' + answerId + '"]',
  );
  const button = answer && Array.from(answer.querySelectorAll('button')).find((item) =>
    /(?:\\d+\\s*条评论|添加评论)/.test(item.textContent || ''),
  );
  if (!button) return false;
  button.click();
  return true;
}`;

export const OPEN_CSDN_COMMENTS_SCRIPT = `function openCsdnComments() {
  const button = document.querySelector('.go-side-comment, [data-report-click*="comment"]');
  if (!button) return false;
  button.click();
  return true;
}`;

export const REQUEST_ZHIHU_COMMENTS_SCRIPT = `async function requestZhihuComments(answerId) {
  try {
    const response = await globalThis.fetch(
      '/api/v4/answers/' + encodeURIComponent(answerId) + '/comments?limit=100&offset=0',
      { credentials: 'include' },
    );
    if (!response.ok) return;
    const value = await response.json();
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return;
  }
}`;

export const REQUEST_DOUYIN_COMMENTS_SCRIPT = `async function requestDouyinComments(workId) {
  const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
    ? navigator.userAgent
    : '';
  const chromeVersion = (/Chrome\\/(\\d+\\.\\d+\\.\\d+\\.\\d+)/.exec(ua) || [])[1] || '131.0.0.0';
  let msToken = '';
  try {
    msToken = globalThis.localStorage?.getItem('xmst') || '';
  } catch {
    msToken = '';
  }
  const values = {
    device_platform: 'webapp',
    aid: '6383',
    channel: 'channel_pc_web',
    aweme_id: String(workId),
    cursor: '0',
    count: '20',
    item_type: '0',
    update_version_code: '170400',
    pc_client_type: '1',
    version_code: '190600',
    version_name: '19.6.0',
    cookie_enabled: 'true',
    browser_language: (typeof navigator !== 'undefined' && navigator.language) || 'zh-CN',
    browser_platform: (typeof navigator !== 'undefined' && navigator.platform) || 'MacIntel',
    browser_name: 'Chrome',
    browser_version: chromeVersion,
    browser_online: 'true',
    engine_name: 'Blink',
    os_name: 'Mac OS',
    os_version: '10.15.7',
    cpu_core_num: '8',
    device_memory: '8',
    engine_version: chromeVersion,
    platform: 'PC',
    screen_width: String((typeof screen !== 'undefined' && screen.width) || 2560),
    screen_height: String((typeof screen !== 'undefined' && screen.height) || 1440),
    effective_type: '4g',
    round_trip_time: '50',
    msToken,
  };
  const query = Object.keys(values)
    .map((key) => key + '=' + encodeURIComponent(values[key]))
    .join('&');
  const baseUrl = '/aweme/v1/web/comment/list/?' + query;
  const resolveUrl = (requestUrl) => {
    try {
      return new URL(requestUrl, location.href).href;
    } catch {
      return requestUrl;
    }
  };
  const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const parseObject = (text) => {
    if (typeof text !== 'string' || !text.trim()) return undefined;
    try {
      const parsed = JSON.parse(text);
      return isPlainObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  const isGoodPayload = (result) => Boolean(
    result
    && isPlainObject(result.payload)
    && (result.payload.status_code === undefined || result.payload.status_code === 0),
  );
  const tryXhr = (requestUrl) => new Promise((resolve) => {
    if (typeof XMLHttpRequest !== 'function') {
      resolve(undefined);
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const xhr = new XMLHttpRequest();
      const handleDone = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          const parsed = parseObject(xhr.responseText);
          if (parsed) {
            finish({ url: xhr.responseURL || resolveUrl(requestUrl), payload: parsed });
            return;
          }
        }
        finish(undefined);
      };
      xhr.open('GET', requestUrl, true);
      xhr.withCredentials = true;
      xhr.timeout = 12000;
      if (typeof xhr.setRequestHeader === 'function') {
        try {
          xhr.setRequestHeader('Accept', 'application/json, text/plain, */*');
        } catch {
          /* Ignore restricted header updates. */
        }
      }
      xhr.onload = handleDone;
      xhr.onreadystatechange = () => {
        if (xhr.readyState === 4) handleDone();
      };
      xhr.onerror = () => finish(undefined);
      xhr.ontimeout = () => finish(undefined);
      xhr.onabort = () => finish(undefined);
      xhr.send();
    } catch {
      finish(undefined);
    }
  });
  const tryFetch = async (requestUrl, headers) => {
    if (typeof globalThis.fetch !== 'function') return undefined;
    try {
      const init = { credentials: 'include' };
      if (headers) init.headers = headers;
      const response = await globalThis.fetch(requestUrl, init);
      if (!response || !response.ok) return undefined;
      const parsed = await response.json();
      if (!isPlainObject(parsed)) return undefined;
      return { url: response.url || resolveUrl(requestUrl), payload: parsed };
    } catch {
      return undefined;
    }
  };

  let fallbackResult;
  const xhrResult = await tryXhr(baseUrl);
  if (isGoodPayload(xhrResult)) return xhrResult;
  if (xhrResult) fallbackResult = xhrResult;

  const signer = globalThis.byted_acrawler?.frontierSign;
  if (typeof signer === 'function') {
    try {
      const signed = await signer(query);
      const bogus = signed?.['X-Bogus'] || signed?.['X_Bogus'];
      if (typeof bogus === 'string' && bogus) {
        const signedUrl = '/aweme/v1/web/comment/list/?' + query + '&X-Bogus=' + encodeURIComponent(bogus);
        const signedXhr = await tryXhr(signedUrl);
        if (isGoodPayload(signedXhr)) return signedXhr;
        if (signedXhr && !fallbackResult) fallbackResult = signedXhr;
        const signedFetch = await tryFetch(signedUrl, { referer: location.href });
        if (isGoodPayload(signedFetch)) return signedFetch;
        if (signedFetch && !fallbackResult) fallbackResult = signedFetch;
      }
    } catch {
      /* Ignore signer failure and fall through to fetch fallback. */
    }
  }

  const fetchResult = await tryFetch(baseUrl);
  if (isGoodPayload(fetchResult)) return fetchResult;
  if (fetchResult && !fallbackResult) fallbackResult = fetchResult;

  return fallbackResult;
}`;

export const REQUEST_DOUYIN_DETAIL_SCRIPT = `async function requestDouyinDetail(workId) {
  try {
    const response = await globalThis.fetch(
      '/aweme/v1/web/aweme/detail/?aweme_id=' + encodeURIComponent(workId) + '&aid=6383&device_platform=webapp',
      { credentials: 'include' },
    );
    if (!response.ok) return;
    const value = await response.json();
    if (!value || typeof value !== 'object') return;
    const detail = value.aweme_detail;
    if (!detail || typeof detail !== 'object') return;
    const id = detail.aweme_id;
    return String(id) === workId ? value : undefined;
  } catch {
    return;
  }
}`;

export const REQUEST_XHS_DETAIL_SCRIPT = `async function requestXhsDetail(noteId, token) {
  try {
    const response = await globalThis.fetch(
      'https://edith.xiaohongshu.com/api/sns/web/v1/feed',
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          source_note_id: noteId,
          image_formats: ['jpg', 'webp', 'avif'],
          extra: { need_body_topic: '1' },
          xsec_source: 'pc_feed',
          xsec_token: token,
        }),
      },
    );
    if (!response.ok) return;
    const value = await response.json();
    const item = value?.data?.items?.find((row) =>
      String(row?.note_id ?? row?.noteId ?? row?.note_card?.note_id ?? row?.note_card?.noteId) === noteId,
    ) ?? value?.data?.note_card ?? value?.data?.noteCard;
    if (!item || typeof item !== 'object') return;
    const card = item.note_card && typeof item.note_card === 'object' ? item.note_card : item;
    if (String(card.note_id ?? card.noteId ?? noteId) !== noteId) return;
    return { noteId, ...card };
  } catch {
    return;
  }
}`;

export const REQUEST_WECHAT_FINDER_PLAYABLE_SCRIPT = `async function requestWechatFinderPlayable(shareUrl) {
  let timer;
  try {
    if (location.origin !== 'https://yuanbao.tencent.com') {
      return { state: 'unavailable' };
    }
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), 25000);
    const response = await globalThis.fetch('/api/weixin/get_parse_result', {
      method: 'POST',
      credentials: 'same-origin',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ type: 'video_channel_url', url: shareUrl, scene: 1 }),
    });
    let payload;
    if (response.ok) {
      payload = await response.json();
    }
    return { status: response.status, payload };
  } catch {
    return { state: 'unavailable' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}`;

export const REQUEST_WECHAT_FINDER_FEED_SCRIPT = `async function requestWechatFinderFeed(playbackUrl) {
  let timer;
  try {
    if (location.href !== playbackUrl) {
      return { state: 'unavailable' };
    }
    const parsed = new URL(location.href);
    const token = parsed.searchParams.get('token');
    const exportId = parsed.searchParams.get('eid');
    if (!token || !exportId) {
      return { state: 'unavailable' };
    }
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), 25000);
    const response = await globalThis.fetch(
      '/finder-preview/api/feed/get_feed_info',
      {
        method: 'POST',
        credentials: 'omit',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          baseReq: { generalToken: token },
          exportId,
        }),
      },
    );
    let payload;
    if (response.ok) {
      payload = await response.json();
    }
    return { status: response.status, payload };
  } catch {
    return { state: 'unavailable' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}`;
