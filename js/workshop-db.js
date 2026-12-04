/**
 * workshop-db.js — 创意工坊持久层（IndexedDB 主 / localStorage 降级，复用 NC.idb）
 * 挂载：NC.workshopDb
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var DB_NAME = 'ntools-workshop';
    var FALLBACK_KEY = 'ntools.workshop.fallback.v1';
    var STORES = { apps: 'apps', versions: 'versions', turns: 'turns', meta: 'meta' };
    var mode = 'idb';

    var idb = NC.idb.create({
        name: DB_NAME,
        version: 1,
        stores: { apps: 'id', versions: 'id', turns: 'id', meta: 'key' }
    });

    function readFallback() {
        try {
            var p = JSON.parse(global.localStorage.getItem(FALLBACK_KEY) || 'null');
            if (!p || typeof p !== 'object') throw 0;
            return {
                apps: Array.isArray(p.apps) ? p.apps : [],
                versions: Array.isArray(p.versions) ? p.versions : [],
                turns: Array.isArray(p.turns) ? p.turns : [],
                meta: p.meta && typeof p.meta === 'object' ? p.meta : {}
            };
        } catch (err) {
            return { apps: [], versions: [], turns: [], meta: {} };
        }
    }

    function writeFallback(doc) {
        var json;
        try { json = JSON.stringify(doc); } catch (err) { return Promise.reject(err); }
        if (json.length > 2 * 1024 * 1024) return Promise.reject(new Error('降级模式容量上限 2MB'));
        try { global.localStorage.setItem(FALLBACK_KEY, json); return Promise.resolve(true); }
        catch (err) { return Promise.reject(err); }
    }

    function mutateLocal(fn) {
        var doc = readFallback();
        fn(doc);
        return writeFallback(doc);
    }

    NC.workshopDb = {
        DB_NAME: DB_NAME,
        FALLBACK_KEY: FALLBACK_KEY,
        open: function () {
            return idb.open().then(function () { mode = 'idb'; return 'idb'; })
                .catch(function () { mode = 'local'; return 'local'; });
        },
        getMode: function () { return mode; },
        getAllApps: function () { return mode === 'local' ? Promise.resolve(readFallback().apps) : idb.getAll(STORES.apps); },
        putApp: function (app) {
            return mode === 'local' ? mutateLocal(function (d) { NC.idb.upsertById(d.apps, app); }) : idb.put(STORES.apps, app);
        },
        deleteApp: function (id) {
            if (mode === 'local') {
                return mutateLocal(function (d) {
                    d.apps = d.apps.filter(function (a) { return a.id !== id; });
                    d.versions = d.versions.filter(function (v) { return v.appId !== id; });
                    d.turns = d.turns.filter(function (t) { return t.appId !== id; });
                });
            }
            return idb.tx([STORES.apps, STORES.versions, STORES.turns], true, function (t) {
                t.objectStore(STORES.apps).delete(id);
                [STORES.versions, STORES.turns].forEach(function (name) {
                    var st = t.objectStore(name);
                    if (typeof st.openCursor === 'function') {
                        var req = st.openCursor();
                        req.onsuccess = function () {
                            var c = req.result;
                            if (!c) return;
                            if (c.value && c.value.appId === id) c.delete();
                            c.continue();
                        };
                    } else {
                        var allReq = st.getAll();
                        allReq.onsuccess = function () {
                            (allReq.result || []).forEach(function (item) { if (item && item.appId === id) st.delete(item.id); });
                        };
                    }
                });
            });
        },
        getAllVersions: function () { return mode === 'local' ? Promise.resolve(readFallback().versions) : idb.getAll(STORES.versions); },
        putVersion: function (ver) {
            return mode === 'local' ? mutateLocal(function (d) { NC.idb.upsertById(d.versions, ver); }) : idb.put(STORES.versions, ver);
        },
        deleteVersions: function (ids) {
            if (!ids || !ids.length) return Promise.resolve(true);
            return mode === 'local'
                ? mutateLocal(function (d) { d.versions = d.versions.filter(function (v) { return ids.indexOf(v.id) === -1; }); })
                : idb.delMany(STORES.versions, ids);
        },
        getAllTurns: function () { return mode === 'local' ? Promise.resolve(readFallback().turns) : idb.getAll(STORES.turns); },
        putTurn: function (turn) {
            return mode === 'local' ? mutateLocal(function (d) { NC.idb.upsertById(d.turns, turn); }) : idb.put(STORES.turns, turn);
        },
        deleteTurns: function (ids) {
            if (!ids || !ids.length) return Promise.resolve(true);
            return mode === 'local'
                ? mutateLocal(function (d) { d.turns = d.turns.filter(function (t) { return ids.indexOf(t.id) === -1; }); })
                : idb.delMany(STORES.turns, ids);
        },
        getMeta: function (key) {
            if (mode === 'local') {
                var m = readFallback().meta;
                return Promise.resolve(m && key in m ? m[key] : null);
            }
            return idb.getMeta(key);
        },
        setMeta: function (key, value) {
            return mode === 'local' ? mutateLocal(function (d) { d.meta[key] = value; }) : idb.setMeta(key, value);
        },
        replaceAll: function (doc) {
            var data = doc || {};
            var apps = Array.isArray(data.apps) ? data.apps : [];
            var versions = Array.isArray(data.versions) ? data.versions : [];
            var turns = Array.isArray(data.turns) ? data.turns : [];
            var view = data.view || { order: {}, pinned: {} };
            var params = data.params || {};
            if (mode === 'local') return writeFallback({ apps: apps, versions: versions, turns: turns, meta: { view: view, params: params } });
            return idb.tx(['apps', 'versions', 'turns', 'meta'], true, function (t) {
                ['apps', 'versions', 'turns'].forEach(function (n) { t.objectStore(n).clear(); });
                apps.forEach(function (a) { t.objectStore('apps').put(a); });
                versions.forEach(function (v) { t.objectStore('versions').put(v); });
                turns.forEach(function (tr) { t.objectStore('turns').put(tr); });
                t.objectStore('meta').put({ key: 'view', value: view });
                t.objectStore('meta').put({ key: 'params', value: params });
            });
        }
    };
})(window);
