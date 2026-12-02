// 音源状态：统一记录“接口维护”，按真实请求结果更新；ChKSz 等限额音源只在最后兜底使用。
// v3：测试歌从《晴天》（网易无版权）换成《江南》，旧的检测记录作废，避免沿用误判的“接口维护”。
// v4：检测规则放宽（一次超时/没搜到测试歌不再算维护，要连续失败 3 次），旧记录作废重新检测。
const SOURCE_HEALTH_KEY = 'source_health_v4';
// 连续失败多少次才显示“接口维护”；任何一次真实搜索/播放成功都会立刻恢复。
const MAINTENANCE_FAILURE_THRESHOLD = 3;
// 已显示维护的音源多久复查一次（之前是 1 小时，恢复得太慢）。
const MAINTENANCE_RECHECK_TTL = 15 * 60 * 1000;
const BUILTIN_HEALTH_TTL = 10 * 60 * 1000;
const PLUGIN_HEALTH_TTL = 30 * 60 * 1000;
// GD 音乐台目前只开放网易云和 JOOX，其余平台先按维护显示，健康检测会自动纠正。
const DEFAULT_SOURCE_HEALTH = Object.fromEntries(['gd_tencent', 'gd_kuwo', 'gd_kugou', 'gd_qobuz', 'gd_tidal', 'gd_apple', 'gd_ytmusic',
    'gd_spotify', 'gd_bilibili', 'qq', 'kugou', 'gma_soda'].map(source => [source, { maintenance: true, reason: '(接口维护)', checkedAt: 0 }]));
