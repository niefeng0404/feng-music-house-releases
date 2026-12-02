// 搜索、单曲和队列下载共用：同档音质遍历所有匹配音源后才降档。
const musicSearchCache = new Map();
const DOWNLOAD_LEVELS = [
    { id: 'lossless', label: '无损', br: 999, mf: ['super', 'high'], lx: ['hires', 'flac24bit', 'flac'] },
    { id: '320k', label: '320k', br: 320, mf: ['standard'], lx: ['320k'] },
    { id: '160k', label: '160k', br: 160, mf: ['160k'], lx: ['160k'] },
    { id: '128k', label: '128k', br: 128, mf: ['low'], lx: ['128k'] }
];
const GD_SEARCH_PLATFORMS = ['netease', 'tencent', 'kuwo', 'joox', 'qobuz', 'tidal', 'apple', 'ytmusic', 'spotify', 'kugou'];
// 同一音质档下，最多同时尝试几个候选音源；音源多时靠并发省时间，而不是一个个排队重连。
const DOWNLOAD_FALLBACK_CONCURRENCY = 4;

function musicText(value) {
    if (Array.isArray(value)) return value.map(item => typeof item === 'object' ? item.name || '' : item).join('/');
    return value && typeof value === 'object' ? value.name || '' : String(value || '');
}
function normalizeMusicItem(item, source) {
    return { ...item, id: item.id ?? item.songid ?? item.songmid,
        name: musicText(item.name || item.title || item.songname),
        artist: musicText(item.artists || item.artist || item.ar || item.singer),
        album: musicText(item.album || item.al), source, sourceLabel: getSourceLabel(source) };
}
function musicIdentity(value) { return musicText(value).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, ''); }
function sameRecording(a, b) {
    // 保留标题中的 live、伴奏、翻唱等标记，避免把其他版本当作原曲。
    if (!musicIdentity(a.name) || musicIdentity(a.name) !== musicIdentity(b.name)) return false;
    const artists = song => musicText(song.artist).split(/[/、,&;；]|\s+(?:feat\.?|ft\.?)\s+/i).map(musicIdentity).filter(Boolean).sort().join('|');
    if (!artists(a) || artists(a) !== artists(b)) return false;
    const duration = song => {
        const value = Number(song.duration ?? song.dt ?? song.time);
        return value > 10000 ? value / 1000 : value;
    };
    const x = duration(a), y = duration(b);
    return !x || !y || Math.abs(x - y) <= 5;
}
function musicTimeout(work, milliseconds = 18000) {
    let timer;
    return Promise.race([Promise.resolve(work), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('音源响应超时')), milliseconds);
    })]).finally(() => clearTimeout(timer));
}
function musicDownloadCancelled() { return Object.assign(new Error('已取消下载'), { code: 'DOWNLOAD_CANCELLED' }); }
function withMusicCancellation(work, signal, makeError = musicDownloadCancelled) {
    if (!signal) return Promise.resolve(work);
    if (signal.aborted) { Promise.resolve(work).catch(() => {}); return Promise.reject(makeError()); }
    return new Promise((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(makeError()); };
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(work).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}
function checkDownloadCancellation(signal) { if (signal?.aborted) throw musicDownloadCancelled(); }
async function musicJson(url, options) {
    const response = await musicPluginFetch(url, options);
    if (!response.ok) throw Object.assign(new Error('接口 HTTP ' + response.status), { status: response.status });
    return response.json();
}
async function chkszMusicJson(platform, operation, value, page = 1, quality = '320k') {
    const base = APP_CONFIG.CHKSZ_API.replace(/\/$/, '');
    const params = { apikey: APP_CONFIG.CHKSZ_KEY };
    let endpoint;
    // ChKSz 没有 160k 档：直接跳过，不浪费每日额度。
    if (operation !== 'search' && quality === '160k') throw Object.assign(new Error('ChKSz 没有 160k 音质'), { code: 'UNSUPPORTED_QUALITY' });
    if (platform === 'netease') {
        endpoint = operation === 'search' ? '/api/163_search' : '/api/163_music';
        if (operation === 'search') Object.assign(params, { keyword: value, limit: 30, offset: (page - 1) * 30 });
        else Object.assign(params, { id: value, level: { '320k': 'exhigh', '128k': 'standard', flac: 'lossless', hires: 'hires' }[quality] || 'exhigh' });
    } else {
        endpoint = platform === 'qq' ? '/api/qq_music' : '/api/kugou_music';
        if (operation === 'search') {
            if (page > 1) return [];
            Object.assign(params, { msg: value, num: 30, type: 'json' });
        } else Object.assign(params, { [platform === 'qq' ? 'mid' : 'id']: value, size: quality, type: 'json' });
    }
    const data = await musicJson(base + endpoint + '?' + new URLSearchParams(params), { timeoutMs: 4500 });
    if (data.code != null && Number(data.code) !== 200) {
        const error = new Error('ChKSz 接口暂不可用（' + Number(data.code) + '）');
        error.status = Number(data.code);
        if ([401, 402, 403, 429].includes(error.status) && /额度|次数|上限|用完|quota|limit|exceed/i.test(String(data.msg || data.message || ''))) markChkszExhausted();
        throw error;
    }
    if (operation !== 'search') return data.data?.url ? data.data : data;
    const songs = Array.isArray(data) ? data : data.data?.songs || data.data?.list || data.data || data.list || [];
    return (Array.isArray(songs) ? songs : []).map(item => ({ ...item,
        id: platform === 'qq' ? item.mid || item.id : item.id,
        artist: item.artist || item.artists || item.singer }));
}
function gdMusicUrl(params) {
    return APP_CONFIG.API_BASE + '?' + new URLSearchParams(params).toString();
}
// GMA（NAS 上的 go-music-api）：接口在 /api/v1/music/* 下；旧的 /search、/song/url 已不存在。
function gmaMusicUrl(path, params) {
    return APP_CONFIG.GMA_API.replace(/\/$/, '') + '/api/v1/music/' + path + '?' + new URLSearchParams(params).toString();
}
async function gmaSearchSongs(platform, keyword, page) {
    // GMA 不支持翻页，第 2 页起直接结束，避免重复结果。
    if (page > 1) return Object.assign([], { isEnd: true });
    const data = await musicJson(gmaMusicUrl('search', { q: keyword, type: 'song', sources: platform }), { timeoutMs: 8000 });
    if (data.code != null && Number(data.code) !== 200) throw Object.assign(new Error('GMA 接口返回 ' + data.code), { status: Number(data.code) });
    const songs = data.data && Array.isArray(data.data.songs) ? data.data.songs : [];
    return Object.assign(songs, { isEnd: true });
}
const GMA_QUALITY = {
    default: { lossless: 'lossless', '320k': 'high', '128k': 'low' },
    // B站音频最高约 192k：直接从 160k 档开始，避免下载完才发现达不到 320k。
    bilibili: { lossless: 'lossless', '160k': 'high', '128k': 'low' }
};
async function gmaMediaUrl(platform, id, levelId) {
    const quality = (GMA_QUALITY[platform] || GMA_QUALITY.default)[levelId];
    if (!quality) throw Object.assign(new Error('GMA 此平台没有 ' + levelId + ' 音质'), { code: 'UNSUPPORTED_QUALITY' });
    // B站/汽水的音频需要防盗链请求头或解密，走 NAS 的代理流。
    if (platform === 'bilibili' || platform === 'soda') return { url: gmaMusicUrl('stream', { id, source: platform, quality }) };
    const data = await musicJson(gmaMusicUrl('url', { id, source: platform, quality }), { timeoutMs: 8000 });
    if (!data.data || !data.data.url) throw new Error(data.msg || 'GMA 未返回播放地址');
    return { url: data.data.url };
}
function trialClipError() { return Object.assign(new Error('VIP 歌曲只返回 30 秒试听，已跳过'), { code: 'TRIAL_CLIP' }); }
async function neteaseApiMediaUrl(base, id, levelId, variant) {
    const level = { lossless: variant === 'hires' ? 'hires' : 'lossless', '320k': 'exhigh', '160k': 'higher', '128k': 'standard' }[levelId];
    const br = { lossless: 999000, '320k': 320000, '160k': 192000, '128k': 128000 }[levelId];
    try {
        const data = await musicTimeout(musicJson(`${base}/song/url/v1?id=${encodeURIComponent(id)}&level=${level}`, { timeoutMs: 5000 }), 6000);
        const item = Array.isArray(data.data) ? data.data[0] : null;
        if (item && item.freeTrialInfo) throw trialClipError();
        if (item && item.url) return item;
        throw new Error('未返回播放地址');
    } catch (error) {
        if (error.code === 'TRIAL_CLIP') throw error;
        // 新接口被风控（-460）时改用旧接口，它会自动解灰，速度慢一些。
        const data = await musicTimeout(musicJson(`${base}/song/url?id=${encodeURIComponent(id)}&br=${br}`, { timeoutMs: 15000 }), 16000);
        const item = Array.isArray(data.data) ? data.data[0] : null;
        if (item && item.freeTrialInfo) throw trialClipError();
        if (item && item.url) return item;
        throw new Error('网易接口未返回播放地址（可能是 VIP 或版权限制）');
    }
}
function isMusicSourceUnderMaintenance(source) {
    const plugin = loadedPlugins.find(item => item.id === source);
    if (plugin?._maintenance) return true;
    if (typeof sourceHealthState === 'function' && sourceHealthState(source).maintenance) return true;
    const option = typeof document === 'undefined' || !document.querySelector
        ? null : document.querySelector(`#source-select option[value="${source}"]`);
    return !!option && (option.dataset.maintenance === 'true'
        || /\((?:官方维护中|接口维护|接口维护中)\)/.test(option.textContent || option.innerText || ''));
}
function configuredMusicSources() {
    const options = typeof document === 'undefined' || !document.querySelectorAll ? [] : [...document.querySelectorAll('#source-select option')].map(option => option.value);
    const defaults = [
        ...(APP_CONFIG.API_BASE ? [...GD_SEARCH_PLATFORMS.map(platform => 'gd_' + platform), 'qq', 'kugou'] : []),
        ...(APP_CONFIG.GMA_API ? ['gma_netease', 'gma_qq', 'gma_kuwo', 'gma_migu', 'gma_kugou', 'gma_soda'] : []),
        ...(APP_CONFIG.NCM_API ? ['ncm'] : []), ...(APP_CONFIG.API_BACKUP ? ['netease_backup'] : [])
    ];
    return [...new Set([...defaults, ...options, ...loadedPlugins.filter(plugin => plugin.search && plugin._type !== 'lx' && !/^GD[-全]/.test(plugin.name || '')).map(plugin => plugin.id)])]
        .filter(source => /^(gd_|gma_|chksz_|mf_|lx_|custom_)/.test(source) || ['ncm', 'netease_backup', 'qq', 'kugou'].includes(source))
        .filter(source => !isMusicSourceUnderMaintenance(source))
        // ChKSz 每天只有 400 次，只在其他音源都找不到时才用（见 lastResortMusicSources）。
        .filter(source => !isChkszSource(source))
        .filter(source => !isBilibiliSource(source));
}
function orderedMusicFallbackSources(sources = configuredMusicSources()) {
    // 每组轮流取一个，防止GD或插件占满并发槛，NAS/GMA/ChKSz一直排在后面。
    const groups = [sources.filter(source => source.startsWith('gd_') || source === 'qq' || source === 'kugou'),
        sources.filter(source => source.startsWith('gma_')), sources.filter(source => ['ncm', 'netease_backup'].includes(source)),
        sources.filter(source => source.startsWith('chksz_')), sources.filter(source => /^(mf_|lx_|custom_)/.test(source))];
    const ordered = [];
    for (let i = 0; groups.some(group => group[i]); i++) for (const group of groups) if (group[i]) ordered.push(group[i]);
    return ordered;
}
function searchMusicSource(source, keyword, page = 1, options = {}) {
    const key = JSON.stringify([source, keyword, page, APP_CONFIG.API_BASE, APP_CONFIG.GMA_API, APP_CONFIG.NCM_API, APP_CONFIG.API_BACKUP, APP_CONFIG.CHKSZ_API, APP_CONFIG.CHKSZ_KEY]);
    const cached = musicSearchCache.get(key);
    if (cached && !options.fresh && Date.now() - cached.time < 90000) return cached.promise;
    const promise = musicTimeout((async () => {
        let data;
        if (source.startsWith('gd_') || source === 'qq' || source === 'kugou') {
            data = await musicJson(gdMusicUrl({ types: 'search', source: source.startsWith('gd_') ? source.slice(3) : source === 'qq' ? 'tencent' : source, name: keyword, pages: page, count: 30 }), { timeoutMs: 4500 });
        } else if (source.startsWith('gma_')) {
            data = await gmaSearchSongs(source.slice(4), keyword, page);
        } else if (source === 'ncm' || source === 'netease_backup') {
            const base = source === 'ncm' ? APP_CONFIG.NCM_API : APP_CONFIG.API_BACKUP;
            const endpoint = source === 'ncm' ? '/cloudsearch' : '/search';
            data = await musicJson(`${base}${endpoint}?keywords=${encodeURIComponent(keyword)}&offset=${(page - 1) * 30}&limit=30`, { timeoutMs: 4500 });
        } else if (source.startsWith('chksz_')) {
            data = await chkszMusicJson(source.slice(6), 'search', keyword, page);
        } else {
            const plugin = loadedPlugins.find(item => item.id === source);
            if (!plugin?.search) return [];
            data = await plugin.search(keyword, page, 'music');
        }
        const list = Array.isArray(data) ? data : data?.result?.songs || data?.data?.songs || data?.data?.list || data?.data?.data || data?.data || data?.songs || data?.list || [];
        const songs = (Array.isArray(list) ? list : []).map(item => normalizeMusicItem(item, source)).filter(item => item.id != null && item.name);
        if (data?.isEnd === true || data?.data?.isEnd === true) songs.isEnd = true;
        return songs;
    })());
    musicSearchCache.set(key, { time: Date.now(), promise });
    promise.then(songs => { if (songs.length) recordSourceResult(source, true); }, error => recordSourceResult(source, false, error));
    promise.catch(() => { if (musicSearchCache.get(key)?.promise === promise) musicSearchCache.delete(key); });
    if (musicSearchCache.size > 180) musicSearchCache.delete(musicSearchCache.keys().next().value);
    return promise;
}
async function searchAcrossMusicSources(keyword, page = 1, options = {}) {
    await initAllPlugins();
    const configured = configuredMusicSources();
    const sources = options.lastResort ? lastResortMusicSources() : [...new Set([
        ...GD_SEARCH_PLATFORMS.map(platform => 'gd_' + platform),
        ...configured,
        // GD 插件与 LX 共用上面的平台检索结果，不重复消耗相同接口的配额。
        ...loadedPlugins.filter(plugin => plugin._type !== 'lx' && !/^GD[-全]/.test(plugin.name || '') && !/bilibili|哔哩|b站/i.test(plugin.name || plugin.platform || '')).map(plugin => plugin.id)
    ])].filter(source => !isMusicSourceUnderMaintenance(source) && !isChkszSource(source));
    const results = await Promise.allSettled(sources.map(source => searchMusicSource(source, keyword, page)));
    const lists = results.filter(result => result.status === 'fulfilled').map(result => result.value.filter(song => !/bilibili|哔哩|b站/i.test([song.source, song.sourceLabel, song.platform, String(song.id).split('::')[0]].join(' '))));
    if (!lists.some(list => list.length) && results.some(result => result.status === 'rejected')) throw new Error('当前音源均未返回可用搜索结果，请稍后重试');
    const merged = [];
    // 交错展示各源，避免第一页全部被单个平台占满；保留真实来源和歌曲编号。
    for (let index = 0; lists.some(list => index < list.length); index++) {
        for (const list of lists) {
            const song = list[index];
            if (!song) continue;
            const existing = merged.find(item => sameRecording(item, song));
            if (existing) (existing._alternatives ||= []).push(song);
            else merged.push({ ...song, _alternatives: [] });
        }
    }
    return merged;
}
function nativeMusicDownloads() {
    const capacitor = window.Capacitor;
    if (!capacitor?.isNativePlatform?.()) return null;
    return capacitor.Plugins?.MusicDownloads || capacitor.registerPlugin?.('MusicDownloads') || null;
}
function expandDownloadCandidates(songs, options = {}) {
    const result = [], seen = new Set();
    function add(song) {
        const key = JSON.stringify([song.source, song.id, song._lxSource]);
        if (seen.has(key)) return;
        seen.add(key); result.push(song);
    }
    const lxPlatforms = { netease: 'wy', tencent: 'tx', qq: 'tx', kuwo: 'kw', kugou: 'kg', migu: 'mg' };
    for (const song of songs) {
        add(song);
        let platform, id = song.id;
        if (song.source?.startsWith('gd_')) platform = song.source.slice(3);
        else if (song.source?.startsWith('gma_')) platform = song.source.slice(4);
        else if (song.source === 'ncm' || song.source === 'netease_backup') platform = 'netease';
        else if (song.source === 'qq' || song.source === 'kugou') platform = song.source;
        else if (song.source?.startsWith('lx_')) platform = Object.keys(lxPlatforms).find(key => lxPlatforms[key] === song._lxSource);
        else if (song.source?.startsWith('mf_')) {
            const parts = String(song.id).split('::');
            if (parts.length > 1 && lxPlatforms[parts[0]]) { platform = parts[0]; id = parts[1]; }
        }
        const lxSource = lxPlatforms[platform];
        if (!lxSource) continue;
        for (const plugin of loadedPlugins.filter(item => item._type === 'lx' && item.sources?.[lxSource]
            && !!options.includeLastResort === isChkszSource(item.id) && !isMusicSourceUnderMaintenance(item.id))) {
            // 不跨平台复用 ID；QQ mid、酷狗 hash 等原始字段随候选保留。
            add({ ...song, id, songmid: song.songmid || id, source: plugin.id, sourceLabel: plugin.name, _lxSource: lxSource, _alternatives: undefined });
        }
    }
    return result;
}
async function resolveDownloadAttempt(song, level, variant) {
    const plugin = getSongPlugin(song);
    let result;
    if (plugin) {
        if (plugin._type === 'lx') {
            const available = plugin.sources?.[song._lxSource || 'wy']?.qualitys || [];
            if (!available.includes(variant)) throw new Error('此平台未声明该音质');
        } else if (level.id === '160k') {
            // MusicFree 的四档协议没有 160k，不把 low=128k 冒充成 160k。
            throw new Error('此插件未声明 160k');
        }
        result = await musicTimeout(plugin.getMusicUrl(song, variant), 22000);
    } else {
        const source = song.source || '';
        if (source.startsWith('chksz_')) {
            const quality = level.id === 'lossless' ? (variant === 'hires' ? 'hires' : 'flac') : level.id;
            result = await chkszMusicJson(source.slice(6), 'url', song.id, 1, quality);
        } else if (source.startsWith('gma_')) {
            result = await musicTimeout(gmaMediaUrl(source.slice(4), song.id, level.id), 12000);
        } else if (source === 'ncm' || source === 'netease_backup') {
            result = await neteaseApiMediaUrl(source === 'ncm' ? APP_CONFIG.NCM_API : APP_CONFIG.API_BACKUP, song.id, level.id, variant);
        } else if (source.startsWith('gd_') || source === 'qq' || source === 'kugou') {
            const url = gdMusicUrl({ types: 'url', source: source.startsWith('gd_') ? source.slice(3) : source === 'qq' ? 'tencent' : source, id: song.id, br: variant });
            const data = await musicTimeout(musicJson(url, { timeoutMs: 4500 }), 22000);
            result = Array.isArray(data) ? data[0] : Array.isArray(data.data) ? data.data[0] : data.data?.url ? data.data : data;
        } else throw new Error('音源没有可用的解析入口');
    }
    if (typeof result === 'string') result = { url: result };
    if (!result?.url || !/^https?:\/\//i.test(result.url)) throw new Error('音源未返回有效下载链接');
    const bitrate = Number(result.br || result.bitrate || 0);
    const kbps = bitrate > 2000 ? bitrate / 1000 : bitrate;
    if (level.id !== 'lossless' && kbps > 0 && kbps < level.br * .95) throw new Error('音源返回的音质低于当前档位');
    return { ...result, requireFlac: level.id === 'lossless', minBitrate: level.id === 'lossless' ? 0 : level.br };
}
function downloadVariants(song, level) {
    const plugin = getSongPlugin(song);
    // ChKSz 插件内部还会逐级降档，每档只发一次，避免一首歌耗掉大量额度。
    if (plugin && isChkszSource(plugin.id)) return plugin._type === 'lx' ? [{ lossless: 'flac', '320k': '320k', '128k': '128k' }[level.id]].filter(Boolean)
        : [{ lossless: 'high', '320k': 'standard', '128k': 'low' }[level.id]].filter(Boolean);
    if (plugin) return plugin._type === 'lx' ? level.lx : level.mf;
    if (song.source === 'ncm' || song.source === 'netease_backup') return level.id === 'lossless' ? ['hires', 'lossless'] : [level.br];
    // ChKSz 按 FLAC 取无损，不先试体积很大的 Hi-Res，节省额度。
    if (/^chksz_/.test(song.source || '')) return [level.id === 'lossless' ? 'flac' : level.br];
    return level.id === 'lossless' && /^(gd_)/.test(song.source || '') ? [999, 740] : [level.br];
}
async function downloadSongWithFallback(song, save, onAttempt = () => {}, signal) {
    checkDownloadCancellation(signal);
    await withMusicCancellation(initAllPlugins(), signal);
    let candidates = [song], discovered = false, lastError, count = 0;
    const failedLinks = new Set(), tried = new Set(), sourceErrors = new Map();
    const noteError = (candidate, error) => {
        const label = candidate.sourceLabel || getSourceLabel(candidate.source) || candidate.source;
        if (!sourceErrors.has(label)) sourceErrors.set(label, String(error && error.message || error).slice(0, 80));
    };
    // 并发批量尝试多个候选音源时，同一首歌只允许一个候选真正调用 save() 写文件；
    // 其余候选哪怕解析到了有效链接，也要在这里让位，避免几个音源都下载成功、存出 2 份重复文件。
    let claimed = false;
    async function tryCandidate(candidate, level, force = false) {
        if (!force && isMusicSourceUnderMaintenance(candidate.source)) return { done: false, skipped: true };
        for (const variant of downloadVariants(candidate, level)) {
            const attemptKey = JSON.stringify([candidate.source, String(candidate.id), candidate._lxSource, level.id, variant]);
            if (tried.has(attemptKey)) continue;
            tried.add(attemptKey);
            checkDownloadCancellation(signal);
            onAttempt({ song: candidate, level, count: ++count, state: 'resolving' });
            try {
                const media = await withMusicCancellation(resolveDownloadAttempt(candidate, level, variant), signal);
                checkDownloadCancellation(signal);
                const linkKey = JSON.stringify([level.id, media.url, media.headers]);
                if (failedLinks.has(linkKey)) continue;
                if (claimed) return { done: false, skipped: true };
                claimed = true;
                try { return { done: true, result: await withMusicCancellation(save(media, candidate, level), signal) }; }
                catch (error) { claimed = false; failedLinks.add(linkKey); throw error; }
            } catch (error) {
                checkDownloadCancellation(signal);
                if (['DOWNLOAD_CANCELLED', 'DOWNLOAD_DIRECTORY', 'DOWNLOAD_STORAGE', 'UNIMPLEMENTED', 'UNAVAILABLE'].includes(error.code)) throw error;
                if (error.code !== 'UNSUPPORTED_QUALITY') { lastError = error; noteError(candidate, error); }
            }
        }
        return { done: false };
    }
    // 第一轮：用户选的音源 + 其他常规音源，四档音质逐级尝试。
    for (const level of DOWNLOAD_LEVELS) {
        // 用户自己选的音源即使显示维护也先试一次。
        const original = await tryCandidate(song, level, true);
        if (original.done) return original.result;
        if (!discovered) {
            onAttempt({ song, level, count, state: 'searching' });
            let matches = [];
            try { matches = (await withMusicCancellation(searchAcrossMusicSources(`${song.name} ${song.artist || ''}`.trim(), 1), signal)).filter(item => sameRecording(song, item)); }
            catch (error) { checkDownloadCancellation(signal); lastError = error; }
            const pool = [song, ...(song._alternatives || [])];
            for (const match of matches) pool.push(match, ...(match._alternatives || []));
            candidates = expandDownloadCandidates(pool.filter(item => sameRecording(song, item)))
                .filter(item => item === song || !isChkszSource(item.source));
            discovered = true;
        }
        const remaining = candidates.filter(candidate =>
            !(candidate.source === song.source && String(candidate.id) === String(song.id) && candidate._lxSource === song._lxSource));
        // 并发批量尝试候选音源，而不是一个个排队重连；一批里任意一个成功就立即返回，省掉大量等待时间。
        for (let batchStart = 0; batchStart < remaining.length; batchStart += DOWNLOAD_FALLBACK_CONCURRENCY) {
            const batch = remaining.slice(batchStart, batchStart + DOWNLOAD_FALLBACK_CONCURRENCY);
            const outcomes = await Promise.allSettled(batch.map(candidate => tryCandidate(candidate, level)));
            const hardStop = outcomes.find(outcome => outcome.status === 'rejected');
            if (hardStop) throw hardStop.reason;
            const success = outcomes.find(outcome => outcome.status === 'fulfilled' && outcome.value.done);
            if (success) return success.value.result;
        }
    }
    // 第二轮（最后兜底）：其他音源都失败后才动用每天 400 次的 ChKSz。
    if (chkszQuotaLeft() > 0 && lastResortMusicSources().length) {
        onAttempt({ song, level: DOWNLOAD_LEVELS[1], count, state: 'searching' });
        const pool = [];
        const { platform, id } = typeof playbackPlatform === 'function' ? playbackPlatform(song) : {};
        if (platform === 'netease' && /^\d+$/.test(String(id)) && lastResortMusicSources().includes('chksz_netease')) {
            pool.push({ ...song, source: 'chksz_netease', id, sourceLabel: getSourceLabel('chksz_netease'), _alternatives: undefined });
        }
        pool.push(...expandDownloadCandidates([song, ...candidates], { includeLastResort: true }).filter(item => isChkszSource(item.source)));
        if (!pool.length) {
            try {
                const matches = (await withMusicCancellation(searchAcrossMusicSources(`${song.name} ${song.artist || ''}`.trim(), 1, { lastResort: true }), signal)).filter(item => sameRecording(song, item));
                for (const match of matches) pool.push(match, ...(match._alternatives || []));
            } catch (error) { checkDownloadCancellation(signal); lastError = error; }
        }
        const seen = new Set(), limited = pool.filter(item => {
            const key = JSON.stringify([item.source, String(item.id), item._lxSource]);
            if (seen.has(key)) return false;
            seen.add(key); return true;
        }).slice(0, 3);
        for (const level of DOWNLOAD_LEVELS) {
            for (const candidate of limited) {
                const attempt = await tryCandidate(candidate, level);
                if (attempt.done) return attempt.result;
            }
        }
    }
    // 列出每个音源失败的原因（所选音源排第一），方便判断是音源本身不可用还是网络问题。
    const details = [...sourceErrors].slice(0, 4).map(([label, message]) => label + '：' + message).join('；');
    throw new Error('所有匹配音源都没下载成功。' + (details || lastError?.message || '没有可用歌曲链接'));
}
async function downloadMusicSong(song, options = {}) {
    if (song.isLocal || song.source === 'local') throw new Error('本地歌曲无需下载');
    if (window.Capacitor?.isNativePlatform?.()) return trackedSongDownload(song, options);
    // 兼容旧版桥接；只有收到原生插件的完成回执才会显示"下载完成"。
    return downloadSongWithFallback(song, async (media, candidate, level) => {
        const filename = `${song.name} - ${song.artist || ''}${getAudioExtFromUrl(media.url)}`.replace(/[\\/:*?"<>|]/g, '_');
        if (window.AndroidNative?.download) window.AndroidNative.download(media.url, filename, APP_CONFIG.DOWNLOAD_DIR || '風的音乐屋');
        else { const anchor = document.createElement('a'); anchor.href = media.url; anchor.download = filename; anchor.click(); }
        showToast(`已交给系统下载：${level.label} · ${candidate.sourceLabel || getSourceLabel(candidate.source)}`);
        return { submitted: true };
    });
}