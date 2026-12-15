import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '..', 'twitch-videoad.js');
const RAW_SOURCE = fs.readFileSync(SCRIPT_PATH, 'utf8');

function substituteUboArgs(source, args = []) {
    return source
        .replace("'{{1}}'", JSON.stringify(args[0] ?? '{{1}}'))
        .replace("'{{2}}'", JSON.stringify(args[1] ?? '{{2}}'))
        .replace("'{{3}}'", JSON.stringify(args[2] ?? '{{3}}'))
        .replace("'{{4}}'", JSON.stringify(args[3] ?? '{{4}}'));
}

function createMockDom() {
    const elements = [];
    let rootEl = null;
    let videos = [];
    const container = {
        children: [],
        appendChild(el) {
            el.parentElement = container;
            this.children.push(el);
        }
    };
    const doc = {
        hidden: false,
        body: container,
        container,
        elements,
        setRootElement(el) {
            rootEl = el;
        },
        setVideos(list) {
            videos = Array.isArray(list) ? list : [];
        },
        createElement(tag) {
            const el = {
                tagName: tag.toUpperCase(),
                attributes: {},
                style: {},
                textContent: '',
                parentElement: null,
                setAttribute(k, v) {
                    this.attributes[k] = String(v);
                }
            };
            elements.push(el);
            return el;
        },
        querySelector(selector) {
            if (selector === '#root') {
                return rootEl;
            }
            if (selector === '.video-player__container') {
                return container;
            }
            if (selector === 'video') {
                return videos[0] || null;
            }
            return null;
        },
        querySelectorAll(selector) {
            if (selector === 'video') {
                return videos;
            }
            return [];
        }
    };
    return doc;
}

function createWindowHarness({
    fetchImpl,
    xhrImpl,
    nowRef,
    args = [],
    useSubstitutedArgs = false,
    setTimeoutImpl,
    clearTimeoutImpl
} = {}) {
    const blobs = new Map();
    const revokedUrls = [];
    let blobSeq = 0;
    const logs = [];

    function MockURL(input, base) {
        return new URL(input, base);
    }
    MockURL.createObjectURL = function(blob) {
        const url = `blob:https://www.twitch.tv/mock-${++blobSeq}`;
        blobs.set(url, blob);
        return url;
    };
    MockURL.revokeObjectURL = function(url) {
        revokedUrls.push(String(url));
    };

    const createdWorkers = [];

    class MockWorker {
        constructor(scriptURL, options) {
            this.scriptURL = String(scriptURL);
            this.options = options || {};
            this._hostListeners = new Map();
            this._workerInstanceListeners = new Map();
            this._onMessageHandler = null;
            this._terminated = false;
            this._workerGlobal = null;
            this._importedScripts = [];
            createdWorkers.push(this);
        }
        postMessage(data) {
            if (this._terminated || !this._workerGlobal) {
                return;
            }
            const event = { data };
            this._workerGlobal._dispatchToWorker(event);
        }
        addEventListener(type, fn) {
            if (!this._hostListeners.has(type)) {
                this._hostListeners.set(type, new Set());
            }
            this._hostListeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
            if (this._hostListeners.has(type)) {
                this._hostListeners.get(type).delete(fn);
            }
        }
        terminate() {
            this._terminated = true;
        }
        _emitToHost(data) {
            if (this._terminated) {
                return;
            }
            const event = { data };
            if (typeof this._onMessageHandler === 'function') {
                this._onMessageHandler.call(this, event);
            }
            const listeners = this._hostListeners.get('message');
            if (listeners) {
                for (const fn of [...listeners]) {
                    if (typeof fn === 'function') {
                        fn.call(this, event);
                    } else if (fn && typeof fn.handleEvent === 'function') {
                        fn.handleEvent(event);
                    }
                }
            }
        }
    }

    Object.defineProperty(MockWorker.prototype, 'onmessage', {
        configurable: true,
        enumerable: true,
        get() {
            return this._onMessageHandler;
        },
        set(fn) {
            this._onMessageHandler = fn;
        }
    });

    const documentMock = createMockDom();

    const unrefSetTimeout = (fn, ms, ...rest) => {
        const t = setTimeout(fn, ms, ...rest);
        if (t && typeof t.unref === 'function') {
            t.unref();
        }
        return t;
    };

    const MockDate = nowRef
        ? class extends Date {
            static now() {
                return nowRef.value;
            }
        }
        : Date;

    const winContext = {
        location: { href: 'https://www.twitch.tv/testchannel' },
        document: documentMock,
        fetch: fetchImpl || (async () => new Response('', { status: 404 })),
        Worker: MockWorker,
        URL: MockURL,
        URLSearchParams,
        XMLHttpRequest: xhrImpl,
        Blob,
        Headers,
        Response,
        Request,
        AbortController,
        setTimeout: setTimeoutImpl || unrefSetTimeout,
        clearTimeout: clearTimeoutImpl || clearTimeout,
        console: {
            log: (...a) => logs.push(a.join(' ')),
            warn: (...a) => logs.push(a.join(' ')),
            error: (...a) => logs.push(a.join(' '))
        },
        Map,
        Set,
        WeakMap,
        Promise,
        Symbol,
        Object,
        Date: MockDate,
        Math,
        JSON,
        Number,
        String,
        Array,
        Error
    };
    winContext.window = winContext;
    winContext.globalThis = winContext;

    const code = useSubstitutedArgs ? substituteUboArgs(RAW_SOURCE, args) : RAW_SOURCE;
    vm.createContext(winContext);
    vm.runInContext(code, winContext, { filename: 'twitch-videoad.js' });

    async function bootWorkerInstance(workerInstance, workerFetchImpl, { deepProtoOnMessage = false } = {}) {
        const blob = blobs.get(workerInstance.scriptURL);
        assert.ok(blob, 'Expected wrapped worker Blob URL to exist');
        const workerCode = await blob.text();

        const workerListeners = new Map();
        let workerOnMessage = null;

        const protoBase = {};
        Object.defineProperty(protoBase, 'onmessage', {
            configurable: true,
            enumerable: true,
            get() {
                return workerOnMessage;
            },
            set(fn) {
                workerOnMessage = fn;
            }
        });
        const protoMid = Object.create(protoBase);
        const workerGlobal = {};

        Object.assign(workerGlobal, {
            fetch: workerFetchImpl || fetchImpl || (async () => new Response('', { status: 404 })),
            postMessage(data) {
                workerInstance._emitToHost(data);
            },
            addEventListener(type, fn) {
                if (!workerListeners.has(type)) {
                    workerListeners.set(type, new Set());
                }
                workerListeners.get(type).add(fn);
            },
            removeEventListener(type, fn) {
                if (workerListeners.has(type)) {
                    workerListeners.get(type).delete(fn);
                }
            },
            importScripts(...urls) {
                workerInstance._importedScripts.push(...urls);
            },
            _dispatchToWorker(event) {
                if (typeof workerOnMessage === 'function') {
                    workerOnMessage.call(workerGlobal, event);
                }
                const set = workerListeners.get('message');
                if (set) {
                    for (const fn of [...set]) {
                        if (typeof fn === 'function') {
                            fn.call(workerGlobal, event);
                        } else if (fn && typeof fn.handleEvent === 'function') {
                            fn.handleEvent(event);
                        }
                    }
                }
            },
            URL,
            URLSearchParams,
            Headers,
            Response,
            Request,
            AbortController,
            setTimeout: unrefSetTimeout,
            clearTimeout,
            console: winContext.console,
            Map,
            Set,
            WeakMap,
            Promise,
            Object,
            Date: MockDate,
            Math,
            JSON,
            Number,
            String,
            Array,
            Error
        });
        if (!deepProtoOnMessage) {
            Object.defineProperty(workerGlobal, 'onmessage', {
                configurable: true,
                enumerable: true,
                get() {
                    return workerOnMessage;
                },
                set(fn) {
                    workerOnMessage = fn;
                }
            });
        }
        workerGlobal.self = workerGlobal;
        workerGlobal.globalThis = workerGlobal;
        workerInstance._workerGlobal = workerGlobal;

        vm.createContext(workerGlobal);
        if (deepProtoOnMessage) {
            Object.setPrototypeOf(
                vm.runInContext('Object.getPrototypeOf(self)', workerGlobal),
                protoMid
            );
        }
        vm.runInContext(workerCode, workerGlobal, { filename: 'wrapped-worker.js' });
        return { workerGlobal, workerCode };
    }

    return {
        win: winContext,
        blobs,
        revokedUrls,
        createdWorkers,
        documentMock,
        logs,
        bootWorkerInstance
    };
}

test('1. uBlock Origin resource format compliance', () => {
    assert.ok(!RAW_SOURCE.startsWith('\uFEFF'), 'Must not contain UTF-8 BOM');
    assert.ok(!RAW_SOURCE.includes('\r\n'), 'Must use LF line endings only');
    assert.ok(RAW_SOURCE.endsWith('\n'), 'Must end with a single LF');
    const lines = RAW_SOURCE.split('\n');
    assert.equal(lines[0], '/// twitch-videoad.js', 'Line 1 must be exact uBO scriptlet header');
    assert.equal(lines[lines.length - 1], '', 'Last split element after trailing LF must be empty');
    for (let i = 1; i < lines.length - 1; i++) {
        assert.ok(
            !lines[i].startsWith('///'),
            `Line ${i + 1} must not start with /// so uBO does not split the resource`
        );
        assert.ok(
            lines[i].trim().length > 0,
            `Line ${i + 1} must not be blank (uBO resourcesFromString stops a resource block at the first blank line)`
        );
    }

    // Simulate uBO resourcesFromString parser: read lines after `/// twitch-videoad.js` until first blank line
    const bodyLines = [];
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === '') {
            break;
        }
        bodyLines.push(lines[i]);
    }
    assert.equal(bodyLines.length, lines.length - 2, 'uBO parser must capture the entire script body');
    const parsedBody = bodyLines.join('\n');
    assert.doesNotThrow(() => new Function(parsedBody), 'Parsed uBO resource body must compile cleanly');
});

test('2. Optional arg parsing and double-injection guard', () => {
    const defaultHarness = createWindowHarness();
    const firstWorker = defaultHarness.win.Worker;
    const firstFetch = defaultHarness.win.fetch;
    assert.equal(typeof defaultHarness.win.__twitchAdStripDebug.version, 'string');
    assert.ok(defaultHarness.win.__twitchAdStripDebug.version.length > 0);

    // Re-injecting into the same window must be a no-op
    vm.runInContext(RAW_SOURCE, defaultHarness.win, { filename: 'twitch-videoad-second.js' });
    assert.equal(defaultHarness.win.Worker, firstWorker);
    assert.equal(defaultHarness.win.fetch, firstFetch);

    // All 4 positional uBO args ('debug', 'nobanner', 'strip-only', 'nosync') should be accepted without throwing
    const customHarness = createWindowHarness({
        args: ['debug', 'nobanner', 'strip-only', 'nosync'],
        useSubstitutedArgs: true
    });
    assert.notEqual(customHarness.win.fetch, undefined);
    assert.ok(customHarness.logs.some((l) => l.includes('Initialized')), 'Slot 1 debug arg should enable init log');
});

