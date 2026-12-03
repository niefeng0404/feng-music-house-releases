// 应用内更新：启动后检查新版本，提示“下载更新 / 跳过此版本 / 以后再说”，下载完成后直接调用系统安装器覆盖安装。
// 发布仓库必须是公开的（主仓库是私有的，App 读不到）；GitHub Actions 发布时会把安卓安装包同步过去。
const APP_UPDATE_REPO = 'niefeng0404/feng-music-house-releases';
const APP_UPDATE_SKIP_KEY = 'app_update_skip_version';
const APP_UPDATE_CHECKED_KEY = 'app_update_checked_at';
const APP_UPDATE_INTERVAL = 6 * 60 * 60 * 1000;
let appUpdateDialog = null, appUpdateBusy = false, appUpdateListener = null;

function currentAppVersion() { return (document.body && document.body.dataset.appVersion) || '0.0.0'; }
function compareAppVersions(a, b) {
    const pa = String(a).replace(/^v/i, '').split(/[.-]/).map(part => parseInt(part, 10) || 0);
    const pb = String(b).replace(/^v/i, '').split(/[.-]/).map(part => parseInt(part, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff) return diff > 0 ? 1 : -1;
    }
    return 0;
}
function appUpdateNative() {
    const capacitor = window.Capacitor;
    if (!capacitor?.isNativePlatform?.()) return null;
    return capacitor.Plugins?.AppUpdate || capacitor.registerPlugin?.('AppUpdate') || null;
}
async function fetchLatestAppRelease() {
    const response = await musicPluginFetch(`https://api.github.com/repos/${APP_UPDATE_REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json' }, timeoutMs: 12000
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('更新服务器返回 HTTP ' + response.status);
    const data = await response.json();
    const version = String(data.tag_name || '').replace(/^v/i, '');
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const asset = assets.find(item => /android.*\.apk$/i.test(item.name)) || assets.find(item => /\.apk$/i.test(item.name));
    if (!version || !asset) return null;
    return { version, notes: String(data.body || ''), url: asset.browser_download_url, size: asset.size || 0, page: data.html_url };
}
async function checkAppUpdate({ manual = false } = {}) {
    if (appUpdateBusy || appUpdateDialog) { if (manual && appUpdateDialog) appUpdateDialog.style.display = 'flex'; return; }
    if (!manual) {
        if (!appUpdateNative()) return;
        const last = Number(localStorage.getItem(APP_UPDATE_CHECKED_KEY) || 0);
        if (Date.now() - last < APP_UPDATE_INTERVAL) return;
    }
    if (manual) showToast('正在检查更新…');
    try {
        const latest = await fetchLatestAppRelease();
        localStorage.setItem(APP_UPDATE_CHECKED_KEY, String(Date.now()));
        if (!latest || compareAppVersions(latest.version, currentAppVersion()) <= 0) {
            if (manual) showToast('已是最新版本 v' + currentAppVersion());
            return;
        }
        // 自动检查时尊重“跳过此版本”；手动检查始终提示。
        if (!manual && localStorage.getItem(APP_UPDATE_SKIP_KEY) === latest.version) return;
        showAppUpdateDialog(latest);
    } catch (error) {
        if (manual) showToast('检查更新失败：' + error.message);
    }
}
function releaseNotesText(notes) {
    return escapeHtml(notes.replace(/\r/g, '').replace(/^#+\s*/gm, '').replace(/\*\*/g, '').trim() || '修复问题，提升稳定性').replace(/\n/g, '<br>');
}
function closeAppUpdateDialog() {
    if (appUpdateBusy) { appUpdateDialog.style.display = 'none'; showToast('更新在后台继续下载'); return; }
    if (appUpdateDialog) appUpdateDialog.remove();
    appUpdateDialog = null;
}
function showAppUpdateDialog(latest) {
    if (appUpdateDialog) appUpdateDialog.remove();
    const size = latest.size ? ` · ${(latest.size / 1048576).toFixed(1)} MB` : '';
    const dialog = document.createElement('div');
    dialog.id = 'app-update-modal';
    dialog.className = 'modal-overlay';
    dialog.style.display = 'flex';
    dialog.innerHTML = `<div class="modal-box" role="dialog" aria-modal="true" aria-label="发现新版本">
        <div class="modal-title"><span>🎉 发现新版本 v${escapeHtml(latest.version)}</span><span class="page-close" style="cursor:pointer;" aria-label="关闭">✕</span></div>
        <div class="modal-body">
            <div class="settings-hint" style="margin-bottom:8px;">当前版本 v${escapeHtml(currentAppVersion())}${size} · 覆盖安装，歌单和设置都会保留</div>
            <div class="update-notes" style="max-height:38vh;overflow:auto;font-size:12.5px;line-height:1.6;color:#ccd;">${releaseNotesText(latest.notes)}</div>
            <div class="update-progress" hidden style="margin-top:12px;">
                <div class="download-meta"><span class="update-status">正在下载…</span><span class="update-size"></span></div>
                <div class="download-track" role="progressbar" aria-label="更新下载进度" aria-valuemin="0" aria-valuemax="100"><div class="download-fill" style="width:0%"></div></div>
            </div>
        </div>
        <div class="modal-actions">
            <button class="btn-modal btn-modal-cancel update-skip">跳过此版本</button>
            <button class="btn-modal btn-modal-cancel update-later">以后再说</button>
            <button class="btn-modal btn-modal-save update-go">下载更新</button>
        </div>
    </div>`;
    document.body.appendChild(dialog);
    appUpdateDialog = dialog;
    dialog.querySelector('.page-close').addEventListener('click', closeAppUpdateDialog);
    dialog.addEventListener('click', event => { if (event.target === dialog) closeAppUpdateDialog(); });
    dialog.querySelector('.update-later').addEventListener('click', closeAppUpdateDialog);
    dialog.querySelector('.update-skip').addEventListener('click', () => {
        localStorage.setItem(APP_UPDATE_SKIP_KEY, latest.version);
        showToast(`已跳过 v${latest.version}，以后可在设置里手动检查更新`);
        closeAppUpdateDialog();
    });
    dialog.querySelector('.update-go').addEventListener('click', () => startAppUpdate(latest));
}
async function startAppUpdate(latest) {
    const native = appUpdateNative();
    if (!native) { window.open(latest.page || latest.url, '_blank'); return; }
    const dialog = appUpdateDialog;
    const button = dialog.querySelector('.update-go'), progress = dialog.querySelector('.update-progress');
    const status = dialog.querySelector('.update-status'), sizeLabel = dialog.querySelector('.update-size');
    const fill = dialog.querySelector('.download-fill'), track = dialog.querySelector('.download-track');
    if (latest.path) return installAppUpdate(latest, native);
    appUpdateBusy = true;
    button.disabled = true; button.textContent = '下载中…';
    dialog.querySelector('.update-skip').hidden = true;
    progress.hidden = false;
    try {
        if (!appUpdateListener) appUpdateListener = await native.addListener('updateProgress', event => {
            if (!appUpdateDialog) return;
            const percent = event.total > 0 ? Math.min(100, Math.floor(event.bytes / event.total * 100)) : 0;
            const f = appUpdateDialog.querySelector('.download-fill'), s = appUpdateDialog.querySelector('.update-size');
            if (f) f.style.width = percent + '%';
            if (s) s.textContent = (event.bytes / 1048576).toFixed(1) + (event.total > 0 ? ' / ' + (event.total / 1048576).toFixed(1) : '') + ' MB';
            appUpdateDialog.querySelector('.download-track')?.setAttribute('aria-valuenow', String(percent));
        });
        const result = await native.download({ url: latest.url, version: latest.version });
        latest.path = result.path;
        fill.style.width = '100%'; track.setAttribute('aria-valuenow', '100');
        status.textContent = '下载完成，正在打开安装程序…';
        appUpdateBusy = false;
        button.disabled = false; button.textContent = '安装';
        await installAppUpdate(latest, native);
    } catch (error) {
        appUpdateBusy = false;
        status.textContent = error.message || '下载失败';
        button.disabled = false; button.textContent = '重新下载';
        if (dialog.style.display === 'none') showToast(error.message || '更新下载失败');
    }
}
async function installAppUpdate(latest, native) {
    const status = appUpdateDialog && appUpdateDialog.querySelector('.update-status');
    try {
        await native.install({ path: latest.path });
        if (status) status.textContent = '已打开系统安装程序，按提示点“更新”即可';
    } catch (error) {
        if (status) status.textContent = error.message || '无法打开安装程序';
        if (error.code === 'INSTALL_PERMISSION') showToast('请在设置里允许“安装未知应用”，返回后点“安装”');
    }
}
setTimeout(() => { checkAppUpdate().catch(() => { }); }, 6000);
