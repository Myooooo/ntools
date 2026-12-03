/**
 * nc-select.js — 统一自绘下拉选择器（无依赖，主应用 / 邮箱 / 内置工具通用）
 * 挂载：NC.select / window.ncSelectEnhance
 *
 * 契约：
 *   - 保留原生 <select> 作为真实值源、表单语义与事件派发（input + change）
 *   - 触发层 .nc-select__trigger.nc-select 覆盖其上；浮层 .nc-select-pop append 到 body
 *   - 浮层自动计算触发源 transform-origin，支持键盘上下/Home/End/Enter/Esc/Tab 与触摸
 *   - 支持独立文档（无 NC.icons 时自动渲染内联 SVG 箭头与勾选图标）
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var SELECT_EXIT_MS = 120;
    var activeSelect = null;
    var selectSeq = 0;
    var observer = null;
    var initialized = false;
    var paused = false;
    var onBeforeOpenHook = null;

    function isMotionReduced() {
        try {
            if (document.documentElement.getAttribute('data-lite') === 'true') return true;
            if (NC.util && NC.util.prefersReducedMotion && NC.util.prefersReducedMotion()) return true;
            return !!(global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches);
        } catch (err) {
            return false;
        }
    }

    function closestEl(node, selector) {
        if (!node) return null;
        if (node.closest) return node.closest(selector);
        var cur = node;
        while (cur && cur.nodeType === 1) {
            if (cur.matches && cur.matches(selector)) return cur;
            cur = cur.parentNode;
        }
        return null;
    }

    function svgEl(kind) {
        var icons = NC.icons;
        if (icons && icons.el) {
            try { return icons.el(kind, 14); } catch (err) { /* fallback */ }
        }
        var ns = 'http://www.w3.org/2000/svg';
        var svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '14');
        svg.setAttribute('height', '14');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        var path = document.createElementNS(ns, 'path');
        path.setAttribute('d', kind === 'check' ? 'M20 6 9 17l-5-5' : 'm6 9 6 6 6-6');
        svg.appendChild(path);
        return svg;
    }

    function optionText(option) {
        if (!option) return '';
        var text = option.textContent;
        if (text == null || !String(text).replace(/\s+/g, ' ').trim()) {
            text = option.label || option.value || '';
        }
        return String(text).replace(/\s+/g, ' ').trim();
    }

    function optionDisabled(option) {
        if (!option) return true;
        if (option.disabled) return true;
        var parent = option.parentNode;
        return !!(parent && parent.tagName === 'OPTGROUP' && parent.disabled);
    }

    function selectLabel(select) {
        var aria = select.getAttribute('aria-label');
        if (aria && aria.trim()) return aria.trim();
        var labelledby = select.getAttribute('aria-labelledby');
        if (labelledby) {
            var parts = labelledby.split(/\s+/).map(function (id) {
                var node = document.getElementById(id);
                return node ? (node.textContent || '').trim() : '';
            }).filter(Boolean);
            if (parts.length) return parts.join(' ');
        }
        var id = select.id;
        if (id) {
            var nodes = document.querySelectorAll('label[for]');
            for (var i = 0; i < nodes.length; i += 1) {
                if (nodes[i].getAttribute('for') === id) return (nodes[i].textContent || '').trim();
            }
        }
        var parentLabel = closestEl(select, 'label');
        if (parentLabel) {
            var named = parentLabel.querySelector('.todo-composer__fieldlabel, .sp-label, .nc-label, .field__label');
            if (named) return (named.textContent || '').trim();
            return (parentLabel.textContent || '').trim();
        }
        var fieldWrap = closestEl(select, '.detail-field, .nc-field, .field');
        if (fieldWrap) {
            var fieldLabel = fieldWrap.querySelector('.nc-label, .sp-label, .field__label, label');
            if (fieldLabel) return (fieldLabel.textContent || '').trim();
        }
        return '选项';
    }

    function sync(state) {
        if (!state || !state.select) return;
        var select = state.select;
        var option = select.options.length ? select.options[select.selectedIndex] : null;
        var label = option ? optionText(option) : (select.getAttribute('data-placeholder') || '');
        state.text.textContent = label;
        state.trigger.setAttribute('data-value', select.value == null ? '' : String(select.value));
        state.trigger.classList.toggle('is-placeholder', !option && !!label);
        var title = select.getAttribute('title') || (option && option.getAttribute('title')) || '';
        if (title) state.trigger.setAttribute('title', title);
        else state.trigger.removeAttribute('title');
        state.wrap.classList.toggle('is-disabled', !!select.disabled);
        state.wrap.classList.toggle('filter-active', select.classList.contains('filter-active'));
        if (select.disabled && state.list) close(state, false);
        if (state.list) renderOptions(state);
    }

    function emitEvents(select) {
        ['input', 'change'].forEach(function (type) {
            var evt;
            try {
                evt = new global.Event(type, { bubbles: true });
            } catch (err) {
                evt = document.createEvent('HTMLEvents');
                evt.initEvent(type, true, false);
            }
            select.dispatchEvent(evt);
        });
    }

    function removeClosing() {
        Array.prototype.forEach.call(document.querySelectorAll('.nc-select-pop.is-closing'), function (node) {
            if (node.parentNode) node.parentNode.removeChild(node);
        });
    }

    function closeActive(focusBack) {
        if (activeSelect) close(activeSelect, !!focusBack);
    }

    function focusEl(node, preventScroll) {
        if (!node || typeof node.focus !== 'function') return;
        try { node.focus({ preventScroll: !!preventScroll }); } catch (err) {
            try { node.focus(); } catch (ignore) { /* ignore */ }
        }
    }

    function close(state, focusBack) {
        if (!state || !state.list) return;
        var select = state.select;
        var pop = state.list;
        state.list = null;
        state.optionEls = [];
        state.activeIndex = -1;
        state.wrap.classList.remove('is-open');
        if (activeSelect === state) {
            activeSelect = null;
            document.removeEventListener('mousedown', onOutside, true);
            document.removeEventListener('keydown', onKeydown, true);
            global.removeEventListener('resize', onViewportChange);
            document.removeEventListener('scroll', onViewportChange, true);
        }
        pop.classList.remove('is-open');
        pop.classList.add('is-closing');
        var wait = isMotionReduced() ? 0 : SELECT_EXIT_MS;
        setTimeout(function () {
            if (pop.parentNode) pop.parentNode.removeChild(pop);
        }, wait);
        if (focusBack && select && !select.disabled) focusEl(select, true);
    }

    function findInitialIndex(state, mode) {
        var options = state.select.options;
        var i;
        if (!options.length) return -1;
        if (mode === 'first') {
            for (i = 0; i < options.length; i += 1) {
                if (!optionDisabled(options[i])) return i;
            }
            return -1;
        }
        if (mode === 'last') {
            for (i = options.length - 1; i >= 0; i -= 1) {
                if (!optionDisabled(options[i])) return i;
            }
            return -1;
        }
        var selected = state.select.selectedIndex;
        if (selected >= 0 && selected < options.length && !optionDisabled(options[selected])) return selected;
        for (i = 0; i < options.length; i += 1) {
            if (!optionDisabled(options[i])) return i;
        }
        return -1;
    }

    function scrollRowIntoView(state, row) {
        if (!state.list || !row) return;
        var list = state.list;
        var top = row.offsetTop;
        var bottom = top + row.offsetHeight;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (bottom > list.scrollTop + list.clientHeight) {
            list.scrollTop = bottom - list.clientHeight;
        }
    }

    function setActiveOption(state, index, focus) {
        if (!state || !state.list) return false;
        var option = state.select.options[index];
        if (!option || optionDisabled(option)) return false;
        state.activeIndex = index;
        Array.prototype.forEach.call(state.optionEls, function (row) {
            if (row) row.classList.remove('is-active');
        });
        var row = state.optionEls[index];
        if (!row) return false;
        row.classList.add('is-active');
        if (focus) {
            focusEl(row, true);
            scrollRowIntoView(state, row);
        }
        return true;
    }

    function moveActive(state, delta) {
        var options = state.select.options;
        var count = options.length;
        if (!count) return;
        var index = state.activeIndex;
        if (index < 0 || index >= count) index = delta > 0 ? -1 : 0;
        for (var step = 0; step < count; step += 1) {
            index = (index + delta + count) % count;
            if (!optionDisabled(options[index])) {
                setActiveOption(state, index, true);
                return;
            }
        }
    }

    function chooseOption(state, index) {
        if (!state || !state.select) return;
        var select = state.select;
        var option = select.options[index];
        if (!option || optionDisabled(option)) return;
        state.activeIndex = index;
        if (select.selectedIndex !== index) {
            select.selectedIndex = index;
            emitEvents(select);
        }
        sync(state);
        close(state, true);
    }

    function renderOptions(state) {
        var list = state.list;
        if (!list) return;
        var hadFocus = list.contains(document.activeElement);
        var optionEls = [];
        list.textContent = '';

        function addOption(option) {
            var index = option.index;
            var row = document.createElement('div');
            row.className = 'nc-select-pop__option';
            row.id = list.id + '-option-' + index;
            row.setAttribute('role', 'option');
            row.setAttribute('tabindex', '-1');
            row.setAttribute('data-index', String(index));
            row.setAttribute('aria-selected', option.selected ? 'true' : 'false');
            if (option.selected) row.classList.add('is-selected');
            if (optionDisabled(option)) {
                row.classList.add('is-disabled');
                row.setAttribute('aria-disabled', 'true');
            }
            var check = document.createElement('span');
            check.className = 'nc-select-pop__check';
            check.setAttribute('aria-hidden', 'true');
            if (option.selected) check.appendChild(svgEl('check'));
            row.appendChild(check);
            var label = document.createElement('span');
            label.className = 'nc-select-pop__label';
            label.textContent = optionText(option);
            row.title = label.textContent;
            row.appendChild(label);
            row.addEventListener('click', function (event) {
                event.preventDefault();
                event.stopPropagation();
                chooseOption(state, index);
            });
            list.appendChild(row);
            optionEls[index] = row;
        }

        Array.prototype.forEach.call(state.select.children, function (child) {
            if (!child || child.nodeType !== 1) return;
            if (child.tagName === 'OPTGROUP') {
                var groupLabel = child.getAttribute('label') || child.label || '';
                if (groupLabel) {
                    var group = document.createElement('div');
                    group.className = 'nc-select-pop__group';
                    group.textContent = groupLabel;
                    list.appendChild(group);
                }
                Array.prototype.forEach.call(child.children, function (option) {
                    if (option.tagName === 'OPTION') addOption(option);
                });
            } else if (child.tagName === 'OPTION') {
                addOption(child);
            }
        });

        if (!optionEls.length) {
            var empty = document.createElement('div');
            empty.className = 'nc-select-pop__empty';
            empty.textContent = '暂无选项';
            list.appendChild(empty);
        }

        state.optionEls = optionEls;
        if (state.activeIndex >= 0 && state.optionEls[state.activeIndex]) {
            state.optionEls[state.activeIndex].classList.add('is-active');
            if (hadFocus) {
                focusEl(state.optionEls[state.activeIndex], true);
                scrollRowIntoView(state, state.optionEls[state.activeIndex]);
            }
        }
    }

    function measureOptionsWidth(state) {
        var list = state && state.list;
        if (!list) return 0;
        var labels = list.querySelectorAll('.nc-select-pop__label');
        if (!labels.length) return 0;
        var sample = labels[0];
        var style = global.getComputedStyle(sample);
        var canvas = measureOptionsWidth._canvas;
        if (!canvas) {
            canvas = document.createElement('canvas');
            measureOptionsWidth._canvas = canvas;
        }
        var ctx = canvas.getContext && canvas.getContext('2d');
        if (!ctx) return 0;
        ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(' ');
        var max = 0;
        for (var i = 0; i < labels.length; i += 1) {
            var w = ctx.measureText(labels[i].textContent || '').width;
            if (w > max) max = w;
        }
        return Math.ceil(max) + 51;
    }

    function positionList(state) {
        if (!state || !state.list) return;
        var list = state.list;
        var rect = state.wrap.getBoundingClientRect();
        var vw = global.innerWidth || document.documentElement.clientWidth || 0;
        var vh = global.innerHeight || document.documentElement.clientHeight || 0;
        if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) {
            close(state, false);
            return;
        }
        var maxWidth = Math.max(160, Math.min(vw - 16, 640));
        var desired = Math.max(rect.width, measureOptionsWidth(state));
        var width = Math.max(140, Math.min(desired, maxWidth));
        list.style.width = width + 'px';
        list.style.maxHeight = Math.min(320, vh - 16) + 'px';
        var listHeight = list.offsetHeight;
        var spaceBelow = vh - rect.bottom - 8;
        var spaceAbove = rect.top - 8;
        var openAbove = listHeight > spaceBelow && spaceAbove > spaceBelow;
        var available = Math.max(80, openAbove ? spaceAbove : spaceBelow);
        if (listHeight > available) {
            list.style.maxHeight = available + 'px';
            listHeight = list.offsetHeight;
        }
        var top = openAbove ? rect.top - listHeight - 4 : rect.bottom + 4;
        top = Math.max(8, Math.min(top, vh - listHeight - 8));
        var left = Math.min(Math.max(8, rect.left), Math.max(8, vw - width - 8));
        list.style.left = Math.round(left) + 'px';
        list.style.top = Math.round(top) + 'px';
        list.classList.toggle('is-above', openAbove);
        var originX = Math.max(0, Math.min(width, (rect.left + rect.width / 2) - left));
        list.style.transformOrigin = Math.round(originX) + 'px ' + (openAbove ? '100%' : '0%');
    }

    function onOutside(event) {
        var state = activeSelect;
        if (!state || !state.list) return;
        var target = event.target;
        if (!target) return;
        if (state.list.contains(target) || state.wrap.contains(target)) return;
        var label = closestEl(target, 'label');
        if (label && (label.control === state.select ||
            (state.select.id && label.getAttribute('for') === state.select.id) ||
            label.contains(state.select))) {
            return;
        }
        close(state, false);
    }

    function onKeydown(event) {
        var state = activeSelect;
        if (!state || !state.list) return;
        var key = event.key;
        if (key === 'Escape' || key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            close(state, true);
            return;
        }
        if (key === 'ArrowDown') {
            event.preventDefault();
            event.stopPropagation();
            moveActive(state, 1);
            return;
        }
        if (key === 'ArrowUp') {
            event.preventDefault();
            event.stopPropagation();
            moveActive(state, -1);
            return;
        }
        if (key === 'Home') {
            event.preventDefault();
            event.stopPropagation();
            var first = findInitialIndex(state, 'first');
            if (first >= 0) setActiveOption(state, first, true);
            return;
        }
        if (key === 'End') {
            event.preventDefault();
            event.stopPropagation();
            var last = findInitialIndex(state, 'last');
            if (last >= 0) setActiveOption(state, last, true);
            return;
        }
        if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
            event.preventDefault();
            event.stopPropagation();
            chooseOption(state, state.activeIndex);
            return;
        }
        event.stopPropagation();
    }

    function onViewportChange(event) {
        var state = activeSelect;
        if (!state || !state.list) return;
        if (event && event.type === 'scroll' && event.target && state.list.contains(event.target)) return;
        positionList(state);
    }

    function open(state, mode) {
        var select = state.select;
        if (!select || select.disabled) return;
        if (!select.isConnected && !document.documentElement.contains(select)) return;
        if (activeSelect === state && state.list) return;
        sync(state);
        if (activeSelect) close(activeSelect, false);
        removeClosing();
        if (typeof onBeforeOpenHook === 'function') {
            try { onBeforeOpenHook(); } catch (err) { /* ignore */ }
        }

        var pop = document.createElement('div');
        pop.className = 'nc-select-pop nc-material-float';
        pop.id = 'nc-select-pop-' + (++selectSeq);
        pop.setAttribute('role', 'listbox');
        pop.setAttribute('aria-label', selectLabel(select));
        pop.setAttribute('tabindex', '-1');
        try {
            pop.style.fontSize = getComputedStyle(state.trigger).fontSize;
        } catch (err) { /* ignore */ }
        state.list = pop;
        state.optionEls = [];
        state.activeIndex = -1;
        document.body.appendChild(pop);
        renderOptions(state);
        positionList(state);
        void pop.offsetWidth;
        pop.classList.add('is-open');
        state.wrap.classList.add('is-open');
        activeSelect = state;

        document.addEventListener('mousedown', onOutside, true);
        document.addEventListener('keydown', onKeydown, true);
        global.addEventListener('resize', onViewportChange);
        document.addEventListener('scroll', onViewportChange, true);

        var initial = findInitialIndex(state, mode === 'last' ? 'last' : 'selected');
        if (initial >= 0) setActiveOption(state, initial, true);
        else focusEl(pop, true);
    }

    function toggle(state) {
        if (!state) return;
        if (activeSelect === state && state.list) {
            close(state, true);
            return;
        }
        open(state);
    }

    function enhanceSelect(select) {
        if (!select || select.tagName !== 'SELECT') return null;
        if (select.__ncSelect) return select.__ncSelect;
        if (select.getAttribute('data-nc-select-enhanced') === '1') return select.__ncSelect || null;
        if (select.getAttribute('data-nc-select-skip') === '1') return null;
        if (select.multiple) return null;
        var size = parseInt(select.getAttribute('size'), 10);
        if (!isNaN(size) && size > 1) return null;
        if (closestEl(select, '.nc-select-pop')) return null;
        if (!select.parentNode) return null;

        select.setAttribute('data-nc-select-enhanced', '1');

        var wrap = document.createElement('span');
        wrap.className = 'nc-select-wrap';
        wrap.setAttribute('data-nc-select-wrap', '1');
        if (select.classList.contains('filter-sel')) wrap.classList.add('filter-sel');
        select.parentNode.insertBefore(wrap, select);
        wrap.appendChild(select);

        var trigger = document.createElement('span');
        trigger.className = 'nc-select__trigger nc-select';
        trigger.setAttribute('aria-hidden', 'true');

        var textEl = document.createElement('span');
        textEl.className = 'nc-select__text';
        trigger.appendChild(textEl);

        var chevron = svgEl('chevron-down');
        chevron.classList.add('nc-select__chevron');
        trigger.appendChild(chevron);
        wrap.appendChild(trigger);

        var state = {
            select: select,
            wrap: wrap,
            trigger: trigger,
            text: textEl,
            list: null,
            optionEls: [],
            activeIndex: -1,
            lastTouchAt: 0,
            sync: function () { sync(state); },
            open: function (mode) { open(state, mode); },
            close: function (focusBack) { close(state, focusBack); }
        };
        select.__ncSelect = state;

        try {
            var proto = global.HTMLSelectElement && global.HTMLSelectElement.prototype;
            var valDesc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
            if (valDesc && valDesc.get && valDesc.set) {
                Object.defineProperty(select, 'value', {
                    configurable: true,
                    enumerable: false,
                    get: function () { return valDesc.get.call(this); },
                    set: function (v) { valDesc.set.call(this, v); sync(state); }
                });
            }
            var idxDesc = proto && Object.getOwnPropertyDescriptor(proto, 'selectedIndex');
            if (idxDesc && idxDesc.get && idxDesc.set) {
                Object.defineProperty(select, 'selectedIndex', {
                    configurable: true,
                    enumerable: false,
                    get: function () { return idxDesc.get.call(this); },
                    set: function (v) { idxDesc.set.call(this, v); sync(state); }
                });
            }
        } catch (err) { /* fallback to change/open sync */ }

        select.addEventListener('change', function () { sync(state); });
        select.addEventListener('input', function () { sync(state); });
        select.addEventListener('mousedown', function (event) {
            if (select.disabled) return;
            event.preventDefault();
            focusEl(select, true);
        });
        select.addEventListener('click', function (event) {
            if (select.disabled) return;
            if (Date.now() - (state.lastTouchAt || 0) < 700) {
                event.preventDefault();
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            toggle(state);
        });
        select.addEventListener('keydown', function (event) {
            if (select.disabled) return;
            var key = event.key;
            if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' ||
                key === ' ' || key === 'Spacebar' || key === 'F4') {
                event.preventDefault();
                event.stopPropagation();
                open(state, key === 'ArrowUp' ? 'last' : 'selected');
            }
        });
        select.addEventListener('touchstart', function (event) {
            if (select.disabled) return;
            if (event.touches && event.touches.length > 1) return;
            event.preventDefault();
            state.lastTouchAt = Date.now();
            focusEl(select, true);
            toggle(state);
        }, { passive: false });

        if (global.MutationObserver) {
            var optObs = new MutationObserver(function () { sync(state); });
            optObs.observe(select, {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: ['disabled', 'selected', 'value', 'label', 'title']
            });
            state.optionObserver = optObs;
        }

        sync(state);
        return state;
    }

    function enhanceSelects(root) {
        var scope = root || document;
        if (!scope || !scope.querySelectorAll) return;
        if (scope.tagName === 'SELECT') {
            enhanceSelect(scope);
            return;
        }
        var nodes = scope.querySelectorAll('select:not([data-nc-select-enhanced])');
        Array.prototype.forEach.call(nodes, function (select) {
            try { enhanceSelect(select); } catch (err) { /* ignore */ }
        });
    }

    function startObserver() {
        if (observer || !document.body || !global.MutationObserver) return;
        observer = new MutationObserver(function (mutations) {
            Array.prototype.forEach.call(mutations, function (mutation) {
                try {
                    if (mutation.type === 'attributes') {
                        var owner = mutation.target;
                        if (owner && owner.tagName !== 'SELECT') owner = closestEl(owner, 'select');
                        if (owner && owner.__ncSelect) owner.__ncSelect.sync();
                        return;
                    }
                    if (mutation.addedNodes && mutation.addedNodes.length) {
                        Array.prototype.forEach.call(mutation.addedNodes, function (node) {
                            if (!node || node.nodeType !== 1) return;
                            if (node.tagName === 'SELECT') { enhanceSelect(node); return; }
                            if (node.querySelector && node.querySelector('select:not([data-nc-select-enhanced])')) {
                                enhanceSelects(node);
                            }
                        });
                    }
                    if (mutation.removedNodes && mutation.removedNodes.length && activeSelect) {
                        Array.prototype.forEach.call(mutation.removedNodes, function (node) {
                            if (node && node.nodeType === 1 && node.contains && node.contains(activeSelect.select)) {
                                close(activeSelect, false);
                            }
                        });
                    }
                } catch (err) { /* ignore */ }
            });
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['disabled', 'class', 'title', 'aria-label', 'aria-labelledby', 'multiple', 'size', 'data-placeholder']
        });
    }

    function pauseObserver() {
        paused = true;
        if (observer) observer.disconnect();
    }

    function resumeObserver() {
        if (!paused) return;
        paused = false;
        if (!observer || !document.body) return;
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['disabled', 'class', 'title', 'aria-label', 'aria-labelledby', 'multiple', 'size', 'data-placeholder']
        });
        enhanceSelects(document);
    }

    function init() {
        if (initialized) return;
        initialized = true;
        enhanceSelects(document);
        startObserver();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }

    NC.select = {
        enhance: enhanceSelect,
        enhanceAll: enhanceSelects,
        closeActive: closeActive,
        pauseObserver: pauseObserver,
        resumeObserver: resumeObserver,
        setOnBeforeOpen: function (fn) { onBeforeOpenHook = typeof fn === 'function' ? fn : null; }
    };
    global.ncSelectEnhance = enhanceSelects;
})(window);
