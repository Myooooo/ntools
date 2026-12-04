/**
 * notes-tree.js — 笔记本左侧目录树（文件夹 / 笔记 / 标签 / 搜索 / 回收站）
 * 经典脚本，挂载：NC.notesTree
 *
 * 特性：
 *  - 渲染时保留 scrollTop
 *  - 回收站视图含「返回全部笔记」「清空回收站」与单篇恢复/彻底删除菜单
 *  - 排序方式切换（最近更新 / 创建时间 / 标题），持久化到 NC.prefs
 *  - 拖拽笔记到文件夹或「全部笔记」分组标题实现快速归类/移出
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var TREE_LIMIT = 300;
    var SORT_KEY = 'ntools.notes.sort';
    var SORT_LABELS = {
        updated: '最近更新',
        created: '创建时间',
        title: '标题排序'
    };

    function create(ctx) {
        var util = NC.util;
        var inlineInput = null;
        var draggingNoteId = null;
        var searchCache = { query: '', at: 0, results: [] };
        var sortMode = 'updated';
        try {
            var savedSort = NC.prefs && NC.prefs.get(SORT_KEY, 'updated');
            if (savedSort === 'updated' || savedSort === 'created' || savedSort === 'title') {
                sortMode = savedSort;
            }
        } catch (err) { /* ignore */ }

        function icon(name, size) {
            if (NC.icons && NC.icons.el) return NC.icons.el(name, size || 15);
            return document.createElement('span');
        }

        function sortNotes(list) {
            return list.slice().sort(function (a, b) {
                if (sortMode === 'created') {
                    return (b.createdAt || 0) - (a.createdAt || 0);
                }
                if (sortMode === 'title') {
                    return String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN');
                }
                return (b.updatedAt || 0) - (a.updatedAt || 0);
            });
        }

        function openSortMenu(anchor) {
            var options = ['updated', 'created', 'title'].map(function (key) {
                return {
                    label: SORT_LABELS[key],
                    icon: sortMode === key ? 'check' : 'arrow-up-down',
                    onSelect: function () {
                        sortMode = key;
                        try { NC.prefs.set(SORT_KEY, key); } catch (err) { /* ignore */ }
                        render();
                    }
                };
            });
            NC.ui.openMenu(anchor, options);
        }

        function storageSearch(query) {
            var now = Date.now();
            if (searchCache.query === query && now - searchCache.at < 800) return searchCache.results;
            var results = ctx.store.search(query);
            searchCache = { query: query, at: now, results: results };
            return results;
        }

        function invalidateSearchCache() {
            searchCache = { query: '', at: 0, results: [] };
        }

        function groupTitle(text, count, extraEl) {
            var head = document.createElement('div');
            head.className = 'notes-group';
            head.appendChild(util.e('span', { class: 'notes-group__label', text: text }));
            if (extraEl) head.appendChild(extraEl);
            if (count != null) {
                head.appendChild(util.e('span', { class: 'notes-group__count', text: String(count) }));
            }
            return head;
        }

        function bindDropTarget(el, targetFolderId, targetLabel) {
            el.addEventListener('dragover', function (event) {
                if (!draggingNoteId || ctx.store.isReadOnly()) return;
                event.preventDefault();
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                el.classList.add('is-drop-target');
            });
            el.addEventListener('dragleave', function () {
                el.classList.remove('is-drop-target');
            });
            el.addEventListener('drop', function (event) {
                el.classList.remove('is-drop-target');
                if (!draggingNoteId || ctx.store.isReadOnly()) return;
                event.preventDefault();
                var noteId = draggingNoteId;
                draggingNoteId = null;
                var note = ctx.store.getNote(noteId);
                if (!note || note.deletedAt) return;
                var currentFolder = note.folderId || null;
                var nextFolder = targetFolderId || null;
                if (currentFolder === nextFolder) return;
                ctx.store.moveNote(noteId, nextFolder);
                if (nextFolder) ctx.state.collapsed[nextFolder] = false;
                ctx.toast(nextFolder ? ('已移入「' + targetLabel + '」') : '已移出文件夹', 'success');
                render();
            });
        }

        function closeInlineInput() {
            if (inlineInput && inlineInput.wrap && inlineInput.wrap.parentNode) {
                inlineInput.wrap.parentNode.removeChild(inlineInput.wrap);
            }
            inlineInput = null;
        }

        function openInlineInput(options) {
            closeInlineInput();
            var opts = options || {};
            var wrap = document.createElement('div');
            wrap.className = 'notes-row notes-row--inline';
            var input = document.createElement('input');
            input.type = 'text';
            input.className = 'notes-inline-input';
            input.placeholder = opts.placeholder || '';
            input.value = opts.value || '';
            input.maxLength = 60;
            wrap.appendChild(input);
            if (opts.after && opts.after.parentNode) {
                opts.after.parentNode.insertBefore(wrap, opts.after.nextSibling);
            } else if (ctx.els.tree) {
                ctx.els.tree.appendChild(wrap);
            }
            inlineInput = { wrap: wrap, input: input };
            var done = false;
            var finish = function (commit) {
                if (done) return;
                done = true;
                var value = String(input.value || '').trim();
                closeInlineInput();
                if (commit && value) opts.onCommit(value);
            };
            input.addEventListener('keydown', function (event) {
                if (event.key === 'Enter') { event.preventDefault(); finish(true); }
                else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
            });
            input.addEventListener('blur', function () { finish(true); });
            input.focus();
            input.select();
            return wrap;
        }

        function startRowRename(rowEl, note) {
            var label = rowEl.querySelector('.notes-row__label');
            if (!label || rowEl.querySelector('.notes-inline-input')) return;
            var input = document.createElement('input');
            input.type = 'text';
            input.className = 'notes-inline-input';
            input.value = note.title || '';
            input.maxLength = 200;
            label.textContent = '';
            label.appendChild(input);
            var done = false;
            var finish = function (commit) {
                if (done) return;
                done = true;
                var value = String(input.value || '').trim();
                if (commit && value && value !== note.title) {
                    ctx.state.selfEdit = true;
                    var res = ctx.store.renameNote(note.id, value);
                    ctx.state.selfEdit = false;
                    if (res && res.relinked) ctx.toast('已同步更新 ' + res.relinked + ' 处引用', 'success');
                }
                render();
                ctx.renderActive({ syncEditor: false });
            };
            input.addEventListener('click', function (event) { event.stopPropagation(); });
            input.addEventListener('keydown', function (event) {
                if (event.key === 'Enter') { event.preventDefault(); finish(true); }
                else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
            });
            input.addEventListener('blur', function () { finish(true); });
            input.focus();
            input.select();
        }

        function openNoteMenu(note, anchor) {
            var rowEl = anchor && anchor.closest ? anchor.closest('.notes-row') : null;
            if (note.deletedAt) {
                NC.ui.openMenu(anchor, [
                    {
                        label: '恢复笔记',
                        icon: 'rotate-ccw',
                        onSelect: function () {
                            ctx.store.restoreNote(note.id);
                            ctx.toast('已恢复「' + (note.title || '未命名笔记') + '」', 'success');
                            render();
                        }
                    },
                    {
                        label: '彻底删除',
                        icon: 'trash',
                        danger: true,
                        onSelect: function () {
                            NC.ui.confirm('彻底删除「' + (note.title || '未命名笔记') + '」？此操作不可恢复。', {
                                confirmText: '彻底删除',
                                danger: true
                            }).then(function (ok) {
                                if (!ok) return;
                                ctx.store.purgeNote(note.id);
                                ctx.toast('已彻底删除', 'success');
                                render();
                            });
                        }
                    }
                ]);
                return;
            }
            NC.ui.openMenu(anchor, [
                {
                    label: '重命名',
                    icon: 'edit',
                    onSelect: function () { if (rowEl) startRowRename(rowEl, note); }
                },
                {
                    label: note.starred ? '取消星标' : '加星标',
                    icon: 'star',
                    onSelect: function () {
                        ctx.store.updateNote(note.id, { starred: !note.starred });
                        render();
                    }
                },
                {
                    label: '删除',
                    icon: 'trash',
                    danger: true,
                    onSelect: function () {
                        ctx.store.deleteNote(note.id);
                        ctx.toast('已移入回收站', 'success');
                        render();
                    }
                }
            ]);
        }

        function noteRow(note) {
            var row = document.createElement('button');
            row.type = 'button';
            row.className = 'notes-row' + (note.deletedAt ? ' notes-row--trashed' : '');
            row.setAttribute('role', 'treeitem');
            row.setAttribute('data-note-id', note.id);
            if (note.id === ctx.store.getActiveId()) {
                row.classList.add('is-active');
                row.setAttribute('aria-selected', 'true');
            }

            if (!note.deletedAt && !ctx.store.isReadOnly()) {
                row.draggable = true;
                row.addEventListener('dragstart', function (event) {
                    draggingNoteId = note.id;
                    row.classList.add('is-dragging');
                    if (event.dataTransfer) {
                        event.dataTransfer.effectAllowed = 'move';
                        try { event.dataTransfer.setData('text/plain', note.id); } catch (err) { /* ignore */ }
                    }
                });
                row.addEventListener('dragend', function () {
                    draggingNoteId = null;
                    row.classList.remove('is-dragging');
                    var drops = ctx.els.tree ? ctx.els.tree.querySelectorAll('.is-drop-target') : [];
                    for (var i = 0; i < drops.length; i += 1) drops[i].classList.remove('is-drop-target');
                });
            }

            if (note.starred && !note.deletedAt) {
                var star = document.createElement('span');
                star.className = 'notes-row__star';
                star.appendChild(icon('star', 14));
                row.appendChild(star);
            }
            var label = document.createElement('span');
            label.className = 'notes-row__label';
            label.textContent = note.title || '未命名笔记';
            row.appendChild(label);
            var meta = document.createElement('span');
            meta.className = 'notes-row__meta';
            meta.textContent = note.deletedAt
                ? ctx.fmtTime(note.deletedAt)
                : ctx.fmtTime(sortMode === 'created' ? note.createdAt : note.updatedAt);
            row.appendChild(meta);

            var more = document.createElement('button');
            more.type = 'button';
            more.className = 'notes-row__more';
            more.setAttribute('aria-label', '笔记操作：' + (note.title || '未命名笔记'));
            more.appendChild(icon('more', 14));
            more.addEventListener('click', function (event) {
                event.stopPropagation();
                openNoteMenu(note, more);
            });
            row.appendChild(more);

            row.addEventListener('click', function () {
                ctx.selectNote(note.id);
                if (ctx.state.sideOpen) ctx.toggleSide(false);
            });
            return row;
        }

        function searchRow(item) {
            var row = document.createElement('button');
            row.type = 'button';
            row.className = 'notes-row notes-row--result';
            row.setAttribute('data-note-id', item.id);
            if (item.id === ctx.store.getActiveId()) row.classList.add('is-active');
            var label = document.createElement('span');
            label.className = 'notes-row__label';
            label.textContent = item.title || '未命名笔记';
            row.appendChild(label);
            if (item.snippet) {
                var snippet = document.createElement('span');
                snippet.className = 'notes-row__snippet';
                var text = item.snippet;
                var at = text.toLowerCase().indexOf(String(ctx.state.filter || '').toLowerCase());
                if (at > -1 && ctx.state.filter) {
                    snippet.appendChild(document.createTextNode(text.slice(0, at)));
                    var mark = document.createElement('mark');
                    mark.textContent = text.slice(at, at + ctx.state.filter.length);
                    snippet.appendChild(mark);
                    snippet.appendChild(document.createTextNode(text.slice(at + ctx.state.filter.length)));
                } else {
                    snippet.textContent = text;
                }
                row.appendChild(snippet);
            }
            row.addEventListener('click', function () {
                ctx.selectNote(item.id);
                if (ctx.state.sideOpen) ctx.toggleSide(false);
            });
            return row;
        }

        function openFolderMenu(folder, anchor) {
            NC.ui.openMenu(anchor, [
                {
                    label: '在此新建笔记',
                    icon: 'plus',
                    onSelect: function () {
                        ctx.newNoteInFolder(folder.id);
                    }
                },
                {
                    label: '重命名',
                    icon: 'edit',
                    onSelect: function () {
                        openInlineInput({
                            value: folder.name,
                            placeholder: '文件夹名称',
                            onCommit: function (value) {
                                ctx.store.renameFolder(folder.id, value);
                                render();
                            }
                        });
                    }
                },
                {
                    label: '删除文件夹',
                    icon: 'trash',
                    danger: true,
                    onSelect: function () {
                        var count = 0;
                        var allItems = ctx.store.listSummaries ? ctx.store.listSummaries() : ctx.store.quickSwitch('');
                        allItems.forEach(function (item) {
                            var note = ctx.store.getNote(item.id);
                            if (note && note.folderId === folder.id) count += 1;
                        });
                        NC.ui.confirm(
                            '删除文件夹「' + folder.name + '」？里面的 ' + count + ' 篇笔记会移到未分组，不会被删除。',
                            { confirmText: '删除文件夹', danger: true }
                        ).then(function (ok) {
                            if (!ok) return;
                            ctx.store.deleteFolder(folder.id);
                            render();
                        });
                    }
                }
            ]);
        }

        function folderRow(folder, count) {
            var row = document.createElement('button');
            row.type = 'button';
            row.className = 'notes-row notes-row--folder';
            row.setAttribute('data-folder-id', folder.id);
            row.setAttribute('aria-expanded', ctx.state.collapsed[folder.id] ? 'false' : 'true');
            var chev = document.createElement('span');
            chev.className = 'notes-row__chev';
            chev.appendChild(icon(ctx.state.collapsed[folder.id] ? 'chevron-right' : 'chevron-down', 13));
            row.appendChild(chev);
            var label = document.createElement('span');
            label.className = 'notes-row__label';
            label.textContent = folder.name;
            row.appendChild(label);
            var meta = document.createElement('span');
            meta.className = 'notes-row__meta';
            meta.textContent = String(count);
            row.appendChild(meta);
            row.addEventListener('click', function () {
                ctx.state.collapsed[folder.id] = !ctx.state.collapsed[folder.id];
                render();
            });

            var more = document.createElement('button');
            more.type = 'button';
            more.className = 'notes-row__more';
            more.setAttribute('aria-label', '文件夹操作');
            more.appendChild(icon('more', 13));
            more.addEventListener('click', function (event) {
                event.stopPropagation();
                openFolderMenu(folder, more);
            });
            row.appendChild(more);

            bindDropTarget(row, folder.id, folder.name);
            return row;
        }

        function render() {
            var tree = ctx.els.tree;
            if (!tree) return;
            var prevScrollTop = tree.scrollTop;
            tree.textContent = '';

            if (ctx.state.filter) {
                var results = storageSearch(ctx.state.filter);
                tree.appendChild(groupTitle('搜索结果', results.length));
                if (!results.length) {
                    var noResult = document.createElement('div');
                    noResult.className = 'notes-tree__empty';
                    noResult.textContent = '没有匹配「' + ctx.state.filter + '」的笔记';
                    tree.appendChild(noResult);
                    return;
                }
                results.forEach(function (item) { tree.appendChild(searchRow(item)); });
                tree.scrollTop = prevScrollTop;
                return;
            }

            var all = ctx.store.listSummaries ? ctx.store.listSummaries() : ctx.store.quickSwitch('');
            var live = [];
            var trashed = typeof ctx.store.listTrash === 'function' ? ctx.store.listTrash() : [];
            var allowed = ctx.state.tagFilter ? new Set(ctx.store.notesWithTag(ctx.state.tagFilter)) : null;
            all.forEach(function (item) {
                var note = ctx.store.getNote(item.id);
                if (!note || note.deletedAt) return;
                if (!allowed || allowed.has(note.id)) live.push(note);
            });

            if (ctx.state.trashView) {
                var backBtn = document.createElement('button');
                backBtn.type = 'button';
                backBtn.className = 'notes-row notes-row--back';
                backBtn.appendChild(icon('arrow-left', 13));
                var backLabel = document.createElement('span');
                backLabel.className = 'notes-row__label';
                backLabel.textContent = '返回全部笔记';
                backBtn.appendChild(backLabel);
                backBtn.addEventListener('click', function () {
                    ctx.state.trashView = false;
                    render();
                });
                tree.appendChild(backBtn);

                var trashHead = document.createElement('div');
                trashHead.className = 'notes-group notes-group--trash';
                trashHead.appendChild(util.e('span', { class: 'notes-group__label', text: '回收站' }));
                trashHead.appendChild(util.e('span', { class: 'notes-group__count', text: String(trashed.length) }));
                tree.appendChild(trashHead);

                if (trashed.length) {
                    var clearBtn = document.createElement('button');
                    clearBtn.type = 'button';
                    clearBtn.className = 'notes-row notes-row--danger';
                    clearBtn.appendChild(icon('trash', 13));
                    var clearLabel = document.createElement('span');
                    clearLabel.className = 'notes-row__label';
                    clearLabel.textContent = '清空回收站';
                    clearBtn.appendChild(clearLabel);
                    clearBtn.addEventListener('click', function () {
                        NC.ui.confirm('彻底删除回收站里的 ' + trashed.length + ' 篇笔记？清空前的自动快照仍可恢复。', {
                            confirmText: '清空回收站',
                            danger: true
                        }).then(function (ok) {
                            if (!ok) return;
                            var removed = ctx.store.clearTrash();
                            ctx.toast('已清空 ' + removed + ' 篇', 'success');
                            ctx.state.trashView = false;
                            render();
                        });
                    });
                    tree.appendChild(clearBtn);
                }

                if (!trashed.length) {
                    var emptyTrash = document.createElement('div');
                    emptyTrash.className = 'notes-tree__empty';
                    emptyTrash.textContent = '回收站是空的';
                    tree.appendChild(emptyTrash);
                    return;
                }
                trashed.slice(0, TREE_LIMIT).forEach(function (note) { tree.appendChild(noteRow(note)); });
                tree.scrollTop = prevScrollTop;
                return;
            }

            if (ctx.state.tagFilter) {
                var chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'notes-row notes-row--filter';
                chip.appendChild(icon('tag', 13));
                var chipLabel = document.createElement('span');
                chipLabel.className = 'notes-row__label';
                chipLabel.textContent = '#' + ctx.state.tagFilter;
                chip.appendChild(chipLabel);
                var clear = document.createElement('span');
                clear.className = 'notes-row__meta';
                clear.textContent = '清除';
                chip.appendChild(clear);
                chip.addEventListener('click', function () {
                    ctx.state.tagFilter = '';
                    render();
                });
                tree.appendChild(chip);
            }

            live = sortNotes(live);

            var starred = [];
            var loose = [];
            var byFolder = Object.create(null);
            live.forEach(function (note) {
                if (note.starred) starred.push(note);
                if (note.folderId) (byFolder[note.folderId] = byFolder[note.folderId] || []).push(note);
                else loose.push(note);
            });

            if (starred.length) {
                tree.appendChild(groupTitle('星标', starred.length));
                starred.slice(0, 50).forEach(function (note) { tree.appendChild(noteRow(note)); });
            }

            var sortBtn = document.createElement('button');
            sortBtn.type = 'button';
            sortBtn.className = 'notes-group__sort';
            sortBtn.title = '排序方式：' + (SORT_LABELS[sortMode] || '最近更新');
            sortBtn.setAttribute('aria-label', '切换笔记排序方式');
            sortBtn.textContent = SORT_LABELS[sortMode] || '最近更新';
            sortBtn.addEventListener('click', function (event) {
                event.stopPropagation();
                openSortMenu(sortBtn);
            });
            var allGroup = groupTitle('全部笔记', live.length, sortBtn);
            bindDropTarget(allGroup, null, '未分组');
            tree.appendChild(allGroup);

            loose.slice(0, TREE_LIMIT).forEach(function (note) { tree.appendChild(noteRow(note)); });
            if (live.length > TREE_LIMIT) {
                var moreHint = document.createElement('div');
                moreHint.className = 'notes-tree__empty';
                moreHint.textContent = '仅显示前 ' + TREE_LIMIT + ' 篇，可用上方搜索框筛选';
                tree.appendChild(moreHint);
            }

            var folders = ctx.store.getFolders();
            tree.appendChild(groupTitle('文件夹', folders.length));
            folders.forEach(function (folder) {
                var list = byFolder[folder.id] || [];
                tree.appendChild(folderRow(folder, list.length));
                if (!ctx.state.collapsed[folder.id]) {
                    list.slice(0, TREE_LIMIT).forEach(function (note) { tree.appendChild(noteRow(note)); });
                }
            });

            var addFolder = document.createElement('button');
            addFolder.type = 'button';
            addFolder.className = 'notes-row notes-row--add';
            addFolder.appendChild(icon('plus', 12));
            var addLabel = document.createElement('span');
            addLabel.className = 'notes-row__label';
            addLabel.textContent = '新建文件夹';
            addFolder.appendChild(addLabel);
            addFolder.addEventListener('click', function () {
                openInlineInput({
                    placeholder: '文件夹名称，回车创建',
                    after: addFolder,
                    onCommit: function (value) {
                        var folder = ctx.store.createFolder(value);
                        if (folder) render();
                    }
                });
            });
            tree.appendChild(addFolder);

            var tags = ctx.store.tags();
            if (tags.length) {
                tree.appendChild(groupTitle('标签', tags.length));
                tags.slice(0, 30).forEach(function (tag) {
                    var row = document.createElement('button');
                    row.type = 'button';
                    row.className = 'notes-row notes-row--tag' + (ctx.state.tagFilter === tag.key ? ' is-active' : '');
                    row.appendChild(icon('tag', 12));
                    var label = document.createElement('span');
                    label.className = 'notes-row__label';
                    label.textContent = tag.tag;
                    row.appendChild(label);
                    var meta = document.createElement('span');
                    meta.className = 'notes-row__meta';
                    meta.textContent = String(tag.count);
                    row.appendChild(meta);
                    row.addEventListener('click', function () {
                        ctx.state.tagFilter = ctx.state.tagFilter === tag.key ? '' : tag.key;
                        ctx.state.trashView = false;
                        render();
                    });
                    tree.appendChild(row);
                });
            }

            if (trashed.length) {
                var trashRow = document.createElement('button');
                trashRow.type = 'button';
                trashRow.className = 'notes-row notes-row--trash';
                trashRow.appendChild(icon('trash', 13));
                var trashLabel = document.createElement('span');
                trashLabel.className = 'notes-row__label';
                trashLabel.textContent = '回收站';
                trashRow.appendChild(trashLabel);
                var trashMeta = document.createElement('span');
                trashMeta.className = 'notes-row__meta';
                trashMeta.textContent = String(trashed.length);
                trashRow.appendChild(trashMeta);
                trashRow.addEventListener('click', function () {
                    ctx.state.trashView = true;
                    render();
                });
                tree.appendChild(trashRow);
            }

            if (!live.length && !trashed.length && !tags.length) {
                var hint = document.createElement('div');
                hint.className = 'notes-tree__empty';
                hint.textContent = '还没有笔记，点上方「新建」';
                tree.appendChild(hint);
            }

            tree.scrollTop = prevScrollTop;
        }

        return {
            render: render,
            invalidateSearchCache: invalidateSearchCache
        };
    }

    NC.notesTree = {
        create: create
    };
})(window);
