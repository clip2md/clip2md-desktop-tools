// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    toggles: [] as Array<{ el: HTMLElement; name: string; value: boolean; disabled: boolean; change?: (value: boolean) => Promise<void> }>,
    readAccountProfile: vi.fn(),
}));

vi.mock('obsidian', async importOriginal => {
    const original = await importOriginal<Record<string, unknown>>();
    return {
        ...original,
        Notice: vi.fn(),
        Setting: class {
            settingEl: HTMLElement;
            private name = '';
            constructor(parent: HTMLElement) {
                this.settingEl = document.createElement('div');
                parent.appendChild(this.settingEl);
            }
            setName(value: string) { this.name = value; this.settingEl.dataset.settingName = value; this.settingEl.textContent = value; return this; }
            setDesc(value: string) { const el = document.createElement('small'); el.textContent = value; this.settingEl.appendChild(el); return this; }
            addToggle(fn: (toggle: unknown) => void) {
                const row = { el: this.settingEl, name: this.name, value: false, disabled: false, change: undefined as ((v: boolean) => Promise<void>) | undefined };
                mocks.toggles.push(row);
                const toggle = {
                    setValue: (value: boolean) => {
                        const changed = row.value !== value;
                        row.value = value;
                        if (changed) void row.change?.(value);
                        return toggle;
                    },
                    setDisabled: (value: boolean) => { row.disabled = value; return toggle; },
                    onChange: (handler: (v: boolean) => Promise<void>) => { row.change = handler; return toggle; },
                };
                fn(toggle);
                return this;
            }
            addButton(fn: (button: unknown) => void) {
                const buttonEl = document.createElement('button');
                this.settingEl.appendChild(buttonEl);
                const button = {
                    buttonEl,
                    setButtonText: (text: string) => { buttonEl.textContent = text; return button; },
                    setDisabled: (value: boolean) => { buttonEl.disabled = value; return button; },
                    onClick: (action: () => void) => { buttonEl.onclick = action; return button; },
                };
                fn(button);
                return this;
            }
            addExtraButton(fn: (button: unknown) => void) {
                const buttonEl = document.createElement('button');
                this.settingEl.appendChild(buttonEl);
                const button = {
                    setIcon: () => button,
                    setTooltip: () => button,
                    onClick: (action: () => void) => { buttonEl.onclick = action; return button; },
                };
                fn(button);
                return this;
            }
            addText(fn: (text: unknown) => void) {
                const inputEl = document.createElement('input');
                this.settingEl.appendChild(inputEl);
                const text = {
                    inputEl,
                    setPlaceholder: (value: string) => { inputEl.placeholder = value; return text; },
                    setValue: (value: string) => { inputEl.value = value; return text; },
                    onChange: (handler: (value: string) => void) => { inputEl.addEventListener('input', () => handler(inputEl.value)); return text; },
                };
                fn(text);
                return this;
            }
        },
    };
});

vi.mock('./account-profile', async importOriginal => {
    const original = await importOriginal<typeof import('./account-profile')>();
    return {
        ...original,
        readAccountProfile: mocks.readAccountProfile,
    };
});

import DesktopTools from './main';
import { normalizeSettings } from './config';

function patchObsidianDom() {
    Object.assign(HTMLElement.prototype, {
        empty(this: HTMLElement) { this.replaceChildren(); },
        createDiv(this: HTMLElement, options?: { cls?: string; attr?: Record<string, string> }) {
            const el = document.createElement('div');
            if (options?.cls) el.className = options.cls;
            for (const [key, value] of Object.entries(options?.attr || {})) el.setAttribute(key, value);
            this.appendChild(el);
            return el;
        },
        createSpan(this: HTMLElement, options?: { text?: string; cls?: string }) {
            const el = document.createElement('span');
            if (options?.cls) el.className = options.cls;
            if (options?.text) el.textContent = options.text;
            this.appendChild(el);
            return el;
        },
        createEl(this: HTMLElement, tag: string, options?: { text?: string; cls?: string; href?: string; value?: string; attr?: Record<string, string> }) {
            const el = document.createElement(tag);
            if (options?.cls) el.className = options.cls;
            if (options?.text) el.textContent = options.text;
            if (options?.href) el.setAttribute('href', options.href);
            if (options?.value !== undefined && 'value' in el) (el as HTMLOptionElement).value = options.value;
            for (const [key, value] of Object.entries(options?.attr || {})) el.setAttribute(key, value);
            this.appendChild(el);
            return el;
        },
        setText(this: HTMLElement, text: string) { this.textContent = text; },
    });
}

