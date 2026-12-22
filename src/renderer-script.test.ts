import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  attachConsoleCapture,
  buildRendererScript,
  executeRendererScript,
  isTransientRendererError,
  redactSensitiveText,
  RendererScriptError,
  unwrapRendererResult,
  type RendererWebContents,
} from './renderer-script';
import * as pageSourceScripts from './page-source-scripts';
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
} from './page-source-scripts';
import * as taobaoPage from './taobao-page';
import { TAOBAO_LOAD_STEP_SCRIPT } from './taobao-page';
import * as favoriteImport from './favorite-import';
import {
  ADVANCE_FAVORITE_PAGE_SCRIPT,
  CHECK_DOUYIN_CHALLENGE_SCRIPT,
  READ_RENDERED_DOUYIN_PAGE_SCRIPT,
  REQUEST_JSON_SCRIPT,
} from './favorite-import';
import * as zsxqBrowser from './adapters/zsxq-browser';
import { ZSXQ_FETCH_SCRIPT, ZSXQ_PLAYERS_SCRIPT } from './adapters/zsxq-browser';

describe('redactSensitiveText', () => {
  it('returns empty string for empty input', () => {
    expect(redactSensitiveText('')).toBe('');
  });

  it('redacts query strings on full URLs and relative API paths while keeping origin, path, and error text', () => {
    const fullUrlError =
      'Fetch failed at https://www.xiaohongshu.com/explore/65a1b2c3d4e5f60708091011?xsec_token=sec_abc123&xsec_source=pc_feed#comments (HTTP 403)';
    expect(redactSensitiveText(fullUrlError)).toBe(
      'Fetch failed at https://www.xiaohongshu.com/explore/65a1b2c3d4e5f60708091011?[redacted]#comments (HTTP 403)',
    );

    const relativeApiError =
      'GET /aweme/v1/web/comment/list/?aweme_id=7123456789&msToken=secret_ms_tok_999 failed with status 403';
    expect(redactSensitiveText(relativeApiError)).toBe(
      'GET /aweme/v1/web/comment/list/?[redacted] failed with status 403',
    );
  });

  it('redacts Cookie and Set-Cookie header lines', () => {
    const headers = [
      'Cookie: SESSDATA=secret_sess_123; bili_jct=csrf_456',
      'Set-Cookie: web_session=secret_ws_789; HttpOnly; Path=/',
      'Content-Type: application/json',
    ].join('\n');

    const redacted = redactSensitiveText(headers);
    expect(redacted).toBe(
      [
        'Cookie: [redacted]',
        'Set-Cookie: [redacted]',
        'Content-Type: application/json',
      ].join('\n'),
    );
    expect(redacted).not.toContain('secret_sess_123');
    expect(redacted).not.toContain('csrf_456');
    expect(redacted).not.toContain('secret_ws_789');
  });

  it('redacts Authorization headers and standalone Bearer tokens', () => {
    const authHeader =
      'Upstream error Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret_payload_123';
    const redactedAuth = redactSensitiveText(authHeader);
    expect(redactedAuth).toBe('Upstream error Authorization: [redacted]');
    expect(redactedAuth).not.toContain('secret_payload_123');

    const standaloneBearer =
      'Rejected token Bearer eyJhbGciOiJIUzI1NiJ9_standalone999 due to expiry';
    const redactedBearer = redactSensitiveText(standaloneBearer);
    expect(redactedBearer).toBe('Rejected token Bearer [redacted] due to expiry');
    expect(redactedBearer).not.toContain('standalone999');
  });

  it('redacts sensitive key-value and JSON fields while preserving harmless fields', () => {
    const kvInput = [
      'xsec_token=val_xsec',
      'msToken=val_ms',
      'sessionid=val_sid',
      'SESSDATA=val_sessdata',
      'web_session=val_web_session',
      'z_c0=val_zc0',
      'access_token=val_access',
      'password=val_password',
      'api_key=val_apikey',
      'noteId=safe_note_123',
    ].join(' ');

    const redactedKv = redactSensitiveText(kvInput);
    expect(redactedKv).toBe(
      [
        'xsec_token=[redacted]',
        'msToken=[redacted]',
        'sessionid=[redacted]',
        'SESSDATA=[redacted]',
        'web_session=[redacted]',
        'z_c0=[redacted]',
        'access_token=[redacted]',
        'password=[redacted]',
        'api_key=[redacted]',
        'noteId=safe_note_123',
      ].join(' '),
    );

    const jsonInput = JSON.stringify({
      xsec_token: 'json_xsec',
      msToken: 'json_ms',
      sessionid: 'json_sid',
      SESSDATA: 'json_sessdata',
      web_session: 'json_web_session',
      z_c0: 'json_zc0',
      access_token: 'json_access',
      password: 'json_password',
      api_key: 'json_apikey',
      status: 'ok',
    });

    const redactedJson = redactSensitiveText(jsonInput);
    expect(JSON.parse(redactedJson)).toEqual({
      xsec_token: '[redacted]',
      msToken: '[redacted]',
      sessionid: '[redacted]',
      SESSDATA: '[redacted]',
      web_session: '[redacted]',
      z_c0: '[redacted]',
      access_token: '[redacted]',
      password: '[redacted]',
      api_key: '[redacted]',
      status: 'ok',
    });
  });

  it('preserves harmless origin, pathname, and plain diagnostic text', () => {
    const harmless =
      'TypeError: Cannot read properties of null at https://www.douyin.com/video/7321098765432109876';
    expect(redactSensitiveText(harmless)).toBe(harmless);
  });
});

