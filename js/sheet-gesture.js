/**
 * sheet-gesture.js — iOS 级可打断抽屉手势 + 移动端软键盘避让
 * 挂载：NC.sheetGesture
 *
 * 特性：
 *   - 1:1 Pointer Events + setPointerCapture 跟手拖拽（直写 transform，不改父级 CSS 变量）
 *   - 反向越界 Apple 橡皮筋阻尼 rubberband(overshoot, dim, 0.55)
 *   - 松手指数衰减速度投影 project(v, 0.996) 决定提交关闭或弹性回弹
 *   - 可随时中途再次抓起中断动画，读取实时计算 transform 接续
 *   - Lite / prefers-reduced-motion / 非激活态自动旁路，零额外开销
 * 兼容：Chromium 102+ / Safari 16+
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var SHEET_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
    var ATTACHED = [];

    function isDisabledNow() {
        try {
            if (document.documentElement.getAttribute('data-lite') === 'true') return true;
            if (global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)').matches) return true;
        } catch (err) { /* ignore */ }
        return false;
    }

    function rubberband(overshoot, dim, constant) {
        var c = constant || 0.55;
        var d = Math.max(120, dim || 320);
        return (overshoot * d * c) / (d + c * Math.abs(overshoot));
    }

    function project(velocityPxPerSec, decelerationRate) {
        var d = decelerationRate || 0.996;
        return (velocityPxPerSec / 1000) * d / (1 - d);
    }

    function readLiveTranslate(el, axis) {
        try {
            var tr = global.getComputedStyle(el).transform;
            if (!tr || tr === 'none') return 0;
            if (tr.indexOf('matrix3d(') === 0) {
                var parts3d = tr.slice(9, -1).split(',');
                var idx3d = axis === 'x' ? 12 : 13;
                return parseFloat(parts3d[idx3d]) || 0;
            }
            if (tr.indexOf('matrix(') === 0) {
                var parts2d = tr.slice(7, -1).split(',');
                var idx2d = axis === 'x' ? 4 : 5;
                return parseFloat(parts2d[idx2d]) || 0;
            }
        } catch (err) { /* ignore */ }
        return 0;
    }

    function findScrollableAncestor(target, root) {
        var cur = target;
        while (cur && cur !== root && cur.nodeType === 1) {
            try {
                var st = global.getComputedStyle(cur);
                var oy = st.overflowY;
                if ((oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight + 2) {
                    return cur;
                }
            } catch (err) { /* ignore */ }
            cur = cur.parentNode;
        }
        return null;
    }

    function isInteractiveTarget(target) {
        if (!target || !target.closest) return false;
        return !!target.closest('input, textarea, select, [contenteditable="true"], [data-no-sheet-drag]');
    }

    /**
     * @param {HTMLElement} panelEl
     * @param {{direction:'down'|'left'|'right', isOpen:Function, onClose:Function, isEnabled?:Function, handleSelector?:string}} options
     */
    function attach(panelEl, options) {
        if (!panelEl || panelEl.__ncSheetGesture) return null;
        var opts = options || {};
        var dir = opts.direction || 'down';
        var axis = dir === 'down' ? 'y' : 'x';
        var sign = dir === 'left' ? -1 : 1; // 关闭方向正值：down=+y, right=+x, left=-x
        var isOpenFn = typeof opts.isOpen === 'function' ? opts.isOpen : function () { return true; };
        var isEnabledFn = typeof opts.isEnabled === 'function' ? opts.isEnabled : function () { return true; };
        var onCloseFn = typeof opts.onClose === 'function' ? opts.onClose : function () {};

        var drag = null;
        var settleTimer = 0;

        function clearInline() {
            panelEl.style.transition = '';
            panelEl.style.transform = '';
        }

        function cancelSettle() {
            if (settleTimer) {
                global.clearTimeout(settleTimer);
                settleTimer = 0;
            }
        }

        function setTranslate(px) {
            if (axis === 'y') {
                panelEl.style.transform = 'translate3d(0, ' + px.toFixed(1) + 'px, 0)';
            } else {
                panelEl.style.transform = 'translate3d(' + px.toFixed(1) + 'px, 0, 0)';
            }
        }

        function onPointerDown(event) {
            if (event.pointerType === 'mouse' && event.button !== 0) return;
            if (event.pointerType === 'mouse') return; // 桌面鼠标不劫持文本选择与滚动
            if (isDisabledNow() || !isEnabledFn() || !isOpenFn()) return;
            if (isInteractiveTarget(event.target)) return;

            var handleMatched = opts.handleSelector && event.target && event.target.closest
                ? !!event.target.closest(opts.handleSelector)
                : false;

            if (dir === 'down' && !handleMatched) {
                var scroller = findScrollableAncestor(event.target, panelEl);
                if (scroller && scroller.scrollTop > 2) return;
            }

            cancelSettle();
            var liveOffset = readLiveTranslate(panelEl, axis);
            drag = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                baseOffset: liveOffset,
                committed: false,
                rejected: false,
                currentPos: liveOffset,
                handleMatched: handleMatched,
                samples: [{ v: liveOffset, t: Date.now() }]
            };
        }

        function onPointerMove(event) {
            if (!drag || event.pointerId !== drag.pointerId || drag.rejected) return;
            var dx = event.clientX - drag.startX;
            var dy = event.clientY - drag.startY;
            var primaryDelta = axis === 'y' ? dy : dx;
            var crossDelta = axis === 'y' ? dx : dy;

            if (!drag.committed) {
                var absP = Math.abs(primaryDelta);
                var absC = Math.abs(crossDelta);
                if (absP < 10 && absC < 10) return;
                if (absC > absP * 1.15) {
                    drag.rejected = true;
                    return;
                }
                // 向下抽屉若用户往上滑（且非反向回拉），放行内部滚动
                if (dir === 'down' && !drag.handleMatched && primaryDelta < 0 && drag.baseOffset === 0) {
                    drag.rejected = true;
                    return;
                }
                // 侧向抽屉方向校验：只有向关闭方向拖动才起手（或中途回拽）
                if (axis === 'x' && primaryDelta * sign < 0 && drag.baseOffset === 0) {
                    drag.rejected = true;
                    return;
                }
                drag.committed = true;
                panelEl.style.transition = 'none';
                try {
                    if (panelEl.setPointerCapture) panelEl.setPointerCapture(event.pointerId);
                } catch (err) { /* ignore */ }
            }

            if (event.cancelable) event.preventDefault();
            var raw = drag.baseOffset + primaryDelta;
            var dim = axis === 'y' ? (panelEl.offsetHeight || 400) : (panelEl.offsetWidth || 300);
            var signedRaw = raw * sign;
            var pos;
            if (signedRaw < 0) {
                pos = -rubberband(-signedRaw, dim, 0.45) * sign;
            } else {
                pos = raw;
            }
            drag.currentPos = pos;
            setTranslate(pos);

            var now = Date.now();
            drag.samples.push({ v: pos, t: now });
            while (drag.samples.length > 6 && now - drag.samples[0].t > 90) {
                drag.samples.shift();
            }
        }

        function finishDrag(event, cancelled) {
            if (!drag || (event && event.pointerId !== drag.pointerId)) return;
            var state = drag;
            drag = null;
            try {
                if (panelEl.hasPointerCapture && panelEl.hasPointerCapture(state.pointerId)) {
                    panelEl.releasePointerCapture(state.pointerId);
                }
            } catch (err) { /* ignore */ }
            if (!state.committed) return;

            var dim = axis === 'y' ? (panelEl.offsetHeight || 400) : (panelEl.offsetWidth || 300);
            var velocity = 0;
            if (!cancelled && state.samples.length >= 2) {
                var first = state.samples[0];
                var last = state.samples[state.samples.length - 1];
                var dt = Math.max(12, last.t - first.t);
                velocity = ((last.v - first.v) / dt) * 1000;
            }

            var signedPos = state.currentPos * sign;
            var signedVel = velocity * sign;
            var projected = signedPos + project(Math.max(0, signedVel), 0.994);
            var shouldClose = !cancelled && (
                signedPos > dim * 0.42 ||
                projected > dim * 0.38 ||
                signedVel > 680
            );

            if (shouldClose) {
                var exitTarget = (dim + 24) * sign;
                panelEl.style.transition = 'transform 180ms ' + SHEET_EASE;
                setTranslate(exitTarget);
                cancelSettle();
                settleTimer = global.setTimeout(function () {
                    settleTimer = 0;
                    onCloseFn();
                    global.requestAnimationFrame(clearInline);
                }, 170);
            } else {
                panelEl.style.transition = 'transform 260ms ' + SHEET_EASE;
                setTranslate(0);
                cancelSettle();
                settleTimer = global.setTimeout(function () {
                    settleTimer = 0;
                    clearInline();
                }, 270);
            }
        }

        panelEl.addEventListener('pointerdown', onPointerDown, { passive: true });
        panelEl.addEventListener('pointermove', onPointerMove, { passive: false });
        panelEl.addEventListener('pointerup', function (e) { finishDrag(e, false); });
        panelEl.addEventListener('pointercancel', function (e) { finishDrag(e, true); });

        var handle = {
            destroy: function () {
                cancelSettle();
                clearInline();
                delete panelEl.__ncSheetGesture;
            }
        };
        panelEl.__ncSheetGesture = handle;
        ATTACHED.push(handle);
        return handle;
    }

    /* ------------------------------------------------------------------ *
     * 移动端软件键盘避让：收起底部悬浮 Tab Bar，避免顶起遮挡输入框
     * ------------------------------------------------------------------ */
    var kbInitialized = false;

    function isEditable(node) {
        if (!node || node.nodeType !== 1) return false;
        var tag = node.tagName;
        if (tag === 'TEXTAREA') return !node.readOnly && !node.disabled;
        if (tag === 'INPUT') {
            var t = (node.type || 'text').toLowerCase();
            if (/^(checkbox|radio|button|submit|reset|file|range|color|hidden)$/.test(t)) return false;
            return !node.readOnly && !node.disabled;
        }
        return node.isContentEditable === true;
    }

    function initKeyboardWatcher() {
        if (kbInitialized) return;
        kbInitialized = true;
        var baseHeight = global.innerHeight || 0;

        function syncKbState() {
            var mobile = !global.matchMedia || global.matchMedia('(max-width: 768px)').matches;
            if (!mobile) {
                document.documentElement.classList.remove('is-kb-open');
                return;
            }
            var vv = global.visualViewport;
            var vh = vv && vv.height ? vv.height : global.innerHeight;
            if (vh > baseHeight) baseHeight = vh;
            var shrunk = baseHeight > 0 && vh < baseHeight * 0.78;
            var focused = isEditable(document.activeElement);
            var coarse = global.matchMedia ? global.matchMedia('(pointer: coarse)').matches : false;
            document.documentElement.classList.toggle('is-kb-open', !!(shrunk || (focused && coarse)));
        }

        if (global.visualViewport) {
            global.visualViewport.addEventListener('resize', syncKbState);
        }
        global.addEventListener('resize', function () {
            if (!document.documentElement.classList.contains('is-kb-open')) {
                baseHeight = global.innerHeight || baseHeight;
            }
            syncKbState();
        });
        document.addEventListener('focusin', function (e) {
            if (isEditable(e.target)) global.setTimeout(syncKbState, 40);
        });
        document.addEventListener('focusout', function () {
            global.setTimeout(syncKbState, 90);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initKeyboardWatcher, { once: true });
    } else {
        initKeyboardWatcher();
    }

    NC.sheetGesture = {
        attach: attach,
        initKeyboardWatcher: initKeyboardWatcher,
        rubberband: rubberband,
        project: project
    };
})(window);
