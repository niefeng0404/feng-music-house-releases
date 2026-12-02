// 播放候选统一覆盖默认源和插件；下载音质阶梯保持独立。
function playbackCancelled() { return Object.assign(new Error('已切换播放歌曲'), { code: 'PLAYBACK_CANCELLED' }); }
function playbackPlatform(song) {
    const source = song.source || '';
    let platform, id = song.id;
    if (/^(gd_|gma_|chksz_)/.test(source)) platform = source.replace(/^(gd_|gma_|chksz_)/, '');
    else if (['ncm', 'netease_backup'].includes(source)) platform = 'netease';
    else if (source === 'qq' || source === 'kugou') platform = source;
    else if (source.startsWith('lx_')) platform = { wy: 'netease', tx: 'qq', kw: 'kuwo', kg: 'kugou', mg: 'migu' }[song._lxSource];
    else if (source.startsWith('mf_')) {
        const parts = String(id).split('::');
        if (parts.length === 2) { platform = parts[0]; id = parts[1]; }
    }
    return { platform: platform === 'tencent' ? 'qq' : platform, id };
}
function directPlaybackCandidates(song, alternatives = [], includeLastResort = false) {
    const configured = new Set(includeLastResort ? lastResortMusicSources() : configuredMusicSources());
    const { platform, id } = playbackPlatform(song);
    const compatible = [];
    const add = source => { if (configured.has(source)) compatible.push({ ...song, source, id, sourceLabel: getSourceLabel(source), _alternatives: undefined }); };
    // 只复用已知同平台标识；QQ的mid/id不统一，必须搜索匹配，不盲目套用。
    if (platform === 'netease' && /^\d+$/.test(String(id))) {
        for (const source of ['gd_netease', 'ncm', 'gma_netease', 'netease_backup', 'chksz_netease']) add(source);
    } else if (platform === 'kugou' && /^[a-f\d]{32}$/i.test(String(id))) {
        for (const source of ['gd_kugou', 'gma_kugou', 'chksz_kugou', 'kugou']) add(source);
    }
    const base = includeLastResort ? compatible : [song, ...(song._alternatives || []), ...alternatives, ...compatible];
    const expanded = expandDownloadCandidates(includeLastResort ? [song, ...alternatives] : base, { includeLastResort });
    const plugins = [];
    // ChKSz 插件只在最后兜底时加入，节省每天 400 次额度。
    if (includeLastResort) for (const plugin of loadedPlugins) {
        if (!plugin.getMusicUrl || plugin._type === 'lx' || !isChkszSource(plugin.id) || isMusicSourceUnderMaintenance(plugin.id)) continue;
        if (platform === 'netease' && /^\d+$/.test(String(id))) {
            plugins.push({ ...song, source: plugin.id, id: 'netease::' + id, sourceLabel: plugin.name, _alternatives: undefined });
        }
    }
    return [...base, ...expanded.filter(item => item.source?.startsWith('lx_')), ...plugins]
        .filter(item => !loadedPlugins.some(plugin => plugin.id === item.source && plugin.enabled === false));
}
function playbackCandidateKey(song) { return JSON.stringify([song.source, String(song.id), song._lxSource]); }
function signalPlaybackCandidates(session) {
    const waiters = session.waiters.splice(0);
    for (const resolve of waiters) resolve();
}
function queuePlaybackCandidates(session, songs) {
    if (session !== activeMusicPlayback || session.controller.signal.aborted) return;
    for (const song of songs) {
        const key = playbackCandidateKey(song);
        if (session.enqueued.has(key)) continue;
        session.enqueued.add(key); session.pending.push(song);
    }
    signalPlaybackCandidates(session);
}
async function resolvePlaybackCandidate(song, signal) {
    if (song.isLocal || song.source === 'local') return musicTimeout(resolveSongAudioUrl(song), 4500);
    if (/^(mf_|lx_|custom_)/.test(song.source || '') && !getSongPlugin(song)) await musicTimeout(initAllPlugins(), 4500);
    const plugin = getSongPlugin(song);
    const lxQualities = plugin?.sources?.[song._lxSource || 'wy']?.qualitys || [];
    const chksz = isChkszSource(song.source);
    const variants = plugin?._type === 'lx'
        ? (chksz ? ['320k'] : ['320k', '128k', '160k', 'flac', 'flac24bit', 'hires']).filter(quality => lxQualities.includes(quality))
        : plugin ? (chksz ? ['standard'] : ['standard', 'low']) : [320, 128];
    // 网易 NAS 接口被风控时会改走较慢的旧接口，多给一些时间。
    const slow = ['ncm', 'netease_backup'].includes(song.source) || /^gma_/.test(song.source || '');
    const perAttempt = slow ? 16000 : 4500;
    const deadline = Date.now() + (slow ? 20000 : 9000);
    let lastError;
    for (const quality of variants) {
        if (signal?.aborted) throw playbackCancelled();
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
            const work = plugin ? plugin.getMusicUrl(song, quality) : resolveDownloadAttempt(song, { id: quality + 'k', br: 0 }, quality);
            const result = await withMusicCancellation(musicTimeout(work, Math.min(perAttempt, remaining)), signal, playbackCancelled);
            const url = typeof result === 'string' ? result : result?.url;
            if (!/^https?:\/\//i.test(url || '')) throw new Error('音源未返回播放地址');
            if (plugin) recordSourceResult(plugin.id, true);
            return url;
        } catch (error) {
            if (error?.code === 'PLAYBACK_CANCELLED') throw error;
            lastError = error;
            if (error?.code === 'UNSUPPORTED_QUALITY') continue;
            if (error?.stopRetry || [401, 403, 429].includes(error?.status)) break;
        }
    }
    throw lastError || new Error('此平台没有可用播放音质');
}
function beginPlaybackDiscovery(session) {
    if (session.discoveryStarted) return;
    if (session.song.isLocal || session.song.source === 'local') {
        // 下载转成本地的歌曲：本地文件被删除或无法读取时，回退到原来的在线音源。
        if (session.song._remote) { session.discoveryStarted = true; queuePlaybackCandidates(session, [session.song._remote]); }
        return;
    }
    session.discoveryStarted = true; session.producers++;
    const visible = typeof searchResults === 'undefined' ? [] : searchResults.filter(item =>
        item !== session.song && !item.isLocal && item.source !== 'local' && !isBilibiliMusic(item)
        && sameRecording(session.song, item));
    queuePlaybackCandidates(session, directPlaybackCandidates(session.song, visible));
    const keyword = `${session.song.name} ${session.song.artist || ''}`.trim();
    const sources = orderedMusicFallbackSources(allMusicSearchSources()), searched = new Set();
    let next = 0;
    const worker = async () => {
        while (session === activeMusicPlayback && !session.controller.signal.aborted && !session.current && next < sources.length) {
            const source = sources[next++];
            if (searched.has(source)) continue;
            searched.add(source);
            try {
                const matches = await waitPlaybackWork(musicTimeout(searchMusicSource(source, keyword, 1), 4500), session);
                ensurePlaybackActive(session);
                queuePlaybackCandidates(session, matches.filter(item => !isBilibiliMusic(item) && sameRecording(session.song, item)).flatMap(item => directPlaybackCandidates(item)));
            } catch (error) { if (error.code === 'PLAYBACK_CANCELLED') return; }
        }
    };
    const work = async () => {
        await Promise.allSettled(Array.from({ length: Math.min(4, sources.length) }, worker));
        if (session === activeMusicPlayback && !session.controller.signal.aborted && !session.current) {
            // 默认源不等插件初始化；晚初始化的插件在第二轮补入。
            await waitPlaybackWork(musicTimeout(initAllPlugins(), 6000), session).catch(() => {});
            ensurePlaybackActive(session);
            sources.push(...orderedMusicFallbackSources(allMusicSearchSources()).filter(source => !searched.has(source)));
            queuePlaybackCandidates(session, directPlaybackCandidates(session.song, visible));
            await Promise.allSettled(Array.from({ length: 2 }, worker));
        }
        // 最后兜底：常规音源都无法播放时，才用 ChKSz（每天 400 次）。
        if (session === activeMusicPlayback && !session.controller.signal.aborted && !session.current) {
            // 等前面的候选全部试完（含正在连接的），用定时轮询，不占用播放循环的唤醒队列。
            await waitPlaybackWork(new Promise(resolve => {
                const timer = setInterval(() => {
                    if (session.current || session.controller.signal.aborted
                        || (!session.pending.length && !session.resolving && !session.starting && !session.ready.length)) { clearInterval(timer); resolve(); }
                }, 300);
            }), session).catch(() => {});
            if (session !== activeMusicPlayback || session.controller.signal.aborted || session.current || session.ready.length) return;
            queuePlaybackCandidates(session, directPlaybackCandidates(session.song, visible, true));
            const extra = lastResortMusicSources().filter(source => !searched.has(source));
            if (extra.length) { sources.push(...extra); await Promise.allSettled(Array.from({ length: 1 }, worker)); }
        }
    };
    work().catch(() => {}).finally(() => { session.producers--; signalPlaybackCandidates(session); });
}
function pumpPlaybackCandidates(session) {
    while (session.resolving < 3 && session.pending.length && !session.controller.signal.aborted) {
        const candidate = session.pending.shift(), key = playbackCandidateKey(candidate);
        if (session.tried.has(key)) continue;
        session.tried.add(key); session.resolving++;
        waitPlaybackWork(resolvePlaybackCandidate(candidate, session.controller.signal), session).then(url => {
            ensurePlaybackActive(session);
            if (!session.failedUrls.has(url)) session.ready.push({ candidate, url });
        }).catch(error => { if (error.code !== 'PLAYBACK_CANCELLED') session.lastError = error; })
            .finally(() => { session.resolving--; signalPlaybackCandidates(session); });
    }
}