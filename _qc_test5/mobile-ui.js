// Mobile overlays and native download feedback, shared by all music sources.
const mobileDownloads = new Map();
let downloadListenerReady;
const downloadsPanel = document.createElement('div');
downloadsPanel.id = 'downloads-modal';
downloadsPanel.className = 'modal-overlay';
downloadsPanel.innerHTML = '<section class="download-sheet" role="dialog" aria-modal="true" aria-label="下载进度"><div class="modal-title"><span>↓ 下载进度</span><button class="page-close" aria-label="关闭下载进度">×</button></div><div class="page-hint">左右轻扫关闭 · 关闭后继续下载</div><div class="download-list"></div><button class="btn-modal" onclick="openDownloadFolder()">打开下载文件夹</button></section>';
document.body.appendChild(downloadsPanel);

function visibleMobilePages() {
    return [...document.querySelectorAll('.modal-overlay')].filter(el => getComputedStyle(el).display !== 'none');
}
function closeMobilePage(page) {
    if (!page) return false;
    if (page.id === 'shazam-modal') closeShazamModal();
    else page.style.display = 'none';
    return true;
}
function closeCurrentMobilePage() {
    if (typeof closeTopAppDialog === 'function' && closeTopAppDialog()) return true;
    const pages = visibleMobilePages();
    if (pages.length) return closeMobilePage(pages[pages.length - 1]);
    const active = document.querySelector('.tab-page.active');
    if (active && active.id !== 'tab-page-search') { switchTab('search'); return true; }
    return false;
}
function isCloseSwipe(dx, dy, duration) {
    return duration < 900 && Math.abs(dx) >= 85 && Math.abs(dx) > Math.abs(dy) * 1.8;
}
document.querySelectorAll('.modal-overlay').forEach(page => {
    const close = page.querySelector('[onclick*="close"], .page-close');
    if (close) {
        close.classList.add('page-close');
        close.setAttribute('role', 'button');
        close.setAttribute('aria-label', '关闭当前页');
        close.tabIndex = 0;
        close.addEventListener('click', () => closeMobilePage(page));
        close.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); closeMobilePage(page); } });
    }
    page.addEventListener('click', e => { if (e.target === page) closeMobilePage(page); });
});
let mobileTouch;
document.addEventListener('touchstart', e => {
    mobileTouch = null;
    if (e.touches.length !== 1 || e.target.closest('input,textarea,select,button,a,[role="slider"],audio')) return;
    const page = e.target.closest('.modal-overlay') || e.target.closest('.tab-page.active');
    if (!page) return;
    mobileTouch = { page, x: e.touches[0].clientX, y: e.touches[0].clientY, at: Date.now() };
}, { passive: true });
document.addEventListener('touchend', e => {
    const start = mobileTouch;
    mobileTouch = null;
    if (!start || !e.changedTouches.length) return;
    if (isCloseSwipe(e.changedTouches[0].clientX - start.x, e.changedTouches[0].clientY - start.y, Date.now() - start.at)) {
        if (start.page.classList.contains('modal-overlay')) closeMobilePage(start.page);
        else if (start.page.id !== 'tab-page-search') switchTab('search');
    }
}, { passive: true });
document.addEventListener('touchcancel', () => { mobileTouch = null; }, { passive: true });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeCurrentMobilePage(); });
const nativeApp = window.Capacitor?.Plugins?.App;
let lastBackAt = 0;
if (window.Capacitor?.isNativePlatform() && nativeApp) {
    nativeApp.addListener('backButton', () => {
        if (closeCurrentMobilePage()) return;
        const now = Date.now();
        if (now - lastBackAt < 2000) nativeApp.exitApp();
        else { lastBackAt = now; showToast('再按一次返回键退出'); }
    });
}