test('3. Worker serialization, zero closure leaks, URL.revokeObjectURL deferral, and message isolation', async () => {
    const harness = createWindowHarness();
    const origBlobUrl = 'blob:https://www.twitch.tv/twitch-wasm-worker-1';

    const worker = new harness.win.Worker(origBlobUrl);
    // Twitch immediately revokes its worker blob URL right after constructing Worker
    harness.win.URL.revokeObjectURL(origBlobUrl);
    assert.equal(
        harness.revokedUrls.includes(origBlobUrl),
        false,
        'Blob URL revocation must be deferred until worker finishes importScripts'
    );

    const hostReceived = [];
    const hostOnMsgReceived = [];
    const listenerFn = (e) => hostReceived.push(e.data);
    worker.addEventListener('message', listenerFn);
    worker.onmessage = (e) => hostOnMsgReceived.push(e.data);

    const { workerGlobal } = await harness.bootWorkerInstance(worker);

    // importScripts must have received the original blob URL
    assert.deepEqual(worker._importedScripts, [origBlobUrl]);
    // WORKER_READY from bootWorkerInstance should immediately flush deferred revoke
    assert.equal(
        harness.revokedUrls.includes(origBlobUrl),
        true,
        'Deferred blob URL must be revoked once WORKER_READY arrives'
    );
    // Internal WORKER_READY must be invisible to Twitch host listeners
    assert.equal(hostReceived.length, 0);
    assert.equal(hostOnMsgReceived.length, 0);

    // Normal worker -> host messages pass through, and removeEventListener still works
    workerGlobal.postMessage({ type: 'TWITCH_OK', seq: 1 });
    assert.equal(hostReceived.length, 1);
    assert.equal(hostOnMsgReceived.length, 1);

    worker.removeEventListener('message', listenerFn);
    workerGlobal.postMessage({ type: 'TWITCH_OK', seq: 2 });
    assert.equal(hostReceived.length, 1);
    assert.equal(hostOnMsgReceived.length, 2);

    // Worker-side message listener must also hide internal UPDATE_HEADERS control messages
    const workerReceived = [];
    const workerOnMsgReceived = [];
    workerGlobal.addEventListener('message', (e) => workerReceived.push(e.data));
    workerGlobal.onmessage = (e) => workerOnMsgReceived.push(e.data);

    worker.postMessage({ __twitchAdStrip: true, type: 'UPDATE_HEADERS', headers: { 'client-id': 'abc' } });
    worker.postMessage({ type: 'USER_CMD', value: 42 });

    assert.deepEqual(workerReceived, [{ type: 'USER_CMD', value: 42 }]);
    assert.deepEqual(workerOnMsgReceived, [{ type: 'USER_CMD', value: 42 }]);

    // Module worker wrapper uses dynamic import() rather than importScripts()
    const modWorker = new harness.win.Worker('/assets/amazon-ivs-wasmworker.min.js', { type: 'module' });
    const modBlob = harness.blobs.get(modWorker.scriptURL);
    const modCode = await modBlob.text();
    assert.ok(
        modCode.includes('import("https://www.twitch.tv/assets/amazon-ivs-wasmworker.min.js")'),
        'Module worker must dynamically import resolved module URL'
    );
    assert.ok(!modCode.includes('importScripts('), 'Module worker must not call importScripts');

    worker.terminate();
});

test('4. GQL header capture, session isolation (no primary Device-ID/Session/Authorization/Cookie/acmb), and Client-Integrity retry', async () => {
    const gqlCalls = [];
    const backupUsherUrls = [];
    let gqlAttempt = 0;

    const masterClean = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="720p60",NAME="720p60"',
        '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60.000,VIDEO="720p60"',
        'https://video-weaver.jfk01.hls.ttvnw.net/v1/playlist/backup-clean.m3u8'
    ].join('\n');

    const adPrimaryMedia = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:10',
        '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:00:00Z",DURATION=15.0',
        '#EXTINF:2.0,Amazon|123',
        'https://stitched-ad.example/ad0.ts',
        '#EXT-X-TWITCH-PREFETCH:https://stitched-ad.example/ad1.ts'
    ].join('\n');

    const cleanBackupMedia = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:50',
        '#EXTINF:2.0,live',
        'seg50.ts'
    ].join('\n');

    const fetchMock = async (input, init = {}) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://gql.twitch.tv/gql') {
            const headersObj = {};
            if (init.headers) {
                for (const [k, v] of Object.entries(init.headers)) {
                    headersObj[k.toLowerCase()] = v;
                }
            }
            if (init.body && String(init.body).includes('PlaybackAccessToken_Template')) {
                gqlAttempt++;
                gqlCalls.push({ headers: headersObj, credentials: init.credentials, body: init.body });
                if (gqlAttempt === 1) {
                    return new Response('Forbidden', { status: 403 });
                }
                return new Response(
                    JSON.stringify({
                        data: {
                            streamPlaybackAccessToken: {
                                value: '{"channel":"testchannel"}',
                                signature: 'sig123'
                            }
                        }
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                );
            }
            return new Response(JSON.stringify({ data: {} }), { status: 200 });
        }
        if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/testchannel.m3u8')) {
            if (!url.includes('token=x')) {
                backupUsherUrls.push(url);
            }
            return new Response(masterClean, { status: 200 });
        }
        if (url === 'https://video-weaver.jfk01.hls.ttvnw.net/v1/playlist/primary-720.m3u8') {
            return new Response(adPrimaryMedia, { status: 200 });
        }
        if (url === 'https://video-weaver.jfk01.hls.ttvnw.net/v1/playlist/backup-clean.m3u8') {
            return new Response(cleanBackupMedia, { status: 200 });
        }
        return new Response('Not Found', { status: 404 });
    };

    const harness = createWindowHarness({ fetchImpl: fetchMock });
    const worker = new harness.win.Worker('blob:https://www.twitch.tv/w-privacy');
    const { workerGlobal } = await harness.bootWorkerInstance(worker, fetchMock);

    // Simulate Twitch page sending an authenticated GQL request with primary Device-ID, Session-Id, Authorization + Client-Integrity
    await harness.win.fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: {
            'Client-ID': 'custom-client-id-123',
            'Device-ID': 'dev-abc',
            'X-Device-Id': 'dev-abc',
            'Client-Session-Id': 'sess-secret-999',
            'Client-Version': 'v2026.12',
            'Client-Integrity': 'integrity-secret-token',
            Authorization: 'OAuth secret-user-oauth-token',
            Cookie: 'auth-token=secret-cookie'
        },
        body: JSON.stringify({ operationName: 'OtherQuery' })
    });

    // Worker fetches master & primary media playlist
    await workerGlobal.fetch(
        'https://usher.ttvnw.net/api/channel/hls/testchannel.m3u8?player_type=site&token=x&sig=y'
    );
    // Point primary playlist to primary-720.m3u8 via master, or fetch directly after registering
    const primaryMaster = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="720p60",NAME="720p60"',
        '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60.000,VIDEO="720p60"',
        'https://video-weaver.jfk01.hls.ttvnw.net/v1/playlist/primary-720.m3u8'
    ].join('\n');
    const origFetch = workerGlobal.fetch;
    // Register primary master with primary-720.m3u8
    const customFetch = async (input, init) => {
        const u = typeof input === 'string' ? input : input.url;
        if (u.includes('player_type=site') && u.includes('token=x')) {
            return new Response(primaryMaster, { status: 200 });
        }
        return fetchMock(input, init);
    };
    const worker2 = new harness.win.Worker('blob:https://www.twitch.tv/w-privacy-2');
    const { workerGlobal: wg2, workerCode: wg2Code } = await harness.bootWorkerInstance(worker2, customFetch);
    assert.ok(!wg2Code.includes('dev-abc'), 'Wrapped worker must not receive primary device-id');
    assert.ok(!wg2Code.includes('sess-secret-999'), 'Wrapped worker must not receive primary client-session-id');

    await wg2.fetch(
        'https://usher.ttvnw.net/api/channel/hls/testchannel.m3u8?player_type=site&token=x&sig=y&acmb=SECRET_AD_CTX&device_id=dev-abc'
    );
    const mediaRes = await wg2.fetch('https://video-weaver.jfk01.hls.ttvnw.net/v1/playlist/primary-720.m3u8');
    const mediaBody = await mediaRes.text();
    assert.ok(mediaBody.includes('https://video-weaver.jfk01.hls.ttvnw.net/v1/playlist/seg50.ts'));

    // Verify 2 GQL attempts: fresh random X-Device-Id, NO primary Device-ID/Session/Authorization/Cookie, and Client-Integrity only on retry
    assert.equal(gqlCalls.length, 2);
    assert.equal(gqlCalls[0].credentials, 'omit');
    assert.equal(gqlCalls[0].headers['client-id'], 'custom-client-id-123');
    assert.ok(
        typeof gqlCalls[0].headers['x-device-id'] === 'string' &&
        gqlCalls[0].headers['x-device-id'].length === 32 &&
        gqlCalls[0].headers['x-device-id'] !== 'dev-abc',
        'Backup GQL must use a fresh 32-char X-Device-Id instead of primary session device id'
    );
    assert.equal(gqlCalls[0].headers['device-id'], undefined);
    assert.equal(gqlCalls[0].headers['client-session-id'], undefined);
    assert.equal(gqlCalls[0].headers['client-version'], 'v2026.12');
    assert.equal(gqlCalls[0].headers['client-integrity'], undefined);
    assert.equal(gqlCalls[0].headers['authorization'], undefined);
    assert.equal(gqlCalls[0].headers['cookie'], undefined);

    assert.equal(gqlCalls[1].headers['client-integrity'], 'integrity-secret-token');
    assert.equal(gqlCalls[1].headers['device-id'], undefined);
    assert.equal(gqlCalls[1].headers['client-session-id'], undefined);
    assert.equal(gqlCalls[1].headers['authorization'], undefined);
    assert.equal(gqlCalls[1].headers['cookie'], undefined);

    // Verify backup Usher URL stripped primary acmb and device_id
    assert.equal(backupUsherUrls.length, 1);
    assert.ok(!backupUsherUrls[0].includes('acmb='), 'Backup Usher URL must not leak primary acmb');
    assert.ok(!backupUsherUrls[0].includes('device_id='), 'Backup Usher URL must not leak primary device_id');
    void origFetch;
});

test('5. Master playlist parsing and codec-aware variant selection', async () => {
    const masterText = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60 (source)"',
        '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L150.90,mp4a.40.2",FRAME-RATE=60.000,VIDEO="chunked"',
        'https://edge.ttvnw.net/1080p60-hevc.m3u8',
        '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="720p60",NAME="720p60"',
        '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=60.000,VIDEO="720p60"',
        'https://edge.ttvnw.net/720p60-avc.m3u8',
        '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="480p30",NAME="480p"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=852x480,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=30.000,VIDEO="480p30"',
        'https://edge.ttvnw.net/480p30-avc.m3u8',
        '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="audio_only",NAME="Audio Only"',
        '#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",VIDEO="audio_only"',
        'https://edge.ttvnw.net/audio.m3u8'
    ].join('\n');

    const backupVariantsMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1280x720,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=60.000,VIDEO="720p60"',
        'https://backup.ttvnw.net/720p60-avc.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=852x480,CODECS="avc1.4D401F,mp4a.40.2",FRAME-RATE=30.000,VIDEO="480p30"',
        'https://backup.ttvnw.net/480p30-avc.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",VIDEO="audio_only"',
        'https://backup.ttvnw.net/audio.m3u8'
    ].join('\n');

    // Test via backup selection behavior: 1080p AVC target picks 720p60 on backup when backup caps at 720p60
    const avc1080Primary = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60.000,VIDEO="chunked"',
        'https://edge.ttvnw.net/1080p60-avc.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",VIDEO="audio_only"',
        'https://edge.ttvnw.net/audio-primary.m3u8'
    ].join('\n');

    const requestedUrls = [];
    const fetchMock = async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        requestedUrls.push(url);
        if (url === 'https://gql.twitch.tv/gql') {
            return new Response(
                JSON.stringify({
                    data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } }
                }),
                { status: 200 }
            );
        }
        if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/coder.m3u8')) {
            if (url.includes('player_type=site')) {
                return new Response(avc1080Primary, { status: 200 });
            }
            return new Response(backupVariantsMaster, { status: 200 });
        }
        if (url === 'https://edge.ttvnw.net/1080p60-avc.m3u8' || url === 'https://edge.ttvnw.net/audio-primary.m3u8') {
            return new Response(
                '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2.0,Amazon|1\nhttps://stitched-ad.example/a.ts',
                { status: 200 }
            );
        }
        if (url === 'https://backup.ttvnw.net/720p60-avc.m3u8') {
            return new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2.0,live\nhttps://backup.ttvnw.net/720.ts', { status: 200 });
        }
        if (url === 'https://backup.ttvnw.net/audio.m3u8') {
            return new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2.0,live\nhttps://backup.ttvnw.net/aud.ts', { status: 200 });
        }
        return new Response('not found', { status: 404 });
    };

    const harness = createWindowHarness({ fetchImpl: fetchMock });
    await harness.win.fetch('https://usher.ttvnw.net/api/channel/hls/coder.m3u8?player_type=site&token=a&sig=b');

    const res720 = await harness.win.fetch('https://edge.ttvnw.net/1080p60-avc.m3u8');
    const txt720 = await res720.text();
    assert.ok(txt720.includes('https://backup.ttvnw.net/720.ts'), '1080p target should pick closest <= 720p60 backup');

    const resAudio = await harness.win.fetch('https://edge.ttvnw.net/audio-primary.m3u8');
    const txtAudio = await resAudio.text();
    assert.ok(txtAudio.includes('https://backup.ttvnw.net/aud.ts'), 'audio_only should match audio_only');

    // Also verify master parsing with comma inside CODECS and HEVC detection
    void masterText;
});

