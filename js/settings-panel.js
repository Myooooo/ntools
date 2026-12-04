/**
 * settings-panel.js — nTools 全局设置面板（模型端点 / Todo AI / 通用 / 数据 / 关于）
 * 经典脚本，依赖 core / icons / ui / llm-store / ai（可选 schema-chat）。
 * 挂载：NC.settingsPanel
 *
 * 交互：右侧 Sheet 滑入；分区导航；Esc / 遮罩关闭；焦点陷阱；字段即时保存并给出状态。
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var util = NC.util;
    var icons = NC.icons;
    var ui = NC.ui;
    var events = NC.events;

    var sheet = null;
    var bodyEl = null;
    var navEl = null;
    var closeBtn = null;
    var statusEl = null;
    var statusTimer = null;
    var releaseTrap = null;
    var previousFocus = null;
    var currentSection = 'general';
    var editingProfileId = null;
    var sections = [];
    var built = false;
    var open = false;
    var pickerBtn = null;
    var pickerLabel = null;
    var settleTimer = null;
    var vvHandler = null;
    var vvRaf = 0;

    function store() { return NC.store && NC.store.llm; }
    function ai() { return NC.ai; }

    function toast(message, type) { ui.toast(message, { type: type || 'info' }); }

    function setStatus(message, isError) {
        if (!statusEl) return;
        statusEl.textContent = message;
        statusEl.classList.toggle('is-error', !!isError);
        statusEl.classList.add('is-visible');
        if (statusTimer) clearTimeout(statusTimer);
        statusTimer = setTimeout(function () {
            statusEl.classList.remove('is-visible');
        }, 2400);
    }

    /* 分区导航分组：10 个入口按「核心 / 工作台模块 / 系统」分三组，扫读更快 */
    var NAV_GROUPS = [
        { id: 'core', title: '核心' },
        { id: 'modules', title: '工作台模块' },
        { id: 'system', title: '系统' }
    ];

    function sectionMeta() {
        var moduleSections = (NC.modules && NC.modules.settingsSections)
            ? NC.modules.settingsSections()
            : [
                { id: 'todo', title: '待办事项', desc: 'Todo AI 识别与列表行为', icon: 'check-circle', group: 'modules' },
                { id: 'email', title: '邮箱维护', desc: '邮箱数据用量与备份入口', icon: 'mail', group: 'modules' },
                { id: 'notes', title: '笔记本', desc: '笔记库状态、默认视图与导出', icon: 'notebook-text', group: 'modules' },
                { id: 'nchat', title: 'nChat', desc: '当前端点与聊天入口', icon: 'messages-square', group: 'modules' },
                { id: 'workshop', title: '创意工坊', desc: '生成参数、内置工具与库用量', icon: 'wand', group: 'modules' }
            ];
        return [
            { id: 'general', title: '通用', desc: '主题、模式等基础设置', icon: 'settings', group: 'core' },
            { id: 'profiles', title: '模型端点', desc: 'OpenAI 或 BOCAI 兼容端点', icon: 'layers', group: 'core' }
        ].concat(moduleSections).concat([
            { id: 'data', title: '数据', desc: '备份、导入导出与本地数据清理', icon: 'download', group: 'system' },
            { id: 'about', title: '关于', desc: '版本、兼容性与快捷键', icon: 'info', group: 'system' }
        ]).concat(sections.map(function (section) {
            section.group = section.group || 'modules';
            return section;
        }));
    }

    function sectionGroup(id) {
        return id || 'modules';
    }

    /* 模块分区：保留入口，并给出「实时状态 + 实用默认值 + 快捷跳转」，
     * 不再显示「暂无可配置项」这种消极占位。 */
    var MODULE_TABS = ['notes', 'email', 'nchat', 'workshop'];

    var PREF_KEYS = {
        notesMode: 'ntools.notes.mode'
    };

    function prefGet(key, fallback) {
        try {
            var raw = global.localStorage.getItem(key);
            return raw == null ? fallback : raw;
        } catch (err) { return fallback; }
    }

    function prefSet(key, value) {
        try {
            global.localStorage.setItem(key, String(value));
            return true;
        } catch (err) { return false; }
    }

    /* ------------------------------------------------------------------ *
     * 基础组件
     * ------------------------------------------------------------------ */
    function field(labelText, control, hint) {
        var wrap = util.e('label', { class: 'sp-field' });
        wrap.appendChild(util.e('span', { class: 'sp-label', text: labelText }));
        wrap.appendChild(control);
        if (hint) wrap.appendChild(util.e('span', { class: 'sp-hint', text: hint }));
        return wrap;
    }

    function input(props) {
        return util.e('input', Object.assign({ class: 'nc-input', type: 'text', autocomplete: 'off' }, props || {}));
    }

    function button(label, opts) {
        var options = opts || {};
        var btn = util.e('button', {
            type: 'button',
            class: 'nc-btn' +
                (options.primary ? ' nc-btn--primary' : '') +
                (options.danger ? ' nc-btn--danger' : '') +
                (options.small ? ' nc-btn--sm' : '') +
                (options.ghost ? ' nc-btn--ghost' : '') +
                (options.iconOnly ? ' nc-btn--icon' : ''),
            text: label
        });
        if (options.icon && icons) {
            btn.textContent = '';
            btn.appendChild(icons.el(options.icon, options.iconSize || 15));
            if (!options.iconOnly && label) btn.appendChild(util.e('span', { text: label }));
        }
        if (options.onClick) btn.addEventListener('click', options.onClick);
        if (options.title) {
            btn.title = options.title;
            if (options.iconOnly || !label) btn.setAttribute('aria-label', options.title);
        }
        if (options.iconOnly && !options.title) btn.setAttribute('aria-label', label || '操作');
        return btn;
    }

    function switchField(labelText, checked, onChange) {
        var wrap = util.e('label', { class: 'nc-switch sp-switch' });
        var inputEl = util.e('input', { type: 'checkbox' });
        inputEl.checked = !!checked;
        inputEl.addEventListener('change', function () { onChange(inputEl.checked); });
        wrap.appendChild(inputEl);
        wrap.appendChild(util.e('span', { class: 'nc-switch__track' }));
        if (labelText) wrap.appendChild(util.e('span', { text: labelText }));
        return wrap;
    }

    /** macOS 风格纯开关控件（标题与说明置于行左侧，开关净居右） */
    function toggleControl(checked, onChange, ariaLabel) {
        var wrap = util.e('label', { class: 'nc-switch sp-toggle' });
        var inputEl = util.e('input', { type: 'checkbox' });
        if (ariaLabel) inputEl.setAttribute('aria-label', ariaLabel);
        inputEl.checked = !!checked;
        inputEl.addEventListener('change', function () { onChange(inputEl.checked, inputEl); });
        wrap.appendChild(inputEl);
        wrap.appendChild(util.e('span', { class: 'nc-switch__track' }));
        wrap._input = inputEl;
        return wrap;
    }

    /** macOS System Settings 分组容器：组标题在卡片外上方，内容在圆角卡片内，可选底部脚注 */
    function groupSection(title, opts) {
        var options = opts || {};
        var group = util.e('section', { class: 'sp-group' });
        if (title || options.desc) {
            var head = util.e('div', { class: 'sp-group__head' });
            if (title) head.appendChild(util.e('div', { class: 'sp-group__title', text: title }));
            if (options.desc) head.appendChild(util.e('div', { class: 'sp-group__desc', text: options.desc }));
            group.appendChild(head);
        }
        var card = util.e('div', { class: 'sp-group__card' });
        group.appendChild(card);
        if (options.foot) {
            group.appendChild(util.e('p', { class: 'sp-group__foot', text: options.foot }));
        }
        return {
            el: group,
            card: card,
            addRow: function (row) { card.appendChild(row); return row; },
            addSection: function (node) {
                var sec = util.e('div', { class: 'sp-card-section' });
                if (node) sec.appendChild(node);
                card.appendChild(sec);
                return sec;
            },
            addBody: function () {
                var body = util.e('div', { class: 'sp-group__body' });
                card.appendChild(body);
                return body;
            },
            setFoot: function (text) {
                var existing = group.querySelector('.sp-group__foot');
                if (existing) existing.textContent = text;
                else if (text) group.appendChild(util.e('p', { class: 'sp-group__foot', text: text }));
            }
        };
    }

    /** macOS 风格设置行：左标题+可选副标题，右对齐控件 */
    function settingRow(label, desc, control, opts) {
        var options = opts || {};
        var row = util.e('div', {
            class: 'sp-row' +
                (options.stack ? ' sp-row--stack' : '') +
                (options.disabled ? ' is-disabled' : '')
        });
        var info = util.e('div', { class: 'sp-row__info' });
        info.appendChild(util.e('span', { class: 'sp-row__label', text: label }));
        if (desc) info.appendChild(util.e('span', { class: 'sp-row__desc', text: desc }));
        row.appendChild(info);
        if (control != null) {
            var end = util.e('div', { class: 'sp-row__end' });
            if (typeof control === 'string') {
                end.appendChild(util.e('span', {
                    class: 'sp-row__value' + (options.error ? ' is-error' : ''),
                    text: control
                }));
            } else {
                end.appendChild(control);
            }
            row.appendChild(end);
        }
        return row;
    }

    function segmented(options, value, onChange) {
        var wrap = util.e('div', { class: 'nc-seg', role: 'group' });
        options.forEach(function (option) {
            var active = option.value === value;
            var btn = util.e('button', {
                type: 'button',
                class: 'nc-seg__btn' + (active ? ' is-active' : ''),
                text: option.label
            });
            btn.setAttribute('aria-pressed', active ? 'true' : 'false');
            btn.addEventListener('click', function () { onChange(option.value); });
            wrap.appendChild(btn);
        });
        return wrap;
    }

    function rangeRow(labelText, value, step, onChange, options) {
        var opts = options || {};
        var minVal = typeof opts.min === 'number' ? opts.min : 0;
        var maxVal = typeof opts.max === 'number' ? opts.max : 2;
        var wrap = util.e('div', { class: 'sp-range' });
        var label = util.e('span', { class: 'sp-label sp-range__label', text: labelText });
        var range = util.e('input', {
            type: 'range', min: String(minVal), max: String(maxVal), step: step,
            value: String(value), class: 'sp-range__input'
        });
        var numberBox = util.e('div', { class: 'nc-number sp-range__number' });
        var minus = util.e('button', {
            type: 'button', class: 'nc-number__btn',
            'aria-label': labelText + '减小', title: '减小'
        });
        minus.appendChild(icons.el('minus', 14));
        var number = util.e('input', {
            type: 'number', min: String(minVal), max: String(maxVal), step: step,
            value: String(value), class: 'nc-number__input',
            'aria-label': labelText
        });
        var plus = util.e('button', {
            type: 'button', class: 'nc-number__btn',
            'aria-label': labelText + '增大', title: '增大'
        });
        plus.appendChild(icons.el('plus', 14));
        numberBox.appendChild(minus);
        numberBox.appendChild(number);
        numberBox.appendChild(plus);
        function paintProgress() {
            var min = Number(range.min) || 0;
            var max = Number(range.max) || maxVal;
            var current = Number(range.value) || 0;
            var pct = max > min ? ((current - min) / (max - min)) * 100 : 0;
            range.style.setProperty('--sp-range-progress', Math.max(0, Math.min(100, pct)) + '%');
        }
        function sync(source) {
            var v = Math.min(maxVal, Math.max(minVal, Number(source.value) || 0));
            range.value = v;
            number.value = v;
            paintProgress();
            onChange(v);
        }
        range.addEventListener('input', function () { sync(range); });
        number.addEventListener('change', function () { sync(number); });
        function nudge(delta) {
            var next = Math.min(maxVal, Math.max(minVal, Math.round(((Number(number.value) || 0) + delta) * 100) / 100));
            number.value = String(next);
            sync(number);
        }
        minus.addEventListener('click', function () { nudge(-Number(step) || -0.01); });
        plus.addEventListener('click', function () { nudge(Number(step) || 0.01); });
        paintProgress();
        wrap.appendChild(label);
        wrap.appendChild(range);
        wrap.appendChild(numberBox);
        return wrap;
    }

    /* ------------------------------------------------------------------ *
     * 分区：Todo AI
     * ------------------------------------------------------------------ */
    /** 待办 tab：模块说明 + 原有 Todo AI 设置 */
    function renderModuleTab(container, id) {
        var meta = sectionMeta().filter(function (item) { return item.id === id; })[0] || {};
        var head = util.e('div', { class: 'sp-section-head' });
        var info = util.e('div', {});
        info.appendChild(util.e('h2', { class: 'sp-section-title', text: meta.title || id }));
        info.appendChild(util.e('p', { class: 'sp-section-desc', text: meta.desc || '' }));
        head.appendChild(info);
        container.appendChild(head);

        if (id === 'notes') NC.settingsModules.render('notes', container, moduleDeps());
        else if (id === 'email') NC.settingsModules.render('email', container, moduleDeps());
        else if (id === 'nchat') NC.settingsModules.render('nchat', container, moduleDeps());
        else if (id === 'workshop') {
            if (NC.settingsWorkshop && typeof NC.settingsWorkshop.render === 'function') {
                NC.settingsWorkshop.render(container, {
                    util: util, ui: ui, toast: toast, setStatus: setStatus,
                    moduleCard: moduleCard, moduleRows: moduleRows, button: button,
                    groupSection: groupSection, settingRow: settingRow, toggleControl: toggleControl,
                    switchField: switchField, segmented: segmented,
                    openModule: openModule, renderSection: renderSection
                });
            } else {
                container.appendChild(util.e('p', { class: 'sp-hint', text: '创意工坊设置模块未加载' }));
            }
        }
    }

    function moduleCard(title, desc) {
        var card = util.e('div', { class: 'sp-data-card' });
        card.appendChild(util.e('div', { class: 'sp-data-card__title', text: title }));
        if (desc) card.appendChild(util.e('div', { class: 'sp-data-card__desc', text: desc }));
        return card;
    }

    function moduleRows(card, pairs) {
        var rows = util.e('div', { class: 'sp-rows' });
        pairs.forEach(function (pair) {
            rows.appendChild(settingRow(pair[0], '', pair[1]));
        });
        card.appendChild(rows);
        return rows;
    }

    function modulePrefRow(card, label, options, value, onChange, desc) {
        var row = settingRow(label, desc || '', segmented(options, value, function (next) {
            prefSet(onChange && onChange.key ? onChange.key : '', next);
            onChange.onChange(next);
        }));
        card.appendChild(row);
        return row;
    }

    function openModule(tab) {
        close();
        if (NC.switchTab) NC.switchTab(tab, true);
    }

    function renderGeneral(container) {
        var head = util.e('div', { class: 'sp-section-head' });
        var info = util.e('div', {});
        info.appendChild(util.e('h2', { class: 'sp-section-title', text: '通用' }));
        info.appendChild(util.e('p', { class: 'sp-section-desc', text: '外观显示、启动偏好与工作习惯设置。' }));
        head.appendChild(info);
        container.appendChild(head);

        /* 分组 1：外观与性能 */
        var appearGroup = groupSection('外观与性能');
        var darkToggle = toggleControl(!NC.theme.isLight(), function (checked) {
            NC.theme.set(checked ? 'dark' : 'light');
            setStatus(checked ? '已切换至深色模式' : '已切换至浅色模式');
        }, '深色模式');
        darkToggle._input.setAttribute('data-sp-sync', 'dark-mode');
        appearGroup.addRow(settingRow('深色模式', '切换深色或浅色界面外观', darkToggle));

        var liteToggle = toggleControl(NC.theme.isLite(), function (checked) {
            NC.theme.setLite(checked);
            setStatus(checked ? '已开启 Lite 性能模式' : '已切换至标准材质模式');
        }, 'Lite 模式');
        liteToggle._input.setAttribute('data-sp-sync', 'lite-mode');
        appearGroup.addRow(settingRow('Lite 模式', '关闭模糊、阴影与位移动画，优先性能', liteToggle));
        container.appendChild(appearGroup.el);

        /* 分组 2：工作习惯 */
        var habitGroup = groupSection('工作习惯');
        var startSelect = util.e('select', { class: 'nc-select sp-select--start', 'aria-label': '启动时默认页面' });
        var tabTitles = (typeof NC.tabTitles === 'function' ? NC.tabTitles() : null) || {
            todo: '待办事项', email: '邮箱维护', nchat: 'nChat', md: '笔记本', workshop: '创意工坊'
        };
        var currentStart = typeof NC.getStartTab === 'function' ? NC.getStartTab() : 'todo';
        var startOptions = (NC.modules && NC.modules.startOptions)
            ? NC.modules.startOptions()
            : ['todo', 'email', 'md', 'nchat', 'workshop'].map(function (tab) {
                return { id: tab, label: tabTitles[tab] || tab };
            });
        startOptions.forEach(function (entry) {
            if (!tabTitles[entry.id]) return;
            var option = util.e('option', { value: entry.id, text: entry.label || tabTitles[entry.id] });
            if (entry.id === currentStart) option.selected = true;
            startSelect.appendChild(option);
        });
        startSelect.addEventListener('change', function () {
            if (typeof NC.setStartTab !== 'function') return;
            NC.setStartTab(startSelect.value);
            var label = tabTitles[startSelect.value] || startSelect.value;
            setStatus('启动页面已设为「' + label + '」');
            toast('下次启动将打开「' + label + '」', 'success');
        });
        habitGroup.addRow(settingRow(
            '启动时默认页面',
            '打开 ntools.html 且地址栏没有 #标签 时生效',
            startSelect,
            { stack: true }
        ));

        var workEnd = util.e('input', { type: 'time', class: 'nc-input sp-time', value: store().getWorkEndTime(), 'aria-label': '下班时间' });
        workEnd.addEventListener('change', function () {
            if (store().setWorkEndTime(workEnd.value)) {
                setStatus('下班时间已更新为 ' + workEnd.value);
                toast('下班时间：' + workEnd.value, 'success');
            } else {
                toast('时间格式无效', 'error');
                workEnd.value = store().getWorkEndTime();
            }
        });
        habitGroup.addRow(settingRow(
            '下班时间',
            '影响待办快捷时间「下班前 / 明天前 / 周五前 / 月底前」',
            workEnd,
            { stack: true }
        ));
        container.appendChild(habitGroup.el);

        /* 分组 3：存储与运行 */
        var sysGroup = groupSection('存储与运行');
        var chatStorage = NC.store.conversation && NC.store.conversation.getStorageInfo
            ? NC.store.conversation.getStorageInfo()
            : null;
        var storageText = NC.storage.memoryMode()
            ? '不可用（内存模式，关闭后丢失）'
            : (chatStorage && chatStorage.mode === 'indexedDB' ? '可用（IndexedDB）' : '可用（localStorage）');
        sysGroup.addRow(settingRow(
            '本地存储',
            '当前浏览器的持久化存储状态',
            storageText,
            { error: NC.storage.memoryMode() }
        ));
        container.appendChild(sysGroup.el);
    }

    /* ------------------------------------------------------------------ *
     * 分区：数据
     * ------------------------------------------------------------------ */
    /* ---------------- 笔记数据辅助 ---------------- */
    function ensureNotesReady(cb) {
        var notesStore = NC.store && NC.store.notes;
        if (notesStore && notesStore.isReady && notesStore.isReady()) { cb(notesStore); return; }
        if (typeof NC.loadNotesBundle !== 'function') { cb(null); return; }
        toast('正在准备笔记数据…', 'info');
        NC.loadNotesBundle().then(function () {
            if (NC.store.notes && NC.store.notes.init) NC.store.notes.init();
            var wait = function (tries) {
                var ready = NC.store.notes && NC.store.notes.isReady && NC.store.notes.isReady();
                if (ready || tries <= 0) { cb(ready ? NC.store.notes : null); return; }
                setTimeout(function () { wait(tries - 1); }, 120);
            };
            wait(40);
        }, function () { cb(null); });
    }

    function exportNotes(kind) {
        ensureNotesReady(function (notesStore) {
            if (!notesStore) { toast('笔记模块加载失败', 'error'); return; }
            if (kind === 'zip') {
                if (!NC.zip) { toast('打包模块未加载', 'error'); return; }
                var bundle = notesStore.exportBundle();
                var usedNames = Object.create(null);
                var files = (bundle.notes || []).map(function (note) {
                    var base = String(note.title || '未命名').replace(/[\\/:*?"<>|]+/g, '-').replace(/^\.+|\.+$/g, '').trim() || '未命名';
                    var candidate = base + '.md';
                    var n = 2;
                    while (usedNames[candidate.toLowerCase()]) {
                        candidate = base + ' (' + n + ').md';
                        n += 1;
                    }
                    usedNames[candidate.toLowerCase()] = true;
                    return { name: candidate, data: note.content || '' };
                });
                files.push({ name: '_ntools-notes.json', data: JSON.stringify(bundle, null, 2) });
                notesStore.flush().then(function () {
                    return NC.notesDb && NC.notesDb.getAllFiles ? NC.notesDb.getAllFiles() : [];
                }).then(function (records) {
                    var images = (records || []).filter(function (r) { return r && r.blob && r.name; });
                    return Promise.all(images.map(function (r) {
                        if (!r.blob.arrayBuffer) return null;
                        return r.blob.arrayBuffer().then(function (buf) {
                            return { name: '图片/' + r.name, data: new Uint8Array(buf) };
                        }).catch(function () { return null; });
                    })).then(function (pairs) {
                        var bytes = NC.zip.build(files.concat(pairs.filter(Boolean)));
                        var ok = util.downloadBlob('ntools-notes-' + Date.now() + '.zip',
                            new Blob([bytes], { type: 'application/zip' }), 'application/zip');
                        if (ok) toast('已导出 ' + (bundle.notes || []).length + ' 篇笔记（含图片）', 'success');
                        else toast('导出失败：浏览器阻止了下载', 'error');
                    });
                });
                return;
            }
            notesStore.flush().then(function () {
                var bundle = notesStore.exportBundle();
                var ok = util.downloadBlob('ntools-notes-' + Date.now() + '.json',
                    JSON.stringify(bundle, null, 2), 'application/json');
                toast(ok ? '已导出 ' + (bundle.notes || []).length + ' 篇笔记' : '导出失败：浏览器阻止了下载', ok ? 'success' : 'error');
            });
        });
    }

    function importNotes() {
        var inputEl = document.createElement('input');
        inputEl.type = 'file';
        inputEl.accept = '.json,application/json';
        inputEl.addEventListener('change', function () {
            var file = inputEl.files && inputEl.files[0];
            if (!file) return;
            var reader = new FileReader();
            reader.onload = function (event) {
                var raw = String(event.target.result || '');
                var parsed = null;
                try { parsed = NC.schema.notes.parseImport(raw); } catch (err) { parsed = null; }
                if (!parsed || !parsed.doc) { toast('不是有效的笔记备份', 'error'); return; }
                ensureNotesReady(function (notesStore) {
                    if (!notesStore) { toast('笔记模块加载失败', 'error'); return; }
                    var current = 0;
                    try { current = (notesStore.listSummaries ? notesStore.listSummaries() : notesStore.quickSwitch('')).length; } catch (err) { current = 0; }
                    ui.confirm('将导入 ' + parsed.doc.notes.length + ' 篇笔记（当前 ' + current + ' 篇），覆盖现有笔记。导入前会自动快照。', {
                        title: '导入笔记', confirmText: '覆盖导入', danger: true
                    }).then(function (ok) {
                        if (!ok) return;
                        notesStore.importVault(raw, { mode: 'replace' }).then(function (res) {
                            if (res && res.ok) {
                                toast('已导入 ' + res.added + ' 篇', 'success');
                                if (NC.view.notes && NC.view.notes.refresh) NC.view.notes.refresh();
                                renderSection('data');
                            } else {
                                toast('导入未完成：' + ((res && res.reason) || '未知原因'), 'error');
                            }
                        });
                    });
                });
            };
            reader.onerror = function () { toast('读取文件失败', 'error'); };
            reader.readAsText(file);
        });
        inputEl.click();
    }

    function renderNotesSnapshotList() {
        var box = util.e('div', { class: 'sp-snap-list' });
        var title = util.e('div', { class: 'sp-data-card__desc', text: '最近的笔记快照（导入 / 清空回收站前自动生成）' });
        box.appendChild(title);
        var durability = NC.durability;
        if (!durability || !durability.snapshot) {
            box.appendChild(util.e('div', { class: 'sp-hint', text: '快照模块未加载' }));
            return box;
        }
        durability.snapshot.list('notes').then(function (items) {
            if (!items || !items.length) {
                box.appendChild(util.e('div', { class: 'sp-hint', text: '还没有备份记录（导入或清空回收站前会自动备份）' }));
                return;
            }
            items.forEach(function (item) {
                var row = util.e('div', { class: 'sp-snap-row' });
                row.appendChild(util.e('span', { class: 'sp-snap-row__time', text: util.formatDateTime(item.at) }));
                var count = item.summary && util.isFiniteNum(item.summary.notes) ? item.summary.notes + ' 篇' : '';
                row.appendChild(util.e('span', { class: 'sp-snap-row__meta', text: count }));
                row.appendChild(button('恢复', {
                    small: true, ghost: true,
                    onClick: function () {
                        ui.confirm('用这份快照覆盖当前全部笔记？当前状态会先自动再存一份快照。', {
                            title: '恢复笔记快照', confirmText: '恢复', danger: true
                        }).then(function (ok) {
                            if (!ok) return;
                            durability.snapshot.read('notes', item.slot).then(function (doc) {
                                if (!doc || !Array.isArray(doc.notes)) { toast('快照不可用', 'error'); return; }
                                ensureNotesReady(function (notesStore) {
                                    if (!notesStore) { toast('笔记模块加载失败', 'error'); return; }
                                    notesStore.importVault(doc, { mode: 'replace' }).then(function (res) {
                                        if (res && res.ok) {
                                            toast('已恢复 ' + res.added + ' 篇笔记', 'success');
                                            if (NC.view.notes && NC.view.notes.refresh) NC.view.notes.refresh();
                                            renderSection('data');
                                        } else {
                                            toast('恢复失败', 'error');
                                        }
                                    });
                                });
                            });
                        });
                    }
                }));
                box.appendChild(row);
            });
        }).catch(function () {
            box.appendChild(util.e('div', { class: 'sp-hint', text: '快照读取失败' }));
        });
        return box;
    }

    /* ------------------------------------------------------------------ *
     * 一键备份（数据页顶部）
     * ------------------------------------------------------------------ */
    function exportEmailJson() {
        var doc = readEmailData();
        if (!doc) { toast('还没有邮件数据可导出', 'warn'); return; }
        var payload = {
            app: 'nTools',
            kind: 'email-backup',
            exportedAt: new Date().toISOString(),
            groups: doc.groups || [],
            emails: doc.emails || []
        };
        var name = 'ntools-email-' + new Date().toISOString().slice(0, 10) + '.json';
        var ok = util.downloadBlob(name, JSON.stringify(payload, null, 2), 'application/json');
        toast(ok ? '已导出 ' + (payload.emails.length) + ' 个邮箱地址' : '导出失败：浏览器阻止了下载', ok ? 'success' : 'error');
    }

    function importEmailJson() {
        var inputEl = document.createElement('input');
        inputEl.type = 'file';
        inputEl.accept = '.json,application/json';
        inputEl.addEventListener('change', function () {
            var file = inputEl.files && inputEl.files[0];
            if (!file) return;
            var reader = new FileReader();
            reader.onload = function (event) {
                var data = util.parseJSON(String(event.target.result || ''), null);
                if (!data || !Array.isArray(data.groups) || !Array.isArray(data.emails)) {
                    toast('不是有效的邮箱备份（需要 groups / emails 两个数组）', 'error');
                    return;
                }
                var current = readEmailData();
                var currentCount = current && Array.isArray(current.emails) ? current.emails.length : 0;
                ui.confirm('导入 ' + data.emails.length + ' 个邮箱地址、' + data.groups.length + ' 个分组（当前 ' + currentCount + ' 个）。将覆盖现有邮箱数据，覆盖前会留一份 .preimport 备份。', {
                    title: '导入邮箱数据', confirmText: '覆盖导入', danger: true
                }).then(function (ok) {
                    if (!ok) return;
                    try {
                        var prev = global.localStorage.getItem(EMAIL_DOC_KEY);
                        if (prev) global.localStorage.setItem(EMAIL_DOC_KEY + '.preimport', prev);
                        var rev = 0;
                        try { var parsed = util.parseJSON(prev, null); rev = parsed && util.isFiniteNum(parsed.revision) ? parsed.revision : 0; } catch (err) { rev = 0; }
                        global.localStorage.setItem(EMAIL_DOC_KEY, JSON.stringify({
                            schemaVersion: 1,
                            revision: rev + 1,
                            updatedAt: Date.now(),
                            groups: data.groups,
                            emails: data.emails
                        }));
                        events.emit(NC.eventNames.emailImported);
                        toast('已导入 ' + data.emails.length + ' 个邮箱地址', 'success');
                        renderSection('email');
                    } catch (err) {
                        toast('导入失败：本地存储写入失败', 'error');
                    }
                });
            };
            reader.onerror = function () { toast('读取文件失败', 'error'); };
            reader.readAsText(file);
        });
        inputEl.click();
    }

    function renderEmailTransferCard() {
        var group = groupSection('邮箱数据（JSON）', {
            desc: '导出的 JSON 只包含分组与地址，可单独迁移到另一台机器。'
        });
        var bar = util.e('div', { class: 'sp-data-card__actions' });
        bar.appendChild(button('导出邮箱 JSON', { small: true, icon: 'download', onClick: exportEmailJson }));
        bar.appendChild(button('导入邮箱 JSON', { small: true, ghost: true, icon: 'upload', onClick: importEmailJson }));
        group.addSection(bar);
        return group.el;
    }

    /** 本地存储用量（所有 NC.storage 键的近似字节数） */
    var LEGACY_KEYS = [
        { key: 'ntools_todo', label: '待办 v1 旧数据' },
        { key: 'ntools.todo.v1_backup', label: '待办 v1 迁移备份' },
        { key: 'nchat-conversation', label: '聊天 v1 旧数据' },
        { key: 'nchat-conversation.v2', label: '聊天 v2 旧数据' },
        { key: 'nchat-settings', label: '旧 nChat 端点配置' },
        { key: 'boc_email_system_groups_v1', label: '邮件旧分组键' },
        { key: 'boc_email_system_emails_v1', label: '邮件旧地址键' }
    ];

    function listLegacyEntries() {
        var out = [];
        LEGACY_KEYS.forEach(function (item) {
            var raw = null;
            try { raw = global.localStorage.getItem(item.key); } catch (err) { raw = null; }
            if (raw == null) return;
            out.push({ key: item.key, label: item.label, bytes: raw.length });
        });
        try {
            NC.storage.keys().forEach(function (name) {
                if (!name || name.indexOf('.corrupt.') === -1) return;
                var raw = global.localStorage.getItem(name);
                out.push({ key: name, label: '损坏数据备份', bytes: raw ? raw.length : 0 });
            });
        } catch (err) { /* ignore */ }
        return out;
    }

    function renderLegacyCard() {
        var group = groupSection('历史版本数据', {
            desc: '迁移到新格式后保留的旧键，占用的仍是同一份本地存储配额。确认新数据无误后可清理。'
        });
        var sec = group.addSection();
        var listEl = util.e('div', { class: 'sp-snap-list' });
        sec.appendChild(listEl);

        function renderList() {
            listEl.textContent = '';
            var entries = listLegacyEntries();
            if (!entries.length) {
                listEl.appendChild(util.e('div', { class: 'sp-hint', text: '没有需要清理的旧数据' }));
                return;
            }
            var total = 0;
            entries.forEach(function (item) {
                total += item.bytes;
                var row = util.e('div', { class: 'sp-snap-row' });
                row.appendChild(util.e('span', { class: 'sp-snap-row__time', text: item.label }));
                row.appendChild(util.e('span', { class: 'sp-snap-row__meta', text: util.formatBytes(item.bytes) }));
                listEl.appendChild(row);
            });
            listEl.appendChild(util.e('div', {
                class: 'sp-hint',
                text: '合计约 ' + util.formatBytes(total) + '，共 ' + entries.length + ' 个旧键'
            }));

            var actions = util.e('div', { class: 'sp-data-card__actions' });
            actions.appendChild(button('清理旧数据', {
                small: true, danger: true, icon: 'trash',
                onClick: function () {
                    ui.confirm(
                        '将删除 ' + entries.length + ' 个历史键（约 ' + util.formatBytes(total) + '）。' +
                        '它们只用于回退到旧版本，删除后不可恢复。建议先「导出全部本地数据」。',
                        { title: '清理历史版本数据', confirmText: '删除', danger: true }
                    ).then(function (ok) {
                        if (!ok) return;
                        var removed = 0;
                        entries.forEach(function (item) {
                            try { global.localStorage.removeItem(item.key); removed += 1; } catch (err) { /* ignore */ }
                        });
                        toast('已清理 ' + removed + ' 个历史键', 'success');
                        renderList();
                    });
                }
            }));
            listEl.appendChild(actions);
        }

        renderList();
        return group.el;
    }

    /* ------------------------------------------------------------------ *
     * 分区：数据 —— 环形快照恢复
     * ------------------------------------------------------------------ */
    function renderSnapshotCard() {
        var group = groupSection('待办快照', {
            desc: '自动保留最近 3 份待办快照（约每 10 分钟或每 20 次保存一次），主数据损坏时可回滚。'
        });
        var sec = group.addSection();
        var listEl = util.e('div', { class: 'sp-snap-list' });
        sec.appendChild(listEl);

        var store = NC.store.todo;
        if (!store || typeof store.listSnapshots !== 'function') {
            listEl.appendChild(util.e('div', { class: 'sp-hint', text: '待办模块未加载' }));
            return group.el;
        }

        function renderList() {
            listEl.textContent = '';
            store.listSnapshots().then(function (items) {
                if (!items || !items.length) {
                    listEl.appendChild(util.e('div', { class: 'sp-hint', text: '还没有快照（首次自动保存后生成）' }));
                    return;
                }
                items.forEach(function (item) {
                    var row = util.e('div', { class: 'sp-snap-row' });
                    var when = util.formatDateTime(item.at);
                    var count = item.summary && util.isFiniteNum(item.summary.tasks) ? item.summary.tasks + ' 条任务' : '';
                    row.appendChild(util.e('span', { class: 'sp-snap-row__time', text: when }));
                    row.appendChild(util.e('span', { class: 'sp-snap-row__meta', text: count }));
                    row.appendChild(button('恢复', {
                        small: true, ghost: true,
                        onClick: function () {
                            ui.confirm('用 ' + when + ' 的快照覆盖当前待办？当前状态会先自动存一份快照。', {
                                title: '恢复快照',
                                confirmText: '恢复',
                                danger: true
                            }).then(function (ok) {
                                if (!ok) return;
                                store.restoreSnapshot(item.slot).then(function (res) {
                                    if (res && res.ok) {
                                        toast('已恢复 ' + res.tasks + ' 条任务', 'success');
                                        renderSection('data');
                                    } else {
                                        toast('恢复失败：' + ((res && res.reason) || '未知原因'), 'error');
                                    }
                                });
                            });
                        }
                    }));
                    listEl.appendChild(row);
                });
            }).catch(function () {
                listEl.appendChild(util.e('div', { class: 'sp-hint', text: '快照读取失败' }));
            });
        }

        renderList();
        return group.el;
    }

    var EMAIL_DOC_KEY = 'ntools.email.v1';
    var LEGACY_EMAIL_KEYS = { groups: 'boc_email_system_groups_v1', emails: 'boc_email_system_emails_v1' };

    function readEmailData() {
        try {
            var doc = util.parseJSON(global.localStorage.getItem(EMAIL_DOC_KEY), null);
            if (doc && util.isPlainObject(doc) && Array.isArray(doc.groups) && Array.isArray(doc.emails)) {
                return { schemaVersion: doc.schemaVersion || 1, groups: doc.groups, emails: doc.emails };
            }
            /* 尚未迁移到 v1 文档时，回退读两个旧键 */
            var groups = util.parseJSON(global.localStorage.getItem(LEGACY_EMAIL_KEYS.groups), null);
            var emails = util.parseJSON(global.localStorage.getItem(LEGACY_EMAIL_KEYS.emails), null);
            if (Array.isArray(groups) || Array.isArray(emails)) {
                return {
                    groups: Array.isArray(groups) ? groups : [],
                    emails: Array.isArray(emails) ? emails : []
                };
            }
        } catch (err) { /* ignore */ }
        return null;
    }

    /* ------------------------------------------------------------------ *
     * 分区：关于
     * ------------------------------------------------------------------ */
    function renderAbout(container) {
        var head = util.e('div', { class: 'sp-section-head' });
        var info = util.e('div', {});
        info.appendChild(util.e('h2', { class: 'sp-section-title', text: '关于 nTools' }));
        info.appendChild(util.e('p', { class: 'sp-section-desc', text: '本地优先的 AI 聊天与效率工具，无服务器、无构建链。' }));
        head.appendChild(info);
        container.appendChild(head);

        var envGroup = groupSection('运行环境');
        [
            ['版本', 'v' + (NC.version || '2.0.0')],
            ['浏览器内核', 'Chromium ' + ((NC.compat && NC.compat.features.chromeVersion) || '未知')],
            ['运行协议', (global.location && global.location.protocol) || ''],
            ['存储模式', NC.storage.memoryMode() ? '内存模式' : 'localStorage / IndexedDB']
        ].forEach(function (item) {
            envGroup.addRow(settingRow(item[0], '', item[1]));
        });
        container.appendChild(envGroup.el);

        var helpGroup = groupSection('诊断与帮助', {
            foot: '提示：Chrome 102 / 麒麟 ARM / file:// 均可运行；如遇网络失败请检查内网网关 CORS（Origin: null）。'
        });
        helpGroup.addRow(settingRow(
            '兼容性自检',
            '检查浏览器存储、动画、沙箱与离线能力',
            button('运行自检', {
                small: true, icon: 'external',
                onClick: function () { global.open('checks/compat-check.html', '_blank'); }
            })
        ));
        helpGroup.addRow(settingRow(
            '快捷键与帮助',
            '查看待办、笔记本与全局键盘快捷键说明',
            button('打开帮助', {
                small: true, ghost: true, icon: 'command',
                onClick: function () {
                    close();
                    if (NC.tools.todo && NC.tools.todo.openHelp) NC.tools.todo.openHelp();
                }
            })
        ));
        container.appendChild(helpGroup.el);
    }

    /* ------------------------------------------------------------------ *
     * 渲染与开关
     * ------------------------------------------------------------------ */
    function withNotesStore(fn) {
        ensureNotesReady(fn);
    }

    function dataDeps() {
        return {
            util: util, ui: ui, toast: toast, button: button, events: events,
            groupSection: groupSection, settingRow: settingRow, toggleControl: toggleControl,
            moduleCard: moduleCard, moduleRows: moduleRows,
            openModule: openModule, renderSection: renderSection,
            global: global,
            renderEmailTransferCard: renderEmailTransferCard,
            renderSnapshotCard: renderSnapshotCard,
            renderLegacyCard: renderLegacyCard,
            exportNotes: exportNotes, importNotes: importNotes, withNotesStore: withNotesStore,
            renderNotesSnapshotList: renderNotesSnapshotList
        };
    }

    function moduleDeps() {
        return {
            util: util, ui: ui, toast: toast, setStatus: setStatus, close: close,
            button: button, field: field, input: input,
            groupSection: groupSection, settingRow: settingRow, toggleControl: toggleControl,
            switchField: switchField, segmented: segmented, rangeRow: rangeRow,
            moduleCard: moduleCard, moduleRows: moduleRows, modulePrefRow: modulePrefRow,
            openModule: openModule, renderSection: renderSection,
            store: store, ai: ai, prefGet: prefGet, prefSet: prefSet, PREF_KEYS: PREF_KEYS,
            readEmailData: readEmailData, renderEmailTransferCard: renderEmailTransferCard,
            exportNotes: exportNotes, importNotes: importNotes,
            renderNotesSnapshotList: renderNotesSnapshotList,
            emailDocKey: EMAIL_DOC_KEY,
            exportEmailJson: exportEmailJson, importEmailJson: importEmailJson,
            setEditingId: function (value) { editingProfileId = value; }
        };
    }

    function profileDeps() {
        return {
            util: util, ui: ui, toast: toast, setStatus: setStatus,
            field: field, input: input, button: button,
            groupSection: groupSection, settingRow: settingRow, toggleControl: toggleControl,
            switchField: switchField, segmented: segmented, rangeRow: rangeRow,
            store: store, ai: ai, renderSection: renderSection,
            bodyEl: bodyEl,
            getBodyEl: function () { return bodyEl; },
            getEditingId: function () { return editingProfileId; },
            setEditingId: function (value) { editingProfileId = value; }
        };
    }

    function renderSection(id, opts) {
        var silent = !!(opts && opts.silent);
        currentSection = id;
        Array.prototype.forEach.call(navEl.children, function (nav) {
            var active = nav.getAttribute('data-section') === id;
            nav.classList.toggle('is-active', active);
            if (active) nav.setAttribute('aria-current', 'page');
            else nav.removeAttribute('aria-current');
        });
        if (pickerLabel) {
            var currentMeta = sectionMeta().filter(function (item) { return item.id === id; })[0];
            pickerLabel.textContent = currentMeta ? currentMeta.title : '设置';
        }
        /* 移动端：把当前分区滚进视野，避免“当前项在屏外” */
        var activeNav = navEl.querySelector('.sp-nav.is-active');
        if (activeNav && navEl.scrollWidth > navEl.clientWidth + 1) {
            var targetLeft = activeNav.offsetLeft - (navEl.clientWidth - activeNav.offsetWidth) / 2;
            try {
                navEl.scrollTo({ left: Math.max(0, targetLeft), behavior: (NC.theme && NC.theme.isLite()) ? 'auto' : 'smooth' });
            } catch (err) {
                navEl.scrollLeft = Math.max(0, targetLeft);
            }
        }
        bodyEl.textContent = '';
        bodyEl.scrollTop = 0;
        var wrap = util.e('div', { class: 'sp-content' + (silent ? '' : ' nc-anim-in') });
        if (id === 'profiles') {
            if (NC.settingsProfiles && typeof NC.settingsProfiles.render === 'function') {
                NC.settingsProfiles.render(wrap, profileDeps());
            } else {
                wrap.appendChild(util.e('p', { class: 'sp-hint', text: '端点设置模块未加载' }));
            }
        }
        else if (id === 'todo') {
            if (NC.settingsModules) NC.settingsModules.render('todo', wrap, moduleDeps());
            else wrap.appendChild(util.e('p', { class: 'sp-hint', text: '模块设置未加载' }));
        }
        else if (id === 'general') renderGeneral(wrap);
        else if (id === 'data') {
            if (NC.settingsData && typeof NC.settingsData.render === 'function') {
                NC.settingsData.render(wrap, dataDeps());
            } else {
                wrap.appendChild(util.e('p', { class: 'sp-hint', text: '数据设置模块未加载' }));
            }
        }
        else if (id === 'about') renderAbout(wrap);
        else if (MODULE_TABS.indexOf(id) > -1) renderModuleTab(wrap, id);
        else {
            var custom = sections.filter(function (section) { return section.id === id; })[0];
            if (custom && custom.render) custom.render(wrap, { store: store(), ui: ui, toast: toast });
        }
        bodyEl.appendChild(wrap);
    }

    function build() {
        if (built) return;
        var existing = document.getElementById('settings-sheet');
        if (existing) {
            sheet = existing;
        } else {
            sheet = util.e('section', {
                id: 'settings-sheet', class: 'settings-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': '设置', hidden: true
            });
            document.body.appendChild(sheet);
        }
        sheet.textContent = '';
        var backdrop = util.e('div', { class: 'settings-sheet__backdrop nc-material-scrim' });
        backdrop.addEventListener('click', close);
        sheet.appendChild(backdrop);

        var panel = util.e('div', { class: 'settings-sheet__panel nc-material-sheet' });
        var head = util.e('div', { class: 'settings-sheet__head' });
        head.appendChild(util.e('div', { class: 'settings-sheet__title', text: '设置' }));
        pickerBtn = util.e('button', { type: 'button', class: 'settings-sheet__picker', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': '切换设置分区' });
        pickerLabel = util.e('span', { class: 'settings-sheet__picker-label', text: '通用' });
        pickerBtn.appendChild(pickerLabel);
        pickerBtn.appendChild(icons.el('chevron-down', 14));
        pickerBtn.addEventListener('click', function () {
            var items = sectionMeta().map(function (section) {
                return {
                    label: section.title,
                    icon: section.icon,
                    hint: section.id === currentSection ? '当前' : '',
                    onSelect: function () { editingProfileId = null; renderSection(section.id); }
                };
            });
            ui.openMenu(pickerBtn, items);
        });
        head.appendChild(pickerBtn);
        closeBtn = button('', { ghost: true, small: true, iconOnly: true, icon: 'x', iconSize: 16, title: '关闭设置' });
        closeBtn.classList.add('settings-sheet__close');
        closeBtn.setAttribute('aria-label', '关闭设置');
        closeBtn.addEventListener('click', close);
        head.appendChild(closeBtn);
        panel.appendChild(head);

        var layout = util.e('div', { class: 'settings-sheet__layout' });
        navEl = util.e('nav', { class: 'settings-sheet__nav', 'aria-label': '设置分区' });
        var allSections = sectionMeta();
        NAV_GROUPS.forEach(function (group) {
            var items = allSections.filter(function (section) { return sectionGroup(section.group) === group.id; });
            if (!items.length) return;
            navEl.appendChild(util.e('div', { class: 'sp-nav-group', text: group.title, 'aria-hidden': 'true' }));
            items.forEach(function (section) {
                var nav = util.e('button', {
                    type: 'button',
                    class: 'sp-nav',
                    title: section.desc || section.title,
                    dataset: { section: section.id }
                });
                nav.appendChild(icons.el(section.icon, 16));
                var text = util.e('span', { class: 'sp-nav__text' });
                text.appendChild(util.e('span', { class: 'sp-nav__title', text: section.title }));
                nav.appendChild(text);
                nav.addEventListener('click', function () { editingProfileId = null; renderSection(section.id); });
                navEl.appendChild(nav);
            });
        });
        layout.appendChild(navEl);

        var main = util.e('div', { class: 'settings-sheet__main' });
        bodyEl = util.e('div', { class: 'settings-sheet__body nc-scroll' });
        main.appendChild(bodyEl);
        statusEl = util.e('span', { class: 'settings-sheet__status', role: 'status', 'aria-live': 'polite' });
        main.appendChild(statusEl);
        layout.appendChild(main);
        panel.appendChild(layout);
        sheet.appendChild(panel);

        if (!sheet.__eventsBound) {
            sheet.__eventsBound = true;
            sheet.addEventListener('keydown', function (event) {
                if (event.key === 'Escape') { event.stopPropagation(); close(); }
            });
            sheet.addEventListener('focusin', function (event) {
                var target = event.target;
                if (!target || !/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
                global.setTimeout(function () {
                    if (!open) return;
                    try {
                        target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
                    } catch (err) { /* ignore */ }
                }, 280);
            });
        }
        built = true;
    }

    function openSheet(sectionId) {
        build();
        previousFocus = document.activeElement;
        sheet.hidden = false;
        sheet.classList.remove('is-closing');
        // 强制提交初始态，保证第一帧有 0 的起点
        void sheet.offsetWidth;
        sheet.classList.add('is-open');
        open = true;
        renderSection(sectionId || currentSection || 'general', { silent: true });
        releaseTrap = ui.trapFocus(sheet);
        setTimeout(function () {
            if (closeBtn) {
                try { closeBtn.focus({ preventScroll: true }); } catch (err) { closeBtn.focus(); }
            }
        }, 120);
        // 等面板落位后再加一层柔和模糊，避免 transform 动画期间逐帧重算
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(function () {
            settleTimer = null;
            if (open) sheet.classList.add('is-settled');
        }, 360);
        bindViewport();
        syncViewport();
        global.setTimeout(syncViewport, 60);
    }

    function syncViewport() {
        if (!open || !sheet) return;
        var viewport = global.visualViewport;
        var height = viewport && viewport.height ? viewport.height : global.innerHeight;
        if (!height || height < 240) return;
        sheet.style.setProperty('--nc-vv-height', Math.round(height) + 'px');
    }

    function bindViewport() {
        var viewport = global.visualViewport;
        if (!viewport || vvHandler) return;
        vvHandler = function () {
            if (vvRaf) return;
            vvRaf = global.requestAnimationFrame(function () {
                vvRaf = 0;
                syncViewport();
            });
        };
        viewport.addEventListener('resize', vvHandler);
        viewport.addEventListener('scroll', vvHandler);
    }

    function unbindViewport() {
        var viewport = global.visualViewport;
        if (viewport && vvHandler) {
            viewport.removeEventListener('resize', vvHandler);
            viewport.removeEventListener('scroll', vvHandler);
        }
        vvHandler = null;
        if (vvRaf) { global.cancelAnimationFrame(vvRaf); vvRaf = 0; }
        if (sheet) sheet.style.removeProperty('--nc-vv-height');
    }

    function finishClose() {
        if (open) return;
        sheet.hidden = true;
        sheet.classList.remove('is-closing', 'is-settled');
    }

    function close() {
        if (!built || !open) return;
        open = false;
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
        sheet.classList.remove('is-settled');
        sheet.classList.add('is-closing');
        sheet.classList.remove('is-open');
        unbindViewport();
        if (releaseTrap) { releaseTrap(); releaseTrap = null; }
        var panel = sheet.querySelector('.settings-sheet__panel');
        var done = false;
        function onEnd(event) {
            if (done || event.target !== panel) return;
            if (event.propertyName !== 'opacity' && event.propertyName !== 'transform') return;
            done = true;
            panel.removeEventListener('transitionend', onEnd);
            finishClose();
        }
        if (panel) panel.addEventListener('transitionend', onEnd);
        setTimeout(function () {
            if (done) return;
            done = true;
            if (panel) panel.removeEventListener('transitionend', onEnd);
            finishClose();
        }, 300);
        if (previousFocus && previousFocus.focus) {
            try { previousFocus.focus({ preventScroll: true }); } catch (err) { previousFocus.focus(); }
        }
    }

    function init() {
        if (NC._settingsPanelInit) return;
        NC._settingsPanelInit = true;
        var btn = document.getElementById('settings-btn');
        if (btn && btn.getAttribute('data-nc-settings-lazy') !== '1') {
            btn.addEventListener('click', function () { openSheet('profiles'); });
        }
        events.on(NC.eventNames.appOpenSettings, function (payload) {
            openSheet(payload && payload.section);
        });
        events.on(NC.eventNames.themeChanged, function () {
            if (!open || !bodyEl) return;
            var darkInput = bodyEl.querySelector('[data-sp-sync="dark-mode"]');
            if (darkInput) darkInput.checked = !NC.theme.isLight();
        });
        events.on(NC.eventNames.liteChanged, function () {
            if (!open || !bodyEl) return;
            var liteInput = bodyEl.querySelector('[data-sp-sync="lite-mode"]');
            if (liteInput) liteInput.checked = NC.theme.isLite();
        });
        // 端点变化时刷新（若设置面板打开且处于端点/Todo AI 分区）
        store().subscribe(function () {
            if (!open) return;
            if (currentSection === 'profiles' && !editingProfileId) renderSection('profiles');
            else if (currentSection === 'todo') { /* 保持输入 */ }
        });
    }

    function registerSection(section) {
        if (!section || !section.id || typeof section.render !== 'function') return false;
        if (sections.some(function (item) { return item.id === section.id; })) return false;
        sections.push({
            id: section.id,
            title: section.title || section.id,
            desc: section.desc || '',
            icon: section.icon || 'info',
            order: section.order || 99,
            render: section.render
        });
        sections.sort(function (a, b) { return a.order - b.order; });
        built = false;
        return true;
    }

    NC.settingsPanel = {
        init: init,
        open: openSheet,
        close: close,
        registerSection: registerSection,
        renderSection: renderSection,
        isOpen: function () { return open; }
    };
})(window);