function openDownloadsPanel() {
    downloadsPanel.style.display = 'flex';
    renderMobileDownloads();
}
function downloadSize(bytes) { return (Math.max(0, bytes || 0) / 1048576).toFixed(1) + ' MB'; }
function renderMobileDownloads() {
    const list = downloadsPanel.querySelector('.download-list');
    list.replaceChildren();
    if (!mobileDownloads.size) {
        const empty = document.createElement('div'); empty.className = 'download-empty'; empty.textContent = '还没有下载任务'; list.appendChild(empty); return;
    }
    for (const [id, task] of [...mobileDownloads.entries()].reverse()) {
        const card = document.createElement('article'); card.className = 'download-card'; card.dataset.state = task.state;
        const name = document.createElement('div'); name.className = 'download-name'; name.textContent = task.name;
        const meta = document.createElement('div'); meta.className = 'download-meta';
        const status = document.createElement('span');
        const percent = task.state === 'completed' ? 100 : task.total > 0 ? Math.min(99, Math.floor(task.bytes / task.total * 100)) : null;
        status.textContent = task.state === 'completed' ? '✓ 下载完成' : task.state === 'cancelled' ? '已取消下载' : task.state === 'cancelling' ? '正在停止下载…' : task.state === 'failed' ? '下载失败' : task.state === 'searching' ? '正在匹配其他音源' : task.state === 'resolving' ? '正在解析音源' : task.state === 'queued' ? '等待下载' : task.state === 'connecting' ? '正在连接' : percent === null ? '下载中' : `下载中 · ${percent}%`;
        const size = document.createElement('span'); size.textContent = downloadSize(task.bytes) + (task.total > 0 ? ' / ' + downloadSize(task.total) : ''); meta.append(status, size);
        const track = document.createElement('div'); track.className = 'download-track';
        if (percent === null && task.state === 'downloading') track.classList.add('indeterminate');
        track.setAttribute('role', 'progressbar'); track.setAttribute('aria-label', task.name); track.setAttribute('aria-valuemin', '0'); track.setAttribute('aria-valuemax', '100');
        if (percent !== null) track.setAttribute('aria-valuenow', String(percent));
        const fill = document.createElement('div'); fill.className = 'download-fill'; fill.style.width = (percent || 0) + '%'; track.appendChild(fill);
        card.append(name, meta, track);
        if (task.detail) { const detail = document.createElement('div'); detail.className = 'download-detail'; detail.textContent = task.detail; card.appendChild(detail); }
        if (task.error) { const error = document.createElement('div'); error.className = 'download-error'; error.textContent = task.error; card.appendChild(error); }
        const actions = document.createElement('div'); actions.className = 'download-actions';
        if (['completed', 'failed', 'cancelled'].includes(task.state)) {
            if (task.state === 'completed' && task.uri) {
                const play = document.createElement('button'); play.className = 'download-remove download-play';
                play.textContent = '▶ 播放'; play.setAttribute('aria-label', `播放${task.name}`);
                play.addEventListener('click', () => playDownloadedSong(id));
                actions.appendChild(play);

                const addQueue = document.createElement('button'); addQueue.className = 'download-remove download-add-queue';
                addQueue.textContent = '+ 列表'; addQueue.setAttribute('aria-label', `添加到播放列表${task.name}`);
                addQueue.addEventListener('click', () => addDownloadedToQueue(id));
                actions.appendChild(addQueue);

                const del = document.createElement('button'); del.className = 'download-remove download-delete';
                del.textContent = '删除本地文件'; del.setAttribute('aria-label', `删除本地文件${task.name}`);
                del.addEventListener('click', () => deleteLocalMusicFile(id));
                actions.appendChild(del);
            }
            const remove = document.createElement('button'); remove.className = 'download-remove';
            remove.textContent = '移除'; remove.setAttribute('aria-label', `移除${task.name}`);
            remove.addEventListener('click', () => removeMusicDownload(id));
            actions.appendChild(remove);
        } else {
            const cancel = document.createElement('button'); cancel.className = 'download-cancel';
            cancel.textContent = task.state === 'cancelling' ? '正在取消…' : '取消下载';
            cancel.disabled = task.state === 'cancelling';
            cancel.addEventListener('click', () => cancelMusicDownload(id));
            actions.appendChild(cancel);
        }
        // 播放、加入列表、删除本地文件、移除、取消下载统一放进一行按钮区，随面板宽度自适应，不再各占一行。
        card.appendChild(actions);
        list.appendChild(card);
    }
}
function removeMusicDownload(id) {
    const task = mobileDownloads.get(id);
    if (!task || !['completed', 'failed', 'cancelled'].includes(task.state)) return false;
    mobileDownloads.delete(id);
    renderMobileDownloads();
    return true;
}
// 在应内直接删除已下载到本地的音频文件，不用再打开手机的文件管理器。
async function deleteLocalMusicFile(id) {
    const task = mobileDownloads.get(id);
    if (!task || task.state !== 'completed' || !task.uri) return false;
    const native = task.native || nativeMusicDownloads();
    if (!native || typeof native.deleteFile !== 'function') { showToast('当前客户端不支持删除本地文件'); return false; }
    const confirmed = await showAppConfirm({
        title: '删除本地文件', message: `确定要删除《${task.filename || task.name}》吗？删除后不可恢复。`,
        confirmText: '删除', cancelText: '取消', danger: true
    });
    if (!confirmed) return false;
    try {
        await native.deleteFile({ uri: task.uri });
        mobileDownloads.delete(id);
        renderMobileDownloads();
        showToast(`已删除本地文件：${task.filename || task.name}`);
        return true;
    } catch (error) {
        showToast('删除失败：' + (error && error.message || error));
        return false;
    }
}
// 从下载任务里还原出可直接播放/加入播放列表的本地歌曲对象，字段与播放列表自己保存的本地歌曲保持一致。
function buildLocalSongFromDownload(task) {
    if (!task || !task.uri) return null;
    const song = task.song || {};
    const { _plugin, _rawPlugin, _alternatives, ...remote } = song;
    return {
        id: 'download_' + task.uri, name: song.name || task.filename || task.name, artist: song.artist || '', album: song.album || '',
        source: 'local', sourceLabel: '本地音频', isLocal: true, localKey: 'download_' + task.uri,
        contentUri: task.uri, metaV: typeof LOCAL_META_VERSION !== 'undefined' ? LOCAL_META_VERSION : undefined,
        _remote: Object.keys(remote).length ? remote : undefined
    };
}
// 下载完成直接播放，不用退出下载面板再去搜索或播放列表里找这首歌。
async function playDownloadedSong(id) {
    const task = mobileDownloads.get(id);
    if (!task || task.state !== 'completed' || !task.uri) return false;
    const localSong = buildLocalSongFromDownload(task);
    if (!localSong || typeof playMusic !== 'function') { showToast('当前页面不支持直接播放'); return false; }
    isPlayingFromQueue = false;
    await playMusic(localSong, -1);
    return true;
}
// 下载完成直接加入播放列表，不用再重新搜索导入同一首歌。
function addDownloadedToQueue(id) {
    const task = mobileDownloads.get(id);
    if (!task || task.state !== 'completed' || !task.uri) return false;
    const localSong = buildLocalSongFromDownload(task);
    if (!localSong) return false;
    if (manualQueue.some(item => item && item.contentUri === localSong.contentUri)) { showToast('已在播放列表中'); return false; }
    manualQueue.push(localSong);
    renderQueue();
    document.querySelectorAll('#queue-count').forEach(el => el.innerText = manualQueue.length);
    localStorage.setItem('my_queue', JSON.stringify(manualQueue, songStorageReplacer));
    showToast(`已添加到播放列表：${localSong.name}`);
    return true;
}
async function prepareMusicDownloadListener(native) {
    if (!downloadListenerReady) downloadListenerReady = Promise.resolve(native.addListener('downloadProgress', event => {
        const task = mobileDownloads.get(event.id);
        if (!task || ['completed', 'failed', 'cancelled', 'cancelling'].includes(task.state)) return;
        // 单次候选失败还会换源，整首歌的最终状态由调用结果决定。
        if (event.state === 'failed') return;
        Object.assign(task, { bytes: event.bytes, total: event.total, state: event.state });
        renderMobileDownloads();
    })).catch(error => { downloadListenerReady = null; throw error; });
    await downloadListenerReady;
}
// 下载文件名与原生保存规则一致："歌名 - 歌手"，同名即视为同一首歌。
function musicDownloadTitle(song) { return `${song.name} - ${song.artist || ''}`; }
function musicDownloadKey(title) { return String(title).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 100).toLowerCase(); }
const pendingDownloadKeys = new Set();
async function findDownloadedSong(native, title) {
    if (!native || typeof native.exists !== 'function') return null;
    try {
        const result = await native.exists({ filename: title });
        return result && result.exists ? result : null;
    } catch (_) { return null; }
}
async function trackedSongDownload(song, options = {}) {
    const native = nativeMusicDownloads();
    if (!native) throw new Error('请在安卓客户端中下载');
    const title = musicDownloadTitle(song), key = musicDownloadKey(title);
    // 同一首歌已在下载队列中，或本地已经下载过，都不再重复下载（单曲、播放列表、批量下载一致）。
    const running = [...mobileDownloads.values()].some(task => musicDownloadKey(task.name) === key && !['completed', 'failed', 'cancelled'].includes(task.state));
    if (running || pendingDownloadKeys.has(key)) {
        if (!options.quiet) showToast(`已在下载队列中：${title}`);
        return { skipped: true, reason: 'queued' };
    }
    pendingDownloadKeys.add(key);
    try {
        const existing = await findDownloadedSong(native, title);
        if (existing) {
            if (!options.quiet) showToast(`本地已有，跳过下载：${existing.filename || title}`);
            return { skipped: true, reason: 'exists', filename: existing.filename, uri: existing.uri };
        }
        return await trackDownloadTask(song, native, options, (task, id) => {
            pendingDownloadKeys.delete(key);
            return downloadSongWithFallback(song, async (media, candidate, level) => {
                task.state = 'connecting'; task.bytes = 0; task.total = 0;
                task.detail = `${level.label} · ${candidate.sourceLabel || getSourceLabel(candidate.source)}`;
                renderMobileDownloads();
                // 传入歌曲时长，原生下载完会核对，30 秒试听片段直接判失败并换源。
                return native.download({ id, url: media.url, filename: task.name, requireFlac: media.requireFlac,
                    minBitrate: media.minBitrate, headers: media.headers || {},
                    expectedSeconds: Math.round(songDurationSeconds(candidate) || songDurationSeconds(song) || 0) });
            }, attempt => {
                task.state = attempt.state; task.bytes = 0; task.total = 0;
                task.detail = `${attempt.level.label} · ${attempt.song.sourceLabel || getSourceLabel(attempt.song.source)} · 第${attempt.count}次尝试`;
                renderMobileDownloads();
            }, task.controller.signal);
        });
    } finally {
        pendingDownloadKeys.delete(key);
    }
}
async function trackedMusicDownload(song, url, requireFlac) {
    const native = nativeMusicDownloads();
    if (!native) throw new Error('请在安卓客户端中下载');
    return trackDownloadTask(song, native, {}, (task, id) => native.download({ id, url, filename: task.name, requireFlac }));
}
async function trackDownloadTask(song, native, options, run) {
    await prepareMusicDownloadListener(native);
    const id = Date.now() + '-' + Math.random().toString(36).slice(2);
    // 保留原始歌曲信息（歌名、歌手、专辑等），下载完成后才能直接播放/加入播放列表，不用重新搜索。
    const task = { name: `${song.name} - ${song.artist || ''}`, state: 'queued', bytes: 0, total: 0, controller: new AbortController(), native, song };
    mobileDownloads.set(id, task);
    // 播放列表的下载在后台进行，不弹出进度面板（需要时仍可手动打开查看）。
    if (!options.background) openDownloadsPanel();
    try {
        const result = await run(task, id);
        checkDownloadCancellation(task.controller.signal);
        Object.assign(task, { state: 'completed', bytes: result.bytes, total: result.bytes, uri: result.uri, filename: result.filename });
        showToast(`✓ 下载完成：${result.filename}`);
        return result;
    } catch (error) {
        if (task.controller.signal.aborted || error.code === 'DOWNLOAD_CANCELLED') {
            let cancelError;
            try { if (task.cancelPromise) await task.cancelPromise; } catch (error) { cancelError = error; }
            task.state = 'cancelled'; task.error = cancelError ? '网页任务已停止；原生取消未确认，请检查下载文件' : ''; task.detail = '任务已停止，不再自动换源';
            return { cancelled: true };
        }
        task.state = 'failed'; task.error = error.message || '下载失败，请重试';
        throw error;
    } finally { renderMobileDownloads(); }
}
async function cancelMusicDownload(id) {
    const task = mobileDownloads.get(id);
    if (!task || ['completed', 'failed', 'cancelled', 'cancelling'].includes(task.state)) return;
    const previous = task.state;
    task.state = 'cancelling'; renderMobileDownloads();
    // 先登记原生取消，再中止网页等待，避免另一个候选抢先入队。
    task.cancelPromise = Promise.resolve().then(() => task.native.cancel({ id }));
    task.controller.abort();
    try {
        await task.cancelPromise;
        task.state = 'cancelled'; task.error = ''; task.detail = '任务已停止，不再自动换源';
    } catch (error) {
        task.state = 'cancelled';
        task.error = '网页任务已停止；原生取消未确认，请检查下载文件';
        task.detail = previous === 'queued' ? '已停止等待' : '';
    }
    renderMobileDownloads();
}
// ---------- 通用确认框 / 选择框 / 撤销条（清空播放列表、导出播放列表等使用） ----------
function openAppDialog(build) {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'app-dialog-overlay';
        const sheet = document.createElement('section');
        sheet.className = 'app-dialog';
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        overlay.appendChild(sheet);
        let done = false;
        const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); finish(null); } };
        function finish(value) {
            if (done) return;
            done = true;
            overlay.remove();
            document.removeEventListener('keydown', onKey, true);
            resolve(value);
        }
        overlay._finish = finish;
        build(sheet, finish);
        // 点遮罩空白处等同于取消。
        overlay.addEventListener('click', e => { if (e.target === overlay) finish(null); });
        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(overlay);
        const focusTarget = sheet.querySelector('[data-autofocus]') || sheet.querySelector('button');
        if (focusTarget) setTimeout(() => focusTarget.focus(), 30);
    });
}
// 返回键先关闭最上层的弹窗。
function closeTopAppDialog() {
    const overlays = document.querySelectorAll('.app-dialog-overlay');
    const top = overlays[overlays.length - 1];
    if (!top || typeof top._finish !== 'function') return false;
    top._finish(null);
    return true;
}
function appDialogHeader(sheet, title, message) {
    const head = document.createElement('div'); head.className = 'app-dialog-title'; head.textContent = title || '';
    sheet.appendChild(head);
    if (message) {
        const body = document.createElement('div'); body.className = 'app-dialog-message'; body.textContent = message;
        sheet.appendChild(body);
    }
}
function showAppConfirm(options = {}) {
    return openAppDialog((sheet, finish) => {
        appDialogHeader(sheet, options.title || '确认操作', options.message || '');
        const row = document.createElement('div'); row.className = 'app-dialog-actions';
        const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'app-dialog-btn';
        cancel.textContent = options.cancelText || '取消'; cancel.dataset.autofocus = 'true';
        const ok = document.createElement('button'); ok.type = 'button';
        ok.className = 'app-dialog-btn ' + (options.danger ? 'app-dialog-danger' : 'app-dialog-primary');
        ok.textContent = options.confirmText || '确定';
        cancel.addEventListener('click', () => finish(false));
        ok.addEventListener('click', () => finish(true));
        row.append(cancel, ok); sheet.appendChild(row);
    }).then(value => value === true);
}
function showAppChoice(options = {}) {
    return openAppDialog((sheet, finish) => {
        appDialogHeader(sheet, options.title || '请选择', options.message || '');
        const list = document.createElement('div'); list.className = 'app-dialog-choices';
        for (const item of options.options || []) {
            const button = document.createElement('button'); button.type = 'button'; button.className = 'app-dialog-choice';
            const label = document.createElement('span'); label.className = 'app-dialog-choice-label'; label.textContent = item.label;
            button.appendChild(label);
            if (item.desc) { const desc = document.createElement('span'); desc.className = 'app-dialog-choice-desc'; desc.textContent = item.desc; button.appendChild(desc); }
            button.addEventListener('click', () => finish(item.value));
            list.appendChild(button);
        }
        sheet.appendChild(list);
        if (options.cancelText !== false) {
            const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'app-dialog-btn app-dialog-cancel-wide';
            cancel.textContent = options.cancelText || '取消';
            cancel.addEventListener('click', () => finish(null));
            sheet.appendChild(cancel);
        }
    });
}
let undoBarTimer;
function showUndoBar(message, onUndo, seconds = 8) {
    document.querySelectorAll('.app-undo-bar').forEach(el => el.remove());
    clearTimeout(undoBarTimer);
    const bar = document.createElement('div'); bar.className = 'app-undo-bar'; bar.setAttribute('role', 'status');
    const text = document.createElement('span'); text.textContent = message;
    const undo = document.createElement('button'); undo.type = 'button'; undo.textContent = '撤销';
    undo.addEventListener('click', () => { clearTimeout(undoBarTimer); bar.remove(); try { onUndo && onUndo(); } catch (e) { console.warn(e); } });
    bar.append(text, undo);
    document.body.appendChild(bar);
    undoBarTimer = setTimeout(() => bar.remove(), seconds * 1000);
}