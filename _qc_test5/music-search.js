// 默认GD优先；各音源独立翻页、后台持续加载，展示顺序不受响应快慢影响。
let aggregateSearchSession;
function isBilibiliMusic(song) {
    return /bilibili|哔哩|b站/i.test([song.source, song.sourceLabel, song.platform, String(song.id).split('::')[0]].join(' '));
}
function allMusicSearchSources() {
    const options = typeof document === 'undefined' || !document.querySelectorAll ? []
        : [...document.querySelectorAll('#source-select option')].map(option => option.value);
    // LX 插件的搜索就是 GD 网易云搜索、GD 系列插件与内置 GD 重复，聚合时不再重复请求（GD 有 5 分钟 50 次限制）。
    const plugins = loadedPlugins.filter(plugin => plugin.search && plugin.enabled !== false && plugin._type !== 'lx' && !isGdPluginSource(plugin.id));
    const sources = [...new Set(['gd_netease', ...GD_SEARCH_PLATFORMS.map(platform => 'gd_' + platform),
        ...configuredMusicSources(), ...options, ...plugins.map(plugin => plugin.id)])]
        .filter(source => /^(gd_|gma_|chksz_|mf_|lx_|custom_)/.test(source) || ['ncm', 'netease_backup', 'qq', 'kugou'].includes(source))
        .filter(source => !loadedPlugins.some(plugin => plugin.id === source && (plugin.enabled === false || plugin._type === 'lx' || isGdPluginSource(plugin.id))))
        .filter(source => !isMusicSourceUnderMaintenance(source))
        // ChKSz 每天 400 次：只有其他音源都没搜到时才加入（见 lastResortMusicSources）。
        .filter(source => !isChkszSource(source))
        // 全音源搜索不含 B站；单独切换到 B站音源时照常搜索。
        .filter(source => !isBilibiliSource(source));
    return [...sources.filter(source => source.startsWith('gd_')), ...sources.filter(source => !source.startsWith('gd_'))];
}
function musicSearchItemKey(song) { return JSON.stringify([song.source, String(song.id), song._lxSource || '']); }
function resetAggregateMusicSearch() {
    if (aggregateSearchSession) {
        aggregateSearchSession.active = false;
        clearTimeout(aggregateSearchSession.persistTimer);
    }
    aggregateSearchSession = null;
}
function createFastMusicSearch(keyword, onItems, onState) {
    const session = { keyword, active: true, seen: new Map(), sources: [], running: false, discovering: false, turn: 0, pumpRequested: false };
    session.addSources = sources => {
        for (const source of sources) {
            if (!session.sources.some(state => state.source === source)) session.sources.push({
                source, rank: session.sources.length, page: 1, busy: false, ended: false,
                failed: false, failures: 0, seen: new Set(), turn: 0
            });
        }
    };
    session.addSources(allMusicSearchSources());
    session.syncSources = () => {
        const available = new Set([...allMusicSearchSources(), ...(session.lastResortTried ? lastResortMusicSources() : [])]);
        for (const state of session.sources) {
            if (!available.has(state.source)) {
                state.maintenance = true;
                state.ended = true;
            }
        }
        for (const source of available) {
            const existing = session.sources.find(state => state.source === source);
            if (existing) {
                if (existing.maintenance) {
                    existing.maintenance = false;
                    existing.ended = false;
                    existing.failed = false;
                    existing.failures = 0;
                    existing.error = null;
                }
            } else {
                session.addSources([source]);
            }
        }
        session.pump();
        notify();
    };
    session.hasMore = () => session.discovering || session.sources.some(state => !state.ended);
    session.busy = () => session.running || session.discovering;
    const notify = () => { if (session.active) onState(session); };
    const worker = async () => {
        while (session.active) {
            // 先给每个音源一轮机会，再继续下一页，避免某个大曲库独占请求。
            const state = session.sources.filter(item => !item.ended && !item.failed && !item.busy)
                .sort((a, b) => a.turn - b.turn || a.rank - b.rank)[0];
            if (!state) return;
            state.busy = true; state.turn = ++session.turn;
            try {
                const plugin = loadedPlugins.find(item => item.id === state.source);
                const songs = await musicTimeout(searchMusicSource(state.source, keyword, state.page), plugin ? 18000 : 6500);
                if (!session.active) return;
                if (state.maintenance) continue;
                const rows = Array.isArray(songs) ? songs : [];
                let fresh = 0;
                const added = [];
                for (const song of rows) {
                    if (song.id == null || !song.name || isBilibiliMusic(song)) continue;
                    const item = { ...song, source: state.source,
                        sourceLabel: getSourceLabel(state.source), _aggregate: true };
                    const key = musicSearchItemKey(item);
                    if (state.seen.has(key)) continue;
                    state.seen.add(key); fresh++;
                    // 仅同音源同ID去重；不同音源的同名歌曲分别展示，保留真实播放入口。
                    if (session.seen.has(key)) continue;
                    session.seen.set(key, item); added.push(item);
                }
                // 部分服务固定每页10/20首；不以短页结束，尊重显式isEnd、空页和重复页。
                if (!rows.length || !fresh || rows.isEnd === true) state.ended = true;
                // GD 音乐台 5 分钟只允许 50 次：聚合搜索每个 GD 平台最多后台加载 2 页，其他音源 5 页。
                if (state.page >= (/^gd_/.test(state.source) ? 2 : 5)) state.ended = true;
                state.page++; state.failures = 0; state.failed = false; state.error = null;
                if (added.length) { onItems(added, session, state); session.firstResult(); }
                await new Promise(resolve => setTimeout(resolve, 80));
            } catch (error) {
                if (!session.active) return;
                state.failures++; state.error = error.message;
                state.failed = state.failures >= 2;
                if (!state.failed) await new Promise(resolve => setTimeout(resolve, 600));
            } finally {
                state.busy = false; notify();
            }
        }
    };
    session.load = async (retry = false) => {
        if (!session.active) return;
        if (retry) for (const state of session.sources) {
            if (state.failed) { state.failed = false; state.failures = 0; state.error = null; }
        }
        if (session.running) return session.first;
        session.first = new Promise(resolve => { session.firstResult = resolve; });
        session.running = true;
        session.work = Promise.allSettled(Array.from({ length: 4 }, worker)).finally(() => {
            session.running = false; session.firstResult(); notify();
            if (session.pumpRequested) {
                session.pumpRequested = false;
                session.pump();
            } else session.tryLastResort();
        });
        notify();
        await session.first;
    };
    // 常规音源全部结束且一首都没搜到时，才用 ChKSz 兜底搜一次。
    session.tryLastResort = () => {
        if (!session.active || session.lastResortTried || session.discovering || session.seen.size) return;
        if (session.sources.some(state => !state.ended && !state.failed)) return;
        session.lastResortTried = true;
        const extra = lastResortMusicSources();
        if (!extra.length) return;
        session.addSources(extra);
        session.load();
    };
    session.pump = () => {
        if (!session.active || !session.sources.some(state => !state.ended && !state.failed)) return;
        if (session.running) { session.pumpRequested = true; return; }
        session.load();
    };
    return session;
}
function updateAggregateSearchState(session) {
    if (!session.active || session !== aggregateSearchSession) return;
    const busy = session.busy(), failed = session.sources.some(state => state.failed);
    document.getElementById('scroll-loader').style.display = 'none';
    document.getElementById('results').setAttribute('aria-busy', String(busy));
    document.getElementById('scroll-end').style.display = !session.hasMore() ? 'block' : 'none';
    const button = document.getElementById('load-more-music');
    button.hidden = busy || !failed;
    button.textContent = '重试';
    if (!busy && !searchResults.length) document.getElementById('results').innerHTML =
        '<div class="download-empty">' + (failed ? '暂时无法搜索' : '没有找到相关歌曲') + '</div>';
}
function insertGroupedMusicResults(items, session, state) {
    const container = document.getElementById('results'), list = document.getElementById('search-list');
    const top = list.getBoundingClientRect().top;
    const anchor = list.scrollTop > 0 ? [...container.children].find(row => row.getBoundingClientRect().bottom > top) : null;
    const anchorTop = anchor?.getBoundingClientRect().top;
    const playing = !isPlayingFromQueue ? searchResults[curIdx] : null;
    const ranks = new Map(session.sources.map(source => [source.source, source.rank]));
    let index = searchResults.findIndex(song => (ranks.get(song.source) ?? Infinity) > state.rank);
    if (index < 0) index = searchResults.length;
    if (!searchResults.length) container.innerHTML = '';
    const next = container.children[index];
    searchResults.splice(index, 0, ...items);
    const markup = items.map((item, offset) => buildResultItem(item, index + offset)).join('');
    if (next) next.insertAdjacentHTML('beforebegin', markup);
    else container.insertAdjacentHTML('beforeend', markup);
    for (let i = index; i < container.children.length; i++) container.children[i].dataset.searchIndex = i;
    if (playing) curIdx = searchResults.indexOf(playing);
    if (anchor?.isConnected) list.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    clearTimeout(session.persistTimer);
    session.persistTimer = setTimeout(() => {
        if (session.active && session === aggregateSearchSession) {
            try { localStorage.setItem('last_results', JSON.stringify(searchResults.slice(0, 100), songStorageReplacer)); }
            catch (_) { /* 存储已满时仍继续展示后台结果。 */ }
        }
    }, 250);
}
async function loadAggregateSearchPage(retry = false) {
    if (!currentKw || currentSource !== 'aggregate') return;
    if (!aggregateSearchSession || aggregateSearchSession.keyword !== currentKw) {
        resetAggregateMusicSearch();
        const keyword = currentKw;
        const session = createFastMusicSearch(keyword, (items, owner, state) => {
            if (owner !== aggregateSearchSession || !owner.active || currentSource !== 'aggregate' || currentKw !== keyword) return;
            insertGroupedMusicResults(items, owner, state);
        }, updateAggregateSearchState);
        aggregateSearchSession = session;
        // 恢复历史结果时也按音源排序，并避免第一页重搜产生重复项。
        const ranks = new Map(session.sources.map(state => [state.source, state.rank]));
        const playing = !isPlayingFromQueue ? searchResults[curIdx] : null;
        searchResults.sort((a, b) => (ranks.get(a.source) ?? Infinity) - (ranks.get(b.source) ?? Infinity));
        if (searchResults.length) renderResults(searchResults);
        if (playing) curIdx = searchResults.indexOf(playing);
        for (const item of searchResults) session.seen.set(musicSearchItemKey(item), item);
        // 首屏不等待插件初始化；就绪后把其搜索入口加入同一个后台队列。
        session.discovering = true;
        Promise.resolve().then(() => initAllPlugins()).catch(() => {}).finally(() => {
            if (!session.active || session !== aggregateSearchSession) return;
            session.addSources(allMusicSearchSources());
            session.discovering = false;
            session.load();
            updateAggregateSearchState(session);
        });
    }
    await aggregateSearchSession.load(retry);
}