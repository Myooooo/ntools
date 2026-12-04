/**
 * schema-workshop.js — 创意工坊契约（纯函数）
 * 经典脚本，依赖 core.js（NC.util）。挂载：NC.schema.workshop
 *
 * 只做"数据形状 + 文本处理"，不碰 DOM / 存储：
 *   - 参数默认值与 k/m 单位解析
 *   - 模型输出 → 单文件 HTML 的提取与包装（CSP / 主题 / 高度与错误回传）
 *   - 应用、版本的归一化与上限
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var util = NC.util;

    var DOC_VERSION = 1;

    var LIMITS = {
        apps: 100,
        appBytes: 300 * 1024,        // 单个应用 HTML 上限 300KB
        totalBytes: 30 * 1024 * 1024,
        versions: 10,                 // 每个应用保留最近 10 版
        turns: 60,                    // 每应用保留最近 60 轮对话
        title: 60,
        contextMax: 2000000,
        outputMax: 200000,
        temperature: [0, 2],
        topP: [0, 1]
    };

    var DEFAULT_PARAMS = {
        temperature: 1,
        topP: 0.95,
        reasoning: true,
        effort: 'high',               // low | medium | high
        contextLimit: 256000,
        outputLimit: 25600,
        endpointId: '',
        allowNetwork: false
    };

    var EFFORTS = ['low', 'medium', 'high'];

    /* ------------------------------------------------------------------ *
     * 数字与单位
     * ------------------------------------------------------------------ */
    function isNum(n) { return typeof n === 'number' && isFinite(n); }

    /**
     * 解析带单位的数量：`256k` / `25.6k` / `1m` / `1.5M` / `256,000`。
     * @returns {number|null} 非法返回 null
     */
    function parseCount(input, options) {
        var opts = options || {};
        if (input == null || input === '') return opts.fallback == null ? null : opts.fallback;
        var raw = String(input).trim().toLowerCase().replace(/,/g, '').replace(/\s+/g, '');
        if (!raw) return opts.fallback == null ? null : opts.fallback;
        var match = /^(\d+(?:\.\d+)?)([km])?$/.exec(raw);
        if (!match) return null;
        var value = Number(match[1]);
        if (!isFinite(value)) return null;
        var unit = match[2];
        if (unit === 'k') value *= 1000;
        else if (unit === 'm') value *= 1000000;
        if (opts.integer !== false) value = Math.round(value);
        if (opts.min != null && value < opts.min) return null;
        if (opts.max != null && value > opts.max) return null;
        return value;
    }

    /** 显示用：1000 的整数倍压成 k / m，其余原样 */
    function formatCount(value) {
        var n = Number(value);
        if (!isFinite(n)) return '0';
        if (n >= 1000000 && n % 100000 === 0) return (n / 1000000) + 'm';
        if (n >= 10000 && n % 1000 === 0) return (n / 1000) + 'k';
        return String(Math.round(n));
    }

    function clamp(value, min, max) {
        if (!isNum(value)) return min;
        return Math.min(max, Math.max(min, value));
    }

    function normalizeParams(raw) {
        var src = raw && typeof raw === 'object' ? raw : {};
        var out = {
            temperature: DEFAULT_PARAMS.temperature,
            topP: DEFAULT_PARAMS.topP,
            reasoning: DEFAULT_PARAMS.reasoning,
            effort: DEFAULT_PARAMS.effort,
            contextLimit: DEFAULT_PARAMS.contextLimit,
            outputLimit: DEFAULT_PARAMS.outputLimit,
            endpointId: DEFAULT_PARAMS.endpointId,
            allowNetwork: DEFAULT_PARAMS.allowNetwork
        };
        var temp = Number(src.temperature);
        if (isFinite(temp)) out.temperature = Math.round(clamp(temp, 0, 2) * 100) / 100;
        var topP = Number(src.topP != null ? src.topP : src.top_p);
        if (isFinite(topP)) out.topP = Math.round(clamp(topP, 0, 1) * 100) / 100;
        if (typeof src.reasoning === 'boolean') out.reasoning = src.reasoning;
        var effort = String(src.effort || '').toLowerCase();
        out.effort = EFFORTS.indexOf(effort) > -1 ? effort : DEFAULT_PARAMS.effort;
        var ctx = parseCount(src.contextLimit, { min: 1024, max: LIMITS.contextMax });
        if (ctx != null) out.contextLimit = ctx;
        var outLimit = parseCount(src.outputLimit, { min: 256, max: LIMITS.outputMax });
        if (outLimit != null) out.outputLimit = outLimit;
        out.endpointId = typeof src.endpointId === 'string' ? src.endpointId.trim() : '';
        if (typeof src.allowNetwork === 'boolean') out.allowNetwork = src.allowNetwork;
        return out;
    }

    function defaultParams() {
        var out = {};
        Object.keys(DEFAULT_PARAMS).forEach(function (key) { out[key] = DEFAULT_PARAMS[key]; });
        return out;
    }

    /* ------------------------------------------------------------------ *
     * 模型输出 → HTML
     * ------------------------------------------------------------------ */
    function assembleSplitBlocks(htmlCode, cssBlocks, jsBlocks) {
        var doc = String(htmlCode || '').trim();
        var cssText = cssBlocks.filter(Boolean).join('\n\n').trim();
        var jsText = jsBlocks.filter(Boolean).join('\n\n').trim();
        if (cssText) {
            var styleTag = '<style>\n' + cssText.replace(/<\/style(?=\s|>)/gi, '<\\/style') + '\n</style>';
            if (/<\/head>/i.test(doc)) {
                doc = doc.replace(/<\/head>/i, function () { return styleTag + '\n</head>'; });
            } else if (/<head[^>]*>/i.test(doc)) {
                doc = doc.replace(/<head([^>]*)>/i, function (m, attrs) { return '<head' + (attrs || '') + '>\n' + styleTag; });
            } else {
                doc = styleTag + '\n' + doc;
            }
        }
        if (jsText) {
            var safeJs = jsText.replace(/<\/script(?=\s|>)/gi, '<\\/script');
            var scriptTag = '<script>\n' + safeJs + '\n</script>';
            if (/<\/body>/i.test(doc)) {
                var idx = doc.toLowerCase().lastIndexOf('</body>');
                doc = doc.slice(0, idx) + scriptTag + '\n' + doc.slice(idx);
            } else {
                doc = doc + '\n' + scriptTag;
            }
        }
        return doc;
    }

    /**
     * 从模型回复里提取单文件 HTML。
     * 支持 ```html / ``` 围栏、拆分输出的 html+css+js 多围栏自动拼装、前后说明文字、直接以 <!DOCTYPE / <html 开头。
     * @returns {{code:string, fenced:boolean, assembled?:boolean}|null}
     */
    function extractHtml(text) {
        var source = String(text == null ? '' : text).replace(/^\ufeff/, '');
        if (!source.trim()) return null;

        /* 收集全部闭合代码围栏，识别模型将 HTML / CSS / JS 拆块输出的场景 */
        var blocks = [];
        var fenceRe = /```([a-zA-Z0-9_-]*)[^\n]*\r?\n([\s\S]*?)```/g;
        var m;
        while ((m = fenceRe.exec(source))) {
            var lang = String(m[1] || '').toLowerCase();
            var content = String(m[2] || '').trim();
            if (content) blocks.push({ lang: lang, content: content });
        }
        if (blocks.length) {
            var htmlBlocks = [];
            var cssBlocks = [];
            var jsBlocks = [];
            blocks.forEach(function (blk) {
                if (blk.lang === 'html' || blk.lang === 'htm') htmlBlocks.push(blk.content);
                else if (blk.lang === 'css') cssBlocks.push(blk.content);
                else if (blk.lang === 'js' || blk.lang === 'javascript') jsBlocks.push(blk.content);
                else if (!blk.lang && /<([a-z!])[^>]*>/i.test(blk.content)) htmlBlocks.push(blk.content);
            });
            if (htmlBlocks.length) {
                var primary = htmlBlocks[0];
                if (cssBlocks.length || jsBlocks.length) {
                    return {
                        code: assembleSplitBlocks(primary, cssBlocks, jsBlocks),
                        fenced: true,
                        assembled: true
                    };
                }
                return { code: primary, fenced: true, assembled: false };
            }
        }

        /* 未闭合围栏兜底（如输出触发 max_tokens 截断） */
        var unclosedFence = /```(?:html|HTML)?[^\n]*\r?\n([\s\S]+)$/.exec(source);
        if (unclosedFence && unclosedFence[1] && /<(?:!doctype|html|head|body|div|section|main|style|script)\b/i.test(unclosedFence[1])) {
            return { code: unclosedFence[1].replace(/```\s*$/, '').trim(), fenced: true, assembled: false };
        }
        var start = source.search(/<!doctype\s+html|<html[\s>]/i);
        if (start > -1) {
            var body = source.slice(start);
            var endMatch = /<\/html\s*>/i.exec(body);
            if (endMatch) body = body.slice(0, endMatch.index + endMatch[0].length);
            return { code: body.trim(), fenced: false, assembled: false };
        }
        /* 兜底：模型只给了片段（有标签但不是完整文档）也接受，包装时补壳 */
        var tagStart = source.search(/<(?:div|section|main|body|style|script)\b/i);
        if (tagStart > -1) {
            var snippet = source.slice(tagStart);
            var close = snippet.lastIndexOf('</html>');
            if (close > -1) snippet = snippet.slice(0, close + 7);
            return { code: snippet.trim(), fenced: false, assembled: false };
        }
        return null;
    }

    /**
     * 规范化模型生成的 HTML：清除冲突的 CSP/base，降级无导入的内联 type="module"，收集隐患告警。
     * @returns {{code:string, warnings:Array<string>}}
     */
    function normalizeGeneratedHtml(code, options) {
        var opts = options || {};
        var allowNetwork = opts.allowNetwork === true;
        var out = String(code == null ? '' : code);
        var warnings = [];

        /* 剥离模型自带 CSP 与 base 标签，确保宿主沙箱策略唯一生效 */
        out = out.replace(/<meta\b[^>]*http-equiv\s*=\s*['"]?content-security-policy['"]?[^>]*>/gi, '');
        out = out.replace(/<base\b[^>]*>/gi, '');

        /* 内联 <script type="module"> 若未使用 import/export，自动降级为经典 <script> 以兼容 blob 沙箱与 Chrome 102 */
        out = out.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, function (full, attrs, body) {
            var attrStr = attrs || '';
            var hasSrc = /\bsrc\s*=/i.test(attrStr);
            if (hasSrc) {
                if (!allowNetwork && /\bsrc\s*=\s*['"]?https?:/i.test(attrStr)) {
                    warnings.push('检测到外链脚本（<script src>），当前禁网模式下无法加载');
                }
                return full;
            }
            if (/\btype\s*=\s*['"]?module['"]?/i.test(attrStr)) {
                if (/\b(?:import|export)\b/.test(body)) {
                    warnings.push('检测到 ES Module（import/export），沙箱与 Chrome 102 离线环境下可能无法运行');
                    return full;
                }
                var cleanedAttrs = attrStr.replace(/\s*\btype\s*=\s*['"]?module['"]?/i, '');
                return '<script' + cleanedAttrs + '>' + body + '</script>';
            }
            return full;
        });

        if (!allowNetwork && /<link\b[^>]*rel\s*=\s*['"]?stylesheet['"]?[^>]*href\s*=\s*['"]?https?:/i.test(out)) {
            warnings.push('检测到外链样式表（<link rel="stylesheet">），当前禁网模式下无法加载');
        }
        return { code: out, warnings: warnings };
    }

    /**
     * 静态预检（零 eval / 兼容严格 CSP）：检测截断、未闭合脚本/样式与外链风险。
     * @returns {{ok:boolean, truncated:boolean, warnings:Array<string>, errors:Array<string>}}
     */
    function validateGeneratedHtml(code, options) {
        var opts = options || {};
        var source = String(code == null ? '' : code);
        var errors = [];
        var normalized = normalizeGeneratedHtml(source, opts);
        var warnings = normalized.warnings.slice();
        var truncated = opts.finishReason === 'length';

        var openScripts = (source.match(/<script\b[^>]*>/gi) || []).length;
        var closeScripts = (source.match(/<\/script\s*>/gi) || []).length;
        if (openScripts > closeScripts) {
            truncated = true;
            errors.push('检测到未闭合的 <script> 标签，脚本可能被截断');
        }
        var openStyles = (source.match(/<style\b[^>]*>/gi) || []).length;
        var closeStyles = (source.match(/<\/style\s*>/gi) || []).length;
        if (openStyles > closeStyles) {
            truncated = true;
            errors.push('检测到未闭合的 <style> 标签，样式可能被截断');
        }
        if (/<html[\s>]/i.test(source) && !/<\/html\s*>/i.test(source) && opts.finishReason === 'length') {
            truncated = true;
            errors.push('模型输出触及长度上限，HTML 文档未完整闭合');
        }
        if (truncated && !errors.length) {
            errors.push('模型输出触及长度上限，页面代码可能不完整');
        }
        return {
            ok: errors.length === 0,
            truncated: truncated,
            warnings: warnings,
            errors: errors
        };
    }

    function escapeAttr(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    var THEME_PALETTES = {
        dark: {
            bg: '#0d0f12', panel: '#15181e', panel2: '#1c2028', panel3: '#242933',
            text: '#f3f4f6', text2: '#a2a9b5', text3: '#8b93a1', textOnAccent: '#0a0d12',
            line: 'rgba(255,255,255,.08)', lineStrong: 'rgba(255,255,255,.15)',
            accent: '#4f94ff', accentHover: '#6ba6ff', accentSoft: 'rgba(79,148,255,.14)', accentRing: 'rgba(79,148,255,.34)',
            ok: '#34d399', okSoft: 'rgba(52,211,153,.13)',
            warn: '#e5a94c', warnSoft: 'rgba(229,169,76,.13)',
            danger: '#ff6961', dangerSoft: 'rgba(255,105,97,.13)',
            inputBg: 'rgba(9,11,14,.56)'
        },
        light: {
            bg: '#f2f2f7', panel: '#ffffff', panel2: '#f0f1f5', panel3: '#e5e7ed',
            text: '#111318', text2: '#4b5260', text3: '#636b78', textOnAccent: '#ffffff',
            line: 'rgba(15,23,42,.085)', lineStrong: 'rgba(15,23,42,.155)',
            accent: '#0066dc', accentHover: '#0055bc', accentSoft: 'rgba(0,102,220,.10)', accentRing: 'rgba(0,102,220,.24)',
            ok: '#0a8754', okSoft: 'rgba(10,135,84,.10)',
            warn: '#9a6008', warnSoft: 'rgba(154,96,8,.10)',
            danger: '#d93025', dangerSoft: 'rgba(217,48,37,.09)',
            inputBg: 'rgba(255,255,255,.92)'
        }
    };

    /** 沙箱文档统一注入的设计令牌、动效规范与轻量控件基座（跟随主应用深/浅色、移动端与 Lite 模式） */
    function themeCss(theme) {
        var dark = theme !== 'light';
        var v = dark ? THEME_PALETTES.dark : THEME_PALETTES.light;
        return ':root{color-scheme:' + (dark ? 'dark' : 'light') + ';' +
            '--ws-bg:' + v.bg + ';--ws-panel:' + v.panel + ';--ws-panel-2:' + v.panel2 + ';--ws-panel-3:' + v.panel3 + ';' +
            '--ws-text:' + v.text + ';--ws-text-2:' + v.text2 + ';--ws-text-3:' + v.text3 + ';--ws-text-on-accent:' + v.textOnAccent + ';' +
            '--ws-line:' + v.line + ';--ws-line-strong:' + v.lineStrong + ';' +
            '--ws-accent:' + v.accent + ';--ws-accent-hover:' + v.accentHover + ';--ws-accent-soft:' + v.accentSoft + ';--ws-accent-ring:' + v.accentRing + ';' +
            '--ws-ok:' + v.ok + ';--ws-ok-soft:' + v.okSoft + ';--ws-warn:' + v.warn + ';--ws-warn-soft:' + v.warnSoft + ';' +
            '--ws-danger:' + v.danger + ';--ws-danger-soft:' + v.dangerSoft + ';--ws-input-bg:' + v.inputBg + ';' +
            /* 与主应用 --nc-* 令牌同义映射，生成页任选 --ws-* 或 --nc-* 皆一致 */
            '--nc-bg:var(--ws-bg);--nc-surface:var(--ws-panel);--nc-surface-2:var(--ws-panel-2);--nc-surface-3:var(--ws-panel-3);' +
            '--nc-text:var(--ws-text);--nc-text-2:var(--ws-text-2);--nc-text-3:var(--ws-text-3);--nc-text-on-accent:var(--ws-text-on-accent);' +
            '--nc-border:var(--ws-line);--nc-border-strong:var(--ws-line-strong);--nc-input-bg:var(--ws-input-bg);' +
            '--nc-accent:var(--ws-accent);--nc-accent-hover:var(--ws-accent-hover);--nc-accent-soft:var(--ws-accent-soft);--nc-accent-ring:var(--ws-accent-ring);' +
            '--nc-success:var(--ws-ok);--nc-warning:var(--ws-warn);--nc-danger:var(--ws-danger);' +
            '--nc-font-sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI","Noto Sans CJK SC","Microsoft YaHei",sans-serif;' +
            '--nc-font-mono:"SF Mono",ui-monospace,"JetBrains Mono",Consolas,monospace;' +
            '--ws-mono:var(--nc-font-mono);--ws-radius:13px;--ws-radius-sm:9px;--nc-radius-sm:7px;--nc-radius-md:10px;--nc-radius-lg:13px;--nc-radius-pill:999px;' +
            '--ws-ease:cubic-bezier(0.25,0.1,0.25,1);--ws-ease-out:cubic-bezier(0.22,1,0.36,1);--ws-ease-drawer:cubic-bezier(0.32,0.72,0,1);' +
            '--ws-dur-press:90ms;--ws-dur-fast:120ms;--ws-dur:160ms;--ws-dur-slow:220ms;--ws-press-scale:0.97;' +
            '--nc-ease:var(--ws-ease);--nc-ease-out:var(--ws-ease-out);--nc-dur-press:var(--ws-dur-press);--nc-dur-fast:var(--ws-dur-fast);--nc-dur:var(--ws-dur);--nc-dur-slow:var(--ws-dur-slow);}' +
            '*,*::before,*::after{box-sizing:border-box;}' +
            'html{-webkit-tap-highlight-color:transparent;font-optical-sizing:auto;-webkit-text-size-adjust:100%;}' +
            'html,body{margin:0;padding:0;background:var(--ws-bg);color:var(--ws-text);font-family:var(--nc-font-sans);-webkit-font-smoothing:antialiased;}' +
            '.ws-num{font-variant-numeric:tabular-nums;}' +
            '.ws-card{background:var(--ws-panel);border:1px solid var(--ws-line);border-radius:var(--ws-radius);padding:16px;}' +
            '.ws-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:0 13px;border:1px solid var(--ws-line);border-radius:var(--ws-radius-sm);background:var(--ws-panel-2);color:var(--ws-text);font:inherit;font-size:13px;font-weight:500;cursor:pointer;touch-action:manipulation;user-select:none;-webkit-user-select:none;transition:background-color var(--ws-dur-fast) var(--ws-ease),border-color var(--ws-dur-fast) var(--ws-ease),color var(--ws-dur-fast) var(--ws-ease),transform var(--ws-dur-press) var(--ws-ease-out);}' +
            '.ws-btn:active{transform:scale(var(--ws-press-scale));transition-duration:0ms;}' +
            '.ws-btn--primary{background:var(--ws-accent);border-color:transparent;color:var(--ws-text-on-accent);font-weight:600;}' +
            '.ws-btn--ghost{background:transparent;border-color:transparent;color:var(--ws-text-2);}' +
            '.ws-btn--danger{background:transparent;border-color:var(--ws-danger-soft);color:var(--ws-danger);}' +
            '.ws-input{width:100%;min-height:36px;padding:0 11px;border:1px solid var(--ws-line);border-radius:var(--ws-radius-sm);background:var(--ws-input-bg);color:var(--ws-text);font:inherit;font-size:14px;outline:none;transition:border-color var(--ws-dur-fast) var(--ws-ease);}' +
            '.ws-input:focus{border-color:var(--ws-accent);box-shadow:0 0 0 3px var(--ws-accent-ring);}' +
            '.ws-seg{display:inline-flex;gap:2px;padding:2px;border:1px solid var(--ws-line);border-radius:10px;background:var(--ws-panel-2);}' +
            '.ws-seg>button{border:0;background:transparent;color:var(--ws-text-2);font:inherit;font-size:13px;padding:5px 11px;border-radius:7px;cursor:pointer;touch-action:manipulation;user-select:none;transition:background-color var(--ws-dur-fast) var(--ws-ease),color var(--ws-dur-fast) var(--ws-ease);}' +
            '.ws-seg>button[aria-pressed="true"],.ws-seg>button.is-active{background:var(--ws-panel);color:var(--ws-text);font-weight:550;}' +
            '.ws-tag{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;background:var(--ws-accent-soft);color:var(--ws-accent);font-size:12px;font-weight:500;}' +
            '@media (hover:hover) and (pointer:fine){.ws-btn:hover{background:var(--ws-panel-3);border-color:var(--ws-line-strong);}.ws-btn--primary:hover{background:var(--ws-accent-hover);border-color:transparent;}.ws-btn--ghost:hover{background:var(--ws-panel-3);color:var(--ws-text);border-color:transparent;}.ws-btn--danger:hover{background:var(--ws-danger-soft);border-color:var(--ws-danger);}}' +
            '@media (pointer:coarse){input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]),textarea,select{font-size:16px!important;}}' +
            '@media (max-width:768px){body{padding-bottom:calc(28px + 72px + env(safe-area-inset-bottom,0px))!important;}}' +
            'html[data-lite="true"] *,html[data-lite="true"] *::before,html[data-lite="true"] *::after{animation-duration:0.01ms!important;transition-duration:0.01ms!important;}' +
            'html[data-lite="true"] .ws-btn:active{transform:none!important;}' +
            '@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:0.01ms!important;transition-duration:0.01ms!important;}}';
    }

    /** 高度 / 错误回传桥（注入到每个沙箱文档末尾） */
    /** 早期桥：在生成页脚本之前执行——错误捕获 + 常用 API 兼容垫片 + 主题监听 */
    function earlyBridgeScript() {
        return '<script>(function(){' +
            /* 常用兼容：沙箱是不透明源，crypto.randomUUID 在非安全上下文不可用 */
            'try{' +
            'var c=window.crypto||(window.crypto={});' +
            "if(typeof c.randomUUID!=='function'){" +
            'var uuid=function(){' +
            'try{if(c.getRandomValues){var b=new Uint8Array(16);c.getRandomValues(b);' +
            'b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;var h=[];' +
            "for(var i=0;i<16;i++)h.push((b[i]+256).toString(16).slice(1));" +
            "var s=h.join('');return s.slice(0,8)+'-'+s.slice(8,12)+'-'+s.slice(12,16)+'-'+s.slice(16,20)+'-'+s.slice(20);" +
            '}}catch(e){}' +
            "return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,function(ch){" +
            "var r=Math.random()*16|0;var v=ch==='x'?r:(r&3|8);return v.toString(16);});" +
            '};' +
            "try{Object.defineProperty(c,'randomUUID',{value:uuid,configurable:true,writable:true});}catch(e){try{c.randomUUID=uuid;}catch(e2){}}" +
            '}' +
            '}catch(e){}' +
            /* 沙箱是不透明源：localStorage/sessionStorage 读取会抛 SecurityError，
               在页面脚本之前替换为内存实现（同一页面内可读写，刷新/切页后重置）。 */
            'try{' +
            'var __mem={},__mem2={};' +
            'function __mkStore(m){' +
            'var s={getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(m,k)?m[k]:null;},' +
            'setItem:function(k,v){m[String(k)]=String(v);},' +
            'removeItem:function(k){delete m[String(k)];},' +
            'clear:function(){Object.keys(m).forEach(function(k){delete m[k];});},' +
            'key:function(i){var ks=Object.keys(m);return i>=0&&i<ks.length?ks[i]:null;}};' +
            'try{Object.defineProperty(s,"length",{get:function(){return Object.keys(m).length;}});}catch(e){}' +
            'return s;}' +
            'try{Object.defineProperty(window,"localStorage",{configurable:true,get:function(){return window.__ncLocalStore||(window.__ncLocalStore=__mkStore(__mem));}});}' +
            'catch(e){try{window.localStorage=__mkStore(__mem);}catch(e2){}}' +
            'try{Object.defineProperty(window,"sessionStorage",{configurable:true,get:function(){return window.__ncSessionStore||(window.__ncSessionStore=__mkStore(__mem2));}});}' +
            'catch(e){try{window.sessionStorage=__mkStore(__mem2);}catch(e2){}}' +
            '}catch(e){}' +
            "window.addEventListener('error',function(e){try{var loc=e&&e.lineno?(' (L'+e.lineno+(e.colno?':'+e.colno:'')+')'):'';parent.postMessage({type:'nc-ws-error',message:String((e&&e.message)||'脚本错误')+loc,line:e&&e.lineno||0,col:e&&e.colno||0},'*');}catch(x){}});" +
            "window.addEventListener('unhandledrejection',function(e){var r=e.reason;try{parent.postMessage({type:'nc-ws-error',message:String((r&&r.message)||r||'Promise 错误')},'*');}catch(x){}});" +
            "var PALETTES=" + JSON.stringify(THEME_PALETTES) + ";" +
            "var KEY_MAP={panel2:'panel-2',panel3:'panel-3',text2:'text-2',text3:'text-3',textOnAccent:'text-on-accent',lineStrong:'line-strong',accentHover:'accent-hover',accentSoft:'accent-soft',accentRing:'accent-ring',okSoft:'ok-soft',warnSoft:'warn-soft',dangerSoft:'danger-soft',inputBg:'input-bg'};" +
            "window.addEventListener('message',function(e){" +
            "if(e.source!==parent)return;var d=e.data;if(!d||d.type!=='nc-ws-theme')return;" +
            "var root=document.documentElement,light=d.theme==='light';" +
            "root.setAttribute('data-theme',light?'light':'dark');" +
            "root.setAttribute('data-lite',d.lite?'true':'false');" +
            "var p=light?PALETTES.light:PALETTES.dark;" +
            "Object.keys(p).forEach(function(k){root.style.setProperty('--ws-'+(KEY_MAP[k]||k),p[k]);});" +
            "root.style.colorScheme=light?'light':'dark';" +
            "try{parent.postMessage({type:'nc-ws-theme-ack'},'*');}catch(x){}" +
            "});" +
            '})();</script>';
    }

    /** 尾部桥：页面解析完之后执行——高度、ready 与渲染健康度回传 */
    function bridgeScript() {
        return '<script>(function(){' +
            'function h(){var d=document.documentElement,b=document.body;' +
            'var v=Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0);' +
            "try{parent.postMessage({type:'nc-ws-height',h:v},'*');}catch(e){}" +
            '}' +
            "window.addEventListener('load',function(){h();try{parent.postMessage({type:'nc-ws-ready'},'*');}catch(e){}" +
            'setTimeout(function(){try{var b=document.body;var els=b?b.querySelectorAll("*").length:0;var txt=b?String(b.innerText||"").trim().length:0;var canvas=b?b.querySelectorAll("canvas,svg,img,input,button").length:0;' +
            "parent.postMessage({type:'nc-ws-health',ok:(els>0&&(txt>0||canvas>0)),nodes:els,textLen:txt},'*');}catch(x){}},300);});" +
            '})();</script>';
    }

    function injectTailBridge(doc, bridge) {
        var matches = doc.match(/<\/body>/gi);
        if (!matches || !matches.length) return doc + bridge;
        var lastIdx = doc.toLowerCase().lastIndexOf('</body>');
        if (lastIdx === -1) return doc + bridge;
        return doc.slice(0, lastIdx) + bridge + doc.slice(lastIdx);
    }

    /**
     * 把模型产出的 HTML 包装成沙箱文档。
     * @param {string} code
     * @param {{theme?:string, lite?:boolean, allowNetwork?:boolean, title?:string}} [options]
     */
    function wrapHtml(code, options) {
        var opts = options || {};
        var allowNetwork = opts.allowNetwork === true;
        var net = allowNetwork ? ' http: https:' : '';
        var connect = allowNetwork ? 'http: https:' : "'none'";
        var normalized = normalizeGeneratedHtml(code, { allowNetwork: allowNetwork });
        var source = normalized.code.trim();
        var themeAttr = opts.theme === 'light' ? 'light' : 'dark';
        var liteAttr = opts.lite ? 'true' : 'false';

        var csp = '<meta http-equiv="Content-Security-Policy" content="default-src ' + "'none'" + '; ' +
            'img-src data: blob:' + net + '; media-src data: blob:' + net + '; ' +
            'style-src ' + "'unsafe-inline'" + net + '; ' +
            'script-src ' + "'unsafe-inline'" + net + '; font-src data:' + net + '; ' +
            'connect-src ' + connect + ';' + '">';
        var viewport = '<meta name="viewport" content="width=device-width,initial-scale=1">';
        var theme = '<style>' + themeCss(opts.theme) + '</style>';
        var early = earlyBridgeScript();
        var bridge = bridgeScript();

        /* 完整文档：保留原有 head/body（样式与脚本都在），只补 CSP、主题与高度桥。 */
        if (/<html[\s>]/i.test(source)) {
            var doc = source.replace(/^\s*<!doctype[^>]*>/i, '');
            doc = doc.replace(/<html([^>]*)>/i, function (m, attrs) {
                var a = attrs || '';
                if (!/data-theme\s*=/i.test(a)) a += ' data-theme="' + themeAttr + '"';
                if (!/data-lite\s*=/i.test(a)) a += ' data-lite="' + liteAttr + '"';
                return '<html' + a + '>';
            });
            if (/<head[^>]*>/i.test(doc)) {
                doc = doc.replace(/<head([^>]*)>/i, function (m, attrs) { return '<head' + (attrs || '') + '>' + csp + viewport + theme + early; });
            } else {
                doc = doc.replace(/<html([^>]*)>/i, function (m, attrs) { return '<html' + (attrs || '') + '><head>' + csp + viewport + theme + early + '</head>'; });
            }
            doc = injectTailBridge(doc, bridge);
            return '<!DOCTYPE html>' + doc;
        }
        /* 片段：套壳并保留片段里的 <style>/<script> */
        return '<!DOCTYPE html><html data-theme="' + themeAttr + '" data-lite="' + liteAttr + '"><head><meta charset="utf-8">' + viewport + csp +
            '<title>' + escapeAttr(opts.title || '创意工坊') + '</title>' + theme + early +
            '</head><body>' + source + bridge + '</body></html>';
    }

    function buildSystemPrompt(options) {
        var opts = options || {};
        var allowNetwork = opts.allowNetwork === true;
        return [
            '你是 nTools 创意工坊的前端生成器。只输出一个完整可运行的单页 HTML 应用（以 <!DOCTYPE html> 开头，以 </html> 结尾）。',
            '硬性输出与运行要求（必须全部满足）：',
            '1. 只输出唯一一个 ```html 代码块，严禁把 HTML/CSS/JS 拆分成多个代码块，代码块外不要输出任何解释文字；多轮修改时必须输出修改后的完整单页 HTML，禁止只给局部代码片段或 diff。',
            '2. 所有 CSS 写在 <head> 内的 <style> 标签里，所有 JS 写在 </body> 前的单个普通 <script>(function(){ ... })();</script> 内；严禁使用 <script type="module">、import/export、外部 CDN、外链脚本或外链样式表。',
            '3. 兼容 Chromium 102：禁止使用 Array.prototype.toSorted/toReversed/toSpliced、Object.groupBy、Promise.withResolvers、CSS :has()、color-mix()、@container；图片仅用 data: URL 或内联 SVG，字体用系统字体。',
            allowNetwork
                ? '4. 可以访问 http/https 接口，但必须处理失败与超时。'
                : '4. 不得发起任何网络请求（fetch/XHR/WebSocket 一律禁止）。',
            '5. 不要使用 top.location、parent、window.open、WebSocket；不要写 <meta http-equiv="Content-Security-Policy">、<base>、<script src> 或 <iframe>。',
            '6. 视觉风格与令牌复用（Apple 静谧原生工艺，禁止 AI 模板味，同时减少冗余 CSS 输出）：',
            '   - 宿主已自动注入全部设计令牌与基础控件，严禁在页面中重复定义深浅色板或重写通用按钮/输入框基础样式；',
            '   - 可直接使用的颜色令牌：--ws-bg / --ws-panel / --ws-panel-2 / --ws-panel-3 / --ws-text / --ws-text-2 / --ws-text-3 / --ws-text-on-accent / --ws-line / --ws-line-strong / --ws-accent / --ws-accent-hover / --ws-accent-soft / --ws-accent-ring / --ws-ok / --ws-ok-soft / --ws-warn / --ws-warn-soft / --ws-danger / --ws-danger-soft / --ws-input-bg（同步支持 --nc-* 同义令牌）；',
            '   - 可直接使用的圆角与动效令牌：--ws-radius(13px) / --ws-radius-sm(9px) / --ws-ease / --ws-ease-out / --ws-ease-drawer / --ws-dur-press(90ms) / --ws-dur-fast(120ms) / --ws-dur(160ms) / --ws-dur-slow(220ms) / --ws-press-scale(0.97)；',
            '   - 可直接复用的预置控件类：.ws-card、.ws-btn / .ws-btn--primary / .ws-btn--ghost / .ws-btn--danger、.ws-input、.ws-seg（选中态 aria-pressed="true" 或 .is-active）、.ws-tag、.ws-num（tabular-nums）；',
            '   - 视觉与交互红线：禁止蓝紫渐变、霓虹发光阴影、背景径向光晕与装饰性小标签/眉标；使用清晰留白与 1px 发丝线分层；数字用 font-variant-numeric: tabular-nums；只动画 transform/opacity（严禁 transition: all 或动画 width/height）；所有 :hover 必须包在 @media (hover: hover) and (pointer: fine) 内；按压反馈用 scale(var(--ws-press-scale))；遵循 html[data-lite="true"] 自动停用高开销模糊与位移动效；自适应桌面与移动端（390px 无横向溢出）；不要自动播放声音。',
            '7. 数据只放在内存或 sessionStorage；沙箱内 localStorage/sessionStorage 为内存垫片（刷新重置），不要使用 IndexedDB、caches、serviceWorker。',
            '8. 需求不完整时先给一个可用的最小版本，不要反问。',
            '9. 所有 const/let/class 必须先声明后使用；不要写顶层立即调用却引用后面才声明变量的代码。',
            '10. 不要依赖 crypto.randomUUID、crypto.subtle 等 API；需要唯一 ID 时用 Date.now() + Math.random()。',
            '11. 字符串字面量内如需出现结束脚本标签，请拆写为 "<\/script>"，避免提前截断 <script>。'
        ].join('\n');
    }

    /* ------------------------------------------------------------------ *
     * 应用 / 版本归一化
     * ------------------------------------------------------------------ */
    function newId(prefix) {
        return util && util.uid ? util.uid(prefix || 'ws') : (prefix || 'ws') + '-' + Date.now().toString(36);
    }

    function normalizeTitle(raw, fallback) {
        var text = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
        if (!text) text = fallback || '未命名应用';
        return text.length > LIMITS.title ? text.slice(0, LIMITS.title) : text;
    }

    function normalizeApp(raw, ctx) {
        var src = raw && typeof raw === 'object' ? raw : {};
        var now = ctx && isNum(ctx.now) ? ctx.now : Date.now();
        var code = typeof src.code === 'string' ? src.code : '';
        if (code.length > LIMITS.appBytes) code = code.slice(0, LIMITS.appBytes);
        return {
            id: typeof src.id === 'string' && src.id ? src.id : newId('app'),
            title: normalizeTitle(src.title, '未命名应用'),
            code: code,
            createdAt: isNum(src.createdAt) ? src.createdAt : now,
            updatedAt: isNum(src.updatedAt) ? src.updatedAt : now,
            order: isNum(src.order) ? src.order : 0,
            pinned: src.pinned === true,
            model: typeof src.model === 'string' ? src.model.slice(0, 80) : ''
        };
    }

    function normalizeVersion(raw) {
        var src = raw && typeof raw === 'object' ? raw : {};
        return {
            id: typeof src.id === 'string' && src.id ? src.id : newId('ver'),
            appId: typeof src.appId === 'string' ? src.appId : '',
            code: typeof src.code === 'string' ? src.code.slice(0, LIMITS.appBytes) : '',
            label: typeof src.label === 'string' ? src.label.slice(0, 40) : '',
            at: isNum(src.at) ? src.at : Date.now()
        };
    }

    /**
     * 合并「内置工具 + 自定义应用」，按 sort 得到列表。
     * @param {Array} builtins 注册表条目
     * @param {Array} apps 自定义应用
     * @param {{order?:Object, pinned?:Object, sort?:string}} prefs
     */
    function mergeList(builtins, apps, prefs) {
        var p = prefs || {};
        var orderMap = p.order || {};
        var pinMap = p.pinned || {};
        var list = [];
        (Array.isArray(builtins) ? builtins : []).forEach(function (item, index) {
            list.push({
                id: item.id,
                kind: 'builtin',
                category: item.category,
                title: item.title,
                desc: item.desc,
                icon: item.icon,
                file: item.file,
                order: isNum(orderMap[item.id]) ? orderMap[item.id] : item.order != null ? item.order : index,
                pinned: pinMap[item.id] === true
            });
        });
        (Array.isArray(apps) ? apps : []).forEach(function (app) {
            list.push({
                id: app.id,
                kind: 'custom',
                category: 'custom',
                title: app.title,
                desc: '自定义应用',
                icon: 'sparkles',
                code: app.code,
                order: isNum(orderMap[app.id]) ? orderMap[app.id] : (app.order != null ? app.order : 1000),
                pinned: Object.prototype.hasOwnProperty.call(pinMap, app.id) ? pinMap[app.id] === true : app.pinned === true,
                updatedAt: app.updatedAt
            });
        });
        list.sort(function (a, b) {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            if (a.order !== b.order) return a.order - b.order;
            return String(a.title).localeCompare(String(b.title), 'zh-Hans-CN');
        });
        return list;
    }

    NC.schema = NC.schema || {};
    NC.schema.workshop = {
        DOC_VERSION: DOC_VERSION,
        LIMITS: LIMITS,
        DEFAULT_PARAMS: DEFAULT_PARAMS,
        EFFORTS: EFFORTS,
        parseCount: parseCount,
        formatCount: formatCount,
        normalizeParams: normalizeParams,
        defaultParams: defaultParams,
        extractHtml: extractHtml,
        normalizeGeneratedHtml: normalizeGeneratedHtml,
        validateGeneratedHtml: validateGeneratedHtml,
        wrapHtml: wrapHtml,
        themeCss: themeCss,
        bridgeScript: bridgeScript,
        earlyBridgeScript: earlyBridgeScript,
        buildSystemPrompt: buildSystemPrompt,
        normalizeApp: normalizeApp,
        normalizeVersion: normalizeVersion,
        normalizeTitle: normalizeTitle,
        mergeList: mergeList,
        newId: newId
    };
})(window);