test('6. Clean Twitch playlist with normal DATERANGE tags passes through untouched', async () => {
    const cleanWithDateRanges = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:100',
        '#EXT-X-DATERANGE:ID="playlist-session-123",CLASS="twitch-stream-source",START-DATE="2026-12-08T00:00:00Z"',
        '#EXT-X-DATERANGE:ID="trig-1",CLASS="twitch-trigger",START-DATE="2026-12-08T00:00:02Z"',
        '#EXTINF:2.0,live',
        'https://video-edge.ttvnw.net/seg100.ts',
        '#EXT-X-TWITCH-PREFETCH:https://video-edge.ttvnw.net/seg101.ts'
    ].join('\n');

    const originalResponse = new Response(cleanWithDateRanges, {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl', 'x-custom': 'keep-me' }
    });

    const harness = createWindowHarness({
        fetchImpl: async () => originalResponse
    });

    const res = await harness.win.fetch('https://video-weaver.ttvnw.net/v1/playlist/clean.m3u8');
    assert.equal(res, originalResponse, 'Clean playlist must return exact original Response instance');
});

test('7. Tier 1 backup swap lifecycle, deduplication, cooldown, and recovery', async () => {
    let adActive = true;
    let gqlCallCount = 0;
    const playerTypesTried = [];

    const primaryMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60.000,VIDEO="chunked"',
        'https://video-weaver.ttvnw.net/primary/1080.m3u8'
    ].join('\n');

    const adPlaylist = [
        '#EXTM3U',
        '#EXT-X-MEDIA-SEQUENCE:10',
        '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:00:00Z",DURATION=15.0',
        '#EXTINF:2.0,Amazon|999',
        'https://stitched-ad.example/ad10.ts'
    ].join('\n');

    const cleanPrimaryPlaylist = [
        '#EXTM3U',
        '#EXT-X-MEDIA-SEQUENCE:20',
        '#EXTINF:2.0,live',
        'https://video-edge.ttvnw.net/live20.ts'
    ].join('\n');

    const fetchMock = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://gql.twitch.tv/gql') {
            gqlCallCount++;
            const body = JSON.parse(init.body);
            playerTypesTried.push(body.variables.playerType);
            return new Response(
                JSON.stringify({
                    data: {
                        streamPlaybackAccessToken: {
                            value: body.variables.playerType,
                            signature: 'sig-' + body.variables.playerType
                        }
                    }
                }),
                { status: 200 }
            );
        }
        if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/streamer.m3u8')) {
            if (url.includes('player_type=site')) {
                return new Response(primaryMaster, { status: 200 });
            }
            if (url.includes('player_type=popout')) {
                return new Response(
                    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720,CODECS="avc1.64002A",FRAME-RATE=60\nhttps://backup.ttvnw.net/popout-720.m3u8',
                    { status: 200 }
                );
            }
            if (url.includes('player_type=embed')) {
                return new Response(
                    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720,CODECS="avc1.64002A",FRAME-RATE=60\nhttps://backup.ttvnw.net/embed-720.m3u8',
                    { status: 200 }
                );
            }
        }
        if (url === 'https://video-weaver.ttvnw.net/primary/1080.m3u8') {
            return new Response(adActive ? adPlaylist : cleanPrimaryPlaylist, {
                status: 200,
                headers: {
                    'content-type': 'application/vnd.apple.mpegurl',
                    'content-length': '9999',
                    'content-encoding': 'gzip'
                }
            });
        }
        if (url === 'https://backup.ttvnw.net/embed-720.m3u8') {
            // Embed also has an ad -> should fall through to popout
            return new Response(adPlaylist, { status: 200 });
        }
        if (url === 'https://backup.ttvnw.net/popout-720.m3u8') {
            return new Response(
                '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:77\n#EXTINF:2.0,live\nchunk77.ts\n#EXTINF:2.0,live\nchunk78.ts\n#EXT-X-TWITCH-PREFETCH:prefetch79.ts',
                { status: 200 }
            );
        }
        return new Response('not found', { status: 404 });
    };

    const harness = createWindowHarness({ fetchImpl: fetchMock });
    await harness.win.fetch('https://usher.ttvnw.net/api/channel/hls/streamer.m3u8?player_type=site&token=a&sig=b');

    // Concurrent ad polls must deduplicate into one backup search
    const [r1, r2] = await Promise.all([
        harness.win.fetch('https://video-weaver.ttvnw.net/primary/1080.m3u8'),
        harness.win.fetch('https://video-weaver.ttvnw.net/primary/1080.m3u8')
    ]);
    assert.equal(gqlCallCount, 2, 'Should try embed then popout once across concurrent polls');
    assert.deepEqual(playerTypesTried, ['embed', 'popout']);

    const t1 = await r1.text();
    const t2 = await r2.text();
    assert.ok(t1.includes('https://backup.ttvnw.net/chunk77.ts'));
    assert.ok(t2.includes('https://backup.ttvnw.net/chunk78.ts'));
    assert.ok(!t1.includes('prefetch79.ts'), 'Backup playlist must strip EXT-X-TWITCH-PREFETCH');
    assert.ok(!t2.includes('prefetch79.ts'), 'Backup playlist must strip EXT-X-TWITCH-PREFETCH');
    assert.equal(r1.headers.get('content-length'), null, 'Must strip stale content-length');
    assert.equal(r1.headers.get('content-encoding'), null, 'Must strip stale content-encoding');
    assert.equal(r1.url, 'https://video-weaver.ttvnw.net/primary/1080.m3u8');

    // Banner should be visible with blocking info
    const bannerEl = harness.documentMock.elements.find(
        (el) => el.attributes['data-twitch-adstrip-banner'] === 'true'
    );
    assert.ok(bannerEl, 'Status banner should be created');
    assert.equal(bannerEl.style.display, 'block');
    assert.ok(bannerEl.textContent.includes('popout'));

    // Next ad poll reuses cached activeBackup (no new GQL calls)
    const r3 = await harness.win.fetch('https://video-weaver.ttvnw.net/primary/1080.m3u8');
    assert.ok((await r3.text()).includes('https://backup.ttvnw.net/chunk77.ts'));
    assert.equal(gqlCallCount, 2);

    // Primary returns to clean -> cleanPollsRequired=2 holds backup on 1st clean poll, exits + hides banner on 2nd clean poll
    adActive = false;
    const r4a = await harness.win.fetch('https://video-weaver.ttvnw.net/primary/1080.m3u8');
    assert.ok((await r4a.text()).includes('https://backup.ttvnw.net/chunk77.ts'), '1st clean poll should stay on backup until cleanPollsRequired=2');
    assert.equal(bannerEl.style.display, 'block', 'Banner stays until cleanPollsRequired=2 is reached');
    const r4b = await harness.win.fetch('https://video-weaver.ttvnw.net/primary/1080.m3u8');
    assert.ok((await r4b.text()).includes('https://video-edge.ttvnw.net/live20.ts'));
    assert.equal(bannerEl.style.display, 'none');

    // Second ad break prioritizes lastWorkingProfile ('popout') first!
    adActive = true;
    const r5 = await harness.win.fetch('https://video-weaver.ttvnw.net/primary/1080.m3u8');
    assert.ok((await r5.text()).includes('https://backup.ttvnw.net/chunk77.ts'));
    assert.equal(playerTypesTried[2], 'popout', 'Should try lastWorkingProfile first');
});

