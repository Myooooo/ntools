/**
 * notes-editor.js — 笔记本编辑器引擎
 * 经典脚本，挂载：NC.notesEditor
 *
 * 职责：
 *  1. 纯函数文本变换（NC.notesEditor.ops）：独立 Undo/Redo 历史栈、智能列表续行与有序列表自动重排、
 *     多行/列表 Tab 缩进与反缩进、Alt+↑/↓ 行移动、成对符号自动补全与成对退格、格式化包裹/前缀切换。
 *  2. DOM 控制器（NC.notesEditor.create）：IME 组合态保护、统一事务 applyEdit、快捷键与光标定位。
 *
 * 兼容：Chromium 102，零依赖，无构建。
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};

    var DEFAULT_MAX_HISTORY = 100;
    var DEFAULT_COALESCE_MS = 600;

    /* ------------------------------------------------------------------ *
     * 1. 每篇笔记独立 Undo / Redo 历史栈
     * ------------------------------------------------------------------ */
    function createHistory(maxSteps, coalesceMs) {
        var limit = Math.max(10, parseInt(maxSteps, 10) || DEFAULT_MAX_HISTORY);
        var windowMs = Math.max(0, typeof coalesceMs === 'number' ? coalesceMs : DEFAULT_COALESCE_MS);
        var map = Object.create(null);

        function ensure(noteId) {
            if (!noteId) return null;
            if (!map[noteId]) {
                map[noteId] = { stack: [], index: -1, lastAt: 0 };
            }
            return map[noteId];
        }

        function snapshot(text, selStart, selEnd) {
            var str = String(text == null ? '' : text);
            var s = typeof selStart === 'number' ? Math.max(0, Math.min(str.length, selStart)) : str.length;
            var e = typeof selEnd === 'number' ? Math.max(0, Math.min(str.length, selEnd)) : s;
            return { text: str, selStart: s, selEnd: e };
        }

        return {
            has: function (noteId) {
                var entry = map[noteId];
                return !!(entry && entry.stack.length > 0);
            },
            init: function (noteId, text, selStart, selEnd) {
                var entry = ensure(noteId);
                if (!entry) return;
                if (entry.stack.length === 0) {
                    entry.stack.push(snapshot(text, selStart, selEnd));
                    entry.index = 0;
                    entry.lastAt = 0;
                } else {
                    var cur = entry.stack[entry.index];
                    if (cur && cur.text !== String(text == null ? '' : text)) {
                        entry.stack = [snapshot(text, selStart, selEnd)];
                        entry.index = 0;
                        entry.lastAt = 0;
                    }
                }
                /* LRU 限额：防止切换大量长笔记导致撤销栈无限占用内存 */
                var keys = Object.keys(map);
                if (keys.length > 24) {
                    for (var i = 0; i < keys.length && Object.keys(map).length > 24; i += 1) {
                        if (keys[i] !== noteId) delete map[keys[i]];
                    }
                }
            },

            record: function (noteId, text, selStart, selEnd, opts) {
                var entry = ensure(noteId);
                if (!entry) return false;
                var o = opts || {};
                var now = typeof o.now === 'number' ? o.now : Date.now();
                var snap = snapshot(text, selStart, selEnd);
                var cur = entry.stack[entry.index];

                if (cur && cur.text === snap.text) {
                    cur.selStart = snap.selStart;
                    cur.selEnd = snap.selEnd;
                    return false;
                }

                /* 截断 redo 分支 */
                if (entry.index < entry.stack.length - 1) {
                    entry.stack = entry.stack.slice(0, entry.index + 1);
                }

                /* 连续打字在合并窗口内合并，但单次大改动或显式 force 独立成步 */
                var deltaLen = cur ? Math.abs(snap.text.length - cur.text.length) : 0;
                var shouldCoalesce = !o.force && entry.index > 0 && cur &&
                    entry.lastAt > 0 && (now - entry.lastAt) <= windowMs && deltaLen <= 4;

                if (shouldCoalesce) {
                    entry.stack[entry.index] = snap;
                } else {
                    entry.stack.push(snap);
                    if (entry.stack.length > limit) {
                        entry.stack.shift();
                    }
                    entry.index = entry.stack.length - 1;
                }
                entry.lastAt = o.force ? 0 : now;
                return true;
            },

            undo: function (noteId) {
                var entry = ensure(noteId);
                if (!entry || entry.index <= 0) return null;
                entry.index -= 1;
                entry.lastAt = 0;
                var s = entry.stack[entry.index];
                return { text: s.text, selStart: s.selStart, selEnd: s.selEnd };
            },

            redo: function (noteId) {
                var entry = ensure(noteId);
                if (!entry || entry.index >= entry.stack.length - 1) return null;
                entry.index += 1;
                entry.lastAt = 0;
                var s = entry.stack[entry.index];
                return { text: s.text, selStart: s.selStart, selEnd: s.selEnd };
            },

            canUndo: function (noteId) {
                var entry = noteId ? map[noteId] : null;
                return !!(entry && entry.index > 0);
            },

            canRedo: function (noteId) {
                var entry = noteId ? map[noteId] : null;
                return !!(entry && entry.index < entry.stack.length - 1);
            },

            drop: function (noteId) {
                if (noteId && map[noteId]) delete map[noteId];
            },

            clearAll: function () {
                map = Object.create(null);
            }
        };
    }

    /* ------------------------------------------------------------------ *
     * 2. 纯函数文本变换（核心编辑器操作）
     * ------------------------------------------------------------------ */

    /** 把同缩进的后续连续有序列表项自动重排为连续序号 */
    function renumberOrderedLines(lines, startIndex, indent) {
        if (startIndex < 0 || startIndex >= lines.length) return;
        var baseRe = /^(\s*)(\d+)\.(\s+)(.*)$/;
        var first = baseRe.exec(lines[startIndex]);
        if (!first || first[1] !== indent) return;
        var expected = parseInt(first[2], 10);
        for (var i = startIndex; i < lines.length; i += 1) {
            var line = lines[i];
            if (!line.trim()) break;
            var m = baseRe.exec(line);
            if (m && m[1] === indent) {
                if (parseInt(m[2], 10) !== expected) {
                    lines[i] = indent + expected + '.' + m[3] + m[4];
                }
                expected += 1;
            } else {
                var lead = /^(\s*)/.exec(line)[1];
                if (lead.length > indent.length) {
                    /* 子级缩进内容，继续向后寻找同级项 */
                    continue;
                }
                break;
            }
        }
    }

    /** 列表/引用续行计算：返回 { text, selStart, selEnd } 或 null（不接管回车） */
    function computeEnter(text, selStart, selEnd) {
        var src = String(text == null ? '' : text);
        if (selStart !== selEnd) return null;
        var pos = selStart;
        var lineStart = src.lastIndexOf('\n', pos - 1) + 1;
        var lineEndIdx = src.indexOf('\n', pos);
        var lineEnd = lineEndIdx < 0 ? src.length : lineEndIdx;
        var beforeCaret = src.slice(lineStart, pos);
        var afterCaret = src.slice(pos, lineEnd);

        /* 1. 无序列表 / 任务列表 */
        var bullet = /^(\s*)([-*+])\s+(\[[ xX]\]\s+)?/.exec(beforeCaret);
        if (bullet) {
            var fullLineBody = (beforeCaret.slice(bullet[0].length) + afterCaret).trim();
            if (!fullLineBody) {
                /* 空列表项：清除前缀并保持在当前行，不额外插入换行 */
                var cleared = src.slice(0, lineStart) + src.slice(lineEnd);
                return { text: cleared, selStart: lineStart, selEnd: lineStart };
            }
            var nextBulletPrefix = bullet[1] + bullet[2] + ' ' + (bullet[3] ? '[ ] ' : '');
            var nextText = src.slice(0, pos) + '\n' + nextBulletPrefix + src.slice(pos);
            var nextPos = pos + 1 + nextBulletPrefix.length;
            return { text: nextText, selStart: nextPos, selEnd: nextPos };
        }

        /* 2. 有序列表（自动递增 + 后续重排） */
        var ordered = /^(\s*)(\d+)\.\s+/.exec(beforeCaret);
        if (ordered) {
            var ordIndent = ordered[1];
            var ordNum = parseInt(ordered[2], 10);
            var ordBody = (beforeCaret.slice(ordered[0].length) + afterCaret).trim();
            if (!ordBody) {
                /* 空有序列表项：清除前缀，结束列表 */
                var ordCleared = src.slice(0, lineStart) + src.slice(lineEnd);
                return { text: ordCleared, selStart: lineStart, selEnd: lineStart };
            }
            var nextOrdPrefix = ordIndent + (ordNum + 1) + '. ';
            var inserted = src.slice(0, pos) + '\n' + nextOrdPrefix + src.slice(pos);
            var caretPos = pos + 1 + nextOrdPrefix.length;

            /* 对后续同级有序列表项自动重排 */
            var lines = inserted.split('\n');
            var curLineIdx = src.slice(0, lineStart).split('\n').length - 1;
            renumberOrderedLines(lines, curLineIdx, ordIndent);
            var finalText = lines.join('\n');
            return { text: finalText, selStart: caretPos, selEnd: caretPos };
        }

        /* 3. 引用块（不接管 Callout 标题行以外的普通空引用时退出引用） */
        var quote = /^(\s*>\s?)/.exec(beforeCaret);
        if (quote) {
            var quoteBody = (beforeCaret.slice(quote[0].length) + afterCaret).trim();
            if (!quoteBody) {
                var qCleared = src.slice(0, lineStart) + src.slice(lineEnd);
                return { text: qCleared, selStart: lineStart, selEnd: lineStart };
            }
            var qPrefix = quote[1];
            var qNext = src.slice(0, pos) + '\n' + qPrefix + src.slice(pos);
            var qPos = pos + 1 + qPrefix.length;
            return { text: qNext, selStart: qPos, selEnd: qPos };
        }

        return null;
    }

    /** Tab / Shift+Tab 缩进与反缩进（支持多行选区与列表行整行缩进） */
    function computeTab(text, selStart, selEnd, shift) {
        var src = String(text == null ? '' : text);
        var start = Math.min(selStart, selEnd);
        var end = Math.max(selStart, selEnd);
        var firstLineStart = src.lastIndexOf('\n', start - 1) + 1;
        var hasMultiLine = src.slice(start, end).indexOf('\n') > -1;
        var curLineEndIdx = src.indexOf('\n', start);
        var curLineEnd = curLineEndIdx < 0 ? src.length : curLineEndIdx;
        var curLine = src.slice(firstLineStart, curLineEnd);
        var isListLine = /^\s*(?:[-*+]\s+|(?:\d+)\.\s+)/.test(curLine);

        /* 单行非列表、无选区、非 Shift：在光标处插入两个空格 */
        if (!shift && start === end && !isListLine) {
            return {
                text: src.slice(0, start) + '  ' + src.slice(end),
                selStart: start + 2,
                selEnd: start + 2
            };
        }

        /* 多行选区 或 列表行 或 Shift+Tab：按行块操作 */
        var blockEnd = end;
        if (hasMultiLine && end > firstLineStart && src.charAt(end - 1) === '\n') {
            blockEnd = end - 1;
        }
        var lastLineEndIdx = src.indexOf('\n', blockEnd);
        var lastLineEnd = lastLineEndIdx < 0 ? src.length : lastLineEndIdx;
        var block = src.slice(firstLineStart, lastLineEnd);
        var lines = block.split('\n');
        var firstDelta = 0;
        var totalDelta = 0;

        for (var i = 0; i < lines.length; i += 1) {
            var line = lines[i];
            if (shift) {
                var removed = 0;
                if (line.charAt(0) === '\t') {
                    lines[i] = line.slice(1);
                    removed = 1;
                } else {
                    var m = /^( {1,2})/.exec(line);
                    if (m) {
                        lines[i] = line.slice(m[1].length);
                        removed = m[1].length;
                    }
                }
                if (i === 0) firstDelta = -removed;
                totalDelta -= removed;
            } else {
                lines[i] = '  ' + line;
                if (i === 0) firstDelta = 2;
                totalDelta += 2;
            }
        }

        var nextText = src.slice(0, firstLineStart) + lines.join('\n') + src.slice(lastLineEnd);
        var nextStart = Math.max(firstLineStart, start + firstDelta);
        var nextEnd = Math.max(nextStart, end + totalDelta);
        return { text: nextText, selStart: nextStart, selEnd: nextEnd };
    }

    /** Alt+↑ / Alt+↓ 上下移动当前行或选中的多行 */
    function computeMoveLine(text, selStart, selEnd, dir) {
        var src = String(text == null ? '' : text);
        if (dir !== -1 && dir !== 1) return null;
        var start = Math.min(selStart, selEnd);
        var end = Math.max(selStart, selEnd);
        var lines = src.split('\n');

        /* 计算起止行号 */
        var startLine = src.slice(0, start).split('\n').length - 1;
        var endPosForLine = (end > start && src.charAt(end - 1) === '\n') ? end - 1 : end;
        var endLine = src.slice(0, endPosForLine).split('\n').length - 1;

        if (dir === -1 && startLine === 0) return null;
        if (dir === 1 && endLine >= lines.length - 1) return null;

        var offsetDelta = 0;
        if (dir === -1) {
            var above = lines[startLine - 1];
            lines.splice(startLine - 1, 1);
            lines.splice(endLine, 0, above);
            offsetDelta = -(above.length + 1);
        } else {
            var below = lines[endLine + 1];
            lines.splice(endLine + 1, 1);
            lines.splice(startLine, 0, below);
            offsetDelta = below.length + 1;
        }

        return {
            text: lines.join('\n'),
            selStart: Math.max(0, start + offsetDelta),
            selEnd: Math.max(0, end + offsetDelta)
        };
    }

    var PAIRS = {
        '(': ')',
        '[': ']',
        '{': '}',
        '"': '"',
        '`': '`',
        '*': '*',
        '~': '~'
    };
    var CLOSERS = { ')': 1, ']': 1, '}': 1, '"': 1, '`': 1 };

    /** 自动成对补全 / 选区包裹 / 右括号跳过 */
    function computeAutoPair(text, selStart, selEnd, ch) {
        var src = String(text == null ? '' : text);
        var start = Math.min(selStart, selEnd);
        var end = Math.max(selStart, selEnd);
        var close = PAIRS[ch];

        /* 有选区时用成对符号包裹 */
        if (close && start !== end) {
            var wrapped = src.slice(0, start) + ch + src.slice(start, end) + close + src.slice(end);
            return { text: wrapped, selStart: start + 1, selEnd: end + 1 };
        }

        if (start !== end) return null;

        /* 无选区：如果紧邻右侧就是相同的闭合符号，直接跳过 */
        if (CLOSERS[ch] && src.charAt(start) === ch) {
            return { text: src, selStart: start + 1, selEnd: start + 1 };
        }

        /* 仅在光标右侧为空白/行尾/闭合符号时自动补全，避免单词中间打字受干扰 */
        if (close && (ch === '(' || ch === '[' || ch === '{' || ch === '"' || ch === '`')) {
            var nextChar = src.charAt(start);
            var prevChar = start > 0 ? src.charAt(start - 1) : '';
            /* 避免 ``` 代码块触发成对反引号干扰 */
            if (ch === '`' && prevChar === '`') return null;
            /* 避免 [[ 双向链接里多补一个 ] 干扰（已有 [[ 时让自动补全接管） */
            if (ch === '[' && prevChar === '[') {
                return {
                    text: src.slice(0, start) + '[]' + src.slice(start),
                    selStart: start + 1,
                    selEnd: start + 1
                };
            }
            if (!nextChar || /[\s)\]}>,.;:!?，。；：！？]/.test(nextChar)) {
                return {
                    text: src.slice(0, start) + ch + close + src.slice(start),
                    selStart: start + 1,
                    selEnd: start + 1
                };
            }
        }

        return null;
    }

    /** 光标在空成对符号中间按 Backspace 时成对删除 */
    function computePairBackspace(text, selStart, selEnd) {
        var src = String(text == null ? '' : text);
        if (selStart !== selEnd || selStart <= 0 || selStart >= src.length) return null;
        var prev = src.charAt(selStart - 1);
        var next = src.charAt(selStart);
        if (PAIRS[prev] && PAIRS[prev] === next) {
            return {
                text: src.slice(0, selStart - 1) + src.slice(selStart + 1),
                selStart: selStart - 1,
                selEnd: selStart - 1
            };
        }
        return null;
    }

    /** 包裹或取消包裹选中文本（如 **粗体**、*斜体*、`代码`、~~删除线~~） */
    function computeWrap(text, selStart, selEnd, before, after, placeholder) {
        var src = String(text == null ? '' : text);
        var start = Math.min(selStart, selEnd);
        var end = Math.max(selStart, selEnd);
        var b = String(before || '');
        var a = String(after == null ? b : after);
        var selected = src.slice(start, end);

        /* 已经包裹在外侧：取消包裹 */
        if (start >= b.length && src.slice(start - b.length, start) === b &&
            src.slice(end, end + a.length) === a) {
            return {
                text: src.slice(0, start - b.length) + selected + src.slice(end + a.length),
                selStart: start - b.length,
                selEnd: end - b.length
            };
        }

        /* 选中文本自身带标记：取消包裹 */
        if (selected.length >= b.length + a.length &&
            selected.slice(0, b.length) === b &&
            selected.slice(selected.length - a.length) === a) {
            var inner = selected.slice(b.length, selected.length - a.length);
            return {
                text: src.slice(0, start) + inner + src.slice(end),
                selStart: start,
                selEnd: start + inner.length
            };
        }

        var body = selected || (placeholder != null ? placeholder : '文本');
        return {
            text: src.slice(0, start) + b + body + a + src.slice(end),
            selStart: start + b.length,
            selEnd: start + b.length + body.length
        };
    }

    /** 切换行首前缀（标题 / 引用 / 无序列表 / 有序列表 / 任务列表） */
    function computeLinePrefix(text, selStart, selEnd, prefix) {
        var src = String(text == null ? '' : text);
        var start = Math.min(selStart, selEnd);
        var end = Math.max(selStart, selEnd);
        var lineStart = src.lastIndexOf('\n', start - 1) + 1;
        var lineEndIdx = src.indexOf('\n', end);
        var lineEnd = lineEndIdx < 0 ? src.length : lineEndIdx;
        var block = src.slice(lineStart, lineEnd);
        var lines = block.split('\n');
        var allHave = lines.every(function (l) { return l.indexOf(prefix) === 0; });

        var nextLines = lines.map(function (l, idx) {
            if (allHave) return l.slice(prefix.length);
            if (prefix === '1. ') return (idx + 1) + '. ' + l.replace(/^\d+\.\s+/, '');
            if (/^#{1,6}\s$/.test(prefix)) return prefix + l.replace(/^#{1,6}\s+/, '');
            return prefix + l;
        });

        var replaced = nextLines.join('\n');
        var nextText = src.slice(0, lineStart) + replaced + src.slice(lineEnd);
        var caret = lineStart + replaced.length;
        return { text: nextText, selStart: caret, selEnd: caret };
    }

    /** 计算某 1-based 行号对应的字符偏移 */
    function lineToOffset(text, lineNumber) {
        var src = String(text == null ? '' : text);
        var target = Math.max(1, parseInt(lineNumber, 10) || 1);
        if (target === 1) return 0;
        var idx = 0;
        var line = 1;
        while (line < target) {
            var next = src.indexOf('\n', idx);
            if (next < 0) return src.length;
            idx = next + 1;
            line += 1;
        }
        return idx;
    }

    /** 笔记内查找：返回所有匹配的 [{ start, end }] 数组 */
    function findMatches(text, query, caseSensitive) {
        var src = String(text == null ? '' : text);
        var q = String(query == null ? '' : query);
        if (!q) return [];
        var hay = caseSensitive ? src : src.toLowerCase();
        var needle = caseSensitive ? q : q.toLowerCase();
        var results = [];
        var from = 0;
        while (from <= hay.length - needle.length) {
            var hit = hay.indexOf(needle, from);
            if (hit < 0) break;
            results.push({ start: hit, end: hit + needle.length });
            from = hit + Math.max(1, needle.length);
            if (results.length >= 2000) break;
        }
        return results;
    }

    /** 笔记内全部替换：返回 { text, count } */
    function replaceAllMatches(text, query, replacement, caseSensitive) {
        var src = String(text == null ? '' : text);
        var rep = String(replacement == null ? '' : replacement);
        var matches = findMatches(src, query, caseSensitive);
        if (!matches.length) return { text: src, count: 0 };
        var parts = [];
        var last = 0;
        for (var i = 0; i < matches.length; i += 1) {
            parts.push(src.slice(last, matches[i].start));
            parts.push(rep);
            last = matches[i].end;
        }
        parts.push(src.slice(last));
        return { text: parts.join(''), count: matches.length };
    }

    /* ------------------------------------------------------------------ *
     * 3. DOM 控制器
     * ------------------------------------------------------------------ */
    function create(opts) {
        var o = opts || {};
        var textarea = o.textarea;
        var getNoteId = typeof o.getNoteId === 'function' ? o.getNoteId : function () { return null; };
        var isReadOnly = typeof o.isReadOnly === 'function' ? o.isReadOnly : function () { return false; };
        var onChange = typeof o.onChange === 'function' ? o.onChange : function () {};
        var onImageFile = typeof o.onImageFile === 'function' ? o.onImageFile : function () {};
        var onKeyBefore = typeof o.onKeyBefore === 'function' ? o.onKeyBefore : function () { return false; };
        var onEscape = typeof o.onEscape === 'function' ? o.onEscape : function () {};

        var history = createHistory(DEFAULT_MAX_HISTORY, DEFAULT_COALESCE_MS);
        var composing = false;
        var suppressInput = false;

        function currentId() {
            return getNoteId();
        }

        function ensureHistoryInitialized() {
            var id = currentId();
            if (!id || !textarea || history.has(id)) return;
            history.init(id, textarea.value, textarea.selectionStart || 0, textarea.selectionEnd || 0);
        }

        /** 统一事务写入：更新 textarea、写入独立历史栈、通知外部 */
        function applyEdit(nextText, selStart, selEnd, editOpts) {
            if (!textarea) return false;
            var eo = editOpts || {};
            var id = currentId();
            if (id && !eo.skipHistory) {
                ensureHistoryInitialized();
            }
            var scrollTop = textarea.scrollTop;
            var scrollLeft = textarea.scrollLeft;

            suppressInput = true;
            textarea.value = nextText;
            var s = Math.max(0, Math.min(nextText.length, typeof selStart === 'number' ? selStart : nextText.length));
            var e = Math.max(0, Math.min(nextText.length, typeof selEnd === 'number' ? selEnd : s));
            try { textarea.setSelectionRange(s, e); } catch (err) { /* ignore */ }
            textarea.scrollTop = scrollTop;
            textarea.scrollLeft = scrollLeft;
            suppressInput = false;

            if (id && !eo.skipHistory) {
                history.record(id, nextText, s, e, { force: eo.forceHistory !== false });
            }
            if (!eo.silent) {
                onChange(nextText, { fromHistory: !!eo.fromHistory });
            }
            return true;
        }

        function insertText(text, editOpts) {
            if (!textarea) return false;
            var s = textarea.selectionStart || 0;
            var e = textarea.selectionEnd || 0;
            var val = textarea.value;
            var ins = String(text == null ? '' : text);
            var next = val.slice(0, s) + ins + val.slice(e);
            var pos = s + ins.length;
            return applyEdit(next, pos, pos, editOpts);
        }

        function replaceRange(start, end, text, editOpts) {
            if (!textarea) return false;
            var val = textarea.value;
            var ins = String(text == null ? '' : text);
            var next = val.slice(0, start) + ins + val.slice(end);
            var pos = start + ins.length;
            return applyEdit(next, pos, pos, editOpts);
        }

        function wrapSelection(before, after, placeholder) {
            if (!textarea || isReadOnly()) return false;
            var res = computeWrap(textarea.value, textarea.selectionStart || 0, textarea.selectionEnd || 0, before, after, placeholder);
            return applyEdit(res.text, res.selStart, res.selEnd, { forceHistory: true });
        }

        function toggleLinePrefix(prefix) {
            if (!textarea || isReadOnly()) return false;
            var res = computeLinePrefix(textarea.value, textarea.selectionStart || 0, textarea.selectionEnd || 0, prefix);
            return applyEdit(res.text, res.selStart, res.selEnd, { forceHistory: true });
        }

        function undo() {
            if (!textarea || isReadOnly()) return false;
            var id = currentId();
            if (!id) return false;
            ensureHistoryInitialized();
            var prev = history.undo(id);
            if (!prev) return false;
            applyEdit(prev.text, prev.selStart, prev.selEnd, { skipHistory: true, fromHistory: true });
            return true;
        }

        function redo() {
            if (!textarea || isReadOnly()) return false;
            var id = currentId();
            if (!id) return false;
            var next = history.redo(id);
            if (!next) return false;
            applyEdit(next.text, next.selStart, next.selEnd, { skipHistory: true, fromHistory: true });
            return true;
        }

        function syncFromNote(noteId, text) {
            if (!textarea) return;
            var val = String(text == null ? '' : text);
            suppressInput = true;
            if (textarea.value !== val) textarea.value = val;
            suppressInput = false;
            if (noteId) {
                history.init(noteId, val, textarea.selectionStart || 0, textarea.selectionEnd || 0);
            }
        }

        function jumpToLine(lineNumber) {
            if (!textarea) return;
            var val = textarea.value || '';
            var offset = lineToOffset(val, lineNumber);
            var lineEnd = val.indexOf('\n', offset);
            if (lineEnd < 0) lineEnd = val.length;
            textarea.focus();
            try { textarea.setSelectionRange(offset, lineEnd); } catch (err) { /* ignore */ }
            /* 估算行高并滚动到视口上 1/3 处 */
            var style = global.getComputedStyle ? global.getComputedStyle(textarea) : null;
            var lh = (style && parseFloat(style.lineHeight)) || 24;
            var padTop = (style && parseFloat(style.paddingTop)) || 20;
            var targetY = Math.max(0, padTop + (Math.max(1, lineNumber) - 1) * lh - textarea.clientHeight * 0.28);
            textarea.scrollTop = targetY;
        }

        function getScrollRatio() {
            if (!textarea) return 0;
            var max = textarea.scrollHeight - textarea.clientHeight;
            return max > 0 ? textarea.scrollTop / max : 0;
        }

        function setScrollRatio(ratio) {
            if (!textarea) return;
            var max = textarea.scrollHeight - textarea.clientHeight;
            if (max > 0) textarea.scrollTop = Math.max(0, Math.min(max, ratio * max));
        }

        /* 绑定事件 */
        if (textarea) {
            textarea.addEventListener('compositionstart', function () {
                composing = true;
            });
            textarea.addEventListener('compositionend', function () {
                composing = false;
                var id = currentId();
                if (id && !suppressInput) {
                    history.record(id, textarea.value, textarea.selectionStart || 0, textarea.selectionEnd || 0, { force: false });
                    onChange(textarea.value, { fromComposition: true });
                }
            });

            textarea.addEventListener('input', function () {
                if (suppressInput) return;
                if (composing) {
                    onChange(textarea.value, { composing: true });
                    return;
                }
                var id = currentId();
                if (id) {
                    if (!history.has(id)) {
                        history.init(id, '', 0, 0);
                    }
                    history.record(id, textarea.value, textarea.selectionStart || 0, textarea.selectionEnd || 0, { force: false });
                }
                onChange(textarea.value, {});
            });

            textarea.addEventListener('keydown', function (event) {
                /* 中文/日文输入法组合期绝不拦截按键 */
                if (composing || event.isComposing || event.keyCode === 229) return;

                if (onKeyBefore(event)) return;
                if (isReadOnly()) return;

                var meta = event.ctrlKey || event.metaKey;
                var key = event.key;
                var lower = key ? key.toLowerCase() : '';

                /* 编辑器内撤销 / 重做（隔离于 store.undo） */
                if (meta && !event.altKey) {
                    if (lower === 'z' && !event.shiftKey) {
                        event.preventDefault();
                        event.stopPropagation();
                        undo();
                        return;
                    }
                    if ((lower === 'z' && event.shiftKey) || (lower === 'y' && !event.shiftKey)) {
                        event.preventDefault();
                        event.stopPropagation();
                        redo();
                        return;
                    }
                    if (lower === 'b' && !event.shiftKey) {
                        event.preventDefault();
                        wrapSelection('**', '**', '粗体');
                        return;
                    }
                    if (lower === 'i' && !event.shiftKey) {
                        event.preventDefault();
                        wrapSelection('*', '*', '斜体');
                        return;
                    }
                    if (key === '`') {
                        event.preventDefault();
                        wrapSelection('`', '`', '代码');
                        return;
                    }
                    if (lower === 'x' && event.shiftKey) {
                        event.preventDefault();
                        wrapSelection('~~', '~~', '删除线');
                        return;
                    }
                    if (lower === 'k' && !event.shiftKey) {
                        event.preventDefault();
                        var s = textarea.selectionStart || 0;
                        var e = textarea.selectionEnd || 0;
                        var sel = textarea.value.slice(s, e) || '链接文字';
                        var linkText = '[' + sel + '](https://)';
                        applyEdit(
                            textarea.value.slice(0, s) + linkText + textarea.value.slice(e),
                            s + sel.length + 3,
                            s + linkText.length - 1,
                            { forceHistory: true }
                        );
                        return;
                    }
                    return;
                }

                /* Alt+↑ / Alt+↓ 上下移动行 */
                if (event.altKey && !meta && (key === 'ArrowUp' || key === 'ArrowDown')) {
                    var moved = computeMoveLine(
                        textarea.value,
                        textarea.selectionStart || 0,
                        textarea.selectionEnd || 0,
                        key === 'ArrowUp' ? -1 : 1
                    );
                    if (moved) {
                        event.preventDefault();
                        applyEdit(moved.text, moved.selStart, moved.selEnd, { forceHistory: true });
                    }
                    return;
                }

                /* 智能列表/引用续行：务必 preventDefault() 彻底杜绝多空一行 */
                if (key === 'Enter' && !event.shiftKey && !event.altKey) {
                    var enterRes = computeEnter(textarea.value, textarea.selectionStart || 0, textarea.selectionEnd || 0);
                    if (enterRes) {
                        event.preventDefault();
                        applyEdit(enterRes.text, enterRes.selStart, enterRes.selEnd, { forceHistory: true });
                    }
                    return;
                }

                /* Tab / Shift+Tab 缩进与反缩进 */
                if (key === 'Tab' && !event.altKey) {
                    event.preventDefault();
                    var tabRes = computeTab(textarea.value, textarea.selectionStart || 0, textarea.selectionEnd || 0, event.shiftKey);
                    applyEdit(tabRes.text, tabRes.selStart, tabRes.selEnd, { forceHistory: true });
                    return;
                }

                /* 成对符号退格 */
                if (key === 'Backspace' && !event.altKey) {
                    var bsRes = computePairBackspace(textarea.value, textarea.selectionStart || 0, textarea.selectionEnd || 0);
                    if (bsRes) {
                        event.preventDefault();
                        applyEdit(bsRes.text, bsRes.selStart, bsRes.selEnd, { forceHistory: true });
                    }
                    return;
                }

                /* 自动成对补全 / 选区包裹 / 右括号跳过 */
                if (!event.altKey && key && key.length === 1 && (PAIRS[key] || CLOSERS[key])) {
                    var pairRes = computeAutoPair(textarea.value, textarea.selectionStart || 0, textarea.selectionEnd || 0, key);
                    if (pairRes) {
                        event.preventDefault();
                        applyEdit(pairRes.text, pairRes.selStart, pairRes.selEnd, { forceHistory: true });
                    }
                    return;
                }

                if (key === 'Escape') {
                    onEscape(event);
                }
            });

            textarea.addEventListener('paste', function (event) {
                var items = event.clipboardData && event.clipboardData.items;
                if (!items) return;
                for (var i = 0; i < items.length; i += 1) {
                    if (items[i].kind === 'file' && String(items[i].type || '').indexOf('image/') === 0) {
                        var file = items[i].getAsFile();
                        if (!file) continue;
                        event.preventDefault();
                        onImageFile(file);
                        return;
                    }
                }
            });

            textarea.addEventListener('dragover', function (event) {
                if (event.dataTransfer && event.dataTransfer.types &&
                    Array.prototype.indexOf.call(event.dataTransfer.types, 'Files') > -1) {
                    event.preventDefault();
                }
            });

            textarea.addEventListener('drop', function (event) {
                var files = event.dataTransfer && event.dataTransfer.files;
                if (!files || !files.length) return;
                for (var i = 0; i < files.length; i += 1) {
                    if (String(files[i].type || '').indexOf('image/') !== 0) continue;
                    event.preventDefault();
                    onImageFile(files[i]);
                    return;
                }
            });
        }

        return {
            applyEdit: applyEdit,
            insertText: insertText,
            replaceRange: replaceRange,
            wrapSelection: wrapSelection,
            toggleLinePrefix: toggleLinePrefix,
            undo: undo,
            redo: redo,
            canUndo: function () { return history.canUndo(currentId()); },
            canRedo: function () { return history.canRedo(currentId()); },
            syncFromNote: syncFromNote,
            dropHistory: function (noteId) { history.drop(noteId); },
            jumpToLine: jumpToLine,
            getScrollRatio: getScrollRatio,
            setScrollRatio: setScrollRatio,
            isComposing: function () { return composing; }
        };
    }

    NC.notesEditor = {
        create: create,
        ops: {
            createHistory: createHistory,
            computeEnter: computeEnter,
            computeTab: computeTab,
            computeMoveLine: computeMoveLine,
            computeAutoPair: computeAutoPair,
            computePairBackspace: computePairBackspace,
            computeWrap: computeWrap,
            computeLinePrefix: computeLinePrefix,
            renumberOrderedLines: renumberOrderedLines,
            lineToOffset: lineToOffset,
            findMatches: findMatches,
            replaceAllMatches: replaceAllMatches
        }
    };
})(window);
