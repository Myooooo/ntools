/**
 * _shared.js — 内置工具公共主题桥与工具助手
 * 初始值：读取 ?theme=&lite=；之后监听父页 postMessage，不再 reload。
 * 下拉增强委托 ../../../js/nc-select.js（NC.select），避免重复造轮子。
 */
(function (global) {
    'use strict';

    function apply(theme, lite) {
        document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
        document.documentElement.setAttribute('data-lite', lite ? 'true' : 'false');
    }

    var params = new URLSearchParams(location.search);
    apply(params.get('theme') || 'dark', params.get('lite') === '1');

    global.addEventListener('message', function (event) {
        if (event.source !== global.parent) return;
        var data = event.data;
        if (!data || data.type !== 'nc-ws-theme') return;
        apply(data.theme, !!data.lite);
        try {
            global.parent.postMessage({ type: 'nc-ws-theme-ack', requestId: data.requestId || '' }, '*');
        } catch (err) { /* ignore */ }
    });

    /* 下拉统一委托给 NC.select（js/nc-select.js） */
    global.ncBuiltinSyncSelect = function (select) {
        if (select && select.__ncSelect && typeof select.__ncSelect.sync === 'function') {
            select.__ncSelect.sync();
        }
    };

    global.ncBuiltinEnhanceSelects = function (root) {
        if (global.NC && global.NC.select && typeof global.NC.select.enhanceAll === 'function') {
            global.NC.select.enhanceAll(root);
        }
    };

    /* 共享提示音（Pomodoro / Timer / Salary 可选） */
    var sharedAudioCtx = null;
    global.ncBuiltinPlayBeep = function (kind) {
        try {
            var Ctx = global.AudioContext || global.webkitAudioContext;
            if (!Ctx) return;
            if (!sharedAudioCtx) sharedAudioCtx = new Ctx();
            if (sharedAudioCtx.state === 'suspended' && sharedAudioCtx.resume) {
                sharedAudioCtx.resume().catch(function () {});
            }
            var seq = kind === 'focus'
                ? [[523, 0, 0.2], [659, 0.2, 0.35]]
                : (kind === 'break'
                    ? [[659, 0, 0.16], [784, 0.16, 0.16], [1046, 0.32, 0.35]]
                    : (kind === 'chime'
                        ? [[784, 0, 0.14], [1046, 0.12, 0.28]]
                        : [[880, 0, 0.24], [880, 0.26, 0.24], [1046, 0.52, 0.4]]));
            var base = sharedAudioCtx.currentTime;
            seq.forEach(function (note) {
                var osc = sharedAudioCtx.createOscillator();
                var gain = sharedAudioCtx.createGain();
                osc.type = 'sine';
                osc.frequency.value = note[0];
                gain.gain.setValueAtTime(0.06, base + note[1]);
                gain.gain.exponentialRampToValueAtTime(0.001, base + note[1] + note[2]);
                osc.connect(gain);
                gain.connect(sharedAudioCtx.destination);
                osc.start(base + note[1]);
                osc.stop(base + note[1] + note[2]);
            });
        } catch (err) { /* ignore */ }
    };

    /* 共享剪贴板复制 */
    global.ncBuiltinCopy = function (text) {
        var value = String(text == null ? '' : text);
        function fallback() {
            try {
                var area = document.createElement('textarea');
                area.value = value;
                area.setAttribute('readonly', 'readonly');
                area.style.position = 'fixed';
                area.style.left = '-9999px';
                area.style.top = '0';
                document.body.appendChild(area);
                area.select();
                var ok = document.execCommand('copy');
                document.body.removeChild(area);
                return ok;
            } catch (err) { return false; }
        }
        if (navigator.clipboard && navigator.clipboard.writeText && global.isSecureContext) {
            return navigator.clipboard.writeText(value).then(function () { return true; }).catch(fallback);
        }
        return Promise.resolve(fallback());
    };
})(window);