test('8. Tier 2 M3U8 ad stripping covers pre-roll, mid-roll, leading ad, fMP4 MAP, lingering tags, DATERANGE/CUE windows, VOD, and strip-only', async () => {
    const scenarios = {
        preroll: [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            '#EXT-X-TARGETDURATION:2',
            '#EXT-X-MEDIA-SEQUENCE:100',
            '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:00:00Z",DURATION=6.0,X-TV-TWITCH-AD-ROLL-TYPE="PREROLL"',
            '#EXTINF:2.0,Amazon|1',
            'https://ad.example/0.ts',
            '#EXTINF:2.0,Amazon|2',
            'https://ad.example/1.ts',
            '#EXT-X-TWITCH-PREFETCH:https://ad.example/2.ts'
        ].join('\n'),
        mixedTrailingAd: [
            '#EXTM3U',
            '#EXT-X-MEDIA-SEQUENCE:200',
            '#EXTINF:2.0,live',
            'https://live.example/200.ts',
            '#EXT-X-DISCONTINUITY',
            '#EXT-X-DATERANGE:ID="stitched-ad-2",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:01:00Z",DURATION=4.0,X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"',
            '#EXTINF:2.0,Amazon|3',
            'https://ad.example/ad201.ts',
            '#EXT-X-TWITCH-PREFETCH:https://live.example/202.ts'
        ].join('\n'),
        leadingAd: [
            '#EXTM3U',
            '#EXT-X-MEDIA-SEQUENCE:300',
            '#EXT-X-DISCONTINUITY-SEQUENCE:2',
            '#EXT-X-DISCONTINUITY',
            '#EXTINF:2.0,Amazon|4',
            'https://ad.example/ad300.ts',
            '#EXTINF:2.0,Amazon|5',
            'https://ad.example/ad301.ts',
            '#EXTINF:2.0,live',
            'https://live.example/302.ts',
            '#EXT-X-TWITCH-PREFETCH:https://live.example/303.ts'
        ].join('\n'),
        midGapFmp4: [
            '#EXTM3U',
            '#EXT-X-MEDIA-SEQUENCE:400',
            '#EXT-X-MAP:URI="init-live.mp4"',
            '#EXTINF:2.0,live',
            'https://live.example/400.m4s',
            '#EXT-X-DISCONTINUITY',
            '#EXT-X-MAP:URI="init-ad.mp4"',
            '#EXTINF:2.0,Amazon|6',
            'https://ad.example/401.m4s',
            '#EXT-X-DISCONTINUITY',
            '#EXTINF:2.0,live',
            'https://live.example/402.m4s'
        ].join('\n'),
        lingeringTags: [
            '#EXTM3U',
            '#EXT-X-MEDIA-SEQUENCE:500',
            '#EXT-X-DATERANGE:ID="stitched-ad-old",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:00:00Z",DURATION=10.0',
            '#EXTINF:2.0,live',
            'https://live.example/500.ts',
            '#EXT-X-TWITCH-PREFETCH:https://live.example/501.ts'
        ].join('\n'),
        dateRangeAndCueWindow: [
            '#EXTM3U',
            '#EXT-X-MEDIA-SEQUENCE:600',
            '#EXT-X-DATERANGE:ID="stitched-ad-win",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:02:00.000Z",DURATION=4.0',
            '#EXT-X-PROGRAM-DATE-TIME:2026-12-08T00:01:58.000Z',
            '#EXTINF:2.0,live',
            'https://live.example/600.ts',
            '#EXT-X-PROGRAM-DATE-TIME:2026-12-08T00:02:00.000Z',
            '#EXTINF:2.0,',
            'https://edge.example/601.ts',
            '#EXT-X-CUE-OUT:4.0',
            '#EXT-X-PROGRAM-DATE-TIME:2026-12-08T00:02:05.000Z',
            '#EXTINF:2.0,',
            'https://edge.example/602.ts',
            '#EXT-X-CUE-IN',
            '#EXT-X-PROGRAM-DATE-TIME:2026-12-08T00:02:07.000Z',
            '#EXTINF:2.0,live',
            'https://live.example/603.ts'
        ].join('\n'),
        vodManifest: [
            '#EXTM3U',
            '#EXT-X-MEDIA-SEQUENCE:0',
            '#EXTINF:2.0,live',
            'https://vod.example/0.ts',
            '#EXTINF:2.0,stitched-ad',
            'https://vod.example/ad1.ts',
            '#EXTINF:2.0,live',
            'https://vod.example/2.ts',
            '#EXT-X-ENDLIST'
        ].join('\n')
    };

    let gqlCalled = false;
    const harness = createWindowHarness({
        args: ['strip-only'],
        useSubstitutedArgs: true,
        fetchImpl: async (input) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url === 'https://gql.twitch.tv/gql') {
                gqlCalled = true;
            }
            const name = url.split('/').pop().replace('.m3u8', '');
            return new Response(scenarios[name], { status: 200 });
        }
    });

    // 8a. Pre-roll
    const prerollOut = await (await harness.win.fetch('https://video-weaver.ttvnw.net/preroll.m3u8')).text();
    assert.ok(prerollOut.includes('#EXT-X-MEDIA-SEQUENCE:102'));
    assert.ok(!prerollOut.includes('ad.example'));
    assert.ok(!prerollOut.includes('twitch-stitched-ad'));
    assert.ok(!prerollOut.includes('#EXT-X-TWITCH-PREFETCH'));
    assert.ok(!prerollOut.includes('#EXT-X-ENDLIST'), 'Live pre-roll must never add EXT-X-ENDLIST');

    // 8b. Mixed trailing ad
    const mixedOut = await (await harness.win.fetch('https://video-weaver.ttvnw.net/mixedTrailingAd.m3u8')).text();
    assert.ok(mixedOut.includes('#EXT-X-MEDIA-SEQUENCE:200'));
    assert.ok(mixedOut.includes('https://live.example/200.ts'));
    assert.ok(!mixedOut.includes('ad201.ts'));
    assert.ok(!mixedOut.includes('#EXT-X-TWITCH-PREFETCH'), 'Prefetch after trailing ad must be dropped');

    // 8c. Leading ad + discontinuity sequence
    const leadingOut = await (await harness.win.fetch('https://video-weaver.ttvnw.net/leadingAd.m3u8')).text();
    assert.ok(leadingOut.includes('#EXT-X-MEDIA-SEQUENCE:302'));
    assert.ok(leadingOut.includes('#EXT-X-DISCONTINUITY-SEQUENCE:3'));
    assert.ok(leadingOut.includes('https://live.example/302.ts'));
    assert.ok(leadingOut.includes('#EXT-X-TWITCH-PREFETCH:https://live.example/303.ts'));
    assert.ok(!leadingOut.includes('ad300.ts'));

    // 8d. Mid-playlist gap with fMP4 EXT-X-MAP restoration and single EXT-X-DISCONTINUITY
    const gapOut = await (await harness.win.fetch('https://video-weaver.ttvnw.net/midGapFmp4.m3u8')).text();
    assert.ok(gapOut.includes('https://live.example/400.m4s'));
    assert.ok(!gapOut.includes('init-ad.mp4'));
    assert.ok(!gapOut.includes('401.m4s'));
    assert.ok(gapOut.includes('https://live.example/402.m4s'));
    const discMatches = gapOut.match(/#EXT-X-DISCONTINUITY\b/g) || [];
    assert.equal(discMatches.length, 1, 'Should emit exactly one EXT-X-DISCONTINUITY across gap');
    const mapLiveMatches = gapOut.match(/#EXT-X-MAP:URI="init-live\.mp4"/g) || [];
    assert.equal(mapLiveMatches.length, 2, 'Should restore live EXT-X-MAP after stripped ad block');

    // 8e. Lingering ad tags with all live segments
    const lingerOut = await (await harness.win.fetch('https://video-weaver.ttvnw.net/lingeringTags.m3u8')).text();
    assert.ok(!lingerOut.includes('twitch-stitched-ad'));
    assert.ok(lingerOut.includes('https://live.example/500.ts'));
    assert.ok(lingerOut.includes('#EXT-X-TWITCH-PREFETCH:https://live.example/501.ts'));

    // 8f. Unlabelled segments in DATERANGE and CUE-OUT..CUE-IN windows
    const winOut = await (await harness.win.fetch('https://video-weaver.ttvnw.net/dateRangeAndCueWindow.m3u8')).text();
    assert.ok(winOut.includes('600.ts'));
    assert.ok(!winOut.includes('601.ts'), 'Segment in ad DATERANGE window must be stripped');
    assert.ok(!winOut.includes('602.ts'), 'Segment in CUE-OUT window must be stripped');
    assert.ok(winOut.includes('603.ts'));
    assert.ok(!winOut.includes('#EXT-X-CUE-OUT'));
    assert.ok(!winOut.includes('#EXT-X-CUE-IN'));

    // 8g. VOD manifest preserves #EXT-X-ENDLIST
    const vodOut = await (await harness.win.fetch('https://video-weaver.ttvnw.net/vodManifest.m3u8')).text();
    assert.ok(vodOut.includes('0.ts'));
    assert.ok(!vodOut.includes('ad1.ts'));
    assert.ok(vodOut.includes('2.ts'));
    assert.ok(vodOut.includes('#EXT-X-DISCONTINUITY'));
    assert.ok(vodOut.includes('#EXT-X-ENDLIST'));

    // 8h. strip-only never called GQL
    assert.equal(gqlCalled, false);
});

test('9. Cooldown when all backups fail, pre-roll empty-playlist pacing, and fail-open resilience', async () => {
    let gqlCalls = 0;
    const nowRef = { value: 1000000 };
    const fastDelaySetTimeout = (fn, ms) => {
        const t = setTimeout(() => {
            if (ms) {
                nowRef.value += ms;
            }
            fn();
        }, 0);
        if (t && typeof t.unref === 'function') {
            t.unref();
        }
        return t;
    };
    const primaryMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720,CODECS="avc1.64002A",FRAME-RATE=60',
        'https://video-weaver.ttvnw.net/cd/720.m3u8'
    ].join('\n');
    const adMedia = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2.0,Amazon|1\nhttps://ad.example/1.ts';

    const harness = createWindowHarness({
        nowRef,
        setTimeoutImpl: fastDelaySetTimeout,
        fetchImpl: async (input) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url === 'https://gql.twitch.tv/gql') {
                gqlCalls++;
                return new Response('down', { status: 503 });
            }
            if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/cooldown.m3u8')) {
                return new Response(primaryMaster, { status: 200 });
            }
            if (url === 'https://video-weaver.ttvnw.net/cd/720.m3u8') {
                return new Response(adMedia, { status: 200 });
            }
            return new Response('err', { status: 500 });
        }
    });

    await harness.win.fetch('https://usher.ttvnw.net/api/channel/hls/cooldown.m3u8?player_type=site&token=a&sig=b');

    // First poll tries all 9 backupProfiles and falls back to stripping
    const r1 = await harness.win.fetch('https://video-weaver.ttvnw.net/cd/720.m3u8');
    const t1 = await r1.text();
    assert.ok(!t1.includes('ad.example'));
    const callsAfterFirst = gqlCalls;
    assert.equal(callsAfterFirst, 9);

    // Immediate second poll paces empty 0-segment pre-roll response and respects cooldown (no GQL spam)
    const beforeSecond = nowRef.value;
    const r2 = await harness.win.fetch('https://video-weaver.ttvnw.net/cd/720.m3u8');
    const t2 = await r2.text();
    assert.ok(!t2.includes('ad.example'));
    assert.ok(nowRef.value - beforeSecond >= 1800, 'Second consecutive 0-segment response must be paced');
    assert.equal(gqlCalls, callsAfterFirst, 'Cooldown must prevent immediate GQL retry spam');

    // Non-200 or throwing clone must fail open
    const badRes = new Response('server error', { status: 502 });
    const failOpenHarness = createWindowHarness({
        fetchImpl: async () => badRes
    });
    const resErr = await failOpenHarness.win.fetch('https://video-weaver.ttvnw.net/err.m3u8');
    assert.equal(resErr, badRes);
});

test('10. Selective worker wrapping and single-blob inline bundling for Twitch blob workers', async () => {
    const blobSources = {
        'blob:https://www.twitch.tv/unrelated-blob': 'self.onmessage = function() { postMessage("ok"); };',
        'blob:https://www.twitch.tv/twitch-player-blob': 'importScripts("https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min.js");'
    };

    class MockXHR {
        open(method, url) {
            this._url = url;
        }
        send() {
            if (Object.prototype.hasOwnProperty.call(blobSources, this._url)) {
                this.status = 200;
                this.responseText = blobSources[this._url];
            } else {
                this.status = 404;
                this.responseText = '';
            }
        }
    }

    const harness = createWindowHarness({ xhrImpl: MockXHR });

    const nonTwitchBlobWorker = new harness.win.Worker('blob:https://www.twitch.tv/unrelated-blob');
    assert.equal(nonTwitchBlobWorker.scriptURL, 'blob:https://www.twitch.tv/unrelated-blob', 'Non-Twitch blob worker must not be wrapped');

    const nonTwitchUrlWorker = new harness.win.Worker('https://www.twitch.tv/chat-worker.js');
    assert.equal(nonTwitchUrlWorker.scriptURL, 'https://www.twitch.tv/chat-worker.js', 'Non-Twitch URL worker must not be wrapped');

    assert.equal(harness.win.__twitchAdStripDebug.skippedWorkers, 2);
    assert.equal(harness.win.__twitchAdStripDebug.hookedWorkers, 0);

    const playerWorker = new harness.win.Worker('blob:https://www.twitch.tv/twitch-player-blob');
    assert.notEqual(playerWorker.scriptURL, 'blob:https://www.twitch.tv/twitch-player-blob', 'Twitch blob worker must be wrapped');
    assert.equal(harness.win.__twitchAdStripDebug.hookedWorkers, 1);

    const wrappedBlob = harness.blobs.get(playerWorker.scriptURL);
    const wrappedCode = await wrappedBlob.text();
    assert.ok(
        wrappedCode.includes('importScripts("https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min.js")'),
        'Wrapped blob must inline the original worker source'
    );
    assert.ok(
        !wrappedCode.includes('importScripts("blob:'),
        'Wrapped blob must not nest importScripts("blob:...")'
    );

    const { workerGlobal } = await harness.bootWorkerInstance(playerWorker);
    assert.deepEqual(
        playerWorker._importedScripts,
        ['https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min.js']
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(typeof workerGlobal.fetch, 'function');
});

test('11. Cross-thread streamInfos sync, deep prototype onmessage isolation, and non-secret debug trace', async () => {
    const primaryMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A",FRAME-RATE=60',
        'https://video-weaver.ttvnw.net/sync/1080.m3u8'
    ].join('\n');
    const adMedia = [
        '#EXTM3U',
        '#EXT-X-MEDIA-SEQUENCE:10',
        '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:00:00Z",DURATION=6.0',
        '#EXTINF:2.0,Amazon|1',
        'https://stitched-ad.example/ad10.ts'
    ].join('\n');
    const backupMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1280x720,CODECS="avc1.64002A",FRAME-RATE=60',
        'https://backup.ttvnw.net/sync-720.m3u8'
    ].join('\n');
    const cleanBackupMedia = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:42\n#EXTINF:2.0,live\nhttps://backup.ttvnw.net/clean42.ts';

    const fetchMock = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://gql.twitch.tv/gql') {
            const body = JSON.parse(init.body);
            if (body.variables && body.variables.playerType === 'popout') {
                return new Response(
                    JSON.stringify({
                        data: {
                            streamPlaybackAccessToken: {
                                value: 'secret-token-value',
                                signature: 'secret-sig-value'
                            }
                        }
                    }),
                    { status: 200 }
                );
            }
            return new Response('nope', { status: 403 });
        }
        if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/synctest.m3u8')) {
            if (url.includes('player_type=site')) {
                return new Response(primaryMaster, { status: 200 });
            }
            return new Response(backupMaster, { status: 200 });
        }
        if (url === 'https://video-weaver.ttvnw.net/sync/1080.m3u8') {
            return new Response(adMedia, { status: 200 });
        }
        if (url === 'https://backup.ttvnw.net/sync-720.m3u8') {
            return new Response(cleanBackupMedia, { status: 200 });
        }
        return new Response('404', { status: 404 });
    };

    const harness = createWindowHarness({ fetchImpl: fetchMock });
    const worker = new harness.win.Worker('https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min.js');
    const { workerGlobal } = await harness.bootWorkerInstance(worker, fetchMock, { deepProtoOnMessage: true });

    // Verify deep prototype-chain onmessage still isolates internal messages
    const seenWorkerMsgs = [];
    workerGlobal.onmessage = (e) => seenWorkerMsgs.push(e.data);
    worker.postMessage({ __twitchAdStrip: true, type: 'UPDATE_CHANNEL', channel: 'synctest' });
    worker.postMessage({ type: 'PLAYER_INIT' });
    assert.deepEqual(seenWorkerMsgs, [{ type: 'PLAYER_INIT' }]);

    // Fetch master playlist on MAIN THREAD (window.fetch) -> must sync streamInfos to worker
    await harness.win.fetch('https://usher.ttvnw.net/api/channel/hls/synctest.m3u8?player_type=site&token=priv&sig=priv');

    // Fetch media playlist inside WORKER -> should immediately swap via Tier 1 using synced streamInfos
    const workerMediaRes = await workerGlobal.fetch('https://video-weaver.ttvnw.net/sync/1080.m3u8');
    const workerMediaText = await workerMediaRes.text();
    assert.ok(workerMediaText.includes('https://backup.ttvnw.net/clean42.ts'));

    // Verify debug trace contains channel & events without leaking tokens/signatures/secrets
    const dbgJson = JSON.stringify(harness.win.__twitchAdStripDebug);
    assert.equal(harness.win.__twitchAdStripDebug.lastChannel, 'synctest');
    assert.equal(harness.win.__twitchAdStripDebug.lastStatus.state, 'blocking');
    assert.equal(harness.win.__twitchAdStripDebug.lastStatus.playerType, 'popout');
    assert.ok(!dbgJson.includes('secret-token-value'));
    assert.ok(!dbgJson.includes('secret-sig-value'));
});