const sourceHealth = new Map(Object.entries((() => {
    try { return { ...DEFAULT_SOURCE_HEALTH, ...JSON.parse(localStorage.getItem(SOURCE_HEALTH_KEY) || '{}') }; }
    catch (_) { return { ...DEFAULT_SOURCE_HEALTH }; }
})()));
function saveSourceHealth() {
    try { localStorage.setItem(SOURCE_HEALTH_KEY, JSON.stringify(Object.fromEntries(sourceHealth))); } catch (_) { }
}
function sourceHealthState(source) { return sourceHealth.get(source) || {}; }
function rememberSourceHealth(source, patch) {
    const next = { ...sourceHealthState(source), ...patch };
    sourceHealth.set(source, next); saveSourceHealth();
    return next;
}
function musicPluginById(source) {
    return typeof loadedPlugins === 'undefined' ? null : loadedPlugins.find(plugin => plugin.id === source) || null;
}
function isChkszSource(source) {
    if (/^chksz_/.test(source || '')) return true;
    const plugin = musicPluginById(source);
    return !!plugin && /chksz/i.test([plugin.id, plugin.name, plugin.platform].join(' '));
}
function isGdPluginSource(source) {
    const plugin = musicPluginById(source);
    return !!plugin && plugin._type !== 'lx' && /^GD[-全]/.test(plugin.name || '');
}
function isBilibiliSource(source) {
    if (/bilibili/i.test(source || '')) return true;
    const plugin = musicPluginById(source);
    return !!plugin && /bilibili|哔哩|b站/i.test([plugin.name, plugin.platform].join(' '));
}
function gdPlatformsOfPlugin(plugin) {
    const name = plugin && plugin.name || '';
    if (/全平台|GD音乐台$/.test(name)) return ['netease', 'joox', 'bilibili', 'tencent', 'kuwo', 'tidal', 'qobuz', 'apple', 'ytmusic', 'spotify'];
    const map = [[/网易/, 'netease'], [/QQ/i, 'tencent'], [/酷我/, 'kuwo'], [/B站|哔哩/i, 'bilibili'], [/JOOX/i, 'joox'], [/Apple/i, 'apple'],
        [/Spotify/i, 'spotify'], [/YouTube|YTMusic/i, 'ytmusic'], [/Qobuz/i, 'qobuz'], [/Tidal/i, 'tidal']];
    const hit = map.find(([pattern]) => pattern.test(name));
    return hit ? [hit[1]] : [];
}
function isTransientSourceError(error) {
    if (!error) return true;
    if (['GD_RATE_LIMIT', 'PLAYBACK_CANCELLED', 'DOWNLOAD_CANCELLED', 'UNSUPPORTED_QUALITY', 'TRIAL_CLIP'].includes(error.code)) return true;
    if (error.name === 'AbortError') return true;
    // 手机刚解锁、切换网络或离线时的失败不代表接口坏了。
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    // GD 并发过多时返回 503、429，属于限流而不是停服。
    return error.status === 503 || error.status === 429;
}
// 设置维护状态并同步界面；插件与内置音源共用同一份记录。
function setSourceMaintenance(source, isUnderMaintenance, reason = '(接口维护)', extra = {}) {
    if (!source) return;
    const plugin = musicPluginById(source);
    if (plugin && typeof markPluginMaintenance === 'function') markPluginMaintenance(plugin, isUnderMaintenance, { ...extra, reason });
    else if (typeof markSourceMaintenance === 'function') markSourceMaintenance(source, isUnderMaintenance, reason, extra);
    else rememberSourceHealth(source, { maintenance: isUnderMaintenance, reason: isUnderMaintenance ? reason : '', ...extra });
}
// 真实搜索/解析结果：成功立即恢复，连续 2 次失败才标记维护，限流和取消不计入。
function recordSourceResult(source, ok, error) {
    if (!source || source === 'aggregate' || source === 'local') return;
    if (error && error.code === 'CHKSZ_QUOTA') { onChkszQuotaChanged(); return; }
    const state = sourceHealthState(source);
    if (ok) {
        if (state.failures || state.maintenance) {
            if (state.reason === '(今日额度用完)' && chkszQuotaLeft() <= 0) return;
            setSourceMaintenance(source, false, '', { failures: 0 });
        }
        return;
    }
    if (isTransientSourceError(error)) return;
    // ChKSz 只在鉴权失败时标记；单首歌解析失败不代表接口停用。
    if (isChkszSource(source) && ![401, 402, 403].includes(Number(error && error.status))) return;
    const failures = (state.failures || 0) + 1;
    if (failures >= MAINTENANCE_FAILURE_THRESHOLD && !state.maintenance) setSourceMaintenance(source, true, '(接口维护)', { failures });
    else rememberSourceHealth(source, { failures });
}
function lastResortMusicSources() {
    if (chkszQuotaLeft() <= 0) return [];
    const builtin = APP_CONFIG.CHKSZ_API ? ['chksz_netease', 'chksz_qq', 'chksz_kugou'] : [];
    const plugins = typeof loadedPlugins === 'undefined' ? [] : loadedPlugins
        .filter(plugin => plugin.search && plugin._type !== 'lx' && plugin.enabled !== false && isChkszSource(plugin.id)).map(plugin => plugin.id);
    return [...builtin, ...plugins].filter(source => !isMusicSourceUnderMaintenance(source));
}
function onChkszQuotaChanged() {
    const exhausted = chkszQuotaLeft() <= 0;
    const sources = ['chksz_netease', 'chksz_qq', 'chksz_kugou', ...(typeof loadedPlugins === 'undefined' ? [] : loadedPlugins.filter(plugin => isChkszSource(plugin.id)).map(plugin => plugin.id))];
    for (const source of sources) {
        const state = sourceHealthState(source);
        if (exhausted && !state.maintenance) setSourceMaintenance(source, true, '(今日额度用完)');
        else if (!exhausted && state.maintenance && state.reason === '(今日额度用完)') setSourceMaintenance(source, false, '');
    }
    updateChkszUsageHint();
}
function updateChkszUsageHint() {
    const hint = typeof document !== 'undefined' && document.getElementById('chksz-usage');
    if (!hint) return;
    const usage = chkszUsage();
    hint.textContent = usage.exhausted ? '今日额度已用完，明天自动恢复' : `今日已用约 ${usage.count} / ${CHKSZ_DAILY_LIMIT} 次 · 只在其他音源都找不到时才使用`;
}
function applyStoredSourceHealth() {
    for (const [source, state] of sourceHealth) {
        if (musicPluginById(source)) continue;
        if (typeof markSourceMaintenance === 'function') markSourceMaintenance(source, !!state.maintenance, state.reason || '(接口维护)', {}, true);
    }
    onChkszQuotaChanged();
}
function applyStoredPluginHealth() {
    if (typeof loadedPlugins === 'undefined') return;
    for (const plugin of loadedPlugins) {
        const state = sourceHealthState(plugin.id);
        if (state.maintenance) { plugin._maintenance = true; plugin._maintenanceReason = state.reason || '(接口维护)'; }
    }
    syncGdPluginHealth();
}
// GD 系列插件与内置 GD 共用同一服务器和配额，直接跟随内置 GD 的检测结果，不重复请求。
function syncGdPluginHealth() {
    if (typeof loadedPlugins === 'undefined') return;
    for (const plugin of loadedPlugins.filter(item => isGdPluginSource(item.id))) {
        const platforms = gdPlatformsOfPlugin(plugin);
        if (!platforms.length) continue;
        const states = platforms.map(platform => sourceHealthState('gd_' + platform));
        if (states.some(state => !state.checkedAt && !state.maintenance)) continue;
        const down = states.every(state => state.maintenance);
        if (!!plugin._maintenance !== down) setSourceMaintenance(plugin.id, down, '(接口维护)', { checkedAt: Date.now() });
    }
}

