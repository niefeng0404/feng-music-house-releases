// 本源立即解析，慢响应时后台预取备选；换源不等待所有音源。
let activeMusicPlayback;
function ensurePlaybackActive(session) {
    if (session !== activeMusicPlayback || session.controller.signal.aborted) throw playbackCancelled();
}
function waitPlaybackWork(work, session) { return withMusicCancellation(work, session.controller.signal, playbackCancelled); }
function setPlaybackStatus(session, message) {
    if (session === activeMusicPlayback) document.getElementById('cur-status').innerText = message;
}
async function startAudioCandidate(session, url) {
    ensurePlaybackActive(session);
    if (session.failedUrls.has(url)) throw new Error('已跳过失效地址');
    session.starting = true;
    try {
        await new Promise((resolve, reject) => {
            let timer;
            const startedAt = Date.now();
            const timedOut = () => { cleanup(); reject(new Error('音频加载超时')); };
            // 先给 4 秒；只要还在缓冲出数据，就继续顺延，最长 10 秒（弱网 FLAC / NAS 地址不再被误判失效）。
            const extend = () => {
                const left = 10000 - (Date.now() - startedAt);
                if (left <= 0) return;
                clearTimeout(timer); timer = setTimeout(timedOut, Math.min(4000, left));
            };
            const cleanup = () => {
                clearTimeout(timer);
                audio.removeEventListener('progress', extend);
                audio.removeEventListener('loadedmetadata', extend);
                audio.removeEventListener('playing', playing);
                audio.removeEventListener('error', failed);
                session.controller.signal.removeEventListener('abort', cancelled);
            };
            const playing = () => { cleanup(); resolve(); };
            const failed = () => { cleanup(); reject(new Error('音频地址无法播放')); };
            const cancelled = () => { cleanup(); reject(playbackCancelled()); };
            audio.addEventListener('playing', playing);
            audio.addEventListener('error', failed);
            audio.addEventListener('progress', extend);
            audio.addEventListener('loadedmetadata', extend);
            session.controller.signal.addEventListener('abort', cancelled, { once: true });
            timer = setTimeout(timedOut, 4000);
            audio.src = url;
            try {
                const promise = audio.play();
                if (promise?.catch) promise.catch(error => {
                    cleanup();
                    reject(error.name === 'NotAllowedError' ? Object.assign(new Error('请点击播放按钮继续播放'), { code: 'PLAYBACK_GESTURE' }) : error);
                });
            } catch (error) { cleanup(); reject(error); }
        });
        ensurePlaybackActive(session);
        // 开始播放后核对时长：30 秒左右的试听片段不算成功，换下一个音源。
        const candidate = session.startingCandidate || session.song;
        const duration = Number(audio.duration);
        if (!(candidate.isLocal || candidate.source === 'local') && looksLikeTrialClip(duration, candidate.duration || candidate.dt ? candidate : session.song)) {
            audio.pause();
            throw Object.assign(new Error('只有 ' + Math.round(duration) + ' 秒试听，已跳过'), { code: 'TRIAL_CLIP' });
        }
        session.url = url;
    } catch (error) {
        if (!['PLAYBACK_CANCELLED', 'PLAYBACK_GESTURE'].includes(error.code)) session.failedUrls.add(url);
        throw error;
    } finally { session.starting = false; }
}
async function continueMusicPlayback(session) {
    if (session.recovering) return session.recovering;
    const run = async () => {
        while (true) {
            ensurePlaybackActive(session);
            pumpPlaybackCandidates(session);
            const ready = session.ready.shift();
            if (ready) {
                if (session.failedUrls.has(ready.url)) continue;
                setPlaybackStatus(session, '正在连接播放…');
                session.startingCandidate = ready.candidate;
                try {
                    await startAudioCandidate(session, ready.url);
                    if (session.resumeAt > 0) {
                        try { audio.currentTime = Number.isFinite(audio.duration) ? Math.min(session.resumeAt, Math.max(0, audio.duration - 1)) : session.resumeAt; } catch (_) { }
                        session.resumeAt = 0;
                    }
                    session.current = ready.candidate; clearTimeout(session.discoveryTimer);
                    // 显示实际播放的音源；和所选音源不同时注明“已自动换源”，方便判断某个音源是否真的可用。
                    const played = ready.candidate, chosen = session.song;
                    const label = played.isLocal || played.source === 'local' ? '本地音频' : (played.sourceLabel || getSourceLabel(played.source) || played.source || '');
                    const switched = played.source !== chosen.source || String(played.id) !== String(chosen.id);
                    setPlaybackStatus(session, '正在播放 · ' + label + (switched && !(chosen.isLocal && played === chosen._remote) ? '（已自动换源）' : ''));
                    document.getElementById('play-btn-manual').innerText = '⏸️';
                    return ready.candidate;
                } catch (error) {
                    ensurePlaybackActive(session);
                    if (error.code === 'PLAYBACK_GESTURE') throw error;
                    session.lastError = error; beginPlaybackDiscovery(session);
                }
                continue;
            }
            if (!session.pending.length && !session.resolving && !session.producers) {
                if (!session.discoveryStarted) { beginPlaybackDiscovery(session); if (session.pending.length || session.producers) continue; }
                throw new Error('匹配音源均无法播放：' + (session.lastError?.message || '未找到可用音源'));
            }
            await waitPlaybackWork(new Promise(resolve => session.waiters.push(resolve)), session);
        }
    };
    session.recovering = run();
    try { return await session.recovering; } finally { session.recovering = null; }
}
async function playSongAutomatically(song) {
    if (activeMusicPlayback) {
        clearTimeout(activeMusicPlayback.stallTimer); clearTimeout(activeMusicPlayback.discoveryTimer);
        activeMusicPlayback.controller.abort(); signalPlaybackCandidates(activeMusicPlayback);
    }
    const session = { song, controller: new AbortController(), pending: [song], ready: [], resolving: 0, producers: 0,
        tried: new Set(), enqueued: new Set([playbackCandidateKey(song)]), failedUrls: new Set(), waiters: [] };
    // 打开 App 后继续上次的歌：从上次停下的位置接着播。
    const restore = window.__restoreResume;
    window.__restoreResume = null;
    if (restore && restore.position > 3 && String(song.id) === restore.id && song.source === restore.source) session.resumeAt = restore.position;
    activeMusicPlayback = session; audio.pause();
    if (!song.isLocal && song.source !== 'local') session.discoveryTimer = setTimeout(() => {
        if (session === activeMusicPlayback && !session.current) beginPlaybackDiscovery(session);
    }, 650);
    return continueMusicPlayback(session);
}
async function recoverCurrentPlayback() {
    const session = activeMusicPlayback;
    if (!session || session.starting || session.recovering || session.controller.signal.aborted || !session.current) return;
    clearTimeout(session.stallTimer); session.resumeAt = Number(audio.currentTime) || 0; session.current = null;
    if (session.url) session.failedUrls.add(session.url);
    if (!session.producers) session.discoveryStarted = false;
    beginPlaybackDiscovery(session);
    try {
        const candidate = await continueMusicPlayback(session);
        ensurePlaybackActive(session); await loadLyrics(candidate.id, candidate.source, candidate);
    } catch (error) {
        if (error.code === 'PLAYBACK_CANCELLED') return;
        setPlaybackStatus(session, '播放失败：' + error.message);
        document.getElementById('play-btn-manual').innerText = '▶️'; showToast(error.message);
    }
}
audio.addEventListener('error', () => { recoverCurrentPlayback(); });
for (const event of ['stalled', 'waiting']) audio.addEventListener(event, () => {
    const session = activeMusicPlayback;
    if (!session || session.starting || session.recovering || audio.paused || session.stallTimer) return;
    session.stallTimer = setTimeout(() => { session.stallTimer = null; recoverCurrentPlayback(); }, 5000);
});
for (const event of ['playing', 'pause', 'ended']) audio.addEventListener(event, () => {
    if (activeMusicPlayback) { clearTimeout(activeMusicPlayback.stallTimer); activeMusicPlayback.stallTimer = null; }
});