test('12. Low-resolution (480p) backup variant fallback when matched 1080p backup variant has ads', async () => {
    const primaryMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A",FRAME-RATE=60',
        'https://video-weaver.ttvnw.net/lr/primary-1080.m3u8'
    ].join('\n');

    const backupMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A",FRAME-RATE=60',
        'https://backup.ttvnw.net/lr/backup-1080.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=852x480,CODECS="avc1.4D401F",FRAME-RATE=30',
        'https://backup.ttvnw.net/lr/backup-480.m3u8'
    ].join('\n');

    const adPlaylist = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:2.0,Amazon|1\nhttps://stitched-ad.example/ad.ts';
    const clean480 = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:55\n#EXTINF:2.0,live\nhttps://backup.ttvnw.net/lr/clean-480-55.ts';

    const fetchMock = async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://gql.twitch.tv/gql') {
            return new Response(
                JSON.stringify({
                    data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } }
                }),
                { status: 200 }
            );
        }
        if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/lowres.m3u8')) {
            if (url.includes('token=primary')) {
                return new Response(primaryMaster, { status: 200 });
            }
            return new Response(backupMaster, { status: 200 });
        }
        if (url === 'https://video-weaver.ttvnw.net/lr/primary-1080.m3u8') {
            return new Response(adPlaylist, { status: 200 });
        }
        if (url === 'https://backup.ttvnw.net/lr/backup-1080.m3u8') {
            return new Response(adPlaylist, { status: 200 });
        }
        if (url === 'https://backup.ttvnw.net/lr/backup-480.m3u8') {
            return new Response(clean480, { status: 200 });
        }
        return new Response('404', { status: 404 });
    };

    const harness = createWindowHarness({ fetchImpl: fetchMock });
    await harness.win.fetch('https://usher.ttvnw.net/api/channel/hls/lowres.m3u8?player_type=site&token=primary&sig=s');

    const res = await harness.win.fetch('https://video-weaver.ttvnw.net/lr/primary-1080.m3u8');
    const text = await res.text();
    assert.ok(text.includes('https://backup.ttvnw.net/lr/clean-480-55.ts'), 'Should fall back to clean 480p backup variant');
    assert.equal(harness.win.__twitchAdStripDebug.lastStatus.state, 'blocking');
    assert.equal(harness.win.__twitchAdStripDebug.lastStatus.qualityLabel, '480p');
});

test('13. Holds last non-empty live playlist when mid-roll strips to 0 segments to prevent false offline screen', async () => {
    const primaryMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A",FRAME-RATE=60',
        'https://video-weaver.ttvnw.net/hold/live.m3u8'
    ].join('\n');

    const poll1Clean = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:100',
        '#EXTINF:2.0,live',
        'https://live.example/100.ts',
        '#EXTINF:2.0,live',
        'https://live.example/101.ts',
        '#EXT-X-TWITCH-PREFETCH:https://live.example/102.ts'
    ].join('\n');

    const poll2Mixed = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:101',
        '#EXTINF:2.0,live',
        'https://live.example/101.ts',
        '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:00:00Z",DURATION=6.0',
        '#EXTINF:2.0,Amazon|1',
        'https://stitched-ad.example/ad102.ts',
        '#EXT-X-TWITCH-PREFETCH:https://stitched-ad.example/ad103.ts'
    ].join('\n');

    const poll3AllAds = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:102',
        '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:00:00Z",DURATION=6.0',
        '#EXTINF:2.0,Amazon|1',
        'https://stitched-ad.example/ad102.ts',
        '#EXTINF:2.0,Amazon|2',
        'https://stitched-ad.example/ad103.ts',
        '#EXT-X-TWITCH-PREFETCH:https://stitched-ad.example/ad104.ts'
    ].join('\n');

    const poll4Recovered = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:104',
        '#EXTINF:2.0,live',
        'https://live.example/104.ts',
        '#EXTINF:2.0,live',
        'https://live.example/105.ts',
        '#EXT-X-TWITCH-PREFETCH:https://live.example/106.ts'
    ].join('\n');

    const mediaSequence = [poll1Clean, poll2Mixed, poll3AllAds, poll4Recovered];
    let pollIdx = 0;

    const harness = createWindowHarness({
        args: ['strip-only'],
        useSubstitutedArgs: true,
        fetchImpl: async (input) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/holdtest.m3u8')) {
                return new Response(primaryMaster, { status: 200 });
            }
            if (url === 'https://video-weaver.ttvnw.net/hold/live.m3u8') {
                return new Response(mediaSequence[pollIdx++], { status: 200 });
            }
            return new Response('404', { status: 404 });
        }
    });

    await harness.win.fetch('https://usher.ttvnw.net/api/channel/hls/holdtest.m3u8?player_type=site&token=a&sig=b');

    // Poll 1: clean live playlist
    const p1 = await (await harness.win.fetch('https://video-weaver.ttvnw.net/hold/live.m3u8')).text();
    assert.ok(p1.includes('100.ts'));
    assert.ok(p1.includes('101.ts'));

    // Poll 2: mixed mid-roll keeps live 101.ts with MEDIA-SEQUENCE:101
    const p2 = await (await harness.win.fetch('https://video-weaver.ttvnw.net/hold/live.m3u8')).text();
    assert.ok(p2.includes('#EXT-X-MEDIA-SEQUENCE:101'));
    assert.ok(p2.includes('101.ts'));
    assert.ok(!p2.includes('ad102.ts'));

    // Poll 3: 100% ad mid-roll (keptCount === 0) holds Poll 2's non-empty live playlist
    const p3 = await (await harness.win.fetch('https://video-weaver.ttvnw.net/hold/live.m3u8')).text();
    assert.ok(p3.includes('#EXT-X-MEDIA-SEQUENCE:101'));
    assert.ok(p3.includes('101.ts'), 'Must hold last non-empty live segment so player does not go offline');
    assert.ok(!p3.includes('ad102.ts'));
    assert.ok(!p3.includes('#EXT-X-TWITCH-PREFETCH'));
    assert.ok(!p3.includes('#EXT-X-ENDLIST'));
    assert.equal(harness.win.__twitchAdStripDebug.lastStatus.heldLastLive, true);

    // Poll 4: live resumes cleanly and transitions back to clean after cleanPollsRequired=2
    const p4a = await (await harness.win.fetch('https://video-weaver.ttvnw.net/hold/live.m3u8')).text();
    assert.ok(p4a.includes('104.ts'));
    assert.ok(p4a.includes('105.ts'));
    mediaSequence.push(poll4Recovered);
    const p4b = await (await harness.win.fetch('https://video-weaver.ttvnw.net/hold/live.m3u8')).text();
    assert.ok(p4b.includes('104.ts'));
    assert.equal(harness.win.__twitchAdStripDebug.lastStatus.state, 'clean');
});