let builtinHealthRunning = false;
const HEALTH_PROBE_KEYWORD = '江南 林俊杰';
// 测试歌：林俊杰《江南》，网易、QQ、酷我、酷狗都有版权，适合判断接口是否可用。
function isHealthProbeSong(song) { return /江南/.test(song && song.name || '') && /林俊杰/.test(musicText(song && song.artist)); }
function healthDue(source, ttl) {
    const state = sourceHealthState(source);
    return !state.checkedAt || Date.now() - state.checkedAt > ttl;
}
// 备用测试关键词：海外平台（Qobuz、Tidal、Spotify 等）可能搜不到《江南》，但接口是好的。
const HEALTH_PROBE_FALLBACK_KEYWORDS = ['周杰伦', 'love'];
function probeKeywordsFor(source) {
    // GD 有请求次数限制：国内平台只用《江南》测；海外平台加测一个英文关键词。
    if (/^gd_/.test(source)) return /^gd_(qobuz|tidal|spotify|apple|ytmusic|joox)$/.test(source) ? [HEALTH_PROBE_KEYWORD, 'love'] : [HEALTH_PROBE_KEYWORD];
    return [HEALTH_PROBE_KEYWORD, ...HEALTH_PROBE_FALLBACK_KEYWORDS];
}
async function probeSearchSource(source) {
    let lastError = null;
    for (const keyword of probeKeywordsFor(source)) {
        try {
            const songs = await musicTimeout(searchMusicSource(source, keyword, 1, { fresh: true }), 12000);
            if (songs.length > 0) return { healthy: true, songs };
            // 接口正常返回但没有结果：换个关键词再试一次。
        } catch (error) {
            if (isTransientSourceError(error)) return { unknown: true };
            lastError = error;
            // 超时只再试一次，避免慢接口拖住整轮检测。
            if (/超时|timeout/i.test(String(error && error.message || ''))) break;
        }
    }
    return { healthy: false, error: lastError };
}
// 一次检测失败只累计次数，连续失败达到阈值才显示维护；成功立刻恢复。
function applyProbeResult(source, result) {
    if (!result || result.unknown) { rememberSourceHealth(source, { checkedAt: Date.now() }); return; }
    const state = sourceHealthState(source);
    if (result.healthy) { setSourceMaintenance(source, false, '', { checkedAt: Date.now(), failures: 0 }); return; }
    const failures = (state.failures || 0) + 1;
    if (failures >= MAINTENANCE_FAILURE_THRESHOLD || state.maintenance) setSourceMaintenance(source, true, '(接口维护)', { checkedAt: Date.now(), failures });
    else rememberSourceHealth(source, { checkedAt: Date.now(), failures });
}
async function checkBuiltinSourcesHealth(force = false) {
    if (builtinHealthRunning) return;
    builtinHealthRunning = true;
    const apply = applyProbeResult;
    try {
        const ttl = force ? 0 : BUILTIN_HEALTH_TTL;
        // GD 有频率限制：逐个平台探测，间隔 1.2 秒；QQ/酷狗(NAS) 实际走 GD 的 tencent/kugou，直接沿用结果。
        if (APP_CONFIG.API_BASE) {
            for (const platform of GD_SEARCH_PLATFORMS) {
                const source = 'gd_' + platform;
                // 已停用的 GD 平台 30 分钟复查一次，省下 GD 的请求次数给正常搜索。
                if (!healthDue(source, force ? 0 : sourceHealthState(source).maintenance ? 30 * 60 * 1000 : ttl)) continue;
                apply(source, await probeSearchSource(source));
                await new Promise(resolve => setTimeout(resolve, 1200));
            }
            for (const [alias, origin] of [['qq', 'gd_tencent'], ['kugou', 'gd_kugou']]) {
                const state = sourceHealthState(origin);
                if (state.checkedAt) setSourceMaintenance(alias, !!state.maintenance, '(接口维护)', { checkedAt: state.checkedAt });
            }
            syncGdPluginHealth();
        }
        const parallel = [];
        if (APP_CONFIG.GMA_API) for (const platform of ['netease', 'qq', 'kuwo', 'migu', 'bilibili', 'kugou', 'soda']) {
            const source = 'gma_' + platform;
            if (healthDue(source, force ? 0 : sourceHealthState(source).maintenance ? MAINTENANCE_RECHECK_TTL : ttl)) parallel.push(probeSearchSource(source).then(result => apply(source, result)));
        }
        if (APP_CONFIG.NCM_API && healthDue('ncm', ttl)) parallel.push(probeSearchSource('ncm').then(result => apply('ncm', result)));
        if (APP_CONFIG.API_BACKUP && healthDue('netease_backup', ttl)) parallel.push(probeSearchSource('netease_backup').then(result => apply('netease_backup', result)));
        await Promise.allSettled(parallel);
        // ChKSz 每天只有 400 次：从不定时探测，只按真实使用结果和额度更新。
        onChkszQuotaChanged();
    } finally {
        builtinHealthRunning = false;
    }
}

