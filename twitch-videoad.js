/// twitch-videoad.js
(function() {
    'use strict';
    const GUARD_KEY = Symbol.for('twitch.videoad.strip.v1');
    const SCRIPT_VERSION = '1.7.1';
    if (window[GUARD_KEY]) {
        return;
    }
    try {
        Object.defineProperty(window, GUARD_KEY, {
            value: true,
            configurable: false,
            enumerable: false,
            writable: false
        });
    } catch (_) {
        window[GUARD_KEY] = true;
    }
    const CONFIG = {
        backupProfiles: [
            { playerType: 'embed', platform: 'web' },
            { playerType: 'popout', platform: 'web' },
            { playerType: 'frontpage', platform: 'web' },
            { playerType: 'autoplay', platform: 'web' },
            { playerType: 'picture-in-picture', platform: 'web' },
            { playerType: 'site', platform: 'android' },
            { playerType: 'site', platform: 'ios' },
            { playerType: 'site', platform: 'mobile_web' },
            { playerType: 'thunderdome', platform: 'web' }
        ],
        defaultClientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        useBackupStreams: true,
        allowCodecMismatchFallback: true,
        forwardClientIntegrity: true,
        backupTokenTtlMs: 12 * 60 * 1000,
        backupRequestTimeoutMs: 2500,
        backupRetryCooldownMs: 6000,
        prerollRetryCooldownMs: 4000,
        emptyPlaylistDelayMs: 1800,
        maxBackupSearchMs: 6500,
        maxActiveBackupMisses: 1,
        cleanPollsRequired: 2,
        syncPlayerOnSwap: true,
        reloadCooldownMs: 4000,
        showStatusBanner: true,
        recoverStalledVideo: true,
        skipReloadOnHevc: true,
        blobRevokeDelayMs: 10000,
        maxCachedChannels: 16,
        maxCachedVariantUrls: 256,
        debug: false
    };
    const rawArgs = ['{{1}}', '{{2}}', '{{3}}', '{{4}}'];
    for (let i = 0; i < rawArgs.length; i++) {
        const arg = String(rawArgs[i] || '').trim().toLowerCase();
        if (!arg || arg.startsWith('{{')) {
            continue;
        }
        if (arg === 'debug') {
            CONFIG.debug = true;
        } else if (arg === 'nobanner') {
            CONFIG.showStatusBanner = false;
        } else if (arg === 'strip-only') {
            CONFIG.useBackupStreams = false;
        } else if (arg === 'nosync') {
            CONFIG.syncPlayerOnSwap = false;
        }
    }
    const MSG_TAG = '__twitchAdStrip';
    function createAdStripEngine(config, initialHeaders, realFetch, onStatus, onMasterTracked, initialChannel) {
        const streamInfos = new Map();
        const streamInfosByUrl = new Map();
        const lastLivePlaylistsByUrl = new Map();
        let channelHint = typeof initialChannel === 'string' ? initialChannel.toLowerCase() : '';
        const capturedHeaders = Object.assign(
            { 'client-id': config.defaultClientId },
            initialHeaders || {}
        );
        function getProfileKey(profile) {
            if (!profile) {
                return '';
            }
            const platform = profile.platform || 'web';
            return platform === 'web' ? profile.playerType : platform + ':' + profile.playerType;
        }
        function stripPrefetchLines(m3u8Text) {
            const lines = String(m3u8Text || '').replace(/\r\n/g, '\n').split('\n');
            const kept = [];
            for (let i = 0; i < lines.length; i++) {
                const t = lines[i].trim();
                if (!t || t.startsWith('#EXT-X-TWITCH-PREFETCH:') || t.startsWith('#EXT-X-PRELOAD-HINT:')) {
                    continue;
                }
                kept.push(t);
            }
            return kept.join('\n') + '\n';
        }
        function generateDeviceId() {
            const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
            let out = '';
            if (
                typeof crypto === 'object' &&
                crypto &&
                typeof crypto.getRandomValues === 'function' &&
                typeof Uint8Array === 'function'
            ) {
                try {
                    const buf = new Uint8Array(64);
                    while (out.length < 32) {
                        crypto.getRandomValues(buf);
                        for (let i = 0; i < buf.length && out.length < 32; i++) {
                            if (buf[i] < 248) {
                                out += chars.charAt(buf[i] % 62);
                            }
                        }
                    }
                    return out;
                } catch (_) {
                    out = '';
                }
            }
            for (let i = 0; i < 32; i++) {
                out += chars.charAt(Math.floor(Math.random() * chars.length));
            }
            return out;
        }
        function buildPlaybackAccessTokenQuery(platform) {
            const allowed = { web: true, mobile_web: true, android: true, ios: true };
            const safePlatform = allowed[platform] ? platform : 'web';
            const platformLiteral = JSON.stringify(safePlatform);
            return [
                'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) {',
                '  streamPlaybackAccessToken(channelName: $login, params: {platform: ' + platformLiteral + ', playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {',
                '    value',
                '    signature',
                '    __typename',
                '  }',
                '  videoPlaybackAccessToken(id: $vodID, params: {platform: ' + platformLiteral + ', playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) {',
                '    value',
                '    signature',
                '    __typename',
                '  }',
                '}'
            ].join('\n');
        }
        function logDebug() {
            if (!config.debug) {
                return;
            }
            try {
                const args = ['[twitch-videoad]'];
                for (let i = 0; i < arguments.length; i++) {
                    args.push(arguments[i]);
                }
                console.log.apply(console, args);
            } catch (_) {}
        }
        function emitStatus(status) {
            if (typeof onStatus !== 'function') {
                return;
            }
            try {
                onStatus(status);
            } catch (_) {}
        }
        function updateHeaders(nextHeaders) {
            if (!nextHeaders || typeof nextHeaders !== 'object') {
                return;
            }
            const allowed = [
                'client-id',
                'client-version',
                'client-integrity'
            ];
            for (let i = 0; i < allowed.length; i++) {
                const key = allowed[i];
                if (typeof nextHeaders[key] === 'string' && nextHeaders[key]) {
                    capturedHeaders[key] = nextHeaders[key];
                }
            }
        }
        function updateChannelHint(channel) {
            if (typeof channel === 'string' && channel) {
                channelHint = channel.toLowerCase();
            }
        }
        function updateStreamInfo(masterPayload) {
            if (!masterPayload || !masterPayload.channelName) {
                return;
            }
            const channelName = String(masterPayload.channelName).toLowerCase();
            const existing = streamInfos.get(channelName);
            let usherParams = null;
            try {
                if (Array.isArray(masterPayload.usherParamsEntries)) {
                    usherParams = new URLSearchParams(masterPayload.usherParamsEntries);
                }
            } catch (_) {}
            const variants = Array.isArray(masterPayload.variants) ? masterPayload.variants : [];
            const info = {
                channelName: channelName,
                isVod: Boolean(masterPayload.isVod),
                usherParams: usherParams,
                variants: variants,
                hevcDetected: Boolean(masterPayload.hevcDetected),
                activeBackup: existing ? existing.activeBackup : null,
                activeBackupMisses: existing ? (existing.activeBackupMisses || 0) : 0,
                lastWorkingProfile: existing ? existing.lastWorkingProfile : null,
                nextBackupSearchAt: existing ? existing.nextBackupSearchAt : 0,
                backupSearchPromise: null,
                inAdBreak: existing ? existing.inAdBreak : false,
                wasUsingBackup: existing ? existing.wasUsingBackup : false,
                hasSeenCleanLive: existing ? existing.hasSeenCleanLive : false,
                cleanPollStreak: existing ? existing.cleanPollStreak : 0,
                emptyPlaylistStreak: existing ? (existing.emptyPlaylistStreak || 0) : 0,
                lastEmptyPlaylistAt: existing ? (existing.lastEmptyPlaylistAt || 0) : 0
            };
            setBoundedMap(streamInfos, info.channelName, info, config.maxCachedChannels);
            for (let i = 0; i < variants.length; i++) {
                if (variants[i] && variants[i].url) {
                    setBoundedMap(
                        streamInfosByUrl,
                        variants[i].url,
                        { info: info, variant: variants[i] },
                        config.maxCachedVariantUrls
                    );
                }
            }
        }
        function setBoundedMap(map, key, value, maxSize) {
            if (map.has(key)) {
                map.delete(key);
            }
            map.set(key, value);
            while (map.size > maxSize) {
                const oldestKey = map.keys().next().value;
                if (oldestKey === undefined) {
                    break;
                }
                map.delete(oldestKey);
            }
        }
        function parseAttributes(str) {
            const attrs = Object.create(null);
            if (!str) {
                return attrs;
            }
            const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
            let match;
            while ((match = regex.exec(str)) !== null) {
                const key = match[1];
                const val = match[3] !== undefined ? match[3] : match[4];
                attrs[key] = val;
            }
            return attrs;
        }
        function getCodecFamily(codecs) {
            const lower = String(codecs || '').toLowerCase();
            if (lower.includes('av01')) {
                return 'av01';
            }
            if (lower.includes('hvc1') || lower.includes('hev1')) {
                return 'hevc';
            }
            if (lower.includes('avc1')) {
                return 'avc';
            }
            return '';
        }
        function resolveUrl(rawUri, baseUrl) {
            if (!rawUri) {
                return rawUri;
            }
            try {
                return new URL(rawUri, baseUrl).href;
            } catch (_) {
                return rawUri;
            }
        }
        function parseMasterM3U8(text, baseUrl) {
            const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
            const videoGroupNames = Object.create(null);
            const variants = [];
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                if (line.startsWith('#EXT-X-MEDIA:')) {
                    const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
                    if (attrs.TYPE === 'VIDEO' && attrs['GROUP-ID']) {
                        videoGroupNames[attrs['GROUP-ID']] = attrs.NAME || attrs['GROUP-ID'];
                    }
                }
            }
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                if (!line.startsWith('#EXT-X-STREAM-INF:')) {
                    continue;
                }
                const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
                let uriLine = '';
                for (let j = i + 1; j < lines.length; j++) {
                    const candidate = lines[j].trim();
                    if (!candidate) {
                        continue;
                    }
                    if (!candidate.startsWith('#')) {
                        uriLine = candidate;
                        i = j;
                    }
                    break;
                }
                if (!uriLine) {
                    continue;
                }
                const resolution = attrs.RESOLUTION || '';
                let width = 0;
                let height = 0;
                if (resolution) {
                    const parts = resolution.split('x');
                    if (parts.length === 2) {
                        width = parseInt(parts[0], 10) || 0;
                        height = parseInt(parts[1], 10) || 0;
                    }
                }
                const bandwidth = parseInt(attrs.BANDWIDTH, 10) || 0;
                const frameRate = parseFloat(attrs['FRAME-RATE']) || 0;
                const codecs = attrs.CODECS || '';
                const codecFamily = getCodecFamily(codecs);
                const video = attrs.VIDEO || '';
                const name = videoGroupNames[video] || video || resolution || '';
                const isAudioOnly =
                    video === 'audio_only' ||
                    name.toLowerCase() === 'audio only' ||
                    (!resolution && !codecFamily);
                variants.push({
                    url: resolveUrl(uriLine, baseUrl),
                    resolution: resolution,
                    width: width,
                    height: height,
                    bandwidth: bandwidth,
                    frameRate: frameRate,
                    codecs: codecs,
                    codecFamily: codecFamily,
                    video: video,
                    name: name,
                    isAudioOnly: isAudioOnly
                });
            }
            return variants;
        }
        function formatVariantLabel(variant) {
            if (!variant) {
                return '';
            }
            if (variant.isAudioOnly) {
                return 'audio_only';
            }
            if (variant.height > 0) {
                const fps = variant.frameRate >= 45 ? Math.round(variant.frameRate) : '';
                return variant.height + 'p' + fps;
            }
            return variant.name || '';
        }
        function selectMatchingVariant(variants, targetVariant, allowCodecMismatch) {
            if (!variants || variants.length === 0) {
                return null;
            }
            if (targetVariant && targetVariant.isAudioOnly) {
                const audioOnly = variants.find(function(v) { return v.isAudioOnly; });
                return audioOnly ? { variant: audioOnly, codecMismatch: false } : null;
            }
            const nonAudio = variants.filter(function(v) { return !v.isAudioOnly; });
            if (nonAudio.length === 0) {
                return null;
            }
            if (!targetVariant) {
                const avcList = nonAudio.filter(function(v) { return v.codecFamily === 'avc'; });
                const pool = avcList.length > 0 ? avcList : nonAudio;
                const sorted = pool.slice().sort(function(a, b) {
                    if (b.height !== a.height) return b.height - a.height;
                    if (b.frameRate !== a.frameRate) return b.frameRate - a.frameRate;
                    return b.bandwidth - a.bandwidth;
                });
                return { variant: sorted[0], codecMismatch: false };
            }
            let pool = nonAudio;
            let codecMismatch = false;
            if (targetVariant.codecFamily) {
                const sameCodec = nonAudio.filter(function(v) {
                    return v.codecFamily === targetVariant.codecFamily;
                });
                if (sameCodec.length > 0) {
                    pool = sameCodec;
                } else if (!allowCodecMismatch) {
                    return null;
                } else {
                    codecMismatch = true;
                }
            }
            let candidates = pool;
            const targetH = targetVariant.height || 0;
            if (targetH > 0) {
                const le = pool.filter(function(v) {
                    return v.height > 0 && v.height <= targetH;
                });
                if (le.length > 0) {
                    let maxH = 0;
                    for (let i = 0; i < le.length; i++) {
                        if (le[i].height > maxH) maxH = le[i].height;
                    }
                    candidates = le.filter(function(v) { return v.height === maxH; });
                } else {
                    const gt = pool.filter(function(v) { return v.height > targetH; });
                    if (gt.length > 0) {
                        let minH = Infinity;
                        for (let i = 0; i < gt.length; i++) {
                            if (gt[i].height < minH) minH = gt[i].height;
                        }
                        candidates = gt.filter(function(v) { return v.height === minH; });
                    }
                }
            }
            const targetFps = targetVariant.frameRate || 0;
            if (candidates.length > 1 && targetFps > 0) {
                const fpsLe = candidates.filter(function(v) {
                    return v.frameRate > 0 && v.frameRate <= targetFps + 0.5;
                });
                const fpsPool = fpsLe.length > 0 ? fpsLe : candidates;
                let bestDiff = Infinity;
                for (let i = 0; i < fpsPool.length; i++) {
                    const diff = Math.abs((fpsPool[i].frameRate || 0) - targetFps);
                    if (diff < bestDiff) bestDiff = diff;
                }
                candidates = fpsPool.filter(function(v) {
                    return Math.abs((v.frameRate || 0) - targetFps) <= bestDiff + 0.01;
                });
            }
            if (candidates.length > 1) {
                const targetBw = targetVariant.bandwidth || 0;
                candidates = candidates.slice().sort(function(a, b) {
                    return Math.abs(a.bandwidth - targetBw) - Math.abs(b.bandwidth - targetBw);
                });
            }
            return { variant: candidates[0], codecMismatch: codecMismatch };
        }
        function selectLowResVariant(variants, excludeUrl, targetCodecFamily, allowCodecMismatch) {
            if (!variants || variants.length === 0) {
                return null;
            }
            const nonAudio = variants.filter(function(v) {
                return !v.isAudioOnly && v.url !== excludeUrl;
            });
            if (nonAudio.length === 0) {
                return null;
            }
            let pool = nonAudio;
            let codecMismatch = false;
            if (targetCodecFamily) {
                const sameCodec = nonAudio.filter(function(v) {
                    return v.codecFamily === targetCodecFamily;
                });
                if (sameCodec.length > 0) {
                    pool = sameCodec;
                } else if (!allowCodecMismatch) {
                    return null;
                } else {
                    codecMismatch = true;
                }
            }
            const under480 = pool.filter(function(v) {
                return v.height > 0 && v.height <= 480;
            });
            let chosenPool = under480;
            if (under480.length > 0) {
                let maxH = 0;
                for (let i = 0; i < under480.length; i++) {
                    if (under480[i].height > maxH) maxH = under480[i].height;
                }
                chosenPool = under480.filter(function(v) { return v.height === maxH; });
            } else {
                const withH = pool.filter(function(v) { return v.height > 0; });
                if (withH.length > 0) {
                    let minH = Infinity;
                    for (let i = 0; i < withH.length; i++) {
                        if (withH[i].height < minH) minH = withH[i].height;
                    }
                    chosenPool = withH.filter(function(v) { return v.height === minH; });
                } else {
                    chosenPool = pool;
                }
            }
            const sorted = chosenPool.slice().sort(function(a, b) {
                return (a.bandwidth || 0) - (b.bandwidth || 0);
            });
            return { variant: sorted[0], codecMismatch: codecMismatch };
        }
        function isAdDateRangeLine(line) {
            if (!line.startsWith('#EXT-X-DATERANGE:')) {
                return false;
            }
            const attrs = parseAttributes(line.slice('#EXT-X-DATERANGE:'.length));
            const cls = (attrs.CLASS || '').toLowerCase();
            const id = (attrs.ID || '').toLowerCase();
            if (
                cls.includes('twitch-stitched-ad') ||
                cls.includes('stitched-ad') ||
                cls.includes('twitch-ad-quartz') ||
                cls === 'twitch-ad' ||
                cls.startsWith('twitch-ad-')
            ) {
                return true;
            }
            if (id.startsWith('stitched-ad') || id.startsWith('twitch-ad')) {
                return true;
            }
            const keys = Object.keys(attrs);
            for (let i = 0; i < keys.length; i++) {
                if (keys[i].startsWith('X-TV-TWITCH-AD-')) {
                    return true;
                }
            }
            return false;
        }
        function parseAdDateRanges(lines) {
            const ranges = [];
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                if (!isAdDateRangeLine(line)) {
                    continue;
                }
                const attrs = parseAttributes(line.slice('#EXT-X-DATERANGE:'.length));
                const startMs = attrs['START-DATE'] ? Date.parse(attrs['START-DATE']) : NaN;
                if (Number.isNaN(startMs)) {
                    continue;
                }
                let endMs = attrs['END-DATE'] ? Date.parse(attrs['END-DATE']) : NaN;
                if (Number.isNaN(endMs)) {
                    const durStr = attrs.DURATION || attrs['PLANNED-DURATION'];
                    const durSec = durStr ? parseFloat(durStr) : NaN;
                    if (!Number.isNaN(durSec) && durSec >= 0) {
                        endMs = startMs + durSec * 1000;
                    }
                }
                if (!Number.isNaN(endMs)) {
                    ranges.push({ startMs: startMs, endMs: endMs });
                }
            }
            return ranges;
        }
        function isAdCueTag(line) {
            return (
                line.startsWith('#EXT-X-SCTE35-OUT') ||
                line.startsWith('#EXT-X-CUE-OUT') ||
                line.startsWith('#EXT-X-CUE-IN') ||
                line.startsWith('#EXT-X-TWITCH-AD')
            );
        }
        function isAdUrl(uri) {
            if (!uri) {
                return false;
            }
            const lower = String(uri).toLowerCase();
            return (
                lower.includes('stitched-ad') ||
                lower.includes('amazon-adsystem.com') ||
                lower.includes('doubleclick.net') ||
                lower.includes('googlesyndication.com') ||
                lower.includes('/twitch-ad/') ||
                /[?&]ad_id=/.test(lower)
            );
        }
        function isAdExtInfTitle(title, hasAdContext) {
            const trimmed = String(title || '').trim();
            if (!trimmed) {
                return false;
            }
            const lower = trimmed.toLowerCase();
            if (lower === 'live') {
                return false;
            }
            if (/^(?:amazon(?:\||$|\s)|stitched|twitch[-_]?ad|commercial|ad[-_]?pod|ssai)/i.test(trimmed)) {
                return true;
            }
            if (hasAdContext) {
                return true;
            }
            return false;
        }
        function isTimestampInAdRanges(ms, ranges) {
            if (Number.isNaN(ms) || !ranges || ranges.length === 0) {
                return false;
            }
            for (let i = 0; i < ranges.length; i++) {
                if (ms >= ranges[i].startMs && ms < ranges[i].endMs) {
                    return true;
                }
            }
            return false;
        }
        function extractRollType(lines) {
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                if (!isAdDateRangeLine(line)) {
                    continue;
                }
                const attrs = parseAttributes(line.slice('#EXT-X-DATERANGE:'.length));
                const roll = (attrs['X-TV-TWITCH-AD-ROLL-TYPE'] || '').toUpperCase();
                if (roll === 'MIDROLL' || roll === 'PREROLL') {
                    return roll;
                }
            }
            return null;
        }
        function parseMediaM3U8(text) {
            const normalized = String(text || '').replace(/\r\n/g, '\n');
            const rawLines = normalized.split('\n');
            const adRanges = parseAdDateRanges(rawLines);
            const rollType = extractRollType(rawLines);
            const headerLines = [];
            const segments = [];
            const trailingLines = [];
            let seenFirstSegmentBoundary = false;
            let hadAdTags = adRanges.length > 0 || rollType !== null;
            let isVod = false;
            let inCueOut = false;
            let currentMapTag = null;
            let currentKeyTag = null;
            let pendingTags = [];
            let currentTitle = '';
            let currentPdtMs = NaN;
            let currentDiscontinuity = false;
            let sawSegmentTagOrUri = false;
            for (let i = 0; i < rawLines.length; i++) {
                const line = rawLines[i].trim();
                if (!line) {
                    continue;
                }
                if (line === '#EXT-X-ENDLIST') {
                    isVod = true;
                    trailingLines.push({ line: line, isAdTag: false, kind: 'endlist' });
                    continue;
                }
                if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                    const prefetchUri = line.slice('#EXT-X-TWITCH-PREFETCH:'.length).trim();
                    trailingLines.push({
                        line: line,
                        isAdTag: isAdUrl(prefetchUri),
                        kind: 'prefetch',
                        uri: prefetchUri
                    });
                    continue;
                }
                if (line.startsWith('#EXT-X-PRELOAD-HINT:')) {
                    trailingLines.push({ line: line, isAdTag: false, kind: 'preload' });
                    continue;
                }
                if (isAdDateRangeLine(line)) {
                    hadAdTags = true;
                    if (!seenFirstSegmentBoundary) {
                        headerLines.push({ line: line, isAdTag: true });
                    } else {
                        pendingTags.push({ line: line, isAdTag: true, kind: 'daterange' });
                    }
                    continue;
                }
                if (isAdCueTag(line)) {
                    hadAdTags = true;
                    if (
                        line.startsWith('#EXT-X-SCTE35-OUT') ||
                        line.startsWith('#EXT-X-CUE-OUT')
                    ) {
                        inCueOut = true;
                    } else if (line.startsWith('#EXT-X-CUE-IN')) {
                        inCueOut = false;
                    }
                    if (!seenFirstSegmentBoundary) {
                        headerLines.push({ line: line, isAdTag: true });
                    } else {
                        pendingTags.push({ line: line, isAdTag: true, kind: 'cue' });
                    }
                    continue;
                }
                const isHeaderOnlyTag =
                    line === '#EXTM3U' ||
                    line.startsWith('#EXT-X-VERSION:') ||
                    line.startsWith('#EXT-X-TARGETDURATION:') ||
                    line.startsWith('#EXT-X-MEDIA-SEQUENCE:') ||
                    line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:') ||
                    line.startsWith('#EXT-X-INDEPENDENT-SEGMENTS') ||
                    line.startsWith('#EXT-X-TWITCH-INFO:') ||
                    line.startsWith('#EXT-X-SERVER-CONTROL:') ||
                    line.startsWith('#EXT-X-PART-INF:') ||
                    line.startsWith('#EXT-X-PLAYLIST-TYPE:') ||
                    (line.startsWith('#EXT-X-DATERANGE:') && !seenFirstSegmentBoundary);
                if (isHeaderOnlyTag && !sawSegmentTagOrUri) {
                    headerLines.push({ line: line, isAdTag: false });
                    continue;
                }
                seenFirstSegmentBoundary = true;
                sawSegmentTagOrUri = true;
                if (line.startsWith('#')) {
                    let kind = 'tag';
                    let partUri = '';
                    if (line.startsWith('#EXT-X-MAP:')) {
                        currentMapTag = line;
                        kind = 'map';
                    } else if (line.startsWith('#EXT-X-KEY:')) {
                        currentKeyTag = line;
                        kind = 'key';
                    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
                        currentPdtMs = Date.parse(line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length).trim());
                        kind = 'pdt';
                    } else if (line === '#EXT-X-DISCONTINUITY') {
                        currentDiscontinuity = true;
                        kind = 'discontinuity';
                    } else if (line.startsWith('#EXTINF:')) {
                        const commaIdx = line.indexOf(',');
                        currentTitle = commaIdx !== -1 ? line.slice(commaIdx + 1) : '';
                        kind = 'extinf';
                    } else if (line.startsWith('#EXT-X-PART:')) {
                        const attrs = parseAttributes(line.slice('#EXT-X-PART:'.length));
                        partUri = attrs.URI || '';
                        kind = 'part';
                    }
                    pendingTags.push({
                        line: line,
                        isAdTag: false,
                        kind: kind,
                        partUri: partUri,
                        inCueOut: inCueOut,
                        inAdRange: isTimestampInAdRanges(currentPdtMs, adRanges)
                    });
                    continue;
                }
                const titleTrimmed = String(currentTitle || '').trim();
                const isExplicitLive = titleTrimmed.toLowerCase() === 'live';
                const inAdRange = isTimestampInAdRanges(currentPdtMs, adRanges);
                const hasAdContext = hadAdTags || inCueOut || inAdRange;
                const isAd =
                    isAdUrl(line) ||
                    isAdExtInfTitle(currentTitle, hasAdContext) ||
                    (inCueOut && !isExplicitLive) ||
                    (inAdRange && !isExplicitLive);
                segments.push({
                    tags: pendingTags,
                    uri: line,
                    title: currentTitle,
                    programDateTimeMs: currentPdtMs,
                    hasDiscontinuityBefore: currentDiscontinuity,
                    mapTag: currentMapTag,
                    keyTag: currentKeyTag,
                    inCueOut: inCueOut,
                    isAd: isAd
                });
                pendingTags = [];
                currentTitle = '';
                currentPdtMs = NaN;
                currentDiscontinuity = false;
            }
            for (let i = 0; i < pendingTags.length; i++) {
                trailingLines.push(pendingTags[i]);
            }
            let liveSegmentCount = 0;
            let adSegmentCount = 0;
            for (let i = 0; i < segments.length; i++) {
                if (segments[i].isAd) {
                    adSegmentCount++;
                } else {
                    liveSegmentCount++;
                }
            }
            return {
                headerLines: headerLines,
                segments: segments,
                trailingLines: trailingLines,
                hadAdTags: hadAdTags,
                hasLiveSegments: liveSegmentCount > 0,
                liveSegmentCount: liveSegmentCount,
                adSegmentCount: adSegmentCount,
                isVod: isVod,
                endedInCueOut: inCueOut,
                rollType: rollType
            };
        }
        function detectAds(text, parsed, hasSeenCleanLive) {
            const p = parsed || parseMediaM3U8(text);
            const isMidroll =
                p.rollType === 'MIDROLL' ||
                (p.adSegmentCount > 0 && (p.hasLiveSegments || Boolean(hasSeenCleanLive)));
            return {
                hasAdTags: p.hadAdTags,
                hasAdSegments: p.adSegmentCount > 0,
                hasLiveSegments: p.hasLiveSegments,
                isMidroll: isMidroll,
                adSegmentCount: p.adSegmentCount,
                liveSegmentCount: p.liveSegmentCount,
                isVod: p.isVod
            };
        }
        function resolvePlaylistUrls(text, baseUrl) {
            if (!text || !baseUrl) {
                return text;
            }
            const lines = String(text).replace(/\r\n/g, '\n').split('\n');
            const out = new Array(lines.length);
            for (let i = 0; i < lines.length; i++) {
                const raw = lines[i];
                const line = raw.trim();
                if (!line) {
                    out[i] = raw;
                    continue;
                }
                if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                    const uri = line.slice('#EXT-X-TWITCH-PREFETCH:'.length).trim();
                    out[i] = '#EXT-X-TWITCH-PREFETCH:' + resolveUrl(uri, baseUrl);
                    continue;
                }
                if (
                    line.startsWith('#EXT-X-MAP:') ||
                    line.startsWith('#EXT-X-KEY:') ||
                    line.startsWith('#EXT-X-PART:')
                ) {
                    out[i] = line.replace(/URI="([^"]+)"/, function(_, uri) {
                        return 'URI="' + resolveUrl(uri, baseUrl) + '"';
                    });
                    continue;
                }
                if (line.startsWith('#')) {
                    out[i] = raw;
                    continue;
                }
                out[i] = resolveUrl(line, baseUrl);
            }
            return out.join('\n');
        }
        function stripAdsFromM3U8(text) {
            const parsed = parseMediaM3U8(text);
            const segments = parsed.segments;
            const totalSegs = segments.length;
            let firstLiveIdx = -1;
            for (let i = 0; i < totalSegs; i++) {
                if (!segments[i].isAd) {
                    firstLiveIdx = i;
                    break;
                }
            }
            const leadingStrippedCount = firstLiveIdx === -1 ? totalSegs : firstLiveIdx;
            let leadingStrippedDiscontinuities = 0;
            for (let i = 0; i < leadingStrippedCount; i++) {
                const seg = segments[i];
                for (let t = 0; t < seg.tags.length; t++) {
                    if (seg.tags[t].kind === 'discontinuity') {
                        leadingStrippedDiscontinuities++;
                    }
                }
            }
            const out = [];
            let hasDiscontinuitySequenceHeader = false;
            for (let i = 0; i < parsed.headerLines.length; i++) {
                const h = parsed.headerLines[i];
                if (h.isAdTag) {
                    continue;
                }
                if (h.line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
                    const seq = parseInt(h.line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
                    out.push('#EXT-X-MEDIA-SEQUENCE:' + (seq + leadingStrippedCount));
                } else if (h.line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
                    hasDiscontinuitySequenceHeader = true;
                    const dseq = parseInt(h.line.slice('#EXT-X-DISCONTINUITY-SEQUENCE:'.length), 10) || 0;
                    out.push('#EXT-X-DISCONTINUITY-SEQUENCE:' + (dseq + leadingStrippedDiscontinuities));
                } else {
                    out.push(h.line);
                }
            }
            if (!hasDiscontinuitySequenceHeader && leadingStrippedDiscontinuities > 0) {
                const insertIdx = out.length > 0 && out[0] === '#EXTM3U' ? 1 : 0;
                out.splice(insertIdx, 0, '#EXT-X-DISCONTINUITY-SEQUENCE:' + leadingStrippedDiscontinuities);
            }
            let strippedCount = 0;
            let keptCount = 0;
            let seenLive = false;
            let gapAfterLive = false;
            let lastLiveMapTag = null;
            let currentEmittedMapTag = null;
            let adOverwroteMap = false;
            for (let i = 0; i < totalSegs; i++) {
                const seg = segments[i];
                if (seg.isAd) {
                    strippedCount++;
                    if (seenLive) {
                        gapAfterLive = true;
                    }
                    for (let t = 0; t < seg.tags.length; t++) {
                        if (seg.tags[t].kind === 'map' && seg.tags[t].line !== lastLiveMapTag) {
                            adOverwroteMap = true;
                        }
                    }
                    continue;
                }
                const segLines = [];
                let segHasDiscontinuity = false;
                let segHasMap = false;
                for (let t = 0; t < seg.tags.length; t++) {
                    const tag = seg.tags[t];
                    if (tag.isAdTag) {
                        continue;
                    }
                    if (tag.kind === 'part' && isAdUrl(tag.partUri)) {
                        continue;
                    }
                    if (tag.kind === 'discontinuity') {
                        segHasDiscontinuity = true;
                    }
                    if (tag.kind === 'map') {
                        segHasMap = true;
                        lastLiveMapTag = tag.line;
                        currentEmittedMapTag = tag.line;
                    }
                    segLines.push(tag.line);
                }
                let emittedDiscontinuityForSeg = false;
                if (gapAfterLive) {
                    const lastOutLine = out.length > 0 ? out[out.length - 1] : '';
                    if (lastOutLine !== '#EXT-X-DISCONTINUITY') {
                        out.push('#EXT-X-DISCONTINUITY');
                    }
                    emittedDiscontinuityForSeg = true;
                    if (adOverwroteMap && lastLiveMapTag && !segHasMap) {
                        out.push(lastLiveMapTag);
                        currentEmittedMapTag = lastLiveMapTag;
                    }
                    gapAfterLive = false;
                    adOverwroteMap = false;
                }
                if (seg.mapTag && !segHasMap && currentEmittedMapTag === null) {
                    lastLiveMapTag = seg.mapTag;
                }
                for (let s = 0; s < segLines.length; s++) {
                    if (segLines[s] === '#EXT-X-DISCONTINUITY') {
                        if (
                            emittedDiscontinuityForSeg ||
                            (out.length > 0 && out[out.length - 1] === '#EXT-X-DISCONTINUITY')
                        ) {
                            continue;
                        }
                    }
                    out.push(segLines[s]);
                }
                out.push(seg.uri);
                seenLive = true;
                keptCount++;
            }
            const lastOriginalWasAd = totalSegs > 0 && segments[totalSegs - 1].isAd;
            for (let i = 0; i < parsed.trailingLines.length; i++) {
                const tr = parsed.trailingLines[i];
                if (tr.isAdTag) {
                    continue;
                }
                if (tr.kind === 'prefetch') {
                    if (lastOriginalWasAd || parsed.endedInCueOut || isAdUrl(tr.uri)) {
                        continue;
                    }
                } else if (tr.kind === 'part') {
                    if (
                        lastOriginalWasAd ||
                        parsed.endedInCueOut ||
                        tr.inCueOut ||
                        tr.inAdRange ||
                        isAdUrl(tr.partUri)
                    ) {
                        continue;
                    }
                }
                out.push(tr.line);
            }
            return {
                text: out.join('\n') + '\n',
                strippedCount: strippedCount,
                keptCount: keptCount,
                hadAdTags: parsed.hadAdTags
            };
        }
        function fetchWithTimeout(url, options, timeoutMs) {
            if (typeof AbortController !== 'function') {
                return realFetch(url, options);
            }
            const controller = new AbortController();
            const timer = setTimeout(function() {
                try {
                    controller.abort();
                } catch (_) {}
            }, timeoutMs);
            const fetchOpts = Object.assign({}, options, { signal: controller.signal });
            return realFetch(url, fetchOpts).finally(function() {
                clearTimeout(timer);
            });
        }
        function buildGqlHeaders(includeIntegrity, backupDeviceId) {
            const headers = {
                'Accept': '*/*',
                'Content-Type': 'text/plain;charset=UTF-8',
                'Client-ID': capturedHeaders['client-id'] || config.defaultClientId,
                'X-Device-Id': backupDeviceId || generateDeviceId()
            };
            if (capturedHeaders['client-version']) {
                headers['Client-Version'] = capturedHeaders['client-version'];
            }
            if (includeIntegrity && config.forwardClientIntegrity && capturedHeaders['client-integrity']) {
                headers['Client-Integrity'] = capturedHeaders['client-integrity'];
            }
            return headers;
        }
        async function fetchPlaybackAccessToken(channelName, profile, backupDeviceId) {
            const profileKey = getProfileKey(profile);
            const query = buildPlaybackAccessTokenQuery(profile.platform);
            const body = JSON.stringify({
                operationName: 'PlaybackAccessToken_Template',
                query: query,
                variables: {
                    isLive: true,
                    login: channelName,
                    isVod: false,
                    vodID: '',
                    playerType: profile.playerType
                }
            });
            let res = await fetchWithTimeout(
                'https://gql.twitch.tv/gql',
                {
                    method: 'POST',
                    credentials: 'omit',
                    headers: buildGqlHeaders(false, backupDeviceId),
                    body: body
                },
                config.backupRequestTimeoutMs
            );
            if (
                (res.status === 400 || res.status === 403) &&
                config.forwardClientIntegrity &&
                capturedHeaders['client-integrity']
            ) {
                res = await fetchWithTimeout(
                    'https://gql.twitch.tv/gql',
                    {
                        method: 'POST',
                        credentials: 'omit',
                        headers: buildGqlHeaders(true, backupDeviceId),
                        body: body
                    },
                    config.backupRequestTimeoutMs
                );
            }
            if (!res.ok) {
                emitStatus({
                    state: 'diag',
                    event: 'backup_attempt',
                    playerType: profileKey,
                    stage: 'gql',
                    ok: false,
                    httpStatus: res.status
                });
                return null;
            }
            const json = await res.json();
            const token = json && json.data && json.data.streamPlaybackAccessToken;
            if (!token || !token.value || !token.signature) {
                emitStatus({
                    state: 'diag',
                    event: 'backup_attempt',
                    playerType: profileKey,
                    stage: 'gql_empty',
                    ok: false,
                    httpStatus: res.status
                });
                return null;
            }
            return token;
        }
        function getBackupSupportedCodecs(targetCodecFamily, baseUsherParams) {
            if (targetCodecFamily === 'avc') {
                return 'h264';
            }
            if (targetCodecFamily === 'hevc') {
                return 'h265,h264';
            }
            if (targetCodecFamily === 'av01') {
                return 'av1,h264';
            }
            const baseCodecs =
                baseUsherParams && typeof baseUsherParams.get === 'function'
                    ? baseUsherParams.get('supported_codecs')
                    : '';
            return baseCodecs || 'h264';
        }
        async function fetchBackupMaster(channelName, profile, accessToken, baseUsherParams, targetCodecFamily) {
            const profileKey = getProfileKey(profile);
            const url = new URL(
                'https://usher.ttvnw.net/api/channel/hls/' + encodeURIComponent(channelName) + '.m3u8'
            );
            url.searchParams.set('allow_source', 'true');
            url.searchParams.set('allow_audio_only', 'true');
            url.searchParams.set('fast_bread', 'false');
            url.searchParams.set('player_backend', 'mediaplayer');
            url.searchParams.set('playlist_include_framerate', 'true');
            url.searchParams.set('reassignments_supported', 'true');
            url.searchParams.set('cdm', 'wv');
            url.searchParams.set('supported_codecs', getBackupSupportedCodecs(targetCodecFamily, baseUsherParams));
            url.searchParams.set('p', String(Math.floor(Math.random() * 9999999)));
            url.searchParams.set('platform', profile.platform || 'web');
            url.searchParams.set('player_type', profile.playerType);
            url.searchParams.set('sig', accessToken.signature);
            url.searchParams.set('token', accessToken.value);
            const res = await fetchWithTimeout(
                url.href,
                { credentials: 'omit' },
                config.backupRequestTimeoutMs
            );
            if (!res.ok) {
                emitStatus({
                    state: 'diag',
                    event: 'backup_attempt',
                    playerType: profileKey,
                    stage: 'usher',
                    ok: false,
                    httpStatus: res.status
                });
                return null;
            }
            const text = await res.text();
            const variants = parseMasterM3U8(text, url.href);
            if (variants.length === 0) {
                emitStatus({
                    state: 'diag',
                    event: 'backup_attempt',
                    playerType: profileKey,
                    stage: 'usher_empty',
                    ok: false,
                    httpStatus: res.status
                });
                return null;
            }
            return { masterUrl: url.href, variants: variants };
        }
        async function inspectBackupVariant(matchObj) {
            const res = await fetchWithTimeout(
                matchObj.variant.url,
                { credentials: 'omit' },
                config.backupRequestTimeoutMs
            );
            if (!res.ok) {
                return { ok: false, stage: 'media', httpStatus: res.status };
            }
            const rawText = await res.text();
            const parsed = parseMediaM3U8(rawText);
            return {
                ok: true,
                httpStatus: res.status,
                rawText: rawText,
                parsed: parsed,
                resUrl: res.url || matchObj.variant.url,
                variant: matchObj.variant,
                codecMismatch: matchObj.codecMismatch
            };
        }
        async function fetchCleanMediaFromBackup(backupEntry, targetVariant) {
            const profileKey = backupEntry.profileKey;
            const match = selectMatchingVariant(
                backupEntry.variants,
                targetVariant,
                config.allowCodecMismatchFallback
            );
            if (!match || !match.variant) {
                emitStatus({
                    state: 'diag',
                    event: 'backup_attempt',
                    playerType: profileKey,
                    stage: 'variant_match',
                    ok: false,
                    httpStatus: 0
                });
                return null;
            }
            const primaryAttempt = await inspectBackupVariant(match);
            if (primaryAttempt.ok && primaryAttempt.parsed.adSegmentCount === 0 && primaryAttempt.parsed.segments.length > 0) {
                const cleanedText = primaryAttempt.parsed.hadAdTags
                    ? stripAdsFromM3U8(primaryAttempt.rawText).text
                    : primaryAttempt.rawText;
                const noPrefetchText = stripPrefetchLines(cleanedText);
                return {
                    clean: true,
                    partial: false,
                    text: resolvePlaylistUrls(noPrefetchText, primaryAttempt.resUrl),
                    playerType: profileKey,
                    qualityLabel: formatVariantLabel(primaryAttempt.variant),
                    backupCodec: primaryAttempt.variant.codecFamily || '',
                    codecMismatch: primaryAttempt.codecMismatch,
                    adSegmentCount: 0,
                    liveSegmentCount: primaryAttempt.parsed.liveSegmentCount
                };
            }
            let bestPartial = primaryAttempt.ok && primaryAttempt.parsed.liveSegmentCount > 0
                ? primaryAttempt
                : null;
            if (primaryAttempt.ok && (!targetVariant || !targetVariant.isAudioOnly)) {
                const lowMatch = selectLowResVariant(
                    backupEntry.variants,
                    match.variant.url,
                    targetVariant ? targetVariant.codecFamily : '',
                    config.allowCodecMismatchFallback
                );
                if (lowMatch && lowMatch.variant) {
                    const lowAttempt = await inspectBackupVariant(lowMatch);
                    if (lowAttempt.ok && lowAttempt.parsed.adSegmentCount === 0 && lowAttempt.parsed.segments.length > 0) {
                        const cleanedLow = lowAttempt.parsed.hadAdTags
                            ? stripAdsFromM3U8(lowAttempt.rawText).text
                            : lowAttempt.rawText;
                        const noPrefetchLow = stripPrefetchLines(cleanedLow);
                        return {
                            clean: true,
                            partial: false,
                            text: resolvePlaylistUrls(noPrefetchLow, lowAttempt.resUrl),
                            playerType: profileKey,
                            qualityLabel: formatVariantLabel(lowAttempt.variant),
                            backupCodec: lowAttempt.variant.codecFamily || '',
                            codecMismatch: lowAttempt.codecMismatch,
                            adSegmentCount: 0,
                            liveSegmentCount: lowAttempt.parsed.liveSegmentCount
                        };
                    }
                    if (
                        lowAttempt.ok &&
                        lowAttempt.parsed.liveSegmentCount > 0 &&
                        (!bestPartial || lowAttempt.parsed.liveSegmentCount > bestPartial.parsed.liveSegmentCount)
                    ) {
                        bestPartial = lowAttempt;
                    }
                }
            }
            const failStage = !primaryAttempt.ok
                ? primaryAttempt.stage
                : (primaryAttempt.parsed.adSegmentCount > 0 ? 'media_ad' : 'media_empty');
            const failStatus = primaryAttempt.httpStatus || 0;
            const adCount = bestPartial
                ? bestPartial.parsed.adSegmentCount
                : (primaryAttempt.ok ? primaryAttempt.parsed.adSegmentCount : 0);
            const liveCount = bestPartial
                ? bestPartial.parsed.liveSegmentCount
                : (primaryAttempt.ok ? primaryAttempt.parsed.liveSegmentCount : 0);
            emitStatus({
                state: 'diag',
                event: 'backup_attempt',
                playerType: profileKey,
                stage: failStage,
                ok: false,
                httpStatus: failStatus,
                adCount: adCount,
                liveCount: liveCount
            });
            if (bestPartial) {
                const strippedPartial = stripPrefetchLines(stripAdsFromM3U8(bestPartial.rawText).text);
                return {
                    clean: false,
                    partial: true,
                    text: resolvePlaylistUrls(strippedPartial, bestPartial.resUrl),
                    playerType: profileKey,
                    qualityLabel: formatVariantLabel(bestPartial.variant),
                    backupCodec: bestPartial.variant.codecFamily || '',
                    codecMismatch: bestPartial.codecMismatch,
                    adSegmentCount: bestPartial.parsed.adSegmentCount,
                    liveSegmentCount: bestPartial.parsed.liveSegmentCount
                };
            }
            if (!primaryAttempt.ok && (primaryAttempt.httpStatus >= 500 || primaryAttempt.httpStatus === 429)) {
                return { clean: false, partial: false, transientFailure: true };
            }
            return null;
        }
        async function getCleanBackupPlaylist(info, targetVariant, primaryLiveCount) {
            if (!info || !info.channelName || info.isVod) {
                return null;
            }
            const now = Date.now();
            if (info.activeBackup && info.activeBackup.expiresAt > now) {
                try {
                    const cachedResult = await fetchCleanMediaFromBackup(info.activeBackup, targetVariant);
                    if (cachedResult && (cachedResult.clean || (cachedResult.partial && cachedResult.liveSegmentCount >= 6))) {
                        info.activeBackupMisses = 0;
                        return cachedResult;
                    }
                    if (cachedResult && cachedResult.transientFailure) {
                        if ((info.activeBackupMisses || 0) < config.maxActiveBackupMisses) {
                            info.activeBackupMisses = (info.activeBackupMisses || 0) + 1;
                            return null;
                        }
                    }
                } catch (_) {
                    if ((info.activeBackupMisses || 0) < config.maxActiveBackupMisses) {
                        info.activeBackupMisses = (info.activeBackupMisses || 0) + 1;
                        return null;
                    }
                }
                info.activeBackup = null;
                info.activeBackupMisses = 0;
            }
            if (now < info.nextBackupSearchAt) {
                return null;
            }
            if (info.backupSearchPromise) {
                const sharedBackup = await info.backupSearchPromise;
                if (!sharedBackup) {
                    return null;
                }
                if (sharedBackup.candidate) {
                    const res = await fetchCleanMediaFromBackup(sharedBackup.candidate, targetVariant);
                    if (res && (res.clean || (res.partial && res.liveSegmentCount >= 6))) {
                        return res;
                    }
                }
                return sharedBackup.initialResult && sharedBackup.initialResult.partial
                    ? sharedBackup.initialResult
                    : null;
            }
            const order = [];
            const seenKeys = Object.create(null);
            if (info.lastWorkingProfile) {
                const k = getProfileKey(info.lastWorkingProfile);
                seenKeys[k] = true;
                order.push(info.lastWorkingProfile);
            }
            for (let i = 0; i < config.backupProfiles.length; i++) {
                const prof = config.backupProfiles[i];
                const k = getProfileKey(prof);
                if (!seenKeys[k]) {
                    seenKeys[k] = true;
                    order.push(prof);
                }
            }
            const targetCodecFamily = targetVariant ? targetVariant.codecFamily : '';
            info.backupSearchPromise = (async function() {
                let bestPartialResult = null;
                let bestPartialCandidate = null;
                const searchStartedAt = Date.now();
                async function probeProfile(profile) {
                    const profileKey = getProfileKey(profile);
                    try {
                        const backupDeviceId = generateDeviceId();
                        const token = await fetchPlaybackAccessToken(info.channelName, profile, backupDeviceId);
                        if (!token) {
                            return null;
                        }
                        const master = await fetchBackupMaster(
                            info.channelName,
                            profile,
                            token,
                            info.usherParams,
                            targetCodecFamily
                        );
                        if (!master) {
                            return null;
                        }
                        const candidate = {
                            profileKey: profileKey,
                            profile: profile,
                            variants: master.variants,
                            expiresAt: Date.now() + config.backupTokenTtlMs
                        };
                        const testMedia = await fetchCleanMediaFromBackup(candidate, targetVariant);
                        return {
                            profile: profile,
                            profileKey: profileKey,
                            candidate: candidate,
                            testMedia: testMedia
                        };
                    } catch (err) {
                        logDebug('Backup profile failed:', profileKey, err && err.message);
                        return null;
                    }
                }
                function recordResult(res) {
                    if (!res || !res.testMedia) {
                        return null;
                    }
                    if (res.testMedia.clean) {
                        info.activeBackup = res.candidate;
                        info.activeBackupMisses = 0;
                        info.lastWorkingProfile = res.profile;
                        info.nextBackupSearchAt = 0;
                        emitStatus({
                            state: 'diag',
                            event: 'backup_attempt',
                            playerType: res.profileKey,
                            stage: 'media',
                            ok: true,
                            httpStatus: 200,
                            adCount: 0,
                            liveCount: res.testMedia.liveSegmentCount
                        });
                        logDebug('Using backup profile:', res.profileKey, res.testMedia.qualityLabel);
                        return { candidate: res.candidate, initialResult: res.testMedia };
                    }
                    if (
                        res.testMedia.partial &&
                        (!bestPartialResult || res.testMedia.liveSegmentCount > bestPartialResult.liveSegmentCount)
                    ) {
                        bestPartialResult = res.testMedia;
                        bestPartialCandidate = res.candidate;
                    }
                    return null;
                }
                const seqLimit = Math.min(2, order.length);
                for (let i = 0; i < seqLimit; i++) {
                    if (i > 0 && Date.now() - searchStartedAt >= config.maxBackupSearchMs) {
                        break;
                    }
                    const found = recordResult(await probeProfile(order[i]));
                    if (found) {
                        return found;
                    }
                }
                for (let i = seqLimit; i < order.length; i += 3) {
                    if (Date.now() - searchStartedAt >= config.maxBackupSearchMs) {
                        break;
                    }
                    const batch = order.slice(i, i + 3);
                    const batchResults = await Promise.all(batch.map(probeProfile));
                    for (let b = 0; b < batchResults.length; b++) {
                        const found = recordResult(batchResults[b]);
                        if (found) {
                            return found;
                        }
                    }
                }
                if (bestPartialResult && bestPartialResult.liveSegmentCount > (primaryLiveCount || 0)) {
                    if (bestPartialCandidate && bestPartialResult.liveSegmentCount >= 6) {
                        info.activeBackup = bestPartialCandidate;
                        info.activeBackupMisses = 0;
                        info.lastWorkingProfile = bestPartialCandidate.profile;
                        info.nextBackupSearchAt = 0;
                        return { candidate: bestPartialCandidate, initialResult: bestPartialResult };
                    }
                    return { candidate: null, initialResult: bestPartialResult };
                }
                const cooldownMs = (primaryLiveCount || 0) === 0
                    ? (config.prerollRetryCooldownMs || config.backupRetryCooldownMs)
                    : config.backupRetryCooldownMs;
                info.nextBackupSearchAt = Date.now() + cooldownMs;
                return null;
            })();
            try {
                const found = await info.backupSearchPromise;
                if (!found) {
                    return null;
                }
                if (found.initialResult && (targetVariant || !found.candidate)) {
                    return found.initialResult;
                }
                if (found.initialResult) {
                    return found.initialResult;
                }
                const fallbackRes = await fetchCleanMediaFromBackup(found.candidate, targetVariant);
                return fallbackRes && (fallbackRes.clean || fallbackRes.partial) ? fallbackRes : null;
            } finally {
                info.backupSearchPromise = null;
            }
        }
        function buildModifiedResponse(originalResponse, url, newText) {
            const headers = new Headers();
            if (originalResponse && originalResponse.headers && typeof originalResponse.headers.forEach === 'function') {
                originalResponse.headers.forEach(function(value, key) {
                    const lower = key.toLowerCase();
                    if (lower !== 'content-length' && lower !== 'content-encoding') {
                        headers.set(key, value);
                    }
                });
            }
            if (!headers.has('content-type')) {
                headers.set('content-type', 'application/vnd.apple.mpegurl');
            }
            const modified = new Response(newText, {
                status: originalResponse ? originalResponse.status : 200,
                statusText: originalResponse ? originalResponse.statusText : 'OK',
                headers: headers
            });
            try {
                Object.defineProperty(modified, 'url', {
                    value: (originalResponse && originalResponse.url) || url,
                    configurable: true
                });
            } catch (_) {}
            return modified;
        }
        function extractRequestUrl(input) {
            if (typeof input === 'string') {
                return input;
            }
            if (input && typeof input.url === 'string') {
                return input.url;
            }
            if (input && typeof input.href === 'string') {
                return input.href;
            }
            return '';
        }
        function parseUsherUrl(urlStr) {
            try {
                const u = new URL(urlStr);
                if (u.hostname !== 'usher.ttvnw.net') {
                    return null;
                }
                const liveMatch = u.pathname.match(/^\/api\/channel\/hls\/([^/]+)\.m3u8$/);
                if (liveMatch) {
                    return {
                        channelName: decodeURIComponent(liveMatch[1]).toLowerCase(),
                        isVod: false,
                        params: u.searchParams
                    };
                }
                const vodMatch = u.pathname.match(/^\/vod\/([^/]+)\.m3u8$/);
                if (vodMatch) {
                    return {
                        channelName: 'vod:' + decodeURIComponent(vodMatch[1]),
                        isVod: true,
                        params: u.searchParams
                    };
                }
            } catch (_) {}
            return null;
        }
        function isMediaPlaylistUrl(urlStr) {
            try {
                const u = new URL(urlStr);
                if (u.hostname === 'usher.ttvnw.net') {
                    return false;
                }
                const hostMatch =
                    u.hostname === 'ttvnw.net' ||
                    u.hostname.endsWith('.ttvnw.net') ||
                    u.hostname === 'twitch.tv' ||
                    u.hostname.endsWith('.twitch.tv');
                if (!hostMatch) {
                    return false;
                }
                return u.pathname.endsWith('.m3u8');
            } catch (_) {
                return false;
            }
        }
        function delayMs(ms) {
            return new Promise(function(resolve) {
                setTimeout(resolve, ms);
            });
        }
        async function handleCleanPoll(info, targetVariant, response, urlStr, rawText, fallbackResponse) {
            if (info && info.inAdBreak) {
                info.cleanPollStreak++;
                if (info.cleanPollStreak < config.cleanPollsRequired) {
                    if (
                        config.useBackupStreams &&
                        !info.isVod &&
                        info.wasUsingBackup &&
                        info.activeBackup &&
                        info.activeBackup.expiresAt > Date.now()
                    ) {
                        try {
                            const heldBackup = await fetchCleanMediaFromBackup(info.activeBackup, targetVariant);
                            if (heldBackup && (heldBackup.clean || (heldBackup.partial && heldBackup.liveSegmentCount >= 6))) {
                                info.activeBackupMisses = 0;
                                info.emptyPlaylistStreak = 0;
                                info.lastEmptyPlaylistAt = 0;
                                setBoundedMap(lastLivePlaylistsByUrl, urlStr, heldBackup.text, 64);
                                if (response.url && response.url !== urlStr) {
                                    setBoundedMap(lastLivePlaylistsByUrl, response.url, heldBackup.text, 64);
                                }
                                const rawPrimarySeqMatch = rawText.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
                                const rawPrimarySeq = rawPrimarySeqMatch ? parseInt(rawPrimarySeqMatch[1], 10) : -1;
                                const rawBackupSeqMatch = heldBackup.text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
                                const rawBackupSeq = rawBackupSeqMatch ? parseInt(rawBackupSeqMatch[1], 10) : -1;
                                emitStatus({
                                    state: 'blocking',
                                    enteredBackup: false,
                                    hasSeenCleanLive: Boolean(info.hasSeenCleanLive),
                                    playerType: heldBackup.playerType,
                                    qualityLabel: heldBackup.qualityLabel,
                                    primaryCodec: targetVariant ? targetVariant.codecFamily : '',
                                    backupCodec: heldBackup.backupCodec || '',
                                    codecMismatch: heldBackup.codecMismatch,
                                    primarySeq: rawPrimarySeq,
                                    backupSeq: rawBackupSeq,
                                    channel: info.channelName,
                                    isHevc: info.hevcDetected
                                });
                                return buildModifiedResponse(response, urlStr, heldBackup.text);
                            }
                        } catch (_) {}
                    } else {
                        return fallbackResponse;
                    }
                }
                const hadBackup = info.wasUsingBackup;
                info.inAdBreak = false;
                info.wasUsingBackup = false;
                info.activeBackup = null;
                info.activeBackupMisses = 0;
                info.cleanPollStreak = 0;
                info.emptyPlaylistStreak = 0;
                info.lastEmptyPlaylistAt = 0;
                const pSeqMatch = rawText.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
                const pSeq = pSeqMatch ? parseInt(pSeqMatch[1], 10) : -1;
                emitStatus({
                    state: 'clean',
                    recoveredFromAd: true,
                    hadBackup: hadBackup,
                    primarySeq: pSeq,
                    channel: info.channelName,
                    isHevc: info.hevcDetected
                });
            }
            return fallbackResponse;
        }
        async function handleFetch(input, init) {
            const urlStr = extractRequestUrl(input);
            const usherMeta = parseUsherUrl(urlStr);
            if (usherMeta) {
                const response = await realFetch(input, init);
                if (!response || !response.ok) {
                    return response;
                }
                try {
                    const text = await response.clone().text();
                    const variants = parseMasterM3U8(text, response.url || urlStr);
                    const hevcDetected = variants.some(function(v) {
                        return v.codecFamily === 'hevc';
                    });
                    const existing = streamInfos.get(usherMeta.channelName);
                    const info = {
                        channelName: usherMeta.channelName,
                        isVod: usherMeta.isVod,
                        usherParams: usherMeta.params,
                        variants: variants,
                        hevcDetected: hevcDetected,
                        activeBackup: null,
                        activeBackupMisses: 0,
                        lastWorkingProfile: existing ? existing.lastWorkingProfile : null,
                        nextBackupSearchAt: 0,
                        backupSearchPromise: null,
                        inAdBreak: false,
                        wasUsingBackup: false,
                        hasSeenCleanLive: false,
                        cleanPollStreak: 0,
                        emptyPlaylistStreak: 0,
                        lastEmptyPlaylistAt: 0
                    };
                    setBoundedMap(streamInfos, info.channelName, info, config.maxCachedChannels);
                    for (let i = 0; i < variants.length; i++) {
                        setBoundedMap(
                            streamInfosByUrl,
                            variants[i].url,
                            { info: info, variant: variants[i] },
                            config.maxCachedVariantUrls
                        );
                    }
                    if (!info.isVod) {
                        channelHint = info.channelName;
                    }
                    if (typeof onMasterTracked === 'function') {
                        try {
                            const usherParamsEntries = [];
                            if (usherMeta.params && typeof usherMeta.params.forEach === 'function') {
                                usherMeta.params.forEach(function(val, key) {
                                    usherParamsEntries.push([key, val]);
                                });
                            }
                            onMasterTracked({
                                channelName: info.channelName,
                                isVod: info.isVod,
                                usherParamsEntries: usherParamsEntries,
                                variants: variants,
                                hevcDetected: hevcDetected
                            });
                        } catch (_) {}
                    }
                    logDebug('Tracked master playlist for', info.channelName, 'variants:', variants.length);
                } catch (err) {
                    logDebug('Master parse error:', err && err.message);
                }
                return response;
            }
            if (isMediaPlaylistUrl(urlStr)) {
                const response = await realFetch(input, init);
                if (!response || !response.ok) {
                    return response;
                }
                try {
                    const rawText = await response.clone().text();
                    const entry = streamInfosByUrl.get(urlStr) || streamInfosByUrl.get(response.url || '');
                    let info = entry ? entry.info : null;
                    const targetVariant = entry ? entry.variant : null;
                    const parsed = parseMediaM3U8(rawText);
                    if (!info && channelHint && !parsed.isVod) {
                        info = streamInfos.get(channelHint) || null;
                        if (!info) {
                            info = {
                                channelName: channelHint,
                                isVod: false,
                                usherParams: null,
                                variants: [],
                                hevcDetected: false,
                                activeBackup: null,
                                activeBackupMisses: 0,
                                lastWorkingProfile: null,
                                nextBackupSearchAt: 0,
                                backupSearchPromise: null,
                                inAdBreak: false,
                                wasUsingBackup: false,
                                hasSeenCleanLive: false,
                                cleanPollStreak: 0,
                                emptyPlaylistStreak: 0,
                                lastEmptyPlaylistAt: 0
                            };
                            setBoundedMap(streamInfos, info.channelName, info, config.maxCachedChannels);
                        }
                    }
                    const detection = detectAds(rawText, parsed, info ? info.hasSeenCleanLive : false);
                    if (!detection.hasAdSegments && !detection.hasAdTags) {
                        if (!parsed.isVod && detection.hasLiveSegments) {
                            const cleanSnap = stripPrefetchLines(rawText);
                            setBoundedMap(lastLivePlaylistsByUrl, urlStr, cleanSnap, 64);
                            if (response.url && response.url !== urlStr) {
                                setBoundedMap(lastLivePlaylistsByUrl, response.url, cleanSnap, 64);
                            }
                        }
                        if (info && detection.hasLiveSegments) {
                            info.hasSeenCleanLive = true;
                            info.emptyPlaylistStreak = 0;
                            info.lastEmptyPlaylistAt = 0;
                        }
                        return handleCleanPoll(info, targetVariant, response, urlStr, rawText, response);
                    }
                    if (!detection.hasAdSegments && detection.hasAdTags) {
                        const strippedTagsOnly = stripAdsFromM3U8(rawText);
                        if (!parsed.isVod && strippedTagsOnly.keptCount > 0) {
                            const tagsSnap = stripPrefetchLines(strippedTagsOnly.text);
                            setBoundedMap(lastLivePlaylistsByUrl, urlStr, tagsSnap, 64);
                            if (response.url && response.url !== urlStr) {
                                setBoundedMap(lastLivePlaylistsByUrl, response.url, tagsSnap, 64);
                            }
                            if (info) {
                                info.emptyPlaylistStreak = 0;
                                info.lastEmptyPlaylistAt = 0;
                            }
                        }
                        return handleCleanPoll(
                            info,
                            targetVariant,
                            response,
                            urlStr,
                            rawText,
                            buildModifiedResponse(response, urlStr, strippedTagsOnly.text)
                        );
                    }
                    if (info) {
                        info.inAdBreak = true;
                        info.cleanPollStreak = 0;
                    }
                    if (config.useBackupStreams && info && !info.isVod) {
                        const backup = await getCleanBackupPlaylist(info, targetVariant, parsed.liveSegmentCount);
                        if (backup) {
                            const enteredBackup = !info.wasUsingBackup;
                            info.wasUsingBackup = true;
                            info.emptyPlaylistStreak = 0;
                            info.lastEmptyPlaylistAt = 0;
                            setBoundedMap(lastLivePlaylistsByUrl, urlStr, backup.text, 64);
                            if (response.url && response.url !== urlStr) {
                                setBoundedMap(lastLivePlaylistsByUrl, response.url, backup.text, 64);
                            }
                            const primarySeqMatch = rawText.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
                            const rawPrimarySeq = primarySeqMatch ? parseInt(primarySeqMatch[1], 10) : -1;
                            const backupSeqMatch = backup.text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
                            const rawBackupSeq = backupSeqMatch ? parseInt(backupSeqMatch[1], 10) : -1;
                            emitStatus({
                                state: 'blocking',
                                enteredBackup: enteredBackup,
                                hasSeenCleanLive: Boolean(info.hasSeenCleanLive),
                                playerType: backup.playerType,
                                qualityLabel: backup.qualityLabel,
                                primaryCodec: targetVariant ? targetVariant.codecFamily : '',
                                backupCodec: backup.backupCodec || '',
                                codecMismatch: backup.codecMismatch,
                                primarySeq: rawPrimarySeq,
                                backupSeq: rawBackupSeq,
                                channel: info.channelName,
                                isHevc: info.hevcDetected
                            });
                            return buildModifiedResponse(response, urlStr, backup.text);
                        }
                    }
                    let stripped = stripAdsFromM3U8(rawText);
                    let targetRes = response;
                    if (!parsed.isVod && stripped.keptCount > 0) {
                        if (info) {
                            info.emptyPlaylistStreak = 0;
                            info.lastEmptyPlaylistAt = 0;
                        }
                        const liveSnap = stripPrefetchLines(stripped.text);
                        setBoundedMap(lastLivePlaylistsByUrl, urlStr, liveSnap, 64);
                        if (response.url && response.url !== urlStr) {
                            setBoundedMap(lastLivePlaylistsByUrl, response.url, liveSnap, 64);
                        }
                    }
                    if (!parsed.isVod && stripped.keptCount === 0) {
                        const heldPlaylist =
                            lastLivePlaylistsByUrl.get(urlStr) ||
                            lastLivePlaylistsByUrl.get(response.url || '');
                        if (heldPlaylist) {
                            if (info) {
                                info.emptyPlaylistStreak = 0;
                                info.lastEmptyPlaylistAt = 0;
                            }
                            emitStatus({
                                state: 'stripping',
                                strippedCount: stripped.strippedCount,
                                keptCount: 0,
                                heldLastLive: true,
                                channel: info ? info.channelName : '',
                                isHevc: info ? info.hevcDetected : false
                            });
                            return buildModifiedResponse(response, urlStr, heldPlaylist);
                        }
                        if (info) {
                            if (info.emptyPlaylistStreak > 0 && config.emptyPlaylistDelayMs > 0) {
                                const elapsed = Date.now() - (info.lastEmptyPlaylistAt || 0);
                                if (elapsed < config.emptyPlaylistDelayMs) {
                                    await delayMs(config.emptyPlaylistDelayMs - elapsed);
                                    try {
                                        const refreshedRes = await realFetch(input, init);
                                        if (refreshedRes && refreshedRes.ok) {
                                            const refreshedText = await refreshedRes.clone().text();
                                            const refreshedParsed = parseMediaM3U8(refreshedText);
                                            const refreshedDetection = detectAds(refreshedText, refreshedParsed, info.hasSeenCleanLive);
                                            if (!refreshedDetection.hasAdSegments && !refreshedDetection.hasAdTags) {
                                                if (!refreshedParsed.isVod && refreshedDetection.hasLiveSegments) {
                                                    const rSnap = stripPrefetchLines(refreshedText);
                                                    setBoundedMap(lastLivePlaylistsByUrl, urlStr, rSnap, 64);
                                                    if (refreshedRes.url && refreshedRes.url !== urlStr) {
                                                        setBoundedMap(lastLivePlaylistsByUrl, refreshedRes.url, rSnap, 64);
                                                    }
                                                    info.hasSeenCleanLive = true;
                                                    info.emptyPlaylistStreak = 0;
                                                    info.lastEmptyPlaylistAt = 0;
                                                }
                                                return handleCleanPoll(info, targetVariant, refreshedRes, urlStr, refreshedText, refreshedRes);
                                            }
                                            if (!refreshedDetection.hasAdSegments && refreshedDetection.hasAdTags) {
                                                const refreshedTagsOnly = stripAdsFromM3U8(refreshedText);
                                                if (!refreshedParsed.isVod && refreshedTagsOnly.keptCount > 0) {
                                                    const rtSnap = stripPrefetchLines(refreshedTagsOnly.text);
                                                    setBoundedMap(lastLivePlaylistsByUrl, urlStr, rtSnap, 64);
                                                    if (refreshedRes.url && refreshedRes.url !== urlStr) {
                                                        setBoundedMap(lastLivePlaylistsByUrl, refreshedRes.url, rtSnap, 64);
                                                    }
                                                    info.emptyPlaylistStreak = 0;
                                                    info.lastEmptyPlaylistAt = 0;
                                                }
                                                return handleCleanPoll(
                                                    info,
                                                    targetVariant,
                                                    refreshedRes,
                                                    urlStr,
                                                    refreshedText,
                                                    buildModifiedResponse(refreshedRes, urlStr, refreshedTagsOnly.text)
                                                );
                                            }
                                            const refreshedStripped = stripAdsFromM3U8(refreshedText);
                                            if (refreshedStripped.keptCount > 0) {
                                                info.emptyPlaylistStreak = 0;
                                                info.lastEmptyPlaylistAt = 0;
                                                const rsSnap = stripPrefetchLines(refreshedStripped.text);
                                                setBoundedMap(lastLivePlaylistsByUrl, urlStr, rsSnap, 64);
                                                if (refreshedRes.url && refreshedRes.url !== urlStr) {
                                                    setBoundedMap(lastLivePlaylistsByUrl, refreshedRes.url, rsSnap, 64);
                                                }
                                                emitStatus({
                                                    state: 'stripping',
                                                    strippedCount: refreshedStripped.strippedCount,
                                                    keptCount: refreshedStripped.keptCount,
                                                    heldLastLive: false,
                                                    channel: info.channelName,
                                                    isHevc: info.hevcDetected
                                                });
                                                return buildModifiedResponse(refreshedRes, urlStr, refreshedStripped.text);
                                            }
                                            stripped = refreshedStripped;
                                            targetRes = refreshedRes;
                                        }
                                    } catch (_) {}
                                }
                            }
                            info.emptyPlaylistStreak = (info.emptyPlaylistStreak || 0) + 1;
                            info.lastEmptyPlaylistAt = Date.now();
                        }
                    }
                    emitStatus({
                        state: 'stripping',
                        strippedCount: stripped.strippedCount,
                        keptCount: stripped.keptCount,
                        heldLastLive: false,
                        channel: info ? info.channelName : '',
                        isHevc: info ? info.hevcDetected : false
                    });
                    return buildModifiedResponse(targetRes, urlStr, stripped.text);
                } catch (err) {
                    logDebug('Media playlist fail-open:', err && err.message);
                    return response;
                }
            }
            return realFetch(input, init);
        }
        return {
            handleFetch: handleFetch,
            updateHeaders: updateHeaders,
            updateStreamInfo: updateStreamInfo,
            updateChannelHint: updateChannelHint,
            parseMasterM3U8: parseMasterM3U8,
            selectMatchingVariant: selectMatchingVariant,
            parseMediaM3U8: parseMediaM3U8,
            detectAds: detectAds,
            stripAdsFromM3U8: stripAdsFromM3U8,
            resolvePlaylistUrls: resolvePlaylistUrls
        };
    }
    function workerBootstrap(msgTag, config, initialHeaders, initialChannel, engineFactory) {
        const nativePostMessage = self.postMessage.bind(self);
        const nativeFetch = self.fetch.bind(self);
        const nativeAddEventListener = self.addEventListener.bind(self);
        const nativeRemoveEventListener = self.removeEventListener.bind(self);
        const engine = engineFactory(config, initialHeaders, nativeFetch, function(status) {
            nativePostMessage(Object.assign({}, status, {
                [msgTag]: true,
                type: 'STATUS'
            }));
        }, function(masterPayload) {
            nativePostMessage({
                [msgTag]: true,
                type: 'MASTER_TRACKED',
                master: masterPayload
            });
        }, initialChannel);
        self.fetch = function(input, init) {
            return engine.handleFetch(input, init);
        };
        const wrappedListeners = new WeakMap();
        self.addEventListener = function(type, listener, options) {
            if (type === 'message' && (typeof listener === 'function' || (listener && typeof listener.handleEvent === 'function'))) {
                let wrapped = wrappedListeners.get(listener);
                if (!wrapped) {
                    wrapped = function(event) {
                        if (event && event.data && event.data[msgTag] === true) {
                            return;
                        }
                        if (typeof listener === 'function') {
                            return listener.call(this, event);
                        }
                        return listener.handleEvent(event);
                    };
                    wrappedListeners.set(listener, wrapped);
                }
                return nativeAddEventListener(type, wrapped, options);
            }
            return nativeAddEventListener(type, listener, options);
        };
        self.removeEventListener = function(type, listener, options) {
            if (type === 'message' && listener && wrappedListeners.has(listener)) {
                return nativeRemoveEventListener(type, wrappedListeners.get(listener), options);
            }
            return nativeRemoveEventListener(type, listener, options);
        };
        nativeAddEventListener('message', function(event) {
            const data = event && event.data;
            if (!data || data[msgTag] !== true) {
                return;
            }
            if (typeof event.stopImmediatePropagation === 'function') {
                event.stopImmediatePropagation();
            }
            if (data.type === 'UPDATE_HEADERS') {
                engine.updateHeaders(data.headers);
            } else if (data.type === 'UPDATE_STREAM_INFO') {
                engine.updateStreamInfo(data.master);
            } else if (data.type === 'UPDATE_CHANNEL') {
                engine.updateChannelHint(data.channel);
            }
        });
        try {
            let userOnMessage = null;
            let desc = null;
            let proto = self;
            while (proto) {
                desc = Object.getOwnPropertyDescriptor(proto, 'onmessage');
                if (desc && desc.set && desc.get) {
                    break;
                }
                desc = null;
                proto = Object.getPrototypeOf(proto);
            }
            if (desc && desc.set && desc.get) {
                Object.defineProperty(self, 'onmessage', {
                    configurable: true,
                    enumerable: true,
                    get: function() {
                        return userOnMessage;
                    },
                    set: function(fn) {
                        userOnMessage = typeof fn === 'function' ? fn : null;
                        desc.set.call(self, userOnMessage ? function(event) {
                            if (event && event.data && event.data[msgTag] === true) {
                                return;
                            }
                            return userOnMessage.call(this, event);
                        } : null);
                    }
                });
            }
        } catch (_) {}
        return function notifyReady() {
            nativePostMessage({
                [msgTag]: true,
                type: 'WORKER_READY'
            });
        };
    }
    const capturedHeaders = {
        'client-id': CONFIG.defaultClientId
    };
    const activeWorkers = new Set();
    const activeWrappedBlobUrls = new Set();
    const pendingRevokes = new Map();
    const nativeWorkerPostMessageMap = new WeakMap();
    const NativeFetch = window.fetch.bind(window);
    const NativeWorker = window.Worker;
    const NativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);
    let latestMasterInfo = null;
    let lastLocationChannel = '';
    let lastBannerState = null;
    let bannerAutoHideTimer = null;
    let bannerElement = null;
    let lastStallRecoveryAt = 0;
    let lastPlayerSyncAt = 0;
    let stallWatchdogOuterTimer = null;
    let stallWatchdogInnerTimer = null;
    const RESERVED_TWITCH_PATHS = {
        directory: true,
        videos: true,
        clips: true,
        downloads: true,
        jobs: true,
        settings: true,
        subscriptions: true,
        inventory: true,
        drops: true,
        wallet: true,
        turbo: true,
        prime: true,
        moderator: true,
        popout: true,
        u: true,
        p: true,
        search: true,
        following: true,
        browse: true
    };
    function getChannelFromLocation() {
        try {
            const u = new URL(window.location.href);
            const parts = u.pathname.split('/').filter(Boolean);
            if (parts.length === 1) {
                const slug = parts[0].toLowerCase();
                if (!RESERVED_TWITCH_PATHS[slug]) {
                    return slug;
                }
            } else if (parts.length >= 2 && parts[0].toLowerCase() === 'popout') {
                const slug = parts[1].toLowerCase();
                if (!RESERVED_TWITCH_PATHS[slug]) {
                    return slug;
                }
            }
        } catch (_) {}
        return '';
    }
    const debugState = {
        version: SCRIPT_VERSION,
        hookedWorkers: 0,
        skippedWorkers: 0,
        lastWorkerError: null,
        lastChannel: null,
        lastStatus: null,
        playerSyncCount: 0,
        lastSyncAction: null,
        lastBackupAttempts: [],
        events: []
    };
    function pushDebugEvent(entry) {
        debugState.events.push(Object.assign({ ts: Date.now() }, entry));
        if (debugState.events.length > 30) {
            debugState.events.shift();
        }
    }
    try {
        Object.defineProperty(window, '__twitchAdStripDebug', {
            value: debugState,
            configurable: true,
            enumerable: false,
            writable: false
        });
    } catch (_) {
        window.__twitchAdStripDebug = debugState;
    }
    lastLocationChannel = getChannelFromLocation();
    if (lastLocationChannel) {
        debugState.lastChannel = lastLocationChannel;
    }
    function getPrimaryVideoElement() {
        if (typeof document.querySelectorAll !== 'function') {
            return document.querySelector('video');
        }
        const videos = document.querySelectorAll('video');
        if (!videos || videos.length === 0) {
            return null;
        }
        if (videos.length === 1) {
            return videos[0];
        }
        let hasVisibleArea = false;
        const measured = [];
        for (let i = 0; i < videos.length; i++) {
            const v = videos[i];
            if (!v) {
                continue;
            }
            let area = 0;
            try {
                if (typeof v.getBoundingClientRect === 'function') {
                    const rect = v.getBoundingClientRect();
                    if (rect && rect.width > 0 && rect.height > 0) {
                        area = rect.width * rect.height;
                    }
                }
            } catch (_) {}
            if (area <= 0) {
                area = (v.videoWidth || 0) * (v.videoHeight || 0);
            }
            if (area > 0) {
                hasVisibleArea = true;
            }
            measured.push({ video: v, area: area });
        }
        let best = null;
        let bestScore = -1;
        for (let i = 0; i < measured.length; i++) {
            const item = measured[i];
            const v = item.video;
            if (hasVisibleArea && item.area <= 0) {
                continue;
            }
            const score =
                item.area +
                (!v.ended ? 1000000000000 : 0) +
                (!v.paused ? 1000000000000 : 0);
            if (score > bestScore) {
                bestScore = score;
                best = v;
            }
        }
        return best || videos[0];
    }
    function getBannerElement() {
        if (!CONFIG.showStatusBanner) {
            return null;
        }
        const video = getPrimaryVideoElement();
        const container =
            document.querySelector('.video-player__container') ||
            document.querySelector('[data-a-target="video-player"]') ||
            (video && video.parentElement) ||
            document.body;
        if (!container) {
            return null;
        }
        if (!bannerElement) {
            bannerElement = document.createElement('div');
            bannerElement.setAttribute('data-twitch-adstrip-banner', 'true');
            bannerElement.style.position = 'absolute';
            bannerElement.style.top = '12px';
            bannerElement.style.left = '12px';
            bannerElement.style.zIndex = '2147483647';
            bannerElement.style.padding = '4px 10px';
            bannerElement.style.borderRadius = '4px';
            bannerElement.style.background = 'rgba(24, 24, 27, 0.85)';
            bannerElement.style.color = '#efeff1';
            bannerElement.style.fontFamily = 'Inter, Roobert, "Helvetica Neue", Helvetica, Arial, sans-serif';
            bannerElement.style.fontSize = '12px';
            bannerElement.style.fontWeight = '600';
            bannerElement.style.lineHeight = '16px';
            bannerElement.style.pointerEvents = 'none';
            bannerElement.style.display = 'none';
        }
        if (bannerElement.parentElement !== container) {
            container.appendChild(bannerElement);
        }
        return bannerElement;
    }
    function updateStatusBanner(status) {
        if (!status || !CONFIG.showStatusBanner) {
            return;
        }
        if (bannerAutoHideTimer) {
            clearTimeout(bannerAutoHideTimer);
            bannerAutoHideTimer = null;
        }
        const el = getBannerElement();
        if (!el) {
            return;
        }
        if (status.state === 'clean') {
            el.style.display = 'none';
            lastBannerState = 'clean';
            return;
        }
        let label = '';
        if (status.state === 'blocking') {
            const parts = [];
            if (status.playerType) parts.push(status.playerType);
            if (status.qualityLabel) parts.push(status.qualityLabel);
            label = parts.length > 0 ? 'Ad blocked (' + parts.join(' \u00b7 ') + ')' : 'Ad blocked';
        } else if (status.state === 'stripping') {
            label = 'Skipping ad break...';
        }
        if (!label) {
            return;
        }
        if (lastBannerState !== status.state || el.textContent !== label) {
            el.textContent = label;
        }
        el.style.display = 'block';
        lastBannerState = status.state;
        bannerAutoHideTimer = setTimeout(function() {
            if (bannerElement) {
                bannerElement.style.display = 'none';
            }
        }, 12000);
    }
    function resolvePlayerApi(inst) {
        if (!inst || typeof inst !== 'object') {
            return null;
        }
        if (typeof inst.pause === 'function' && typeof inst.play === 'function') {
            return inst;
        }
        if (inst.core && typeof inst.core.pause === 'function' && typeof inst.core.play === 'function') {
            return inst.core;
        }
        return null;
    }
    function getReactFiberFromElement(el) {
        if (!el || typeof el !== 'object') {
            return null;
        }
        const keys = Object.keys(el);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (
                k.startsWith('__reactFiber$') ||
                k.startsWith('__reactContainer$') ||
                k.startsWith('__reactInternalInstance$')
            ) {
                const fiber = el[k];
                if (fiber && typeof fiber === 'object') {
                    return fiber;
                }
            }
        }
        return null;
    }
    function extractPlayerApiFromFiber(node) {
        if (!node || typeof node !== 'object') {
            return null;
        }
        const candidates = [
            node.memoizedProps && node.memoizedProps.mediaPlayerInstance,
            node.pendingProps && node.pendingProps.mediaPlayerInstance,
            node.stateNode && node.stateNode.props && node.stateNode.props.mediaPlayerInstance,
            node.stateNode && node.stateNode.mediaPlayerInstance
        ];
        for (let c = 0; c < candidates.length; c++) {
            const api = resolvePlayerApi(candidates[c]);
            if (api) {
                return api;
            }
        }
        return null;
    }
    function bfsReactFiber(startFiber, visited, maxSteps) {
        if (!startFiber || typeof startFiber !== 'object') {
            return null;
        }
        const queue = [startFiber];
        let head = 0;
        let steps = 0;
        while (head < queue.length && steps < maxSteps) {
            const node = queue[head++];
            if (!node || typeof node !== 'object' || visited.has(node)) {
                continue;
            }
            visited.add(node);
            steps++;
            const api = extractPlayerApiFromFiber(node);
            if (api) {
                return api;
            }
            if (node.child) {
                queue.push(node.child);
            }
            if (node.sibling) {
                queue.push(node.sibling);
            }
            if (node.stateNode && node.stateNode.current && node.stateNode.current !== node) {
                queue.push(node.stateNode.current);
            }
        }
        return null;
    }
    function findTwitchPlayerInstance() {
        try {
            const visited = new Set();
            const rawSeeds = [
                getPrimaryVideoElement(),
                document.querySelector('.video-player__container'),
                document.querySelector('[data-a-target="video-player"]')
            ];
            const seeds = [];
            for (let i = 0; i < rawSeeds.length; i++) {
                const el = rawSeeds[i];
                if (el && seeds.indexOf(el) === -1) {
                    seeds.push(el);
                }
            }
            for (let i = 0; i < seeds.length; i++) {
                const seedFiber = getReactFiberFromElement(seeds[i]);
                if (!seedFiber) {
                    continue;
                }
                let ancestor = seedFiber;
                let hops = 0;
                while (ancestor && typeof ancestor === 'object' && hops < 150) {
                    const api = extractPlayerApiFromFiber(ancestor);
                    if (api) {
                        return api;
                    }
                    ancestor = ancestor.return;
                    hops++;
                }
                const subtreeApi = bfsReactFiber(seedFiber, visited, 1500);
                if (subtreeApi) {
                    return subtreeApi;
                }
            }
            const rootEl = document.querySelector('#root') || document.body;
            const rootFiber = getReactFiberFromElement(rootEl);
            if (rootFiber) {
                return bfsReactFiber(rootFiber, visited, 4000);
            }
        } catch (_) {}
        return null;
    }
    function resyncTwitchPlayer(reason, forceHard) {
        try {
            if (!forceHard && !CONFIG.syncPlayerOnSwap) {
                return;
            }
            if (forceHard && !CONFIG.recoverStalledVideo) {
                return;
            }
            const now = Date.now();
            if (now - lastPlayerSyncAt < CONFIG.reloadCooldownMs) {
                return;
            }
            const player = findTwitchPlayerInstance();
            const video = getPrimaryVideoElement();
            const isManuallyPaused = player && typeof player.isPaused === 'function'
                ? player.isPaused()
                : Boolean(video && video.paused);
            if (isManuallyPaused) {
                return;
            }
            if (!player && !video) {
                const btnOnly = document.querySelector('[data-a-target="player-play-pause-button"]');
                if (!btnOnly) {
                    return;
                }
            }
            lastPlayerSyncAt = now;
            let prevVol;
            let prevMuted;
            try {
                if (player && typeof player.getVolume === 'function') {
                    prevVol = player.getVolume();
                }
                if (player && typeof player.isMuted === 'function') {
                    prevMuted = player.isMuted();
                }
            } catch (_) {}
            function restoreAudio() {
                try {
                    if (player && prevVol !== undefined && typeof player.setVolume === 'function') {
                        if (typeof player.getVolume !== 'function' || player.getVolume() !== prevVol) {
                            player.setVolume(prevVol);
                        }
                    }
                    if (player && prevMuted !== undefined && typeof player.setMuted === 'function') {
                        if (typeof player.isMuted !== 'function' || player.isMuted() !== prevMuted) {
                            player.setMuted(prevMuted);
                        }
                    }
                } catch (_) {}
            }
            if (forceHard) {
                let reloaded = false;
                if (player && typeof player.getPath === 'function' && typeof player.load === 'function') {
                    const path = player.getPath();
                    if (typeof path === 'string' && path.length > 0) {
                        reloaded = true;
                        player.load(path);
                        setTimeout(function() {
                            try {
                                const r = player.play();
                                if (r && typeof r.catch === 'function') {
                                    r.catch(function() {});
                                }
                                restoreAudio();
                            } catch (_) {}
                        }, 150);
                    }
                }
                if (!reloaded && player && typeof player.getSrc === 'function' && typeof player.setSrc === 'function') {
                    const src = player.getSrc();
                    if (typeof src === 'string' && src.length > 0) {
                        reloaded = true;
                        player.setSrc(src);
                        setTimeout(function() {
                            try {
                                const r = player.play();
                                if (r && typeof r.catch === 'function') {
                                    r.catch(function() {});
                                }
                                restoreAudio();
                            } catch (_) {}
                        }, 150);
                    }
                }
                if (!reloaded && player) {
                    if (video && video.buffered && video.buffered.length > 0) {
                        const end = video.buffered.end(video.buffered.length - 1);
                        if (end - video.currentTime > 1.5) {
                            video.currentTime = Math.max(0, end - 0.5);
                        }
                    }
                    player.pause();
                    setTimeout(function() {
                        try {
                            const r = player.play();
                            if (r && typeof r.catch === 'function') {
                                r.catch(function() {});
                            }
                            restoreAudio();
                        } catch (_) {}
                    }, 250);
                } else if (!reloaded && video) {
                    if (video.buffered && video.buffered.length > 0) {
                        const end = video.buffered.end(video.buffered.length - 1);
                        if (end - video.currentTime > 1.5) {
                            video.currentTime = Math.max(0, end - 0.5);
                        }
                    }
                    video.pause();
                    setTimeout(function() {
                        try {
                            const playPromise = video.play();
                            if (playPromise && typeof playPromise.catch === 'function') {
                                playPromise.catch(function() {});
                            }
                        } catch (_) {}
                    }, 200);
                }
            } else {
                if (player) {
                    player.pause();
                    setTimeout(function() {
                        try {
                            const r = player.play();
                            if (r && typeof r.catch === 'function') {
                                r.catch(function() {});
                            }
                            restoreAudio();
                        } catch (_) {}
                    }, 150);
                } else {
                    const btn = document.querySelector('[data-a-target="player-play-pause-button"]');
                    if (btn && typeof btn.click === 'function') {
                        btn.click();
                        setTimeout(function() {
                            try {
                                btn.click();
                            } catch (_) {}
                        }, 150);
                    } else if (video) {
                        video.pause();
                        setTimeout(function() {
                            try {
                                const playPromise = video.play();
                                if (playPromise && typeof playPromise.catch === 'function') {
                                    playPromise.catch(function() {});
                                }
                            } catch (_) {}
                        }, 150);
                    }
                }
            }
            debugState.playerSyncCount++;
            debugState.lastSyncAction = {
                reason: reason,
                mode: forceHard ? 'hard' : 'soft',
                usedReactPlayer: Boolean(player),
                ts: now
            };
            pushDebugEvent({
                event: 'player_sync',
                reason: reason,
                mode: forceHard ? 'hard' : 'soft',
                usedReactPlayer: Boolean(player)
            });
        } catch (_) {}
    }
    function readTotalVideoFrames(video) {
        try {
            if (video && typeof video.getVideoPlaybackQuality === 'function') {
                const quality = video.getVideoPlaybackQuality();
                if (quality && typeof quality.totalVideoFrames === 'number' && Number.isFinite(quality.totalVideoFrames)) {
                    return quality.totalVideoFrames;
                }
            }
        } catch (_) {}
        return null;
    }
    function scheduleStallRecovery(status) {
        if (!CONFIG.recoverStalledVideo || !status || (!status.recoveredFromAd && !status.enteredBackup)) {
            return;
        }
        if (status.isHevc && CONFIG.skipReloadOnHevc) {
            return;
        }
        if (stallWatchdogOuterTimer) {
            clearTimeout(stallWatchdogOuterTimer);
            stallWatchdogOuterTimer = null;
        }
        if (stallWatchdogInnerTimer) {
            clearTimeout(stallWatchdogInnerTimer);
            stallWatchdogInnerTimer = null;
        }
        stallWatchdogOuterTimer = setTimeout(function() {
            stallWatchdogOuterTimer = null;
            try {
                const video = getPrimaryVideoElement();
                if (!video || video.paused || video.ended) {
                    return;
                }
                const t1 = video.currentTime;
                const f1 = readTotalVideoFrames(video);
                stallWatchdogInnerTimer = setTimeout(function() {
                    stallWatchdogInnerTimer = null;
                    try {
                        if (!video || video.paused || video.ended) {
                            return;
                        }
                        const now = Date.now();
                        if (now - lastStallRecoveryAt < 15000) {
                            return;
                        }
                        const timeStalled = Math.abs(video.currentTime - t1) < 0.05;
                        const isHidden = Boolean(typeof document !== 'undefined' && document.hidden);
                        const f2 = readTotalVideoFrames(video);
                        const framesStalled = !isHidden && video.videoWidth > 0 && f1 !== null && f2 !== null && f2 <= f1;
                        if (timeStalled || framesStalled) {
                            lastStallRecoveryAt = now;
                            if (video.buffered && video.buffered.length > 0) {
                                const end = video.buffered.end(video.buffered.length - 1);
                                if (end - video.currentTime > 1.5) {
                                    video.currentTime = Math.max(0, end - 0.5);
                                }
                            }
                            resyncTwitchPlayer('stall_watchdog', true);
                        }
                    } catch (_) {}
                }, 2500);
            } catch (_) {}
        }, 3000);
    }
    function handleEngineStatus(status) {
        if (!status) {
            return;
        }
        if (status.state === 'diag') {
            const diagEntry = {
                event: status.event || 'diag',
                playerType: status.playerType || '',
                stage: status.stage || '',
                ok: Boolean(status.ok),
                httpStatus: status.httpStatus || 0,
                adCount: status.adCount || 0,
                liveCount: status.liveCount || 0
            };
            pushDebugEvent(diagEntry);
            if (diagEntry.event === 'backup_attempt') {
                debugState.lastBackupAttempts.push(Object.assign({ ts: Date.now() }, diagEntry));
                if (debugState.lastBackupAttempts.length > 12) {
                    debugState.lastBackupAttempts.shift();
                }
            }
            return;
        }
        debugState.lastStatus = {
            state: status.state,
            channel: status.channel || '',
            playerType: status.playerType || '',
            qualityLabel: status.qualityLabel || '',
            primaryCodec: status.primaryCodec || '',
            backupCodec: status.backupCodec || '',
            codecMismatch: Boolean(status.codecMismatch),
            primarySeq: typeof status.primarySeq === 'number' ? status.primarySeq : -1,
            backupSeq: typeof status.backupSeq === 'number' ? status.backupSeq : -1,
            strippedCount: status.strippedCount || 0,
            keptCount: status.keptCount || 0,
            heldLastLive: Boolean(status.heldLastLive)
        };
        if (status.channel) {
            debugState.lastChannel = status.channel;
        }
        pushDebugEvent(Object.assign({ event: 'status' }, debugState.lastStatus));
        updateStatusBanner(status);
        if (status.state === 'blocking' && status.enteredBackup) {
            if (status.hasSeenCleanLive) {
                resyncTwitchPlayer('enter_backup', false);
            }
            scheduleStallRecovery(status);
        } else if (status.state === 'clean' && status.recoveredFromAd) {
            if (status.hadBackup) {
                resyncTwitchPlayer('exit_backup', false);
            }
            scheduleStallRecovery(status);
        }
    }
    function broadcastToActiveWorkers(message, excludeWorker) {
        activeWorkers.forEach(function(worker) {
            if (worker === excludeWorker) {
                return;
            }
            const post = nativeWorkerPostMessageMap.get(worker);
            if (post) {
                try {
                    post(message);
                } catch (_) {}
            }
        });
    }
    function handleMasterTracked(masterPayload, sourceWorker) {
        if (!masterPayload) {
            return;
        }
        latestMasterInfo = masterPayload;
        if (sourceWorker) {
            mainEngine.updateStreamInfo(masterPayload);
        }
        if (!masterPayload.isVod && masterPayload.channelName) {
            debugState.lastChannel = masterPayload.channelName;
        }
        pushDebugEvent({
            event: 'master',
            channel: masterPayload.channelName || '',
            variants: Array.isArray(masterPayload.variants) ? masterPayload.variants.length : 0
        });
        broadcastToActiveWorkers({
            [MSG_TAG]: true,
            type: 'UPDATE_STREAM_INFO',
            master: masterPayload
        }, sourceWorker);
    }
    const mainEngine = createAdStripEngine(
        CONFIG,
        capturedHeaders,
        NativeFetch,
        handleEngineStatus,
        handleMasterTracked,
        lastLocationChannel
    );
    function flushPendingRevoke(blobUrl) {
        activeWrappedBlobUrls.delete(blobUrl);
        const timer = pendingRevokes.get(blobUrl);
        if (timer) {
            clearTimeout(timer);
            pendingRevokes.delete(blobUrl);
            try {
                NativeRevokeObjectURL(blobUrl);
            } catch (_) {}
        }
    }
    URL.revokeObjectURL = function(url) {
        const strUrl = String(url || '');
        if (activeWrappedBlobUrls.has(strUrl)) {
            if (!pendingRevokes.has(strUrl)) {
                const timer = setTimeout(function() {
                    pendingRevokes.delete(strUrl);
                    activeWrappedBlobUrls.delete(strUrl);
                    try {
                        NativeRevokeObjectURL(strUrl);
                    } catch (_) {}
                }, CONFIG.blobRevokeDelayMs);
                pendingRevokes.set(strUrl, timer);
            }
            return;
        }
        return NativeRevokeObjectURL(url);
    };
    function readHeadersFromRequest(input, init) {
        const collected = Object.create(null);
        const allowed = {
            'client-id': true,
            'client-version': true,
            'client-integrity': true
        };
        function absorb(headersObj) {
            if (!headersObj) {
                return;
            }
            if (typeof headersObj.forEach === 'function') {
                headersObj.forEach(function(value, key) {
                    const lower = String(key).toLowerCase();
                    if (allowed[lower] && typeof value === 'string' && value) {
                        collected[lower] = value;
                    }
                });
            } else if (Array.isArray(headersObj)) {
                for (let i = 0; i < headersObj.length; i++) {
                    const pair = headersObj[i];
                    if (Array.isArray(pair) && pair.length >= 2) {
                        const lower = String(pair[0]).toLowerCase();
                        if (allowed[lower] && typeof pair[1] === 'string' && pair[1]) {
                            collected[lower] = pair[1];
                        }
                    }
                }
            } else if (typeof headersObj === 'object') {
                const keys = Object.keys(headersObj);
                for (let i = 0; i < keys.length; i++) {
                    const lower = keys[i].toLowerCase();
                    const value = headersObj[keys[i]];
                    if (allowed[lower] && typeof value === 'string' && value) {
                        collected[lower] = value;
                    }
                }
            }
        }
        if (input && typeof input === 'object' && input.headers) {
            absorb(input.headers);
        }
        if (init && init.headers) {
            absorb(init.headers);
        }
        return collected;
    }
    function propagateHeaders(nextHeaders) {
        let changed = false;
        const keys = Object.keys(nextHeaders);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (capturedHeaders[k] !== nextHeaders[k]) {
                capturedHeaders[k] = nextHeaders[k];
                changed = true;
            }
        }
        if (!changed) {
            return;
        }
        mainEngine.updateHeaders(capturedHeaders);
        activeWorkers.forEach(function(worker) {
            const post = nativeWorkerPostMessageMap.get(worker);
            if (post) {
                try {
                    post({
                        [MSG_TAG]: true,
                        type: 'UPDATE_HEADERS',
                        headers: Object.assign({}, capturedHeaders)
                    });
                } catch (_) {}
            }
        });
    }
    function syncLocationChannel() {
        const currentChannel = getChannelFromLocation();
        if (currentChannel && currentChannel !== lastLocationChannel) {
            lastLocationChannel = currentChannel;
            debugState.lastChannel = currentChannel;
            mainEngine.updateChannelHint(currentChannel);
            broadcastToActiveWorkers({
                [MSG_TAG]: true,
                type: 'UPDATE_CHANNEL',
                channel: currentChannel
            });
        }
    }
    window.fetch = function(input, init) {
        syncLocationChannel();
        let urlStr = '';
        if (typeof input === 'string') {
            urlStr = input;
        } else if (input && typeof input.url === 'string') {
            urlStr = input.url;
        } else if (input && typeof input.href === 'string') {
            urlStr = input.href;
        }
        try {
            if (urlStr) {
                const parsedUrl = new URL(urlStr, window.location.href);
                if (parsedUrl.hostname === 'gql.twitch.tv') {
                    const extracted = readHeadersFromRequest(input, init);
                    propagateHeaders(extracted);
                }
            }
        } catch (_) {}
        return mainEngine.handleFetch(input, init);
    };
    function readBlobTextSync(url) {
        if (typeof XMLHttpRequest !== 'function') {
            return null;
        }
        try {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', url, false);
            xhr.send(null);
            if ((xhr.status === 200 || xhr.status === 0) && typeof xhr.responseText === 'string') {
                return xhr.responseText;
            }
        } catch (_) {}
        return null;
    }
    function isTwitchPlayerWorkerUrl(url) {
        return /amazon-ivs|wasmworker|twitchcdn|ttvnw/i.test(String(url || ''));
    }
    function isTwitchPlayerWorkerSource(text) {
        return /amazon-ivs|wasmworker|twitchcdn|ttvnw|video-weaver|importScripts\s*\(/i.test(String(text || ''));
    }
    if (typeof NativeWorker === 'function') {
        class PatchedWorker extends NativeWorker {
            constructor(scriptURL, options) {
                const rawUrl = scriptURL && typeof scriptURL === 'object' && typeof scriptURL.href === 'string'
                    ? scriptURL.href
                    : String(scriptURL);
                let resolvedUrl = rawUrl;
                try {
                    resolvedUrl = new URL(rawUrl, window.location.href).href;
                } catch (_) {}
                let finalUrl = scriptURL;
                let wrappedSourceUrl = '';
                let isHooked = false;
                const isModule = Boolean(options && options.type === 'module');
                const currentChannel = getChannelFromLocation() || lastLocationChannel;
                try {
                    if (resolvedUrl.startsWith('blob:')) {
                        const origSource = readBlobTextSync(resolvedUrl);
                        if (origSource !== null && !isTwitchPlayerWorkerSource(origSource)) {
                            isHooked = false;
                        } else {
                            const bootstrapPrefix =
                                'const __notifyReady = (' +
                                workerBootstrap.toString() +
                                ')(' +
                                JSON.stringify(MSG_TAG) + ',' +
                                JSON.stringify(CONFIG) + ',' +
                                JSON.stringify(capturedHeaders) + ',' +
                                JSON.stringify(currentChannel) + ',' +
                                createAdStripEngine.toString() +
                                ');\n';
                            let workerBody = '';
                            if (origSource !== null && !isModule) {
                                workerBody = bootstrapPrefix + 'setTimeout(__notifyReady,0);\n' + origSource + '\n';
                            } else {
                                const loaderTail = isModule
                                    ? 'import(' + JSON.stringify(resolvedUrl) + ').finally(__notifyReady).catch(function(e){setTimeout(function(){throw e;},0);});\n'
                                    : 'try{importScripts(' + JSON.stringify(resolvedUrl) + ');}finally{__notifyReady();}\n';
                                workerBody = bootstrapPrefix + loaderTail;
                                activeWrappedBlobUrls.add(resolvedUrl);
                            }
                            const blob = new Blob([workerBody], { type: 'text/javascript' });
                            wrappedSourceUrl = URL.createObjectURL(blob);
                            finalUrl = wrappedSourceUrl;
                            isHooked = true;
                        }
                    } else if (isTwitchPlayerWorkerUrl(resolvedUrl)) {
                        const bootstrapPrefix =
                            'const __notifyReady = (' +
                            workerBootstrap.toString() +
                            ')(' +
                            JSON.stringify(MSG_TAG) + ',' +
                            JSON.stringify(CONFIG) + ',' +
                            JSON.stringify(capturedHeaders) + ',' +
                            JSON.stringify(currentChannel) + ',' +
                            createAdStripEngine.toString() +
                            ');\n';
                        const loaderTail = isModule
                            ? 'import(' + JSON.stringify(resolvedUrl) + ').finally(__notifyReady).catch(function(e){setTimeout(function(){throw e;},0);});\n'
                            : 'try{importScripts(' + JSON.stringify(resolvedUrl) + ');}finally{__notifyReady();}\n';
                        const blob = new Blob([bootstrapPrefix + loaderTail], { type: 'text/javascript' });
                        wrappedSourceUrl = URL.createObjectURL(blob);
                        finalUrl = wrappedSourceUrl;
                        isHooked = true;
                    }
                } catch (_) {
                    finalUrl = scriptURL;
                    wrappedSourceUrl = '';
                    isHooked = false;
                }
                super(finalUrl, options);
                if (!isHooked) {
                    debugState.skippedWorkers++;
                    pushDebugEvent({ event: 'worker_skipped', url: resolvedUrl.slice(0, 120) });
                    return;
                }
                debugState.hookedWorkers++;
                pushDebugEvent({ event: 'worker_hooked', url: resolvedUrl.slice(0, 120) });
                const workerInstance = this;
                const nativePost = NativeWorker.prototype.postMessage.bind(workerInstance);
                const nativeAdd = NativeWorker.prototype.addEventListener.bind(workerInstance);
                const nativeRemove = NativeWorker.prototype.removeEventListener.bind(workerInstance);
                const nativeTerminate = NativeWorker.prototype.terminate.bind(workerInstance);
                nativeWorkerPostMessageMap.set(workerInstance, nativePost);
                activeWorkers.add(workerInstance);
                const listenerMap = new WeakMap();
                let userOnMessage = null;
                nativeAdd('error', function(errEvent) {
                    const msg = (errEvent && errEvent.message) ? String(errEvent.message) : 'Worker error';
                    debugState.lastWorkerError = msg;
                    pushDebugEvent({ event: 'worker_error', message: msg });
                    if (CONFIG.debug) {
                        try {
                            console.error('[twitch-videoad] Worker error:', msg);
                        } catch (_) {}
                    }
                });
                nativeAdd('message', function(event) {
                    const data = event && event.data;
                    if (!data || data[MSG_TAG] !== true) {
                        return;
                    }
                    if (typeof event.stopImmediatePropagation === 'function') {
                        event.stopImmediatePropagation();
                    }
                    if (data.type === 'WORKER_READY') {
                        if (resolvedUrl.startsWith('blob:')) {
                            flushPendingRevoke(resolvedUrl);
                        }
                        if (wrappedSourceUrl) {
                            try {
                                NativeRevokeObjectURL(wrappedSourceUrl);
                            } catch (_) {}
                        }
                        try {
                            nativePost({
                                [MSG_TAG]: true,
                                type: 'UPDATE_HEADERS',
                                headers: Object.assign({}, capturedHeaders)
                            });
                            if (latestMasterInfo) {
                                nativePost({
                                    [MSG_TAG]: true,
                                    type: 'UPDATE_STREAM_INFO',
                                    master: latestMasterInfo
                                });
                            }
                        } catch (_) {}
                    } else if (data.type === 'STATUS') {
                        handleEngineStatus(data);
                    } else if (data.type === 'MASTER_TRACKED') {
                        handleMasterTracked(data.master, workerInstance);
                    }
                });
                workerInstance.addEventListener = function(type, listener, listenerOptions) {
                    if (
                        type === 'message' &&
                        (typeof listener === 'function' || (listener && typeof listener.handleEvent === 'function'))
                    ) {
                        let wrapped = listenerMap.get(listener);
                        if (!wrapped) {
                            wrapped = function(event) {
                                if (event && event.data && event.data[MSG_TAG] === true) {
                                    return;
                                }
                                if (typeof listener === 'function') {
                                    return listener.call(this, event);
                                }
                                return listener.handleEvent(event);
                            };
                            listenerMap.set(listener, wrapped);
                        }
                        return nativeAdd(type, wrapped, listenerOptions);
                    }
                    return nativeAdd(type, listener, listenerOptions);
                };
                workerInstance.removeEventListener = function(type, listener, listenerOptions) {
                    if (type === 'message' && listener && listenerMap.has(listener)) {
                        return nativeRemove(type, listenerMap.get(listener), listenerOptions);
                    }
                    return nativeRemove(type, listener, listenerOptions);
                };
                try {
                    let protoDesc = null;
                    let proto = NativeWorker.prototype;
                    while (proto) {
                        protoDesc = Object.getOwnPropertyDescriptor(proto, 'onmessage');
                        if (protoDesc && protoDesc.set) {
                            break;
                        }
                        protoDesc = null;
                        proto = Object.getPrototypeOf(proto);
                    }
                    if (protoDesc && protoDesc.set) {
                        Object.defineProperty(workerInstance, 'onmessage', {
                            configurable: true,
                            enumerable: true,
                            get: function() {
                                return userOnMessage;
                            },
                            set: function(fn) {
                                userOnMessage = typeof fn === 'function' ? fn : null;
                                protoDesc.set.call(workerInstance, userOnMessage ? function(event) {
                                    if (event && event.data && event.data[MSG_TAG] === true) {
                                        return;
                                    }
                                    return userOnMessage.call(this, event);
                                } : null);
                            }
                        });
                    }
                } catch (_) {}
                workerInstance.terminate = function() {
                    activeWorkers.delete(workerInstance);
                    if (resolvedUrl.startsWith('blob:')) {
                        flushPendingRevoke(resolvedUrl);
                    }
                    if (wrappedSourceUrl) {
                        try {
                            NativeRevokeObjectURL(wrappedSourceUrl);
                        } catch (_) {}
                    }
                    return nativeTerminate();
                };
            }
        }
        window.Worker = PatchedWorker;
    }
    if (CONFIG.debug) {
        try {
            console.log('[twitch-videoad] Initialized', {
                useBackupStreams: CONFIG.useBackupStreams,
                showStatusBanner: CONFIG.showStatusBanner
            });
        } catch (_) {}
    }
})();