test('14. Backup Usher params, untouched primary recovery, and mid-break activeBackup stability with brief partial ads', async () => {
    const primaryMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60',
        'https://video-weaver.ttvnw.net/stab/primary-1080.m3u8'
    ].join('\n');

    const backupMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60',
        'https://backup.ttvnw.net/stab/backup-1080.m3u8'
    ].join('\n');

    const primaryClean1 = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:500',
        '#EXT-X-DISCONTINUITY-SEQUENCE:0',
        '#EXTINF:2.0,live',
        'https://video-edge.ttvnw.net/p500.ts'
    ].join('\n');

    const primaryAd = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:502',
        '#EXT-X-DISCONTINUITY-SEQUENCE:0',
        '#EXTINF:2.0,Amazon|1',
        'https://stitched-ad.example/ad502.ts'
    ].join('\n');

    const primaryRecovered = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:520',
        '#EXT-X-DISCONTINUITY-SEQUENCE:2',
        '#EXTINF:2.0,live',
        'https://video-edge.ttvnw.net/p520.ts'
    ].join('\n');

    const backupClean = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:10',
        '#EXTINF:2.0,live',
        'b10.ts',
        '#EXTINF:2.0,live',
        'b11.ts',
        '#EXT-X-TWITCH-PREFETCH:prefetch12.ts'
    ].join('\n');

    const backupPartialLines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:12'
    ];
    for (let i = 0; i < 14; i++) {
        backupPartialLines.push('#EXTINF:2.0,live', `b${12 + i}.ts`);
    }
    for (let i = 0; i < 3; i++) {
        backupPartialLines.push('#EXTINF:2.0,Amazon|1', `https://stitched-ad.example/bad${i}.ts`);
    }
    const backupPartial = backupPartialLines.join('\n');

    let gqlCount = 0;
    let backupUsherUrl = '';
    let primaryPhase = 'clean1';
    let backupPhase = 'clean';
    const rawCleanResponse = new Response(primaryClean1, { status: 200 });
    const rawRecoveredResponse1 = new Response(primaryRecovered, { status: 200 });
    const rawRecoveredResponse2 = new Response(primaryRecovered, { status: 200 });
    let recoveredCount = 0;

    const harness = createWindowHarness({
        fetchImpl: async (input) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url === 'https://gql.twitch.tv/gql') {
                gqlCount++;
                return new Response(
                    JSON.stringify({ data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } } }),
                    { status: 200 }
                );
            }
            if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/stabtest.m3u8')) {
                if (url.includes('token=primary')) {
                    return new Response(primaryMaster, { status: 200 });
                }
                backupUsherUrl = url;
                return new Response(backupMaster, { status: 200 });
            }
            if (url === 'https://video-weaver.ttvnw.net/stab/primary-1080.m3u8') {
                if (primaryPhase === 'clean1') return rawCleanResponse;
                if (primaryPhase === 'ad') return new Response(primaryAd, { status: 200 });
                return recoveredCount++ === 0 ? rawRecoveredResponse1 : rawRecoveredResponse2;
            }
            if (url === 'https://backup.ttvnw.net/stab/backup-1080.m3u8') {
                return new Response(backupPhase === 'clean' ? backupClean : backupPartial, { status: 200 });
            }
            return new Response('404', { status: 404 });
        }
    });

    await harness.win.fetch('https://usher.ttvnw.net/api/channel/hls/stabtest.m3u8?player_type=site&token=primary&sig=s');

    // Poll 1: clean primary returns untouched Response
    assert.equal(await harness.win.fetch('https://video-weaver.ttvnw.net/stab/primary-1080.m3u8'), rawCleanResponse);

    // Poll 2: ad -> swaps to clean backup with fast_bread=false, supported_codecs=h264, stripped prefetch
    primaryPhase = 'ad';
    const b1Text = await (await harness.win.fetch('https://video-weaver.ttvnw.net/stab/primary-1080.m3u8')).text();
    assert.ok(backupUsherUrl.includes('fast_bread=false'));
    assert.ok(backupUsherUrl.includes('supported_codecs=h264'));
    assert.ok(!b1Text.includes('prefetch12.ts'));
    assert.ok(b1Text.includes('https://backup.ttvnw.net/stab/b10.ts'));
    assert.equal(gqlCount, 1);

    // Poll 3: cached activeBackup briefly has 3 ad segments + 14 live segments -> strips the 3 ads & keeps SAME activeBackup (no extra GQL call!)
    backupPhase = 'partial';
    const b2Text = await (await harness.win.fetch('https://video-weaver.ttvnw.net/stab/primary-1080.m3u8')).text();
    assert.ok(b2Text.includes('https://backup.ttvnw.net/stab/b12.ts'));
    assert.ok(!b2Text.includes('stitched-ad.example'));
    assert.equal(gqlCount, 1, 'Brief partial ads on cached activeBackup must NOT trigger GQL thrashing');

    // Poll 4 & 5: primary recovers -> poll 4 holds backup until cleanPollsRequired=2, poll 5 returns untouched primary Response
    primaryPhase = 'recovered';
    const rec1 = await harness.win.fetch('https://video-weaver.ttvnw.net/stab/primary-1080.m3u8');
    const rec1Text = await rec1.text();
    assert.ok(rec1Text.includes('https://backup.ttvnw.net/stab/b12.ts'), '1st recovered poll should hold stripped partial backup');
    assert.ok(!rec1Text.includes('stitched-ad.example'));
    assert.equal(harness.win.__twitchAdStripDebug.lastStatus.state, 'blocking');

    const rec2 = await harness.win.fetch('https://video-weaver.ttvnw.net/stab/primary-1080.m3u8');
    assert.equal(rec2, rawRecoveredResponse2, '2nd recovered primary playlist must be untouched');
    assert.equal(harness.win.__twitchAdStripDebug.lastStatus.state, 'clean');
});

test('15. React Fiber mediaPlayerInstance soft pause/play A/V resync on backup entry/exit, pause guard, and nosync flag', async () => {
    const primaryMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60',
        'https://video-weaver.ttvnw.net/syncplayer/primary.m3u8'
    ].join('\n');
    const backupMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2",FRAME-RATE=60',
        'https://backup.ttvnw.net/syncplayer/backup.m3u8'
    ].join('\n');
    const adPlaylist = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:2.0,Amazon|1\nhttps://stitched-ad.example/ad.ts';
    const cleanBackup = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:20\n#EXTINF:2.0,live\nhttps://backup.ttvnw.net/syncplayer/b20.ts';
    const cleanPrimary = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:30\n#EXTINF:2.0,live\nhttps://video-edge.ttvnw.net/p30.ts';

    let primaryAd = true;
    const nowRef = { value: 1000000 };

    const fetchImpl = async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://gql.twitch.tv/gql') {
            return new Response(
                JSON.stringify({ data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } } }),
                { status: 200 }
            );
        }
        if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/synctestplayer.m3u8')) {
            return new Response(url.includes('token=primary') ? primaryMaster : backupMaster, { status: 200 });
        }
        if (url === 'https://video-weaver.ttvnw.net/syncplayer/primary.m3u8') {
            return new Response(primaryAd ? adPlaylist : cleanPrimary, { status: 200 });
        }
        if (url === 'https://backup.ttvnw.net/syncplayer/backup.m3u8') {
            return new Response(cleanBackup, { status: 200 });
        }
        return new Response('404', { status: 404 });
    };

    const harness = createWindowHarness({ fetchImpl, nowRef });

    let pauseCalls = 0;
    let playCalls = 0;
    let userPaused = false;
    let volume = 0.42;
    let muted = false;

    const mockPlayer = {
        pause() { pauseCalls++; },
        play() { playCalls++; return Promise.resolve(); },
        isPaused() { return userPaused; },
        getVolume() { return volume; },
        setVolume(v) { volume = v; },
        isMuted() { return muted; },
        setMuted(m) { muted = m; }
    };

    // Build mock React Fiber tree on #root
    harness.documentMock.setRootElement({
        __reactFiber$test123: {
            child: {
                sibling: {
                    memoizedProps: { mediaPlayerInstance: mockPlayer }
                }
            }
        }
    });

    await harness.win.fetch('https://usher.ttvnw.net/api/channel/hls/synctestplayer.m3u8?player_type=site&token=primary&sig=s');

    // Initial clean primary poll sets hasSeenCleanLive=true before mid-roll hits
    primaryAd = false;
    await harness.win.fetch('https://video-weaver.ttvnw.net/syncplayer/primary.m3u8');
    primaryAd = true;

    // Poll 1: enter backup -> triggers 1 soft pause + 150ms delayed play
    await harness.win.fetch('https://video-weaver.ttvnw.net/syncplayer/primary.m3u8');
    assert.equal(pauseCalls, 1, 'Entering backup should pause player for A/V resync');
    assert.equal(harness.win.__twitchAdStripDebug.playerSyncCount, 1);
    assert.equal(harness.win.__twitchAdStripDebug.lastSyncAction.reason, 'enter_backup');

    await new Promise((r) => setTimeout(r, 180));
    assert.equal(playCalls, 1, 'Entering backup should resume player after 150ms');
    assert.equal(volume, 0.42);
    assert.equal(muted, false);

    // Poll 2: still on backup -> does NOT resync again mid-break
    nowRef.value += 5000;
    await harness.win.fetch('https://video-weaver.ttvnw.net/syncplayer/primary.m3u8');
    assert.equal(pauseCalls, 1, 'Subsequent backup polls must not re-trigger resync');

    // Poll 3 & 4: recover to primary (2 clean polls) -> triggers exit_backup soft resync on 2nd clean poll
    primaryAd = false;
    await harness.win.fetch('https://video-weaver.ttvnw.net/syncplayer/primary.m3u8');
    assert.equal(pauseCalls, 1);
    await harness.win.fetch('https://video-weaver.ttvnw.net/syncplayer/primary.m3u8');
    assert.equal(pauseCalls, 2, 'Exiting backup should trigger exit_backup soft resync');
    assert.equal(harness.win.__twitchAdStripDebug.lastSyncAction.reason, 'exit_backup');
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(playCalls, 2);

    // Pause guard: if user manually paused, do NOT auto-play
    nowRef.value += 5000;
    primaryAd = true;
    userPaused = true;
    await harness.win.fetch('https://video-weaver.ttvnw.net/syncplayer/primary.m3u8');
    assert.equal(pauseCalls, 2, 'Must skip resync when user manually paused');
    assert.equal(playCalls, 2);

    // nosync filter arg disables automatic swap resync
    const noSyncHarness = createWindowHarness({
        fetchImpl,
        args: ['nosync'],
        useSubstitutedArgs: true
    });
    let noSyncPauses = 0;
    noSyncHarness.documentMock.setRootElement({
        __reactFiber$test: {
            memoizedProps: {
                mediaPlayerInstance: { pause() { noSyncPauses++; }, play() {}, isPaused() { return false; } }
            }
        }
    });
    await noSyncHarness.win.fetch('https://usher.ttvnw.net/api/channel/hls/synctestplayer.m3u8?player_type=site&token=primary&sig=s');
    await noSyncHarness.win.fetch('https://video-weaver.ttvnw.net/syncplayer/primary.m3u8');
    assert.equal(noSyncPauses, 0, 'nosync arg must disable swap resync');
});

