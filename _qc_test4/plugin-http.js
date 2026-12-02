// MusicFree 插件使用原生 HTTP；本地资源继续由 WebView 读取。
// 限额接口在这里统一计数：ChKSz 每天 400 次（只在最后兜底时使用），GD 音乐台 5 分钟 50 次。
const CHKSZ_DAILY_LIMIT = 400;
const GD_WINDOW_MS = 5 * 60 * 1000, GD_WINDOW_MAX = 45;
const gdRequestTimes = [];
function localDayKey() { const d = new Date(); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }
function chkszUsage() {
    try {
        const saved = JSON.parse(localStorage.getItem('chksz_usage') || '{}');
        if (saved.day === localDayKey()) return saved;
    } catch (_) { }
    return { day: localDayKey(), count: 0, exhausted: false };
}
function saveChkszUsage(usage) { try { localStorage.setItem('chksz_usage', JSON.stringify(usage)); } catch (_) { } }
function chkszQuotaLeft() { const usage = chkszUsage(); return usage.exhausted ? 0 : Math.max(0, CHKSZ_DAILY_LIMIT - usage.count); }
function notifyChkszQuota() { if (typeof onChkszQuotaChanged === 'function') setTimeout(onChkszQuotaChanged, 0); }
function markChkszExhausted() { const usage = chkszUsage(); usage.exhausted = true; saveChkszUsage(usage); notifyChkszQuota(); }
function limitedApiError(message, code) { return Object.assign(new Error(message), { code, stopRetry: true, status: 429 }); }
function acquireApiSlot(hostname) {
    if (/(^|\.)chksz\.com$/i.test(hostname)) {
        const usage = chkszUsage();
        if (usage.exhausted || usage.count >= CHKSZ_DAILY_LIMIT) throw limitedApiError('ChKSz 今日 400 次额度已用完，明天自动恢复', 'CHKSZ_QUOTA');
        usage.count++; saveChkszUsage(usage);
        if (usage.count >= CHKSZ_DAILY_LIMIT) notifyChkszQuota();
    } else if (/(^|\.)gdstudio\.xyz$/i.test(hostname)) {
        const now = Date.now();
        while (gdRequestTimes.length && now - gdRequestTimes[0] > GD_WINDOW_MS) gdRequestTimes.shift();
        if (gdRequestTimes.length >= GD_WINDOW_MAX) throw limitedApiError('GD 音乐台 5 分钟内请求过多，稍后自动恢复', 'GD_RATE_LIMIT');
        gdRequestTimes.push(now);
    }
}
function inspectLimitedResponse(hostname, status, text) {
    // ChKSz 额度用完时停用到第二天，不再继续消耗。
    if (!/(^|\.)chksz\.com$/i.test(hostname)) return;
    let code = status;
    try { const data = JSON.parse(text); if (data && data.code != null) code = Number(data.code); } catch (_) { }
    if ([401, 402, 403, 429].includes(code) && /额度|次数|上限|用完|quota|limit|exceed/i.test(String(text || ''))) markChkszExhausted();
}
async function musicPluginFetch(url, options = {}) {
    const target = new URL(url, window.location && window.location.href || 'https://localhost/');
    const capacitor = window.Capacitor;
    if (/^https?:$/.test(target.protocol)) acquireApiSlot(target.hostname);
    if (!capacitor || !capacitor.isNativePlatform() || !/^https?:$/.test(target.protocol) || target.hostname === 'localhost') {
        const response = await fetch(url, options);
        if (/(^|\.)chksz\.com$/i.test(target.hostname) && !response.ok) response.clone().text().then(text => inspectLimitedResponse(target.hostname, response.status, text)).catch(() => { });
        return response;
    }
    const http = capacitor.Plugins.CapacitorHttp;
    const signal = options.signal;
    if (signal && signal.aborted) throw new DOMException('请求已取消', 'AbortError');
    try {
        const request = http.request({
            url: target.toString(), method: (options.method || 'GET').toUpperCase(),
            headers: options.headers || {}, data: options.body,
            responseType: 'text', connectTimeout: options.timeoutMs || 15000, readTimeout: options.timeoutMs || 20000
        });
        // 原生请求无法中途中断，但取消/超时时立刻放开调用方，不再等待旧请求。
        const result = !signal ? await request : await new Promise((resolve, reject) => {
            const abort = () => reject(new DOMException('请求已取消', 'AbortError'));
            signal.addEventListener('abort', abort, { once: true });
            request.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
        });
        const text = typeof result.data === 'string' ? result.data : JSON.stringify(result.data);
        inspectLimitedResponse(target.hostname, result.status, text);
        return new Response(text, { status: result.status, headers: result.headers || {} });
    } catch (error) {
        if (error && error.name === 'AbortError') throw error;
        // 不输出查询参数，避免暴露插件密钥。
        throw new Error('原生网络请求失败 [' + target.hostname + target.pathname + ']：' + (error.code || '连接或超时错误'));
    }
}