const flush = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
};

function createInstance(rawSettings: unknown) {
    const instance = new DesktopTools();
    const savedPayloads: unknown[] = [];
    const scope = 'a'.repeat(64);
    const localStorage = new Map<string, unknown>();
    const listTasks = vi.fn(async () => [] as Array<Record<string, unknown>>);
    const saveData = vi.fn(async (data: unknown) => { savedPayloads.push(JSON.parse(JSON.stringify(data))); });
    const loadData = vi.fn(async () => savedPayloads.at(-1) ?? rawSettings);
    Object.assign(instance, {
        manifest: { version: '0.2.12', name: 'Clip2MD Desktop Tools (integrated)' },
        app: {
            loadLocalStorage: vi.fn((key: string) => localStorage.get(key)),
            saveLocalStorage: vi.fn((key: string, value: unknown) => { localStorage.set(key, value); }),
        },
        events: { trigger: vi.fn() },
        alive: true,
        manuallyEnabled: true,
        scope,
        bridge: {
            version: 1,
            listTasks,
            enableSourceProperties: vi.fn(async () => {}),
            renderCloudAccount: vi.fn(() => () => {}),
        },
        sessions: { setWebDomains: vi.fn(), revoke: vi.fn(async () => {}) },
        state: { version: 1, jobs: [], properties: {} },
        settings: normalizeSettings(rawSettings),
        persist: vi.fn(),
        drain: vi.fn(),
        saveData,
        loadData,
    });
    return { instance, savedPayloads, saveData, loadData, listTasks, scope };
}

function toggleInCard(container: HTMLElement, platform: string, name: string) {
    const card = container.querySelector(`[data-platform="${platform}"]`)!;
    return mocks.toggles.find(t => card.contains(t.el) && t.name === name)!;
}

beforeEach(() => {
    patchObsidianDom();
    mocks.toggles = [];
    mocks.readAccountProfile.mockReset();
    mocks.readAccountProfile.mockResolvedValue({ state: 'authenticated', nickname: '测试用户' });
    vi.useFakeTimers();
});

afterEach(() => {
    document.body.innerHTML = '';
    vi.clearAllTimers();
    vi.useRealTimers();
});