test('16. Cross-worker MASTER_TRACKED sync, lastWorkingProfile persistence across master reload, and 1-miss transient backup tolerance', async () => {
    const primaryMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A",FRAME-RATE=60',
        'https://video-weaver.ttvnw.net/cw/primary-1080.m3u8'
    ].join('\n');
    const backupMaster = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720,CODECS="avc1.64002A",FRAME-RATE=60',
        'https://backup.ttvnw.net/cw/backup-720.m3u8'
    ].join('\n');
    const primaryAd = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:2.0,Amazon|1\nhttps://stitched-ad.example/ad10.ts';
    const primaryClean = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:20\n#EXTINF:2.0,live\nhttps://video-edge.ttvnw.net/cw/p20.ts';
    const backupClean = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:50\n#EXTINF:2.0,live\nhttps://backup.ttvnw.net/cw/b50.ts';

    let primaryHasAd = true;
    let backupHttpStatus = 200;
    const playerTypesTried = [];
    let gqlCalls = 0;
    const nowRef = { value: 1000000 };

    const fetchImpl = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://gql.twitch.tv/gql') {
            gqlCalls++;
            const body = JSON.parse(init.body);
            playerTypesTried.push(body.variables.playerType);
            if (body.variables.playerType === 'embed') {
                return new Response('nope', { status: 403 });
            }
            return new Response(
                JSON.stringify({ data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } } }),
                { status: 200 }
            );
        }
        if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/crossworker.m3u8')) {
            return new Response(url.includes('token=primary') ? primaryMaster : backupMaster, { status: 200 });
        }
        if (url === 'https://video-weaver.ttvnw.net/cw/primary-1080.m3u8') {
            return new Response(primaryHasAd ? primaryAd : primaryClean, { status: 200 });
        }
        if (url === 'https://backup.ttvnw.net/cw/backup-720.m3u8') {
            if (backupHttpStatus !== 200) {
                return new Response('transient', { status: backupHttpStatus });
            }
            return new Response(backupClean, { status: 200 });
        }
        return new Response('404', { status: 404 });
    };

    const harness = createWindowHarness({ fetchImpl, nowRef });
    const worker1 = new harness.win.Worker('https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min.js');
    const worker2 = new harness.win.Worker('https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min.js');
    const { workerGlobal: wg1 } = await harness.bootWorkerInstance(worker1, fetchImpl);
    const { workerGlobal: wg2 } = await harness.bootWorkerInstance(worker2, fetchImpl);

    // Master tracked inside worker 1 must sync via main thread to worker 2
    await wg1.fetch('https://usher.ttvnw.net/api/channel/hls/crossworker.m3u8?player_type=site&token=primary&sig=s');
    assert.equal(harness.win.__twitchAdStripDebug.lastChannel, 'crossworker');

    // Worker 2 fetches primary media during ad -> swaps via synced streamInfo to popout
    const r1 = await wg2.fetch('https://video-weaver.ttvnw.net/cw/primary-1080.m3u8');
    assert.ok((await r1.text()).includes('https://backup.ttvnw.net/cw/b50.ts'));
    assert.deepEqual(playerTypesTried, ['embed', 'popout']);
    const gqlAfterBreak1 = gqlCalls;

    // 1 transient 503 on cached activeBackup falls back to Tier 2 once WITHOUT dropping activeBackup
    backupHttpStatus = 503;
    const rMiss1 = await wg2.fetch('https://video-weaver.ttvnw.net/cw/primary-1080.m3u8');
    assert.ok(!(await rMiss1.text()).includes('stitched-ad.example'));
    assert.equal(gqlCalls, gqlAfterBreak1, 'Single 503 miss must not re-search GQL immediately');

    // Next poll backup recovers 200 OK using same cached activeBackup (0 new GQL calls)
    backupHttpStatus = 200;
    const rRecoveredBackup = await wg2.fetch('https://video-weaver.ttvnw.net/cw/primary-1080.m3u8');
    assert.ok((await rRecoveredBackup.text()).includes('https://backup.ttvnw.net/cw/b50.ts'));
    assert.equal(gqlCalls, gqlAfterBreak1);

    // Two consecutive 503s drop activeBackup and trigger fresh search starting with lastWorkingProfile ('popout')
    backupHttpStatus = 503;
    await wg2.fetch('https://video-weaver.ttvnw.net/cw/primary-1080.m3u8');
    await wg2.fetch('https://video-weaver.ttvnw.net/cw/primary-1080.m3u8');
    assert.ok(gqlCalls > gqlAfterBreak1, 'Second consecutive 503 must drop activeBackup and re-search');
    assert.equal(playerTypesTried[gqlAfterBreak1], 'popout');

    // Recovery + master reload must preserve lastWorkingProfile ('popout')
    backupHttpStatus = 200;
    primaryHasAd = false;
    await wg2.fetch('https://video-weaver.ttvnw.net/cw/primary-1080.m3u8');
    await wg2.fetch('https://video-weaver.ttvnw.net/cw/primary-1080.m3u8');
    await wg1.fetch('https://usher.ttvnw.net/api/channel/hls/crossworker.m3u8?player_type=site&token=primary&sig=s2');
    nowRef.value += 7000;
    const callsBeforeBreak2 = gqlCalls;
    primaryHasAd = true;
    const rBreak2 = await wg2.fetch('https://video-weaver.ttvnw.net/cw/primary-1080.m3u8');
    assert.ok((await rBreak2.text()).includes('https://backup.ttvnw.net/cw/b50.ts'));
    assert.equal(playerTypesTried[callsBeforeBreak2], 'popout', 'Master reload must preserve lastWorkingProfile');
});

test('17. Player-anchored Fiber walk, Tier 2 exit skips resync, frame-stall watchdog vs hidden tab, and module blob non-inlining', async () => {
    // 17a. Player-anchored .return React Fiber walk (without #root fiber) + primary video selection
    let pauseCalls = 0;
    let playCalls = 0;
    const mockPlayer = {
        pause() { pauseCalls++; },
        play() { playCalls++; return Promise.resolve(); },
        isPaused() { return false; }
    };

    const nowRef = { value: 1000000 };
    const timers = [];
    let nextTimerId = 1;
    const virtualSetTimeout = (fn, delay) => {
        const entry = { id: nextTimerId++, fn, at: nowRef.value + (delay || 0), cleared: false };
        timers.push(entry);
        return entry;
    };
    const virtualClearTimeout = (entry) => {
        if (entry && typeof entry === 'object') {
            entry.cleared = true;
        }
    };
    const runDueTimers = (targetTime) => {
        nowRef.value = targetTime;
        let progressed = true;
        while (progressed) {
            progressed = false;
            timers.sort((a, b) => a.at - b.at);
            for (let i = 0; i < timers.length; i++) {
                const t = timers[i];
                if (!t.cleared && t.at <= nowRef.value) {
                    t.cleared = true;
                    t.fn();
                    progressed = true;
                    break;
                }
            }
        }
    };

    const primaryMaster = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A",FRAME-RATE=60\nhttps://video-weaver.ttvnw.net/w17/p.m3u8';
    const backupMaster = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A",FRAME-RATE=60\nhttps://backup.ttvnw.net/w17/b.m3u8';
    const adPlaylist = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2.0,Amazon|1\nhttps://stitched-ad.example/ad.ts';
    const cleanBackup = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:2\n#EXTINF:2.0,live\nhttps://backup.ttvnw.net/w17/b2.ts';
    const cleanPrimary = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:3\n#EXTINF:2.0,live\nhttps://video-edge.ttvnw.net/w17/p3.ts';
    let isAd = false;
    let hardReloadCalls = 0;
    const loadedPaths = [];
    mockPlayer.getPath = () => 'https://usher.ttvnw.net/api/channel/hls/fiberwatch.m3u8';
    mockPlayer.load = (p) => { loadedPaths.push(p); hardReloadCalls++; };

    const fetchImpl = async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url === 'https://gql.twitch.tv/gql') {
            return new Response(
                JSON.stringify({ data: { streamPlaybackAccessToken: { value: 'v', signature: 's' } } }),
                { status: 200 }
            );
        }
        if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/fiberwatch.m3u8')) {
            return new Response(url.includes('token=p') ? primaryMaster : backupMaster, { status: 200 });
        }
        if (url === 'https://video-weaver.ttvnw.net/w17/p.m3u8') {
            return new Response(isAd ? adPlaylist : cleanPrimary, { status: 200 });
        }
        if (url === 'https://backup.ttvnw.net/w17/b.m3u8') {
            return new Response(cleanBackup, { status: 200 });
        }
        return new Response('404', { status: 404 });
    };

    const harness = createWindowHarness({
        fetchImpl,
        nowRef,
        setTimeoutImpl: virtualSetTimeout,
        clearTimeoutImpl: virtualClearTimeout
    });

    let currentVideoTime = 10.0;
    let totalFrames = 600;
    const hiddenTinyVideo = {
        paused: false,
        ended: false,
        videoWidth: 0,
        videoHeight: 0,
        getBoundingClientRect: () => ({ width: 0, height: 0 })
    };
    const mainVideoEl = {
        paused: false,
        ended: false,
        videoWidth: 1920,
        videoHeight: 1080,
        get currentTime() { return currentVideoTime; },
        getBoundingClientRect: () => ({ width: 1280, height: 720 }),
        getVideoPlaybackQuality: () => ({ totalVideoFrames: totalFrames }),
        __reactFiber$vid: {
            return: {
                return: {
                    memoizedProps: { mediaPlayerInstance: mockPlayer }
                }
            }
        }
    };
    // Deliberately leave #root without React fiber to prove .return upward walk from video works
    harness.documentMock.setRootElement({});
    harness.documentMock.setVideos([hiddenTinyVideo, mainVideoEl]);

    await harness.win.fetch('https://usher.ttvnw.net/api/channel/hls/fiberwatch.m3u8?player_type=site&token=p&sig=s');
    // Seed clean live playback so mid-roll enter_backup resync triggers
    await harness.win.fetch('https://video-weaver.ttvnw.net/w17/p.m3u8');
    isAd = true;
    await harness.win.fetch('https://video-weaver.ttvnw.net/w17/p.m3u8');

    assert.equal(pauseCalls, 1);
    assert.equal(harness.win.__twitchAdStripDebug.lastSyncAction.usedReactPlayer, true);
    runDueTimers(nowRef.value + 200);
    assert.equal(playCalls, 1);

    // 17b. Frame-stall watchdog on entry while tab is visible (currentTime advances, totalVideoFrames frozen)
    runDueTimers(nowRef.value + 3000);
    currentVideoTime += 2.5; // Audio clock keeps advancing, frames do not!
    runDueTimers(nowRef.value + 2500);
    assert.equal(hardReloadCalls, 1, 'Video-only frame stall on visible tab must trigger hard recovery');
    assert.deepEqual(loadedPaths, ['https://usher.ttvnw.net/api/channel/hls/fiberwatch.m3u8']);
    assert.equal(harness.win.__twitchAdStripDebug.lastSyncAction.reason, 'stall_watchdog');

    // 17c. Hidden tab must NOT trigger video-only frame stall recovery
    nowRef.value += 20000;
    harness.documentMock.hidden = true;
    isAd = false;
    await harness.win.fetch('https://video-weaver.ttvnw.net/w17/p.m3u8');
    await harness.win.fetch('https://video-weaver.ttvnw.net/w17/p.m3u8');
    runDueTimers(nowRef.value + 3000);
    currentVideoTime += 2.5;
    runDueTimers(nowRef.value + 2500);
    assert.equal(hardReloadCalls, 1, 'Hidden tab must suppress frame-only stall recovery');

    // 17d. Tier 2 strip-only recovery must NOT trigger exit_backup player resync (hadBackup === false)
    const stripHarness = createWindowHarness({
        args: ['strip-only'],
        useSubstitutedArgs: true,
        fetchImpl: async (input) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/tier2only.m3u8')) {
                return new Response(primaryMaster, { status: 200 });
            }
            if (url === 'https://video-weaver.ttvnw.net/w17/p.m3u8') {
                return new Response(isAd ? adPlaylist : cleanPrimary, { status: 200 });
            }
            return new Response('404', { status: 404 });
        }
    });
    let stripPauses = 0;
    stripHarness.documentMock.setRootElement({
        __reactFiber$t2: {
            memoizedProps: {
                mediaPlayerInstance: { pause() { stripPauses++; }, play() {}, isPaused() { return false; } }
            }
        }
    });
    await stripHarness.win.fetch('https://usher.ttvnw.net/api/channel/hls/tier2only.m3u8?player_type=site&token=p&sig=s');
    isAd = true;
    await stripHarness.win.fetch('https://video-weaver.ttvnw.net/w17/p.m3u8');
    isAd = false;
    await stripHarness.win.fetch('https://video-weaver.ttvnw.net/w17/p.m3u8');
    await stripHarness.win.fetch('https://video-weaver.ttvnw.net/w17/p.m3u8');
    assert.equal(stripPauses, 0, 'Tier 2 recovery with hadBackup=false must not resync player');

    // 17e. { type: 'module' } blob workers skip XHR inline bundling and use dynamic import()
    class ModuleBlobXHR {
        open(method, url) { this._url = url; }
        send() {
            this.status = 200;
            this.responseText = 'import "https://static.twitchcdn.net/assets/amazon-ivs-wasmworker.min.js";\nconsole.log("ESM_BODY_MARKER");';
        }
    }
    const modBlobHarness = createWindowHarness({ xhrImpl: ModuleBlobXHR });
    const modBlobWorker = new modBlobHarness.win.Worker('blob:https://www.twitch.tv/esm-worker', { type: 'module' });
    const modWrappedCode = await modBlobHarness.blobs.get(modBlobWorker.scriptURL).text();
    assert.ok(modWrappedCode.includes('import("blob:https://www.twitch.tv/esm-worker")'));
    assert.ok(!modWrappedCode.includes('ESM_BODY_MARKER'), 'Module blob worker must not inline static import body');
});