describe('RendererScriptError & unwrapRendererResult', () => {
  it('unwraps success envelopes including falsy and structured values', () => {
    expect(
      unwrapRendererResult('snapshot', {
        __clip2mdRendererResult: true,
        ok: true,
        value: { html: '<html></html>' },
      }),
    ).toEqual({ html: '<html></html>' });

    expect(
      unwrapRendererResult('check', {
        __clip2mdRendererResult: true,
        ok: true,
        value: false,
      }),
    ).toBe(false);

    expect(
      unwrapRendererResult('empty', {
        __clip2mdRendererResult: true,
        ok: true,
        value: null,
      }),
    ).toBeNull();
  });

  it('passes raw legacy non-envelope return values through unchanged', () => {
    const legacyObj = { url: 'https://example.com/post/1', html: '<p>hi</p>' };
    expect(unwrapRendererResult('legacy-obj', legacyObj)).toBe(legacyObj);
    expect(unwrapRendererResult('legacy-array', [1, 2, 3])).toEqual([1, 2, 3]);
    expect(unwrapRendererResult('legacy-string', 'plain-value')).toBe('plain-value');
    expect(unwrapRendererResult('legacy-null', null)).toBeNull();
    expect(
      unwrapRendererResult('legacy-ok-extra', { ok: true, value: 1, extra: 'keep' }),
    ).toEqual({ ok: true, value: 1, extra: 'keep' });
  });

  it('throws RendererScriptError with stage, errorName, redacted message/stack, and redacted consoleErrors on failure envelope', () => {
    const rawFailure = {
      __clip2mdRendererResult: true,
      ok: false,
      stage: 'xhs-detail',
      name: 'TypeError',
      message:
        'Request failed for https://edith.xiaohongshu.com/api/feed?xsec_token=secret123 with password=my_pw',
      stack:
        'TypeError: boom\n    at https://edith.xiaohongshu.com/app.js?msToken=secret_ms:10:5',
    };

    const consoleErrors = () => [
      'Failed with Bearer secret_bearer_token123',
      'Cookie: SESSDATA=secret_sess_999',
    ];

    let caught: unknown;
    try {
      unwrapRendererResult('fallback-stage', rawFailure, consoleErrors);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RendererScriptError);
    const err = caught as RendererScriptError;
    expect(err.name).toBe('RendererScriptError');
    expect(err.stage).toBe('xhs-detail');
    expect(err.errorName).toBe('TypeError');
    expect(err.message).toBe(
      '[xhs-detail] TypeError: Request failed for https://edith.xiaohongshu.com/api/feed?[redacted] with password=[redacted] (console: Failed with Bearer [redacted])',
    );
    expect(err.message).not.toContain('secret123');
    expect(err.message).not.toContain('my_pw');
    expect(err.message).not.toContain('secret_bearer_token123');
    expect(err.remoteStack).toBe(
      'TypeError: boom\n    at https://edith.xiaohongshu.com/app.js?[redacted]',
    );
    expect(err.remoteStack).not.toContain('secret_ms');
    expect(err.consoleErrors).toEqual([
      'Failed with Bearer [redacted]',
      'Cookie: [redacted]',
    ]);
  });

  it('falls back to caller stage and default error metadata when failure envelope omits optional fields', () => {
    let caught: unknown;
    try {
      unwrapRendererResult('snapshot', {
        __clip2mdRendererResult: true,
        ok: false,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RendererScriptError);
    const err = caught as RendererScriptError;
    expect(err.stage).toBe('snapshot');
    expect(err.errorName).toBe('Error');
    expect(err.message).toBe('[snapshot] Error: 脚本执行失败');
    expect(err.remoteStack).toBeUndefined();
    expect(err.consoleErrors).toEqual([]);
  });
});

describe('attachConsoleCapture', () => {
  function createMockWebContents() {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const webContents: RendererWebContents = {
      executeJavaScript: vi.fn(),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(listener);
      }),
      removeListener: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.get(event)?.delete(listener);
      }),
    };
    const emit = (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    };
    return { webContents, emit, listeners };
  }

  it('captures warnings and errors for both legacy (event, level, message) and Electron 35+ (details) signatures while ignoring info/debug', () => {
    const { webContents, emit } = createMockWebContents();
    const capture = attachConsoleCapture(webContents);

    // Legacy signature: (event, level, message)
    emit('console-message', {}, 0, 'legacy debug ignored');
    emit('console-message', {}, 1, 'legacy info ignored');
    emit('console-message', {}, 2, 'legacy warn with https://example.com/api?token=secret1');
    emit('console-message', {}, 3, 'legacy error with access_token=secret2');

    // Electron 35+ signature: (details: { level, message })
    emit('console-message', { level: 'debug', message: 'v35 debug ignored' });
    emit('console-message', { level: 'info', message: 'v35 info ignored' });
    emit('console-message', { level: 1, message: 'v35 numeric info ignored' });
    emit('console-message', { level: 'warning', message: 'v35 warning with Cookie: SESSDATA=secret3' });
    emit('console-message', { level: 'error', message: 'v35 error with Bearer secret_token_444' });
    emit('console-message', { level: 3, message: '   ' });

    expect(capture.errors()).toEqual([
      'legacy warn with https://example.com/api?[redacted]',
      'legacy error with access_token=[redacted]',
      'v35 warning with Cookie: [redacted]',
      'v35 error with Bearer [redacted]',
    ]);
  });

  it('bounds captured entries to maxEntries and stops capturing after detach()', () => {
    const { webContents, emit } = createMockWebContents();
    const capture = attachConsoleCapture(webContents, 2);

    emit('console-message', { level: 'error', message: 'err-1' });
    emit('console-message', { level: 'error', message: 'err-2' });
    emit('console-message', { level: 'error', message: 'err-3' });

    expect(capture.errors()).toEqual(['err-2', 'err-3']);

    capture.detach();
    capture.detach(); // idempotent
    expect(webContents.removeListener).toHaveBeenCalledTimes(1);

    emit('console-message', { level: 'error', message: 'err-4-after-detach' });
    expect(capture.errors()).toEqual(['err-2', 'err-3']);
  });

  it('handles undefined webContents gracefully', () => {
    const capture = attachConsoleCapture(undefined);
    expect(capture.errors()).toEqual([]);
    expect(() => capture.detach()).not.toThrow();
  });
});

