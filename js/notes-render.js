/**
 * notes-render.js — 笔记本 Markdown 渲染器
 * 经典脚本，挂载：NC.notesRender
 *
 * 职责：
 *  - [[wikilink]] / ![[图片]] / [[todo:...]] / [[note:...]] 解析与渲染
 *  - DOMPurify 净化与外链安全处理
 *  - 本地 Blob 图片水合
 *  - 代码高亮 / KaTeX 增强（复用 NC.mdEnhance）
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var RENDER_CHAR_LIMIT = 400000;
    var extensionsInstalled = false;
    var activeStoreRef = null;

    function escapeHtml(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function escapeAttr(text) {
        return escapeHtml(text).replace(/`/g, '&#96;');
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
                    var i = src.indexOf('[[');
                    return i < 0 ? undefined : i;
                },
                tokenizer: function (src) {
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
                    slot.parentNode.replaceChild(img, slot);
                });
            })(slots[i]);
        }
    }

    function render(host, text, opts) {
        if (!host) return;
        var o = opts || {};
        var store = o.store || (NC.store && NC.store.notes);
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
            if (global.marked && global.marked.setOptions) {
                global.marked.setOptions({ gfm: true, breaks: true });
            }
            var html = global.marked ? global.marked.parse(source) : escapeHtml(source);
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
        }
    }

    NC.notesRender = {
        render: render,
        escapeHtml: escapeHtml,
        escapeAttr: escapeAttr
    };
})(window);
