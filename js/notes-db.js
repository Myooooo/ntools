/**
 * notes-db.js — 笔记库持久层（IndexedDB 主 / localStorage 降级，复用 NC.idb）
 * 挂载：NC.notesDb
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var DB_NAME = 'ntools-notes';
    var DB_VERSION = 1;
    var FALLBACK_KEY = 'ntools.notes.fallback.v1';
    var STORES = { notes: 'notes', folders: 'folders', files: 'files', meta: 'meta' };
    var mode = 'idb';

    var idb = NC.idb.create({
        name: DB_NAME,
        version: DB_VERSION,
        stores: { notes: 'id', folders: 'id', files: 'id', meta: 'key' }
    });

    function fallbackLimits() {
        var s = NC.schema && NC.schema.notes;
        return (s && s.LIMITS) || { fallbackNotes: 200, fallbackBytes: 1.5 * 1024 * 1024 };
    }

    function readFallback() {
        try {
            var parsed = JSON.parse(global.localStorage.getItem(FALLBACK_KEY) || 'null');
            if (!parsed || typeof parsed !== 'object') throw 0;
            return {
                schemaVersion: parsed.schemaVersion || 1,
                notes: Array.isArray(parsed.notes) ? parsed.notes : [],
                folders: Array.isArray(parsed.folders) ? parsed.folders : [],
                meta: parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {}
            };
        } catch (err) {
            return { schemaVersion: 1, notes: [], folders: [], meta: {} };
        }
    }

    function writeFallback(doc) {
        var limits = fallbackLimits();
        var json;
        try { json = JSON.stringify(doc); } catch (err) { return Promise.reject(err); }
        if (doc.notes.length > limits.fallbackNotes) {
            return Promise.reject(new Error('降级模式下最多保存 ' + limits.fallbackNotes + ' 篇笔记'));
        }
        if (json.length > limits.fallbackBytes) {
            return Promise.reject(new Error('降级模式下总容量上限约 ' + Math.round(limits.fallbackBytes / 1024) + ' KB'));
        }
        try {
            global.localStorage.setItem(FALLBACK_KEY, json);
            if (global.localStorage.getItem(FALLBACK_KEY) !== json) return Promise.reject(new Error('写入校验失败'));
            return Promise.resolve(true);
        } catch (err) { return Promise.reject(err); }
    }

    function mutateLocal(fn) {
        var doc = readFallback();
        fn(doc);
        return writeFallback(doc);
    }

    function mergeById(existing, incoming) {
        var map = Object.create(null);
        existing.forEach(function (x) { map[x.id] = x; });
        incoming.forEach(function (x) { if (x && x.id) map[x.id] = x; });
        return Object.keys(map).map(function (id) { return map[id]; });
    }

    NC.notesDb = {
        DB_NAME: DB_NAME,
        DB_VERSION: DB_VERSION,
        FALLBACK_KEY: FALLBACK_KEY,
        STORES: STORES,
        open: function () {
            return idb.open().then(function () { mode = 'idb'; return 'idb'; })
                .catch(function () { mode = 'local'; return 'local'; });
        },
        isOpen: function () { return mode === 'idb' ? idb.isOpen() : true; },
        getMode: function () { return mode; },
        getAllNotes: function () { return mode === 'local' ? Promise.resolve(readFallback().notes) : idb.getAll(STORES.notes); },
        getAllFolders: function () { return mode === 'local' ? Promise.resolve(readFallback().folders) : idb.getAll(STORES.folders); },
        getNote: function (id) {
            if (!id) return Promise.resolve(null);
            if (mode === 'local') {
                var hit = readFallback().notes.filter(function (n) { return n.id === id; })[0] || null;
                return Promise.resolve(hit);
            }
            return idb.get(STORES.notes, id);
        },
        putNote: function (note) {
            if (!note || !note.id) return Promise.reject(new Error('note.id required'));
            return mode === 'local'
                ? mutateLocal(function (d) { NC.idb.upsertById(d.notes, note); })
                : idb.put(STORES.notes, note);
        },
        putNotes: function (list) {
            if (!Array.isArray(list) || !list.length) return Promise.resolve(true);
            return mode === 'local'
                ? mutateLocal(function (d) { d.notes = mergeById(d.notes, list); })
                : idb.putMany(STORES.notes, list);
        },
        deleteNote: function (id) {
            return mode === 'local'
                ? mutateLocal(function (d) { d.notes = d.notes.filter(function (n) { return n.id !== id; }); })
                : idb.del(STORES.notes, id);
        },
        putFolder: function (folder) {
            if (!folder || !folder.id) return Promise.reject(new Error('folder.id required'));
            return mode === 'local'
                ? mutateLocal(function (d) { NC.idb.upsertById(d.folders, folder); })
                : idb.put(STORES.folders, folder);
        },
        putFolders: function (list) {
            if (!Array.isArray(list) || !list.length) return Promise.resolve(true);
            return mode === 'local'
                ? mutateLocal(function (d) { d.folders = mergeById(d.folders, list); })
                : idb.putMany(STORES.folders, list);
        },
        replaceVault: function (notes, folders) {
            var nList = Array.isArray(notes) ? notes : [];
            var fList = Array.isArray(folders) ? folders : [];
            if (mode === 'local') return mutateLocal(function (d) { d.notes = nList; d.folders = fList; });
            return idb.tx([STORES.notes, STORES.folders], true, function (t) {
                var ns = t.objectStore(STORES.notes);
                var fs = t.objectStore(STORES.folders);
                ns.clear();
                fs.clear();
                nList.forEach(function (n) { if (n && n.id) ns.put(n); });
                fList.forEach(function (f) { if (f && f.id) fs.put(f); });
            });
        },
        deleteFolder: function (id) {
            return mode === 'local'
                ? mutateLocal(function (d) { d.folders = d.folders.filter(function (f) { return f.id !== id; }); })
                : idb.del(STORES.folders, id);
        },
        getMeta: function (key) {
            if (mode === 'local') {
                var m = readFallback().meta;
                return Promise.resolve(m && Object.prototype.hasOwnProperty.call(m, key) ? m[key] : null);
            }
            return idb.getMeta(key);
        },
        setMeta: function (key, value) {
            return mode === 'local' ? mutateLocal(function (d) { d.meta[key] = value; }) : idb.setMeta(key, value);
        },
        putFile: function (id, blob, meta) {
            if (mode !== 'idb') return Promise.reject(new Error('当前为降级模式，不支持图片附件'));
            return idb.put(STORES.files, {
                id: id,
                blob: blob,
                name: (meta && meta.name) || '',
                type: (meta && meta.type) || (blob && blob.type) || '',
                size: (meta && meta.size) || (blob && blob.size) || 0
            });
        },
        getAllFiles: function () { return mode === 'idb' ? idb.getAll(STORES.files) : Promise.resolve([]); },
        getFile: function (id) { return mode === 'idb' ? idb.get(STORES.files, id) : Promise.resolve(null); },
        deleteFile: function (id) { return mode === 'idb' ? idb.del(STORES.files, id) : Promise.resolve(true); },
        clearAll: function () {
            if (mode === 'local') {
                try { global.localStorage.removeItem(FALLBACK_KEY); } catch (err) { /* ignore */ }
                return Promise.resolve(true);
            }
            return idb.clearAll([STORES.notes, STORES.folders, STORES.files, STORES.meta]);
        }
    };
})(window);
