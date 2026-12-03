// 通知栏 / 锁屏 / 耳机线控：只把现有播放器的状态同步给系统，
// 并把系统按键转交给原有的 togglePlay / playNext / playPrev，不改变任何播放逻辑。
(function () {
    const capacitor = window.Capacitor;
    if (!capacitor || !capacitor.isNativePlatform || !capacitor.isNativePlatform()) return;
    const media = capacitor.Plugins?.MediaControl || capacitor.registerPlugin?.('MediaControl');
    if (!media || typeof audio === 'undefined') return;

    function currentSong() {
        try {
            const list = isPlayingFromQueue ? manualQueue : searchResults;
            return (list && list[curIdx]) || null;
        } catch (_) { return null; }
    }
    function artistText(value) {
        if (Array.isArray(value)) return value.map(item => (item && typeof item === 'object') ? item.name || '' : item).join('/');
        if (value && typeof value === 'object') return value.name || '';
        return String(value || '');
    }

    let lastKey = '', lastAt = 0;
    function sync(force) {
        const song = currentSong();
        const nameEl = document.getElementById('cur-name');
        const title = (nameEl && nameEl.innerText || '').trim() || (song && song.name) || '';
        if (!title || title === '未播放歌曲') return;
        const state = {
            title,
            artist: song ? artistText(song.artist) : '',
            playing: !audio.paused,
            position: Number(audio.currentTime) || 0,
            duration: Number.isFinite(audio.duration) ? audio.duration : 0
        };
        const key = JSON.stringify([state.title, state.artist, state.playing, Math.round(state.duration)]);
        const now = Date.now();
        // 状态没变时最多 15 秒同步一次进度，避免频繁刷新通知。
        if (!force && key === lastKey && now - lastAt < 15000) return;
        lastKey = key; lastAt = now;
        try { Promise.resolve(media.update(state)).catch(() => {}); } catch (_) { }
    }

    for (const event of ['playing', 'play', 'pause', 'ended', 'loadedmetadata', 'durationchange', 'seeked']) {
        audio.addEventListener(event, () => sync(true));
    }
    audio.addEventListener('timeupdate', () => sync(false));
    // 回到前台或刚启动时也同步一次，保证锁屏/蓝牙控制拿到的是最新状态。
    document.addEventListener('visibilitychange', () => sync(true));
    setTimeout(() => sync(true), 1500);
    window.syncMediaSession = () => sync(true);

    // ---------- 蓝牙耳机 / 线控按键 ----------
    // 暂停一会儿后继续播放，网络歌曲要重新缓冲几秒；这段时间里 audio.paused 已经是 false 但还没声音。
    // 以前按“播放/暂停”会按 paused 判断，缓冲中再按一下就又暂停了，所以要连按 3~4 次才能真正播起来。
    // 现在：缓冲中（正在继续播放）再按键，不会把它暂停，只会继续等它出声。
    let resumePendingSince = 0;
    let lastKeyAt = 0, lastKeyAction = '';
    const RESUME_PENDING_MS = 15000;
    function resumePending() {
        return resumePendingSince > 0 && Date.now() - resumePendingSince < RESUME_PENDING_MS;
    }
    function playingNow() {
        // 正在播放（不算“刚按了继续、还在缓冲”的那几秒）。
        return !audio.paused && !audio.ended && !resumePending();
    }
    audio.addEventListener('playing', () => { resumePendingSince = 0; });
    audio.addEventListener('pause', () => { if (!resumePending()) resumePendingSince = 0; });
    audio.addEventListener('ended', () => { resumePendingSince = 0; });

    function resumeFromKey() {
        if (resumePending() && !audio.paused) return; // 正在缓冲，继续等，不重复操作
        resumePendingSince = Date.now();
        // 刚打开 App 还没加载歌曲时，togglePlay 会从上次的歌、上次的位置开始播。
        if (audio.paused) togglePlay();
        // 继续播放失败（地址过期等）时，交给原有的自动换源恢复。
        setTimeout(() => {
            if (resumePending() && audio.paused && typeof recoverCurrentPlayback === 'function') {
                try { recoverCurrentPlayback(); } catch (_) { }
            }
        }, 2500);
    }
    function pauseFromKey() {
        resumePendingSince = 0;
        if (!audio.paused) togglePlay();
    }

    try {
        media.addListener('mediaAction', event => {
            const action = event && event.action;
            const now = Date.now();
            try {
                // 部分耳机/系统一次按键会连发两次，600 毫秒内重复的同一按键只算一次。
                if (['toggle', 'play', 'pause', 'stop'].includes(action)) {
                    if (now - lastKeyAt < 600 && (action === lastKeyAction || action === 'toggle' || lastKeyAction === 'toggle')) return;
                    lastKeyAt = now; lastKeyAction = action;
                }
                if (action === 'toggle') {
                    if (playingNow()) pauseFromKey(); else resumeFromKey();
                } else if (action === 'play') {
                    if (audio.paused || resumePending()) resumeFromKey();
                } else if (action === 'pause') {
                    // 单键耳机常按自己记的状态发“暂停”：已经暂停时再收到“暂停”，按用户本意继续播放。
                    if (playingNow()) pauseFromKey();
                    else if (audio.paused && !resumePending()) resumeFromKey();
                }
                else if (action === 'stop') pauseFromKey();
                else if (action === 'next') { resumePendingSince = 0; playNext(); }
                else if (action === 'prev') { resumePendingSince = 0; playPrev(); }
                else if (action === 'seek') {
                    const seconds = Number(event.position) / 1000;
                    if (Number.isFinite(seconds) && seconds >= 0) audio.currentTime = seconds;
                }
            } catch (error) { console.warn('媒体按键处理失败', error); }
            setTimeout(() => sync(true), 300);
        });
    } catch (_) { }
})();