let pluginHealthRunning = false;
const healthProbeSongs = new Map();
async function healthProbeSong(lxSource) {
    if (healthProbeSongs.has(lxSource)) return healthProbeSongs.get(lxSource);
    const source = ({ wy: ['gma_netease', 'ncm', 'gd_netease'], tx: ['gma_qq'], kw: ['gma_kuwo'], kg: ['gma_kugou'] }[lxSource] || [])
        .find(item => !isMusicSourceUnderMaintenance(item));
    if (!source) return null;
    try {
        const songs = await musicTimeout(searchMusicSource(source, HEALTH_PROBE_KEYWORD, 1), 10000);
        // 优先原版（不带 Live / 伴奏等），找不到再用任意一个《江南》。
        const matches = songs.filter(isHealthProbeSong);
        const song = matches.find(item => !/live|伴奏|翻唱|cover|remix|dj/i.test(item.name || '')) || matches[0] || null;
        if (song) healthProbeSongs.set(lxSource, song);
        return song;
    } catch (_) { return null; }
}
async function probeMusicPlugin(plugin) {
    if (plugin._type === 'lx') {
        let tested = false;
        for (const lxSource of ['wy', 'tx', 'kw', 'kg'].filter(key => plugin.sources && plugin.sources[key])) {
            const song = await healthProbeSong(lxSource);
            if (!song) continue;
            const qualities = plugin.sources[lxSource].qualitys || [];
            // 有的 LX 音源只给 320k/无损：按 128k → 320k → flac 依次试，任一成功即可。
            for (const quality of ['128k', '320k', 'flac'].filter(item => qualities.includes(item))) {
                tested = true;
                try {
                    const result = await musicTimeout(plugin.getMusicUrl(lxMusicInfoFromSong(song, lxSource), quality), 15000);
                    if (result && (typeof result === 'string' || result.url)) return { healthy: true };
                } catch (error) {
                    if (isTransientSourceError(error)) return { unknown: true };
                }
            }
        }
        return tested ? { healthy: false } : { unknown: true };
    }
    if (!plugin.search || !plugin._rawPlugin) return { unknown: true };
    let lastError = null;
    for (const keyword of [HEALTH_PROBE_KEYWORD, ...HEALTH_PROBE_FALLBACK_KEYWORDS]) {
        try {
            const result = await musicTimeout(plugin.search(keyword, 1, 'music'), 15000);
            const songs = result && (result.data || result.list || result.songs || (Array.isArray(result) ? result : []));
            // 搜索接口能正常返回歌曲，就说明音源可用；某首歌取不到链接多半是版权/VIP，不算维护。
            if (songs && songs.length) return { healthy: true };
        } catch (error) {
            if (isTransientSourceError(error)) return { unknown: true };
            lastError = error;
            if (/超时|timeout/i.test(String(error && error.message || ''))) break;
        }
    }
    return { healthy: false, error: lastError };
}
async function checkMusicPluginsHealth(force = false) {
    if (pluginHealthRunning || typeof loadedPlugins === 'undefined' || !loadedPlugins.length) return;
    pluginHealthRunning = true;
    try {
        syncGdPluginHealth();
        for (const plugin of loadedPlugins) {
            // 限额插件（ChKSz）和 GD 系列插件不单独探测。
            if (plugin.skipAutoHealthCheck || isChkszSource(plugin.id) || isGdPluginSource(plugin.id)) continue;
            const ttl = sourceHealthState(plugin.id).maintenance ? MAINTENANCE_RECHECK_TTL : PLUGIN_HEALTH_TTL;
            if (!force && !healthDue(plugin.id, ttl)) continue;
            // 第三方插件偶尔抽风：连续 3 次检测失败才显示维护，成功立刻恢复。
            applyProbeResult(plugin.id, await probeMusicPlugin(plugin));
        }
    } finally {
        pluginHealthRunning = false;
    }
}

// ---------- 试听片段识别（VIP 歌曲只给 30 秒） ----------
function songDurationSeconds(song) {
    if (!song) return 0;
    const raw = Number(song.duration ?? song.dt ?? song.time ?? song.interval ?? 0);
    if (!raw && typeof song.interval === 'string' && /^\d+:\d+/.test(song.interval)) {
        const [m, s] = song.interval.split(':').map(Number); return m * 60 + s;
    }
    return raw > 10000 ? raw / 1000 : raw;
}
// 已知歌曲时长时：实际只有六成以下就是试听；不知道时长时：25~40 秒基本都是试听片段。
function looksLikeTrialClip(actualSeconds, song) {
    if (!Number.isFinite(actualSeconds) || actualSeconds <= 0) return false;
    const expected = songDurationSeconds(song);
    if (expected > 60) return actualSeconds < expected * 0.6;
    return actualSeconds >= 25 && actualSeconds <= 40;
}
