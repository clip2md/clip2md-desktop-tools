import { collectZsxqResources } from './adapters/zsxq-collection';
import { transcribe } from "./transcription";
import { imageExtension } from "./images";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { resolveSiteLink, applePodcastsLink, bilibiliVideoPlan, isBilibiliShortHost } from "./adapters/site-link";
import { SiteMediaUnavailable, SiteGalleryUnavailable, canonicalDouyinVideoUrl, localSite, type SiteResult, } from "./adapters/sites";
import { ArticleAccessRequired, type ExtractedContent } from "./adapters/extract";
import { readPublicImage, readPublicJson, resolvePublicUrl, sourceRequestHeaders } from "./adapters/network";
import { downloadPublicMedia, MediaCandidateUnavailable, type DownloadedMedia, } from "./adapters/media-download";
import { extractRenderedSitePage } from "./adapters/rendered-sites";
import { collectComments, renderComments } from "./comments";
import { AuthorizationRequired, type SiteSessions } from "./auth";
import { ZsxqArticleRequired, zsxqPage, zsxqTopicId } from './adapters/zsxq';
import { sourcePage } from "./page-source";
import { MaterialStore } from "./storage";
import { authenticatedPage } from './adapters/authenticated-page';
import { nowBeijingDateTime } from './date-format';
import { platformFor, type DesktopSettings, type Feature, } from "./config";
import { resolveTaobaoProduct } from './adapters/taobao-link';
import { checkTool, discoverVideo, downloadMediaWithYtDlp, downloadYouTubeMedia, runTool, type VideoPlan } from "./tools";
import type { ResolverProxy } from "./adapters/resolver-proxy";
import type { TaskContext, LocalProperties } from "./companion-protocol";
export interface CollectionResult {
    properties: LocalProperties;
    assets: string[];
    body: string;
    failures?: string[];
    imageReplacements?: Record<string,string>;
    skipped?: boolean;
    skipReason?: string;
}
/** The source file is valid, but contains no audio stream to transcribe. */
export class LocalMediaNoAudio extends Error {
    constructor() { super("本地媒体没有音轨，已跳过字幕采集"); }
}
export function uniqueMediaCandidates(
    urls: string[],
    decryptKeys?: Array<string | undefined>,
): Array<[string, string | undefined]> {
    const uniqueMap = new Map<string, string | undefined>();
    urls.forEach((url, index) => {
        const key = decryptKeys?.[index];
        const previous = uniqueMap.get(url);
        // Keep the first usable key when an alternative repeats the URL.
        if (!uniqueMap.has(url) || (!previous && key)) uniqueMap.set(url, key);
    });
    return [...uniqueMap.entries()].slice(0, 8);
}

interface DownloadedCandidate {
    media: DownloadedMedia;
    candidateIndex: number;
}
function isMediaSizeLimitError(error: unknown): boolean {
    if (error instanceof MediaCandidateUnavailable && error.code === "MEDIA_SIZE_LIMIT")
        return true;
    const message = error instanceof Error ? error.message : "";
    return /超过本次下载大小限制|视频超过本地下载上限|合并后视频超过大小上限/.test(message);
}
function sanitizedMediaHost(value: string): string {
    try {
        const host = new URL(value).hostname.toLowerCase();
        return /^[a-z0-9.-]{1,120}$/.test(host) ? host : "unknown-host";
    } catch {
        return "unknown-host";
    }
}
function candidateFailureCode(error: unknown): string {
    const status = (error as { status?: unknown })?.status;
    if (typeof status === "number" && Number.isFinite(status) && status > 0)
        return String(status);
    if (error instanceof MediaCandidateUnavailable && error.code)
        return error.code;
    const message = error instanceof Error ? error.message : "";
    const httpMatch = message.match(/HTTP\s+(\d{3})\b/);
    if (httpMatch) return httpMatch[1];
    if (/连接超时/.test(message)) return "timeout";
    if (/连接中断/.test(message)) return "reset";
    if (/访问验证页/.test(message)) return "verify";
    if (isMediaSizeLimitError(error)) return "size-limit";
    return "error";
}
function summarizeCandidateFailures(
    attempts: Array<{ host: string; code: string }>,
): string {
    if (!attempts.length) return "";
    const counts = new Map<string, number>();
    for (const item of attempts) {
        const key = `${item.host}:${item.code}`;
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    const parts = [...counts.entries()].map(([entry, count]) =>
        count > 1 ? `${entry}×${count}` : entry,
    );
    return `（共尝试 ${attempts.length} 个节点：${parts.join("，")}）`;
}
function withFailureDetail(error: Error, detail: string): Error {
    if (!detail || error.message.includes(detail)) return error;
    const wrapped =
        error instanceof MediaCandidateUnavailable
            ? new MediaCandidateUnavailable(`${error.message}${detail}`, error.code)
            : new Error(`${error.message}${detail}`);
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && Number.isFinite(status))
        Object.assign(wrapped, { status });
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && !(wrapped instanceof MediaCandidateUnavailable))
        Object.assign(wrapped, { code });
    return wrapped;
}
async function downloadMediaCandidateWithIndex(
    urls: string[],
    signal: AbortSignal,
    referer: string,
    directory: string,
    options: {
        maxBytes: number;
        timeoutMs: number;
        proxy?: string;
        decryptKeys?: Array<string | undefined>;
    },
    progress?: (bytes: number, total?: number) => void,
): Promise<DownloadedCandidate> {
    let last: unknown;
    let sizeLimitError: Error | undefined;
    const attempts: Array<{ host: string; code: string }> = [];
    const unique = uniqueMediaCandidates(urls, options.decryptKeys);
    for (let candidateIndex = 0; candidateIndex < unique.length; candidateIndex++) {
        const [url, decryptKey] = unique[candidateIndex];
        const { decryptKeys: _decryptKeys, ...downloadOptions } = options;
        try {
            const media = await downloadPublicMedia(
                url,
                signal,
                referer,
                directory,
                progress,
                {
                    ...downloadOptions,
                    ...(decryptKey ? { decryptKey } : {}),
                },
            );
            return { media, candidateIndex };
        } catch (error) {
            if (signal.aborted) throw error;
            last = error;
            attempts.push({
                host: sanitizedMediaHost(url),
                code: candidateFailureCode(error),
            });
            if (!sizeLimitError && isMediaSizeLimitError(error))
                sizeLimitError = error instanceof Error ? error : new Error(String(error));
            const message = error instanceof Error ? error.message : "";
            if (!(error instanceof MediaCandidateUnavailable) && !/HTTP (?:403|404|410|429|5\d\d)\b|连接中断|连接超时|访问验证页|超过本次下载大小限制/.test(message))
                throw error;
        }
    }
    const summary = summarizeCandidateFailures(attempts);
    if (sizeLimitError) throw withFailureDetail(sizeLimitError, summary);
    const base = last instanceof Error ? last : new Error("原站没有可用的媒体地址");
    throw withFailureDetail(base, summary);
}
export async function downloadMediaCandidates(
    urls: string[],
    signal: AbortSignal,
    referer: string,
    directory: string,
    options: {
        maxBytes: number;
        timeoutMs: number;
        proxy?: string;
        decryptKeys?: Array<string | undefined>;
    },
    progress?: (bytes: number, total?: number) => void,
): Promise<DownloadedMedia> {
    return (await downloadMediaCandidateWithIndex(urls, signal, referer, directory, options, progress)).media;
}
function isExpiredMediaError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : "";
    return /HTTP 403\b|媒体连接中断|连接中断/.test(message);
}
const VIDEO_ASSET = /\.(?:mp4|m4v|mkv|webm|mov|ogv|mpeg|mpg|3gp|m3u8|ts|flv)$/i;
const AUDIO_ASSET = /\.(?:mp3|m4a|wav|ogg|oga|flac|opus|aac)$/i;
function isLocalVideoAsset(file: string): boolean {
    return VIDEO_ASSET.test(file) && !/[-_./]audio-/i.test(file);
}
function isKnownShortHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return (
        isBilibiliShortHost(host) ||
        host === "v.douyin.com" ||
        host.endsWith(".v.douyin.com") ||
        host === "xhslink.com" ||
        host.endsWith(".xhslink.com") ||
        host === "xhslink.cn" ||
        host.endsWith(".xhslink.cn")
    );
}
function isDouyinGalleryPath(value: string): boolean {
    try {
        return /^\/(?:share\/)?(?:note|article|slides)\//.test(new URL(value).pathname);
    } catch {
        return false;
    }
}
async function resolveCanonicalUrl(
    context: TaskContext,
    platform: ReturnType<typeof platformFor>,
    signal: AbortSignal,
): Promise<string> {
    if (context.resolvedUrl) {
        try {
            const parsed = new URL(context.resolvedUrl);
            if (["https:", "http:"].includes(parsed.protocol) && !isKnownShortHost(parsed.hostname)) {
                const candidate = platform === "douyin"
                    ? canonicalDouyinVideoUrl(parsed.href) || parsed.href
                    : parsed.href;
                const resolvedSite = localSite(candidate);
                if (!resolvedSite || resolvedSite === platform)
                    return candidate;
            }
        } catch { /* Fall back to sourceUrl resolution. */ }
    }
    let source = context.sourceUrl;
    if (platform === "douyin")
        source = canonicalDouyinVideoUrl(source) || source;
    try {
        const host = new URL(source).hostname;
        if (isKnownShortHost(host)) {
            const resolved = await resolvePublicUrl(source, signal);
            if (typeof resolved === "string" && resolved) {
                const targetSite = localSite(resolved);
                if (platform === "bilibili" && targetSite !== "bilibili")
                    throw new Error("站点分享链接跳转到其他来源，未提取视频");
                if (
                    ["douyin", "xiaohongshu"].includes(platform) &&
                    targetSite &&
                    targetSite !== platform
                )
                    throw new Error("站点分享链接跳转到其他来源，未提取正文");
                return platform === "douyin"
                    ? canonicalDouyinVideoUrl(resolved) || resolved
                    : resolved;
            }
        }
    } catch (error) {
        signal.throwIfAborted();
        if (
            error instanceof Error &&
            /公网|来源链接或重定向无效|站点分享链接跳转到其他来源/.test(error.message)
        )
            throw error;
        // Keep the original URL so downstream site adapters can still resolve via page fallback.
    }
    return source;
}
function isDouyinGallerySource(value: string, result?: SiteResult): boolean {
    if (isDouyinGalleryPath(value)) return true;
    if (!result || result.media || result.detectedMedia === "video") return false;
    return (
        !!result.content.image_urls?.length ||
        /!\[[^\]]*\]\(https?:\/\/[^\s)]+\)/.test(result.content.markdown)
    );
}
async function refreshDouyinMedia(
    context: TaskContext,
    sessions: SiteSessions,
    signal: AbortSignal,
): Promise<SiteResult | undefined> {
    const sourceUrl = canonicalDouyinVideoUrl(context.sourceUrl) || context.sourceUrl;
    signal.throwIfAborted();
    const snapshot = await sourcePage(sessions, sourceUrl, signal);
    signal.throwIfAborted();
    try {
        const rendered = extractRenderedSitePage(snapshot, sourceUrl, true);
        if (rendered.media) return rendered;
    } catch {
        signal.throwIfAborted();
        // Continue with the signed detail request below.
    }
    // Some signed-in pages omit the inline media object but still service
    // the detail endpoint with the refreshed session signature.
    return await resolveSource(context, sessions, signal);
}
async function collectWithYtDlp(
    context: TaskContext,
    settings: DesktopSettings,
    sessions: SiteSessions,
    store: MaterialStore,
    signal: AbortSignal,
    progress: (message: string) => void,
    content: ExtractedContent,
): Promise<CollectionResult> {
    const directory = await store.cache(context);
    let proxy: ResolverProxy | undefined;
    try {
        await checkTool("ytdlp", settings, directory, signal);
        proxy = await (await import("./adapters/resolver-proxy")).createResolverProxy(
            signal,
            undefined,
            { maxBytes: Math.min(Math.max(settings.maxBytes, 32 * 1024 * 1024), 2 * 1024 ** 3) },
        );
        const cookies = await sessions.authorizedCookies(sessions.targetFor(context.sourceUrl));
        const sourceUrl = canonicalDouyinVideoUrl(context.sourceUrl) || context.sourceUrl;
        const complete = await downloadMediaWithYtDlp(sourceUrl, settings, directory, signal, cookies, proxy);
        const file = await store.media(context, "video", await fingerprint(complete, "mkv", signal), signal);
        return {
            properties: metadata(content),
            assets: [file],
            body: `![](</${file.split('/').map(encodeURIComponent).join('/')}>)`,
        };
    } finally {
        if (proxy) await proxy.close();
    }
}
/** X and several authenticated media sites expose signed MP4/HLS responses
 * rather than a stable downloadable file. Let the configured FFmpeg read the
 * response and assemble/remux it while keeping the same bounded task limits. */
