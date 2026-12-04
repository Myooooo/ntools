/**
 * chat-controller.js — 聊天页控制器（组合根的业务编排）
 * 经典脚本，依赖 core.js、ui.js、api.js、conversation-store.js、message-view.js、composer.js。
 * 挂载到 NC.chat.controller。
 *
 * 职责：发送/停止/流式草稿/统计收尾/错误保底；消息的重新生成、编辑、删除（含确认与撤销）；
 *       会话导出/备份/恢复/清空。所有持久化经由 conversation-store，所有 DOM 经由 message-view。
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var util = NC.util;
    var ui = NC.ui;

    var deps = null;
    var WELCOME = '你好，有什么可以帮你？';
    var CLEARED = '新对话已开始。';

    var stream = {
        active: false,
        added: false,
        controller: null,
        draft: null,
        startedAt: 0,
        firstTokenAt: 0,
        thinkStart: 0,
        usage: null,
        flush: null
    };

    function settings() { return deps.settings; }

    /** 打开全局设置面板（v3）；旧页面若注入 settingsView 则回退到它。 */
    function openSettings(sectionId) {
        if (typeof deps.openSettings === 'function') {
            try { deps.openSettings(sectionId || 'profiles'); } catch (err) { /* ignore */ }
            return;
        }
        if (deps.settingsView && typeof deps.settingsView.open === 'function') {
            deps.settingsView.open();
        } else if (NC.openSettings) {
            NC.openSettings(sectionId || 'profiles');
        } else if (NC.settingsPanel && typeof NC.settingsPanel.open === 'function') {
            NC.settingsPanel.open(sectionId || 'profiles');
        }
    }

    function conversation() { return deps.conversation; }

    /** 附件文本只在请求上下文中附加，不污染消息正文/气泡。 */
    function contentForApi(message) {
        if (!message) return '';
        var attachments = Array.isArray(message.attachments) ? message.attachments : [];
        if (!attachments.length) return message.content;
        var extra = attachments.map(function (file) {
            return '\n\n【附件：' + (file.name || '附件') + '】\n' + (file.text || '');
        }).join('');
        if (Array.isArray(message.content)) {
            var parts = message.content.slice();
            parts.push({ type: 'text', text: extra });
            return parts;
        }
        return String(message.content || '') + extra;
    }

    /** v3 新 API 始终从全局 store 取，避免组合根缓存了旧适配对象。 */
    function chatStore() {
        return (NC.store && NC.store.conversation) ? NC.store.conversation : conversation();
    }
    function messages() { return deps.messages; }
    function composer() { return deps.composer; }

    /* ------------------------------------------------------------------ *
     * 首屏 / 会话切换
     * ------------------------------------------------------------------ */
    var lastRenderedSessionId = null;

    function activeSessionId() {
        var st = chatStore();
        if (!st) return null;
        if (typeof st.getActiveSessionId === 'function') return st.getActiveSessionId();
        if (typeof st.getState === 'function') {
            var state = st.getState();
            if (state && state.sessionId) return state.sessionId;
        }
        if (typeof st.getActiveSession === 'function') {
            var active = st.getActiveSession();
            if (active && active.id) return active.id;
        }
        return null;
    }

    function renderConversation(emptyText) {
        var activeId = activeSessionId();
        var switched = !!(lastRenderedSessionId && activeId && lastRenderedSessionId !== activeId);
        if (activeId) lastRenderedSessionId = activeId;
        var list = conversation().messages;
        messages().renderAll(list);
        messages().clearErrors();
        messages().setEmpty(list.length ? '' : (emptyText || WELCOME));
        messages().scrollToBottom(true, { pin: true });
        if (switched && ui && typeof ui.pulseSwitch === 'function') {
            var chatMain = document.getElementById('chat-container');
            if (chatMain) ui.pulseSwitch(chatMain);
        }
    }

    /* ------------------------------------------------------------------ *
     * 发送 / 流式
     * ------------------------------------------------------------------ */
    function send(payload) {
        if (stream.active) return;
        var config = settings().getConfig();
        if (!config) return;
        /* API Key 可选：内网网关常见"免鉴权"部署，Todo AI 与测试连接都允许空 Key，
         * 聊天这里也保持一致，只要求 Base URL 与 Model ID。 */
        if (!config.apiUrl || !config.modelId) {
            ui.toast('请先在「设置 → 模型端点」中配置地址与模型', { type: 'warn', duration: 4500 });
            openSettings();
            return;
        }
        var parts = [];
        if (payload && payload.text) parts.push({ type: 'text', text: payload.text });
        var images = (payload && payload.images) || [];
        if (images.length && config.capabilities && config.capabilities.vision === false) {
            ui.toast('当前端点未开启图片输入，请移除图片或切换端点', { type: 'warn' });
            return;
        }
        images.forEach(function (url) {
            parts.push({ type: 'image_url', image_url: { url: url } });
        });
        if (!parts.length && payload && payload.files && payload.files.length) {
            parts.push({ type: 'text', text: '请阅读以下附件。' });
        }
        if (!parts.length) return;
        var stored = conversation().append({ role: 'user', content: parts, attachments: (payload && payload.files) || [] });
        if (!stored) {
            ui.toast('消息格式无效，未发送', { type: 'error' });
            return;
        }
        messages().add(stored);
        messages().clearErrors();
        composer().clear();
        runStream(config);
    }

    function runStream(config, options) {
        var opts = options || {};
        stream.active = true;
        stream.added = false;
        stream.draft = null;
        stream.usage = null;
        stream.continueMode = false;
        stream.startedAt = Date.now();
        stream.firstTokenAt = 0;
        stream.thinkStart = 0;
        stream.sessionId = (conversation().getState && conversation().getState().sessionId) || null;
        stream.branchParentId = Object.prototype.hasOwnProperty.call(opts, 'parentId') ? opts.parentId : undefined;
        stream.lastOptions = opts;
        stream.controller = new AbortController();
        stream.flush = util.throttle(renderDraft, 60);

        if (opts.continueTarget) {
            var target = opts.continueTarget;
            stream.continueMode = true;
            stream.added = true;
            stream.draft = {
                id: target.id,
                role: 'assistant',
                content: typeof target.content === 'string' ? target.content : '',
                reasoning: typeof target.reasoning === 'string' ? target.reasoning : '',
                reasoningTime: target.reasoningTime,
                createdAt: target.createdAt || Date.now(),
                streaming: true
            };
            messages().update(target.id, { streaming: true, truncated: false });
        }

        var source = Array.isArray(opts.history) ? opts.history : conversation().messages;
        var history = source.map(function (message) {
            return { role: message.role, content: contentForApi(message) };
        });
        if (stream.continueMode) {
            history.push({ role: 'user', content: '请从上次中断处直接继续输出，不要重复前文。' });
        }
        /* 图片先自检：不合法 URL 会在 api 层被静默剔除，
         * 用户在界面上完全看不出来"图没发出去"，所以这里先提示。 */
        if (NC.api && typeof NC.api.isAllowedImageUrl === 'function') {
            var droppedImages = 0;
            history.forEach(function (message) {
                if (!Array.isArray(message.content)) return;
                message.content.forEach(function (part) {
                    if (!part || part.type !== 'image_url') return;
                    var url = part.image_url && typeof part.image_url === 'object' ? part.image_url.url : null;
                    if (!NC.api.isAllowedImageUrl(url)) droppedImages += 1;
                });
            });
            if (droppedImages > 0) {
                ui.toast(droppedImages + ' 张图片格式不受支持，已跳过发送（仅支持 data:image/*）', {
                    type: 'warn',
                    duration: 4600
                });
            }
        }

        /* 上下文预算：超限时从最老的整轮开始丢，避免服务端 400 后用户一脸茫然 */
        if (NC.api && typeof NC.api.trimMessagesForBudget === 'function') {
            var budget = util.isFiniteNum(config && config.contextBudget) && config.contextBudget > 0
                ? config.contextBudget
                : 32000;
            var fitted = NC.api.trimMessagesForBudget(history, { budget: budget });
            if (fitted.trimmed > 0) {
                history = fitted.messages;
                ui.toast(
                    '已省略最早 ' + fitted.trimmed + ' 条历史以适配上下文预算（约 ' +
                    Math.round(fitted.tokens / 1000) + 'k / ' + Math.round(budget / 1000) + 'k token）',
                    { type: 'info', duration: 4200 }
                );
            }
        }
        composer().setBusy(true);
        messages().setStreaming(true);
        messages().setTyping(true);
        messages().setEmpty('');
        NC.api.chat({
            config: config,
            messages: history,
            signal: stream.controller.signal,
            onDelta: onDelta,
            onReasoning: onReasoning,
            onUsage: function (usage) { stream.usage = usage; },
            onDone: onDone,
            onError: onError
        });
    }

    function ensureDraft() {
        if (stream.draft) return;
        stream.draft = {
            id: util.uid('msg'),
            role: 'assistant',
            content: '',
            reasoning: '',
            createdAt: Date.now(),
            streaming: true
        };
    }

    function pushDraft() {
        ensureDraft();
        if (stream.added) return;
        stream.added = true;
        messages().setTyping(false);
        messages().add(stream.draft);
        renderDraft();
    }

    function onDelta(text) {
        if (!text) return;
        ensureDraft();
        var thinkingJustEnded = false;
        if (stream.draft.reasoning && stream.draft.reasoningTime == null && stream.thinkStart) {
            stream.draft.reasoningTime = Math.max(0.1, (Date.now() - stream.thinkStart) / 1000);
            thinkingJustEnded = true;
        }
        stream.draft.content += text;
        if (!stream.firstTokenAt) stream.firstTokenAt = Date.now();
        pushDraft();
        if (thinkingJustEnded) renderDraft();
        else stream.flush();
    }

    function onReasoning(text) {
        if (!text) return;
        ensureDraft();
        if (!stream.thinkStart) stream.thinkStart = Date.now();
        stream.draft.reasoning = (stream.draft.reasoning || '') + text;
        stream.draft.reasoningStreaming = true;
        pushDraft();
        stream.flush();
    }

    function renderDraft() {
        var draft = stream.draft;
        if (!draft || !stream.added) return;
        messages().update(draft.id, {
            content: draft.content,
            reasoning: draft.reasoning,
            /* 显式标记：message-view 据此走增量渲染，避免每帧全量重解析 */
            streaming: true,
            reasoningStreaming: !!draft.reasoning && !draft.content,
            reasoningTime: draft.reasoningTime != null ? draft.reasoningTime : null
        });
    }

    function stop() {
        if (!stream.active || !stream.controller) return;
        stream.controller.abort();
    }

    function onDone(result) {
        finalizeStream(result, !!(result && result.aborted));
    }

    function retryLastRequest() {
        if (stream.active) return;
        var config = settings().getConfig();
        if (!config || !config.apiUrl || !config.modelId) {
            ui.toast('请先在「设置 → 模型端点」中配置地址与模型', { type: 'warn', duration: 4500 });
            openSettings();
            return;
        }
        var opts = stream.lastOptions || {};
        runStream(config, opts);
    }

    function finalizeStream(result, aborted) {
        var draft = stream.draft;
        var wasContinue = !!stream.continueMode;
        var content = draft ? draft.content : '';
        var reasoning = draft ? (draft.reasoning || '') : '';
        var endedAt = Date.now();
        var originSessionId = stream.sessionId;
        var activeSessionId = (conversation().getState && conversation().getState().sessionId) || null;

        messages().setTyping(false);
        messages().setStreaming(false);
        composer().setBusy(false);
        stream.active = false;
        stream.continueMode = false;
        stream.controller = null;
        stream.sessionId = null;

        if (originSessionId && activeSessionId && originSessionId !== activeSessionId) {
            stream.draft = null;
            stream.added = false;
            return;
        }

        if (!draft || (!content.trim() && !reasoning.trim())) {
            if (stream.added && draft && !wasContinue) messages().remove(draft.id);
            stream.draft = null;
            stream.added = false;
            if (aborted) ui.toast('已停止生成', { type: 'info' });
            else messages().addError('请求失败：未收到有效内容', { onRetry: retryLastRequest });
            composer().focus();
            return;
        }

        var stats = result && result.stats;
        if (!stats) {
            stats = NC.api.computeStats({
                usage: result ? result.usage : null,
                messages: conversation().messages,
                content: content,
                firstTokenAt: stream.firstTokenAt,
                startedAt: stream.startedAt,
                endedAt: endedAt
            });
        }
        var reasoningTime = draft.reasoningTime;
        if (reasoningTime == null && reasoning && stream.thinkStart) {
            reasoningTime = Math.max(0.1, (endedAt - stream.thinkStart) / 1000);
        }
        var truncated = !aborted && !!(result && result.finishReason === 'length');
        var finalMessage = {
            id: draft.id,
            role: 'assistant',
            content: content,
            createdAt: draft.createdAt,
            stats: stats
        };
        if (reasoning) {
            finalMessage.reasoning = reasoning;
            finalMessage.reasoningTime = reasoningTime;
        }
        if (wasContinue) {
            conversation().update(draft.id, {
                content: content,
                reasoning: finalMessage.reasoning || '',
                reasoningTime: reasoningTime == null ? null : reasoningTime,
                stats: stats
            });
        } else {
            var appendPayload = finalMessage;
            if (stream.branchParentId !== undefined) appendPayload.parentId = stream.branchParentId;
            conversation().append(appendPayload);
        }
        messages().update(draft.id, {
            content: content,
            reasoning: finalMessage.reasoning || null,
            reasoningStreaming: false,
            reasoningTime: reasoningTime == null ? null : reasoningTime,
            stats: stats,
            truncated: truncated,
            streaming: false
        });
        conversation().saveNow();
        if (!wasContinue && stream.branchParentId !== undefined) {
            // 分支回复完成后重新渲染，显示版本切换器与新分支路径
            renderConversation('');
        }
        stream.draft = null;
        stream.added = false;
        composer().focus();
        if (aborted) ui.toast('已停止生成，已保留当前内容', { type: 'info' });
        else if (truncated) {
            ui.toast('输出达到长度上限，可点击消息下方「继续生成」', { type: 'warn', duration: 4600 });
        }
    }

    function onError(error) {
        var draft = stream.draft;
        var wasContinue = !!stream.continueMode;
        var partial = draft && draft.content;
        var originSessionId = stream.sessionId;
        var activeSessionId = (conversation().getState && conversation().getState().sessionId) || null;
        messages().setTyping(false);
        messages().setStreaming(false);
        composer().setBusy(false);
        stream.active = false;
        stream.continueMode = false;
        stream.controller = null;
        stream.sessionId = null;
        if (originSessionId && activeSessionId && originSessionId !== activeSessionId) {
            stream.draft = null;
            stream.added = false;
            return;
        }
        if (stream.added && partial) {
            var keep = { id: draft.id, role: 'assistant', content: draft.content, createdAt: draft.createdAt };
            if (draft.reasoning) {
                keep.reasoning = draft.reasoning;
                if (draft.reasoningTime == null && stream.thinkStart) {
                    draft.reasoningTime = Math.max(0.1, (Date.now() - stream.thinkStart) / 1000);
                }
                keep.reasoningTime = draft.reasoningTime;
            }
            if (wasContinue) conversation().update(draft.id, keep);
            else conversation().append(keep);
            messages().update(draft.id, {
                streaming: false,
                reasoningStreaming: false,
                reasoning: keep.reasoning || null,
                reasoningTime: keep.reasoningTime != null ? keep.reasoningTime : null
            });
            conversation().saveNow();
        } else if (stream.added && draft && !wasContinue) {
            messages().remove(draft.id);
        }
        stream.draft = null;
        stream.added = false;
        var message = (error && error.message) || '未知错误';
        messages().addError('请求失败：' + message, { onRetry: retryLastRequest });
        composer().focus();
    }

    function isStreaming() {
        return stream.active;
    }

    /* ------------------------------------------------------------------ *
     * 消息操作
     * ------------------------------------------------------------------ */
    function indexOfMessage(id) {
        var list = conversation().messages;
        for (var i = 0; i < list.length; i += 1) {
            if (list[i].id === id) return i;
        }
        return -1;
    }

    function regenerate(id) {
        if (stream.active) return;
        var list = conversation().messages;
        var index = indexOfMessage(id);
        if (index === -1) return;
        var target = list[index];
        // 重新生成不删除旧回答：在目标节点下方新增一个助手分支；
        // 若目标是用户消息，则在该用户消息下新增回答。
        var parentId = target.role === 'user' ? target.id : (target.parentId || null);
        var context = parentId ? chatStore().getPathTo(parentId) : [];
        if (parentId && (!context.length || context[context.length - 1].id !== parentId)) {
            ui.toast('无法定位该消息的上下文', { type: 'warn' });
            return;
        }
        var history = context.map(function (message) {
            return { role: message.role, content: contentForApi(message) };
        });
        messages().renderAll(context);
        messages().setEmpty('');
        messages().clearErrors();
        runStream(settings().getConfig(), { parentId: parentId, history: history });
    }

    function deleteMessage(id) {
        if (stream.active) return;
        var originSessionId = chatStore().getActiveSessionId ? chatStore().getActiveSessionId() : null;
        var snapshot = chatStore().getAllMessages ? chatStore().getAllMessages() : conversation().messages.slice();
        var result = conversation().remove(id);
        if (!result.ok) return;
        renderConversation('');
        ui.toast('消息及后续分支已删除', {
            type: 'info',
            duration: 6500,
            action: {
                label: '撤销',
                onClick: function () {
                    if (originSessionId && chatStore().getActiveSessionId && chatStore().getActiveSessionId() !== originSessionId) {
                        ui.toast('已切换到其他会话，无法撤销', { type: 'warn' });
                        return;
                    }
                    conversation().setMessages(snapshot);
                    renderConversation('');
                }
            }
        });
    }

    function textOfUserMessage(message) {
        if (Array.isArray(message.content)) {
            return message.content.filter(function (part) { return part.type === 'text'; })
                .map(function (part) { return part.text; }).join('\n');
        }
        return typeof message.content === 'string' ? message.content : '';
    }

    function promptText(title, value, rows) {
        return new Promise(function (resolve) {
            var textarea = util.e('textarea', {
                class: 'nc-textarea nc-textarea--editor',
                rows: rows || 10
            });
            textarea.value = value;
            ui.openModal({
                title: title,
                size: 'lg',
                content: textarea,
                initialFocus: textarea,
                actions: [
                    { label: '取消', kind: 'ghost', onClick: function () { resolve(null); } },
                    { label: '保存', kind: 'primary', onClick: function () { resolve(textarea.value); } }
                ],
                onClose: function () { resolve(null); }
            });
        });
    }

    function continueMessage(id) {
        if (stream.active) return;
        var list = conversation().messages;
        var index = indexOfMessage(id);
        if (index === -1) return;
        var target = list[index];
        if (target.role !== 'assistant') return;
        var config = settings().getConfig();
        if (!config || !config.apiUrl || !config.modelId) {
            ui.toast('请先在「设置 → 模型端点」中配置地址与模型', { type: 'warn', duration: 4500 });
            openSettings();
            return;
        }
        var context = chatStore().getPathTo ? chatStore().getPathTo(target.id) : list.slice(0, index + 1);
        messages().clearErrors();
        runStream(config, { history: context, continueTarget: target });
    }

    function commitUserEdit(message, original, value) {
        if (value == null || value === original) return;
        if (!value.trim()) {
            ui.toast('消息内容不能为空', { type: 'warn' });
            return;
        }
        // 编辑用户消息 = 在原父节点下新建一个用户分支，旧分支保留
        var parts = (Array.isArray(message.content) ? message.content : []).map(function (part) {
            return part.type === 'text' ? { type: 'text', text: value } : part;
        });
        if (!parts.some(function (part) { return part.type === 'text'; })) {
            parts.unshift({ type: 'text', text: value });
        }
        var branch = conversation().append({
            role: 'user',
            content: parts,
            attachments: message.attachments || [],
            parentId: message.parentId || null
        });
        if (!branch) {
            ui.toast('无法创建消息分支', { type: 'error' });
            return;
        }
        var context = chatStore().getPathTo(branch.id);
        var history = context.map(function (item) {
            return { role: item.role, content: contentForApi(item) };
        });
        renderConversation('');
        runStream(settings().getConfig(), { parentId: branch.id, history: history });
    }

    function editMessage(id) {
        if (stream.active) return;
        var list = conversation().messages;
        var index = indexOfMessage(id);
        if (index === -1) return;
        var message = list[index];
        var isUser = message.role === 'user';
        var original = isUser ? textOfUserMessage(message) : message.content;
        if (isUser && messages().startInlineEdit) {
            var started = messages().startInlineEdit(id, original, function (value) {
                commitUserEdit(message, original, value);
            });
            if (started) return;
        }
        promptText('编辑消息', original, isUser ? 8 : 12).then(function (value) {
            if (value == null || value === original) return;
            if (isUser) {
                commitUserEdit(message, original, value);
            } else {
                // 编辑助手内容 = 同一父节点下新建助手分支，不重新请求
                conversation().append({
                    role: 'assistant',
                    content: value,
                    parentId: message.parentId || null,
                    reasoning: message.reasoning || '',
                    reasoningTime: message.reasoningTime,
                    stats: message.stats
                });
                renderConversation('');
            }
        });
    }

    /* ------------------------------------------------------------------ *
     * 会话文件 / 清空
     * ------------------------------------------------------------------ */
    function timestamp() {
        return new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
    }

    function exportMarkdown() {
        if (!conversation().messages.length) {
            ui.toast('当前没有可导出的对话', { type: 'warn' });
            return;
        }
        var ok = util.downloadBlob('nchat_' + timestamp() + '.md', conversation().exportMarkdown(), 'text/markdown');
        ui.toast(ok ? '已导出对话 Markdown' : '导出失败', { type: ok ? 'success' : 'error' });
    }

    /** 把当前对话导出成一篇笔记（复用 exportMarkdown 的正文） */
    function exportToNotes() {
        var messages = conversation().messages;
        if (!messages || !messages.length) {
            ui.toast('当前没有可导出的对话', { type: 'warn' });
            return;
        }
        var markdown = conversation().exportMarkdown();
        var session = null;
        try {
            session = conversation().getActiveSession ? conversation().getActiveSession() : null;
        } catch (err) { session = null; }
        var stamp = new Date();
        var pad = function (n) { return n < 10 ? '0' + n : String(n); };
        var when = stamp.getFullYear() + '-' + pad(stamp.getMonth() + 1) + '-' + pad(stamp.getDate()) +
            ' ' + pad(stamp.getHours()) + ':' + pad(stamp.getMinutes());
        var title = '对话 · ' + ((session && session.title) || when);

        var proceed = function () {
            var notes = NC.store && NC.store.notes;
            if (!notes || typeof notes.createNote !== 'function' || !notes.isReady || !notes.isReady()) {
                ui.toast('笔记本模块未就绪，请先打开一次「笔记本」后重试', { type: 'error', duration: 5000 });
                return;
            }
            if (notes.isReadOnly && notes.isReadOnly()) {
                ui.toast('笔记本当前为只读模式，无法新建笔记', { type: 'warn' });
                return;
            }
            var note = notes.createNote({ title: title });
            if (!note) {
                ui.toast('新建笔记失败（可能已达数量上限）', { type: 'error' });
                return;
            }
            notes.updateNote(note.id, { content: markdown });
            if (typeof notes.flush === 'function') notes.flush();
            ui.toast('已存入笔记本「' + note.title + '」', {
                type: 'success',
                duration: 5200,
                action: {
                    label: '打开',
                    onClick: function () {
                        if (NC.switchTab) NC.switchTab('md', true);
                        if (NC.view && NC.view.notes && typeof NC.view.notes.focusNote === 'function') {
                            NC.view.notes.focusNote(note.id);
                        }
                    }
                }
            });
        };

        var ready = NC.store && NC.store.notes && NC.store.notes.isReady && NC.store.notes.isReady();
        if (ready || typeof NC.ensureNotesReady !== 'function') { proceed(); return; }
        ui.toast('正在准备笔记本…', { type: 'info', duration: 1400 });
        NC.ensureNotesReady().then(proceed, proceed);
    }

    function backupConversation() {
        if (!conversation().messages.length) {
            ui.toast('当前没有可备份的对话', { type: 'warn' });
            return;
        }
        var data = conversation().exportBackup();
        var ok = util.downloadBlob('nchat_backup_' + timestamp() + '.json', JSON.stringify(data, null, 2), 'application/json');
        ui.toast(ok ? '已备份当前对话' : '备份失败', { type: ok ? 'success' : 'error' });
    }

    function confirmRestore(text) {
        var parsed = util.parseJSON(text, null);
        if (parsed == null) {
            ui.toast('恢复失败：无法解析备份文件', { type: 'error' });
            return;
        }
        ui.confirm('恢复备份将替换当前对话（当前 ' + conversation().messages.length + ' 条消息），是否继续？', {
            title: '恢复对话',
            confirmText: '恢复',
            danger: true
        }).then(function (ok) {
            if (!ok) return;
            var originSessionId = chatStore().getActiveSessionId ? chatStore().getActiveSessionId() : null;
            var snapshot = chatStore().getAllMessages ? chatStore().getAllMessages() : conversation().messages.slice();
            var result = conversation().importBackup(text);
            if (!result.ok) {
                ui.toast('恢复失败：' + (result.reason || '未知错误'), { type: 'error' });
                return;
            }
            renderConversation('');
            ui.toast('对话已恢复（' + ((result.messages && result.messages.length) || result.imported || 0) + ' 条消息）', {
                type: 'success',
                duration: 6000,
                action: {
                    label: '撤销',
                    onClick: function () {
                        if (originSessionId && chatStore().getActiveSessionId && chatStore().getActiveSessionId() !== originSessionId) {
                            ui.toast('已切换到其他会话，无法撤销', { type: 'warn' });
                            return;
                        }
                        conversation().setMessages(snapshot);
                        renderConversation('');
                    }
                }
            });
        });
    }

    function restoreFile(file) {
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function (event) { confirmRestore(String(event.target.result || '')); };
        reader.onerror = function () { ui.toast('读取备份文件失败', { type: 'error' }); };
        reader.readAsText(file);
    }

    function clearConversation() {
        if (stream.active) {
            ui.toast('请先停止当前生成', { type: 'warn' });
            return;
        }
        var originSessionId = chatStore().getActiveSessionId ? chatStore().getActiveSessionId() : null;
        var snapshot = chatStore().getAllMessages ? chatStore().getAllMessages() : conversation().messages.slice();
        ui.confirm('确定要清除当前对话吗？本地保存的会话记录也会被清空。', {
            title: '清除对话',
            confirmText: '清除',
            danger: true
        }).then(function (ok) {
            if (!ok) return;
            if (originSessionId && chatStore().getActiveSessionId && chatStore().getActiveSessionId() !== originSessionId) return;
            conversation().clear();
            messages().renderAll([]);
            messages().setEmpty(CLEARED);
            ui.toast('对话已清除', {
                type: 'success',
                duration: 6500,
                action: {
                    label: '撤销',
                    onClick: function () {
                        if (originSessionId && chatStore().getActiveSessionId && chatStore().getActiveSessionId() !== originSessionId) {
                            ui.toast('已切换到其他会话，无法撤销', { type: 'warn' });
                            return;
                        }
                        conversation().setMessages(snapshot);
                        renderConversation('');
                    }
                }
            });
        });
    }

    /* ------------------------------------------------------------------ *
     * 初始化
     * ------------------------------------------------------------------ */
    var lifecycleBound = false;

    /**
     * 页面卸载/切走：中止在途请求并把已生成内容落盘。
     * 不做的话，长回答途中关窗会连连接带内容一起消失。
     */
    function bindLifecycle() {
        if (lifecycleBound) return;
        lifecycleBound = true;
        global.addEventListener('pagehide', function () {
            if (stream.active && stream.controller) {
                try { stream.controller.abort(); } catch (err) { /* ignore */ }
            }
            var conv = NC.store && NC.store.conversation;
            if (conv && typeof conv.saveNow === 'function') {
                try { conv.saveNow(); } catch (err) { /* ignore */ }
            }
        });
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) return;
            var conv = NC.store && NC.store.conversation;
            if (conv && typeof conv.saveNow === 'function') {
                try { conv.saveNow(); } catch (err) { /* ignore */ }
            }
        });
    }

    function init(options) {
        deps = options || {};
        bindLifecycle();

        var map = {
            'export-conversation-btn': exportMarkdown,
            'export-note-btn': exportToNotes,
            'backup-conversation-btn': backupConversation,
            'restore-conversation-btn': function () {
                var input = document.getElementById('restore-conversation-input');
                if (input) input.click();
            },
            'clear-chat-btn': clearConversation
        };
        Object.keys(map).forEach(function (id) {
            var button = document.getElementById(id);
            if (button) button.addEventListener('click', map[id]);
        });

        var restoreInput = document.getElementById('restore-conversation-input');
        if (restoreInput) {
            restoreInput.addEventListener('change', function (event) {
                var file = event.target.files && event.target.files[0];
                event.target.value = '';
                restoreFile(file);
            });
        }

        var jumpBtn = document.getElementById('jump-bottom-btn');
        if (jumpBtn) {
            jumpBtn.addEventListener('click', function () {
                messages().scrollToBottom(true, { smooth: true });
                jumpBtn.hidden = true;
            });
        }
    }

    NC.chat = NC.chat || {};
    NC.chat.controller = {
        init: init,
        send: send,
        stop: stop,
        isStreaming: isStreaming,
        renderConversation: renderConversation,
        regenerate: regenerate,
        continueMessage: continueMessage,
        editMessage: editMessage,
        deleteMessage: deleteMessage,
        exportMarkdown: exportMarkdown,
        backupConversation: backupConversation,
        restoreFile: restoreFile,
        clear: clearConversation,
        setJumpVisible: function (visible) {
            var button = document.getElementById('jump-bottom-btn');
            if (button) button.hidden = !!visible;
        }
    };
})(window);
