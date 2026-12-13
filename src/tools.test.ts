import { describe, expect, it } from 'vitest';
import { parseNetscapeCookies, parseVideoPlan } from './tools';

describe('browser cookie bridge', () => {
  it('parses private Netscape cookies without exposing values in derived fields', () => {
    const rows = parseNetscapeCookies([
      '# Netscape HTTP Cookie File',
      '.youtube.com\tTRUE\t/\tTRUE\t1799999999\tSID\tsecret-value',
      'accounts.google.com\tFALSE\t/\tTRUE\t0\tHSID\tsecond-value',
      '.evil.example\tTRUE\t/\tFALSE\t0\tbad\tline;with-semicolon',
    ].join('\n'));
    expect(rows).toEqual([
      expect.objectContaining({ domain: '.youtube.com', name: 'SID', value: 'secret-value', secure: true }),
      expect.objectContaining({ domain: 'accounts.google.com', name: 'HSID', value: 'second-value' }),
    ]);
    expect(rows).toHaveLength(2);
  });
});
describe('video plan parsing', () => {
  it('accepts a signed MP4 when a site omits codec metadata', () => {
    const plan = parseVideoPlan(JSON.stringify({
      id: '1790807033836707947',
      webpage_url: 'https://x.com/OpenAIDevs/status/1790807033836707947',
      format_id:'http',ext:'mp4',url:'https://video.twimg.com/tweet_video/example.mp4',vcodec:null,acodec:null,
    }), 'https://x.com/OpenAIDevs/status/1790807033836707947');
    expect(plan.video).toMatchObject({extension:'mp4',url:'https://video.twimg.com/tweet_video/example.mp4'});
    expect(plan.audio).toBeUndefined();
  });
  it('promotes non-PCDN Bilibili mirrors and keeps alternate formats as fallback candidates', () => {
    const pcdnVideo = {
      format_id: '100026', ext: 'mp4', protocol: 'https', vcodec: 'av01', acodec: 'none', height: 1080, tbr: 1500,
      url: 'https://xy12.mcdn.bilivideo.cn/video-1080.m4s',
    };
    const uposVideo = {
      format_id: '30080', ext: 'mp4', protocol: 'https', vcodec: 'avc1', acodec: 'none', height: 1080, tbr: 1400,
      url: 'https://upos-sz-estgoss.bilivideo.com/video-1080.m4s',
    };
    const uposVideo720 = {
      format_id: '30064', ext: 'mp4', protocol: 'https', vcodec: 'avc1', acodec: 'none', height: 720, tbr: 900,
      url: 'https://upos-sz-mirrorcos.bilivideo.com/video-720.m4s',
    };
    const pcdnAudio = {
      format_id: '30280', ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'mp4a.40.2', abr: 158,
      url: 'https://xy12.mcdn.bilivideo.cn/audio-high.m4s',
    };
    const uposAudio = {
      format_id: '30232', ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'mp4a.40.2', abr: 91,
      url: 'https://upos-sz-estgoss.bilivideo.com/audio-mid.m4s',
    };
    const plan = parseVideoPlan(JSON.stringify({
      id: 'BV1Layaz2EiC',
      webpage_url: 'https://www.bilibili.com/video/BV1Layaz2EiC/',
      duration: 271,
      requested_formats: [pcdnVideo, pcdnAudio],
      formats: [pcdnVideo, uposVideo, uposVideo720, pcdnAudio, uposAudio],
    }), 'https://www.bilibili.com/video/BV1Layaz2EiC/');
    expect(plan.video.url).toBe('https://upos-sz-estgoss.bilivideo.com/video-1080.m4s');
    expect(plan.video.alternatives).toEqual([
      'https://upos-sz-mirrorcos.bilivideo.com/video-720.m4s',
      'https://xy12.mcdn.bilivideo.cn/video-1080.m4s',
    ]);
    expect(plan.audio?.url).toBe('https://upos-sz-estgoss.bilivideo.com/audio-mid.m4s');
    expect(plan.audio?.alternatives).toEqual([
      'https://xy12.mcdn.bilivideo.cn/audio-high.m4s',
    ]);
  });
});
