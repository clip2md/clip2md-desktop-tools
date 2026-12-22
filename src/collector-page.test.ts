// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const mocks=vi.hoisted(()=>({page:vi.fn(),publicSource:vi.fn(),bilibiliPlan:vi.fn(),resolveUrl:vi.fn(),image:vi.fn(),json:vi.fn(),media:vi.fn(),discover:vi.fn(),runTool:vi.fn(),checkTool:vi.fn(),ytDlpMedia:vi.fn(),transcribe:vi.fn()}));
vi.mock('./page-source',()=>({sourcePage:mocks.page}));
vi.mock('./adapters/site-link',()=>({resolveSiteLink:mocks.publicSource,bilibiliVideoPlan:mocks.bilibiliPlan,isBilibiliShortHost:(host:string)=>(host.toLowerCase()==='b23.tv'||host.toLowerCase()==='bili2233.cn')}));
vi.mock('./adapters/network',()=>({readPublicImage:mocks.image,readPublicJson:mocks.json,readWebPageResult:vi.fn(),resolvePublicUrl:mocks.resolveUrl,sourceRequestHeaders:vi.fn(async()=>({'User-Agent':'test'}))}));
vi.mock('./adapters/media-download',()=>({downloadPublicMedia:mocks.media,MediaCandidateUnavailable:class MediaCandidateUnavailable extends Error { readonly code?: string; constructor(message?: string, code?: string) { super(message); if (code) this.code = code; } }}));
vi.mock('./tools',()=>({discoverVideo:mocks.discover,checkTool:mocks.checkTool,runTool:mocks.runTool,downloadMediaWithYtDlp:mocks.ytDlpMedia,downloadYouTubeMedia:vi.fn()}));
vi.mock('./transcription',()=>({transcribe:mocks.transcribe}));
vi.mock('./adapters/resolver-proxy',()=>({createResolverProxy:vi.fn(async()=>({url:'http://127.0.0.1:1',counts:()=>({connections:0,accepted:0,denied:0,bytes:0}),close:vi.fn(async()=>{})}))}));
import { collect, resolveSource, saveArticle, isHlsMediaUrl, uniqueMediaCandidates } from './collector';
import { MediaCandidateUnavailable } from './adapters/media-download';
import { normalizeSettings } from './config';
import { AuthorizationRequired } from './auth';
import type { TaskContext } from './companion-protocol';
import type { MaterialStore } from './storage';
const context:TaskContext={taskId:42,bindingScope:'a'.repeat(64),sourceUrl:'https://example.com/private',contentVersion:'1',notePath:'收藏/文章.md',daily:false};
let temporary='';
beforeEach(async()=>{
    vi.clearAllMocks();mocks.publicSource.mockReset();mocks.bilibiliPlan.mockReset();mocks.resolveUrl.mockReset();mocks.json.mockReset();mocks.discover.mockReset();mocks.media.mockReset();mocks.runTool.mockReset();mocks.ytDlpMedia.mockReset();mocks.transcribe.mockReset();temporary=await fs.mkdtemp(path.join(os.tmpdir(),'clip2md-page-test-'));
    mocks.publicSource.mockResolvedValue({content:{title:'来源',markdown:''}});
    mocks.page.mockResolvedValue({url:context.sourceUrl,html:'<title>私有正文</title><main><p>这是登录后显示的正文内容。</p></main>',videos:[]});
});
afterEach(async()=>{await fs.rm(temporary,{recursive:true,force:true});});
function store(){return {text:vi.fn(async()=> '资料/正文.md'),cache:vi.fn(async()=>temporary),checkpoint:vi.fn(async()=>temporary),media:vi.fn(async()=> '资料/图片.png')} as unknown as MaterialStore;}
describe('local authenticated capture',()=>{
    it('keeps a valid decrypt key when duplicate media URLs are returned',()=>{
        expect(uniqueMediaCandidates(
            ['https://cdn.example/media', 'https://cdn.example/media', 'https://cdn.example/other'],
            [undefined, 'correct-key', 'other-key'],
        )).toEqual([
            ['https://cdn.example/media', 'correct-key'],
            ['https://cdn.example/other', 'other-key'],
        ]);
    });
    it('recognizes only HTTPS HLS playlists for FFmpeg assembly',()=>{
        expect(isHlsMediaUrl('https://video.twimg.com/ext_tw_video/1/pl/playlist.m3u8')).toBe(true);
        expect(isHlsMediaUrl('https://video.twimg.com/ext_tw_video/1/pu/playlist#clip2md-hls')).toBe(true);
        expect(isHlsMediaUrl('https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/segment.ts')).toBe(false);
        expect(isHlsMediaUrl('http://video.twimg.com/playlist.m3u8')).toBe(false);
    });
    it('uses the local signed-in page for generic sites instead of the anonymous resolver',async()=>{
        const result=await resolveSource(context,{} as never,new AbortController().signal);
        expect(mocks.page).toHaveBeenCalled();expect(mocks.publicSource).not.toHaveBeenCalled();expect(result.content.markdown).toContain('登录后显示');
    });
    it.each(['video','comments','subtitles'] as const)('never runs old generic %s jobs or invokes media tools',async feature=>{
        const material=store();
        await expect(collect(context,feature,normalizeSettings({}),{} as never,material,new AbortController().signal,()=>{})).resolves.toEqual({properties:{},assets:[],body:''});
        expect(mocks.page).not.toHaveBeenCalled();expect(mocks.discover).not.toHaveBeenCalled();expect(mocks.ytDlpMedia).not.toHaveBeenCalled();expect(material.media).not.toHaveBeenCalled();
    });
    it('skips video and comments for Bilibili Opus articles instead of invoking video tools',async()=>{
        const opus={...context,sourceUrl:'https://www.bilibili.com/opus/1261621092485693461/'};
        await expect(collect(opus,'video',normalizeSettings({}),{} as never,store(),new AbortController().signal,()=>{})).resolves.toMatchObject({body:expect.stringContaining('Opus')});
        await expect(collect(opus,'comments',normalizeSettings({}),{} as never,store(),new AbortController().signal,()=>{})).resolves.toMatchObject({body:expect.stringContaining('评论')});
        expect(mocks.discover).not.toHaveBeenCalled();
    });
    it('treats an empty Xiaoyuzhou comments page as a normal zero-comment result',async()=>{
        const podcast={...context,sourceUrl:'https://www.xiaoyuzhoufm.com/episode/6a1f82727444b57222326f0a'};
        const material=store();
        await expect(collect(podcast,'comments',normalizeSettings({}),{} as never,material,new AbortController().signal,()=>{})).resolves.toMatchObject({body:expect.stringContaining('本地评论')});
        expect(material.text).toHaveBeenCalledWith(podcast,'comments',expect.stringContaining('采集数量：0'));
    });
    it('skips Zhihu comments when the authenticated page exposes no verifiable comment response',async()=>{
        const zhihu={...context,sourceUrl:'https://www.zhihu.com/pin/2054592374081377005?page=video_pin'};
        await expect(collect(zhihu,'comments',normalizeSettings({}),{} as never,store(),new AbortController().signal,()=>{})).resolves.toMatchObject({body:expect.stringContaining('正常跳过评论采集')});
    });
    it('does not extract a video cover from a local audio asset that uses an mp4 extension',async()=>{
        const podcast={...context,sourceUrl:'https://www.xiaoyuzhoufm.com/episode/6a1f82727444b57222326f0a'};
        mocks.publicSource.mockResolvedValue({content:{title:'小宇宙音频',markdown:'音频说明'}});
        const result=await collect(
            podcast,
            'images',
            normalizeSettings({platforms:{web:{images:true}}}),
            {} as never,
            store(),
            new AbortController().signal,
            ()=>{},
            ['aaa/_local/16135/16135-audio-4e3b721f6045cbfe.mp4'],
        );
        expect(result.body).toContain('原站未提供可下载图片');
        expect(mocks.checkTool).not.toHaveBeenCalled();
        expect(mocks.runTool).not.toHaveBeenCalled();
    });
    it('skips video for a Xiaohongshu gallery without treating it as an authorization failure',async()=>{
        const xhs={...context,sourceUrl:'https://xhslink.cn/o/AfVkFLznmO6'};
        mocks.publicSource.mockResolvedValue({content:{title:'小红书图集',markdown:'说明'}});
        await expect(collect(xhs,'video',normalizeSettings({}),{} as never,store(),new AbortController().signal,()=>{})).resolves.toMatchObject({body:expect.stringContaining('图集不含视频')});
        expect(mocks.discover).not.toHaveBeenCalled();
    });
    it('keeps direct audio capture for a dedicated platform',async()=>{
        mocks.page.mockResolvedValue({url:context.sourceUrl,html:'<title>音频正文</title><main><p>音频说明正文</p></main>',videos:[],audios:[{src:'https://example.com/audio.mp3',visible:true,playing:false,area:0,identities:[]}]});
        mocks.media.mockResolvedValue({path:'/fixture/audio.mp3',extension:'mp3',bytes:100,sha256:'fixture'});
        const dedicated={...context,sourceUrl:'https://www.lizhi.fm/123/1'};
        const material=store();const result=await collect(dedicated,'video',normalizeSettings({}),{} as never,material,new AbortController().signal,()=>{});
        expect(material.media).toHaveBeenCalledWith(dedicated,'audio',expect.objectContaining({extension:'mp3'}),expect.any(AbortSignal));
        expect(result.assets).toHaveLength(1);expect(mocks.discover).not.toHaveBeenCalled();
    });
    it('saves selected article images and rewrites image links to local Vault paths',async()=>{
        const bytes=new Uint8Array([137,80,78,71,13,10,26,10]).buffer;
        mocks.image.mockResolvedValue({arrayBuffer:bytes,headers:{'content-type':'image/png'}});
        const material=store();
        const result=await saveArticle(context,{content:{title:'原文',markdown:'正文\n\n![原图](https://example.com/image.png)'}},normalizeSettings({platforms:{web:{images:true}}}),material,new AbortController().signal);
        expect(result.markdown).not.toContain('https://example.com/image.png');expect(result.markdown).toContain('/%E8%B5%84%E6%96%99/%E5%9B%BE%E7%89%87.png');expect(material.media).toHaveBeenCalled();
        expect(mocks.image).toHaveBeenCalledWith('https://example.com/image.png',expect.any(AbortSignal),context.sourceUrl);
        expect(material.text).toHaveBeenCalledWith(context,'article',expect.stringContaining('# 原文'));
    });
    it('keeps an article and its other images when one body image is blocked',async()=>{
        const bytes=new Uint8Array([137,80,78,71,13,10,26,10]).buffer;
        mocks.image.mockImplementation(async (url:string)=>url.includes('bad')
            ? Promise.reject(new Error('原站拒绝热链'))
            : {arrayBuffer:bytes,headers:{'content-type':'image/png'}});
        const material=store();
        const result=await saveArticle(context,{
            content:{title:'原文',markdown:'正文\n\n![好图](https://example.com/good.png)\n\n![坏图](https://example.com/bad.png)'},
        },normalizeSettings({platforms:{web:{images:true}}}),material,new AbortController().signal);
        expect(result.markdown).toContain('/%E8%B5%84%E6%96%99/%E5%9B%BE%E7%89%87.png');
        expect(result.markdown).toContain('https://example.com/bad.png');
        expect(result.markdown).toContain('1 张正文图片未能保存');
        expect(material.text).toHaveBeenCalledWith(context,'article',expect.stringContaining('正文'));
    });
    it('canonicalizes Douyin modal links before the local video resolver',async()=>{
        const douyin={...context,sourceUrl:'https://www.douyin.com/jingxuan?modal_id=7695240752057666854'};
        mocks.publicSource.mockResolvedValue({content:{title:'抖音视频',markdown:''}});
        mocks.discover.mockRejectedValue(new Error('resolver sentinel'));
        await expect(collect(douyin,'video',normalizeSettings({}),{targetFor:()=> 'douyin',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{})).rejects.toThrow('resolver sentinel');
        expect(mocks.discover).toHaveBeenCalledWith('https://www.douyin.com/video/7695240752057666854',expect.anything(),expect.anything(),expect.any(AbortSignal),expect.anything());
    });
    it('uses the authenticated Douyin detail media before browser and yt-dlp fallbacks',async()=>{
        const douyin={...context,sourceUrl:'https://www.douyin.com/jingxuan?modal_id=7695240752057666854'};
        mocks.publicSource.mockResolvedValue({content:{title:'抖音视频',markdown:''},media:{url:'https://v.douyinvod.com/video.mp4',alternatives:[]}});
        mocks.media.mockResolvedValue({path:'/fixture/video.mp4',extension:'mp4',bytes:100,sha256:'fixture'});
        const material=store();
        const result=await collect(douyin,'video',normalizeSettings({}),{targetFor:()=> 'douyin',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(result.assets).toHaveLength(1);
        expect(mocks.publicSource).toHaveBeenCalledWith('https://www.douyin.com/video/7695240752057666854',expect.anything(),true);
        expect(mocks.discover).not.toHaveBeenCalled();
    });
    it('refreshes a Douyin page and retries media when the signed direct URL returns 403',async()=>{
        const douyin={...context,sourceUrl:'https://www.douyin.com/video/7698659081447329050'};
        mocks.publicSource
            .mockResolvedValueOnce({content:{title:'抖音视频',markdown:''},media:{url:'https://v.douyinvod.com/expired.mp4',alternatives:[]}})
            .mockResolvedValueOnce({content:{title:'抖音视频',markdown:''},media:{url:'https://v.douyinvod.com/fresh.mp4',alternatives:[]}});
        mocks.page.mockResolvedValue({url:douyin.sourceUrl,html:'<title>视频</title>',videos:[]});
        mocks.media
            .mockRejectedValueOnce(new Error('原站媒体返回 HTTP 403（video/mp4），未取得完整媒体'))
            .mockResolvedValueOnce({path:'/fixture/fresh.mp4',extension:'mp4',bytes:100,sha256:'fixture'});
        const material=store();
        const result=await collect(douyin,'video',normalizeSettings({}),{targetFor:()=> 'douyin',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(result.assets).toHaveLength(1);
        expect(mocks.page).toHaveBeenCalledTimes(1);
        expect(mocks.media).toHaveBeenCalledTimes(2);
        expect(mocks.media.mock.calls[1][0]).toBe('https://v.douyinvod.com/fresh.mp4');
        expect(mocks.discover).not.toHaveBeenCalled();
    });
    it('uses yt-dlp after a refreshed Douyin media URL is also rejected',async()=>{
        const douyin={...context,sourceUrl:'https://www.douyin.com/video/7698659081447329050'};
        mocks.publicSource
            .mockResolvedValueOnce({content:{title:'抖音视频',markdown:''},media:{url:'https://v.douyinvod.com/expired.mp4',alternatives:[]}})
            .mockResolvedValueOnce({content:{title:'抖音视频',markdown:''},media:{url:'https://v.douyinvod.com/fresh.mp4',alternatives:[]}});
        mocks.page.mockResolvedValue({url:douyin.sourceUrl,html:'<title>视频</title>',videos:[]});
        mocks.media.mockRejectedValue(new Error('原站媒体返回 HTTP 403（video/mp4），未取得完整媒体'));
        const complete=path.join(temporary,'downloaded.mkv');
        await fs.writeFile(complete,'complete video');
        mocks.ytDlpMedia.mockResolvedValue(complete);
        const material=store();
        const result=await collect(douyin,'video',normalizeSettings({}),{targetFor:()=> 'douyin',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(result.assets).toHaveLength(1);
        expect(mocks.ytDlpMedia).toHaveBeenCalledWith(
            'https://www.douyin.com/video/7698659081447329050',
            expect.anything(),
            expect.any(String),
            expect.any(AbortSignal),
            [],
            expect.objectContaining({url:expect.any(String)}),
        );
    });
    it('skips a genuine Douyin /note/<id> gallery with skipped metadata and skipReason without resolving video media',async()=>{
        const douyin={...context,sourceUrl:'https://www.douyin.com/note/7698659081447329050'};
        await expect(collect(douyin,'video',normalizeSettings({}),{} as never,store(),new AbortController().signal,()=>{})).resolves.toMatchObject({
            assets:[],
            skipped:true,
            skipReason:'抖音图文作品不含视频，已跳过视频采集。',
            body:expect.stringContaining('图文作品不含视频'),
        });
        expect(mocks.publicSource).not.toHaveBeenCalled();
        expect(mocks.discover).not.toHaveBeenCalled();
        expect(mocks.ytDlpMedia).not.toHaveBeenCalled();
    });
    it('treats an image-only Douyin result as a gallery even if task metadata requested video',async()=>{
        const douyin={...context,sourceUrl:'https://www.douyin.com/video/7698659081447329050'};
        mocks.publicSource.mockResolvedValue({content:{title:'抖音图文',markdown:'',image_urls:['https://p.douyinpic.com/image.webp']}});
        await expect(collect(douyin,'video',normalizeSettings({}),{} as never,store(),new AbortController().signal,()=>{})).resolves.toMatchObject({
            assets:[],
            skipped:true,
            skipReason:'抖音图文作品不含视频，已跳过视频采集。',
            body:expect.stringContaining('图文作品不含视频'),
        });
        expect(mocks.discover).not.toHaveBeenCalled();
        expect(mocks.ytDlpMedia).not.toHaveBeenCalled();
    });
    it('skips a short-link Douyin gallery once resolved to /note/<id> without invoking video tools',async()=>{
        const douyin={...context,sourceUrl:'https://v.douyin.com/F_BIRaeLwvQ/'};
        mocks.resolveUrl.mockResolvedValue('https://www.douyin.com/note/7698659081447329050');
        await expect(collect(
            douyin,
            'video',
            normalizeSettings({}),
            {} as never,
            store(),
            new AbortController().signal,
            ()=>{},
            ['aa/_local/16137/16137-image-83d301c347b2019f.webp'],
        )).resolves.toMatchObject({
            assets:[],
            skipped:true,
            skipReason:'抖音图文作品不含视频，已跳过视频采集。',
            body:expect.stringContaining('抖音图文作品不含视频'),
        });
        expect(mocks.resolveUrl).toHaveBeenCalledWith('https://v.douyin.com/F_BIRaeLwvQ/',expect.any(AbortSignal));
        expect(mocks.publicSource).not.toHaveBeenCalled();
        expect(mocks.discover).not.toHaveBeenCalled();
        expect(mocks.ytDlpMedia).not.toHaveBeenCalled();
    });
    it('does not misclassify a Douyin /video/<id> with an existing cover image as a gallery and still captures video',async()=>{
        const douyin={...context,sourceUrl:'https://www.douyin.com/video/7698659081447329050'};
        mocks.publicSource.mockResolvedValue({
            content:{title:'抖音视频',markdown:'',image_urls:['https://p.douyinpic.com/cover.webp']},
            detectedMedia:'video',
            media:{url:'https://v.douyinvod.com/video.mp4',alternatives:[]},
        });
        mocks.media.mockResolvedValue({path:'/fixture/video.mp4',extension:'mp4',bytes:100,sha256:'fixture'});
        const material=store();
        const result=await collect(
            douyin,
            'video',
            normalizeSettings({}),
            {targetFor:()=> 'douyin',authorizedCookies:vi.fn(async()=>[])} as never,
            material,
            new AbortController().signal,
            ()=>{},
            ['aa/_local/16137/16137-image-83d301c347b2019f.webp'],
        );
        expect(result.skipped).toBeUndefined();
        expect(result.assets).toEqual(['资料/图片.png']);
        expect(mocks.publicSource).toHaveBeenCalledWith('https://www.douyin.com/video/7698659081447329050',expect.any(AbortSignal),true);
        expect(material.media).toHaveBeenCalledWith(douyin,'video',expect.objectContaining({extension:'mp4'}),expect.any(AbortSignal));
    });
    it('reuses an existing disk-saved Douyin MP4 found via store.listTaskAssets instead of misclassifying or skipping',async()=>{
        const douyin={...context,sourceUrl:'https://www.douyin.com/video/7698659081447329050'};
        const diskVideo='收藏/_local/42/42-video-0123456789abcdef.mp4';
        const material={
            ...store(),
            listTaskAssets:vi.fn(()=>['收藏/_local/42/42-image-83d301c347b2019f.webp',diskVideo]),
        } as unknown as MaterialStore;
        const result=await collect(
            douyin,
            'video',
            normalizeSettings({}),
            {} as never,
            material,
            new AbortController().signal,
            ()=>{},
            ['收藏/_local/42/42-image-83d301c347b2019f.webp'],
        );
        expect(result.skipped).toBeUndefined();
        expect(result.assets).toEqual([diskVideo]);
        expect(result.body).toContain('42-video-0123456789abcdef.mp4');
        expect(mocks.publicSource).not.toHaveBeenCalled();
        expect(mocks.discover).not.toHaveBeenCalled();
        expect(mocks.ytDlpMedia).not.toHaveBeenCalled();
    });
    it('resolves b23.tv short links once via io.resolve before io.page and extracts view.pic cover',async()=>{
        const { resolveSiteLink: realResolveSiteLink } = await vi.importActual<typeof import('./adapters/site-link')>('./adapters/site-link');
        const io={
            resolve:vi.fn(async()=> 'https://www.bilibili.com/video/BV17x411w7KC/'),
            page:vi.fn(),
            json:vi.fn()
                .mockResolvedValueOnce({
                    code:0,
                    data:{
                        bvid:'BV17x411w7KC',
                        cid:1,
                        title:'B站短链视频',
                        pic:'http://i0.hdslb.com/bfs/archive/cover.jpg',
                        pages:[{page:1,cid:1,duration:10}],
                    },
                })
                .mockResolvedValueOnce({code:0,data:{cid:1,subtitle:{subtitles:[]}}})
                .mockResolvedValueOnce({
                    code:0,
                    data:{cid:1,dash:{audio:[{bandwidth:64000,baseUrl:'https://upos-sz-mirrorcos.bilivideo.com/audio.m4s'}]}},
                }),
        };
        const resolved=await realResolveSiteLink('https://b23.tv/abc123',new AbortController().signal,false,io);
        expect(io.resolve).toHaveBeenCalledTimes(1);
        expect(io.resolve).toHaveBeenCalledWith('https://b23.tv/abc123',expect.any(AbortSignal));
        expect(io.page).not.toHaveBeenCalled();
        expect(resolved.content.image_urls).toEqual(['https://i0.hdslb.com/bfs/archive/cover.jpg']);

        const shortBili={...context,sourceUrl:'https://b23.tv/abc123'};
        const pngBytes=new Uint8Array([137,80,78,71,13,10,26,10]).buffer;
        mocks.resolveUrl.mockResolvedValue('https://www.bilibili.com/video/BV17x411w7KC/');
        mocks.publicSource.mockResolvedValue({content:{title:'B站短链视频',markdown:''}});
        mocks.json.mockResolvedValue({code:0,data:{pic:'http://i0.hdslb.com/bfs/archive/cover.jpg'}});
        mocks.image.mockResolvedValue({arrayBuffer:pngBytes,headers:{'content-type':'image/png'}});
        const material=store();
        const captured=await collect(shortBili,'images',normalizeSettings({}),{} as never,material,new AbortController().signal,()=>{});
        expect(mocks.resolveUrl).toHaveBeenCalledTimes(1);
        expect(mocks.publicSource).toHaveBeenCalledWith('https://www.bilibili.com/video/BV17x411w7KC/',expect.any(AbortSignal),true);
        expect(mocks.image).toHaveBeenCalledWith('https://i0.hdslb.com/bfs/archive/cover.jpg',expect.any(AbortSignal),'https://www.bilibili.com/video/BV17x411w7KC/');
        expect(captured.skipped).toBeUndefined();
        expect(captured.assets).toEqual(['资料/图片.png']);
    });
    it('throws a retryable error instead of silently skipping when a non-Opus Bilibili video has no cover URL',async()=>{
        const bili={...context,sourceUrl:'https://b23.tv/missing-cover'};
        mocks.resolveUrl.mockResolvedValue('https://www.bilibili.com/video/BV17x411w7KC/');
        mocks.publicSource.mockResolvedValue({content:{title:'无封面视频',markdown:''}});
        mocks.json.mockResolvedValue({code:0,data:{}});
        await expect(
            collect(bili,'images',normalizeSettings({}),{} as never,store(),new AbortController().signal,()=>{}),
        ).rejects.toThrow('未能获取到 B 站封面图链接，请稍后重试');
    });
    it('downloads an authenticated X signed MP4 returned by yt-dlp',async()=>{
        const x={...context,sourceUrl:'https://x.com/OpenAIDevs/status/1790807033836707947'};
        const mediaUrl='https://video.twimg.com/tweet_video/example.mp4';
        mocks.page.mockResolvedValue({url:x.sourceUrl,html:'<title>X 视频</title><main><p>视频说明</p></main>',videos:[{src:mediaUrl,visible:true,playing:false,area:0,identities:[]}]});
        mocks.discover.mockResolvedValue({video:{url:mediaUrl,extension:'mp4'},audio:undefined});
        mocks.media.mockResolvedValue({path:'/fixture/video.mp4',extension:'mp4',bytes:100,sha256:'fixture'});
        mocks.runTool.mockResolvedValue('progress=end\nout_time_us=1000000');
        const material=store();
        const result=await collect(x,'video',normalizeSettings({ffmpeg:'/usr/bin/ffmpeg'}),{targetFor:()=> 'twitter',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(material.media).toHaveBeenCalledWith(x,'video',expect.objectContaining({extension:'mp4'}),expect.any(AbortSignal));
        expect(result.assets).toHaveLength(1);
        expect(mocks.media).toHaveBeenCalledWith(mediaUrl,expect.any(AbortSignal),x.sourceUrl,expect.any(String),expect.any(Function),expect.any(Object));
    });
    it('falls back to Bilibili playurl backup mirrors when yt-dlp video CDN URLs return 403 or 503',async()=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const merged=path.join(temporary,'complete.mkv');
        mocks.discover.mockResolvedValue({
            video:{url:'https://xy1.mcdn.bilivideo.cn/v.m4s',alternatives:['https://xy2.mcdn.bilivideo.cn/v.m4s'],extension:'mp4'},
            audio:{url:'https://xy1.mcdn.bilivideo.cn/a.m4s',extension:'m4a'},
            duration:10,
        });
        mocks.bilibiliPlan.mockResolvedValue({
            video:{url:'https://upos-sz-mirrorcos.bilivideo.com/v.m4s',extension:'mp4'},
            audio:{url:'https://upos-sz-estgoss.bilivideo.com/a.m4s',extension:'m4a'},
            duration:10,
        });
        mocks.media
            .mockRejectedValueOnce(new Error('原站媒体返回 HTTP 503（text/plain; charset=UTF-8），未取得完整媒体'))
            .mockRejectedValueOnce(new Error('原站媒体返回 HTTP 403（text/html），未取得完整媒体'))
            .mockResolvedValueOnce({path:'/fixture/v.mp4',extension:'mp4',bytes:100,sha256:'v'})
            .mockResolvedValueOnce({path:'/fixture/a.m4a',extension:'m4a',bytes:50,sha256:'a'});
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args.includes(merged))await fs.writeFile(merged,'merged mkv bytes');
            return 'progress=end\nout_time_us=10000000';
        });
        const material=store();
        const result=await collect(bili,'video',normalizeSettings({ffmpeg:'/usr/bin/ffmpeg'}),{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(mocks.bilibiliPlan).toHaveBeenCalledWith(bili.sourceUrl,expect.any(AbortSignal),undefined,{maxBytes:1024**3});
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://xy1.mcdn.bilivideo.cn/v.m4s',
            'https://xy2.mcdn.bilivideo.cn/v.m4s',
            'https://upos-sz-mirrorcos.bilivideo.com/v.m4s',
            'https://upos-sz-estgoss.bilivideo.com/a.m4s',
        ]);
        expect(result.assets).toHaveLength(1);
    });
    it('canonicalizes bili2233.cn short links before Bilibili video discovery',async()=>{
        const shortBili={...context,sourceUrl:'https://bili2233.cn/50uAK4Q'};
        mocks.resolveUrl.mockResolvedValue('https://www.bilibili.com/video/BV1vfyczoE7U/');
        mocks.discover.mockResolvedValue({
            video:{url:'https://upos-sz-mirrorcos.bilivideo.com/v.mp4',extension:'mp4'},
            duration:5,
        });
        mocks.media.mockResolvedValue({path:'/fixture/v.mp4',extension:'mp4',bytes:100,sha256:'v'});
        mocks.runTool.mockResolvedValue('progress=end\nout_time_us=5000000');
        const material=store();
        const result=await collect(shortBili,'video',normalizeSettings({ffmpeg:'/usr/bin/ffmpeg'}),{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(mocks.discover).toHaveBeenCalledWith('https://www.bilibili.com/video/BV1vfyczoE7U/',expect.anything(),expect.any(String),expect.any(AbortSignal),expect.anything());
        expect(result.assets).toHaveLength(1);
    });
    it('tries alternative audio CDN URLs during Bilibili subtitle fallback when primary returns 403',async()=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1HqCFzFEwW/'};
        mocks.publicSource.mockResolvedValue({
            content:{title:'测试视频',markdown:'',duration_seconds:10},
            media:{
                url:'https://xy1.mcdn.bilivideo.cn/audio.m4s',
                referer:bili.sourceUrl,
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio.m4s'],
                expectedDurationSeconds:10,
            },
        });
        mocks.media
            .mockRejectedValueOnce(new Error('原站媒体返回 HTTP 403（text/html），未取得完整媒体'))
            .mockResolvedValueOnce({path:'/fixture/audio.mp4',extension:'mp4',bytes:80,sha256:'a'});
        mocks.runTool.mockRejectedValueOnce(new Error('no embedded subtitles'));
        mocks.transcribe.mockResolvedValue('[00:00:01] 本地转写内容');
        const material=store();
        const result=await collect(bili,'subtitles',normalizeSettings({ffmpeg:'/usr/bin/ffmpeg'}),{} as never,material,new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://xy1.mcdn.bilivideo.cn/audio.m4s',
            'https://upos-sz-estgoss.bilivideo.com/audio.m4s',
        ]);
        expect(result.body).toContain('本地转写内容');
    });
    it('retries the next mirror when the first Bilibili candidate returns an HTTP 200 verification page',async()=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://xy1.mcdn.bilivideo.cn/verify.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/valid.m4s'],
                extension:'mp4',
            },
            duration:10,
        });
        mocks.media
            .mockRejectedValueOnce(new MediaCandidateUnavailable('原站媒体返回访问验证页','MEDIA_VERIFICATION_PAGE'))
            .mockResolvedValueOnce({path:'/fixture/valid.mp4',extension:'mp4',bytes:100,sha256:'v'});
        mocks.runTool.mockResolvedValue('progress=end\nout_time_us=10000000');
        const material=store();
        const result=await collect(bili,'video',normalizeSettings({ffmpeg:'/usr/bin/ffmpeg'}),{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://xy1.mcdn.bilivideo.cn/verify.m4s',
            'https://upos-sz-mirrorcos.bilivideo.com/valid.m4s',
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('falls through to a smaller Bilibili candidate when the highest-bitrate stream exceeds maxBytes',async()=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*1024*1024});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/720p.m4s'],
                extension:'mp4',
                expectedBytes:50*1024*1024,
            },
            duration:10,
        });
        mocks.media
            .mockRejectedValueOnce(new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT'))
            .mockResolvedValueOnce({path:'/fixture/720p.mp4',extension:'mp4',bytes:4*1024*1024,sha256:'v720'});
        mocks.runTool.mockResolvedValue('progress=end\nout_time_us=10000000');
        const material=store();
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',
            'https://upos-sz-mirrorcos.bilivideo.com/720p.m4s',
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it.each([
        ['verification page',()=>new MediaCandidateUnavailable('原站媒体返回访问验证页','MEDIA_VERIFICATION_PAGE'),()=>new Error('原站媒体返回访问验证页')],
        ['size limit',()=>new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT'),()=>new Error('站点媒体超过本次下载大小限制')],
    ] as const)('falls back to bilibiliVideoPlan when all primary discoverVideo candidates fail with %s',async(_label,firstError,secondError)=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const merged=path.join(temporary,'complete.mkv');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://xy1.mcdn.bilivideo.cn/p1.m4s',
                alternatives:['https://xy2.mcdn.bilivideo.cn/p2.m4s'],
                extension:'mp4',
            },
            audio:{url:'https://xy1.mcdn.bilivideo.cn/a.m4s',extension:'m4a'},
            duration:10,
        });
        mocks.bilibiliPlan.mockResolvedValue({
            video:{url:'https://upos-sz-mirrorcos.bilivideo.com/fallback-v.m4s',extension:'mp4'},
            audio:{url:'https://upos-sz-estgoss.bilivideo.com/fallback-a.m4s',extension:'m4a'},
            duration:10,
        });
        mocks.media
            .mockRejectedValueOnce(firstError())
            .mockRejectedValueOnce(secondError())
            .mockResolvedValueOnce({path:'/fixture/fv.mp4',extension:'mp4',bytes:100,sha256:'fv'})
            .mockResolvedValueOnce({path:'/fixture/fa.m4a',extension:'m4a',bytes:50,sha256:'fa'});
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args.includes(merged))await fs.writeFile(merged,'merged fallback mkv');
            return 'progress=end\nout_time_us=10000000';
        });
        const material=store();
        const result=await collect(bili,'video',normalizeSettings({ffmpeg:'/usr/bin/ffmpeg'}),{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(mocks.bilibiliPlan).toHaveBeenCalledWith(bili.sourceUrl,expect.any(AbortSignal),undefined,{maxBytes:1024**3});
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://xy1.mcdn.bilivideo.cn/p1.m4s',
            'https://xy2.mcdn.bilivideo.cn/p2.m4s',
            'https://upos-sz-mirrorcos.bilivideo.com/fallback-v.m4s',
            'https://upos-sz-estgoss.bilivideo.com/fallback-a.m4s',
        ]);
        expect(result.assets).toHaveLength(1);
    });
    it('falls back to bilibiliVideoPlan when a single primary Bilibili track exceeds maxBytes by expectedBytes',async()=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*1024*1024});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/only-4k.m4s',
                extension:'mp4',
                expectedBytes:50*1024*1024,
            },
            duration:10,
        });
        mocks.bilibiliPlan.mockResolvedValue({
            video:{url:'https://upos-sz-mirrorcos.bilivideo.com/fallback-480p.m4s',extension:'mp4'},
            duration:10,
        });
        mocks.media.mockResolvedValueOnce({path:'/fixture/480p.mp4',extension:'mp4',bytes:2*1024*1024,sha256:'v480'});
        mocks.runTool.mockResolvedValue('progress=end\nout_time_us=10000000');
        const material=store();
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(mocks.bilibiliPlan).toHaveBeenCalledWith(bili.sourceUrl,expect.any(AbortSignal),undefined,{maxBytes:10*1024*1024});
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://upos-sz-mirrorcos.bilivideo.com/fallback-480p.m4s',
        ]);
        expect(result.assets).toHaveLength(1);
    });
    it.each([
        ['size limit','站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT'],
        ['verification page','原站媒体返回访问验证页','MEDIA_VERIFICATION_PAGE'],
    ] as const)('rejects with the %s error after exhausting all candidates when no fallback is available',async(_label,message,code)=>{
        const x={...context,sourceUrl:'https://x.com/OpenAIDevs/status/1790807033836707947'};
        const highUrl='https://video.twimg.com/tweet_video/high.mp4';
        const lowUrl='https://video.twimg.com/tweet_video/low.mp4';
        mocks.page.mockResolvedValue({url:x.sourceUrl,html:'<title>X 视频</title><main><p>视频说明</p></main>',videos:[{src:highUrl,visible:true,playing:false,area:0,identities:[]}]});
        mocks.discover.mockResolvedValue({
            video:{
                url:highUrl,
                alternatives:[lowUrl],
                extension:'mp4',
            },
            duration:10,
        });
        mocks.media
            .mockRejectedValueOnce(new MediaCandidateUnavailable(message,code))
            .mockRejectedValueOnce(new MediaCandidateUnavailable(message,code));
        const material=store();
        await expect(
            collect(x,'video',normalizeSettings({ffmpeg:'/usr/bin/ffmpeg'}),{targetFor:()=> 'twitter',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{}),
        ).rejects.toThrow(message);
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([highUrl,lowUrl]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
    });
    it('downgrades split DASH video quality when audio overflows the remaining maxBytes budget',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const merged=path.join(temporary,'complete.mkv');
        const oversizedVideoPath=path.join(temporary,'video-1080p.mp4');
        const lowVideoPath=path.join(temporary,'video-480p.mp4');
        const audioPath=path.join(temporary,'audio.m4a');
        await fs.writeFile(oversizedVideoPath,'1080p-bytes');
        await fs.writeFile(lowVideoPath,'480p-bytes');
        await fs.writeFile(audioPath,'audio-bytes');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio.m4s',
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s':{path:oversizedVideoPath,extension:'mp4',bytes:9*MiB,sha256:'v1080'},
            'https://upos-sz-mirrorcos.bilivideo.com/480p.m4s':{path:lowVideoPath,extension:'mp4',bytes:5*MiB,sha256:'v480'},
            'https://upos-sz-estgoss.bilivideo.com/audio.m4s':{path:audioPath,extension:'m4a',bytes:2*MiB,sha256:'a2'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxInputs:string[]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                muxInputs.push(...args.filter((value,idx)=>idx>0&&args[idx-1]==='-i'));
                await fs.writeFile(merged,'merged 480p+audio mkv');
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material=store();
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio.m4s',10*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s',8*MiB],
        ]);
        await expect(fs.stat(oversizedVideoPath)).rejects.toThrow();
        expect(muxInputs).toEqual([lowVideoPath,audioPath]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('skips oversized duplicate mirrors when downgrading DASH video under the remaining audio budget',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const merged=path.join(temporary,'complete.mkv');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/1080p-m1.m4s',
                alternatives:[
                    'https://upos-sz-mirrorhw.bilivideo.com/1080p-m2.m4s',
                    'https://upos-sz-mirrorcos.bilivideo.com/480p.m4s',
                ],
                extension:'mp4',
            },
            audio:{url:'https://upos-sz-estgoss.bilivideo.com/audio.m4s',extension:'m4a'},
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/1080p-m1.m4s':{path:'/fixture/1080p-m1.mp4',extension:'mp4',bytes:9*MiB,sha256:'m1'},
            'https://upos-sz-mirrorhw.bilivideo.com/1080p-m2.m4s':{path:'/fixture/1080p-m2.mp4',extension:'mp4',bytes:9*MiB,sha256:'m2'},
            'https://upos-sz-mirrorcos.bilivideo.com/480p.m4s':{path:'/fixture/480p.mp4',extension:'mp4',bytes:5*MiB,sha256:'v480'},
            'https://upos-sz-estgoss.bilivideo.com/audio.m4s':{path:'/fixture/audio.m4a',extension:'m4a',bytes:2*MiB,sha256:'a2'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args.includes(merged))await fs.writeFile(merged,'merged 480p mkv');
            return 'progress=end\nout_time_us=10000000';
        });
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/1080p-m1.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio.m4s',10*MiB],
            ['https://upos-sz-mirrorhw.bilivideo.com/1080p-m2.m4s',8*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s',8*MiB],
        ]);
        expect(result.assets).toHaveLength(1);
    });
    it('falls back to bilibiliVideoPlan and downgrades video quality when primary discoverVideo has no fitting lower quality',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const merged=path.join(temporary,'complete.mkv');
        mocks.discover.mockResolvedValue({
            video:{url:'https://xy1.mcdn.bilivideo.cn/only-1080p.m4s',extension:'mp4'},
            audio:{url:'https://xy1.mcdn.bilivideo.cn/audio.m4s',extension:'m4a'},
            duration:10,
        });
        mocks.bilibiliPlan.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/fallback-1080p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/fallback-480p.m4s'],
                extension:'mp4',
            },
            audio:{url:'https://upos-sz-estgoss.bilivideo.com/fallback-audio.m4s',extension:'m4a'},
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://xy1.mcdn.bilivideo.cn/only-1080p.m4s':{path:'/fixture/p1080.mp4',extension:'mp4',bytes:9*MiB,sha256:'p1080'},
            'https://xy1.mcdn.bilivideo.cn/audio.m4s':{path:'/fixture/pa.m4a',extension:'m4a',bytes:2*MiB,sha256:'pa'},
            'https://upos-sz-mirrorcos.bilivideo.com/fallback-1080p.m4s':{path:'/fixture/f1080.mp4',extension:'mp4',bytes:9*MiB,sha256:'f1080'},
            'https://upos-sz-mirrorcos.bilivideo.com/fallback-480p.m4s':{path:'/fixture/f480.mp4',extension:'mp4',bytes:5*MiB,sha256:'f480'},
            'https://upos-sz-estgoss.bilivideo.com/fallback-audio.m4s':{path:'/fixture/fa.m4a',extension:'m4a',bytes:2*MiB,sha256:'fa'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args.includes(merged))await fs.writeFile(merged,'merged fallback 480p mkv');
            return 'progress=end\nout_time_us=10000000';
        });
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(mocks.bilibiliPlan).toHaveBeenCalledWith(bili.sourceUrl,expect.any(AbortSignal),undefined,{maxBytes:10*MiB});
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://xy1.mcdn.bilivideo.cn/only-1080p.m4s',10*MiB],
            ['https://xy1.mcdn.bilivideo.cn/audio.m4s',1*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/fallback-1080p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/fallback-audio.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/fallback-audio.m4s',10*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/fallback-480p.m4s',8*MiB],
        ]);
        expect(result.assets).toHaveLength(1);
    });
    it('proactively reserves single-track audio expectedBytes when budgeting video candidates',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const merged=path.join(temporary,'complete.mkv');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio.m4s',
                extension:'m4a',
                expectedBytes:2*MiB,
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s':{path:'/fixture/1080p.mp4',extension:'mp4',bytes:9*MiB,sha256:'v1080'},
            'https://upos-sz-mirrorcos.bilivideo.com/480p.m4s':{path:'/fixture/480p.mp4',extension:'mp4',bytes:5*MiB,sha256:'v480'},
            'https://upos-sz-estgoss.bilivideo.com/audio.m4s':{path:'/fixture/audio.m4a',extension:'m4a',bytes:2*MiB,sha256:'a2'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args.includes(merged))await fs.writeFile(merged,'merged reserved mkv');
            return 'progress=end\nout_time_us=10000000';
        });
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',8*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s',8*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio.m4s',5*MiB],
        ]);
        expect(result.assets).toHaveLength(1);
    });
    it('fails cleanly without retrying video when audio alone exceeds maxBytes',async()=>{
        const MiB=1024*1024;
        const x={...context,sourceUrl:'https://x.com/OpenAIDevs/status/1790807033836707947'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const oversizedVideoPath=path.join(temporary,'video-first.mp4');
        await fs.writeFile(oversizedVideoPath,'first-video');
        mocks.page.mockResolvedValue({url:x.sourceUrl,html:'<title>X 视频</title><main><p>视频说明</p></main>',videos:[{src:'https://video.twimg.com/1080p.mp4',visible:true,playing:false,area:0,identities:[]}]});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://video.twimg.com/1080p.mp4',
                alternatives:['https://video.twimg.com/480p.mp4'],
                extension:'mp4',
            },
            audio:{url:'https://video.twimg.com/huge-audio.m4a',extension:'m4a'},
            duration:10,
        });
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url.endsWith('1080p.mp4'))return {path:oversizedVideoPath,extension:'mp4',bytes:9*MiB,sha256:'v1'};
            if(url.endsWith('huge-audio.m4a')){
                if(11*MiB>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            }
            throw new Error(`unexpected download ${url}`);
        });
        await expect(
            collect(x,'video',settings,{targetFor:()=> 'twitter',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{}),
        ).rejects.toThrow('站点媒体超过本次下载大小限制');
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://video.twimg.com/1080p.mp4',10*MiB],
            ['https://video.twimg.com/huge-audio.m4a',1*MiB],
            ['https://video.twimg.com/huge-audio.m4a',10*MiB],
        ]);
        await expect(fs.stat(oversizedVideoPath)).rejects.toThrow();
    });
    it('downgrades video when muxed MKV container overhead pushes output over maxBytes',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const merged=path.join(temporary,'complete.mkv');
        const video8Path=path.join(temporary,'video-8m.mp4');
        const video5Path=path.join(temporary,'video-5m.mp4');
        const audioPath=path.join(temporary,'audio-2m.m4a');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(video5Path,'5m');
        await fs.writeFile(audioPath,'2m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/720p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{url:'https://upos-sz-estgoss.bilivideo.com/audio.m4s',extension:'m4a'},
            duration:10,
        });
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url.endsWith('720p.m4s'))return {path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'};
            if(url.endsWith('480p.m4s')){
                if(5*MiB>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
                return {path:video5Path,extension:'mp4',bytes:5*MiB,sha256:'v5'};
            }
            return {path:audioPath,extension:'m4a',bytes:2*MiB,sha256:'a2'};
        });
        let muxCount=0;
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                muxCount++;
                // First mux overflows 10 MiB by 64 KiB of container overhead; downgraded mux fits cleanly.
                const buf=muxCount===1?Buffer.alloc(10*MiB+64*1024):Buffer.from('downgraded muxed mkv');
                await fs.writeFile(merged,buf);
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(muxCount).toBe(2);
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/720p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio.m4s',2*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s',8*MiB-64*1024],
        ]);
        await expect(fs.stat(video8Path)).rejects.toThrow();
        expect(result.assets).toHaveLength(1);
    });
    it('downgrades both audio and video tracks when high-bitrate audio leaves too little budget for lower-quality video',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const merged=path.join(temporary,'complete.mkv');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-6m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s':{path:'/fixture/1080p.mp4',extension:'mp4',bytes:9*MiB,sha256:'v1080'},
            'https://upos-sz-mirrorcos.bilivideo.com/480p.m4s':{path:'/fixture/480p.mp4',extension:'mp4',bytes:5*MiB,sha256:'v480'},
            'https://upos-sz-estgoss.bilivideo.com/audio-6m.m4s':{path:'/fixture/audio6.m4a',extension:'m4a',bytes:6*MiB,sha256:'a6'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:'/fixture/audio2.m4a',extension:'m4a',bytes:2*MiB,sha256:'a2'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args.includes(merged))await fs.writeFile(merged,'merged 480p+audio2m mkv');
            return 'progress=end\nout_time_us=10000000';
        });
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-6m.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-6m.m4s',10*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s',4*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',6*MiB-1],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s',8*MiB],
        ]);
        expect(result.assets).toHaveLength(1);
    });
    it('preserves MEDIA_SIZE_LIMIT and downgrades video when a trailing audio mirror fails with HTTP 503',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const merged=path.join(temporary,'complete.mkv');
        const oversizedVideoPath=path.join(temporary,'video-1080p.mp4');
        const lowVideoPath=path.join(temporary,'video-480p.mp4');
        const audioPath=path.join(temporary,'audio-m1.m4a');
        await fs.writeFile(oversizedVideoPath,'1080p');
        await fs.writeFile(lowVideoPath,'480p');
        await fs.writeFile(audioPath,'audio');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-m1.m4s',
                alternatives:['https://upos-sz-mirrorhw.bilivideo.com/audio-m2.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s':{path:oversizedVideoPath,extension:'mp4',bytes:9*MiB,sha256:'v1080'},
            'https://upos-sz-mirrorcos.bilivideo.com/480p.m4s':{path:lowVideoPath,extension:'mp4',bytes:5*MiB,sha256:'v480'},
            'https://upos-sz-estgoss.bilivideo.com/audio-m1.m4s':{path:audioPath,extension:'m4a',bytes:2*MiB,sha256:'a1'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url.endsWith('audio-m2.m4s'))
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 503（text/plain），未取得完整媒体'),{status:503});
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxInputs:string[]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                muxInputs.push(...args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i'));
                await fs.writeFile(merged,'merged 480p+audio mkv');
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-m1.m4s',1*MiB],
            ['https://upos-sz-mirrorhw.bilivideo.com/audio-m2.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-m1.m4s',10*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s',8*MiB],
        ]);
        await expect(fs.stat(oversizedVideoPath)).rejects.toThrow();
        expect(muxInputs).toEqual([lowVideoPath,audioPath]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('preserves MEDIA_SIZE_LIMIT during video downgrade when a trailing video mirror fails with HTTP 503 so audio steps down',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const merged=path.join(temporary,'complete.mkv');
        const oversizedVideoPath=path.join(temporary,'video-1080p.mp4');
        const lowVideoPath=path.join(temporary,'video-480p-m1.mp4');
        const highAudioPath=path.join(temporary,'audio-6m.m4a');
        const lowAudioPath=path.join(temporary,'audio-2m.m4a');
        await fs.writeFile(oversizedVideoPath,'1080p');
        await fs.writeFile(lowVideoPath,'480p');
        await fs.writeFile(highAudioPath,'audio-6m');
        await fs.writeFile(lowAudioPath,'audio-2m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',
                alternatives:[
                    'https://upos-sz-mirrorcos.bilivideo.com/480p-m1.m4s',
                    'https://upos-sz-mirrorhw.bilivideo.com/480p-m2.m4s',
                ],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-6m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s':{path:oversizedVideoPath,extension:'mp4',bytes:9*MiB,sha256:'v1080'},
            'https://upos-sz-mirrorcos.bilivideo.com/480p-m1.m4s':{path:lowVideoPath,extension:'mp4',bytes:5*MiB,sha256:'v480'},
            'https://upos-sz-estgoss.bilivideo.com/audio-6m.m4s':{path:highAudioPath,extension:'m4a',bytes:6*MiB,sha256:'a6'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:lowAudioPath,extension:'m4a',bytes:2*MiB,sha256:'a2'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url.endsWith('480p-m2.m4s'))
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 503（text/plain），未取得完整媒体'),{status:503});
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxInputs:string[]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                muxInputs.push(...args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i'));
                await fs.writeFile(merged,'merged 480p+audio2m mkv');
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-6m.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-6m.m4s',10*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p-m1.m4s',4*MiB],
            ['https://upos-sz-mirrorhw.bilivideo.com/480p-m2.m4s',4*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',6*MiB-1],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p-m1.m4s',8*MiB],
        ]);
        await expect(fs.stat(oversizedVideoPath)).rejects.toThrow();
        await expect(fs.stat(highAudioPath)).rejects.toThrow();
        expect(muxInputs).toEqual([lowVideoPath,lowAudioPath]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('triggers Bilibili fallback without video downgrade when all audio mirrors fail with HTTP 503',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const merged=path.join(temporary,'complete.mkv');
        const primaryVideoPath=path.join(temporary,'primary-1080p.mp4');
        const fallbackVideoPath=path.join(temporary,'fallback-480p.mp4');
        const fallbackAudioPath=path.join(temporary,'fallback-audio.m4a');
        await fs.writeFile(primaryVideoPath,'1080p');
        await fs.writeFile(fallbackVideoPath,'fallback-480p');
        await fs.writeFile(fallbackAudioPath,'fallback-audio');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-m1.m4s',
                alternatives:['https://upos-sz-mirrorhw.bilivideo.com/audio-m2.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        mocks.bilibiliPlan.mockResolvedValue({
            video:{url:'https://upos-sz-mirrorcos.bilivideo.com/fallback-480p.m4s',extension:'mp4'},
            audio:{url:'https://upos-sz-estgoss.bilivideo.com/fallback-audio.m4s',extension:'m4a'},
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s':{path:primaryVideoPath,extension:'mp4',bytes:9*MiB,sha256:'p1080'},
            'https://upos-sz-mirrorcos.bilivideo.com/fallback-480p.m4s':{path:fallbackVideoPath,extension:'mp4',bytes:5*MiB,sha256:'f480'},
            'https://upos-sz-estgoss.bilivideo.com/fallback-audio.m4s':{path:fallbackAudioPath,extension:'m4a',bytes:2*MiB,sha256:'fa2'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url.endsWith('audio-m1.m4s')||url.endsWith('audio-m2.m4s'))
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 503（text/plain），未取得完整媒体'),{status:503});
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxInputs:string[]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                muxInputs.push(...args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i'));
                await fs.writeFile(merged,'merged fallback mkv');
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(mocks.bilibiliPlan).toHaveBeenCalledWith(bili.sourceUrl,expect.any(AbortSignal),undefined,{maxBytes:10*MiB});
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-m1.m4s',1*MiB],
            ['https://upos-sz-mirrorhw.bilivideo.com/audio-m2.m4s',1*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/fallback-480p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/fallback-audio.m4s',5*MiB],
        ]);
        await expect(fs.stat(primaryVideoPath)).rejects.toThrow();
        expect(muxInputs).toEqual([fallbackVideoPath,fallbackAudioPath]);
        expect(result.assets).toHaveLength(1);
    });
    it('rejects with HTTP 503 instead of a size-limit error when all audio mirrors return 503',async()=>{
        const MiB=1024*1024;
        const x={...context,sourceUrl:'https://x.com/OpenAIDevs/status/1790807033836707947'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const primaryVideoPath=path.join(temporary,'x-1080p.mp4');
        await fs.writeFile(primaryVideoPath,'1080p');
        mocks.page.mockResolvedValue({url:x.sourceUrl,html:'<title>X 视频</title><main><p>视频说明</p></main>',videos:[{src:'https://video.twimg.com/1080p.mp4',visible:true,playing:false,area:0,identities:[]}]});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://video.twimg.com/1080p.mp4',
                alternatives:['https://video.twimg.com/480p.mp4'],
                extension:'mp4',
            },
            audio:{
                url:'https://video.twimg.com/audio-m1.m4a',
                alternatives:['https://video.twimg.com/audio-m2.m4a'],
                extension:'m4a',
            },
            duration:10,
        });
        mocks.media.mockImplementation(async (url:string)=>{
            if(url.endsWith('1080p.mp4'))return {path:primaryVideoPath,extension:'mp4',bytes:9*MiB,sha256:'v1080'};
            if(url.endsWith('audio-m1.m4a')||url.endsWith('audio-m2.m4a'))
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 503（text/plain），未取得完整媒体'),{status:503});
            throw new Error(`unexpected download ${url}`);
        });
        await expect(
            collect(x,'video',settings,{targetFor:()=> 'twitter',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{}),
        ).rejects.toThrow('HTTP 503');
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://video.twimg.com/1080p.mp4',10*MiB],
            ['https://video.twimg.com/audio-m1.m4a',1*MiB],
            ['https://video.twimg.com/audio-m2.m4a',1*MiB],
        ]);
        await expect(fs.stat(primaryVideoPath)).rejects.toThrow();
    });
    it('downgrades to a smaller audio candidate when muxed container overhead exceeds maxBytes and no smaller video exists',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video8Path=path.join(fixtureDir,'video-8m.mp4');
        const audio2Path=path.join(fixtureDir,'audio-2m.m4a');
        const audio1Path=path.join(fixtureDir,'audio-1m.m4a');
        await fs.writeFile(video8Path,'8m-video');
        await fs.writeFile(audio2Path,'2m-audio');
        await fs.writeFile(audio1Path,'1m-audio');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/8m-video.m4s',
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-2m-m1.m4s',
                alternatives:[
                    'https://upos-sz-mirrorhw.bilivideo.com/audio-2m-m2.m4s',
                    'https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s',
                ],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/8m-video.m4s':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m-m1.m4s':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2m1'},
            'https://upos-sz-mirrorhw.bilivideo.com/audio-2m-m2.m4s':{path:path.join(fixtureDir,'audio-2m-m2.m4a'),extension:'m4a',bytes:2*MiB,sha256:'a2m2'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s':{path:audio1Path,extension:'m4a',bytes:1*MiB,sha256:'a1'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxRuns:string[][]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                const inputs=args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i');
                muxRuns.push(inputs);
                for(const input of inputs)await fs.stat(input);
                if(muxRuns.length===1){
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
                } else {
                    await expect(fs.stat(audio2Path)).rejects.toThrow();
                    await fs.writeFile(merged,'muxed 8m video + 1m audio');
                }
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(muxRuns).toEqual([
            [video8Path,audio2Path],
            [video8Path,audio1Path],
        ]);
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/8m-video.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-2m-m1.m4s',2*MiB],
            ['https://upos-sz-mirrorhw.bilivideo.com/audio-2m-m2.m4s',2*MiB-64*1024],
            ['https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s',2*MiB-64*1024],
        ]);
        await expect(fs.stat(video8Path)).rejects.toThrow();
        await expect(fs.stat(audio2Path)).rejects.toThrow();
        await expect(fs.stat(audio1Path)).rejects.toThrow();
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('falls back to a smaller audio candidate after video step-down still overflows muxed maxBytes',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const videoHighPath=path.join(fixtureDir,'video-8.5m.mp4');
        const videoLowPath=path.join(fixtureDir,'video-8m.mp4');
        const audioHighPath=path.join(fixtureDir,'audio-1.5m.m4a');
        const audioLowPath=path.join(fixtureDir,'audio-1m.m4a');
        await fs.writeFile(videoHighPath,'8.5m');
        await fs.writeFile(videoLowPath,'8m');
        await fs.writeFile(audioHighPath,'1.5m');
        await fs.writeFile(audioLowPath,'1m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/720p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-high.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-low.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/720p.m4s':{path:videoHighPath,extension:'mp4',bytes:8.5*MiB,sha256:'v85'},
            'https://upos-sz-mirrorcos.bilivideo.com/480p.m4s':{path:videoLowPath,extension:'mp4',bytes:8*MiB,sha256:'v80'},
            'https://upos-sz-estgoss.bilivideo.com/audio-high.m4s':{path:audioHighPath,extension:'m4a',bytes:1.5*MiB,sha256:'a15'},
            'https://upos-sz-estgoss.bilivideo.com/audio-low.m4s':{path:audioLowPath,extension:'m4a',bytes:1*MiB,sha256:'a10'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxRuns:string[][]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                const inputs=args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i');
                muxRuns.push(inputs);
                for(const input of inputs)await fs.stat(input);
                if(muxRuns.length<=2){
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
                } else {
                    await expect(fs.stat(videoHighPath)).rejects.toThrow();
                    await expect(fs.stat(audioHighPath)).rejects.toThrow();
                    await fs.writeFile(merged,'muxed 480p + low audio');
                }
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(muxRuns).toEqual([
            [videoHighPath,audioHighPath],
            [videoLowPath,audioHighPath],
            [videoLowPath,audioLowPath],
        ]);
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/720p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-high.m4s',1.5*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/480p.m4s',8.5*MiB-64*1024],
            ['https://upos-sz-estgoss.bilivideo.com/audio-low.m4s',1.5*MiB-1],
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('preserves remaining audio candidates after initial video downgrade so mux overhead can still step down audio',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video9Path=path.join(fixtureDir,'video-9m.mp4');
        const video8Path=path.join(fixtureDir,'video-8m.mp4');
        const audio2Path=path.join(fixtureDir,'audio-2m.m4a');
        const audio15Path=path.join(fixtureDir,'audio-1.5m.m4a');
        await fs.writeFile(video9Path,'9m');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(audio2Path,'2m');
        await fs.writeFile(audio15Path,'1.5m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/720p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-1.5m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s':{path:video9Path,extension:'mp4',bytes:9*MiB,sha256:'v9'},
            'https://upos-sz-mirrorcos.bilivideo.com/720p.m4s':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1.5m.m4s':{path:audio15Path,extension:'m4a',bytes:1.5*MiB,sha256:'a15'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxRuns:string[][]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                const inputs=args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i');
                muxRuns.push(inputs);
                for(const input of inputs)await fs.stat(input);
                if(muxRuns.length===1){
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
                } else {
                    await expect(fs.stat(audio2Path)).rejects.toThrow();
                    await fs.writeFile(merged,'muxed 720p + 1.5m audio');
                }
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(muxRuns).toEqual([
            [video8Path,audio2Path],
            [video8Path,audio15Path],
        ]);
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/1080p.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-1.5m.m4s',1*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',10*MiB],
            ['https://upos-sz-mirrorcos.bilivideo.com/720p.m4s',8*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-1.5m.m4s',2*MiB-64*1024],
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('keeps the downloaded video and steps down audio when remaining video candidates exceed the muxed downgrade budget',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video8Path=path.join(fixtureDir,'video-8m.mp4');
        const videoAltPath=path.join(fixtureDir,'video-7.98m.mp4');
        const audio2Path=path.join(fixtureDir,'audio-2m.m4a');
        const audio1Path=path.join(fixtureDir,'audio-1m.m4a');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(videoAltPath,'7.98m');
        await fs.writeFile(audio2Path,'2m');
        await fs.writeFile(audio1Path,'1m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',
                alternatives:['https://upos-sz-mirrorhw.bilivideo.com/7.98m.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://upos-sz-mirrorhw.bilivideo.com/7.98m.m4s':{path:videoAltPath,extension:'mp4',bytes:8*MiB-16*1024,sha256:'v798'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s':{path:audio1Path,extension:'m4a',bytes:1*MiB,sha256:'a1'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxRuns:string[][]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                const inputs=args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i');
                muxRuns.push(inputs);
                for(const input of inputs)await fs.stat(input);
                if(muxRuns.length===1){
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
                } else {
                    await expect(fs.stat(audio2Path)).rejects.toThrow();
                    await fs.writeFile(merged,'muxed kept 8m video + 1m audio');
                }
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(muxRuns).toEqual([
            [video8Path,audio2Path],
            [video8Path,audio1Path],
        ]);
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',2*MiB],
            ['https://upos-sz-mirrorhw.bilivideo.com/7.98m.m4s',8*MiB-64*1024],
            ['https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s',2*MiB-64*1024],
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('downgrades both audio and video when neither track alone absorbs muxed container overhead',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video95Path=path.join(fixtureDir,'video-9.5m.mp4');
        const video92Path=path.join(fixtureDir,'video-9.2m.mp4');
        const audio05Path=path.join(fixtureDir,'audio-0.5m.m4a');
        const audio02Path=path.join(fixtureDir,'audio-0.2m.m4a');
        await fs.writeFile(video95Path,'9.5m');
        await fs.writeFile(video92Path,'9.2m');
        await fs.writeFile(audio05Path,'0.5m');
        await fs.writeFile(audio02Path,'0.2m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/9.5m.m4s',
                alternatives:['https://upos-sz-mirrorcos.bilivideo.com/9.2m.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-0.5m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-0.2m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/9.5m.m4s':{path:video95Path,extension:'mp4',bytes:Math.round(9.5*MiB),sha256:'v95'},
            'https://upos-sz-mirrorcos.bilivideo.com/9.2m.m4s':{path:video92Path,extension:'mp4',bytes:Math.round(9.2*MiB),sha256:'v92'},
            'https://upos-sz-estgoss.bilivideo.com/audio-0.5m.m4s':{path:audio05Path,extension:'m4a',bytes:Math.round(0.5*MiB),sha256:'a05'},
            'https://upos-sz-estgoss.bilivideo.com/audio-0.2m.m4s':{path:audio02Path,extension:'m4a',bytes:Math.round(0.2*MiB),sha256:'a02'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxRuns:string[][]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                const inputs=args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i');
                muxRuns.push(inputs);
                for(const input of inputs)await fs.stat(input);
                if(muxRuns.length===1){
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+400*1024));
                } else {
                    await expect(fs.stat(video95Path)).rejects.toThrow();
                    await expect(fs.stat(audio05Path)).rejects.toThrow();
                    await fs.writeFile(merged,'muxed 9.2m + 0.2m');
                }
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(muxRuns).toEqual([
            [video95Path,audio05Path],
            [video92Path,audio02Path],
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('cleans up temp files and throws a mux size-limit error when both video and audio candidates are exhausted',async()=>{
        const MiB=1024*1024;
        const x={...context,sourceUrl:'https://x.com/OpenAIDevs/status/1790807033836707947'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video8Path=path.join(fixtureDir,'x-8m.mp4');
        const audio2Path=path.join(fixtureDir,'x-audio-2m.m4a');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(audio2Path,'2m');
        mocks.page.mockResolvedValue({url:x.sourceUrl,html:'<title>X 视频</title><main><p>视频说明</p></main>',videos:[{src:'https://video.twimg.com/8m.mp4',visible:true,playing:false,area:0,identities:[]}]});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://video.twimg.com/8m.mp4',
                alternatives:['https://video.twimg.com/8m-mirror.mp4'],
                extension:'mp4',
            },
            audio:{
                url:'https://video.twimg.com/audio-2m.m4a',
                alternatives:['https://video.twimg.com/audio-2m-mirror.m4a'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://video.twimg.com/8m.mp4':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://video.twimg.com/8m-mirror.mp4':{path:path.join(fixtureDir,'x-8m-mirror.mp4'),extension:'mp4',bytes:8*MiB,sha256:'v8m'},
            'https://video.twimg.com/audio-2m.m4a':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2'},
            'https://video.twimg.com/audio-2m-mirror.m4a':{path:path.join(fixtureDir,'x-audio-2m-mirror.m4a'),extension:'m4a',bytes:2*MiB,sha256:'a2m'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged)
                await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        await expect(
            collect(x,'video',settings,{targetFor:()=> 'twitter',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{}),
        ).rejects.toThrow('合并后视频超过大小上限');
        await expect(fs.stat(video8Path)).rejects.toThrow();
        await expect(fs.stat(audio2Path)).rejects.toThrow();
        await expect(fs.stat(merged)).rejects.toThrow();
    });
    it('keeps the downloaded video and falls back to a smaller audio track when backup video quality returns HTTP 503',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video8Path=path.join(fixtureDir,'video-8m.mp4');
        const audio2Path=path.join(fixtureDir,'audio-2m.m4a');
        const audio1Path=path.join(fixtureDir,'audio-1m.m4a');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(audio2Path,'2m');
        await fs.writeFile(audio1Path,'1m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',
                alternatives:['https://upos-sz-mirrorhw.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s':{path:audio1Path,extension:'m4a',bytes:1*MiB,sha256:'a1'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url==='https://upos-sz-mirrorhw.bilivideo.com/480p.m4s')
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 503（text/plain; charset=UTF-8），未取得完整媒体'),{status:503});
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxRuns:string[][]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                const inputs=args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i');
                muxRuns.push(inputs);
                for(const input of inputs)await fs.stat(input);
                if(muxRuns.length===1){
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
                } else {
                    await expect(fs.stat(audio2Path)).rejects.toThrow();
                    await fs.writeFile(merged,'muxed kept 8m video + 1m audio');
                }
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(muxRuns).toEqual([
            [video8Path,audio2Path],
            [video8Path,audio1Path],
        ]);
        expect(mocks.media.mock.calls.map(c=>[c[0],(c[5] as {maxBytes:number}).maxBytes])).toEqual([
            ['https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',10*MiB],
            ['https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',2*MiB],
            ['https://upos-sz-mirrorhw.bilivideo.com/480p.m4s',8*MiB-64*1024],
            ['https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s',2*MiB-64*1024],
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
        await expect(fs.stat(video8Path)).rejects.toThrow();
        await expect(fs.stat(audio1Path)).rejects.toThrow();
    });
    it('continues multi-step audio fallback after a video downgrade HTTP 503 without retrying the failed video candidate',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video8Path=path.join(fixtureDir,'video-8m.mp4');
        const audio2Path=path.join(fixtureDir,'audio-2m.m4a');
        const audio198Path=path.join(fixtureDir,'audio-1.98m.m4a');
        const audio19Path=path.join(fixtureDir,'audio-1.9m.m4a');
        const audio1Path=path.join(fixtureDir,'audio-1m.m4a');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(audio2Path,'2m');
        await fs.writeFile(audio198Path,'1.98m');
        await fs.writeFile(audio19Path,'1.9m');
        await fs.writeFile(audio1Path,'1m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',
                alternatives:['https://upos-sz-mirrorhw.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
                alternatives:[
                    'https://upos-sz-estgoss.bilivideo.com/audio-1.98m.m4s',
                    'https://upos-sz-estgoss.bilivideo.com/audio-1.9m.m4s',
                    'https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s',
                ],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1.98m.m4s':{path:audio198Path,extension:'m4a',bytes:2*MiB-16*1024,sha256:'a198'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1.9m.m4s':{path:audio19Path,extension:'m4a',bytes:Math.round(1.9*MiB),sha256:'a19'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s':{path:audio1Path,extension:'m4a',bytes:1*MiB,sha256:'a1'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url==='https://upos-sz-mirrorhw.bilivideo.com/480p.m4s')
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 503（text/plain; charset=UTF-8），未取得完整媒体'),{status:503});
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxRuns:string[][]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                const inputs=args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i');
                muxRuns.push(inputs);
                for(const input of inputs)await fs.stat(input);
                if(muxRuns.length===1){
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
                } else if(muxRuns.length===2){
                    await expect(fs.stat(audio2Path)).rejects.toThrow();
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+16*1024));
                } else {
                    await expect(fs.stat(audio19Path)).rejects.toThrow();
                    await fs.writeFile(merged,'muxed kept 8m video + 1m audio after multi-step fallback');
                }
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(muxRuns).toEqual([
            [video8Path,audio2Path],
            [video8Path,audio19Path],
            [video8Path,audio1Path],
        ]);
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
            'https://upos-sz-mirrorhw.bilivideo.com/480p.m4s',
            'https://upos-sz-estgoss.bilivideo.com/audio-1.98m.m4s',
            'https://upos-sz-estgoss.bilivideo.com/audio-1.9m.m4s',
            'https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s',
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
        await expect(fs.stat(video8Path)).rejects.toThrow();
        await expect(fs.stat(audio1Path)).rejects.toThrow();
    });
    it('cleans up temp files and recovers via Bilibili fallback when video downgrade returns HTTP 503 and remaining audio candidates also exceed the budget',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video8Path=path.join(fixtureDir,'video-8m.mp4');
        const audio2Path=path.join(fixtureDir,'audio-2m.m4a');
        const audio198Path=path.join(fixtureDir,'audio-1.98m.m4a');
        const backupVideoPath=path.join(fixtureDir,'backup-6m.mp4');
        const backupAudioPath=path.join(fixtureDir,'backup-2m.m4a');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(audio2Path,'2m');
        await fs.writeFile(audio198Path,'1.98m');
        await fs.writeFile(backupVideoPath,'6m');
        await fs.writeFile(backupAudioPath,'2m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',
                alternatives:['https://upos-sz-mirrorhw.bilivideo.com/480p-primary.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-1.98m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        mocks.bilibiliPlan.mockImplementation(async ()=>{
            await expect(fs.stat(video8Path)).rejects.toThrow();
            await expect(fs.stat(audio2Path)).rejects.toThrow();
            await expect(fs.stat(merged)).rejects.toThrow();
            return {
                video:{url:'https://upos-sz-mirrorcos.bilivideo.com/480p-backup.m4s',extension:'mp4'},
                audio:{url:'https://upos-sz-estgoss.bilivideo.com/audio-2m-backup.m4s',extension:'m4a'},
                duration:10,
            };
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1.98m.m4s':{path:audio198Path,extension:'m4a',bytes:2*MiB-16*1024,sha256:'a198'},
            'https://upos-sz-mirrorcos.bilivideo.com/480p-backup.m4s':{path:backupVideoPath,extension:'mp4',bytes:6*MiB,sha256:'vb6'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m-backup.m4s':{path:backupAudioPath,extension:'m4a',bytes:2*MiB,sha256:'ab2'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url==='https://upos-sz-mirrorhw.bilivideo.com/480p-primary.m4s')
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 503（text/plain; charset=UTF-8），未取得完整媒体'),{status:503});
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxRuns:string[][]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                const inputs=args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i');
                muxRuns.push(inputs);
                for(const input of inputs)await fs.stat(input);
                if(muxRuns.length===1){
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
                } else {
                    await fs.writeFile(merged,'muxed backup 6m video + 2m audio');
                }
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(mocks.bilibiliPlan).toHaveBeenCalledTimes(1);
        expect(muxRuns).toEqual([
            [video8Path,audio2Path],
            [backupVideoPath,backupAudioPath],
        ]);
        expect(result.assets).toHaveLength(1);
        await expect(fs.stat(backupVideoPath)).rejects.toThrow();
        await expect(fs.stat(backupAudioPath)).rejects.toThrow();
    });
    it('surfaces the deferred HTTP 503 video downgrade error instead of a generic size-limit error when remaining audio tracks also exceed the budget',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video8Path=path.join(fixtureDir,'video-8m.mp4');
        const audio2Path=path.join(fixtureDir,'audio-2m.m4a');
        const audio198Path=path.join(fixtureDir,'audio-1.98m.m4a');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(audio2Path,'2m');
        await fs.writeFile(audio198Path,'1.98m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',
                alternatives:['https://upos-sz-mirrorhw.bilivideo.com/480p-primary.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-1.98m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        mocks.bilibiliPlan.mockResolvedValue({
            video:{url:'https://upos-sz-mirrorcos.bilivideo.com/480p-backup.m4s',extension:'mp4'},
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1.98m.m4s':{path:audio198Path,extension:'m4a',bytes:2*MiB-16*1024,sha256:'a198'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url==='https://upos-sz-mirrorhw.bilivideo.com/480p-primary.m4s')
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 503（text/plain; charset=UTF-8），未取得完整媒体'),{status:503});
            if(url==='https://upos-sz-mirrorcos.bilivideo.com/480p-backup.m4s')
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 502（text/plain），未取得完整媒体'),{status:502});
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged)
                await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        let failure:unknown;
        try {
            await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        } catch (error) {
            failure=error;
        }
        expect(failure).toBeInstanceOf(Error);
        const message=(failure as Error).message;
        expect(message).toContain('主节点失败：原站媒体返回 HTTP 503');
        expect(message).toContain('upos-sz-mirrorhw.bilivideo.com:503');
        expect(message).not.toContain('合并后视频超过大小上限');
        await expect(fs.stat(video8Path)).rejects.toThrow();
        await expect(fs.stat(audio2Path)).rejects.toThrow();
        await expect(fs.stat(merged)).rejects.toThrow();
    });
    it('aborts immediately during video downgrade without trying smaller audio candidates and cleans up temp files',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1Layaz2EiC/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video8Path=path.join(fixtureDir,'video-8m.mp4');
        const audio2Path=path.join(fixtureDir,'audio-2m.m4a');
        const audio1Path=path.join(fixtureDir,'audio-1m.m4a');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(audio2Path,'2m');
        await fs.writeFile(audio1Path,'1m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',
                alternatives:['https://upos-sz-mirrorhw.bilivideo.com/480p.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const controller=new AbortController();
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s':{path:audio1Path,extension:'m4a',bytes:1*MiB,sha256:'a1'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url==='https://upos-sz-mirrorhw.bilivideo.com/480p.m4s'){
                const abortError=new Error('user aborted');
                controller.abort(abortError);
                throw abortError;
            }
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged)
                await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        await expect(
            collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,controller.signal,()=>{}),
        ).rejects.toThrow('user aborted');
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
            'https://upos-sz-mirrorhw.bilivideo.com/480p.m4s',
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        await expect(fs.stat(video8Path)).rejects.toThrow();
        await expect(fs.stat(audio2Path)).rejects.toThrow();
        await expect(fs.stat(merged)).rejects.toThrow();
    });
    it('summarizes sanitized candidate hosts and HTTP statuses across primary and Bilibili fallback failures without leaking signed URLs',async()=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1TiCQzQEq7/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:50*1024*1024});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/v1.m4s?e=123&token=SECRET_PRIMARY_1',
                alternatives:[
                    'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/v2.m4s?e=123&token=SECRET_PRIMARY_2',
                    'https://upos-hz-mirrorakam.akamaized.net/upgcxcode/v3.m4s?e=123&token=SECRET_PRIMARY_3',
                ],
                extension:'mp4',
            },
            duration:10,
        });
        mocks.bilibiliPlan.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/f1.m4s?e=456&token=SECRET_FALLBACK_1',
                alternatives:[
                    'https://upos-hz-mirrorakam.akamaized.net/upgcxcode/f2.m4s?e=456&token=SECRET_FALLBACK_2',
                ],
                extension:'mp4',
            },
            duration:10,
        });
        mocks.media.mockImplementation(async (url:string)=>{
            if(url.includes('mirrorcosov'))
                throw Object.assign(new MediaCandidateUnavailable('原站媒体返回 HTTP 567（text/html; charset=UTF-8），未取得完整媒体'),{status:567});
            throw Object.assign(new Error('原站媒体返回 HTTP 403（text/html），未取得完整媒体'),{status:403});
        });
        let failure:unknown;
        try {
            await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        } catch (error) {
            failure=error;
        }
        expect(failure).toBeInstanceOf(Error);
        const message=(failure as Error).message;
        expect((failure as {status?:number}).status).toBe(403);
        expect(message).toContain('共尝试 2 个节点：upos-sz-mirrorcosov.bilivideo.com:567，upos-hz-mirrorakam.akamaized.net:403');
        expect(message).toContain('主节点失败：');
        expect(message).toContain('共尝试 3 个节点：upos-sz-mirrorcosov.bilivideo.com:567×2，upos-hz-mirrorakam.akamaized.net:403');
        expect(message).not.toMatch(/SECRET_|upgcxcode|https?:\/\//);
    });
    it('continues to the next Bilibili mirror when mirror 1 rejects HTTP 206 missing Content-Range',async()=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1TiCQzQEq7/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:50*1024*1024});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/broken-206.m4s',
                alternatives:['https://upos-hz-mirrorakam.akamaized.net/upgcxcode/valid.m4s'],
                extension:'mp4',
            },
            duration:10,
        });
        mocks.media
            .mockRejectedValueOnce(new MediaCandidateUnavailable('原站媒体分片范围不正确','INVALID_RANGE'))
            .mockResolvedValueOnce({path:'/fixture/valid.mp4',extension:'mp4',bytes:100,sha256:'v'});
        mocks.runTool.mockResolvedValue('progress=end\nout_time_us=10000000');
        const material=store();
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/broken-206.m4s',
            'https://upos-hz-mirrorakam.akamaized.net/upgcxcode/valid.m4s',
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it.each([
        ['mismatched Content-Length','原站媒体分片长度不正确','INVALID_RANGE'],
        ['mismatched Content-Range total','原站媒体分片总长度不一致','INVALID_RANGE'],
        ['ETag mismatch','原站媒体分片版本不一致','INVALID_RANGE'],
    ] as const)('falls back to the next Bilibili mirror when mirror 1 fails protocol validation (%s)',async(_label,message,code)=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1TiCQzQEq7/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:50*1024*1024});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/bad-range.m4s',
                alternatives:['https://upos-hz-mirrorakam.akamaized.net/upgcxcode/good.m4s'],
                extension:'mp4',
            },
            duration:10,
        });
        mocks.media
            .mockRejectedValueOnce(new MediaCandidateUnavailable(message,code))
            .mockResolvedValueOnce({path:'/fixture/good.mp4',extension:'mp4',bytes:120,sha256:'vg'});
        mocks.runTool.mockResolvedValue('progress=end\nout_time_us=10000000');
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/bad-range.m4s',
            'https://upos-hz-mirrorakam.akamaized.net/upgcxcode/good.m4s',
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
    it('recovers via Bilibili backup plan when all primary mirrors fail with HTTP 206 missing Content-Range',async()=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1TiCQzQEq7/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:50*1024*1024});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/p1.m4s',
                alternatives:['https://upos-hz-mirrorakam.akamaized.net/upgcxcode/p2.m4s'],
                extension:'mp4',
            },
            duration:10,
        });
        mocks.bilibiliPlan.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/backup.m4s',
                extension:'mp4',
            },
            duration:10,
        });
        mocks.media
            .mockRejectedValueOnce(new MediaCandidateUnavailable('原站媒体分片范围不正确','INVALID_RANGE'))
            .mockRejectedValueOnce(new MediaCandidateUnavailable('原站媒体分片范围不正确','INVALID_RANGE'))
            .mockResolvedValueOnce({path:'/fixture/backup.mp4',extension:'mp4',bytes:100,sha256:'vb'});
        mocks.runTool.mockResolvedValue('progress=end\nout_time_us=10000000');
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        expect(mocks.bilibiliPlan).toHaveBeenCalledTimes(1);
        expect(mocks.media.mock.calls.map(c=>c[0])).toEqual([
            'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/p1.m4s',
            'https://upos-hz-mirrorakam.akamaized.net/upgcxcode/p2.m4s',
            'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/backup.m4s',
        ]);
        expect(result.assets).toHaveLength(1);
    });
    it('summarizes INVALID_RANGE across all primary and backup mirrors when every mirror returns HTTP 206 without Content-Range',async()=>{
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1TiCQzQEq7/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:50*1024*1024});
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/p1.m4s?token=SECRET_P1',
                alternatives:['https://upos-hz-mirrorakam.akamaized.net/upgcxcode/p2.m4s?token=SECRET_P2'],
                extension:'mp4',
            },
            duration:10,
        });
        mocks.bilibiliPlan.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/b1.m4s?token=SECRET_B1',
                alternatives:['https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/b2.m4s?token=SECRET_B2'],
                extension:'mp4',
            },
            duration:10,
        });
        mocks.media.mockRejectedValue(new MediaCandidateUnavailable('原站媒体分片范围不正确','INVALID_RANGE'));
        let failure:unknown;
        try {
            await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,store(),new AbortController().signal,()=>{});
        } catch (error) {
            failure=error;
        }
        expect(failure).toBeInstanceOf(MediaCandidateUnavailable);
        expect((failure as MediaCandidateUnavailable).code).toBe('INVALID_RANGE');
        const message=(failure as Error).message;
        expect(message).toContain('共尝试 2 个节点：upos-sz-mirrorcos.bilivideo.com:INVALID_RANGE，upos-sz-mirrorhw.bilivideo.com:INVALID_RANGE');
        expect(message).toContain('主节点失败：原站媒体分片范围不正确（共尝试 2 个节点：upos-sz-mirrorcosov.bilivideo.com:INVALID_RANGE，upos-hz-mirrorakam.akamaized.net:INVALID_RANGE）');
        expect(message).not.toMatch(/SECRET_|upgcxcode|https?:\/\//);
    });
    it('falls back to a smaller audio track when mux downgrade video mirror fails with INVALID_RANGE',async()=>{
        const MiB=1024*1024;
        const bili={...context,sourceUrl:'https://www.bilibili.com/video/BV1TiCQzQEq7/'};
        const settings=normalizeSettings({ffmpeg:'/usr/bin/ffmpeg',maxBytes:10*MiB});
        const cacheDir=path.join(temporary,'cache');
        const fixtureDir=path.join(temporary,'fixtures');
        await fs.mkdir(cacheDir,{recursive:true});
        await fs.mkdir(fixtureDir,{recursive:true});
        const merged=path.join(cacheDir,'complete.mkv');
        const video8Path=path.join(fixtureDir,'video-8m.mp4');
        const audio2Path=path.join(fixtureDir,'audio-2m.m4a');
        const audio1Path=path.join(fixtureDir,'audio-1m.m4a');
        await fs.writeFile(video8Path,'8m');
        await fs.writeFile(audio2Path,'2m');
        await fs.writeFile(audio1Path,'1m');
        mocks.discover.mockResolvedValue({
            video:{
                url:'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s',
                alternatives:['https://upos-sz-mirrorcosov.bilivideo.com/480p-bad-206.m4s'],
                extension:'mp4',
            },
            audio:{
                url:'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
                alternatives:['https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s'],
                extension:'m4a',
            },
            duration:10,
        });
        const sizes:Record<string,{path:string;extension:string;bytes:number;sha256:string}>={
            'https://upos-sz-mirrorcos.bilivideo.com/8m.m4s':{path:video8Path,extension:'mp4',bytes:8*MiB,sha256:'v8'},
            'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s':{path:audio2Path,extension:'m4a',bytes:2*MiB,sha256:'a2'},
            'https://upos-sz-estgoss.bilivideo.com/audio-1m.m4s':{path:audio1Path,extension:'m4a',bytes:1*MiB,sha256:'a1'},
        };
        mocks.media.mockImplementation(async (url:string,_sig:AbortSignal,_ref:string,_dir:string,_prog:unknown,opts:{maxBytes:number})=>{
            if(url==='https://upos-sz-mirrorcosov.bilivideo.com/480p-bad-206.m4s')
                throw new MediaCandidateUnavailable('原站媒体分片范围不正确','INVALID_RANGE');
            const entry=sizes[url];
            if(!entry)throw new Error(`unexpected url ${url}`);
            if(entry.bytes>opts.maxBytes)throw new MediaCandidateUnavailable('站点媒体超过本次下载大小限制','MEDIA_SIZE_LIMIT');
            return entry;
        });
        const muxRuns:string[][]=[];
        mocks.runTool.mockImplementation(async (_exe:string,args:string[])=>{
            if(args[args.length-1]===merged){
                const inputs=args.filter((_value,idx)=>idx>0&&args[idx-1]==='-i');
                muxRuns.push(inputs);
                for(const input of inputs)await fs.stat(input);
                if(muxRuns.length===1){
                    await fs.writeFile(merged,Buffer.alloc(10*MiB+64*1024));
                } else {
                    await expect(fs.stat(audio2Path)).rejects.toThrow();
                    await fs.writeFile(merged,'muxed kept 8m video + 1m audio');
                }
            }
            return 'progress=end\nout_time_us=10000000';
        });
        const material={...store(),cache:vi.fn(async()=>cacheDir)} as unknown as MaterialStore;
        const result=await collect(bili,'video',settings,{targetFor:()=> 'bilibili',authorizedCookies:vi.fn(async()=>[])} as never,material,new AbortController().signal,()=>{});
        expect(muxRuns).toEqual([
            [video8Path,audio2Path],
            [video8Path,audio1Path],
        ]);
        expect(mocks.bilibiliPlan).not.toHaveBeenCalled();
        expect(result.assets).toHaveLength(1);
    });
});

