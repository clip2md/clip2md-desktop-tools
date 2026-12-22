/** Safe Electron renderer script execution, error surfacing, and redacted console capture. */

export interface RendererWebContents {
  executeJavaScript(script: string, userGesture?: boolean): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface ConsoleCapture {
  errors(): string[];
  detach(): void;
}

interface FailureEnvelope {
  ok: false;
  stage?: unknown;
  name?: unknown;
  message?: unknown;
  stack?: unknown;
}

interface SuccessEnvelope {
  ok: true;
  value: unknown;
  __clip2mdRendererResult?: boolean;
}

const TRANSIENT_ERROR_PATTERN =
  /frame was detached|webContents was destroyed|Execution context was destroyed|ERR_ABORTED|Render frame was disposed|Object has been destroyed|(?:frame|context|renderer|target)\s+(?:was\s+)?(?:destroy|detach|dispos|navigat|closed)/i;

/** Strip query parameters, headers, and credential/token pairs before surfacing diagnostics. */
export function redactSensitiveText(input: string): string {
  if (!input) return "";
  return input
    // Redact query strings on full URLs while keeping origin and pathname.
    .replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]+/gi, "$1?[redacted]")
    // Redact query strings on relative API paths.
    .replace(/(\/[A-Za-z0-9._~/%-]+)\?[^\s"'<>#]+/g, "$1?[redacted]")
    // Redact full Cookie / Set-Cookie header lines.
    .replace(/(^|[\r\n\s])((?:set-)?cookie)\s*:\s*[^\r\n]+/gi, "$1$2: [redacted]")
    // Redact Authorization header values.
    .replace(
      /\b(authorization)\s*([:=])\s*(?:bearer\s+)?[^\r\n,;}"']+/gi,
      "$1$2 [redacted]",
    )
    // Redact standalone Bearer tokens.
    .replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]")
    // Redact sensitive key=value or JSON "key":"value" pairs.
    .replace(
      /(["']?)\b(cookie|xsec_token|mstoken|sessionid(?:_ss)?|sessdata|web_session|z_c0|auth_token|ct0|access_token|refresh_token|id_token|token|password|secret|api[_-]?key)\b\1(\s*[:=]\s*)(["']?)[^\s,;}"'&]+\4/gi,
      "$1$2$1$3$4[redacted]$4",
    );
}

export class RendererScriptError extends Error {
  readonly stage: string;
  readonly errorName: string;
  readonly remoteStack?: string;
  readonly consoleErrors: string[];

  constructor(
    stage: string,
    errorName: string,
    remoteMessage: string,
    remoteStack?: string,
    consoleErrors: string[] = [],
  ) {
    const cleanStage = stage.trim() || "renderer";
    const cleanName = errorName.trim() || "Error";
    const cleanMessage = redactSensitiveText(remoteMessage.trim() || "脚本执行失败");
    const cleanConsole = consoleErrors
      .map((entry) => redactSensitiveText(entry).trim())
      .filter(Boolean);
    const formatted =
      cleanConsole.length > 0
        ? `[${cleanStage}] ${cleanName}: ${cleanMessage} (console: ${cleanConsole[0]})`
        : `[${cleanStage}] ${cleanName}: ${cleanMessage}`;
    super(formatted);
    this.name = "RendererScriptError";
    this.stage = cleanStage;
    this.errorName = cleanName;
    this.remoteStack = remoteStack
      ? redactSensitiveText(remoteStack).slice(0, 800)
      : undefined;
    this.consoleErrors = cleanConsole;
  }
}

export function attachConsoleCapture(
  webContents: RendererWebContents | undefined,
  maxEntries = 20,
): ConsoleCapture {
  const limit = Math.max(1, maxEntries);
  const entries: string[] = [];
  let detached = false;

  const listener = (...args: unknown[]): void => {
    let level: number | string | undefined;
    let message = "";
    const first = args[0];
    if (
      args.length === 1 &&
      first !== null &&
      typeof first === "object" &&
      "message" in first
    ) {
      const details = first as { level?: unknown; message?: unknown };
      if (typeof details.level === "number" || typeof details.level === "string") {
        level = details.level;
      }
      if (typeof details.message === "string") {
        message = details.message;
      }
    } else {
      if (typeof args[1] === "number" || typeof args[1] === "string") {
        level = args[1];
      }
      if (typeof args[2] === "string") {
        message = args[2];
      }
    }

    const normalizedLevel =
      typeof level === "string" ? level.toLowerCase() : level;
    const isWarnOrError =
      normalizedLevel === 2 ||
      normalizedLevel === 3 ||
      normalizedLevel === "warning" ||
      normalizedLevel === "warn" ||
      normalizedLevel === "error";
    if (!isWarnOrError || !message.trim()) return;

    const sanitized = redactSensitiveText(message).trim().slice(0, 500);
    if (!sanitized) return;
    if (entries.length >= limit) entries.shift();
    entries.push(sanitized);
  };

  if (webContents && typeof webContents.on === "function") {
    webContents.on("console-message", listener);
  }

  return {
    errors: () => [...entries],
    detach: () => {
      if (detached) return;
      detached = true;
      if (webContents && typeof webContents.removeListener === "function") {
        webContents.removeListener("console-message", listener);
      }
    },
  };
}

/**
 * Wrap a pure ES2020 browser function expression in an async IIFE envelope.
 * Zero esbuild helpers (e.g. __name) can appear in the emitted string.
 */
export function buildRendererScript(
  stage: string,
  scriptBodyOrFnExpr: string,
  args: unknown[] = [],
): string {
  const serializedArgs = args
    .map((arg) => {
      if (arg === undefined) return "undefined";
      const encoded = JSON.stringify(arg);
      return encoded === undefined ? "undefined" : encoded;
    })
    .join(",");
  return `(async (...__args) => {
  try {
    const __fn = (${scriptBodyOrFnExpr});
    const __value = await __fn(...__args);
    return { __clip2mdRendererResult: true, ok: true, value: __value };
  } catch (__err) {
    return {
      __clip2mdRendererResult: true,
      ok: false,
      stage: ${JSON.stringify(stage)},
      name: __err && typeof __err === "object" && "name" in __err ? String(__err.name) : "Error",
      message: __err && typeof __err === "object" && "message" in __err ? String(__err.message) : String(__err),
      stack: __err && typeof __err === "object" && "stack" in __err ? String(__err.stack).slice(0, 800) : "",
    };
  }
})(${serializedArgs})`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFailureEnvelope(value: unknown): value is FailureEnvelope {
  if (!isRecord(value) || value.ok !== false) return false;
  if (value.__clip2mdRendererResult === true) return true;
  return typeof value.name === "string" && typeof value.message === "string";
}

function isSuccessEnvelope(value: unknown): value is SuccessEnvelope {
  if (!isRecord(value) || value.ok !== true || !("value" in value)) return false;
  if (value.__clip2mdRendererResult === true) return true;
  const keys = Object.keys(value);
  return keys.length === 2 && keys.includes("ok") && keys.includes("value");
}

export function unwrapRendererResult<T>(
  stage: string,
  raw: unknown,
  consoleErrors?: () => string[],
): T {
  if (isFailureEnvelope(raw)) {
    const remoteStage =
      typeof raw.stage === "string" && raw.stage.trim() ? raw.stage : stage;
    const errorName =
      typeof raw.name === "string" && raw.name.trim() ? raw.name : "Error";
    const remoteMessage =
      typeof raw.message === "string" ? raw.message : "脚本执行失败";
    const remoteStack = typeof raw.stack === "string" ? raw.stack : undefined;
    throw new RendererScriptError(
      remoteStage,
      errorName,
      remoteMessage,
      remoteStack,
      consoleErrors ? consoleErrors() : [],
    );
  }
  if (isSuccessEnvelope(raw)) {
    return raw.value as T;
  }
  return raw as T;
}

export async function executeRendererScript<T>(
  webContents: RendererWebContents,
  stage: string,
  scriptBodyOrFnExpr: string,
  args: unknown[] = [],
  consoleErrors?: () => string[],
  userGesture = false,
): Promise<T> {
  const wrapped = buildRendererScript(stage, scriptBodyOrFnExpr, args);
  let raw: unknown;
  try {
    raw = await webContents.executeJavaScript(wrapped, userGesture);
  } catch (error) {
    const captured = consoleErrors
      ? consoleErrors()
          .map((entry) => redactSensitiveText(entry).trim())
          .filter(Boolean)
      : [];
    const baseMessage = redactSensitiveText(
      error instanceof Error ? error.message : String(error),
    );
    const detail =
      captured.length > 0
        ? `[${stage}] ${baseMessage} (console: ${captured[0]})`
        : `[${stage}] ${baseMessage}`;
    const wrappedError = new Error(detail) as Error & { cause?: unknown };
    wrappedError.cause = error;
    throw wrappedError;
  }
  return unwrapRendererResult<T>(stage, raw, consoleErrors);
}

export function isTransientRendererError(error: unknown): boolean {
  if (error instanceof RendererScriptError) return false;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (!message) return false;
  return TRANSIENT_ERROR_PATTERN.test(message);
}
