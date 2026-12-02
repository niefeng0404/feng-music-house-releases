// 本地音频的歌名/歌手：优先读取文件内的标签（MP3 ID3、FLAC Vorbis），没有标签时按文件名“歌名 - 歌手”解析。
const LOCAL_META_VERSION = 2;
function decodeTagText(bytes, encoding) {
    try {
        if (encoding === 1 || encoding === 2) {
            let label = 'utf-16le', start = 0;
            if (encoding === 2) label = 'utf-16be';
            else if (bytes[0] === 0xFE && bytes[1] === 0xFF) { label = 'utf-16be'; start = 2; }
            else if (bytes[0] === 0xFF && bytes[1] === 0xFE) start = 2;
            return new TextDecoder(label).decode(bytes.subarray(start));
        }
        if (encoding === 3) return new TextDecoder('utf-8').decode(bytes);
        // ID3 的 Latin-1 文本在中文歌曲里通常其实是 GBK。
        if (bytes.some(byte => byte >= 0x80)) { try { return new TextDecoder('gbk').decode(bytes); } catch (_) { } }
        return String.fromCharCode(...bytes);
    } catch (_) { return ''; }
}
function cleanTagText(text) { return String(text || '').replace(/\u0000+/g, '/').replace(/^\/+|\/+$/g, '').trim(); }
async function readId3Tags(read) {
    const header = await read(0, 10);
    if (header.length < 10 || header[0] !== 0x49 || header[1] !== 0x44 || header[2] !== 0x33) return null;
    const version = header[3];
    const size = (header[6] & 127) << 21 | (header[7] & 127) << 14 | (header[8] & 127) << 7 | (header[9] & 127);
    const body = await read(10, Math.min(size, 4 * 1024 * 1024));
    const ids = version === 2 ? { title: 'TT2', artist: 'TP1' } : { title: 'TIT2', artist: 'TPE1' };
    const result = {};
    let offset = 0;
    while (offset + (version === 2 ? 6 : 10) <= body.length) {
        let id, frameSize, headerSize;
        if (version === 2) {
            id = String.fromCharCode(body[offset], body[offset + 1], body[offset + 2]);
            frameSize = body[offset + 3] << 16 | body[offset + 4] << 8 | body[offset + 5]; headerSize = 6;
        } else {
            id = String.fromCharCode(body[offset], body[offset + 1], body[offset + 2], body[offset + 3]);
            const b = body.subarray(offset + 4, offset + 8);
            frameSize = version === 4 ? (b[0] & 127) << 21 | (b[1] & 127) << 14 | (b[2] & 127) << 7 | (b[3] & 127)
                : (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) >>> 0;
            headerSize = 10;
        }
        if (!/^[A-Z0-9]+$/.test(id) || frameSize <= 0) break;
        const frame = body.subarray(offset + headerSize, offset + headerSize + frameSize);
        if (id === ids.title) result.title = cleanTagText(decodeTagText(frame.subarray(1), frame[0]));
        if (id === ids.artist) result.artist = cleanTagText(decodeTagText(frame.subarray(1), frame[0]));
        if (result.title && result.artist) break;
        offset += headerSize + frameSize;
    }
    return result;
}
async function readFlacTags(read) {
    const magic = await read(0, 4);
    if (magic.length < 4 || String.fromCharCode(...magic) !== 'fLaC') return null;
    let offset = 4;
    for (let i = 0; i < 64; i++) {
        const head = await read(offset, 4);
        if (head.length < 4) break;
        const last = head[0] & 0x80, type = head[0] & 0x7F, length = head[1] << 16 | head[2] << 8 | head[3];
        offset += 4;
        if (type === 4) {
            const block = await read(offset, length);
            const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
            let pos = 4 + view.getUint32(0, true);
            const count = view.getUint32(pos, true); pos += 4;
            const result = {}, artists = [];
            for (let c = 0; c < count && pos + 4 <= block.length; c++) {
                const len = view.getUint32(pos, true); pos += 4;
                const text = new TextDecoder('utf-8').decode(block.subarray(pos, pos + len)); pos += len;
                const eq = text.indexOf('=');
                const key = text.slice(0, eq).toUpperCase(), value = text.slice(eq + 1).trim();
                if (key === 'TITLE' && !result.title) result.title = value;
                if (key === 'ARTIST' && value) artists.push(value);
            }
            if (artists.length) result.artist = artists.join('/');
            return result;
        }
        offset += length;
        if (last) break;
    }
    return null;
}
async function readAudioTags(read) {
    try { return (await readId3Tags(read)) || (await readFlacTags(read)) || null; } catch (_) { return null; }
}
function fileReader(file) { return async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()); }
function bufferReader(buffer) { const bytes = new Uint8Array(buffer); return async (offset, length) => bytes.subarray(offset, offset + length); }
// 文件名规则与本应用下载时一致：“歌名 - 歌手”。
function localMetaFromFileName(rawName) {
    const dotIdx = rawName.lastIndexOf('.');
    const baseName = dotIdx !== -1 ? rawName.substring(0, dotIdx) : rawName;
    if (baseName.includes(' - ')) {
        const parts = baseName.split(' - ');
        return { name: parts[0].trim() || baseName, artist: parts.slice(1).join(' - ').trim() || '本地音频' };
    }
    return { name: baseName, artist: '本地音频' };
}
async function localAudioMeta(rawName, read) {
    const fallback = localMetaFromFileName(rawName);
    const tags = read ? await readAudioTags(read) : null;
    return { name: tags && tags.title || fallback.name, artist: tags && tags.artist || fallback.artist, metaV: LOCAL_META_VERSION };
}
function rawNameFromLocalKey(localKey) {
    const match = /^local_(.+)_\d+$/.exec(localKey || '');
    if (!match) return '';
    try { return decodeURIComponent(match[1]); } catch (_) { return ''; }
}
// 旧版本按“歌手 - 歌名”导入，已在播放列表里的本地歌曲启动时按新规则重新识别一次。
async function migrateLocalQueueMeta() {
    if (typeof manualQueue === 'undefined') return;
    let changed = false;
    for (const song of manualQueue) {
        if (!song || !song.isLocal || song.metaV === LOCAL_META_VERSION || song.contentUri) continue;
        const rawName = rawNameFromLocalKey(song.localKey || song.id);
        if (!rawName) { song.metaV = LOCAL_META_VERSION; changed = true; continue; }
        let read = null;
        try {
            const record = await getLocalSongBuffer(song.localKey || song.id);
            if (record && record.buffer) read = bufferReader(record.buffer);
        } catch (_) { }
        Object.assign(song, await localAudioMeta(rawName, read));
        changed = true;
    }
    if (changed) {
        renderQueue();
        localStorage.setItem('my_queue', JSON.stringify(manualQueue, songStorageReplacer));
    }
}
