/**
 * notes-render.js — 笔记本 Markdown 渲染器
 * 经典脚本，挂载：NC.notesRender
 *
 * 职责：
 *  - [[wikilink]] / ![[图片]] / [[todo:...]] / [[note:...]] 解析与渲染
 *  - Obsidian Callout 提示卡片（> [!note|tip|info|warning|danger|todo|quote|example][+|-]）
 *  - 可点击的任务列表复选框（写回原 Markdown 对应行，跳过围栏代码块）
 *  - DOMPurify 净化、外链安全处理、本地 Blob 图片水合与灯箱预览
 *  - 代码高亮 / KaTeX 增强（复用 NC.mdEnhance）
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var RENDER_CHAR_LIMIT = 400000;
    var extensionsInstalled = false;
    var activeStoreRef = null;

    var CALLOUT_META = {
        note:    { label: '笔记',   tone: 'accent',  glyph: '✎' },
        info:    { label: '信息',   tone: 'accent',  glyph: 'ℹ' },
        todo:    { label: '待办',   tone: 'accent',  glyph: '☑' },
        tip:     { label: '提示',   tone: 'success', glyph: '✦' },
        success: { label: '完成',   tone: 'success', glyph: '✓' },
        warning: { label: '注意',   tone: 'warning', glyph: '!' },
        caution: { label: '注意',   tone: 'warning', glyph: '!' },
        danger:  { label: '警告',   tone: 'danger',  glyph: '✕' },
        bug:     { label: '缺陷',   tone: 'danger',  glyph: '✕' },
        quote:   { label: '引用',   tone: 'neutral', glyph: '❝' },
        example: { label: '示例',   tone: 'neutral', glyph: '§' }
    };

    function escapeHtml(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function escapeAttr(text) {
        return escapeHtml(text).replace(/`/g, '&#96;');
    }

    /** 解析 Obsidian Callout 首行语法：[!type][+|-] 可选标题 */
    function parseCalloutHeader(line) {
        var m = /^\s*\[!([a-zA-Z]+)\]([+-])?(?:[ \t]+(.*))?$/.exec(String(line || ''));
        if (!m) return null;
        var rawType = m[1].toLowerCase();
        var meta = CALLOUT_META[rawType] || { label: rawType.toUpperCase(), tone: 'accent', glyph: '✦' };
        var fold = m[2] || ''; // '+' 默认展开可折叠，'-' 默认折叠，'' 不可折叠
        var title = (m[3] || '').trim() || meta.label;
        return {
            type: rawType,
            tone: meta.tone,
            glyph: meta.glyph,
            fold: fold,
            title: title
        };
    }

    /** 切换 Markdown 原文中第 taskIndex（0-based）个任务复选框的状态，自动跳过围栏代码块 */
    function toggleTaskInMarkdown(markdown, taskIndex, checked) {
        var src = String(markdown == null ? '' : markdown);
        if (typeof taskIndex !== 'number' || taskIndex < 0) return null;
        var lines = src.split('\n');
        var inFence = false;
        var fenceChar = '';
        var idx = 0;

        for (var i = 0; i < lines.length; i += 1) {
            var line = lines[i];
            var fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
            if (fenceMatch) {
                var ch = fenceMatch[1].charAt(0);
                if (!inFence) { inFence = true; fenceChar = ch; }
                else if (fenceChar === ch) { inFence = false; fenceChar = ''; }
                continue;
            }
            if (inFence) continue;

            var m = /^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\]\s+.*)$/.exec(line);
            if (m) {
                if (idx === taskIndex) {
                    var nextMark = checked ? 'x' : ' ';
                    if (m[2].toLowerCase() === nextMark) return null;
                    lines[i] = m[1] + nextMark + m[3];
                    return lines.join('\n');
                }
                idx += 1;
            }
        }
        return null;
    }

    /** 后处理 DOM 中的 blockquote，将符合 [!type] 语法的块升级为 Callout 卡片 */
    function enhanceCallouts(host) {
        if (!host) return;
        var quotes = host.querySelectorAll('blockquote');
        for (var i = 0; i < quotes.length; i += 1) {
            var bq = quotes[i];
            var firstP = bq.firstElementChild;
            if (!firstP || firstP.tagName !== 'P') continue;
            var rawHtml = firstP.innerHTML || '';
            var brIdx = rawHtml.search(/<br\s*\/?>|\n/i);
            var firstLineHtml = brIdx > -1 ? rawHtml.slice(0, brIdx) : rawHtml;
            var restHtml = brIdx > -1 ? rawHtml.slice(brIdx).replace(/^(?:<br\s*\/?>|\n)+/i, '') : '';

            /* 从首行纯文本解析 Callout 头 */
            var temp = document.createElement('div');
            temp.innerHTML = firstLineHtml;
            var info = parseCalloutHeader(temp.textContent || '');
            if (!info) continue;

            var foldable = info.fold === '+' || info.fold === '-';
            var card = document.createElement(foldable ? 'details' : 'div');
            card.className = 'note-callout note-callout--' + info.tone;
            card.setAttribute('data-callout', info.type);
            if (foldable && info.fold === '+') card.setAttribute('open', '');

            var head = document.createElement(foldable ? 'summary' : 'div');
            head.className = 'note-callout__head';
            var glyph = document.createElement('span');
            glyph.className = 'note-callout__glyph';
            glyph.setAttribute('aria-hidden', 'true');
            glyph.textContent = info.glyph;
            var titleEl = document.createElement('span');
            titleEl.className = 'note-callout__title';
            titleEl.textContent = info.title;
            head.appendChild(glyph);
            head.appendChild(titleEl);
            card.appendChild(head);

            var body = document.createElement('div');
            body.className = 'note-callout__body';
            if (restHtml.trim()) {
                var p = document.createElement('p');
                p.innerHTML = restHtml;
                body.appendChild(p);
            }
            while (firstP.nextSibling) {
                body.appendChild(firstP.nextSibling);
            }
            if (body.childNodes.length) card.appendChild(body);

            if (bq.parentNode) bq.parentNode.replaceChild(card, bq);
        }
    }

    /** 启用预览区任务复选框交互，并标注序号 */
    function enhanceCheckboxes(host, interactive) {
        if (!host) return;
        var inputs = host.querySelectorAll('li input[type="checkbox"]');
        var idx = 0;
        for (var i = 0; i < inputs.length; i += 1) {
            var cb = inputs[i];
            if (cb.closest && cb.closest('.nc-ref--todo')) continue;
            cb.classList.add('note-task-check');
            cb.setAttribute('data-task-index', String(idx));
            if (interactive) {
                cb.removeAttribute('disabled');
            }
            if (cb.parentNode && cb.parentNode.tagName === 'LI') {
                cb.parentNode.classList.add('note-task-item');
                if (cb.checked) cb.parentNode.classList.add('is-done');
            }
            idx += 1;
        }
    }

    /** [[标题]] / [[标题|别名]] / [[标题#小节]] / ![[图片]] 渲染成可点击元素 */
    function ensureMarkedExtensions() {
        if (extensionsInstalled) return;
        if (!global.marked || typeof global.marked.use !== 'function') return;
        extensionsInstalled = true;
        global.marked.use({
            extensions: [{
                name: 'noteWikiLink',
                level: 'inline',
                start: function (src) {
                    if (NC._markedWikiMode !== 'notes') return undefined;
                    var a = src.indexOf('[[');
                    var b = src.indexOf('![[');
                    if (a < 0 && b < 0) return undefined;
                    if (a < 0) return b;
                    if (b < 0) return a;
                    return Math.min(a, b);
                },
                tokenizer: function (src) {
                    if (NC._markedWikiMode !== 'notes') return undefined;
                    var match = /^(!?)\[\[([^\[\]\n]{1,300})\]\]/.exec(src);
                    if (!match) return undefined;
                    var inner = match[2];
                    var alias = '';
                    var anchor = '';
                    var pipe = inner.indexOf('|');
                    if (pipe > -1) {
                        alias = inner.slice(pipe + 1).trim();
                        inner = inner.slice(0, pipe);
                    }
                    var hash = inner.indexOf('#');
                    if (hash > -1) {
                        anchor = inner.slice(hash + 1).trim();
                        inner = inner.slice(0, hash);
                    }
                    return {
                        type: 'noteWikiLink',
                        raw: match[0],
                        target: inner.trim(),
                        alias: alias,
                        anchor: anchor,
                        embed: match[1] === '!'
                    };
                },
                renderer: function (token) {
                    var store = activeStoreRef || (NC.store && NC.store.notes);
                    var ref = NC.refs && typeof NC.refs.parseRef === 'function' ? NC.refs.parseRef(token.raw || '') : null;
                    if (ref && (ref.type === 'todo' || (ref.type === 'note' && ref.id)) && typeof NC.refs.chipHtml === 'function') {
                        return NC.refs.chipHtml(ref, { notes: store, todo: NC.store && NC.store.todo });
                    }
                    var label = token.alias || token.target || token.anchor || '';
                    var resolvedId = (store && token.target) ? store.resolveTitle(token.target) : null;
                    var cls = (token.embed ? 'note-embed' : 'note-link') + (resolvedId ? '' : ' is-unresolved');
                    var hint = resolvedId ? '' : '未创建，点击新建';
                    if (token.embed) {
                        return '<span class="note-embed" data-file="' + escapeAttr(token.target) + '">' +
                            escapeHtml(token.target) + '</span>';
                    }
                    return '<span class="' + cls + '" role="link" tabindex="0"' +
                        ' data-note="' + escapeAttr(token.target) + '"' +
                        (token.anchor ? ' data-anchor="' + escapeAttr(token.anchor) + '"' : '') +
                        (resolvedId ? ' data-id="' + escapeAttr(resolvedId) + '"' : '') +
                        (hint ? ' title="' + escapeAttr(hint) + '"' : '') +
                        '>' + escapeHtml(label) + '</span>';
                }
            }]
        });
    }

    /** 把 ![[文件名]] 的占位换成真实 Blob 图片 */
    function hydrateEmbeds(host, store) {
        if (!host || !store) return;
        var slots = host.querySelectorAll('.note-embed[data-file]');
        for (var i = 0; i < slots.length; i += 1) {
            (function (slot) {
                var name = slot.getAttribute('data-file');
                var record = store.resolveFile(name);
                if (!record) return;
                store.getFileUrl(record.id).then(function (url) {
                    if (!url || !slot.parentNode) return;
                    var img = document.createElement('img');
                    img.src = url;
                    img.alt = name;
                    img.loading = 'lazy';
                    img.className = 'note-img';
                    img.title = '点击放大查看';
                    slot.parentNode.replaceChild(img, slot);
                });
            })(slots[i]);
        }
    }

    function render(host, text, opts) {
        if (!host) return;
        var o = opts || {};
        var store = o.store || (NC.store && NC.store.notes);
        var interactiveTasks = o.interactiveTasks !== false;
        activeStoreRef = store;

        var source = String(text == null ? '' : text);
        if (!source.trim()) {
            host.innerHTML = '<p class="nc-field-hint">这篇笔记还是空的，切到编辑模式开始写。</p>';
            return;
        }
        var truncated = false;
        if (source.length > RENDER_CHAR_LIMIT) {
            source = source.slice(0, RENDER_CHAR_LIMIT);
            truncated = true;
        }
        try {
            ensureMarkedExtensions();
            NC._markedWikiMode = 'notes';
            if (global.marked && global.marked.setOptions) {
                global.marked.setOptions({ gfm: true, breaks: true });
            }
            var html = global.marked ? global.marked.parse(source) : escapeHtml(source);
            NC._markedWikiMode = null;
            if (global.DOMPurify && typeof global.DOMPurify.sanitize === 'function') {
                html = global.DOMPurify.sanitize(html, {
                    USE_PROFILES: { html: true },
                    ADD_ATTR: ['target', 'rel', 'data-note', 'data-anchor', 'data-id', 'data-file', 'data-line', 'role', 'tabindex'],
                    FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'video', 'audio', 'select', 'textarea'],
                    FORBID_ATTR: ['style']
                });
            } else {
                html = escapeHtml(source);
            }
            host.innerHTML = html;
            if (truncated) {
                var note = document.createElement('p');
                note.className = 'nc-field-hint';
                note.textContent = '笔记过大，预览仅渲染前 ' + RENDER_CHAR_LIMIT + ' 个字符（保存不受影响）。';
                host.appendChild(note);
            }

            enhanceCallouts(host);
            enhanceCheckboxes(host, interactiveTasks);

            var links = host.querySelectorAll('a[href]');
            for (var i = 0; i < links.length; i += 1) {
                if (/^https?:/i.test(links[i].getAttribute('href') || '')) {
                    links[i].setAttribute('target', '_blank');
                    links[i].setAttribute('rel', 'noopener noreferrer');
                }
            }
            hydrateEmbeds(host, store);
            var images = host.querySelectorAll('img[src]');
            for (var j = 0; j < images.length; j += 1) {
                var imgSrc = images[j].getAttribute('src') || '';
                if (/^https?:/i.test(imgSrc)) {
                    var fallbackLink = document.createElement('a');
                    fallbackLink.href = imgSrc;
                    fallbackLink.target = '_blank';
                    fallbackLink.rel = 'noopener noreferrer';
                    fallbackLink.textContent = '[外链图片] ' + (images[j].getAttribute('alt') || imgSrc);
                    if (images[j].parentNode) images[j].parentNode.replaceChild(fallbackLink, images[j]);
                }
            }
            if (NC.mdEnhance && typeof NC.mdEnhance.enhance === 'function') {
                NC.mdEnhance.enhance(host);
            }
        } catch (err) {
            host.textContent = '渲染失败：' + (err && err.message ? err.message : String(err));
        } finally {
            NC._markedWikiMode = null;
            activeStoreRef = null;
        }
    }

    NC.notesRender = {
        render: render,
        escapeHtml: escapeHtml,
        escapeAttr: escapeAttr,
        parseCalloutHeader: parseCalloutHeader,
        toggleTaskInMarkdown: toggleTaskInMarkdown
    };
})(window);
