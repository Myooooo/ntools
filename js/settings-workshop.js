/**
 * settings-workshop.js — 设置 → 创意工坊（生成参数）
 * 独立成文件，随设置面板按需加载；由 NC.settingsWorkshop.render(container, deps) 调用。
 */
(function (global) {
    'use strict';

    var NC = global.NC = global.NC || {};
    var workshopLoading = false;

    function render(container, deps) {
        var util = deps.util;
        var ui = deps.ui;
        var toast = deps.toast;
        var setStatus = deps.setStatus;
        var groupSection = deps.groupSection;
        var settingRow = deps.settingRow;
        var toggleControl = deps.toggleControl;
        var button = deps.button;
        var segmented = deps.segmented;
        var openModule = deps.openModule;
        var renderSection = deps.renderSection;

    function renderWorkshopParams(container) {
        var store = NC.store && NC.store.workshop;
        var schema = NC.schema && NC.schema.workshop;
        if (!store || !store.isReady()) {
            var loading = groupSection('生成参数', { desc: '正在准备创意工坊数据…' });
            loading.addRow(settingRow('状态', '', '加载中…'));
            container.appendChild(loading.el);
            if (NC.loadWorkshopBundle && !workshopLoading) {
                workshopLoading = true;
                NC.loadWorkshopBundle()
                    .then(function () { return NC.store.workshop.init(); })
                    .then(function () {
                        workshopLoading = false;
                        if (container && document.body.contains(container)) renderSection('workshop');
                    }, function () { workshopLoading = false; });
            }
            return;
        }

        var params = store.getParams();
        var defaults = schema.DEFAULT_PARAMS;

        /* 分组 1：模型与采样 */
        var modelGroup = groupSection('模型与采样', {
            desc: '只影响创意工坊的模型调用；nChat 使用「模型端点」里的设置。'
        });

        var endpointSelect = util.e('select', { class: 'nc-select sp-select--ws-endpoint', 'aria-label': '使用的端点' });
        endpointSelect.appendChild(util.e('option', { value: '', text: '跟随当前端点' }));
        var profiles = [];
        try { profiles = NC.store.llm.getProfiles() || []; } catch (err) { profiles = []; }
        profiles.forEach(function (profile) {
            var option = util.e('option', { value: profile.id, text: profile.name || profile.modelId || profile.id });
            if (profile.id === params.endpointId) option.selected = true;
            endpointSelect.appendChild(option);
        });
        endpointSelect.addEventListener('change', function () {
            store.setParams({ endpointId: endpointSelect.value });
            setStatus('已切换创意工坊端点');
        });
        modelGroup.addRow(settingRow('使用的端点', '指定生成小工具时调用的 LLM 端点', endpointSelect, { stack: true }));

        function numberRow(label, desc, value, step, min, max, onCommit) {
            var input = util.e('input', {
                type: 'number', class: 'nc-input sp-number',
                value: String(value), step: String(step), min: String(min), max: String(max),
                'aria-label': label
            });
            input.addEventListener('change', function () {
                var next = Number(input.value);
                if (!isFinite(next)) { input.value = String(value); return; }
                next = Math.min(max, Math.max(min, next));
                input.value = String(next);
                onCommit(next);
            });
            modelGroup.addRow(settingRow(label, desc, input));
            return input;
        }

        numberRow('temperature', '数值越低输出越确定（0 ~ 2）', params.temperature, 0.05, 0, 2, function (next) {
            store.setParams({ temperature: next });
            setStatus('temperature 已更新为 ' + next);
        });
        numberRow('top_p', '核采样概率阈值（0 ~ 1）', params.topP, 0.05, 0, 1, function (next) {
            store.setParams({ topP: next });
            setStatus('top_p 已更新为 ' + next);
        });

        function countRow(label, desc, value, min, max, key) {
            var input = util.e('input', {
                type: 'text', class: 'nc-input sp-count',
                value: schema.formatCount(value),
                'aria-label': label
            });
            input.addEventListener('change', function () {
                var parsed = schema.parseCount(input.value, { min: min, max: max });
                if (parsed == null) {
                    input.classList.add('has-error');
                    toast('请输入 ' + schema.formatCount(min) + ' ~ ' + schema.formatCount(max) + ' 之间的数值（支持 k / m）', 'error');
                    input.value = schema.formatCount(store.getParams()[key]);
                    return;
                }
                input.classList.remove('has-error');
                input.value = schema.formatCount(parsed);
                var patch = {};
                patch[key] = parsed;
                store.setParams(patch);
                setStatus(label + ' 已更新为 ' + parsed.toLocaleString('zh-CN'));
            });
            modelGroup.addRow(settingRow(label, desc, input));
            return input;
        }

        countRow('输入上下文长度', '支持 k / m，例如 256k', params.contextLimit, 1024, schema.LIMITS.contextMax, 'contextLimit');
        countRow('输出长度', '映射为 max_tokens，例如 25.6k', params.outputLimit, 256, schema.LIMITS.outputMax, 'outputLimit');
        container.appendChild(modelGroup.el);

        /* 分组 2：推理与安全 */
        var policyGroup = groupSection('推理与安全', {
            foot: '默认：temp ' + defaults.temperature + ' · top_p ' + defaults.topP +
                ' · 推理开（' + defaults.effort + '）· 输入 ' + schema.formatCount(defaults.contextLimit) +
                ' · 输出 ' + schema.formatCount(defaults.outputLimit) +
                '。部分网关不接受 reasoning_effort / max_tokens，首次报 400 时会自动去掉重试。'
        });

        policyGroup.addRow(settingRow(
            '推理',
            '发送推理请求（关闭则不带推理字段）',
            toggleControl(params.reasoning, function (checked) {
                store.setParams({ reasoning: checked });
                renderSection('workshop', { silent: true });
            }, '推理')
        ));

        var effortSeg = segmented([
            { value: 'low', label: '低' },
            { value: 'medium', label: '中' },
            { value: 'high', label: '高' }
        ], params.reasoning ? params.effort : '', function (next) {
            if (!params.reasoning) return;
            store.setParams({ effort: next });
            renderSection('workshop', { silent: true });
        });
        if (!params.reasoning) {
            Array.prototype.forEach.call(effortSeg.querySelectorAll('button'), function (btn) { btn.disabled = true; });
        }
        policyGroup.addRow(settingRow('推理强度', '控制模型思考深度', effortSeg, { disabled: !params.reasoning }));

        policyGroup.addRow(settingRow(
            '允许生成页联网',
            '关闭后生成页的 fetch / 外链脚本一律被 CSP 拦截',
            toggleControl(params.allowNetwork === true, function (checked) {
                store.setParams({ allowNetwork: checked });
                setStatus(checked ? '生成页可以访问网络' : '生成页已禁止联网');
            }, '允许生成页联网')
        ));

        policyGroup.addRow(settingRow(
            '恢复默认参数',
            '重置创意工坊生成参数（不影响端点与已保存应用）',
            button('恢复默认', {
                small: true, ghost: true, icon: 'rotate-ccw',
                onClick: function () {
                    ui.confirm('把创意工坊的全部生成参数恢复为默认值（不影响端点与已保存应用）？', {
                        title: '恢复默认设置', confirmText: '恢复默认'
                    }).then(function (ok) {
                        if (!ok) return;
                        store.resetParams();
                        renderSection('workshop');
                        toast('已恢复默认参数', 'success');
                    });
                }
            })
        ));
        container.appendChild(policyGroup.el);

        /* 分组 3：模块状态 */
        var stats = store.stats();
        var statusGroup = groupSection('模块状态', {
            desc: '内置工具随包发布、不可编辑；自定义应用保存在本机 IndexedDB。'
        });
        [
            ['自定义应用', stats.apps + ' 个'],
            ['历史版本', stats.versions + ' 个'],
            ['代码占用', util.formatBytes(stats.bytes)],
            ['存储位置', store.getMode() === 'idb' ? 'IndexedDB（可用）' : 'localStorage 降级']
        ].forEach(function (pair) { statusGroup.addRow(settingRow(pair[0], '', pair[1])); });
        var statusBar = util.e('div', { class: 'sp-data-card__actions' });
        statusBar.appendChild(button('打开创意工坊', { small: true, primary: true, icon: 'wand', onClick: function () { openModule('workshop'); } }));
        statusGroup.addSection(statusBar);
        container.appendChild(statusGroup.el);
    }

        renderWorkshopParams(container);
    }

    NC.settingsWorkshop = { render: render };
})(window);