describe('settings view feature toggle persistence', () => {
    it.each(['bilibili', 'douyin'] as const)('disabling capability switches for %s saves in place without re-rendering or triggering account refresh', async platform => {
        const { instance, savedPayloads } = createInstance({
            platformEnabled: { [platform]: true },
            platforms: { [platform]: { metadata: true, article: true, video: true, comments: true, subtitles: true, images: true } },
        });
        const container = document.createElement('div');
        document.body.appendChild(container);
        const cleanup = instance.renderSettings(container);
        await flush();
        expect(mocks.readAccountProfile).toHaveBeenCalledTimes(1);

        const details = container.querySelector<HTMLDetailsElement>(`[data-platform="${platform}"] details.clip2md-local-platform-details`)!;
        details.open = true;

        const videoToggle = toggleInCard(container, platform, '视频／音频');
        const commentsToggle = toggleInCard(container, platform, '评论');
        expect(videoToggle.disabled).toBe(false);
        expect(videoToggle.value).toBe(true);
        expect(commentsToggle.value).toBe(true);

        videoToggle.value = false;
        await videoToggle.change!(false);
        commentsToggle.value = false;
        await commentsToggle.change!(false);
        await vi.advanceTimersByTimeAsync(100);
        await flush();

        // Active settings container was never torn down or re-rendered, so no account re-check occurred.
        expect(mocks.readAccountProfile).toHaveBeenCalledTimes(1);
        expect(details.isConnected).toBe(true);
        expect(details.open).toBe(true);
        expect(instance.settings.platforms[platform]).toMatchObject({
            metadata: true,
            article: true,
            video: false,
            comments: false,
            subtitles: true,
            images: true,
        });
        expect(savedPayloads.at(-1)).toMatchObject({
            platformConfigured: { [platform]: true },
            platforms: { [platform]: { video: false, comments: false } },
        });
        cleanup();
    });

    it('refreshes another open settings container on save while keeping the active container intact', async () => {
        const { instance } = createInstance({
            platformEnabled: { bilibili: true },
            platforms: { bilibili: { metadata: true, article: true, video: true, comments: true, subtitles: true, images: true } },
        });
        const primary = document.createElement('div');
        const secondary = document.createElement('div');
        document.body.append(primary, secondary);
        const cleanupPrimary = instance.renderSettings(primary);
        const cleanupSecondary = instance.renderSettings(secondary);
        await flush();
        expect(mocks.readAccountProfile).toHaveBeenCalledTimes(2);

        const primaryCard = primary.querySelector('[data-platform="bilibili"]')!;
        const secondaryCardBefore = secondary.querySelector('[data-platform="bilibili"]')!;

        const commentToggle = toggleInCard(primary, 'bilibili', '评论');
        commentToggle.value = false;
        await commentToggle.change!(false);
        await vi.advanceTimersByTimeAsync(100);
        await flush();

        // Primary view stayed mounted; secondary view re-rendered with the updated toggle state.
        expect(primaryCard.isConnected).toBe(true);
        expect(secondaryCardBefore.isConnected).toBe(false);
        expect(toggleInCard(secondary, 'bilibili', '评论').value).toBe(false);
        expect(mocks.readAccountProfile).toHaveBeenCalledTimes(3);

        // Cleaning up primary unregisters it even while still attached, so later toggles in secondary do not resurrect it.
        cleanupPrimary();
        const secondaryVideo = toggleInCard(secondary, 'bilibili', '视频／音频');
        secondaryVideo.value = false;
        await secondaryVideo.change!(false);
        await vi.advanceTimersByTimeAsync(100);
        await flush();
        expect(mocks.readAccountProfile).toHaveBeenCalledTimes(3);

        cleanupSecondary();
    });

    it('persists xiaohongshu and web custom feature disables across saveData roundtrip and reopen', async () => {
        const { instance, savedPayloads } = createInstance({
            platformEnabled: { xiaohongshu: true, web: true },
            platforms: {
                xiaohongshu: { metadata: true, article: true, video: true, comments: true, subtitles: true, images: true },
                web: { metadata: true, article: true, images: true },
            },
        });
        const container = document.createElement('div');
        document.body.appendChild(container);
        const cleanup = instance.renderSettings(container);
        await flush();

        const xhsVideo = toggleInCard(container, 'xiaohongshu', '视频／音频');
        const xhsComments = toggleInCard(container, 'xiaohongshu', '评论');
        xhsVideo.value = false; await xhsVideo.change!(false);
        xhsComments.value = false; await xhsComments.change!(false);

        for (const name of ['基础来源属性', '正文图文', '正文图片']) {
            const toggle = toggleInCard(container, 'web', name);
            toggle.value = false; await toggle.change!(false);
        }
        const webHeader = toggleInCard(container, 'web', '通用网页');
        webHeader.value = false; await webHeader.change!(false);
        webHeader.value = true; await webHeader.change!(true);
        await vi.advanceTimersByTimeAsync(100);
        await flush();
        cleanup();

        const persisted = savedPayloads.at(-1);
        const reloaded = createInstance(persisted);
        const reopenedContainer = document.createElement('div');
        document.body.appendChild(reopenedContainer);
        const reopenCleanup = reloaded.instance.renderSettings(reopenedContainer);
        await flush();

        expect(reloaded.instance.settings.platforms.xiaohongshu).toMatchObject({
            metadata: true, article: true, video: false, comments: false, subtitles: true, images: true,
        });
        expect(reloaded.instance.settings.platforms.web).toMatchObject({
            metadata: false, article: false, images: false,
        });
        expect(toggleInCard(reopenedContainer, 'xiaohongshu', '视频／音频').value).toBe(false);
        expect(toggleInCard(reopenedContainer, 'xiaohongshu', '评论').value).toBe(false);
        reopenCleanup();
    });

    it('skips disabled features in onTaskSaved and aborts enqueuePlatformArticles if article is disabled mid-flight', async () => {
        const { instance, listTasks, scope } = createInstance({
            platformEnabled: { xiaohongshu: true },
            platformConfigured: { xiaohongshu: true },
            platforms: { xiaohongshu: { metadata: true, article: true, video: false, comments: false, subtitles: false, images: true } },
        });
        await instance['onTaskSaved']({
            bindingScope: scope,
            taskId: 601,
            sourceUrl: 'https://www.xiaohongshu.com/explore/abc123',
            contentVersion: '1:1',
            notePath: 'Clip2MD/601.md',
            daily: false,
        });
        expect(instance['state'].jobs.map(job => job.feature)).toEqual(['metadata', 'article', 'images']);

        let resolveTasks!: (value: Array<Record<string, unknown>>) => void;
        listTasks.mockImplementationOnce(() => new Promise(resolve => { resolveTasks = resolve; }));
        const pending = instance['enqueuePlatformArticles']('xiaohongshu');
        instance.settings.platforms.xiaohongshu.article = false;
        resolveTasks([{
            bindingScope: scope,
            taskId: 602,
            sourceUrl: 'https://www.xiaohongshu.com/explore/def456',
            contentVersion: '1:1',
            notePath: 'Clip2MD/602.md',
            daily: false,
        }]);
        await pending;
        expect(instance['state'].jobs.some(job => job.context.taskId === 602)).toBe(false);
    });

    it('preserves platform details disclosure open state when external settings changes trigger a refresh', async () => {
        const { instance, loadData } = createInstance({
            platformEnabled: { bilibili: true },
            platforms: { bilibili: { metadata: true, article: true, video: true, comments: true, subtitles: true, images: true } },
        });
        const container = document.createElement('div');
        document.body.appendChild(container);
        const cleanup = instance.renderSettings(container);
        await flush();

        const beforeDetails = container.querySelector<HTMLDetailsElement>('[data-platform="bilibili"] details[data-disclosure="platform-bilibili"]')!;
        beforeDetails.open = true;

        loadData.mockResolvedValueOnce({
            platformEnabled: { bilibili: true },
            platformConfigured: { bilibili: true },
            platforms: { bilibili: { metadata: true, article: true, video: false, comments: false, subtitles: true, images: true } },
        });
        await instance.onExternalSettingsChange();
        await vi.advanceTimersByTimeAsync(100);
        await flush();

        const afterDetails = container.querySelector<HTMLDetailsElement>('[data-platform="bilibili"] details[data-disclosure="platform-bilibili"]')!;
        expect(afterDetails.open).toBe(true);
        expect(toggleInCard(container, 'bilibili', '视频／音频').value).toBe(false);
        expect(toggleInCard(container, 'bilibili', '评论').value).toBe(false);
        cleanup();
    });

    it('does not enqueue platform article backfill when the article capability is disabled', async () => {
        const { instance, listTasks, scope } = createInstance({
            platformEnabled: { bilibili: true },
            platformConfigured: { bilibili: true },
            platforms: { bilibili: { metadata: true, article: false, video: false, comments: false, subtitles: false, images: false } },
        });
        listTasks.mockResolvedValue([{
            bindingScope: scope,
            taskId: 501,
            sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
            contentVersion: '1:1',
            notePath: 'Clip2MD/501.md',
            daily: false,
        }]);

        await instance['enqueuePlatformArticles']('bilibili');
        expect(instance['state'].jobs).toHaveLength(0);

        instance.settings.platforms.bilibili.article = true;
        await instance['enqueuePlatformArticles']('bilibili');
        expect(instance['state'].jobs).toHaveLength(1);
        expect(instance['state'].jobs[0]).toMatchObject({ feature: 'article' });
    });
});
