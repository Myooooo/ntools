/**
 * settings-modules.js — 设置面板的模块分区（待办 / 笔记本 / 邮箱维护 / nChat / Todo AI）
 * 随设置面板按需加载；由 NC.settingsModules.render(kind, container, deps) 调用。
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};

    function render(kind, container, deps) {
        var util = deps.util;
        var ui = deps.ui;
        var toast = deps.toast;
        var setStatus = deps.setStatus;
        var button = deps.button;
        var field = deps.field;
        var input = deps.input;
        var switchField = deps.switchField;
        var segmented = deps.segmented;
        var rangeRow = deps.rangeRow;
        var groupSection = deps.groupSection;
        var settingRow = deps.settingRow;
        var toggleControl = deps.toggleControl;
        var moduleCard = deps.moduleCard;
        var moduleRows = deps.moduleRows;
        var modulePrefRow = deps.modulePrefRow;
        var openModule = deps.openModule;
        var renderSection = deps.renderSection;
        var store = deps.store;
        var ai = deps.ai;
        var prefGet = deps.prefGet;
        var prefSet = deps.prefSet;
        var PREF_KEYS = deps.PREF_KEYS;
        var readEmailData = deps.readEmailData;
        var renderEmailTransferCard = deps.renderEmailTransferCard;
        var exportNotes = deps.exportNotes;
        var importNotes = deps.importNotes;
        var renderNotesSnapshotList = deps.renderNotesSnapshotList;
        var EMAIL_DOC_KEY = deps.emailDocKey;
        var exportEmailJson = deps.exportEmailJson;
        var importEmailJson = deps.importEmailJson;

    function renderTodoModule(container) {
        var head = util.e('div', { class: 'sp-section-head' });
        var info = util.e('div', {});
        info.appendChild(util.e('h2', { class: 'sp-section-title', text: '待办' }));
        info.appendChild(util.e('p', {
            class: 'sp-section-desc',
            text: '配置默认视图、「AI 识别任务」以及「AI 周报生成」的模型端点、提示词与采样参数。'
        }));
        head.appendChild(info);
        container.appendChild(head);

        var viewGroup = groupSection('列表与视图');
        var currentView = NC.prefs && NC.prefs.get ? NC.prefs.get('ntools.todo.defaultView', 'list') : 'list';
        if (currentView !== 'timeline') currentView = 'list';
        viewGroup.addRow(settingRow(
            '默认视图',
            '打开待办事项时默认显示的视图；页面内仍可随时切换',
            segmented([
                { value: 'list', label: '列表' },
                { value: 'timeline', label: '全景' }
            ], currentView, function (next) {
                if (NC.prefs && NC.prefs.set) NC.prefs.set('ntools.todo.defaultView', next);
                try {
                    if (NC.store && NC.store.todo && NC.store.todo.updateSettings) {
                        NC.store.todo.updateSettings({ viewMode: next });
                    }
                } catch (err) { /* ignore */ }
                setStatus(next === 'timeline' ? '打开待办时默认显示全景' : '打开待办时默认显示列表');
                toast(next === 'timeline' ? '默认视图：全景' : '默认视图：列表', 'success');
            })
        ));
        container.appendChild(viewGroup.el);

        renderTodoAi(container);
        renderTodoReport(container);
    }

    /** 模块 tab：实时状态 + 默认偏好 + 快捷操作 */
    function renderNotesModule(container) {
        var notesStore = NC.store && NC.store.notes;
        var ready = !!(notesStore && notesStore.isReady && notesStore.isReady());
        var count = 0;
        var folders = 0;
        var engine = '尚未加载';
        try {
            if (ready) {
                count = (notesStore.listSummaries ? notesStore.listSummaries() : notesStore.quickSwitch('')).length;
                folders = (notesStore.getFolders() || []).length;
                var st = notesStore.saveState ? notesStore.saveState() : {};
                engine = st.mode === 'idb' ? 'IndexedDB' : 'localStorage 降级';
                if (st.readOnly) engine += ' · 只读';
            }
        } catch (err) { /* ignore */ }

        var statusGroup = groupSection('模块状态', { desc: '打开一次「笔记」后这里会显示真实用量。' });
        [
            ['笔记数量', ready ? count + ' 篇' : '尚未加载'],
            ['文件夹', ready ? folders + ' 个' : '—'],
            ['存储引擎', engine]
        ].forEach(function (pair) { statusGroup.addRow(settingRow(pair[0], '', pair[1])); });
        container.appendChild(statusGroup.el);

        var prefGroup = groupSection('默认偏好');
        var current = prefGet(PREF_KEYS.notesMode, 'edit') === 'read' ? 'read' : 'edit';
        prefGroup.addRow(settingRow(
            '打开时默认视图',
            '打开笔记时的初始模式（可随时用 Ctrl+E 切换）',
            segmented([
                { value: 'edit', label: '编辑' },
                { value: 'read', label: '阅读' }
            ], current, function (next) {
                prefSet(PREF_KEYS.notesMode, next);
                setStatus('已保存笔记默认视图');
            })
        ));
        container.appendChild(prefGroup.el);

        var actionsGroup = groupSection('快捷操作');
        var bar = util.e('div', { class: 'sp-data-card__actions' });
        bar.appendChild(button('打开笔记', { small: true, primary: true, icon: 'notebook-text', onClick: function () { openModule('md'); } }));
        bar.appendChild(button('回收站', { small: true, ghost: true, icon: 'trash', onClick: openNotesTrash }));
        bar.appendChild(button('导出 JSON', {
            small: true, ghost: true, icon: 'download',
            onClick: function () { exportNotes('json'); }
        }));
        bar.appendChild(button('导出 ZIP（含图片）', {
            small: true, ghost: true, icon: 'download',
            onClick: function () { exportNotes('zip'); }
        }));
        actionsGroup.addSection(bar);
        container.appendChild(actionsGroup.el);
    }

    function openNotesTrash() {
        var modal = null;
        var list = util.e('div', { class: 'sp-trash-list' });
        var hint = util.e('p', { class: 'sp-hint', text: '' });

        function notesStore() {
            var store = NC.store && NC.store.notes;
            return store && store.isReady && store.isReady() ? store : null;
        }

        function ensureStore(done) {
            if (notesStore()) { done(); return; }
            if (typeof NC.loadNotesBundle !== 'function') { done(); return; }
            list.textContent = '正在准备笔记数据…';
            NC.loadNotesBundle().then(function () {
                if (NC.store.notes && NC.store.notes.init) NC.store.notes.init();
                var tries = 40;
                (function wait() {
                    if (notesStore() || tries <= 0) { done(); return; }
                    tries -= 1;
                    setTimeout(wait, 120);
                })();
            }, function () { done(); });
        }

        function trashedNotes(store) {
            if (typeof store.listTrash === 'function') return store.listTrash();
            var out = [];
            store.quickSwitch('').forEach(function (item) {
                var note = store.getNote(item.id);
                if (note && note.deletedAt) out.push(note);
            });
            return out;
        }

        function buildRow(store, note) {
            var row = util.e('div', { class: 'sp-trash-row' });
            var body = util.e('div', { class: 'sp-trash-row__body' });
            body.appendChild(util.e('div', { class: 'sp-trash-row__title', text: note.title || '未命名笔记' }));
            body.appendChild(util.e('div', {
                class: 'sp-trash-row__meta',
                text: '删除于 ' + util.formatDateTime(note.deletedAt)
            }));
            row.appendChild(body);

            var actions = util.e('div', { class: 'sp-trash-row__actions' });
            var readOnly = !!(store.saveState && store.saveState().readOnly);
            actions.appendChild(button('恢复', {
                small: true, icon: 'rotate-ccw',
                onClick: function () {
                    if (store.restoreNote(note.id)) {
                        toast('已恢复「' + (note.title || '未命名笔记') + '」', 'success');
                        renderList();
                    } else {
                        toast('恢复失败', 'error');
                    }
                }
            }));
            actions.appendChild(button('彻底删除', {
                small: true, ghost: true, danger: true, icon: 'trash',
                onClick: function () {
                    ui.confirm('彻底删除「' + (note.title || '未命名笔记') + '」？此操作不可恢复，删除前会自动备份。', {
                        title: '彻底删除', confirmText: '删除', danger: true
                    }).then(function (ok) {
                        if (!ok) return;
                        if (store.purgeNote(note.id)) {
                            toast('已彻底删除', 'success');
                            renderList();
                        } else {
                            toast('删除失败', 'error');
                        }
                    });
                }
            }));
            if (readOnly) {
                Array.prototype.forEach.call(actions.querySelectorAll('button'), function (btn) { btn.disabled = true; });
            }
            row.appendChild(actions);
            return row;
        }

        function renderList() {
            ensureStore(function () {
                var store = notesStore();
                list.textContent = '';
                hint.textContent = '';
                if (!store) {
                    hint.textContent = '笔记模块尚未加载，请打开一次「笔记」页后重试。';
                    return;
                }
                var state = store.saveState ? store.saveState() : {};
                if (state.readOnly) hint.textContent = '当前为只读模式，暂时无法修改回收站。';
                var items = trashedNotes(store);
                if (!items.length) {
                    list.appendChild(util.e('div', { class: 'sp-trash-empty', text: '回收站是空的' }));
                    return;
                }
                list.appendChild(util.e('div', { class: 'sp-hint', text: '共 ' + items.length + ' 篇，恢复后回到原文件夹。' }));
                items.forEach(function (note) { list.appendChild(buildRow(store, note)); });
            });
        }

        function emptyTrash() {
            var store = notesStore();
            if (!store) return;
            var count = trashedNotes(store).length;
            if (!count) { toast('回收站是空的', 'info'); return; }
            ui.confirm('清空回收站中的 ' + count + ' 篇笔记？此操作不可恢复，清空前会自动备份。', {
                title: '清空回收站', confirmText: '清空', danger: true
            }).then(function (ok) {
                if (!ok) return;
                var removed = store.clearTrash();
                toast(removed ? '已清空 ' + removed + ' 篇笔记' : '回收站是空的', removed ? 'success' : 'info');
                renderList();
            });
        }

        modal = ui.openModal({
            title: '笔记回收站',
            size: 'lg',
            content: (function () {
                var wrap = util.e('div', {});
                wrap.appendChild(hint);
                wrap.appendChild(list);
                return wrap;
            })(),
            actions: [
                { label: '一键清空', kind: 'danger', close: false, onClick: emptyTrash },
                { label: '关闭', kind: 'ghost', onClick: function () { modal.close(); } }
            ]
        });
        renderList();
    }

    function renderEmailModule(container) {
        var doc = readEmailData();
        var groups = doc && Array.isArray(doc.groups) ? doc.groups.length : 0;
        var emails = doc && Array.isArray(doc.emails) ? doc.emails.length : 0;
        var bytes = 0;
        try {
            var raw = global.localStorage.getItem(EMAIL_DOC_KEY);
            bytes = raw ? raw.length : 0;
        } catch (err) { bytes = 0; }

        var statusGroup = groupSection('模块状态', { desc: '邮件数据保存在本机单文档 ntools.email.v1，写后校验。' });
        [
            ['邮箱地址', emails + ' 条'],
            ['分组数量', groups + ' 个'],
            ['空间占用', util.formatBytes(bytes)]
        ].forEach(function (pair) { statusGroup.addRow(settingRow(pair[0], '', pair[1])); });
        container.appendChild(statusGroup.el);

        var actionsGroup = groupSection('快捷操作', {
            foot: '导出的 JSON 只包含分组与地址，可单独迁移；整体备份与恢复在邮件页「备份恢复」里。'
        });
        var bar = util.e('div', { class: 'sp-data-card__actions' });
        bar.appendChild(button('打开邮件', { small: true, primary: true, icon: 'mail', onClick: function () { openModule('email'); } }));
        bar.appendChild(button('导出邮箱 JSON', { small: true, ghost: true, icon: 'download', onClick: exportEmailJson }));
        bar.appendChild(button('导入邮箱 JSON', { small: true, ghost: true, icon: 'upload', onClick: importEmailJson }));
        actionsGroup.addSection(bar);
        container.appendChild(actionsGroup.el);
    }

    function renderChatModule(container) {
        var doc = store().getState();
        var profile = doc.profiles.filter(function (item) { return item.id === doc.currentProfileId; })[0];
        var statusGroup = groupSection('模块状态', { desc: '聊天与 Todo AI 共用同一个当前端点。' });
        [
            ['当前端点', profile ? profile.name : '未配置'],
            ['模型', profile && profile.modelId ? profile.modelId : '—'],
            ['图片输入', profile && profile.capabilities && profile.capabilities.vision === false ? '已关闭' : '已开启'],
            ['会话存储', NC.store.conversation && NC.store.conversation.getStorageInfo
                ? (NC.store.conversation.getStorageInfo().mode === 'indexedDB' ? 'IndexedDB' : 'localStorage')
                : '首次进入 nChat 后可用']
        ].forEach(function (pair) { statusGroup.addRow(settingRow(pair[0], '', pair[1])); });
        container.appendChild(statusGroup.el);

        var actionsGroup = groupSection('快捷操作');
        var bar = util.e('div', { class: 'sp-data-card__actions' });
        bar.appendChild(button('打开 nChat', { small: true, primary: true, icon: 'sparkles', onClick: function () { openModule('nchat'); } }));
        bar.appendChild(button('配置端点', {
            small: true, ghost: true, icon: 'layers',
            onClick: function () {
                if (deps.setEditingId) deps.setEditingId(null);
                renderSection('profiles');
            }
        }));
        bar.appendChild(button('系统提示词', {
            small: true, ghost: true, icon: 'edit',
            onClick: function () {
                if (deps.close) deps.close();
                if (NC.view && NC.view.chatPrompt && NC.view.chatPrompt.open) {
                    NC.view.chatPrompt.open(NC.chatEmbed ? NC.chatEmbed.getCurrentProfileId() : null);
                } else {
                    toast('先打开一次 nChat，再设置系统提示词', 'info');
                }
            }
        }));
        actionsGroup.addSection(bar);
        container.appendChild(actionsGroup.el);
    }

    function renderTodoAi(container) {
        var doc = store().getState();
        var todoAi = doc.todoAi;
        var aiGroup = groupSection('Todo AI 识别', {
            desc: '粘贴工作邮件 / 会议纪要时，用该配置提取任务字段。'
        });
        var body = aiGroup.addBody();

        var form = util.e('div', { class: 'sp-form-grid' });
        var profileSelect = util.e('select', { class: 'nc-select' });
        profileSelect.appendChild(util.e('option', { value: '', text: '跟随当前端点（推荐）' }));
        doc.profiles.forEach(function (profile) {
            profileSelect.appendChild(util.e('option', { value: profile.id, text: profile.name }));
        });
        profileSelect.value = todoAi.profileId || '';
        form.appendChild(field('使用端点', profileSelect, '留空则使用聊天页当前端点'));

        var prompt = util.e('textarea', { class: 'nc-textarea sp-prompt sp-prompt--tall', rows: '8', spellcheck: 'false' });
        prompt.value = todoAi.systemPrompt;
        var promptField = field('系统提示词', prompt,
            '可用占位符：{{NOW}} 当前时间、{{DATE}} 日期、{{WEEKDAY}} 星期、{{TZ}} 时区、{{WORK_END}} 下班时间（调用时自动替换）');
        promptField.classList.add('sp-form-full');
        form.appendChild(promptField);

        var temp = todoAi.temperature;
        var topP = todoAi.topP;
        form.appendChild(rangeRow('Temperature', temp, '0.1', function (v) { temp = v; }, { min: 0, max: 2 }));
        form.appendChild(rangeRow('Top P', topP, '0.05', function (v) { topP = v; }, { min: 0, max: 1 }));
        body.appendChild(form);

        var preview = util.e('div', { class: 'sp-prompt-preview' });
        function updatePreview() {
            var text = prompt.value;
            var now = new Date();
            var weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()];
            var tz = '本地';
            try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || tz; } catch (err) { /* ignore */ }
            var sample = text
                .replace(/\{\{NOW\}\}/g, util.formatDateTime(now.getTime()))
                .replace(/\{\{DATE\}\}/g, util.formatDate(now.getTime(), true))
                .replace(/\{\{WEEKDAY\}\}/g, weekday)
                .replace(/\{\{TZ\}\}/g, tz)
                .replace(/\{\{WORK_END\}\}/g, store().getWorkEndTime());
            preview.textContent = sample;
        }
        prompt.addEventListener('input', updatePreview);
        updatePreview();
        preview.classList.add('sp-form-full');
        body.appendChild(util.e('div', { class: 'sp-preview-label', text: '调用时的提示词预览（每次调用会注入最新时间）' }));
        body.appendChild(preview);

        var actions = util.e('div', { class: 'sp-editor-actions' });
        actions.appendChild(button('恢复默认提示词', {
            ghost: true, small: true,
            onClick: function () {
                prompt.value = store().DEFAULT_TODO_PROMPT;
                updatePreview();
                toast('已填入默认提示词，保存后生效', 'info');
            }
        }));
        actions.appendChild(button('保存', {
            primary: true, small: true, icon: 'check',
            onClick: function () {
                store().setTodoAi({
                    profileId: profileSelect.value || null,
                    systemPrompt: prompt.value,
                    temperature: temp,
                    topP: topP
                });
                setStatus('已保存 Todo AI 配置');
                toast('Todo AI 配置已保存', 'success');
            }
        }));
        body.appendChild(actions);
        container.appendChild(aiGroup.el);
    }

    function renderTodoReport(container) {
        var llm = store();
        var doc = llm.getState();
        var cfg = llm.getTodoReport ? llm.getTodoReport() : {
            profileId: null,
            systemPrompt: llm.DEFAULT_TODO_REPORT_PROMPT || '',
            customRequirement: '',
            presetId: 'standard',
            temperature: 0.4,
            topP: 0.9
        };
        var presets = Array.isArray(llm.TODO_REPORT_PRESETS) ? llm.TODO_REPORT_PRESETS : [];
        var activePresetId = cfg.presetId || 'standard';

        var reportGroup = groupSection('AI 周报生成', {
            desc: '按指定周（周一至周日）的已完成与进行中待办整理周报；可在此保存常用端点、提示词模板与采样参数。'
        });
        var body = reportGroup.addBody();

        var form = util.e('div', { class: 'sp-form-grid' });
        var profileSelect = util.e('select', { class: 'nc-select' });
        profileSelect.appendChild(util.e('option', { value: '', text: '跟随当前端点（推荐）' }));
        doc.profiles.forEach(function (profile) {
            profileSelect.appendChild(util.e('option', { value: profile.id, text: profile.name }));
        });
        profileSelect.value = cfg.profileId || '';
        form.appendChild(field('使用端点', profileSelect, '留空则使用聊天页当前端点'));

        var prompt = util.e('textarea', { class: 'nc-textarea sp-prompt sp-prompt--tall', rows: '8', spellcheck: 'false' });
        prompt.value = cfg.systemPrompt || '';
        var promptWrap = util.e('div', {});
        promptWrap.appendChild(prompt);

        var presetButtons = [];
        function syncPresetActive() {
            presetButtons.forEach(function (item) {
                var on = item.id === activePresetId;
                item.el.classList.toggle('is-active', on);
                item.el.setAttribute('aria-pressed', on ? 'true' : 'false');
            });
        }
        if (presets.length) {
            var presetBar = util.e('div', { class: 'sp-preset-bar', role: 'group', 'aria-label': '预设周报模板' });
            presets.forEach(function (preset) {
                var btn = util.e('button', {
                    type: 'button',
                    class: 'nc-btn nc-btn--sm nc-btn--ghost sp-preset-btn',
                    title: preset.desc || preset.name,
                    text: preset.name
                });
                btn.addEventListener('click', function () {
                    activePresetId = preset.id;
                    prompt.value = preset.prompt;
                    syncPresetActive();
                    toast('已切换预设「' + preset.name + '」，点击保存生效', 'info');
                });
                presetButtons.push({ id: preset.id, el: btn });
                presetBar.appendChild(btn);
            });
            prompt.addEventListener('input', function () {
                var matched = presets.filter(function (p) { return p.prompt === prompt.value; })[0];
                activePresetId = matched ? matched.id : 'custom';
                syncPresetActive();
            });
            syncPresetActive();
            promptWrap.appendChild(presetBar);
        }

        var promptField = field('周报系统提示词', promptWrap, '可点下方预设快速切换，也可自由改写并保存为你的专属周报模板');
        promptField.classList.add('sp-form-full');
        form.appendChild(promptField);

        var customReq = util.e('textarea', {
            class: 'nc-textarea sp-prompt',
            rows: '3',
            placeholder: '例如：突出核心数据与交付物，语气简洁客观，控制 500 字以内（留空则按提示词默认生成）'
        });
        customReq.value = cfg.customRequirement || '';
        var customReqField = field('默认生成要求（可选）', customReq, '每次打开周报弹窗时默认带入，仍可在弹窗内临时修改');
        customReqField.classList.add('sp-form-full');
        form.appendChild(customReqField);

        var temp = cfg.temperature;
        var topP = cfg.topP;
        form.appendChild(rangeRow('Temperature', temp, '0.1', function (v) { temp = v; }, { min: 0, max: 2 }));
        form.appendChild(rangeRow('Top P', topP, '0.05', function (v) { topP = v; }, { min: 0, max: 1 }));
        body.appendChild(form);

        var actions = util.e('div', { class: 'sp-editor-actions' });
        actions.appendChild(button('恢复默认提示词', {
            ghost: true, small: true,
            onClick: function () {
                activePresetId = 'standard';
                prompt.value = llm.DEFAULT_TODO_REPORT_PROMPT || '';
                customReq.value = '';
                syncPresetActive();
                toast('已填入默认周报提示词，保存后生效', 'info');
            }
        }));
        actions.appendChild(button('保存', {
            primary: true, small: true, icon: 'check',
            onClick: function () {
                if (typeof llm.setTodoReport === 'function') {
                    llm.setTodoReport({
                        profileId: profileSelect.value || null,
                        systemPrompt: prompt.value,
                        customRequirement: customReq.value,
                        presetId: activePresetId,
                        temperature: temp,
                        topP: topP
                    });
                }
                setStatus('已保存 AI 周报配置');
                toast('AI 周报配置已保存', 'success');
            }
        }));
        body.appendChild(actions);
        container.appendChild(reportGroup.el);
    }

    /* ------------------------------------------------------------------ *
     * 分区：通用
     * ------------------------------------------------------------------ */

        if (kind === 'todo') renderTodoModule(container);
        else if (kind === 'notes') renderNotesModule(container);
        else if (kind === 'email') renderEmailModule(container);
        else if (kind === 'nchat') renderChatModule(container);
        else if (kind === 'todo-ai') renderTodoAi(container);
        else if (kind === 'todo-report') renderTodoReport(container);
    }

    NC.settingsModules = { render: render };
})(window);
