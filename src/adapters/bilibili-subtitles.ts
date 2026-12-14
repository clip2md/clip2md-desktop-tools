/** Bilibili public JSON cues use seconds; this does not prove full-video coverage. */
const NON_SPEECH_LABEL =
  "(?:背景音乐|纯音乐|片头音乐|片尾音乐|片头曲|片尾曲|音乐|伴奏|歌声|演唱|掌声|鼓掌|笑声|欢呼|音效|静音|沉默|\\b(?:background\\s+music|instrumental|applause|laughter|cheering|singing|silence|music|bgm)\\b)";
const BRACKETED_NON_SPEECH = new RegExp(
  `[[(（【<《]\\s*${NON_SPEECH_LABEL}\\s*[\\])）】>》]`,
  "gi",
);
const NON_SPEECH_TOKEN = new RegExp(NON_SPEECH_LABEL, "gi");

function isNonSpeechCue(content: string): boolean {
  const stripped = content
    .normalize("NFKC")
    .replace(/[♩♪♫♬♭♮♯🎵🎶🎤🎧]+/gu, " ")
    .replace(BRACKETED_NON_SPEECH, " ")
    .replace(NON_SPEECH_TOKEN, " ")
    .replace(/[\s\p{P}\p{S}]+/gu, "");
  return stripped.length === 0;
}

export function bilibiliSubtitleMarkdown(
  payload: any,
  duration?: number,
): string | undefined {
  const rows = payload?.body;
  if (!Array.isArray(rows) || !rows.length || rows.length > 100000) return;
  // The selected page duration may be rounded to whole seconds. Never use
  // the collection duration, nor require the last spoken cue to reach it.
  const limit =
    typeof duration === "number" && Number.isFinite(duration) && duration > 0
      ? duration + 1
      : undefined;
  let previous = -1;
  let hasSpoken = false;
  const output: string[] = [];
  for (const row of rows) {
    if (
      !row ||
      typeof row.content !== "string" ||
      !row.content.trim() ||
      typeof row.from !== "number" ||
      !Number.isFinite(row.from) ||
      row.from < 0 ||
      row.from > Number.MAX_SAFE_INTEGER ||
      typeof row.to !== "number" ||
      !Number.isFinite(row.to) ||
      row.to < row.from ||
      row.to > Number.MAX_SAFE_INTEGER ||
      row.from < previous ||
      (limit !== undefined && row.to > limit)
    )
      return;
    previous = row.from;
    if (!isNonSpeechCue(row.content)) hasSpoken = true;
    const seconds = Math.floor(row.from);
    const clock = [
      Math.floor(seconds / 3600),
      Math.floor(seconds / 60) % 60,
      seconds % 60,
    ]
      .map((value) => String(value).padStart(2, "0"))
      .join(":");
    output.push(
      `[${clock}] ${row.content.replace(/[\\`*_[\]<>]/g, "\\$&").trim()}`,
    );
  }
  if (!hasSpoken) return;
  return output.join("\n\n");
}
