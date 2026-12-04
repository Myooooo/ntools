/**
 * chat-db.js — nChat IndexedDB 持久层（复用 NC.idb）
 * 挂载：NC.chatDb
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var NS_KEY = 'nchat-db-namespace.v1';
    var DB_PREFIX = 'ntools-chat-';
    var namespace = null;

    function readNamespace() {
        if (namespace) return namespace;
        var value = '';
        try { value = global.localStorage.getItem(NS_KEY) || ''; } catch (err) { value = ''; }
        if (!/^[A-Za-z0-9_-]{6,64}$/.test(value)) {
            value = 'ns-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
            try { global.localStorage.setItem(NS_KEY, value); } catch (err) { /* ignore */ }
        }
        namespace = value;
        return namespace;
    }

    var db = NC.idb.create({
        name: function () { return DB_PREFIX + readNamespace(); },
        version: 1,
        stores: { sessions: 'id', meta: 'key', files: 'id' }
    });

    NC.chatDb = {
        open: db.open,
        isOpen: db.isOpen,
        namespace: readNamespace,
        reset: db.reset,
        setDegradedHandler: db.setDegradedHandler,
        getAllSessions: function () { return db.getAll('sessions'); },
        putSession: function (s) { return db.put('sessions', s); },
        putSessions: function (list) { return db.putMany('sessions', list); },
        replaceAllSessions: function (list) {
            return db.tx('sessions', true, function (st) {
                st.clear();
                (list || []).forEach(function (s) { if (s && s.id) st.put(s); });
            });
        },
        deleteSession: function (id) { return db.del('sessions', id); },
        deleteSessions: function (ids) { return db.delMany('sessions', ids); },
        getMeta: db.getMeta,
        setMeta: db.setMeta,
        putFile: function (id, blob, meta) {
            return db.put('files', {
                id: id,
                blob: blob,
                name: (meta && meta.name) || '',
                type: (meta && meta.type) || (blob && blob.type) || '',
                size: (meta && meta.size) || (blob && blob.size) || 0
            });
        },
        getFile: function (id) { return db.get('files', id); },
        clearAll: function () { return db.clearAll(['sessions', 'meta', 'files']); }
    };
})(window);
