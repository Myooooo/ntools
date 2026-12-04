/**
 * todo-report.js — 待办 AI 周报生成（按需懒加载）
 * 经典脚本，依赖 core / ui / icons / llm-store / todo-store / ai（可选流式 api）。
 * 挂载：NC.todoReport
 *
 * 约定：
 *   - 每周固定为本地时区 周一 00:00:00.000 ~ 周日 23:59:59.999；
 *   - 采集待办全部字段（标题、清单、状态、优先级、置顶、标签、创建/更新/截止/完成日期、循环规则、子任务与详情备注）；
 *   - 支持多套预设提示词实时切换、自定义生成要求、独立端点与采样参数（与设置面板共享 llm.todoReport）；
 *   - 优先按需走 NC.api.chat 流式输出（失败或不可用时自动降级 NC.ai.complete），支持随时停止、编辑、预览、一键复制、保存到笔记本与导出 .md。
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var util = NC.util;

    var DAY_MS = 86400000;
    var WEEK_MS = 7 * DAY_MS;
    var MAX_CONTEXT_CHARS = 24000;
    var REQUEST_TIMEOUT = 90000;

    var PRIORITY_LABELS = {
        urgent: '紧急',
        high: '高',
        normal: '普通',
        low: '低'
    };

    var RECURRENCE_LABELS = {
        daily: '每天循环',
        weekly: '每周循环',
        monthly: '每月循环',
        yearly: '每年循环'
    };

    var FALLBACK_PRESETS = [
        {
            id: 'standard',
            name: '标准汇报',
            desc: '按已完成、进行中与下周计划三段组织',
            prompt: '你是工作周报整理助手。请根据提供的某一周待办任务明细，整理一份结构清晰的中文工作周报，区分「本周已完成」「进行中与下周计划」「风险与关注」，严格基于事实不编造，直接输出 Markdown 正文。'
        }
    ];

    var openInstance = null;

    /* ------------------------------------------------------------------ *
     * 基础日期与周区间（固定周一为一周起始）
     * ------------------------------------------------------------------ */
    function pad2(n) {
        return util && util.pad2 ? util.pad2(n) : (n < 10 ? '0' + n : String(n));
    }

    function formatDate(ts) {
        var d = new Date(ts);
        return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    }

    function formatDateTime(ts, allDay) {
        if (typeof ts !== 'number' || !isFinite(ts)) return '';
        if (allDay) return formatDate(ts) + '（全天）';
        var d = new Date(ts);
        return formatDate(ts) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }

    /**
     * 获取锚点时间所在周的完整区间（本地时区 周一 00:00:00.000 ~ 周日 23:59:59.999）。
     * @param {number} [anchorTs]
     * @returns {{start:number, end:number, startDate:string, endDate:string, label:string}}
     */
    function getWeekRange(anchorTs) {
        var base = new Date(typeof anchorTs === 'number' && isFinite(anchorTs) ? anchorTs : Date.now());
        base.setHours(0, 0, 0, 0);
        var offsetToMonday = (base.getDay() + 6) % 7; /* 0=周一 .. 6=周日 */
        var monday = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offsetToMonday, 0, 0, 0, 0);
        var sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6, 23, 59, 59, 999);
        var startDate = formatDate(monday.getTime());
        var endDate = formatDate(sunday.getTime());
        return {
            start: monday.getTime(),
            end: sunday.getTime(),
            startDate: startDate,
            endDate: endDate,
            label: startDate + ' ~ ' + endDate
        };
    }

    /**
     * 按周偏移量获取周区间（offset=0 本周，-1 上周，+1 下周）。
     */
    function weekRangeByOffset(offset, nowTs) {
        var cur = getWeekRange(nowTs);
        var d = new Date(cur.start);
        d.setDate(d.getDate() + (Number(offset) || 0) * 7);
        var range = getWeekRange(d.getTime());
        var tag = '';
        if (offset === 0) tag = '（本周）';
        else if (offset === -1) tag = '（上周）';
        else if (offset === 1) tag = '（下周）';
        range.offset = Number(offset) || 0;
        range.displayLabel = range.label + tag;
        return range;
    }

    /**
     * 生成最近 N 周列表（从本周倒推）。
     */
    function listRecentWeeks(count, nowTs) {
        var total = Math.max(1, Math.min(52, Number(count) || 12));
        var list = [];
        for (var i = 0; i < total; i += 1) {
            list.push(weekRangeByOffset(-i, nowTs));
        }
        return list;
    }

    /* ------------------------------------------------------------------ *
     * 读取与筛选指定周的任务（读取所有字段）
     * ------------------------------------------------------------------ */
    function isFiniteNum(v) {
        return typeof v === 'number' && isFinite(v);
    }

    function inRange(ts, range) {
        return isFiniteNum(ts) && ts >= range.start && ts <= range.end;
    }

    /**
     * 收集某一周的已完成、进行中与下周参考任务（纯函数，便于测试）。
     * @param {Object} doc todo 文档 {lists, tasks}
     * @param {{start:number, end:number}} range 周区间
     * @param {{includeAllOpen?:boolean}} [options]
     */
    function collectWeekTasks(doc, range, options) {
        var opts = options || {};
        var includeAllOpen = opts.includeAllOpen === true;
        var lists = (doc && Array.isArray(doc.lists)) ? doc.lists : [];
        var tasks = (doc && Array.isArray(doc.tasks)) ? doc.tasks : [];

        var listNames = Object.create(null);
        lists.forEach(function (item) {
            if (item && item.id) listNames[item.id] = item.name || '未命名清单';
        });

        var completed = [];
        var inProgress = [];
        var nextWeek = [];
        var overdueCount = 0;
        var nextStart = range.end + 1;
        var nextEnd = range.end + WEEK_MS;

        function enrich(task, category, isOverdue) {
            return {
                id: task.id,
                title: task.title || '未命名任务',
                listName: listNames[task.listId] || '待办',
                status: task.status || 'open',
                category: category,
                overdue: !!isOverdue,
                priority: task.priority || 'normal',
                pinned: task.pinned === true,
                tags: Array.isArray(task.tags) ? task.tags.slice() : [],
                due: isFiniteNum(task.due) ? task.due : null,
                dueAllDay: task.dueAllDay === true,
                createdAt: isFiniteNum(task.createdAt) ? task.createdAt : null,
                updatedAt: isFiniteNum(task.updatedAt) ? task.updatedAt : null,
                completedAt: isFiniteNum(task.completedAt) ? task.completedAt : null,
                recurrence: task.recurrence || null,
                subtasks: Array.isArray(task.subtasks) ? task.subtasks.slice() : [],
                notes: typeof task.notes === 'string' ? task.notes.trim() : ''
            };
        }

        tasks.forEach(function (task) {
            if (!task || task.deletedAt) return;
            if (task.status === 'canceled') return;

            if (task.status === 'done') {
                var doneTs = isFiniteNum(task.completedAt) ? task.completedAt : task.updatedAt;
                if (inRange(doneTs, range)) {
                    completed.push(enrich(task, 'completed', false));
                }
                return;
            }

            if (task.status === 'open') {
                var hasDue = isFiniteNum(task.due);
                var dueInWeek = hasDue && inRange(task.due, range);
                var isOverdue = hasDue && task.due < range.start;
                var touchedInWeek = inRange(task.createdAt, range) || inRange(task.updatedAt, range);
                var dueNextWeek = hasDue && task.due >= nextStart && task.due <= nextEnd;

                if (includeAllOpen || dueInWeek || isOverdue || (!hasDue && touchedInWeek)) {
                    if (isOverdue) overdueCount += 1;
                    inProgress.push(enrich(task, 'inProgress', isOverdue));
                } else if (dueNextWeek) {
                    nextWeek.push(enrich(task, 'nextWeek', false));
                }
            }
        });

        var prioRank = { urgent: 4, high: 3, normal: 2, low: 1 };
        completed.sort(function (a, b) {
            return (b.completedAt || b.updatedAt || 0) - (a.completedAt || a.updatedAt || 0);
        });
        inProgress.sort(function (a, b) {
            if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            var pa = prioRank[a.priority] || 2;
            var pb = prioRank[b.priority] || 2;
            if (pa !== pb) return pb - pa;
            return (a.due || Number.MAX_SAFE_INTEGER) - (b.due || Number.MAX_SAFE_INTEGER);
        });
        nextWeek.sort(function (a, b) {
            return (a.due || Number.MAX_SAFE_INTEGER) - (b.due || Number.MAX_SAFE_INTEGER);
        });

        return {
            range: range,
            completed: completed,
            inProgress: inProgress,
            nextWeek: nextWeek,
            overdueCount: overdueCount,
            totalCount: completed.length + inProgress.length
        };
    }

    function formatTaskBlock(task, index, maxNotesLen) {
        var lines = [];
        var statusTag = task.category === 'completed'
            ? '已完成'
            : (task.overdue ? '进行中（已逾期）' : '进行中');
        var header = (index + 1) + '. [' + statusTag + '] ' + task.title;
        if (task.pinned) header += ' [置顶]';
        lines.push(header);

        var meta = [
            '清单：' + task.listName,
            '优先级：' + (PRIORITY_LABELS[task.priority] || '普通')
        ];
        if (task.tags.length) meta.push('标签：' + task.tags.join('、'));
        if (task.recurrence && task.recurrence.freq) {
            meta.push('循环：' + (RECURRENCE_LABELS[task.recurrence.freq] || task.recurrence.freq));
        }
        lines.push('   - 属性：' + meta.join(' | '));

        var dates = [];
        if (task.createdAt) dates.push('创建 ' + formatDateTime(task.createdAt, false));
        if (task.due) dates.push('截止 ' + formatDateTime(task.due, task.dueAllDay));
        if (task.completedAt) dates.push('完成 ' + formatDateTime(task.completedAt, false));
        if (task.updatedAt && task.updatedAt !== task.createdAt && task.updatedAt !== task.completedAt) {
            dates.push('更新 ' + formatDateTime(task.updatedAt, false));
        }
        if (dates.length) lines.push('   - 日期：' + dates.join('；'));

        if (task.subtasks.length) {
            var doneSub = task.subtasks.filter(function (s) { return s && s.done; }).length;
            lines.push('   - 子任务（' + doneSub + '/' + task.subtasks.length + '）：');
            task.subtasks.forEach(function (sub) {
                lines.push('     * [' + (sub.done ? 'x' : ' ') + '] ' + sub.title);
            });
        }

        if (task.notes) {
            var noteText = task.notes;
            var clipped = false;
            if (maxNotesLen && noteText.length > maxNotesLen) {
                noteText = noteText.slice(0, maxNotesLen) + '…（备注过长已截断）';
                clipped = true;
            }
            var indented = noteText.split('\n').map(function (ln) { return '     ' + ln; }).join('\n');
            lines.push('   - 详情备注：\n' + indented);
            return { text: lines.join('\n'), clipped: clipped };
        }
        return { text: lines.join('\n'), clipped: false };
    }

    /**
     * 构造发送给大模型的用户消息（包含周区间、统计、全量待办明细与自定义要求）。
     */
    function buildUserPrompt(collected, customRequirement) {
        var range = collected.range;
        var req = String(customRequirement || '').trim();

        function render(noteCap) {
            var clipped = false;
            var sections = [];
            sections.push('【周报统计周期】' + range.startDate + '（周一）至 ' + range.endDate + '（周日）');
            sections.push('【任务概览】本周已完成 ' + collected.completed.length + ' 项，进行中 ' +
                collected.inProgress.length + ' 项' +
                (collected.overdueCount ? '（其中已逾期 ' + collected.overdueCount + ' 项）' : '') +
                (collected.nextWeek.length ? '，下周待办参考 ' + collected.nextWeek.length + ' 项' : '') + '。');

            if (req) {
                sections.push('【用户补充要求】\n' + req);
            }

            sections.push('【一、本周已完成任务（' + collected.completed.length + ' 项）】');
            if (!collected.completed.length) {
                sections.push('（本周暂无已完成任务）');
            } else {
                collected.completed.forEach(function (task, i) {
                    var res = formatTaskBlock(task, i, noteCap);
                    if (res.clipped) clipped = true;
                    sections.push(res.text);
                });
            }

            sections.push('【二、进行中任务（' + collected.inProgress.length + ' 项）】');
            if (!collected.inProgress.length) {
                sections.push('（暂无进行中任务）');
            } else {
                collected.inProgress.forEach(function (task, i) {
                    var res = formatTaskBlock(task, i, noteCap);
                    if (res.clipped) clipped = true;
                    sections.push(res.text);
                });
            }

            if (collected.nextWeek.length) {
                sections.push('【三、下周待办参考（' + collected.nextWeek.length + ' 项）】');
                collected.nextWeek.forEach(function (task, i) {
                    var res = formatTaskBlock(task, i, noteCap ? Math.min(noteCap, 240) : 400);
                    if (res.clipped) clipped = true;
                    sections.push(res.text);
                });
            }

            return { text: sections.join('\n\n'), clipped: clipped };
        }

        var out = render(2000);
        if (out.text.length > MAX_CONTEXT_CHARS) out = render(600);
        if (out.text.length > MAX_CONTEXT_CHARS) out = render(180);
        if (out.text.length > MAX_CONTEXT_CHARS) {
            out.text = out.text.slice(0, MAX_CONTEXT_CHARS) + '\n\n（注：任务数量较多，末尾内容已截断以适配模型上下文上限）';
            out.clipped = true;
        }
        return out;
    }

    /* ------------------------------------------------------------------ *
     * llm-store 访问与端点解析
     * ------------------------------------------------------------------ */
    function llmStore() {
        return (NC.store && NC.store.llm) ? NC.store.llm : null;
    }

    function getPresets() {
        var llm = llmStore();
        if (llm && Array.isArray(llm.TODO_REPORT_PRESETS) && llm.TODO_REPORT_PRESETS.length) {
            return llm.TODO_REPORT_PRESETS;
        }
        return FALLBACK_PRESETS;
    }

    function getReportConfig() {
        var llm = llmStore();
        try {
            if (llm && typeof llm.getTodoReport === 'function') return llm.getTodoReport();
        } catch (err) { /* ignore */ }
        var presets = getPresets();
        return {
            profileId: null,
            systemPrompt: presets[0].prompt,
            customRequirement: '',
            presetId: presets[0].id,
            temperature: 0.4,
            topP: 0.9
        };
    }

    function resolveTarget(preferredProfileId) {
        var cfg = getReportConfig();
        var llm = llmStore();
        var wanted = preferredProfileId === undefined ? cfg.profileId : preferredProfileId;
        var profile = null;
        try {
            if (llm && wanted && typeof llm.getProfile === 'function') profile = llm.getProfile(wanted);
            if (!profile && llm && typeof llm.getCurrentProfile === 'function') profile = llm.getCurrentProfile();
        } catch (err) { /* ignore */ }
        var reason = '';
        if (!llm) reason = '模型配置未就绪，请刷新重试';
        else if (!profile) reason = '还没有可用的模型端点，请先在「设置 → 模型端点」中配置';
        else if (!profile.baseUrl) reason = '所选端点缺少 Base URL，请在设置中补全';
        else if (!profile.modelId) reason = '所选端点缺少 Model ID，请在设置中补全';
        return {
            profile: profile,
            cfg: cfg,
            configured: !reason,
            reason: reason
        };
    }

    /* ------------------------------------------------------------------ *
     * 大模型调用（优先流式 NC.api.chat，降级 NC.ai.complete）
     * ------------------------------------------------------------------ */
    function ensureStreamApi() {
        if (NC.api && typeof NC.api.chat === 'function') return Promise.resolve(true);
        if (!util || typeof util.loadScript !== 'function') return Promise.resolve(false);
        return util.loadScript('js/sse.js')
            .then(function () { return util.loadScript('js/api.js'); })
            .then(function () { return !!(NC.api && typeof NC.api.chat === 'function'); })
            .catch(function () { return false; });
    }

    function generateReport(options) {
        var opts = options || {};
        var target = resolveTarget(opts.profileId);
        if (!target.configured) {
            return Promise.resolve({ ok: false, error: { type: 'config', message: target.reason } });
        }
        var profile = target.profile;
        var cfg = target.cfg;
        var systemPrompt = String(opts.systemPrompt || cfg.systemPrompt || getPresets()[0].prompt).trim();
        var userPrompt = String(opts.userPrompt || '').trim();
        if (!userPrompt) {
            return Promise.resolve({ ok: false, error: { type: 'config', message: '没有可供整理的任务内容' } });
        }

        return ensureStreamApi().then(function (canStream) {
            if (canStream && NC.api && typeof NC.api.chat === 'function') {
                return new Promise(function (resolve) {
                    var settled = false;
                    var buffer = '';
                    var config = {
                        id: profile.id,
                        name: profile.name,
                        apiUrl: profile.baseUrl,
                        apiKey: profile.apiKey,
                        modelId: profile.modelId,
                        apiFormat: profile.apiFormat || 'openai',
                        enableAdvanced: true,
                        temperature: cfg.temperature,
                        top_p: cfg.topP,
                        systemPrompt: ''
                    };
                    NC.api.chat({
                        config: config,
                        messages: [
                            { role: 'system', content: systemPrompt },
                            { role: 'user', content: userPrompt }
                        ],
                        signal: opts.signal,
                        onDelta: function (chunk) {
                            buffer += chunk;
                            if (typeof opts.onDelta === 'function') opts.onDelta(buffer, chunk);
                        },
                        onDone: function (res) {
                            if (settled) return;
                            settled = true;
                            var text = String(buffer || (res && res.content) || '').trim();
                            if (!text) {
                                resolve({
                                    ok: false,
                                    aborted: !!(res && res.aborted),
                                    error: { type: res && res.aborted ? 'abort' : 'parse', message: res && res.aborted ? '已停止生成' : '模型未返回有效内容，请重试' }
                                });
                                return;
                            }
                            resolve({
                                ok: true,
                                text: text,
                                aborted: !!(res && res.aborted),
                                finishReason: res && res.finishReason
                            });
                        },
                        onError: function (err) {
                            if (settled) return;
                            settled = true;
                            if (buffer.trim() && err && err.type === 'abort') {
                                resolve({ ok: true, text: buffer.trim(), aborted: true });
                                return;
                            }
                            resolve({
                                ok: false,
                                aborted: !!(err && err.type === 'abort'),
                                error: err || { type: 'network', message: '生成失败，请重试' }
                            });
                        }
                    });
                });
            }

            if (!NC.ai || typeof NC.ai.complete !== 'function') {
                return { ok: false, error: { type: 'config', message: '模型调用模块未加载，请刷新页面后重试' } };
            }
            return NC.ai.complete({
                profile: profile,
                systemPrompt: systemPrompt,
                userText: userPrompt,
                temperature: cfg.temperature,
                topP: cfg.topP,
                timeoutMs: REQUEST_TIMEOUT,
                signal: opts.signal
            }).then(function (res) {
                if (!res || res.ok !== true) {
                    return { ok: false, error: (res && res.error) || { type: 'network', message: '生成失败，请重试' } };
                }
                var text = String(res.text || '').trim();
                if (!text) return { ok: false, error: { type: 'parse', message: '模型返回为空，请重试' } };
                return { ok: true, text: text };
            }, function () {
                return { ok: false, error: { type: 'network', message: '请求失败，请检查网络或端点配置' } };
            });
        });
    }

    /* ------------------------------------------------------------------ *
     * 保存到笔记本
     * ------------------------------------------------------------------ */
    function saveReportToNotes(title, markdown) {
        var content = String(markdown || '').trim();
        if (!content) {
            if (NC.ui && NC.ui.toast) NC.ui.toast('周报内容为空，无法保存', { type: 'warn' });
            return Promise.resolve(false);
        }

        function doSave() {
            var notes = NC.store && NC.store.notes;
            if (!notes || typeof notes.createNote !== 'function' || !notes.isReady || !notes.isReady()) {
                if (NC.ui && NC.ui.toast) NC.ui.toast('笔记本尚未就绪，请先打开一次笔记本后重试', { type: 'error', duration: 4800 });
                return false;
            }
            if (notes.isReadOnly && notes.isReadOnly()) {
                if (NC.ui && NC.ui.toast) NC.ui.toast('笔记本当前为只读模式，无法新建笔记', { type: 'warn' });
                return false;
            }
            var note = notes.createNote({ title: title });
            if (!note) {
                if (NC.ui && NC.ui.toast) NC.ui.toast('新建笔记失败，请检查笔记数量上限', { type: 'error' });
                return false;
            }
            notes.updateNote(note.id, { content: content });
            if (typeof notes.flush === 'function') notes.flush();
            if (NC.ui && NC.ui.toast) {
                NC.ui.toast('已保存到笔记本「' + note.title + '」', {
                    type: 'success',
                    duration: 5200,
                    action: {
                        label: '打开',
                        onClick: function () {
                            if (openInstance && typeof openInstance.close === 'function') openInstance.close();
                            if (NC.switchTab) NC.switchTab('md', true);
                            global.setTimeout(function () {
                                if (NC.view && NC.view.notes && typeof NC.view.notes.focusNote === 'function') {
                                    NC.view.notes.focusNote(note.id);
                                }
                            }, 80);
                        }
                    }
                });
            }
            return true;
        }

        var ready = NC.store && NC.store.notes && NC.store.notes.isReady && NC.store.notes.isReady();
        if (ready || typeof NC.loadNotesBundle !== 'function') {
            return Promise.resolve(doSave());
        }
        if (NC.ui && NC.ui.toast) NC.ui.toast('正在准备笔记本…', { type: 'info', duration: 1500 });
        return NC.loadNotesBundle().then(function () {
            if (NC.store && NC.store.notes && typeof NC.store.notes.init === 'function') NC.store.notes.init();
            return new Promise(function (resolve) {
                var tries = 50;
                (function wait() {
                    var ok = NC.store && NC.store.notes && NC.store.notes.isReady && NC.store.notes.isReady();
                    if (ok || tries <= 0) { resolve(doSave()); return; }
                    tries -= 1;
                    global.setTimeout(wait, 120);
                })();
            });
        }, function () {
            return doSave();
        });
    }

    /* ------------------------------------------------------------------ *
     * 弹窗 UI
     * ------------------------------------------------------------------ */
    function renderMarkdownPreview(host, text) {
        if (!host) return;
        var source = String(text || '');
        if (!source.trim()) {
            host.textContent = '暂无内容';
            return;
        }
        if (NC.refs && typeof NC.refs.renderMarkdown === 'function') {
            NC.refs.renderMarkdown(host, source, {});
            return;
        }
        var html = util.escapeHtml(source);
        try {
            if (global.marked && typeof global.marked.parse === 'function') {
                html = global.marked.parse(source);
                if (global.DOMPurify && typeof global.DOMPurify.sanitize === 'function') {
                    html = global.DOMPurify.sanitize(html, {
                        USE_PROFILES: { html: true },
                        FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'video', 'audio', 'select', 'textarea', 'button'],
                        FORBID_ATTR: ['style']
                    });
                } else {
                    html = util.escapeHtml(source);
                }
            }
        } catch (err) {
            html = util.escapeHtml(source);
        }
        host.innerHTML = html;
    }

    function openSettingsForReport() {
        try {
            if (NC.openSettings) { NC.openSettings('todo'); return true; }
            if (NC.settingsPanel && typeof NC.settingsPanel.open === 'function') {
                NC.settingsPanel.open('todo');
                return true;
            }
        } catch (err) { /* ignore */ }
        if (NC.ui && NC.ui.toast) NC.ui.toast('请在左侧设置 → 待办中配置 AI 周报参数', { type: 'info' });
        return false;
    }

    function openDialog() {
        if (!NC.ui || typeof NC.ui.openModal !== 'function') return null;
        if (openInstance) return openInstance;

        var todoStore = NC.store && NC.store.todo;
        var doc = todoStore && typeof todoStore.getDoc === 'function' ? todoStore.getDoc() : { lists: [], tasks: [] };
        var cfg = getReportConfig();
        var presets = getPresets();
        var savedCustomPrompt = (cfg.presetId === 'custom' && cfg.systemPrompt) ? cfg.systemPrompt : '';

        var state = {
            weekOffset: 0,
            includeAllOpen: false,
            profileId: cfg.profileId || null,
            presetId: cfg.presetId || presets[0].id,
            systemPrompt: cfg.systemPrompt || presets[0].prompt,
            customRequirement: cfg.customRequirement || '',
            mode: 'edit',          /* edit | preview */
            loading: false,
            startedAt: 0,
            timer: null,
            controller: null,
            collected: null,
            reportText: ''
        };

        var wrap = document.createElement('div');
        wrap.className = 'todo-report-dialog';

        /* ---- 第 1 栏：周选择 + 端点选择 ---- */
        var topRow = document.createElement('div');
        topRow.className = 'todo-report__top';

        var weekField = document.createElement('div');
        weekField.className = 'todo-report__field';
        var weekLabel = document.createElement('label');
        weekLabel.className = 'todo-report__label';
        weekLabel.setAttribute('for', 'todo-report-week');
        weekLabel.textContent = '统计周期';
        weekField.appendChild(weekLabel);

        var weekNav = document.createElement('div');
        weekNav.className = 'todo-report__weeknav';
        var prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'nc-btn nc-btn--sm nc-btn--icon';
        prevBtn.title = '上一周';
        prevBtn.setAttribute('aria-label', '上一周');
        prevBtn.textContent = '‹';

        var weekSelect = document.createElement('select');
        weekSelect.id = 'todo-report-week';
        weekSelect.className = 'nc-select todo-report__weekselect';
        weekSelect.setAttribute('aria-label', '选择统计周区间');

        var nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'nc-btn nc-btn--sm nc-btn--icon';
        nextBtn.title = '下一周';
        nextBtn.setAttribute('aria-label', '下一周');
        nextBtn.textContent = '›';

        weekNav.appendChild(prevBtn);
        weekNav.appendChild(weekSelect);
        weekNav.appendChild(nextBtn);
        weekField.appendChild(weekNav);
        topRow.appendChild(weekField);

        var epField = document.createElement('div');
        epField.className = 'todo-report__field';
        var epLabel = document.createElement('label');
        epLabel.className = 'todo-report__label';
        epLabel.setAttribute('for', 'todo-report-profile');
        epLabel.textContent = '模型端点';
        epField.appendChild(epLabel);

        var epRow = document.createElement('div');
        epRow.className = 'todo-report__eprow';
        var profileSelect = document.createElement('select');
        profileSelect.id = 'todo-report-profile';
        profileSelect.className = 'nc-select';
        profileSelect.setAttribute('aria-label', '生成周报使用的模型端点');
        var followOpt = document.createElement('option');
        followOpt.value = '';
        followOpt.textContent = '跟随当前端点';
        profileSelect.appendChild(followOpt);
        var llm = llmStore();
        var profiles = (llm && typeof llm.getProfiles === 'function') ? llm.getProfiles() : [];
        profiles.forEach(function (p) {
            if (!p || !p.id) return;
            var opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = p.name || '未命名端点';
            profileSelect.appendChild(opt);
        });
        profileSelect.value = (state.profileId && profiles.some(function (p) { return p.id === state.profileId; }))
            ? state.profileId : '';
        var settingsBtn = document.createElement('button');
        settingsBtn.type = 'button';
        settingsBtn.className = 'nc-btn nc-btn--sm nc-btn--ghost';
        settingsBtn.textContent = '高级设置';
        settingsBtn.title = '在设置面板中调整提示词、Temperature 和 Top P';
        settingsBtn.addEventListener('click', function () {
            openSettingsForReport();
        });
        epRow.appendChild(profileSelect);
        epRow.appendChild(settingsBtn);
        epField.appendChild(epRow);
        topRow.appendChild(epField);
        wrap.appendChild(topRow);

        /* ---- 第 2 栏：命中任务统计 + 包含全部未完成开关 + 明细折叠 ---- */
        var summaryBar = document.createElement('div');
        summaryBar.className = 'todo-report__summary';
        var summaryText = document.createElement('span');
        summaryText.className = 'todo-report__summary-text';
        var allOpenLabel = document.createElement('label');
        allOpenLabel.className = 'todo-report__check';
        var allOpenCheck = document.createElement('input');
        allOpenCheck.type = 'checkbox';
        allOpenCheck.checked = state.includeAllOpen;
        allOpenLabel.appendChild(allOpenCheck);
        allOpenLabel.appendChild(document.createTextNode('包含全部未完成任务'));

        var detailToggle = document.createElement('button');
        detailToggle.type = 'button';
        detailToggle.className = 'nc-btn nc-btn--sm nc-btn--ghost todo-report__detailbtn';
        detailToggle.textContent = '查看任务明细';
        detailToggle.setAttribute('aria-expanded', 'false');

        summaryBar.appendChild(summaryText);
        summaryBar.appendChild(allOpenLabel);
        summaryBar.appendChild(detailToggle);
        wrap.appendChild(summaryBar);

        var detailBox = document.createElement('div');
        detailBox.className = 'todo-report__details nc-scroll';
        detailBox.hidden = true;
        wrap.appendChild(detailBox);

        /* ---- 第 3 栏：提示词模板（输入框 + 下方预设快捷切换）与补充要求 ---- */
        var promptSection = document.createElement('div');
        promptSection.className = 'todo-report__section';
        var promptLabel = document.createElement('label');
        promptLabel.className = 'todo-report__label';
        promptLabel.setAttribute('for', 'todo-report-prompt');
        promptLabel.textContent = '周报模板';
        promptSection.appendChild(promptLabel);

        var promptInput = document.createElement('textarea');
        promptInput.id = 'todo-report-prompt';
        promptInput.className = 'nc-textarea todo-report__prompt';
        promptInput.rows = 4;
        promptInput.value = state.systemPrompt;
        promptInput.placeholder = '输入周报生成模板或要求…';
        promptSection.appendChild(promptInput);

        var presetBar = document.createElement('div');
        presetBar.className = 'todo-report__presets';
        presetBar.setAttribute('role', 'group');
        presetBar.setAttribute('aria-label', '周报预设风格');
        var presetBtns = [];
        function syncPresetButtons() {
            presetBtns.forEach(function (item) {
                var active = item.id === state.presetId;
                item.el.classList.toggle('is-active', active);
                item.el.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
        }
        presets.forEach(function (preset) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'nc-btn nc-btn--sm nc-btn--ghost todo-report__preset';
            btn.textContent = preset.name;
            btn.title = preset.desc || preset.name;
            btn.addEventListener('click', function () {
                if (state.loading) return;
                state.presetId = preset.id;
                state.systemPrompt = preset.prompt;
                promptInput.value = preset.prompt;
                syncPresetButtons();
            });
            presetBtns.push({ id: preset.id, el: btn });
            presetBar.appendChild(btn);
        });
        if (savedCustomPrompt) {
            var customBtn = document.createElement('button');
            customBtn.type = 'button';
            customBtn.className = 'nc-btn nc-btn--sm nc-btn--ghost todo-report__preset';
            customBtn.textContent = '我的自定义';
            customBtn.title = '切换回你在设置面板中保存的自定义周报提示词';
            customBtn.addEventListener('click', function () {
                if (state.loading) return;
                state.presetId = 'custom';
                state.systemPrompt = savedCustomPrompt;
                promptInput.value = savedCustomPrompt;
                syncPresetButtons();
            });
            presetBtns.push({ id: 'custom', el: customBtn });
            presetBar.appendChild(customBtn);
        }
        syncPresetButtons();
        promptSection.appendChild(presetBar);

        var extraLabel = document.createElement('label');
        extraLabel.className = 'todo-report__label todo-report__label--sub';
        extraLabel.setAttribute('for', 'todo-report-extra');
        extraLabel.textContent = '补充要求';
        promptSection.appendChild(extraLabel);
        var extraInput = document.createElement('input');
        extraInput.type = 'text';
        extraInput.id = 'todo-report-extra';
        extraInput.className = 'nc-input';
        extraInput.maxLength = 1000;
        extraInput.value = state.customRequirement;
        extraInput.placeholder = '选填：如突出重点进度、英文输出或字数要求…';
        promptSection.appendChild(extraInput);
        wrap.appendChild(promptSection);

        /* ---- 第 4 栏：状态提示 / 明显等待面板 / 错误提示 ---- */
        var errorBox = document.createElement('div');
        errorBox.className = 'todo-ai-error';
        errorBox.hidden = true;
        errorBox.setAttribute('role', 'alert');
        wrap.appendChild(errorBox);

        var waitingBox = document.createElement('div');
        waitingBox.className = 'todo-ai-status';
        waitingBox.setAttribute('role', 'status');
        waitingBox.setAttribute('aria-live', 'polite');
        waitingBox.hidden = true;
        var waitHead = document.createElement('div');
        waitHead.className = 'todo-ai-status__row';
        var waitSpin = document.createElement('span');
        waitSpin.className = 'nc-spinner todo-ai-status__spinner';
        waitSpin.setAttribute('aria-hidden', 'true');
        var waitText = document.createElement('span');
        waitText.className = 'todo-ai-status__text';
        waitText.textContent = '正在生成周报…';
        var waitMeta = document.createElement('span');
        waitMeta.className = 'todo-ai-status__meta';
        waitMeta.textContent = '0s';
        var stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'nc-btn nc-btn--outline nc-btn--sm todo-ai-status__stop';
        stopBtn.textContent = '停止';
        waitHead.appendChild(waitSpin);
        waitHead.appendChild(waitText);
        waitHead.appendChild(waitMeta);
        waitHead.appendChild(stopBtn);
        var waitTrack = document.createElement('div');
        waitTrack.className = 'todo-ai-status__track';
        waitTrack.setAttribute('aria-hidden', 'true');
        var waitBar = document.createElement('span');
        waitBar.className = 'todo-ai-status__bar';
        waitTrack.appendChild(waitBar);
        waitingBox.appendChild(waitHead);
        waitingBox.appendChild(waitTrack);
        wrap.appendChild(waitingBox);

        /* ---- 第 5 栏：结果展示（可编辑 / 预览 + 复制 / 保存到笔记本 / 导出） ---- */
        var resultBox = document.createElement('div');
        resultBox.className = 'todo-report__result';
        resultBox.hidden = true;

        var resultHead = document.createElement('div');
        resultHead.className = 'todo-report__result-head';
        var resultTitle = document.createElement('span');
        resultTitle.className = 'todo-report__result-title';
        resultTitle.textContent = '生成结果';

        var modeSeg = document.createElement('div');
        modeSeg.className = 'nc-seg todo-report__seg';
        modeSeg.setAttribute('role', 'group');
        modeSeg.setAttribute('aria-label', '编辑或预览周报');
        var editModeBtn = document.createElement('button');
        editModeBtn.type = 'button';
        editModeBtn.className = 'nc-seg__btn is-active';
        editModeBtn.textContent = '编辑';
        var previewModeBtn = document.createElement('button');
        previewModeBtn.type = 'button';
        previewModeBtn.className = 'nc-seg__btn';
        previewModeBtn.textContent = '预览';
        modeSeg.appendChild(editModeBtn);
        modeSeg.appendChild(previewModeBtn);

        var resultTools = document.createElement('div');
        resultTools.className = 'todo-report__result-tools';
        var charCount = document.createElement('span');
        charCount.className = 'todo-report__chars';
        charCount.textContent = '0 字';
        var copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'nc-btn nc-btn--sm nc-btn--primary';
        copyBtn.textContent = '复制';
        var saveNoteBtn = document.createElement('button');
        saveNoteBtn.type = 'button';
        saveNoteBtn.className = 'nc-btn nc-btn--sm';
        saveNoteBtn.textContent = '保存到笔记本';
        var downloadBtn = document.createElement('button');
        downloadBtn.type = 'button';
        downloadBtn.className = 'nc-btn nc-btn--sm nc-btn--ghost';
        downloadBtn.textContent = '导出 .md';
        resultTools.appendChild(charCount);
        resultTools.appendChild(copyBtn);
        resultTools.appendChild(saveNoteBtn);
        resultTools.appendChild(downloadBtn);

        resultHead.appendChild(resultTitle);
        resultHead.appendChild(modeSeg);
        resultHead.appendChild(resultTools);
        resultBox.appendChild(resultHead);

        var resultEditor = document.createElement('textarea');
        resultEditor.id = 'todo-report-output';
        resultEditor.className = 'nc-textarea todo-report__output';
        resultEditor.rows = 12;
        resultEditor.setAttribute('aria-label', '生成的周报内容');
        resultBox.appendChild(resultEditor);

        var resultPreview = document.createElement('div');
        resultPreview.className = 'todo-report__preview md-preview nc-scroll';
        resultPreview.hidden = true;
        resultBox.appendChild(resultPreview);
        wrap.appendChild(resultBox);

        /* ---- 内部交互逻辑 ---- */
        function rebuildWeekOptions() {
            var weeks = listRecentWeeks(12);
            var hasCurrent = weeks.some(function (w) { return w.offset === state.weekOffset; });
            if (!hasCurrent) weeks.push(weekRangeByOffset(state.weekOffset));
            weeks.sort(function (a, b) { return b.offset - a.offset; });
            weekSelect.textContent = '';
            weeks.forEach(function (w) {
                var opt = document.createElement('option');
                opt.value = String(w.offset);
                opt.textContent = w.displayLabel;
                weekSelect.appendChild(opt);
            });
            weekSelect.value = String(state.weekOffset);
        }

        function refreshWeekData() {
            if (todoStore && typeof todoStore.getDoc === 'function') doc = todoStore.getDoc();
            var range = weekRangeByOffset(state.weekOffset);
            state.collected = collectWeekTasks(doc, range, { includeAllOpen: state.includeAllOpen });
            var c = state.collected;
            summaryText.textContent = '本周已完成 ' + c.completed.length + ' 项 · 进行中 ' + c.inProgress.length + ' 项' +
                (c.overdueCount ? '（逾期 ' + c.overdueCount + ' 项）' : '') +
                (c.nextWeek.length ? ' · 下周参考 ' + c.nextWeek.length + ' 项' : '');
            renderDetailsPreview();
        }

        function renderDetailsPreview() {
            detailBox.textContent = '';
            var c = state.collected;
            if (!c || (!c.completed.length && !c.inProgress.length && !c.nextWeek.length)) {
                var empty = document.createElement('div');
                empty.className = 'todo-report__empty';
                empty.textContent = '该周暂无已完成或进行中的任务。可切换其他周，或勾选「包含全部未完成任务」。';
                detailBox.appendChild(empty);
                return;
            }
            function appendGroup(title, list) {
                if (!list.length) return;
                var h = document.createElement('div');
                h.className = 'todo-report__dgroup';
                h.textContent = title + '（' + list.length + '）';
                detailBox.appendChild(h);
                list.forEach(function (task) {
                    var row = document.createElement('div');
                    row.className = 'todo-report__drow';
                    var name = document.createElement('span');
                    name.className = 'todo-report__dtitle';
                    name.textContent = task.title;
                    var meta = document.createElement('span');
                    meta.className = 'todo-report__dmeta';
                    var parts = [task.listName];
                    if (task.overdue) parts.push('逾期');
                    if (task.completedAt) parts.push('完成 ' + formatDate(task.completedAt));
                    else if (task.due) parts.push('截止 ' + formatDate(task.due));
                    if (task.subtasks.length) {
                        var doneSub = task.subtasks.filter(function (s) { return s.done; }).length;
                        parts.push('子任务 ' + doneSub + '/' + task.subtasks.length);
                    }
                    if (task.notes) parts.push('含备注');
                    meta.textContent = parts.join(' · ');
                    row.appendChild(name);
                    row.appendChild(meta);
                    detailBox.appendChild(row);
                });
            }
            appendGroup('已完成', c.completed);
            appendGroup('进行中', c.inProgress);
            appendGroup('下周参考', c.nextWeek);
        }

        function setMode(next) {
            state.mode = next === 'preview' ? 'preview' : 'edit';
            var isPreview = state.mode === 'preview';
            editModeBtn.classList.toggle('is-active', !isPreview);
            previewModeBtn.classList.toggle('is-active', isPreview);
            resultEditor.hidden = isPreview;
            resultPreview.hidden = !isPreview;
            if (isPreview) renderMarkdownPreview(resultPreview, resultEditor.value);
        }

        function updateChars() {
            var text = resultEditor.value || '';
            state.reportText = text;
            charCount.textContent = text.length + ' 字';
            var empty = !text.trim();
            copyBtn.disabled = empty || state.loading;
            saveNoteBtn.disabled = empty || state.loading;
            downloadBtn.disabled = empty || state.loading;
        }

        function showError(msg) {
            errorBox.textContent = String(msg || '生成失败，请重试');
            errorBox.hidden = false;
        }

        function clearError() {
            errorBox.hidden = true;
            errorBox.textContent = '';
        }

        function stopTimer() {
            if (state.timer) { global.clearInterval(state.timer); state.timer = null; }
        }

        var generateButton = null;

        function setLoading(on) {
            state.loading = !!on;
            weekSelect.disabled = on;
            prevBtn.disabled = on;
            nextBtn.disabled = on;
            profileSelect.disabled = on;
            allOpenCheck.disabled = on;
            promptInput.disabled = on;
            extraInput.disabled = on;
            presetBtns.forEach(function (item) { item.el.disabled = on; });
            resultEditor.readOnly = on;
            waitingBox.hidden = !on;
            if (on) {
                clearError();
                state.startedAt = Date.now();
                stopTimer();
                var targetInfo = resolveTarget(state.profileId);
                var endpointName = (targetInfo && targetInfo.profile && targetInfo.profile.name) || '';
                var tickWait = function () {
                    var sec = Math.max(0, Math.round((Date.now() - state.startedAt) / 1000));
                    var chars = (resultEditor.value || '').length;
                    waitText.textContent = chars
                        ? ('正在生成周报 · 已输出 ' + chars + ' 字')
                        : (endpointName ? ('正在生成周报 · ' + endpointName) : '正在生成周报…');
                    waitMeta.textContent = sec + 's';
                };
                tickWait();
                state.timer = global.setInterval(tickWait, 500);
            } else {
                stopTimer();
            }
            if (generateButton) {
                generateButton.disabled = on;
                generateButton.textContent = on ? '生成中…' : (state.reportText ? '重新生成' : '生成周报');
            }
            updateChars();
        }

        function runGenerate() {
            if (state.loading) return;
            refreshWeekData();
            clearError();
            var c = state.collected;
            if (!c || (!c.completed.length && !c.inProgress.length && !c.nextWeek.length)) {
                showError('所选周期暂无可整理的待办，可切换其他周或勾选「包含全部未完成任务」');
                return;
            }
            var target = resolveTarget(state.profileId);
            if (!target.configured) {
                showError(target.reason + '，可点击右上角「高级设置」配置');
                return;
            }

            state.systemPrompt = String(promptInput.value || '').trim() || presets[0].prompt;
            state.customRequirement = String(extraInput.value || '').trim();
            var built = buildUserPrompt(c, state.customRequirement);
            if (built.clipped && NC.ui && NC.ui.toast) {
                NC.ui.toast('本周任务内容较多，已自动裁剪超长备注以适配模型上下文', { type: 'info', duration: 3600 });
            }

            resultEditor.value = '';
            state.reportText = '';
            setMode('edit');
            resultBox.hidden = true;
            state.controller = global.AbortController ? new global.AbortController() : null;
            setLoading(true);

            var pendingReportText = null;
            var reportRafId = 0;

            generateReport({
                profileId: state.profileId,
                systemPrompt: state.systemPrompt,
                userPrompt: built.text,
                signal: state.controller ? state.controller.signal : undefined,
                onDelta: function (fullText) {
                    pendingReportText = fullText;
                    if (reportRafId) return;
                    var schedule = global.requestAnimationFrame || function (cb) { return global.setTimeout(cb, 16); };
                    reportRafId = schedule(function () {
                        reportRafId = 0;
                        if (pendingReportText == null) return;
                        if (resultBox.hidden) resultBox.hidden = false;
                        resultEditor.value = pendingReportText;
                        resultEditor.scrollTop = resultEditor.scrollHeight;
                        updateChars();
                    });
                }
            }).then(function (res) {
                if (reportRafId && global.cancelAnimationFrame) {
                    global.cancelAnimationFrame(reportRafId);
                    reportRafId = 0;
                }
                pendingReportText = null;
                state.controller = null;
                setLoading(false);
                if (!res || res.ok !== true) {
                    var errMsg = (res && res.error && res.error.message) || '生成失败，请重试';
                    if (res && res.aborted) {
                        if (NC.ui && NC.ui.toast) NC.ui.toast('已停止生成', { type: 'info' });
                        return;
                    }
                    showError(errMsg);
                    return;
                }
                resultBox.hidden = false;
                resultEditor.value = res.text;
                updateChars();
                if (res.aborted) {
                    if (NC.ui && NC.ui.toast) NC.ui.toast('已停止生成，已保留当前内容', { type: 'info' });
                } else if (res.finishReason === 'length') {
                    if (NC.ui && NC.ui.toast) NC.ui.toast('周报已生成，末尾可能因长度上限被截断', { type: 'warn', duration: 4200 });
                } else if (NC.ui && NC.ui.toast) {
                    NC.ui.toast('周报已生成，可直接编辑或一键复制', { type: 'success' });
                }
            });
        }

        /* ---- 绑定控件事件 ---- */
        prevBtn.addEventListener('click', function () {
            state.weekOffset -= 1;
            rebuildWeekOptions();
            refreshWeekData();
        });
        nextBtn.addEventListener('click', function () {
            state.weekOffset += 1;
            rebuildWeekOptions();
            refreshWeekData();
        });
        weekSelect.addEventListener('change', function () {
            state.weekOffset = parseInt(weekSelect.value, 10) || 0;
            refreshWeekData();
        });
        profileSelect.addEventListener('change', function () {
            state.profileId = profileSelect.value || null;
            if (llm && typeof llm.setTodoReport === 'function') {
                llm.setTodoReport({ profileId: state.profileId });
            }
            clearError();
        });
        allOpenCheck.addEventListener('change', function () {
            state.includeAllOpen = !!allOpenCheck.checked;
            refreshWeekData();
        });
        detailToggle.addEventListener('click', function () {
            detailBox.hidden = !detailBox.hidden;
            detailToggle.setAttribute('aria-expanded', detailBox.hidden ? 'false' : 'true');
            detailToggle.textContent = detailBox.hidden ? '查看任务明细' : '收起任务明细';
        });
        promptInput.addEventListener('input', function () {
            state.systemPrompt = promptInput.value;
            var matched = presets.filter(function (p) { return p.prompt === promptInput.value; })[0];
            state.presetId = matched ? matched.id : (savedCustomPrompt && promptInput.value === savedCustomPrompt ? 'custom' : 'edited');
            syncPresetButtons();
        });
        stopBtn.addEventListener('click', function () {
            if (state.controller) {
                try { state.controller.abort(); } catch (err) { /* ignore */ }
            }
        });
        editModeBtn.addEventListener('click', function () { setMode('edit'); });
        previewModeBtn.addEventListener('click', function () { setMode('preview'); });
        resultEditor.addEventListener('input', updateChars);

        copyBtn.addEventListener('click', function () {
            var text = resultEditor.value || '';
            if (!text.trim()) return;
            util.copyText(text).then(function (ok) {
                if (ok) {
                    var prev = copyBtn.textContent;
                    copyBtn.textContent = '已复制';
                    global.setTimeout(function () { copyBtn.textContent = prev; }, 1600);
                    if (NC.ui && NC.ui.toast) NC.ui.toast('周报已复制到剪贴板', { type: 'success' });
                } else if (NC.ui && NC.ui.toast) {
                    NC.ui.toast('复制失败，请手动全选复制', { type: 'warn' });
                }
            });
        });

        saveNoteBtn.addEventListener('click', function () {
            var text = resultEditor.value || '';
            if (!text.trim()) return;
            var range = state.collected ? state.collected.range : weekRangeByOffset(state.weekOffset);
            var title = '周报 ' + range.label;
            saveReportToNotes(title, text);
        });

        downloadBtn.addEventListener('click', function () {
            var text = resultEditor.value || '';
            if (!text.trim()) return;
            var range = state.collected ? state.collected.range : weekRangeByOffset(state.weekOffset);
            var filename = '周报-' + range.startDate + '_' + range.endDate + '.md';
            var ok = util.downloadBlob(filename, text, 'text/markdown;charset=utf-8');
            if (NC.ui && NC.ui.toast) {
                NC.ui.toast(ok ? '已导出 ' + filename : '导出失败，请尝试一键复制', { type: ok ? 'success' : 'error' });
            }
        });

        rebuildWeekOptions();
        refreshWeekData();

        var instance = NC.ui.openModal({
            title: 'AI 生成周报',
            content: wrap,
            size: 'lg',
            dismissible: true,
            actions: [
                { label: '关闭', kind: 'ghost' },
                {
                    label: '生成周报',
                    kind: 'primary',
                    close: false,
                    onClick: function () {
                        runGenerate();
                        return false;
                    }
                }
            ],
            onClose: function () {
                stopTimer();
                if (state.controller) {
                    try { state.controller.abort(); } catch (err) { /* ignore */ }
                    state.controller = null;
                }
                openInstance = null;
            }
        });

        try {
            var footButtons = instance.el.querySelectorAll('.nc-modal__foot .nc-btn');
            generateButton = footButtons.length ? footButtons[footButtons.length - 1] : null;
        } catch (err) { generateButton = null; }

        openInstance = instance;
        return instance;
    }

    NC.todoReport = {
        getWeekRange: getWeekRange,
        weekRangeByOffset: weekRangeByOffset,
        listRecentWeeks: listRecentWeeks,
        collectWeekTasks: collectWeekTasks,
        buildUserPrompt: buildUserPrompt,
        generateReport: generateReport,
        openDialog: openDialog
    };
})(window);