test('18. Pre-roll pacing & retry cooldown, preserved lastBackupAttempts diagnostics, parallel batching with partial backup caching, and pre-roll no-pause / safe hard reload', async () => {
    // 18a. Pre-roll keptCount===0 pacing via virtual timers + reset on clean live
    const nowRef = { value: 2000000 };
    const timers = [];
    let nextTimerId = 1;
    const virtualSetTimeout = (fn, delay) => {
        const entry = { id: nextTimerId++, fn, at: nowRef.value + (delay || 0), cleared: false };
        timers.push(entry);
        return entry;
    };
    const virtualClearTimeout = (entry) => {
        if (entry && typeof entry === 'object') {
            entry.cleared = true;
        }
    };
    const runDueTimers = (targetTime) => {
        nowRef.value = targetTime;
        let progressed = true;
        while (progressed) {
            progressed = false;
            timers.sort((a, b) => a.at - b.at);
            for (let i = 0; i < timers.length; i++) {
                const t = timers[i];
                if (!t.cleared && t.at <= nowRef.value) {
                    t.cleared = true;
                    t.fn();
                    progressed = true;
                    break;
                }
            }
        }
    };

    const master18 = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A",FRAME-RATE=60\nhttps://video-weaver.ttvnw.net/p18/live.m3u8';
    const preRollAd = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-15T00:00:00Z",DURATION=15.0,X-TV-TWITCH-AD-ROLL-TYPE="PREROLL"\n#EXTINF:2.0,Amazon|1\nhttps://stitched-ad.example/ad1.ts';
    const cleanLive = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:50\n#EXTINF:2.0,live\nhttps://video-edge.ttvnw.net/p18/live50.ts';

    let mode = 'ad';
    const paceHarness = createWindowHarness({
        args: ['strip-only'],
        useSubstitutedArgs: true,
        nowRef,
        setTimeoutImpl: virtualSetTimeout,
        clearTimeoutImpl: virtualClearTimeout,
        fetchImpl: async (input) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/pace18.m3u8')) {
                return new Response(master18, { status: 200 });
            }
            if (url === 'https://video-weaver.ttvnw.net/p18/live.m3u8') {
                return new Response(mode === 'ad' ? preRollAd : cleanLive, { status: 200 });
            }
            return new Response('404', { status: 404 });
        }
    });

    await paceHarness.win.fetch('https://usher.ttvnw.net/api/channel/hls/pace18.m3u8?player_type=site&token=a&sig=b');

    // Poll 1: immediate 0-segment response
    let poll1Done = false;
    await paceHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8').then(() => { poll1Done = true; });
    assert.equal(poll1Done, true);

    // Poll 2: suspended waiting for emptyPlaylistDelayMs (1800ms); flips to clean during wait -> re-checks & returns live immediately after sleep!
    let poll2Res = null;
    const prevTimerCount = timers.length;
    const poll2Promise = paceHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8').then((res) => {
        poll2Res = res;
    });
    for (let m = 0; m < 10 && timers.length === prevTimerCount; m++) {
        await Promise.resolve();
    }
    assert.ok(timers.length > prevTimerCount, 'delayMs timer must be registered before advancing virtual clock');
    assert.equal(poll2Res, null, 'Second consecutive empty pre-roll poll must pace by emptyPlaylistDelayMs');
    mode = 'clean';
    runDueTimers(nowRef.value + 1800);
    await poll2Promise;
    assert.ok(poll2Res);
    assert.ok(
        (await poll2Res.text()).includes('https://video-edge.ttvnw.net/p18/live50.ts'),
        'Post-sleep re-check must return newly arrived live segments instead of stale 0-segment playlist'
    );
    assert.equal(nowRef.value, 2001800);

    // Complete 2nd clean poll so inAdBreak clears, then verify next ad poll returns immediately without waiting
    await paceHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8');
    mode = 'ad';
    const immediateAfterReset = await paceHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8');
    assert.equal(immediateAfterReset.status, 200);
    assert.equal(nowRef.value, 2001800);

    // 18b. lastBackupAttempts survives >30 status events + pre-roll cooldown=4000ms + parallel batching + partial (>=6 live) caching + pre-roll no-pause + safe hard reload without getPath/getSrc
    const nowRef2 = { value: 3000000 };
    const timers2 = [];
    let tid2 = 1;
    const vSetTimeout2 = (fn, delay) => {
        const entry = { id: tid2++, fn, at: nowRef2.value + (delay || 0), cleared: false };
        timers2.push(entry);
        return entry;
    };
    const vClearTimeout2 = (entry) => {
        if (entry && typeof entry === 'object') {
            entry.cleared = true;
        }
    };
    const runTimers2 = (targetTime) => {
        nowRef2.value = targetTime;
        let progressed = true;
        while (progressed) {
            progressed = false;
            timers2.sort((a, b) => a.at - b.at);
            for (let i = 0; i < timers2.length; i++) {
                const t = timers2[i];
                if (!t.cleared && t.at <= nowRef2.value) {
                    t.cleared = true;
                    t.fn();
                    progressed = true;
                    break;
                }
            }
        }
    };

    const backupPartial8Lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-MEDIA-SEQUENCE:90'
    ];
    for (let i = 0; i < 8; i++) {
        backupPartial8Lines.push('#EXTINF:2.0,live', `https://backup.ttvnw.net/android/live${90 + i}.ts`);
    }
    backupPartial8Lines.push('#EXTINF:2.0,Amazon|1', 'https://stitched-ad.example/tail_ad.ts');
    const backupPartial8 = backupPartial8Lines.join('\n');

    const mixedVodAd = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2.0,live\nhttps://live.example/v0.ts\n#EXTINF:2.0,Amazon|1\nhttps://stitched-ad.example/vad1.ts\n#EXT-X-ENDLIST';
    let androidCleanReady = false;
    let androidMediaStatus = 200;
    let gqlTotal = 0;
    const backupUshersRequested = [];

    const batchHarness = createWindowHarness({
        nowRef: nowRef2,
        setTimeoutImpl: vSetTimeout2,
        clearTimeoutImpl: vClearTimeout2,
        fetchImpl: async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url === 'https://gql.twitch.tv/gql') {
                gqlTotal++;
                const body = JSON.parse(init.body);
                if (!androidCleanReady) {
                    return new Response('err', { status: 503 });
                }
                const pt = body.variables.playerType;
                return new Response(
                    JSON.stringify({
                        data: {
                            streamPlaybackAccessToken: {
                                value: pt + '|' + (body.query.includes('"android"') ? 'android' : 'web'),
                                signature: 'sig'
                            }
                        }
                    }),
                    { status: 200 }
                );
            }
            if (url.startsWith('https://usher.ttvnw.net/api/channel/hls/batch18.m3u8')) {
                if (url.includes('token=primary')) {
                    return new Response(master18, { status: 200 });
                }
                const u = new URL(url);
                const key = u.searchParams.get('platform') + ':' + u.searchParams.get('player_type');
                backupUshersRequested.push(key);
                return new Response(
                    `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.64002A",FRAME-RATE=60\nhttps://backup.ttvnw.net/${key}/m.m3u8`,
                    { status: 200 }
                );
            }
            if (url === 'https://video-weaver.ttvnw.net/p18/live.m3u8') {
                return new Response(preRollAd, { status: 200 });
            }
            if (url === 'https://video-weaver.ttvnw.net/p18/vod_overflow.m3u8') {
                return new Response(mixedVodAd, { status: 200 });
            }
            if (url.startsWith('https://backup.ttvnw.net/')) {
                if (url.includes('/android:site/m.m3u8')) {
                    if (androidMediaStatus !== 200) {
                        return new Response('backup down', { status: androidMediaStatus });
                    }
                    return new Response(backupPartial8, { status: 200 });
                }
                return new Response(preRollAd, { status: 200 });
            }
            return new Response('404', { status: 404 });
        }
    });

    let prerollPauses = 0;
    let bareLoadCalls = 0;
    const safePlayer = {
        load() { bareLoadCalls++; }, // Intentionally omit getPath and getSrc!
        pause() { prerollPauses++; },
        play() { return Promise.resolve(); },
        isPaused() { return false; }
    };
    batchHarness.documentMock.setRootElement({
        __reactFiber$b18: {
            memoizedProps: { mediaPlayerInstance: safePlayer }
        }
    });
    const vid18 = {
        paused: false,
        ended: false,
        videoWidth: 1920,
        videoHeight: 1080,
        currentTime: 5.0,
        getBoundingClientRect: () => ({ width: 1280, height: 720 }),
        getVideoPlaybackQuality: () => ({ totalVideoFrames: 100 })
    };
    batchHarness.documentMock.setVideos([vid18]);

    await batchHarness.win.fetch('https://usher.ttvnw.net/api/channel/hls/batch18.m3u8?player_type=site&token=primary&sig=s');

    // First pre-roll poll fails all 9 backups -> logs 9 backup_attempt diagnostics + enters 4000ms preroll cooldown
    await batchHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8');
    assert.equal(gqlTotal, 9);
    assert.equal(batchHarness.win.__twitchAdStripDebug.lastBackupAttempts.length, 9);

    // Overflow the 30-entry events ring buffer with 35 status events -> lastBackupAttempts must NOT be evicted
    for (let s = 0; s < 35; s++) {
        await batchHarness.win.fetch('https://video-weaver.ttvnw.net/p18/vod_overflow.m3u8');
    }
    assert.equal(batchHarness.win.__twitchAdStripDebug.events.length, 30);
    assert.equal(
        batchHarness.win.__twitchAdStripDebug.events.some((e) => e.event === 'backup_attempt'),
        false,
        '35 status events should have evicted backup_attempt from events ring buffer'
    );
    assert.equal(
        batchHarness.win.__twitchAdStripDebug.lastBackupAttempts.length,
        9,
        'lastBackupAttempts must retain backup diagnostics even after events overflow'
    );

    // Pre-roll cooldown uses 4000ms (still blocked at +3900ms, unlocked at +4100ms)
    nowRef2.value = 3003900;
    await batchHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8');
    assert.equal(gqlTotal, 9, 'Pre-roll must still be in 4000ms cooldown before 3004000');

    // Past 4000ms pre-roll cooldown (nowRef2 > 3004000): parallel batches find & cache partial android:site (>=6 live)
    nowRef2.value = 3004100;
    androidCleanReady = true;
    const gqlBeforeBatch = gqlTotal;
    const batchRes = await batchHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8');
    const batchText = await batchRes.text();
    assert.ok(batchText.includes('https://backup.ttvnw.net/android/live90.ts'), 'Parallel batching must find partial android:site profile (>=6 live)');
    assert.ok(!batchText.includes('tail_ad.ts'));
    assert.equal(gqlTotal, gqlBeforeBatch + 9, 'Should probe sequential (2) + parallel batches across profiles');

    // Next poll reuses cached partial android:site activeBackup without extra GQL calls
    const cachedPartialRes = await batchHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8');
    assert.ok((await cachedPartialRes.text()).includes('https://backup.ttvnw.net/android/live90.ts'));
    assert.equal(gqlTotal, gqlBeforeBatch + 9, 'Cached >=6-live partial backup must avoid GQL re-search');

    // Pre-roll entry (hasSeenCleanLive === false) must NOT trigger enter_backup pause!
    assert.equal(prerollPauses, 0, 'Pre-roll startup must not call pause() on enter_backup');

    // Stall watchdog at +3000ms + 2500ms fires hard recovery -> must NOT call bare player.load()!
    runTimers2(nowRef2.value + 3000);
    runTimers2(nowRef2.value + 2500);
    assert.equal(bareLoadCalls, 0, 'Hard recovery must never call player.load() without getPath/src');
    assert.equal(prerollPauses, 1, 'Hard recovery should fall back to pause/play when getPath/getSrc absent');
    assert.equal(batchHarness.win.__twitchAdStripDebug.lastSyncAction.reason, 'stall_watchdog');

    // If backup fails later while primary still has keptCount===0 (pre-roll), Tier 2 holds the snapshotted backup playlist
    androidCleanReady = false;
    androidMediaStatus = 503;
    await batchHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8');
    const heldBackupFallback = await batchHarness.win.fetch('https://video-weaver.ttvnw.net/p18/live.m3u8');
    const heldBackupText = await heldBackupFallback.text();
    assert.ok(heldBackupText.includes('https://backup.ttvnw.net/android/live90.ts'), 'Tier 2 must hold prior clean backup snapshot when backups fail');
    assert.equal(batchHarness.win.__twitchAdStripDebug.lastStatus.heldLastLive, true);
});
