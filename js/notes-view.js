/**
 * notes-view.js — 笔记本模块主协调器
 * 经典脚本，挂载：NC.view.notes
 * 依赖：core.js、ui.js、icons.js、schema-notes.js、notes-store.js、
 *       notes-editor.js、notes-render.js、notes-tree.js、notes-panels.js
 *
 * 边界：装配子模块、管理布局与导入导出，所有数据变更均经由 NC.store.notes。
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var view = NC.view = NC.view || {};

    var EDIT_COMMIT_DELAY = 400;
    var SIDE_KEY = 'ntools.notes.side';
    var MODE_KEY = 'ntools.notes.mode';

    var els = {};
    var store = null;
    var schema = null;
    var editorCtrl = null;
    var treeCtrl = null;
    var panelsCtrl = null;
    var unsubscribe = null;
    var commitTimer = null;
    var modeEnterTimer = null;
    var infoHideTimer = null;
    var renderTick = null;
    var bound = false;

    var state = {
        filter: '',
        mode: 'edit',          // 'edit' | 'read'
        infoOpen: false,
        sideOpen: false,
        sideCollapsed: false,
        trashView: false,
        collapsed: Object.create(null),
        tagFilter: '',
        applying: false,
        selfEdit: false,
        lastRenderedId: null,
        initialized: false,
        handlerHits: 0
    };

    /* ------------------------------------------------------------------ *
     * 基础工具
     * ------------------------------------------------------------------ */
    function $(id) { return document.getElementById(id); }

    function toast(message, type) {
        if (NC.ui && NC.ui.toast) NC.ui.toast(message, { type: type || 'info' });
    }

    function setHidden(node, hidden) {
        if (!node) return;
        if (hidden) node.setAttribute('hidden', '');
        else node.removeAttribute('hidden');
    }

    function fmtTime(ts) {
        if (!ts) return '—';
        var d = new Date(ts);
        var now = new Date();
        var pad = function (n) { return n < 10 ? '0' + n : String(n); };
        var hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
        if (d.toDateString() === now.toDateString()) return '今天 ' + hm;
        var yesterday = new Date(now.getTime() - 86400000);
        if (d.toDateString() === yesterday.toDateString()) return '昨天 ' + hm;
        return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
    }

    function fmtDate(ts) {
        if (!ts) return '—';
        var d = new Date(ts);
        var pad = function (n) { return n < 10 ? '0' + n : String(n); };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
            pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function isEditableElement(el) {
        if (!el) return false;
        if (el.isContentEditable) return true;
        return /^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName || '');
    }

    /* ------------------------------------------------------------------ *
     * 渲染与同步
     * ------------------------------------------------------------------ */
    function renderTree() {
        if (treeCtrl) treeCtrl.render();
    }

    function renderInfo() {
        if (panelsCtrl) panelsCtrl.renderInfo();
    }

    function renderMarkdownPreview() {
        if (!els.preview || !NC.notesRender) return;
        var note = store ? store.getActiveNote() : null;
        NC.notesRender.render(els.preview, note ? note.content : '', { store: store });
    }

    function syncModeSeg() {
        if (!els.modeSeg) return;
        var buttons = els.modeSeg.querySelectorAll('.nc-seg__btn');
        for (var i = 0; i < buttons.length; i += 1) {
            var active = buttons[i].getAttribute('data-mode') === state.mode;
            buttons[i].classList.toggle('is-active', active);
            buttons[i].setAttribute('aria-pressed', active ? 'true' : 'false');
        }
    }

    function applyMode() {
        var read = state.mode === 'read';
        setHidden(els.editor, read);
        setHidden(els.preview, !read);
        syncModeSeg();
        if (read) {
            renderMarkdownPreview();
        }
    }

    function syncFilterClear() {
        if (!els.filterClear) return;
        var has = !!(els.filter && String(els.filter.value || '').length);
        els.filterClear.hidden = !has;
    }

    function renderStatus() {
        var note = store ? store.getActiveNote() : null;
        var liveContent = (els.editor && note && state.mode !== 'read') ? els.editor.value : (note ? (note.content || '') : '');
        var chars = liveContent.length;
        var lines = liveContent ? liveContent.split(/\r\n|\r|\n/).length : 0;
        if (els.stats) {
            var charNode = els.stats.querySelector('[data-stat="chars"]');
            var lineNode = els.stats.querySelector('[data-stat="lines"]');
            if (charNode && lineNode) {
                charNode.textContent = chars + ' 字';
                lineNode.textContent = lines + ' 行';
            } else {
                els.stats.textContent = chars + ' 字　' + lines + ' 行';
            }
        }
        if (!els.save || !store) return;
        var info = store.saveState();
        els.save.classList.remove('is-error', 'is-pending');
        if (info.readOnly) {
            els.save.textContent = '只读镜像';
            els.save.classList.add('is-error');
        } else if (info.ok === false) {
            els.save.textContent = '保存失败，重试中…';
            els.save.classList.add('is-error');
        } else if (info.pending > 0) {
            els.save.textContent = '保存中…';
            els.save.classList.add('is-pending');
        } else {
            els.save.textContent = info.saveCount ? '已保存　' + fmtTime(info.lastSavedAt) : '已就绪';
        }
    }

    function renderActive(options) {
        var opts = options || {};
        var note = store.getActiveNote();
        var has = !!note;
        setHidden(els.empty, has);
        if (els.editor) els.editor.disabled = !has || store.isReadOnly();
        if (els.title) els.title.disabled = !has || store.isReadOnly();

        state.applying = true;
        var syncInputs = opts.syncEditor !== false;
        if (has && syncInputs) {
            if (els.title && els.title.value !== note.title) els.title.value = note.title;
            if (editorCtrl) editorCtrl.syncFromNote(note.id, note.content || '');
            else if (els.editor && els.editor.value !== (note.content || '')) els.editor.value = note.content || '';
        } else if (!has) {
            if (els.title) els.title.value = '';
            if (els.editor) els.editor.value = '';
        }
        state.applying = false;

        var changed = state.lastRenderedId !== (note ? note.id : null);
        state.lastRenderedId = note ? note.id : null;

        applyMode();
        if (!has && els.preview) els.preview.textContent = '';

        if (!opts.contentOnly || changed) {
            renderStatus();
            renderInfo();
        } else {
            renderStatus();
        }
    }

    /* ------------------------------------------------------------------ *
     * 交互与导航
     * ------------------------------------------------------------------ */
    function selectNote(id) {
        if (!store) return;
        commitNow();
        if (!store.setActive(id)) return;
        state.lastRenderedId = null;
        renderActive();
        if (state.mode === 'edit' && els.editor) els.editor.focus();
    }

    function scheduleCommit() {
        if (commitTimer) global.clearTimeout(commitTimer);
        commitTimer = global.setTimeout(function () {
            commitTimer = null;
            commitNow();
        }, EDIT_COMMIT_DELAY);
    }

    function commitNow() {
        if (commitTimer) { global.clearTimeout(commitTimer); commitTimer = null; }
        if (!store || state.applying) return;
        var id = store.getActiveId();
        if (!id) return;
        var note = store.getNote(id);
        if (!note) return;
        var content = els.editor ? els.editor.value : '';
        if (content === note.content) return;
        state.selfEdit = true;
        store.updateNote(id, { content: content });
        state.selfEdit = false;
        renderStatus();
        if (state.infoOpen) renderInfo();
    }

    function jumpToAnchor(anchorText) {
        if (!anchorText || !els.preview) return;
        if (state.mode !== 'read') {
            state.mode = 'read';
            applyMode();
        }
        var nodes = els.preview.querySelectorAll('h1, h2, h3, h4, h5, h6');
        for (var i = 0; i < nodes.length; i += 1) {
            if ((nodes[i].textContent || '').trim() === anchorText) {
                nodes[i].scrollIntoView({ block: 'start', behavior: 'smooth' });
                return;
            }
        }
    }

    function openWikiLink(title, anchorText) {
        var target = String(title || '').trim();
        if (!target) {
            if (anchorText) jumpToAnchor(anchorText);
            return;
        }
        var id = store.resolveTitle(target);
        if (!id) {
            var note = store.createNote({ title: target });
            if (!note) return;
            toast('已新建「' + note.title + '」', 'success');
            id = note.id;
        }
        selectNote(id);
        if (anchorText) {
            global.setTimeout(function () { jumpToAnchor(anchorText); }, 60);
        }
    }

    function jumpToHeading(head, index) {
        if (state.mode === 'edit' && editorCtrl && head && typeof head.line === 'number') {
            editorCtrl.jumpToLine(head.line);
            return;
        }
        if (state.mode !== 'read') {
            state.mode = 'read';
            applyMode();
        }
        var nodes = els.preview ? els.preview.querySelectorAll('h1, h2, h3, h4, h5, h6') : [];
        var idx = typeof index === 'number' ? index : (store.headings(store.getActiveId()) || []).indexOf(head);
        if (idx > -1 && nodes[idx]) {
            nodes[idx].scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
    }

    function canAnimateMode() {
        if (document.documentElement.getAttribute('data-lite') === 'true') return false;
        return !(NC.util && NC.util.prefersReducedMotion && NC.util.prefersReducedMotion());
    }

    function playModeEnter(prev, next) {
        if (!canAnimateMode() || !els.editor || !els.preview) return;
        var target = next === 'read' ? els.preview : els.editor;
        if (!target || target.hidden) return;
        var direction = prev === 'edit' && next === 'read' ? 'next' : 'prev';
        [els.editor, els.preview].forEach(function (node) {
            node.classList.remove('nc-view-enter', 'nc-view-enter--next', 'nc-view-enter--prev');
        });
        void target.offsetWidth;
        target.classList.add('nc-view-enter', 'nc-view-enter--' + direction);
        if (modeEnterTimer) global.clearTimeout(modeEnterTimer);
        modeEnterTimer = global.setTimeout(function () {
            modeEnterTimer = null;
            [els.editor, els.preview].forEach(function (node) {
                node.classList.remove('nc-view-enter', 'nc-view-enter--next', 'nc-view-enter--prev');
            });
        }, 260);
    }

    function toggleMode(force, options) {
        if (panelsCtrl) panelsCtrl.acHide();
        var prev = state.mode;
        state.mode = typeof force === 'string' ? force : (state.mode === 'read' ? 'edit' : 'read');
        if (state.mode === 'read') commitNow();
        try { NC.prefs.set(MODE_KEY, state.mode); } catch (err) { /* ignore */ }
        applyMode();
        var animate = !options || options.animate !== false;
        if (prev !== state.mode && animate) playModeEnter(prev, state.mode);
    }

    function isNarrowNotes() {
        return !!(global.matchMedia && global.matchMedia('(max-width: 1100px)').matches);
    }

    function readSideCollapsed() {
        return NC.prefs.get(SIDE_KEY, '0') === '1';
    }

    function saveSideCollapsed() {
        NC.prefs.set(SIDE_KEY, state.sideCollapsed ? '1' : '0');
    }

    function syncSideButton() {
        if (!els.sideOpen) return;
        var expanded = isNarrowNotes() ? state.sideOpen : !state.sideCollapsed;
        var label = expanded ? '收起笔记列表' : '打开笔记列表';
        els.sideOpen.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        els.sideOpen.setAttribute('aria-label', label);
        els.sideOpen.setAttribute('title', label);
    }

    function applySideState() {
        if (!els.shell) return;
        if (isNarrowNotes()) {
            els.shell.classList.remove('is-side-collapsed');
            els.shell.classList.toggle('is-side-open', state.sideOpen);
        } else {
            els.shell.classList.remove('is-side-open');
            state.sideOpen = false;
            els.shell.classList.toggle('is-side-collapsed', !!state.sideCollapsed);
        }
        syncSideButton();
    }

    function toggleSide(force) {
        if (!isNarrowNotes()) return;
        state.sideOpen = typeof force === 'boolean' ? force : !state.sideOpen;
        applySideState();
    }

    function onSideButton() {
        if (isNarrowNotes()) {
            toggleSide(!state.sideOpen);
            return;
        }
        state.sideCollapsed = !state.sideCollapsed;
        saveSideCollapsed();
        applySideState();
    }

    function toggleInfo(force) {
        var next = typeof force === 'boolean' ? force : !state.infoOpen;
        if (infoHideTimer) { global.clearTimeout(infoHideTimer); infoHideTimer = null; }
        state.infoOpen = next;
        if (els.shell) els.shell.classList.toggle('is-info-open', next);
        if (els.infoBtn) {
            els.infoBtn.classList.toggle('is-active', next);
            els.infoBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
        }
        if (!els.info) return;
        els.info.classList.remove('is-opening', 'is-closing');
        if (next) {
            setHidden(els.info, false);
            void els.info.offsetWidth;
            els.info.classList.add('is-opening');
            renderInfo();
            return;
        }
        if (els.info.hidden) return;
        var instant = document.documentElement.getAttribute('data-lite') === 'true' ||
            (NC.util && NC.util.prefersReducedMotion && NC.util.prefersReducedMotion());
        if (instant) {
            setHidden(els.info, true);
            return;
        }
        els.info.classList.add('is-closing');
        infoHideTimer = global.setTimeout(function () {
            infoHideTimer = null;
            els.info.classList.remove('is-closing', 'is-opening');
            if (!state.infoOpen) setHidden(els.info, true);
        }, 150);
    }

    function newNote(folderId) {
        if (store.isReadOnly()) { toast('当前为只读镜像，无法新建', 'warning'); return; }
        commitNow();
        var note = store.createNote({ title: '未命名笔记', folderId: folderId || null });
        if (!note) return;
        if (folderId) state.collapsed[folderId] = false;
        state.trashView = false;
        state.mode = 'edit';
        state.lastRenderedId = null;
        renderActive();
        renderTree();
        if (els.title) {
            els.title.focus();
            els.title.select();
        }
    }

    function removeActive() {
        var note = store.getActiveNote();
        if (!note) return;
        if (note.deletedAt) {
            NC.ui.confirm('彻底删除「' + note.title + '」？此操作不可恢复。', { confirmText: '彻底删除', danger: true })
                .then(function (ok) {
                    if (!ok) return;
                    if (editorCtrl) editorCtrl.dropHistory(note.id);
                    store.purgeNote(note.id);
                    toast('已彻底删除', 'success');
                });
            return;
        }
        store.deleteNote(note.id);
        toast('已移入回收站', 'success');
    }

    function handleImageFile(file) {
        if (!file || !store) return;
        var type = file.type || 'image/png';
        var ext = (type.split('/')[1] || 'png').toLowerCase().replace('jpeg', 'jpg');
        var stamp = new Date();
        var pad = function (n) { return n < 10 ? '0' + n : String(n); };
        var name = 'image-' + stamp.getFullYear() + pad(stamp.getMonth() + 1) + pad(stamp.getDate()) +
            '-' + pad(stamp.getHours()) + pad(stamp.getMinutes()) + pad(stamp.getSeconds()) + '.' + ext;
        var saved = store.addImage(file, name);
        if (!saved) return;
        if (editorCtrl) editorCtrl.insertText('![[' + saved + ']]', { forceHistory: true });
        toast('已插入图片 ' + saved, 'success');
        if (state.mode === 'read') { state.mode = 'edit'; applyMode(); }
    }

    /* ------------------------------------------------------------------ *
     * 菜单与导入导出
     * ------------------------------------------------------------------ */
    function openMoreMenu() {
        var note = store.getActiveNote();
        if (!note) return;
        var items = [];
        items.push({
            label: note.starred ? '取消星标' : '加星标',
            icon: 'star',
            onSelect: function () { store.updateNote(note.id, { starred: !note.starred }); }
        });
        items.push({
            label: '导出 .md',
            icon: 'download',
            onSelect: function () { exportNote(note); }
        });
        items.push({
            label: '复制标题链接',
            icon: 'link',
            onSelect: function () {
                var text = '[[' + note.title + ']]';
                NC.util.copyText(text).then(function (ok) {
                    toast(ok ? '已复制 ' + text : text, ok ? 'success' : 'info');
                });
            }
        });
        var folders = store.getFolders();
        if (folders.length && !note.deletedAt) {
            /* 解除原 6 个文件夹截断，支持移入所有文件夹 */
            folders.forEach(function (folder) {
                if (folder.id === note.folderId) return;
                items.push({
                    label: '移到「' + folder.name + '」',
                    icon: 'folder',
                    onSelect: function () { store.moveNote(note.id, folder.id); renderTree(); }
                });
            });
            if (note.folderId) {
                items.push({
                    label: '移出文件夹',
                    icon: 'folder',
                    onSelect: function () { store.moveNote(note.id, null); renderTree(); }
                });
            }
        }
        if (note.deletedAt) {
            items.push({
                label: '恢复',
                icon: 'rotate-ccw',
                onSelect: function () { store.restoreNote(note.id); toast('已恢复', 'success'); }
            });
            items.push({ label: '彻底删除', icon: 'trash', danger: true, onSelect: removeActive });
        } else {
            items.push({ label: '删除', icon: 'trash', danger: true, onSelect: removeActive });
        }
        NC.ui.openMenu(els.moreBtn, items);
    }

    function downloadBlob(blob, filename) {
        try {
            var url = URL.createObjectURL(blob);
            var link = document.createElement('a');
            link.href = url;
            link.download = filename;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            global.setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
            return true;
        } catch (err) {
            toast('下载失败：' + (err && err.message ? err.message : err), 'error');
            return false;
        }
    }

    function exportNote(note) {
        var blob = new Blob([note.content || ''], { type: 'text/markdown;charset=utf-8' });
        var filename = (note.title || 'note').replace(/[\\/:*?"<>|]/g, '_') + '.md';
        if (downloadBlob(blob, filename)) toast('已导出 .md', 'success');
    }

    function stampName(ext) {
        var d = new Date();
        var pad = function (n) { return n < 10 ? '0' + n : String(n); };
        return 'ntools-notes-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
            '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.' + ext;
    }

    function exportAllJson() {
        commitNow();
        return store.flush().then(function () {
            var bundle = store.exportBundle();
            var text = JSON.stringify(bundle, null, 2);
            downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), stampName('json'));
            toast('已导出 ' + bundle.notes.length + ' 篇笔记（JSON）', 'success');
        });
    }

    function exportAllZip() {
        if (!NC.zip) { toast('打包模块未加载', 'error'); return; }
        commitNow();
        return store.flush().then(function () {
            var bundle = store.exportBundle();
            var used = Object.create(null);
            var files = bundle.notes.map(function (note) {
                var base = (note.title || '未命名笔记').replace(/[\\/:*?"<>|]/g, '_');
                var name = base + '.md';
                var n = 2;
                while (used[name]) { name = base + '-' + n + '.md'; n += 1; }
                used[name] = 1;
                return { name: name, data: note.content || '' };
            });
            files.push({ name: '_ntools-notes.json', data: JSON.stringify(bundle, null, 2) });
            var db = NC.notesDb;
            var listFiles = (db && typeof db.getAllFiles === 'function') ? db.getAllFiles() : Promise.resolve([]);
            return listFiles.then(function (records) {
                var images = (records || []).filter(function (rec) { return rec && rec.blob && rec.name; });
                return Promise.all(images.map(function (rec) {
                    if (!rec.blob.arrayBuffer) return null;
                    return rec.blob.arrayBuffer().then(function (buffer) {
                        return { name: '图片/' + rec.name, data: new Uint8Array(buffer) };
                    }).catch(function () { return null; });
                })).then(function (pairs) {
                    var entries = files.concat(pairs.filter(Boolean));
                    var zipBlob = (typeof NC.zip.buildBlob === 'function')
                        ? NC.zip.buildBlob(entries)
                        : new Blob([NC.zip.build(entries)], { type: 'application/zip' });
                    downloadBlob(zipBlob, stampName('zip'));
                    toast('已导出 ' + bundle.notes.length + ' 篇' +
                        (pairs.length ? ' + ' + pairs.length + ' 张图片' : '') + '（ZIP）', 'success');
                });
            });
        });
    }

    function importJsonFile(file) {
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
            var raw = String(reader.result || '');
            var parsed = null;
            try {
                parsed = NC.schema.notes.parseImport(raw);
            } catch (err) {
                toast('导入失败：无法解析 JSON', 'error');
                return;
            }
            if (!parsed || !parsed.doc) {
                toast('导入失败：不是有效的笔记备份', 'error');
                return;
            }
            var incoming = parsed.doc.notes.length;
            var existing = store.quickSwitch('').length;
            NC.ui.confirm(
                '导入 ' + incoming + ' 篇笔记（当前 ' + existing + ' 篇）。\n' +
                '确定会替换当前全部笔记，替换前会自动快照，可用撤销恢复。',
                { confirmText: '替换导入', danger: true }
            ).then(function (ok) {
                if (!ok) return;
                store.importVault(raw, { mode: 'replace' }).then(function (res) {
                    if (res && res.ok) toast('已导入 ' + res.added + ' 篇', 'success');
                    else toast('导入未完成：' + ((res && res.reason) || '未知原因'), 'error');
                    state.trashView = false;
                    state.filter = '';
                    if (els.filter) els.filter.value = '';
                    syncFilterClear();
                    refresh();
                });
            });
        };
        reader.onerror = function () { toast('读取文件失败', 'error'); };
        reader.readAsText(file);
    }

    function openLocalTextFile(file) {
        if (!file) return;
        if (store.isReadOnly()) { toast('当前为只读镜像，无法新建', 'warning'); return; }
        if (file.size > 8 * 1024 * 1024) { toast('文件超过 8MB，请拆分后再导入', 'error'); return; }
        var reader = new FileReader();
        reader.onload = function () {
            var text = String(reader.result || '');
            var rawName = file.name || '未命名';
            var title = rawName.replace(/\.[^.]+$/, '') || rawName;
            var note = store.createNote({ title: title });
            if (!note) { toast('新建笔记失败（可能已达数量上限）', 'error'); return; }
            store.updateNote(note.id, { content: text });
            state.mode = 'edit';
            state.trashView = false;
            state.filter = '';
            if (els.filter) els.filter.value = '';
            syncFilterClear();
            selectNote(note.id);
            renderTree();
            toast('已从「' + rawName + '」新建笔记', 'success');
        };
        reader.onerror = function () { toast('读取文件失败', 'error'); };
        reader.readAsText(file, 'utf-8');
    }

    function openLibraryMenu() {
        var items = [
            { label: '导入笔记（JSON）…', icon: 'upload', onSelect: function () { if (els.importFile) els.importFile.click(); } },
            { label: '导出全部（JSON）', icon: 'download', onSelect: exportAllJson },
            { label: '导出全部（ZIP，含图片）', icon: 'download', onSelect: exportAllZip }
        ];
        /* 修复：直接从 store.listTrash() 读取回收站数量（quickSwitch 会过滤已删除笔记） */
        var trashed = typeof store.listTrash === 'function' ? store.listTrash() : [];
        var trashCount = trashed.length;
        if (trashCount) {
            items.push({
                label: '清空回收站（' + trashCount + '）',
                icon: 'trash',
                danger: true,
                onSelect: function () {
                    NC.ui.confirm('彻底删除回收站里的 ' + trashCount + ' 篇笔记？清空前的自动快照仍可恢复。',
                        { confirmText: '清空回收站', danger: true }).then(function (ok) {
                        if (!ok) return;
                        var removed = store.clearTrash();
                        state.trashView = false;
                        toast('已清空 ' + removed + ' 篇', 'success');
                        renderTree();
                    });
                }
            });
        }
        NC.ui.openMenu(els.dbBtn, items);
    }

    /* ------------------------------------------------------------------ *
     * 事件绑定
     * ------------------------------------------------------------------ */
    function bindEvents() {
        if (bound) return;
        bound = true;

        if (els.newBtn) els.newBtn.addEventListener('click', function () { newNote(); });
        if (els.dbBtn) els.dbBtn.addEventListener('click', openLibraryMenu);
        if (els.openFileBtn && els.openFile) {
            els.openFileBtn.addEventListener('click', function () { els.openFile.click(); });
            els.openFile.addEventListener('change', function () {
                var file = els.openFile.files && els.openFile.files[0];
                els.openFile.value = '';
                openLocalTextFile(file);
            });
        }
        if (els.importFile) {
            els.importFile.addEventListener('change', function () {
                var file = els.importFile.files && els.importFile.files[0];
                els.importFile.value = '';
                importJsonFile(file);
            });
        }

        if (els.filter) {
            var filterTimer = null;
            els.filter.addEventListener('input', function () {
                state.filter = String(els.filter.value || '').trim().toLowerCase();
                state.trashView = false;
                syncFilterClear();
                if (filterTimer) global.clearTimeout(filterTimer);
                filterTimer = global.setTimeout(function () {
                    filterTimer = null;
                    renderTree();
                }, 120);
            });
        }

        if (els.editor) {
            els.editor.addEventListener('click', function () { if (panelsCtrl) panelsCtrl.acUpdate(); });
            els.editor.addEventListener('blur', function () {
                commitNow();
                if (panelsCtrl) global.setTimeout(panelsCtrl.acHide, 120);
            });
            els.editor.addEventListener('scroll', function () {
                if (panelsCtrl) panelsCtrl.acPosition();
            });
        }

        if (els.title) {
            var commitTitle = function () {
                var id = store.getActiveId();
                if (!id) return;
                var value = String(els.title.value || '').trim();
                var note = store.getNote(id);
                if (!note || value === note.title) return;
                state.selfEdit = true;
                var res = store.renameNote(id, value);
                state.selfEdit = false;
                if (res && res.relinked) toast('已同步更新 ' + res.relinked + ' 处引用', 'success');
                renderTree();
            };
            els.title.addEventListener('keydown', function (event) {
                if (event.isComposing || event.keyCode === 229) return;
                if (event.key === 'Enter') {
                    event.preventDefault();
                    commitTitle();
                    if (els.editor) els.editor.focus();
                }
            });
            els.title.addEventListener('blur', commitTitle);
        }

        if (els.modeSeg) {
            els.modeSeg.addEventListener('click', function (event) {
                var btn = event.target && event.target.closest ? event.target.closest('.nc-seg__btn') : null;
                if (!btn) return;
                var mode = btn.getAttribute('data-mode');
                if (!mode || mode === state.mode) return;
                toggleMode(mode, { animate: event.detail !== 0 });
            });
        }

        if (els.filterClear) {
            els.filterClear.addEventListener('click', function () {
                if (els.filter) { els.filter.value = ''; els.filter.focus(); }
                state.filter = '';
                state.trashView = false;
                syncFilterClear();
                renderTree();
            });
        }

        if (els.emptyNew) els.emptyNew.addEventListener('click', function () { newNote(); });
        if (els.emptyPalette) els.emptyPalette.addEventListener('click', function () {
            if (panelsCtrl) panelsCtrl.paletteOpen();
        });

        NC.events.on(NC.eventNames.themeChanged, function () {
            if (state.infoOpen) renderInfo();
        });

        if (els.infoBtn) els.infoBtn.addEventListener('click', function () { toggleInfo(); });
        if (els.infoClose) els.infoClose.addEventListener('click', function () { toggleInfo(false); });
        if (els.moreBtn) els.moreBtn.addEventListener('click', openMoreMenu);
        if (els.sideOpen) els.sideOpen.addEventListener('click', onSideButton);
        if (els.sideClose) els.sideClose.addEventListener('click', function () { toggleSide(false); });
        if (els.scrim) els.scrim.addEventListener('click', function () { toggleSide(false); toggleInfo(false); });
        global.addEventListener('resize', function () { applySideState(); });

        if (els.preview) {
            els.preview.addEventListener('click', function (event) {
                var link = event.target && event.target.closest ? event.target.closest('[data-note]') : null;
                if (!link) return;
                event.preventDefault();
                openWikiLink(link.getAttribute('data-note'), link.getAttribute('data-anchor') || '');
            });
            els.preview.addEventListener('keydown', function (event) {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                var link = event.target && event.target.closest ? event.target.closest('[data-note]') : null;
                if (!link) return;
                event.preventDefault();
                openWikiLink(link.getAttribute('data-note'), link.getAttribute('data-anchor') || '');
            });
            if (NC.refs && typeof NC.refs.bind === 'function') {
                NC.refs.bind(els.preview, {
                    openNote: function (id) { if (id) selectNote(id); },
                    openTodo: function (id) { if (NC.refs.openTodo) NC.refs.openTodo(id); },
                    toggleTodo: function (id, checked) {
                        var todo = NC.store && NC.store.todo;
                        if (!todo) return;
                        var task = todo.getTask(id);
                        if (!task || !!task.completedAt === !!checked) return;
                        todo.toggleTask(id);
                        renderMarkdownPreview();
                    }
                });
            }
        }

        /* 作用域隔离的全局快捷键：不再劫持编辑器/输入框内的 Ctrl+Z / Ctrl+Y */
        document.addEventListener('keydown', function (event) {
            var page = document.getElementById('page-md');
            if (!page || page.hasAttribute('hidden')) return;
            if (event.isComposing || event.keyCode === 229) return;
            var meta = event.ctrlKey || event.metaKey;
            if (!meta) return;
            var key = event.key ? event.key.toLowerCase() : '';
            var target = event.target;

            if (key === 'o' && !event.shiftKey) {
                event.preventDefault();
                if (panelsCtrl) panelsCtrl.paletteOpen();
            } else if (key === 'f' && event.shiftKey) {
                event.preventDefault();
                if (els.filter) { els.filter.focus(); els.filter.select(); }
            } else if (key === 'n' && !event.shiftKey) {
                event.preventDefault();
                newNote();
            } else if (key === 'e' && !event.shiftKey) {
                event.preventDefault();
                toggleMode(undefined, { animate: false });
            } else if (key === 's' && !event.shiftKey) {
                event.preventDefault();
                commitNow();
                store.flush();
                toast('已保存', 'success');
            } else if (key === 'z' || key === 'y') {
                /* 焦点在编辑框或其他输入控件内时不触发 store.undo/redo */
                if (target === els.editor || isEditableElement(target)) return;
                if (key === 'z' && !event.shiftKey) {
                    event.preventDefault();
                    var label = store.undo();
                    if (label) toast('已撤销：' + label);
                } else if ((key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)) {
                    event.preventDefault();
                    var redoLabel = store.redo();
                    if (redoLabel) toast('已重做：' + redoLabel);
                }
            }
        });

        NC.events.on(NC.eventNames.notesReadonly, function (payload) {
            toast(payload.message || '已进入只读模式', 'warning');
            renderActive();
            renderStatus();
        });
        NC.events.on(NC.eventNames.notesError, function (payload) {
            toast(payload.message || '笔记操作失败', 'error');
            renderStatus();
        });
        NC.events.on(NC.eventNames.notesSavesate, function () { renderStatus(); });
    }

    function cacheEls() {
        els.shell = $('notes-shell');
        els.tree = $('notes-tree');
        els.filter = $('notes-filter');
        els.newBtn = $('notes-new-btn');
        els.title = $('notes-title');
        els.body = $('notes-body');
        els.editor = $('notes-editor');
        els.preview = $('notes-preview');
        els.empty = $('notes-empty');
        els.stats = $('notes-stats');
        els.save = $('notes-save');
        els.modeSeg = $('notes-mode-seg');
        els.filterClear = $('notes-filter-clear');
        els.emptyNew = $('notes-empty-new');
        els.emptyPalette = $('notes-empty-palette');
        els.infoBtn = $('notes-info-btn');
        els.infoClose = $('notes-info-close');
        els.moreBtn = $('notes-more-btn');
        els.info = $('notes-info');
        els.infoBody = $('notes-info-body');
        els.sideOpen = $('notes-side-open');
        els.sideClose = $('notes-side-close');
        els.scrim = $('notes-scrim');
        els.moduleNote = $('notes-module-note');
        els.dbBtn = $('notes-db-btn');
        els.importFile = $('notes-import-file');
        els.openFileBtn = $('notes-open-file-btn');
        els.openFile = $('notes-open-file');
        els.palette = $('notes-palette');
        els.paletteInput = $('notes-palette-input');
        els.paletteList = $('notes-palette-list');
    }

    function scheduleRender(payload) {
        if (renderTick) return;
        renderTick = global.requestAnimationFrame(function () {
            renderTick = null;
            renderTree();
            if (payload && payload.reason === 'read-only') renderActive();
            else renderStatus();
        });
    }

    /* ------------------------------------------------------------------ *
     * 初始化与对外 API
     * ------------------------------------------------------------------ */
    function init() {
        if (state.initialized) return NC.view.notes;
        cacheEls();
        state.sideCollapsed = readSideCollapsed();
        try {
            var prefMode = NC.prefs.get(MODE_KEY, '');
            if (prefMode === 'read' || prefMode === 'edit') state.mode = prefMode;
        } catch (err) { /* ignore */ }

        store = NC.store && NC.store.notes;
        schema = NC.schema && NC.schema.notes;
        if (!store || !schema) {
            if (els.moduleNote) {
                els.moduleNote.hidden = false;
                els.moduleNote.textContent = '笔记模块未加载（js/notes-store.js），界面已就绪。';
            }
            return null;
        }

        /* 实例化子模块 */
        var sharedCtx = {
            els: els,
            state: state,
            store: store,
            schema: schema,
            toast: toast,
            fmtTime: fmtTime,
            fmtDate: fmtDate,
            selectNote: selectNote,
            toggleSide: toggleSide,
            renderActive: renderActive,
            newNoteInFolder: function (folderId) { newNote(folderId); },
            openWikiLink: openWikiLink,
            jumpToHeading: jumpToHeading,
            getEditorCtrl: function () { return editorCtrl; },
            onEditorManualChange: function () {
                scheduleCommit();
                renderStatus();
            }
        };

        if (NC.notesTree && typeof NC.notesTree.create === 'function') {
            treeCtrl = NC.notesTree.create(sharedCtx);
        }
        if (NC.notesPanels && typeof NC.notesPanels.create === 'function') {
            panelsCtrl = NC.notesPanels.create(sharedCtx);
        }
        if (NC.notesEditor && typeof NC.notesEditor.create === 'function') {
            editorCtrl = NC.notesEditor.create({
                textarea: els.editor,
                getNoteId: function () { return store ? store.getActiveId() : null; },
                isReadOnly: function () { return !!(store && store.isReadOnly()); },
                onKeyBefore: function (event) {
                    return panelsCtrl ? panelsCtrl.acKey(event) : false;
                },
                onEscape: function () {
                    if (panelsCtrl) panelsCtrl.acHide();
                },
                onImageFile: handleImageFile,
                onChange: function (_text, meta) {
                    if (state.applying) return;
                    if (state.mode === 'read') { state.mode = 'edit'; applyMode(); }
                    scheduleCommit();
                    renderStatus();
                    if (!meta || !meta.composing) {
                        if (panelsCtrl) panelsCtrl.acUpdate();
                    }
                }
            });
        }

        if (unsubscribe) unsubscribe();
        unsubscribe = store.subscribe(function (payload) {
            state.handlerHits += 1;
            if (treeCtrl) treeCtrl.invalidateSearchCache();
            var activeId = store.getActiveId();
            var wholeList = payload && (payload.reason === 'active' || payload.reason === 'init' ||
                payload.reason === 'migrate' || payload.reason === 'vault:import' || payload.reason === 'reset');
            var touchesActive = payload && payload.id && payload.id === activeId;
            var selfDriven = state.selfEdit === true;
            if (wholeList || touchesActive) {
                renderActive({ syncEditor: !selfDriven });
            } else {
                renderStatus();
            }
            scheduleRender(payload);
        });

        bindEvents();
        applySideState();
        state.initialized = true;

        store.init().then(function () {
            var activeId = store.getActiveId();
            if (!activeId) {
                var first = store.quickSwitch('');
                if (first.length) store.setActive(first[0].id);
            }
            state.lastRenderedId = null;
            renderTree();
            renderActive();
            if (els.tree && !store.quickSwitch('').length) newNote();
        }).catch(function (err) {
            toast('笔记库加载失败：' + (err && err.message ? err.message : err), 'error');
        });
        return NC.view.notes;
    }

    function refresh() {
        renderTree();
        renderActive();
    }

    function focusNote(id) {
        if (!id || !store) return;
        selectNote(id);
    }

    view.notes = {
        init: init,
        refresh: refresh,
        focusNote: focusNote,
        toggleMode: toggleMode,
        newNote: newNote,
        getMode: function () { return state.mode; },
        isReady: function () { return !!state.initialized; },
        diagnostics: function () {
            return {
                handlerHits: state.handlerHits || 0,
                mode: state.mode,
                lastRenderedId: state.lastRenderedId,
                applying: state.applying,
                canUndo: editorCtrl ? editorCtrl.canUndo() : false,
                canRedo: editorCtrl ? editorCtrl.canRedo() : false,
                listeners: store && store.listenerCount ? store.listenerCount() : -1
            };
        }
    };
})(window);