it('routes Taobao through the local product adapter and turns challenges into paused authorization errors',async()=>{
  const product={...context,sourceUrl:'https://item.taobao.com/item.htm?id=123'};
  mocks.page.mockResolvedValue({url:product.sourceUrl,html:'<h1>键盘</h1><div id="description">商品介绍<img src="https://img.alicdn.com/a.jpg"></div>',videos:[]});
  const result=await resolveSource(product,{} as never,new AbortController().signal);
  expect(result.content.markdown).toContain('商品介绍');
  expect(mocks.publicSource).not.toHaveBeenCalled();
  mocks.page.mockResolvedValue({url:product.sourceUrl,html:'<title>安全验证</title><div class="nc-container">拖动滑块</div>',videos:[]});
  await expect(resolveSource(product,{} as never,new AbortController().signal)).rejects.toBeInstanceOf(AuthorizationRequired);
});

it.each(['video','comments','subtitles'] as const)('never invokes media or comment collection for Taobao %s',async feature=>{
  const product={...context,sourceUrl:'https://detail.tmall.com/item.htm?id=123'};
  await expect(collect(product,feature,normalizeSettings({}),{} as never,store(),new AbortController().signal,()=>{})).resolves.toEqual({properties:{},assets:[],body:''});
  expect(mocks.page).not.toHaveBeenCalled();expect(mocks.discover).not.toHaveBeenCalled();
});
