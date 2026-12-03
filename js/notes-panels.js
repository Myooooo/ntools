/**
 * notes-panels.js — 笔记本浮层与右侧信息面板
 * 经典脚本，挂载：NC.notesPanels
 *
 * 职责：
 *  1. [[ / # / / 自动补全弹层（修复 create 项插入 [[note:undefined]]；复用镜像节点测量光标；走编辑器事务支持撤销）
 *  2. 快速切换面板（Ctrl+O）
 *  3. 右侧信息面板（统计、大纲、局部关系图、反向链接、出链、未创建链接）
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};

    var SLASH_COMMANDS = [
        { kind: 'cmd', command: 'todo', label: '/todo', hint: '插入待办引用' },
        { kind: 'cmd', command: 'note', label: '/note', hint: '插入笔记链接' },
        { kind: 'cmd', command: 'task', label: '/task', hint: '任务行', insert: '- [ ] ' },
        { kind: 'cmd', command: 'date', label: '/date', hint: '今天日期', today: true },
        { kind: 'cmd', command: 'h2', label: '/h2', hint: '二级标题', insert: '## ' },
        { kind: 'cmd', command: 'h3', label: '/h3', hint: '三级标题', insert: '### ' },
        { kind: 'cmd', command: 'code', label: '/code', hint: '代码块', insert: '```\n\n```\n' },
        { kind: 'cmd', command: 'callout', label: '/callout', hint: '提示卡片', insert: '> [!note] 标题\n> 内容\n' }
    ];

    function slashContextAt(value, caret) {
        var before = String(value || '').slice(0, caret);
        var lineStart = before.lastIndexOf('\n') + 1;
        var line = before.slice(lineStart);
        var match = /^(\s*)\/([^\s]*)\s*(.*)$/.exec(line);
        if (match) {
            return {
                type: 'slash',
                command: match[2].toLowerCase(),
                query: match[3] || '',
                start: lineStart + match[1].length,
                end: caret
            };
        }
        /* 行中快速引用：在空白后输入或通过工具栏插入 /note、/todo 时复用斜杠联想 */
        var lastSlash = line.lastIndexOf('/');
        if (lastSlash > 0 && /[\s\u3000]/.test(line.charAt(lastSlash - 1))) {
            var mid = /^\/(note|todo)(?:[\s\u3000]+(.*))?$/i.exec(line.slice(lastSlash));
            if (mid) {
                return {
                    type: 'slash',
                    command: mid[1].toLowerCase(),
                    query: mid[2] || '',
                    start: lineStart + lastSlash,
                    end: caret
                };
            }
        }
        return null;
    }

    function create(ctx) {
        var util = NC.util;

        /* ------------------------------------------------------------------ *
         * 1. 快速切换（Ctrl+O）
         * ------------------------------------------------------------------ */
        var palette = { open: false, items: [], index: 0, query: '' };
        var paletteTrapRelease = null;

        function paletteClose() {
            palette.open = false;
            palette.items = [];
            palette.index = 0;
            if (paletteTrapRelease) { paletteTrapRelease(); paletteTrapRelease = null; }
            if (ctx.els.palette) ctx.els.palette.hidden = true;
        }

        function paletteRender() {
            var listEl = ctx.els.paletteList;
            if (!listEl) return;
            listEl.textContent = '';
            if (!palette.items.length) {
                var empty = document.createElement('div');
                empty.className = 'notes-palette__empty';
                empty.textContent = '没有匹配的笔记';
                listEl.appendChild(empty);
                return;
            }
            var activeRow = null;
            palette.items.forEach(function (item, index) {
                var row = document.createElement('button');
                row.type = 'button';
                row.className = 'notes-palette__item' + (index === palette.index ? ' is-active' : '');
                row.setAttribute('role', 'option');
                row.setAttribute('aria-selected', index === palette.index ? 'true' : 'false');
                var label = document.createElement('span');
                if (item.kind === 'create' || item.kind === 'tag-pick') {
                    label.textContent = item.label;
                } else {
                    var title = item.title || '';
                    var at = palette.query ? title.toLowerCase().indexOf(palette.query.toLowerCase()) : -1;
                    if (at > -1) {
                        label.appendChild(document.createTextNode(title.slice(0, at)));
                        var mark = document.createElement('mark');
                        mark.textContent = title.slice(at, at + palette.query.length);
                        label.appendChild(mark);
                        label.appendChild(document.createTextNode(title.slice(at + palette.query.length)));
                    } else {
                        label.textContent = title;
                    }
                }
                row.appendChild(label);
                var hint = document.createElement('span');
                hint.className = 'notes-palette__hint';
                hint.textContent = item.kind === 'create'
                    ? '新建'
                    : (item.kind === 'tag-pick' ? (item.count + ' 篇') : ctx.fmtTime(item.updatedAt));
                row.appendChild(hint);
                row.addEventListener('mousedown', function (event) {
                    event.preventDefault();
                    paletteAccept(index);
                });
                listEl.appendChild(row);
                if (index === palette.index) activeRow = row;
            });
            if (activeRow && typeof activeRow.scrollIntoView === 'function') {
                activeRow.scrollIntoView({ block: 'nearest' });
            }
        }

        function paletteUpdate(query) {
            palette.query = String(query || '').trim();
            /* 支持输入 #标签名 按标签快速过滤 */
            if (palette.query.charAt(0) === '#') {
                var tagQuery = palette.query.slice(1).trim().toLowerCase();
                var tags = ctx.store.tags();
                var exactTag = tags.find(function (t) {
                    return t.tag.toLowerCase() === tagQuery || t.key.toLowerCase() === tagQuery;
                });
                if (exactTag) {
                    var ids = ctx.store.notesWithTag(exactTag.key) || [];
                    palette.items = ids.slice(0, 14).map(function (id) {
                        var n = ctx.store.getNote(id);
                        return n ? { kind: 'note', id: n.id, title: n.title, updatedAt: n.updatedAt } : null;
                    }).filter(Boolean);
                } else {
                    palette.items = tags.filter(function (t) {
                        return !tagQuery || t.tag.toLowerCase().indexOf(tagQuery) > -1;
                    }).slice(0, 12).map(function (t) {
                        return { kind: 'tag-pick', tag: t.tag, label: '#' + t.tag, count: t.count };
                    });
                }
                palette.index = 0;
                paletteRender();
                return;
            }

            var list = ctx.store.quickSwitch(palette.query).slice(0, 14).map(function (item) {
                return { kind: 'note', id: item.id, title: item.title, updatedAt: item.updatedAt };
            });
            if (palette.query && !list.length) {
                list.push({ kind: 'create', label: '新建「' + palette.query + '」', title: palette.query });
            }
            palette.items = list;
            palette.index = 0;
            paletteRender();
        }

        function paletteAccept(index) {
            var item = palette.items[typeof index === 'number' ? index : palette.index];
            if (!item) return;
            if (item.kind === 'tag-pick') {
                if (ctx.els.paletteInput) {
                    ctx.els.paletteInput.value = '#' + item.tag;
                    ctx.els.paletteInput.focus();
                }
                paletteUpdate('#' + item.tag);
                return;
            }
            if (item.kind === 'create') {
                var note = ctx.store.createNote({ title: item.title });
                paletteClose();
                if (note) {
                    ctx.selectNote(note.id);
                    if (ctx.els.title) { ctx.els.title.focus(); ctx.els.title.select(); }
                }
                return;
            }
            paletteClose();
            ctx.selectNote(item.id);
        }

        function paletteOpen() {
            if (!ctx.els.palette) return;
            palette.open = true;
            ctx.els.palette.hidden = false;
            if (NC.ui && NC.ui.trapFocus) paletteTrapRelease = NC.ui.trapFocus(ctx.els.palette);
            if (ctx.els.paletteInput) {
                ctx.els.paletteInput.value = '';
                ctx.els.paletteInput.focus();
            }
            paletteUpdate('');
        }

        function bindPaletteEvents() {
            if (!ctx.els.palette) return;
            ctx.els.palette.addEventListener('mousedown', function (event) {
                if (event.target === ctx.els.palette) paletteClose();
            });
            if (ctx.els.paletteInput) {
                ctx.els.paletteInput.addEventListener('input', function () {
                    paletteUpdate(ctx.els.paletteInput.value);
                });
                ctx.els.paletteInput.addEventListener('keydown', function (event) {
                    if (event.isComposing || event.keyCode === 229) return;
                    if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        if (!palette.items.length) return;
                        palette.index = (palette.index + 1) % palette.items.length;
                        paletteRender();
                    } else if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        if (!palette.items.length) return;
                        palette.index = (palette.index - 1 + palette.items.length) % palette.items.length;
                        paletteRender();
                    } else if (event.key === 'Enter') {
                        event.preventDefault();
                        paletteAccept();
                    } else if (event.key === 'Escape') {
                        event.preventDefault();
                        paletteClose();
                    }
                });
            }
        }

        /* ------------------------------------------------------------------ *
         * 2. [[ / # / / 自动补全
         * ------------------------------------------------------------------ */
        var ac = { open: false, items: [], index: 0, ctx: null, el: null };
        var mirrorEl = null;

        function acHide() {
            ac.open = false;
            ac.items = [];
            ac.index = 0;
            ac.ctx = null;
            if (ac.el && ac.el.parentNode) ac.el.parentNode.removeChild(ac.el);
            ac.el = null;
        }

        function todoCandidates(query) {
            var todo = NC.store && NC.store.todo;
            if (!todo || typeof todo.getDoc !== 'function') return [];
            var q = String(query || '').toLowerCase();
            var tasks = (todo.getDoc().tasks || []).filter(function (task) {
                return task && !task.deletedAt && (!q || String(task.title || '').toLowerCase().indexOf(q) > -1);
            });
            tasks.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
            return tasks.slice(0, 7).map(function (task) {
                return {
                    kind: 'todo',
                    id: task.id,
                    label: task.title || '未命名待办',
                    hint: task.completedAt ? '已完成' : '待办'
                };
            });
        }

        function acBuildSlash(sCtx) {
            var command = sCtx.command || '';
            var query = sCtx.query || '';
            if (command === 'todo') return todoCandidates(query);
            if (command === 'note') {
                return ctx.store.quickSwitch(query).slice(0, 7).map(function (item) {
                    return { kind: 'slash-note', id: item.id, label: item.title, title: item.title };
                });
            }
            return SLASH_COMMANDS.filter(function (item) {
                return !command || item.command.indexOf(command) === 0;
            }).map(function (item) {
                return {
                    kind: 'command',
                    command: item.command,
                    label: item.label,
                    hint: item.hint,
                    insert: item.insert,
                    today: item.today
                };
            });
        }

        function acBuildItems(lCtx) {
            if (!lCtx) return [];
            if (lCtx.type === 'slash') return acBuildSlash(lCtx);
            if (lCtx.type === 'link') {
                var list = ctx.store.quickSwitch(lCtx.query).slice(0, 7).map(function (item) {
                    return { kind: 'note', id: item.id, label: item.title, title: item.title };
                });
                todoCandidates(lCtx.query).slice(0, 5).forEach(function (item) { list.push(item); });
                var qLower = String(lCtx.query || '').toLowerCase();
                var exact = list.some(function (item) {
                    return item.title && item.title.toLowerCase() === qLower;
                });
                if (lCtx.query && !exact) {
                    list.push({
                        kind: 'create',
                        label: '新建「' + lCtx.query + '」',
                        title: lCtx.query,
                        hint: '新建笔记'
                    });
                }
                return list;
            }
            var query = String(lCtx.query || '').toLowerCase();
            return ctx.store.tags().filter(function (tag) {
                return !query || tag.tag.toLowerCase().indexOf(query) > -1;
            }).slice(0, 8).map(function (tag) {
                return { kind: 'tag', label: '#' + tag.tag, tag: tag.tag, hint: String(tag.count) + ' 篇' };
            });
        }

        /** 复用单一隐藏镜像 div 测量光标坐标，避免高频 DOM 抖动 */
        function caretCoordinates(textarea, index) {
            var style = global.getComputedStyle(textarea);
            if (!mirrorEl || !mirrorEl.parentNode) {
                mirrorEl = document.createElement('div');
                mirrorEl.style.position = 'fixed';
                mirrorEl.style.visibility = 'hidden';
                mirrorEl.style.pointerEvents = 'none';
                mirrorEl.style.top = '-9999px';
                mirrorEl.style.left = '-9999px';
                mirrorEl.style.whiteSpace = 'pre-wrap';
                mirrorEl.style.wordWrap = 'break-word';
                document.body.appendChild(mirrorEl);
            }
            var props = [
                'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing',
                'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
                'borderTopWidth', 'borderLeftWidth', 'boxSizing', 'tabSize'
            ];
            mirrorEl.style.width = textarea.clientWidth + 'px';
            for (var i = 0; i < props.length; i += 1) {
                mirrorEl.style[props[i]] = style[props[i]];
            }
            mirrorEl.textContent = textarea.value.slice(0, index);
            var marker = document.createElement('span');
            marker.textContent = textarea.value.slice(index, index + 1) || '.';
            mirrorEl.appendChild(marker);

            var lineHeight = parseFloat(style.lineHeight) || 22;
            var rect = mirrorEl.getBoundingClientRect();
            var markRect = marker.getBoundingClientRect();
            var left = markRect.left - rect.left;
            var top = markRect.top - rect.top;

            var bodyEl = ctx.els.body || textarea.parentNode;
            var bodyRect = bodyEl.getBoundingClientRect();
            var areaRect = textarea.getBoundingClientRect();
            return {
                left: areaRect.left - bodyRect.left + left - textarea.scrollLeft,
                top: areaRect.top - bodyRect.top + top - textarea.scrollTop,
                lineHeight: lineHeight
            };
        }

        function acPosition() {
            var ed = ctx.els.editor;
            if (!ed || !ac.el) return;
            var caret = ed.selectionStart || 0;
            var pos = caretCoordinates(ed, caret);
            var host = ctx.els.body || ed.parentNode;
            var width = ac.el.offsetWidth || 200;
            var height = ac.el.offsetHeight || 0;
            var left = Math.min(pos.left, Math.max(0, (host.clientWidth || 400) - width - 8));
            var top = pos.top + pos.lineHeight;
            if (host.clientHeight && top + height > host.clientHeight) {
                top = Math.max(0, pos.top - height - 4);
            }
            ac.el.style.left = Math.max(0, left) + 'px';
            ac.el.style.top = Math.max(0, top) + 'px';
        }

        function acRender() {
            var host = ctx.els.body || (ctx.els.editor && ctx.els.editor.parentNode);
            if (!host) return;
            if (!ac.el) {
                ac.el = document.createElement('div');
                ac.el.className = 'notes-ac';
                ac.el.setAttribute('role', 'listbox');
                host.appendChild(ac.el);
            }
            ac.el.textContent = '';
            var activeRow = null;
            ac.items.forEach(function (item, index) {
                var row = document.createElement('button');
                row.type = 'button';
                row.className = 'notes-ac__item' + (index === ac.index ? ' is-active' : '');
                row.setAttribute('role', 'option');
                row.setAttribute('aria-selected', index === ac.index ? 'true' : 'false');
                var label = document.createElement('span');
                label.textContent = item.label;
                row.appendChild(label);
                if (item.hint) {
                    var hint = document.createElement('span');
                    hint.className = 'notes-ac__hint';
                    hint.textContent = item.hint;
                    row.appendChild(hint);
                }
                row.addEventListener('mousedown', function (event) {
                    event.preventDefault();
                    acAccept(index);
                });
                ac.el.appendChild(row);
                if (index === ac.index) activeRow = row;
            });
            acPosition();
            if (activeRow && typeof activeRow.scrollIntoView === 'function') {
                activeRow.scrollIntoView({ block: 'nearest' });
            }
        }

        function acUpdate() {
            var ed = ctx.els.editor;
            if (!ed || !ctx.schema || typeof ctx.schema.linkContextAt !== 'function') return;
            if (ctx.state.mode === 'read' || ctx.store.isReadOnly()) { acHide(); return; }
            var value = ed.value;
            var caret = ed.selectionStart || 0;
            var slash = slashContextAt(value, caret);
            var lCtx = slash || ctx.schema.linkContextAt(value, caret);
            if (!lCtx) { acHide(); return; }
            var items = acBuildItems(lCtx);
            if (!items.length) { acHide(); return; }
            ac.open = true;
            ac.ctx = lCtx;
            ac.items = items;
            if (ac.index >= items.length) ac.index = 0;
            acRender();
        }

        function acAccept(index) {
            if (!ac.open || !ac.ctx) return;
            var item = ac.items[typeof index === 'number' ? index : ac.index];
            if (!item) return;
            var lCtx = ac.ctx;
            var ed = ctx.els.editor;
            var editorCtrl = ctx.getEditorCtrl();
            var insert = '';
            var reopenAfter = false;

            if (item.kind === 'tag') {
                insert = '#' + item.tag + ' ';
            } else if (item.kind === 'todo') {
                insert = '[[todo:' + item.id + ']] ';
            } else if (item.kind === 'slash-note' || item.kind === 'note') {
                insert = '[[note:' + item.id + ']] ';
            } else if (item.kind === 'create') {
                /* 根治 [[note:undefined]]：先就地创建笔记再插入有效 ID */
                var created = ctx.store.createNote({ title: item.title });
                if (!created) { acHide(); return; }
                ctx.toast('已新建笔记「' + created.title + '」', 'success');
                insert = '[[note:' + created.id + ']] ';
            } else if (item.kind === 'command') {
                if (item.command === 'todo' || item.command === 'note') {
                    insert = '/' + item.command + ' ';
                    reopenAfter = true;
                } else if (item.today) {
                    var d = new Date();
                    var pad = function (n) { return n < 10 ? '0' + n : String(n); };
                    insert = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
                } else {
                    insert = item.insert || '';
                }
            }

            acHide();
            if (editorCtrl && typeof editorCtrl.replaceRange === 'function') {
                editorCtrl.replaceRange(lCtx.start, lCtx.end, insert, { forceHistory: true });
            } else if (ed) {
                var val = ed.value;
                ed.value = val.slice(0, lCtx.start) + insert + val.slice(lCtx.end);
                var pos = lCtx.start + insert.length;
                ed.setSelectionRange(pos, pos);
                ctx.onEditorManualChange();
            }
            if (ed) ed.focus();
            if (reopenAfter) global.setTimeout(acUpdate, 0);
        }

        function acKey(event) {
            if (!ac.open) return false;
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                ac.index = (ac.index + 1) % ac.items.length;
                acRender();
                return true;
            }
            if (event.key === 'ArrowUp') {
                event.preventDefault();
                ac.index = (ac.index - 1 + ac.items.length) % ac.items.length;
                acRender();
                return true;
            }
            if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault();
                acAccept();
                return true;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                acHide();
                return true;
            }
            return false;
        }

        /* ------------------------------------------------------------------ *
         * 3. 右侧信息面板（统计 / 大纲 / 局部关系图 / 双链）
         * ------------------------------------------------------------------ */
        function renderMeta(note) {
            var box = document.createElement('div');
            box.className = 'notes-section';
            var title = document.createElement('div');
            title.className = 'notes-section__title';
            title.textContent = '统计';
            box.appendChild(title);
            var rows = [
                ['字数', String(note ? (note.content || '').length : 0)],
                ['修订', String(note ? (note.revision || 0) : 0)],
                ['创建', note ? ctx.fmtDate(note.createdAt) : '—'],
                ['更新', note ? ctx.fmtDate(note.updatedAt) : '—']
            ];
            rows.forEach(function (pair) {
                var row = document.createElement('div');
                row.className = 'notes-meta-row';
                var key = document.createElement('span');
                key.textContent = pair[0];
                var value = document.createElement('span');
                value.textContent = pair[1];
                row.appendChild(key);
                row.appendChild(value);
                box.appendChild(row);
            });
            return box;
        }

        function renderOutline(note) {
            var box = document.createElement('div');
            box.className = 'notes-section';
            var title = document.createElement('div');
            title.className = 'notes-section__title';
            title.textContent = '大纲';
            box.appendChild(title);
            var headings = note ? (ctx.store.headings(note.id) || []) : [];
            if (!headings.length) {
                var none = document.createElement('div');
                none.className = 'notes-meta-row';
                none.textContent = '还没有标题';
                box.appendChild(none);
            } else {
                headings.forEach(function (head, idx) {
                    var item = document.createElement('button');
                    item.type = 'button';
                    item.className = 'notes-outline__item';
                    item.setAttribute('data-level', String(head.level));
                    item.textContent = head.text;
                    item.addEventListener('click', function () { ctx.jumpToHeading(head, idx); });
                    box.appendChild(item);
                });
            }
            return box;
        }

        function renderGraph(note) {
            var box = document.createElement('div');
            box.className = 'notes-section';
            var title = document.createElement('div');
            title.className = 'notes-section__title';
            title.textContent = '关系图';
            box.appendChild(title);
            if (!note) return box;

            var neighbours = [];
            var seen = Object.create(null);
            ctx.store.outlinks(note.id).concat(ctx.store.backlinks(note.id)).forEach(function (item) {
                if (!item.id || item.id === note.id || seen[item.id]) return;
                seen[item.id] = 1;
                neighbours.push(item);
            });
            neighbours = neighbours.slice(0, 12);

            if (!neighbours.length) {
                var empty = document.createElement('div');
                empty.className = 'notes-meta-row';
                empty.textContent = '还没有关联笔记';
                box.appendChild(empty);
                return box;
            }

            var LOGICAL_W = 480;
            var LOGICAL_H = 360;
            var dpr = Math.min(2, Math.max(1, global.devicePixelRatio || 1));
            var canvas = document.createElement('canvas');
            canvas.className = 'notes-graph';
            canvas.width = Math.round(LOGICAL_W * dpr);
            canvas.height = Math.round(LOGICAL_H * dpr);
            canvas.setAttribute('role', 'img');
            canvas.setAttribute('aria-label', '当前笔记的关系图');
            box.appendChild(canvas);

            var gCtx = canvas.getContext ? canvas.getContext('2d') : null;
            if (!gCtx) return box;
            if (gCtx.setTransform) gCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

            var styles = global.getComputedStyle ? global.getComputedStyle(document.documentElement) : null;
            var color = function (name, fallback) {
                var value = styles ? styles.getPropertyValue(name) : '';
                return (value && value.trim()) || fallback;
            };
            var accent = color('--nc-accent', '#6ea8fe');
            var text3 = color('--nc-text-3', '#7f8c9b');
            var surface = color('--nc-surface', '#131922');
            var border = color('--nc-border-strong', 'rgba(255,255,255,.14)');

            var w = LOGICAL_W;
            var h = LOGICAL_H;
            var cx = w / 2;
            var cy = h / 2;
            var radius = Math.min(w, h) / 2 - 46;
            var points = neighbours.map(function (item, index) {
                var angle = (Math.PI * 2 * index) / neighbours.length - Math.PI / 2;
                return {
                    id: item.id,
                    title: item.title,
                    x: cx + Math.cos(angle) * radius,
                    y: cy + Math.sin(angle) * radius
                };
            });

            var hoveredIdx = -1;

            function drawGraph() {
                gCtx.clearRect(0, 0, w, h);
                points.forEach(function (point, idx) {
                    var active = idx === hoveredIdx;
                    gCtx.lineWidth = active ? 3 : 2;
                    gCtx.strokeStyle = active ? accent : border;
                    gCtx.beginPath();
                    gCtx.moveTo(cx, cy);
                    gCtx.lineTo(point.x, point.y);
                    gCtx.stroke();
                });

                gCtx.textAlign = 'center';
                gCtx.textBaseline = 'middle';

                points.forEach(function (point, idx) {
                    var active = idx === hoveredIdx;
                    gCtx.beginPath();
                    gCtx.arc(point.x, point.y, active ? 18 : 15, 0, Math.PI * 2);
                    gCtx.fillStyle = active ? accent : surface;
                    gCtx.fill();
                    gCtx.lineWidth = 2;
                    gCtx.strokeStyle = accent;
                    gCtx.stroke();
                    gCtx.font = (active ? '600 ' : '') + '20px system-ui, sans-serif';
                    gCtx.fillStyle = active ? accent : text3;
                    var label = point.title.length > 8 ? point.title.slice(0, 7) + '…' : point.title;
                    gCtx.fillText(label, point.x, point.y + 27);
                });

                gCtx.beginPath();
                gCtx.arc(cx, cy, 20, 0, Math.PI * 2);
                gCtx.fillStyle = accent;
                gCtx.fill();
                gCtx.fillStyle = '#fff';
                gCtx.font = '600 20px system-ui, sans-serif';
                var own = note.title.length > 6 ? note.title.slice(0, 5) + '…' : note.title;
                gCtx.fillText(own, cx, cy + 28);
            }

            function hitPoint(event) {
                var rect = canvas.getBoundingClientRect();
                if (!rect.width || !rect.height) return -1;
                var x = (event.clientX - rect.left) * (LOGICAL_W / rect.width);
                var y = (event.clientY - rect.top) * (LOGICAL_H / rect.height);
                for (var i = 0; i < points.length; i += 1) {
                    var dx = x - points[i].x;
                    var dy = y - points[i].y;
                    if (dx * dx + dy * dy <= 24 * 24) return i;
                }
                return -1;
            }

            drawGraph();

            canvas.addEventListener('mousemove', function (event) {
                var idx = hitPoint(event);
                if (idx !== hoveredIdx) {
                    hoveredIdx = idx;
                    canvas.style.cursor = idx > -1 ? 'pointer' : 'default';
                    drawGraph();
                }
            });
            canvas.addEventListener('mouseleave', function () {
                if (hoveredIdx !== -1) {
                    hoveredIdx = -1;
                    canvas.style.cursor = 'default';
                    drawGraph();
                }
            });
            canvas.addEventListener('click', function (event) {
                var idx = hitPoint(event);
                if (idx > -1) ctx.selectNote(points[idx].id);
            });
            return box;
        }

        function linkSection(title, items, emptyText, options) {
            var opts = options || {};
            var box = document.createElement('div');
            box.className = 'notes-section';
            var head = document.createElement('div');
            head.className = 'notes-section__title';
            head.appendChild(util.e('span', { text: title }));
            if (items.length) {
                head.appendChild(util.e('span', { class: 'notes-section__count', text: String(items.length) }));
            }
            box.appendChild(head);
            if (!items.length) {
                var none = document.createElement('div');
                none.className = 'notes-meta-row';
                none.textContent = emptyText;
                box.appendChild(none);
                return box;
            }
            items.slice(0, 30).forEach(function (item) {
                var row = document.createElement('button');
                row.type = 'button';
                row.className = 'notes-link-row' + (opts.unresolved ? ' is-unresolved' : '');
                row.textContent = item.title || '未命名';
                row.addEventListener('click', function () {
                    if (opts.unresolved) ctx.openWikiLink(item.title, '');
                    else ctx.selectNote(item.id);
                });
                box.appendChild(row);
            });
            return box;
        }

        function renderInfo() {
            if (!ctx.els.infoBody || !ctx.state.infoOpen) return;
            var note = ctx.store.getActiveNote();
            ctx.els.infoBody.textContent = '';
            ctx.els.infoBody.appendChild(renderMeta(note));
            ctx.els.infoBody.appendChild(renderOutline(note));
            ctx.els.infoBody.appendChild(renderGraph(note));
            if (note) {
                ctx.els.infoBody.appendChild(linkSection('反向链接', ctx.store.backlinks(note.id), '还没有笔记链接到这里'));
                ctx.els.infoBody.appendChild(linkSection('出链', ctx.store.outlinks(note.id), '还没有链接到其它笔记'));
                var unresolved = ctx.store.unresolved(note.id);
                if (unresolved && unresolved.length) {
                    ctx.els.infoBody.appendChild(linkSection('未创建的链接', unresolved.map(function (title) {
                        return { title: title };
                    }), '', { unresolved: true }));
                }
            }
        }

        bindPaletteEvents();

        return {
            paletteOpen: paletteOpen,
            paletteClose: paletteClose,
            acUpdate: acUpdate,
            acHide: acHide,
            acPosition: acPosition,
            acKey: acKey,
            renderInfo: renderInfo
        };
    }

    NC.notesPanels = {
        create: create,
        slashContextAt: slashContextAt
    };
})(window);