export function isHlsMediaUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return url.protocol === "https:" && (/\.m3u8(?:$|[?#])/i.test(url.pathname) || url.hash === "#clip2md-hls");
    } catch {
        return false;
    }
}
async function downloadFfmpegMedia(
    value: string,
    referer: string,
    settings: DesktopSettings,
    directory: string,
    signal: AbortSignal,
    bounded = false,
): Promise<DownloadedMedia> {
    const input = new URL(value);
    input.hash = "";
    const inputUrl = input.href;
    const headers = await sourceRequestHeaders(inputUrl, referer);
    const ffmpegHeaders = Object.entries(headers)
        .filter(([key, header]) => key.toLowerCase() !== "accept-encoding" && !/[\r\n]/.test(header))
        .map(([key, header]) => `${key}: ${header}\r\n`)
        .join("");
    const target = path.join(directory, "site-hls-input.mkv");
    await checkTool("ffmpeg", settings, directory, signal);
    if(bounded && input.protocol!=='https:')throw new Error('知识星球播放列表仅支持 HTTPS');
    const proxy=bounded?await (await import('./adapters/resolver-proxy')).createResolverProxy(signal,undefined,{maxBytes:settings.maxBytes+1024*1024,timeoutMs:settings.timeoutMinutes*60000,maxConnections:10000,domains:[input.hostname,'zsxq.com']}):undefined;
    try {
        const output=await runTool(settings.ffmpeg, [
            "-nostdin", "-hide_banner", "-loglevel", "error",
            "-protocol_whitelist", bounded?"http,https,tcp,tls,crypto":"file,http,https,tcp,tls,crypto",
            ...(proxy?['-http_proxy',proxy.url]:[]),
            ...(ffmpegHeaders ? ["-headers", ffmpegHeaders] : []),
            "-i", inputUrl,
            "-map", "0:v:0?", "-map", "0:a:0?", "-c", "copy",
            ...(bounded?['-fs',String(settings.maxBytes),'-progress','pipe:1']:[]),"-y", target,
        ], directory, signal, settings.timeoutMinutes * 60000);
        if(bounded && (!output.includes('progress=end') || proxy!.counts().denied))throw new Error('播放列表下载未完整结束或包含不支持的资源地址');
    } finally {await proxy?.close();}
    const stat = await fs.stat(target).catch(() => undefined);
    if (!stat?.isFile() || stat.size <= 0)
        throw new Error("原站媒体未生成可播放文件");
    if (stat.size > settings.maxBytes || (bounded && stat.size >= settings.maxBytes))
        throw new Error("合并后的 HLS 视频超过本地下载上限");
    return fingerprint(target, "mkv", signal);
}
function metadata(content: ExtractedContent): LocalProperties {
    const result: LocalProperties = { captured_at: nowBeijingDateTime() };
    for (const key of [
        "author",
        "source_date",
        "source_title",
        "duration_seconds",
    ] as const) {
        const value = content[key];
        if (value !== undefined && value !== null)
            (result as Record<string, unknown>)[key] = value;
    }
    if (content.metrics)
        for (const key of [
            "views",
            "likes",
            "collects",
            "comments",
            "shares",
            "coins",
        ] as const) {
            const value = content.metrics[key];
            if (value !== undefined)
                result[key] = value;
        }
    return result;
}
export async function resolveSource(context: TaskContext, sessions: SiteSessions, signal: AbortSignal, feature?: Feature): Promise<SiteResult> {
    const platform = platformFor(context.sourceUrl);
    const sourceUrl = platform === 'taobao' ? await resolveTaobaoProduct(context.sourceUrl, signal)
        : platform === "douyin" ? (canonicalDouyinVideoUrl(context.sourceUrl) || context.sourceUrl) : context.sourceUrl;
    if(!['bilibili','douyin','xiaohongshu','xiaoyuzhou'].includes(platform)) {
        if (platform === 'applepodcasts')
            return await applePodcastsLink(sourceUrl, signal, undefined, true);
        const snapshot=await sourcePage(sessions,sourceUrl,signal,undefined,platform==='zsxq'?{files:['files','video','subtitles'].includes(feature||''),players:['video','subtitles'].includes(feature||'')}:undefined).catch((error:unknown)=>{if(error instanceof ArticleAccessRequired)throw new AuthorizationRequired(error.message);throw error;});
        try{return authenticatedPage(snapshot,sourceUrl);}
        catch(error){
            if(platform==='zsxq' && error instanceof ZsxqArticleRequired) {
                const article=await sourcePage(sessions,error.articleUrl,signal,undefined,{players:['video','subtitles'].includes(feature||''),topicId:error.related.files?.[0]?.topicId||error.related.mediaItems?.[0]?.topicId||zsxqTopicId(context.sourceUrl)});
                try{const result=zsxqPage(article,error.articleUrl,error.metadata);return {...result,imageItems:error.related.imageItems,files:error.related.files,mediaItems:[...(error.related.mediaItems||[]),...(article.zsxqPlayers||[])]};}
                catch(articleError){if(articleError instanceof ArticleAccessRequired)throw new AuthorizationRequired(articleError.message);throw articleError;}
            }
            if(error instanceof ArticleAccessRequired || (!['web','zsxq'].includes(platform) && error instanceof Error&&/登录|验证/.test(error.message)))throw new AuthorizationRequired(error.message);throw error;
        }
    }
    try {
        return await resolveSiteLink(sourceUrl, signal, true);
    }
    catch (error) {
        signal.throwIfAborted();
        if ((error instanceof SiteMediaUnavailable ||
            error instanceof SiteGalleryUnavailable) &&
            error.content)
            return { content: error.content };
        const platform = platformFor(context.sourceUrl);
        if (["douyin", "xiaohongshu"].includes(platform)) {
            const snapshot = await sourcePage(sessions, sourceUrl, signal);
            try {
                return extractRenderedSitePage(snapshot, sourceUrl, true);
            }
            catch (rendered) {
                if ((rendered instanceof SiteMediaUnavailable ||
                    rendered instanceof SiteGalleryUnavailable) &&
                    rendered.content)
                    return { content: rendered.content };
                throw rendered;
            }
        }
        if (error instanceof Error &&
            /登录|验证|HTTP (?:401|403|412|429)/.test(error.message)) {
            if (!["bilibili", "douyin", "xiaohongshu"].includes(platform))
                throw new Error("此来源首期仅支持公开内容，登录或访问验证暂不支持，请提供可公开访问的原文");
            throw new AuthorizationRequired("来源需要登录或访问验证，请授权后重试");
        }
        throw error;
    }
}
async function fingerprint(file: string, extension: string, signal: AbortSignal): Promise<DownloadedMedia> {
    let bytes = 0;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) {
        signal.throwIfAborted();
        bytes += chunk.length;
        hash.update(chunk);
    }
    return { path: file, extension, bytes, sha256: hash.digest("hex") };
}
async function saveVideoCover(context: TaskContext, existingVideo: string, settings: DesktopSettings, store: MaterialStore, signal: AbortSignal): Promise<CollectionResult> {
    const directory = await store.cache(context);
    await checkTool("ffmpeg", settings, directory, signal);
    const target = path.join(directory, "video-cover.jpg");
    await runTool(settings.ffmpeg, [
        "-nostdin", "-v", "error", "-i", await store.localFile(existingVideo),
        "-frames:v", "1", "-q:v", "2", "-y", target,
    ], directory, signal);
    const bytes = await fs.readFile(target), extension = imageExtension(bytes);
    if (!extension || !bytes.length)
        throw new Error("本地视频未生成有效封面");
    const saved = await store.media(context, "image", await fingerprint(target, extension, signal), signal);
    return { properties: {}, assets: [saved], body: `[本地封面](</${saved.split("/").map(encodeURIComponent).join("/")}>)` };
}
/** Save readable content and its selected images without sending page credentials to the cloud. */
export async function saveArticle(context:TaskContext,result:SiteResult,settings:DesktopSettings,store:MaterialStore,signal:AbortSignal):Promise<{body:string;assets:string[];markdown:string;failures?:string[]}> {
    let markdown=result.content.markdown || result.content.source_description || '';
    const assets:string[]=[];
    let directory='';
    const urls=[...new Set([...markdown.matchAll(/!\[[^\]]*\]\(<?(https?:\/\/[^\s)>]+)>?\)/g)].map(match=>match[1]))].slice(0,100);
    let remaining=settings.maxBytes;
    let failed=0;
    try {
        if(platformFor(context.sourceUrl)==='zsxq' && settings.platforms.zsxq.images) {
            const captured=await collectZsxqResources(result,context,'images',settings,store,signal,()=>{},{refresh:async()=>result,hls:async()=>{throw new Error('图片任务不读取媒体');}});
            assets.push(...captured.assets);failed=captured.failures?.length||0;
            for(const [url,file] of Object.entries(captured.imageReplacements||{}))markdown=markdown.split(url).join(`/${file.split('/').map(encodeURIComponent).join('/')}`);
        }
        else if(settings.platforms[platformFor(context.sourceUrl)].images)for(const [index,url] of urls.entries()) {
            signal.throwIfAborted();
            try {
                const image=await readPublicImage(url,signal,context.sourceUrl),bytes=Buffer.from(image.arrayBuffer),extension=imageExtension(bytes);
                if(!extension||bytes.length>remaining)throw new Error('正文图片格式无效或超过本地下载上限');
                if(/html|json/i.test(image.headers["content-type"]))throw new Error('正文图片地址返回了网页');
                remaining-=bytes.length;
                directory ||= await store.cache(context);
                const temporary=path.join(directory,`article-${index}.${extension}`);
                await fs.writeFile(temporary,bytes,{flag:'wx',mode:0o600});
                const file=await store.media(context,'image',await fingerprint(temporary,extension,signal),signal);
                assets.push(file);
                markdown=markdown.split(url).join(`/${file.split('/').map(encodeURIComponent).join('/')}`);
            } catch {
                signal.throwIfAborted();
                failed++;
            }
        }
        if(!markdown.trim())markdown=platformFor(context.sourceUrl)==='zsxq'?'> 本主题没有文字正文。文件和音视频请按对应能力保存。':'> 页面含音视频，未取得独立图文正文。请使用视频／音频采集保存媒体原件。';
        if(failed)markdown+=`\n\n> ${failed} 张正文图片未能保存，已保留原站链接，可稍后重试。`;
        const file=await store.text(context,'article',`# ${result.content.source_title||result.content.title}\n\n${markdown}`);
        assets.unshift(file);
        return {assets,markdown,...(failed && platformFor(context.sourceUrl)==='zsxq'?{failures:[`${failed} 张正文图片未保存`]}:{}),body:`[正文图文](</${file.split('/').map(encodeURIComponent).join('/')}>)\n\n${markdown}`};
    } finally {if(directory)await fs.rm(directory,{recursive:true,force:true});}
}
export async function collect(context: TaskContext, feature: Feature, settings: DesktopSettings, sessions: SiteSessions, store: MaterialStore, signal: AbortSignal, progress: (message: string) => void, existingAssets: string[] = []): Promise<CollectionResult> {
    const platform = platformFor(context.sourceUrl);
    if (platform === 'web' && !['metadata', 'article', 'images'].includes(feature))
        return { properties: {}, assets: [], body: '' };
    if(platform==='zsxq' && ['files','video','subtitles','images'].includes(feature)) {
        const result=await resolveSource(context,sessions,signal,feature);
        return collectZsxqResources(result,context,feature,settings,store,signal,progress,{
            refresh:()=>resolveSource(context,sessions,signal,feature),
            hls:(url,referer,directory)=>downloadFfmpegMedia(url,referer,settings,directory,signal,true),
        });
    }
    if(platform==='taobao' && !['metadata','article','images'].includes(feature))
        return {properties:{},assets:[],body:''};
    const canonicalUrl = await resolveCanonicalUrl(context, platform, signal);
    const effectiveContext: TaskContext = canonicalUrl === context.sourceUrl
        ? context
        : { ...context, sourceUrl: canonicalUrl };
    const diskAssets = typeof (store as unknown as { listTaskAssets?: unknown }).listTaskAssets === "function"
        ? store.listTaskAssets(context)
        : [];
    const isBilibiliOpus = platform === "bilibili" && /^\/opus\/[A-Za-z0-9]+(?:\/|$)/.test(new URL(canonicalUrl).pathname);
    const assets: string[] = [];
    const failures:string[]=[];
    let properties: LocalProperties = {};
    let body = "";
    let directory = "";
    let mediaProxy: ResolverProxy | undefined;
    let checkpoint = "", checkpointComplete = false;
    try {
        if (isBilibiliOpus && feature === "video") {
            const skipReason = "B站 Opus 是图文动态，未提供可下载视频，已跳过视频采集。";
            return { properties: {}, assets: [], body: `> ${skipReason}`, skipped: true, skipReason };
        }
        if (isBilibiliOpus && feature === "comments") {
            const skipReason = "B站 Opus 图文动态暂不提供本地评论接口，已跳过评论采集。";
            return { properties: {}, assets: [], body: `> ${skipReason}`, skipped: true, skipReason };
        }
        if (feature === "comments" && platform === "zhihu" && /\/question\/[1-9]\d*(?:\/|$)/.test(new URL(canonicalUrl).pathname) && !/\/answer\//.test(new URL(canonicalUrl).pathname)) {
            const skipReason = "知乎问题页没有稳定的独立评论接口，已跳过评论采集；回答页仍可采集评论。";
            return { properties: {}, assets: [], body: `> ${skipReason}`, skipped: true, skipReason };
        }
        if (feature === "video") {
            const savedVideos = [...new Set([...existingAssets, ...diskAssets])].filter(isLocalVideoAsset);
            if (savedVideos.length > 0 && platform === "douyin") {
                return {
                    properties: {},
                    assets: savedVideos,
                    body: savedVideos.map((file) => `![](</${file.split("/").map(encodeURIComponent).join("/")}>)`).join("\n\n"),
                };
            }
        }
        if (feature === "video" && platform === "douyin" && isDouyinGallerySource(canonicalUrl)) {
            const skipReason = "抖音图文作品不含视频，已跳过视频采集。";
            return { properties: {}, assets: [], body: `> ${skipReason}`, skipped: true, skipReason };
        }
        progress("正在获取来源");
        if (feature === "subtitles") {
            const existingVideo = existingAssets.find((file) => /\.(?:mp4|m4v|mkv|webm|mov|ogv|mpeg|mpg|mp3|m4a|wav|ogg|oga|flac|opus|aac|3gp|m3u8|ts|flv)$/i.test(file));
            if (existingVideo) {
                directory = await store.cache(context);
                const localMedia = await store.localFile(existingVideo);
                const embedded = path.join(directory, "embedded.srt");
                let transcript = "";
                try {
                    await checkTool("ffmpeg", settings, directory, signal);
                    await runTool(settings.ffmpeg, ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", localMedia, "-map", "0:s:0", "-c:s", "srt", "-n", embedded], directory, signal);
                    transcript = await fs.readFile(embedded, "utf8");
                } catch {
                    signal.throwIfAborted();
                    try {
                        transcript = await transcribe(localMedia, directory, settings, signal, undefined, 0);
                    } catch (transcriptionError) {
                        if (transcriptionError instanceof Error && /(?:does not contain any stream|没有音频|no audio stream|audio stream)/i.test(transcriptionError.message))
                            throw new LocalMediaNoAudio();
                        throw transcriptionError;
                    }
                }
                if (transcript.trim()) {
                    const file = await store.text(context, "transcript", transcript);
                    assets.push(file);
                    return { properties, assets, body: `[本地转写](</${file.split('/').map(encodeURIComponent).join('/')}>)\n\n${transcript}` };
                }
            }
        }
        let detected: SiteResult | undefined;
        if (feature === 'article' || (feature === 'video' && (platform === 'douyin' || platform === 'xiaohongshu' || !['bilibili','douyin','xiaohongshu','youtube'].includes(platform))))
            detected = await resolveSource(effectiveContext, sessions, signal);
        else if (feature === 'images') {
            try {
                detected = await resolveSource(effectiveContext, sessions, signal);
            }
            catch (error) {
                const existingVideo = [...new Set([...existingAssets, ...diskAssets])].find(isLocalVideoAsset);
                if (existingVideo)
                    return await saveVideoCover(context, existingVideo, settings, store, signal);
                throw error;
            }
        }
        if (feature === "video" && platform === "douyin" && isDouyinGallerySource(canonicalUrl, detected)) {
            const skipReason = "抖音图文作品不含视频，已跳过视频采集。";
            return { properties: detected ? metadata(detected.content) : {}, assets: [], body: `> ${skipReason}`, skipped: true, skipReason };
        }
        if(feature==='article' || (feature==='video' && detected && !detected.media && !['bilibili','douyin','xiaohongshu','youtube'].includes(platform))) {
            const result=detected!;
            const article=await saveArticle(context,result,settings,store,signal);
            assets.push(...article.assets);properties=metadata(result.content);
            body=article.body;
            failures.push(...(article.failures||[]));
            if(feature==='video')body='> 页面未探测到可下载音视频，已保存正文图文。\n\n'+body;
        }
        else if (feature === "video" && platform === "xiaohongshu" && detected && !detected.media && !detected.detectedMedia) {
            // An XHS gallery is a complete source with an image payload and no
            // video stream. A missing stream is only an authorization failure
            // when the source itself identifies the note as a video.
            const skipReason = "小红书图集不含视频，已跳过视频采集。";
            return { properties: metadata(detected.content), assets: [], body: `> ${skipReason}`, skipped: true, skipReason };
        }
        else if(feature==='video' && detected?.media && platform !== "twitter") {
            directory=await store.cache(context);
            const direct = async (result: SiteResult) => {
                if (!result.media) throw new Error("原站媒体地址已刷新但未返回媒体");
                const candidates = [result.media.url, ...(result.media.alternatives || [])];
                const hls = candidates.find(isHlsMediaUrl);
                return hls
                    ? await downloadFfmpegMedia(hls, context.sourceUrl, settings, directory, signal)
                    : await downloadMediaCandidates(candidates, signal, context.sourceUrl, directory, {
                        maxBytes: settings.maxBytes,
                        timeoutMs: settings.timeoutMinutes * 60000,
                        ...(result.media.decryptKey || result.media.alternativeDecryptKeys?.length
                            ? {
                                decryptKeys: [
                                    result.media.decryptKey,
                                    ...(result.media.alternativeDecryptKeys || []),
                                ],
                            }
                            : {}),
                    });
            };
            let media: DownloadedMedia;
            try {
                media = await direct(detected);
            } catch (error) {
                if (signal.aborted || platform !== "douyin" || !isExpiredMediaError(error))
                    throw error;
                progress("抖音媒体签名已失效，正在重新载入原站");
                const refreshed = await refreshDouyinMedia(effectiveContext, sessions, signal);
                if (!refreshed?.media) throw error;
                detected = refreshed;
                try {
                    media = await direct(refreshed);
                } catch (refreshedError) {
                    if (!isExpiredMediaError(refreshedError))
                        throw refreshedError;
                    progress("刷新后的抖音媒体仍被拒绝，改用本地 yt-dlp");
                    return await collectWithYtDlp(effectiveContext, settings, sessions, store, signal, progress, refreshed.content);
                }
            }
            const file=await store.media(context,detected.detectedMedia==='video'||platform==='douyin'?'video':'audio',media,signal);
            assets.push(file);properties=metadata(detected.content);
            body=`![](</${file.split('/').map(encodeURIComponent).join('/')}>)`;
        }
        else if (feature === "video" && platform === "wechat-channel" && detected) {
            // Video Channels may return only a cover or a textual shell when
            // Yuanbao's short-lived media grant is missing. Never turn that
            // into a successful "video" task whose only asset is an image.
            throw new Error("视频号未取得可下载的视频流，请重新登录腾讯元宝后重试");
        }
        else if (feature === "comments") {
            let result;
            try {
                result = await collectComments(canonicalUrl, platform, settings.commentLimit, sessions, signal);
            }
            catch (error) {
                if (platform === "zhihu" &&
                    error instanceof Error &&
                    /原站页面未返回可核验的评论/.test(error.message)) {
                    const skipReason = "知乎原站未返回可核验的评论数据，已正常跳过评论采集；这不表示登录失效。";
                    return {
                        properties: {},
                        assets: [],
                        body: `> ${skipReason}`,
                        skipped: true,
                        skipReason,
                    };
                }
                throw error;
            }
            const title=(context.noteTitle||context.sourceTitle||`剪藏 ${context.taskId}`).replace(/[\r\n]/g,' ');
            body = `# 本地评论 · ${title}\n\n`+renderComments(result);
            properties = { captured_at: result.capturedAt };
            const file = await store.text(context, "comments", body);
            assets.push(file);
            body = `[本地评论](</${file.split('/').map(encodeURIComponent).join('/')}>)`;
        }
        else if (feature === "video" && platform !== "xiaoyuzhou") {
            directory = await store.cache(context);
            let sourceUrl = platform === "douyin" ? (canonicalDouyinVideoUrl(canonicalUrl) || canonicalUrl) : canonicalUrl;
            if (platform === "bilibili" && isBilibiliShortHost(new URL(sourceUrl).hostname)) {
                const resolved = await resolvePublicUrl(sourceUrl, signal);
                if (localSite(resolved) !== "bilibili")
                    throw new Error("站点分享链接跳转到其他来源，未提取视频");
                sourceUrl = resolved;
            }
            if (platform === "douyin") {
                try {
                    const snapshot = await sourcePage(sessions, sourceUrl, signal);
                    const rendered = extractRenderedSitePage(snapshot, sourceUrl, true);
                    if (rendered.media) {
                        progress("正在下载页面捕获的视频");
                        const media = await downloadMediaCandidates([rendered.media.url,...(rendered.media.alternatives || [])], signal, context.sourceUrl, directory, { maxBytes: settings.maxBytes, timeoutMs: settings.timeoutMinutes * 60000 });
                        const file = await store.media(context, "video", media, signal);
                        assets.push(file);
                        properties = metadata(rendered.content);
                        body = `![](</${file.split('/').map(encodeURIComponent).join('/')}>)`;
                        return { properties, assets, body };
                    }
                } catch (error) {
                    if (signal.aborted) throw error;
                    // Fall through to yt-dlp when the page did not expose a usable direct media URL.
                }
            }
            await checkTool("ffmpeg", settings, directory, signal);
            progress("正在解析完整视频");
            mediaProxy = platform === "youtube"
                ? await (await import("./adapters/resolver-proxy")).createResolverProxy(
                    signal,
                    undefined,
                    { maxBytes: Math.min(Math.max(settings.maxBytes, 32 * 1024 * 1024), 2 * 1024 ** 3) },
                )
                : undefined;
            const authorized = await sessions.authorizedCookies(sessions.targetFor(context.sourceUrl));
            const isRecoverableBilibiliMediaError = (error: unknown): boolean => {
                if (signal.aborted) return false;
                if (error instanceof MediaCandidateUnavailable) return true;
                const message = error instanceof Error ? error.message : "";
                return /HTTP (?:403|404|410|429|5\d\d)\b|连接中断|连接超时|原站没有可用的媒体地址|访问验证页|超过本次下载大小限制|视频超过本地下载上限|合并后视频超过大小上限/.test(message);
            };
            let bilibiliFallbackUsed = false;
            let plan: VideoPlan;
            try {
                plan = mediaProxy
                    ? await discoverVideo(sourceUrl, settings, directory, signal, authorized, mediaProxy)
                    : await discoverVideo(sourceUrl, settings, directory, signal, authorized);
            } catch (error) {
                if (platform !== "bilibili" || signal.aborted || !isRecoverableBilibiliMediaError(error))
                    throw error;
                bilibiliFallbackUsed = true;
                progress("正在改用B站备用媒体接口");
                plan = await bilibiliVideoPlan(sourceUrl, signal, undefined, { maxBytes: settings.maxBytes });
            }
            const deadline = Date.now() + settings.timeoutMinutes * 60000;
            let refreshed = false;
            let douyinRefreshed = false;
            let downgradeAttempt = 0;
            interface AcquiredTrack {
                media: DownloadedMedia;
                remainingCandidates: string[];
            }
            const removeMediaFile = async (media?: DownloadedMedia) => {
                if (!media) return;
                await fs.rm(media.path, { force: true }).catch(() => undefined);
            };
            const acquireTrack = async (
                track: typeof plan.video,
                kind: "video" | "audio",
                slot: string,
                maxBytes: number,
                overrideCandidates?: string[],
            ): Promise<AcquiredTrack> => {
                const allCandidates = overrideCandidates
                    ? uniqueMediaCandidates(overrideCandidates).map(([url]) => url)
                    : uniqueMediaCandidates([track.url, ...(track.alternatives || [])]).map(([url]) => url);
                if (
                    maxBytes < 1 ||
                    !allCandidates.length ||
                    (!overrideCandidates && track.expectedBytes && allCandidates.length === 1 && track.expectedBytes > maxBytes)
                )
                    throw new Error("视频超过本地下载上限");
                const options = { maxBytes, timeoutMs: Math.max(1, deadline - Date.now()), ...(mediaProxy ? { proxy: mediaProxy.url } : {}) };
                const onProgress = (bytes: number) => progress(`下载媒体 ${(bytes / 1024 / 1024).toFixed(1)} MiB`);
                try {
                    const downloaded = await downloadMediaCandidateWithIndex(
                        allCandidates,
                        signal,
                        context.sourceUrl,
                        path.join(directory, slot),
                        options,
                        onProgress,
                    );
                    return {
                        media: downloaded.media,
                        remainingCandidates: allCandidates.slice(downloaded.candidateIndex + 1),
                    };
                } catch (error) {
                    if (platform === "douyin" && kind === "video" && !overrideCandidates && !douyinRefreshed && isExpiredMediaError(error)) {
                        douyinRefreshed = true;
                        progress("抖音媒体签名已失效，正在重新载入原站");
                        const refreshedSource = await refreshDouyinMedia(context, sessions, signal);
                        const candidates = refreshedSource?.media
                            ? [refreshedSource.media.url, ...(refreshedSource.media.alternatives || [])]
                            : [];
                        if (candidates.length) {
                            try {
                                const latest = await downloadMediaCandidates(candidates, signal, context.sourceUrl, path.join(directory, slot), options);
                                if (refreshedSource?.content) detected = refreshedSource;
                                return { media: latest, remainingCandidates: [] };
                            } catch (refreshedError) {
                                if (!isExpiredMediaError(refreshedError)) throw refreshedError;
                            }
                        }
                        progress("刷新后的抖音媒体仍被拒绝，改用本地 yt-dlp");
                        const complete = mediaProxy
                            ? await downloadMediaWithYtDlp(sourceUrl, settings, directory, signal, authorized, mediaProxy)
                            : await (async () => {
                                const { createResolverProxy } = await import("./adapters/resolver-proxy");
                                const fallbackProxy = await createResolverProxy(
                                    signal,
                                    undefined,
                                    { maxBytes: Math.min(Math.max(settings.maxBytes, 32 * 1024 * 1024), 2 * 1024 ** 3) },
                                );
                                try {
                                    return await downloadMediaWithYtDlp(sourceUrl, settings, directory, signal, authorized, fallbackProxy);
                                } finally {
                                    await fallbackProxy.close();
                                }
                            })();
                        return { media: await fingerprint(complete, "mkv", signal), remainingCandidates: [] };
                    }
                    if (platform !== "youtube" || overrideCandidates || refreshed || !isExpiredMediaError(error))
                        throw error;
                    refreshed = true;
                    progress("媒体签名已刷新，重新获取 YouTube 地址");
                    const refreshedCookies = await sessions.authorizedCookies(sessions.targetFor(context.sourceUrl));
                    try {
                        plan = mediaProxy
                            ? await discoverVideo(sourceUrl, settings, directory, signal, refreshedCookies, mediaProxy)
                            : await discoverVideo(sourceUrl, settings, directory, signal, refreshedCookies);
                        const next = kind === "video" ? plan.video : plan.audio;
                        if (!next) throw error;
                        const nextCandidates = uniqueMediaCandidates([next.url, ...(next.alternatives || [])]).map(([url]) => url);
                        const downloaded = await downloadMediaCandidateWithIndex(
                            nextCandidates,
                            signal,
                            context.sourceUrl,
                            path.join(directory, slot),
                            options,
                            onProgress,
                        );
                        return {
                            media: downloaded.media,
                            remainingCandidates: nextCandidates.slice(downloaded.candidateIndex + 1),
                        };
                    } catch (retryError) {
                        if (kind !== "video" || !mediaProxy) throw retryError;
                        progress("原站拒绝直接媒体请求，改用 YouTube 本地工具下载");
                        const complete = await downloadYouTubeMedia(sourceUrl, settings, directory, signal, refreshedCookies, mediaProxy);
                        plan = { ...plan, audio: undefined };
                        return { media: await fingerprint(complete, "mkv", signal), remainingCandidates: [] };
                    }
                }
            };
            const acquireVideoAndAudio = async (
                videoSlot: number,
                audioSlot: number,
            ): Promise<{
                video: DownloadedMedia;
                audio?: DownloadedMedia;
                remainingVideoCandidates: string[];
                remainingAudioCandidates: string[];
            }> => {
                // Reserve exact single-track audio bytes up front so oversized video
                // candidates fail Content-Length checks before consuming the budget.
                const reservedAudioBytes =
                    plan.audio?.expectedBytes &&
                    plan.audio.expectedBytes > 0 &&
                    !plan.audio.alternatives?.length
                        ? plan.audio.expectedBytes
                        : 0;
                const initialVideoBudget =
                    reservedAudioBytes > 0
                        ? settings.maxBytes - reservedAudioBytes
                        : settings.maxBytes;
                const firstVideo = await acquireTrack(
                    plan.video,
                    "video",
                    String(videoSlot),
                    initialVideoBudget,
                );
                const video = firstVideo.media;
                const remainingVideoCandidates = firstVideo.remainingCandidates;
                if (!plan.audio)
                    return {
                        video,
                        audio: undefined,
                        remainingVideoCandidates,
                        remainingAudioCandidates: [],
                    };
                const audioTrack = plan.audio;
                const remainingAudioBudget = settings.maxBytes - video.bytes;
                try {
                    const firstAudio = await acquireTrack(
                        audioTrack,
                        "audio",
                        String(audioSlot),
                        remainingAudioBudget,
                    );
                    return {
                        video,
                        audio: firstAudio.media,
                        remainingVideoCandidates,
                        remainingAudioCandidates: firstAudio.remainingCandidates,
                    };
                } catch (audioError) {
                    if (
                        signal.aborted ||
                        !isMediaSizeLimitError(audioError) ||
                        !remainingVideoCandidates.length ||
                        video.bytes <= 0
                    ) {
                        await removeMediaFile(video);
                        throw audioError;
                    }
                    // Audio exceeded the remaining budget after a larger video track.
                    // Discard the oversized video, download audio under the full budget
                    // to obtain its exact byte size, and downgrade to a smaller video track.
                    await removeMediaFile(video);
                    progress("音频超出剩余大小预算，正在改用更小清晰度视频");
                    let audioResult = await acquireTrack(
                        audioTrack,
                        "audio",
                        `${audioSlot}-fit-${++downgradeAttempt}`,
                        settings.maxBytes,
                    );
                    for (;;) {
                        const audio = audioResult.media;
                        const videoBudget = settings.maxBytes - audio.bytes;
                        if (videoBudget >= 1) {
                            try {
                                const downgraded = await acquireTrack(
                                    plan.video,
                                    "video",
                                    `${videoSlot}-downgrade-${++downgradeAttempt}`,
                                    videoBudget,
                                    remainingVideoCandidates,
                                );
                                return {
                                    video: downgraded.media,
                                    audio,
                                    remainingVideoCandidates: downgraded.remainingCandidates,
                                    remainingAudioCandidates: audioResult.remainingCandidates,
                                };
                            } catch (videoError) {
                                await removeMediaFile(audio);
                                if (
                                    signal.aborted ||
                                    !isMediaSizeLimitError(videoError) ||
                                    !audioResult.remainingCandidates.length ||
                                    audio.bytes <= 1
                                )
                                    throw videoError;
                                audioResult = await acquireTrack(
                                    audioTrack,
                                    "audio",
                                    `${audioSlot}-fit-${++downgradeAttempt}`,
                                    audio.bytes - 1,
                                    audioResult.remainingCandidates,
                                );
                                continue;
                            }
                        }
                        await removeMediaFile(audio);
                        if (!audioResult.remainingCandidates.length || audio.bytes <= 1)
                            throw new Error("视频超过本地下载上限");
                        audioResult = await acquireTrack(
                            audioTrack,
                            "audio",
                            `${audioSlot}-fit-${++downgradeAttempt}`,
                            audio.bytes - 1,
                            audioResult.remainingCandidates,
                        );
                    }
                }
            };
            const muxVideoAndAudio = async (
                videoTrack: DownloadedMedia,
                audioTrack: DownloadedMedia,
                target: string,
            ): Promise<DownloadedMedia> => {
                progress("正在合并本地音视频");
                await fs.rm(target, { force: true }).catch(() => undefined);
                await runTool(settings.ffmpeg, [
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-protocol_whitelist",
                    "file,pipe",
                    "-i",
                    videoTrack.path,
                    "-protocol_whitelist",
                    "file,pipe",
                    "-i",
                    audioTrack.path,
                    "-map",
                    "0:v:0",
                    "-map",
                    "1:a:0",
                    "-c",
                    "copy",
                    "-n",
                    target,
                ], directory, signal, Math.max(1, deadline - Date.now()));
                return await fingerprint(target, "mkv", signal);
            };
            const acquireAndMux = async (
                videoSlot: number,
                audioSlot: number,
            ): Promise<DownloadedMedia> => {
                const initial = await acquireVideoAndAudio(videoSlot, audioSlot);
                if (!initial.audio) return initial.video;
                let video = initial.video;
                let audio: DownloadedMedia = initial.audio;
                let remainingVideoCandidates = initial.remainingVideoCandidates;
                let remainingAudioCandidates = initial.remainingAudioCandidates;
                let deferredVideoDowngradeError: Error | undefined;
                const target = path.join(directory, "complete.mkv");
                const cleanupTracks = async () => {
                    await removeMediaFile(video);
                    await removeMediaFile(audio);
                };
                const muxCurrent = async (): Promise<DownloadedMedia> => {
                    try {
                        return await muxVideoAndAudio(video, audio, target);
                    } catch (error) {
                        await fs.rm(target, { force: true }).catch(() => undefined);
                        await cleanupTracks();
                        throw error;
                    }
                };
                let output = await muxCurrent();
                while (output.bytes > settings.maxBytes) {
                    const excess = output.bytes - settings.maxBytes;
                    await removeMediaFile(output);
                    if (signal.aborted) {
                        await cleanupTracks();
                        signal.throwIfAborted();
                    }
                    if (remainingVideoCandidates.length > 0) {
                        const nextVideoBudget = Math.min(
                            video.bytes - 1,
                            settings.maxBytes - audio.bytes - Math.max(1, excess),
                        );
                        if (nextVideoBudget >= 1) {
                            progress("合并后超出大小上限，正在改用更小清晰度视频");
                            let downgradedVideo: AcquiredTrack | undefined;
                            try {
                                downgradedVideo = await acquireTrack(
                                    plan.video,
                                    "video",
                                    `${videoSlot}-downgrade-${++downgradeAttempt}`,
                                    nextVideoBudget,
                                    remainingVideoCandidates,
                                );
                            } catch (error) {
                                if (signal.aborted) {
                                    await cleanupTracks();
                                    throw error;
                                }
                                if (!isMediaSizeLimitError(error)) {
                                    const canTryAudioDowngrade = Boolean(
                                        plan.audio &&
                                        remainingAudioCandidates.length > 0 &&
                                        audio.bytes > 1,
                                    );
                                    if (!canTryAudioDowngrade) {
                                        await cleanupTracks();
                                        throw error;
                                    }
                                    if (deferredVideoDowngradeError === undefined)
                                        deferredVideoDowngradeError =
                                            error instanceof Error ? error : new Error(String(error));
                                    remainingVideoCandidates = [];
                                }
                            }
                            if (downgradedVideo) {
                                await removeMediaFile(video);
                                video = downgradedVideo.media;
                                remainingVideoCandidates = downgradedVideo.remainingCandidates;
                                output = await muxCurrent();
                                continue;
                            }
                        }
                    }
                    const audioTrack = plan.audio;
                    if (!audioTrack || !remainingAudioCandidates.length || audio.bytes <= 1) {
                        await cleanupTracks();
                        throw deferredVideoDowngradeError ?? new Error("合并后视频超过大小上限");
                    }
                    const nextAudioBudget = Math.min(
                        audio.bytes - 1,
                        settings.maxBytes - video.bytes - Math.max(1, excess),
                    );
                    if (nextAudioBudget >= 1) {
                        progress("合并后超出大小上限，正在改用更小音轨");
                        let downgradedAudio: AcquiredTrack | undefined;
                        try {
                            downgradedAudio = await acquireTrack(
                                audioTrack,
                                "audio",
                                `${audioSlot}-downgrade-${++downgradeAttempt}`,
                                nextAudioBudget,
                                remainingAudioCandidates,
                            );
                        } catch (error) {
                            if (
                                signal.aborted ||
                                !isMediaSizeLimitError(error) ||
                                !remainingVideoCandidates.length ||
                                nextAudioBudget >= audio.bytes - 1
                            ) {
                                await cleanupTracks();
                                if (!signal.aborted && isMediaSizeLimitError(error))
                                    throw deferredVideoDowngradeError ?? new Error("合并后视频超过大小上限");
                                throw error;
                            }
                        }
                        if (downgradedAudio) {
                            await removeMediaFile(audio);
                            audio = downgradedAudio.media;
                            remainingAudioCandidates = downgradedAudio.remainingCandidates;
                            output = await muxCurrent();
                            continue;
                        }
                    }
                    if (!remainingVideoCandidates.length || video.bytes <= 1) {
                        await cleanupTracks();
                        throw deferredVideoDowngradeError ?? new Error("合并后视频超过大小上限");
                    }
                    // Current video plus container overhead leaves too little room for
                    // audio alone, or neither track alone absorbed the full excess; shrink
                    // audio first and pair it with a strictly smaller video candidate.
                    progress("合并后超出大小上限，正在同时改用更小音轨和视频");
                    let downgradedAudio: AcquiredTrack;
                    try {
                        downgradedAudio = await acquireTrack(
                            audioTrack,
                            "audio",
                            `${audioSlot}-downgrade-${++downgradeAttempt}`,
                            audio.bytes - 1,
                            remainingAudioCandidates,
                        );
                    } catch (error) {
                        await cleanupTracks();
                        if (!signal.aborted && isMediaSizeLimitError(error))
                            throw new Error("合并后视频超过大小上限");
                        throw error;
                    }
                    await removeMediaFile(audio);
                    audio = downgradedAudio.media;
                    remainingAudioCandidates = downgradedAudio.remainingCandidates;
                    const combinedVideoBudget = Math.min(
                        video.bytes - 1,
                        settings.maxBytes - audio.bytes - 1,
                    );
                    if (combinedVideoBudget < 1) {
                        await cleanupTracks();
                        throw new Error("合并后视频超过大小上限");
                    }
                    let downgradedVideo: AcquiredTrack;
                    try {
                        downgradedVideo = await acquireTrack(
                            plan.video,
                            "video",
                            `${videoSlot}-downgrade-${++downgradeAttempt}`,
                            combinedVideoBudget,
                            remainingVideoCandidates,
                        );
                    } catch (error) {
                        await cleanupTracks();
                        if (!signal.aborted && isMediaSizeLimitError(error))
                            throw new Error("合并后视频超过大小上限");
                        throw error;
                    }
                    await removeMediaFile(video);
                    video = downgradedVideo.media;
                    remainingVideoCandidates = downgradedVideo.remainingCandidates;
                    output = await muxCurrent();
                }
                await cleanupTracks();
                return output;
            };
            let output: DownloadedMedia;
            try {
                output = await acquireAndMux(0, 1);
            } catch (error) {
                if (platform !== "bilibili" || bilibiliFallbackUsed || !isRecoverableBilibiliMediaError(error))
                    throw error;
                bilibiliFallbackUsed = true;
                progress("B站主节点拒绝媒体请求，正在切换备用镜像");
                try {
                    plan = await bilibiliVideoPlan(sourceUrl, signal, undefined, { maxBytes: settings.maxBytes });
                    output = await acquireAndMux(2, 3);
                } catch (fallbackError) {
                    if (signal.aborted) throw fallbackError;
                    const primarySummary = error instanceof Error ? error.message : String(error);
                    const base = fallbackError instanceof Error ? fallbackError : new Error(String(fallbackError));
                    throw withFailureDetail(base, `；主节点失败：${primarySummary}`);
                }
            }
            if (output.bytes > settings.maxBytes)
                throw new Error("合并后视频超过大小上限");
            // Check a real video stream; an audio-only download cannot be labelled a video.
            const probe = await runTool(settings.ffmpeg, [
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-i",
                output.path,
                "-map",
                "0:v:0",
                "-map",
                "0:a:0?",
                "-c",
                "copy",
                "-progress",
                "pipe:1",
                "-f",
                "null",
                "-",
            ], directory, signal, Math.max(1, deadline - Date.now()));
            const times = [...probe.matchAll(/^out_time_us=(\d+)$/gm)].map((m) => Number(m[1]) / 1000000);
            const duration = times[times.length - 1];
            if (!probe.includes("progress=end") ||
                !Number.isFinite(duration) ||
                duration <= 0 ||
                (plan.duration &&
                    Math.abs(duration - plan.duration) >
                        Math.min(30, Math.max(2, plan.duration * 0.01))))
                throw new Error("视频未完整覆盖来源时长，未保存为完整原件");
            const file = await store.media(context, "video", output, signal);
            assets.push(file);
            properties = {
                captured_at: nowBeijingDateTime(),
                ...(plan.duration ? { duration_seconds: plan.duration } : {}),
            };
            body = `[视频原件](</${file.split('/').map(encodeURIComponent).join('/')}>)`;
        }
        else {
            const result = detected ?? await resolveSource(effectiveContext, sessions, signal);
            properties = metadata(result.content);
            if (feature === "metadata")
                body = Object.entries(properties)
                    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
                    .join("\n\n");
            if (feature === "subtitles") {
                if (result.content.transcription_source === "bilibili_subtitles" &&
                    result.content.markdown.trim()) {
                    const file = await store.text(context, "subtitles", result.content.markdown);
                    assets.push(file);
                    body = `[来源字幕](</${file.split('/').map(encodeURIComponent).join('/')}>)\n\n${result.content.markdown}`;
                }
                else {
                    if (result.media) {
                        checkpoint = await store.checkpoint(context);
                        const sources = result.media.parts?.length ? result.media.parts : [{ ...result.media, duration_seconds: result.media.expectedDurationSeconds || result.content.duration_seconds }];
                        let remaining = settings.maxBytes, offset = 0;
                        const transcripts: string[] = [];
                        for (const [index, source] of sources.entries()) {
                            const part = path.join(checkpoint, String(index));
                            await fs.mkdir(part, { recursive: true, mode: 0o700 });
                            const media = await downloadMediaCandidates(
                                [source.url, ...(source.alternatives || [])],
                                signal,
                                context.sourceUrl,
                                part,
                                { maxBytes: remaining, timeoutMs: settings.timeoutMinutes * 60000 },
                            );
                            remaining -= media.bytes;
                            const embedded = path.join(part, "embedded.srt");
                            let text = "";
                            try {
                                await fs.rm(embedded, { force: true });
                                await runTool(settings.ffmpeg, ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", media.path, "-map", "0:s:0", "-c:s", "srt", "-n", embedded], part, signal);
                                text = await fs.readFile(embedded, "utf8");
                                if (!text.trim() || Buffer.byteLength(text) > 4 * 1024 * 1024)
                                    throw new Error("字幕为空或超过限制");
                            }
                            catch {
                                signal.throwIfAborted();
                                text = await transcribe(media.path, part, settings, signal, source.duration_seconds, offset);
                            }
                            transcripts.push(text);
                            offset += (source.duration_seconds || 0) * 1000;
                        }
                        const text = transcripts.join("\n\n"), file = await store.text(context, "transcript", text);
                        assets.push(file);
                        body = `[本地转写](</${file.split('/').map(encodeURIComponent).join('/')}>)\n\n${text}`;
                        checkpointComplete = true;
                        return { properties, assets, body };
                    }
                    const video = existingAssets.find((file) => /\.(?:mp4|m4v|mkv|webm|mov|ogv|mpeg|mpg|mp3|m4a|wav|ogg|oga|flac|opus|aac|3gp|m3u8|ts|flv)$/i.test(file));
                    if (!video) {
                        const skipReason = "原站未检测到可用音视频，已跳过字幕采集。";
                        return { properties, assets, body: `> ${skipReason}`, skipped: true, skipReason };
                    }
                    directory = await store.cache(context);
                    await checkTool("ffmpeg", settings, directory, signal);
                    const target = path.join(directory, "embedded.srt");
                    await runTool(settings.ffmpeg, [
                        "-nostdin",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-protocol_whitelist",
                        "file,pipe",
                        "-i",
                        await store.localFile(video),
                        "-map",
                        "0:s:0",
                        "-c:s",
                        "srt",
                        "-n",
                        target,
                    ], directory, signal);
                    const stat = await fs.stat(target);
                    if (!stat.size || stat.size > 4 * 1024 * 1024)
                        throw new Error("内嵌字幕为空或超过限制");
                    const text = await fs.readFile(target, "utf8"), file = await store.text(context, "embedded-subtitles", text, "srt");
                    assets.push(file);
                    body = `[内嵌字幕](</${file.split('/').map(encodeURIComponent).join('/')}>)`;
                }
            }
            if (feature === "images") {
                const urls = [
                    ...new Set([
                        ...result.content.markdown.matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g),
                    ].map((m) => m[1]).concat(result.content.image_urls || [])),
                ].slice(0, 100);
                if (platform === "bilibili" && !isBilibiliOpus) {
                    const id = new URL(canonicalUrl).pathname.match(/\/video\/(BV[A-Za-z0-9]{10}|av\d+)/)?.[1];
                    if (id) {
                        const view = await readPublicJson("https://api.bilibili.com/x/web-interface/view?" +
                            (id.startsWith("BV") ? "bvid=" + id : "aid=" + id.slice(2)), signal);
                        if (view?.code === 0 && typeof view.data?.pic === "string" && view.data.pic.trim()) {
                            const normalizedPic = view.data.pic.trim().replace(/^\/\//, "https://").replace(/^http:\/\//i, "https://");
                            if (!urls.includes(normalizedPic))
                                urls.unshift(normalizedPic);
                        }
                    }
                }
                if (!urls.length) {
                    // Some Douyin pages expose the media stream but omit both a
                    // poster URL and image markdown. Reuse the completed local
                    // video and derive a stable first-frame cover so the image
                    // feature can still finish without another page request.
                    const knownAssets = [...new Set([...existingAssets, ...diskAssets])];
                    const existingVideo = knownAssets.find(isLocalVideoAsset);
                    if (existingVideo && !knownAssets.some((file) => AUDIO_ASSET.test(file)))
                        return await saveVideoCover(context, existingVideo, settings, store, signal);
                    if (platform === "bilibili" && !isBilibiliOpus)
                        throw new Error("未能获取到 B 站封面图链接，请稍后重试");
                    const skipReason = "原站未提供可下载图片，已跳过图片采集。";
                    return { properties, assets, body: `> ${skipReason}`, skipped: true, skipReason };
                }
                let failed = 0;
                let remaining = settings.maxBytes;
                for (const [i, url] of urls.entries()) {
                    signal.throwIfAborted();
                    progress(`下载图片 ${i + 1}/${urls.length}`);
                    try {
                        const response = await readPublicImage(url, signal, canonicalUrl);
                        const bytes = Buffer.from(response.arrayBuffer);
                        const extension = imageExtension(bytes);
                        if (bytes.length > remaining)
                            throw new Error("图片超过本任务下载上限");
                        remaining -= bytes.length;
                        if (!extension ||
                            /html|json/i.test(response.headers["content-type"]))
                            throw new Error("原站未返回图片");
                        if (!directory)
                            directory = await store.cache(context);
                        const target = path.join(directory, `image-${i}.${extension}`);
                        await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 });
                        const saved = await store.media(context, "image", await fingerprint(target, extension, signal), signal);
                        assets.push(saved);
                    }
                    catch {
                        signal.throwIfAborted();
                        failed++;
                    }
                }
                if(platform==='zsxq' && failed)failures.push(`${failed} 张原图下载失败`);
                if (!assets.length)
                    throw new Error("原图全部下载失败");
                body =
                    assets.map((file) => `![原图](</${file.split('/').map(encodeURIComponent).join('/')}>)`).join("\n\n") +
                        (failed ? `\n\n> ${failed} 张图片未能保存，可重试。` : "");
            }
            if (feature === "video" && platform === "xiaoyuzhou") {
                if (!result.media)
                    throw new Error("来源没有公开音频");
                directory = await store.cache(context);
                const media = await downloadPublicMedia(result.media.url, signal, context.sourceUrl, directory, (bytes) => progress(`下载音频 ${(bytes / 1024 / 1024).toFixed(1)} MiB`), {
                    maxBytes: settings.maxBytes,
                    timeoutMs: settings.timeoutMinutes * 60000,
                });
                const file = await store.media(context, "audio", media, signal);
                assets.push(file);
                body = `[音频原件](</${file.split('/').map(encodeURIComponent).join('/')}>)`;
            }
            if (result.content.warnings?.length)
                body +=
                    "\n\n" + result.content.warnings.map((w) => "> " + w).join("\n");
        }
        signal.throwIfAborted();
        return { properties, assets, body, ...(failures.length?{failures}:{}) };
    }
    finally {
        if (directory)
            await fs.rm(directory, { recursive: true, force: true });
        await mediaProxy?.close();
        if (checkpoint) {
            await fs.rm(path.join(checkpoint, "active.json"), { force: true });
            if (checkpointComplete)
                await fs.rm(checkpoint, { recursive: true, force: true });
        }
    }
}