describe('executeRendererScript & isTransientRendererError', () => {
  it('passes userGesture = false by default and wraps script with serialized arguments', async () => {
    const executeJavaScript = vi.fn(async (script: string) => {
      return new vm.Script(script).runInContext(vm.createContext({}));
    });
    const webContents: RendererWebContents = { executeJavaScript };

    const result = await executeRendererScript<{ sum: number; label: string; undef: boolean }>(
      webContents,
      'calc-stage',
      'function calc(a, b, missing, label) { return { sum: a + b, label, undef: missing === undefined }; }',
      [2, 3, undefined, 'ok'],
    );

    expect(result).toEqual({ sum: 5, label: 'ok', undef: true });
    expect(executeJavaScript).toHaveBeenCalledTimes(1);
    const [sentScript, userGesture] = executeJavaScript.mock.calls[0] as unknown as [string, boolean];
    expect(userGesture).toBe(false);
    expect(sentScript).toBe(
      buildRendererScript(
        'calc-stage',
        'function calc(a, b, missing, label) { return { sum: a + b, label, undef: missing === undefined }; }',
        [2, 3, undefined, 'ok'],
      ),
    );
    expect(sentScript).toContain('(2,3,undefined,"ok")');
  });

  it('wraps direct executeJavaScript rejections with stage, redacted message/console error, and sets cause', async () => {
    const originalError = new Error(
      'Render frame was disposed while loading https://www.douyin.com/api?msToken=secret_ms_1',
    );
    const webContents: RendererWebContents = {
      executeJavaScript: vi.fn().mockRejectedValue(originalError),
    };

    let caught: unknown;
    try {
      await executeRendererScript(
        webContents,
        'douyin-comments',
        'function noop() { return null; }',
        [],
        () => ['Uncaught Error: Authorization: Bearer secret_jwt_xyz'],
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(RendererScriptError);
    const err = caught as Error & { cause?: unknown };
    expect(err.cause).toBe(originalError);
    expect(err.message).toBe(
      '[douyin-comments] Render frame was disposed while loading https://www.douyin.com/api?[redacted] (console: Uncaught Error: Authorization: [redacted])',
    );
    expect(err.message).not.toContain('secret_ms_1');
    expect(err.message).not.toContain('secret_jwt_xyz');
    expect(isTransientRendererError(err)).toBe(true);
  });

  it('classifies transient frame/context errors vs RendererScriptError and deterministic errors', () => {
    const transientErrors = [
      new Error('frame was detached'),
      new Error('webContents was destroyed'),
      new Error('Execution context was destroyed, most likely because of a navigation.'),
      new Error('ERR_ABORTED (-3)'),
      new Error('Render frame was disposed'),
      new Error('Object has been destroyed'),
      new Error('[snapshot] target closed'),
      new Error('[snapshot] frame navigated'),
      'renderer was destroyed',
    ];
    for (const error of transientErrors) {
      expect(isTransientRendererError(error)).toBe(true);
    }

    // RendererScriptError is never transient, even if its message mentions frame/context destruction.
    expect(
      isTransientRendererError(
        new RendererScriptError('snapshot', 'Error', 'Execution context was destroyed'),
      ),
    ).toBe(false);

    // Ordinary deterministic errors and non-errors are not transient.
    expect(isTransientRendererError(new Error('页面文档尚未就绪'))).toBe(false);
    expect(isTransientRendererError(new TypeError('Cannot read properties of undefined'))).toBe(false);
    expect(isTransientRendererError(null)).toBe(false);
    expect(isTransientRendererError(undefined)).toBe(false);
    expect(isTransientRendererError({})).toBe(false);
  });
});

describe('bare-VM compilation & execution guard for all exported renderer scripts', () => {
  const ALL_RENDERER_SCRIPTS: ReadonlyArray<readonly [string, string]> = [
    ['SNAPSHOT_PAGE_SCRIPT', SNAPSHOT_PAGE_SCRIPT],
    ['SCROLL_COMMENTS_SCRIPT', SCROLL_COMMENTS_SCRIPT],
    ['PAGE_COMMENTS_SCRIPT', PAGE_COMMENTS_SCRIPT],
    ['OPEN_DOUYIN_COMMENTS_SCRIPT', OPEN_DOUYIN_COMMENTS_SCRIPT],
    ['DOUYIN_DOM_COMMENTS_SCRIPT', DOUYIN_DOM_COMMENTS_SCRIPT],
    ['OPEN_ZHIHU_COMMENTS_SCRIPT', OPEN_ZHIHU_COMMENTS_SCRIPT],
    ['OPEN_CSDN_COMMENTS_SCRIPT', OPEN_CSDN_COMMENTS_SCRIPT],
    ['REQUEST_ZHIHU_COMMENTS_SCRIPT', REQUEST_ZHIHU_COMMENTS_SCRIPT],
    ['REQUEST_DOUYIN_COMMENTS_SCRIPT', REQUEST_DOUYIN_COMMENTS_SCRIPT],
    ['REQUEST_DOUYIN_DETAIL_SCRIPT', REQUEST_DOUYIN_DETAIL_SCRIPT],
    ['REQUEST_XHS_DETAIL_SCRIPT', REQUEST_XHS_DETAIL_SCRIPT],
    ['REQUEST_WECHAT_FINDER_PLAYABLE_SCRIPT', REQUEST_WECHAT_FINDER_PLAYABLE_SCRIPT],
    ['REQUEST_WECHAT_FINDER_FEED_SCRIPT', REQUEST_WECHAT_FINDER_FEED_SCRIPT],
    ['TAOBAO_LOAD_STEP_SCRIPT', TAOBAO_LOAD_STEP_SCRIPT],
    ['REQUEST_JSON_SCRIPT', REQUEST_JSON_SCRIPT],
    ['READ_RENDERED_DOUYIN_PAGE_SCRIPT', READ_RENDERED_DOUYIN_PAGE_SCRIPT],
    ['ADVANCE_FAVORITE_PAGE_SCRIPT', ADVANCE_FAVORITE_PAGE_SCRIPT],
    ['CHECK_DOUYIN_CHALLENGE_SCRIPT', CHECK_DOUYIN_CHALLENGE_SCRIPT],
    ['ZSXQ_FETCH_SCRIPT', ZSXQ_FETCH_SCRIPT],
    ['ZSXQ_PLAYERS_SCRIPT', ZSXQ_PLAYERS_SCRIPT],
  ];

  it('covers every exported *_SCRIPT constant across all browser-script modules', () => {
    const discovered = [
      ...Object.keys(pageSourceScripts),
      ...Object.keys(taobaoPage),
      ...Object.keys(favoriteImport),
      ...Object.keys(zsxqBrowser),
    ]
      .filter((key) => key.endsWith('_SCRIPT'))
      .sort();

    const listed = ALL_RENDERER_SCRIPTS.map(([name]) => name).sort();
    expect(listed).toEqual(discovered);
  });

  it.each(ALL_RENDERER_SCRIPTS)(
    '%s contains no esbuild helpers or .toString( and compiles cleanly in a bare VM context',
    (name, script) => {
      expect(typeof script).toBe('string');
      expect(script).not.toContain('__name');
      expect(script).not.toContain('__defProp');
      expect(script).not.toContain('__async');
      expect(script).not.toContain('.toString(');

      const wrapped = buildRendererScript('test', script, []);
      expect(wrapped).not.toContain('__name');
      expect(wrapped).not.toContain('__defProp');
      expect(wrapped).not.toContain('__async');

      // Compile the full wrapped IIFE script cleanly with zero syntax errors.
      const compiledWrapped = new vm.Script(wrapped, { filename: `${name}.wrapped.js` });
      expect(compiledWrapped).toBeInstanceOf(vm.Script);

      // Evaluate the function expression in a completely bare context (no __name or bundler helpers).
      const bareContext = vm.createContext({});
      const compiledFn = new vm.Script(`(${script})`, { filename: `${name}.js` }).runInContext(
        bareContext,
      );
      expect(typeof compiledFn).toBe('function');
    },
  );

  it('executes SNAPSHOT_PAGE_SCRIPT in a minimal stubbed VM context and returns a failure envelope when documentElement is null', async () => {
    const wrapped = buildRendererScript('snapshot', SNAPSHOT_PAGE_SCRIPT, [false]);
    const stubContext = vm.createContext({
      document: { documentElement: null },
    });

    const envelope = await new vm.Script(wrapped).runInContext(stubContext);
    expect(envelope).toMatchObject({
      __clip2mdRendererResult: true,
      ok: false,
      stage: 'snapshot',
      name: 'Error',
      message: '页面文档尚未就绪',
    });

    expect(() => unwrapRendererResult('snapshot', envelope)).toThrow(RendererScriptError);
  });

  it('executes DOUYIN_DOM_COMMENTS_SCRIPT in a minimal stubbed VM context and returns an empty array envelope on URL mismatch', async () => {
    const querySelectorAll = vi.fn(() => {
      throw new Error('should not inspect DOM when work ID does not match');
    });
    const wrapped = buildRendererScript('douyin-dom-comments', DOUYIN_DOM_COMMENTS_SCRIPT, [
      '7000000000000000001',
    ]);
    const stubContext = vm.createContext({
      URL,
      location: { href: 'https://www.douyin.com/video/7999999999999999999' },
      document: { querySelectorAll },
    });

    const envelope = await new vm.Script(wrapped).runInContext(stubContext);
    expect(envelope).toEqual({
      __clip2mdRendererResult: true,
      ok: true,
      value: [],
    });
    expect(querySelectorAll).not.toHaveBeenCalled();
    expect(unwrapRendererResult('douyin-dom-comments', envelope)).toEqual([]);
  });
});
