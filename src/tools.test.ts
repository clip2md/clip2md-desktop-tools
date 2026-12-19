import { describe, expect, it } from 'vitest';
import { parseNetscapeCookies, parseVideoPlan } from './tools';

describe('browser cookie bridge', () => {
  it('parses private Netscape cookies without exposing values in derived fields', () => {
    const rows = parseNetscapeCookies([
      '# Netscape HTTP Cookie File',
      '.youtube.com\tTRUE\t/\tTRUE\t1799999999\tSID\tsecret-value',
      'accounts.google.com\tFALSE\t/\tTRUE\t0\tHSID\tsecond-value',
      '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1799999999\t__Secure-1PSID\thttponly-value',
      '#HttpOnly_.x.com\tTRUE\t/\tTRUE\t1799999999\tauth_token\tx-token',
      '.evil.example\tTRUE\t/\tFALSE\t0\tbad\tline;with-semicolon',
    ].join('\n'));
    expect(rows).toEqual([
      expect.objectContaining({ domain: '.youtube.com', name: 'SID', value: 'secret-value', secure: true }),
      expect.objectContaining({ domain: 'accounts.google.com', name: 'HSID', value: 'second-value' }),
      expect.objectContaining({ domain: '.youtube.com', name: '__Secure-1PSID', value: 'httponly-value', secure: true, httpOnly: true }),
      expect.objectContaining({ domain: '.x.com', name: 'auth_token', value: 'x-token', secure: true, httpOnly: true }),
    ]);
    expect(rows).toHaveLength(4);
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
  it('prefers fitting video+audio formats under maxBytes and preserves lower resolution tiers', () => {
    const MiB = 1024 * 1024;
    const formats1080 = Array.from({ length: 8 }, (_, idx) => ({
      format_id: `3008${idx}`,
      ext: 'mp4',
      protocol: 'https',
      vcodec: 'avc1',
      acodec: 'none',
      height: 1080,
      filesize: 9 * MiB,
      url: `https://upos-sz-mirrorcos.bilivideo.com/1080-${idx}.m4s`,
    }));
    const video480 = {
      format_id: '30032',
      ext: 'mp4',
      protocol: 'https',
      vcodec: 'avc1',
      acodec: 'none',
      height: 480,
      filesize: 5 * MiB,
      url: 'https://upos-sz-mirrorcos.bilivideo.com/480.m4s',
    };
    const audio2m = {
      format_id: '30280',
      ext: 'm4a',
      protocol: 'https',
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      abr: 128,
      filesize: 2 * MiB,
      url: 'https://upos-sz-estgoss.bilivideo.com/audio-2m.m4s',
    };
    const raw = JSON.stringify({
      id: 'BV1Layaz2EiC',
      webpage_url: 'https://www.bilibili.com/video/BV1Layaz2EiC/',
      duration: 60,
      requested_formats: [formats1080[0], audio2m],
      formats: [...formats1080, video480, audio2m],
    });
    const budgeted = parseVideoPlan(raw, 'https://www.bilibili.com/video/BV1Layaz2EiC/', {
      maxBytes: 10 * MiB,
    });
    expect(budgeted.video.url).toBe(video480.url);
    expect(budgeted.video.expectedBytes).toBe(5 * MiB);
    expect(budgeted.audio?.url).toBe(audio2m.url);

    const unbudgeted = parseVideoPlan(raw, 'https://www.bilibili.com/video/BV1Layaz2EiC/');
    expect(unbudgeted.video.url).toBe(formats1080[0].url);
    expect(unbudgeted.video.alternatives).toContain(video480.url);
  });
});
