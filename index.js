import { analyze, merge } from './merge.js';

const ID = 'preset_migrator';
const FILE_OPT = '__file__';
const NONE_OPT = '__none__';

const ctx = () => SillyTavern.getContext();
const pm = () => ctx().getPresetManager('openai');

/** 每个槽位：从下拉框选已有预设，或从文件读取 */
const slots = {
    mine: { label: '我的预设', hint: '旧版，已经填了你自己的条目', optional: false, file: null },
    newer: { label: '新版预设', hint: '作者更新后的版本（先导入酒馆）', optional: false, file: null },
    base: { label: '原版旧预设（可选）', hint: '你没改过的旧版原件，有它识别更准', optional: true, file: null },
};

let lastAnalysis = null;
let lastInput = null;

const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function slotHtml(key) {
    const s = slots[key];
    // iOS 只允许用户直接点按来打开文件选择器，所以用 <label> 包住文件框，不用代码去点它
    return `
    <div class="pm-slot">
        <label for="${ID}_${key}"><b>${esc(s.label)}</b> <small>${esc(s.hint)}</small></label>
        <div class="pm-row pm-slot-row">
            <select id="${ID}_${key}" class="text_pole pm-grow" data-slot="${key}"></select>
            <label class="menu_button pm-file-btn" title="从文件选择">
                <i class="fa-solid fa-folder-open"></i>
                <input type="file" id="${ID}_${key}_file" data-slot="${key}" class="pm-file-input">
            </label>
        </div>
    </div>`;
}

function panelHtml() {
    return `
    <div id="${ID}" class="pm-root">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>预设迁移助手</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <p class="pm-tip">把你在旧预设里自己加的条目（文风、COT 等）搬到作者的新版预设里。只用于对话补全（Chat Completion）预设。改完旧预设记得先保存。点 <i class="fa-solid fa-folder-open"></i> 可以直接用 json 文件。</p>
          ${slotHtml('mine')}
          ${slotHtml('newer')}
          ${slotHtml('base')}
          <div class="pm-row">
            <div id="${ID}_refresh" class="menu_button" title="刷新预设列表"><i class="fa-solid fa-rotate"></i></div>
            <div id="${ID}_analyze" class="menu_button pm-grow"><i class="fa-solid fa-magnifying-glass"></i> 开始识别</div>
          </div>
          <div id="${ID}_result"></div>
        </div>
      </div>
    </div>`;
}

function fillSelects() {
    const manager = pm();
    const names = manager ? manager.getAllPresets() : [];
    const current = manager?.getSelectedPresetName();
    for (const key of Object.keys(slots)) {
        const $sel = $(`#${ID}_${key}`);
        const prev = $sel.val();
        $sel.empty();
        if (slots[key].optional) $sel.append(new Option('— 不使用 —', NONE_OPT));
        else $sel.append(new Option('— 请选择 —', ''));
        for (const n of names) $sel.append(new Option(n, n));
        if (slots[key].file) $sel.append(new Option(`📄 ${slots[key].file.name}`, FILE_OPT));
        if (prev && $sel.find(`option[value="${CSS.escape(prev)}"]`).length) $sel.val(prev);
        else if (key === 'mine' && current && names.includes(current)) $sel.val(current);
        else $sel.prop('selectedIndex', 0);
    }
}

function getSlotPreset(key) {
    const val = $(`#${ID}_${key}`).val();
    if (!val || val === NONE_OPT) return null;
    if (val === FILE_OPT) return slots[key].file?.data ?? null;
    const preset = pm()?.getCompletionPresetByName(val);
    return preset ? JSON.parse(JSON.stringify(preset)) : null;
}

function slotName(key) {
    const val = $(`#${ID}_${key}`).val();
    if (val === FILE_OPT) return slots[key].file?.name?.replace(/\.json$/i, '') ?? '';
    return val;
}

function onSelectChange(e) {
    $(`#${ID}_result`).empty();
    lastAnalysis = null;
}

async function onFilePicked(e) {
    const key = $(e.target).data('slot');
    const file = e.target.files?.[0];
    if (!file) return;
    try {
        const data = JSON.parse(await file.text());
        if (!Array.isArray(data?.prompts)) throw new Error('这个文件里没有 prompts，不像是对话补全预设');
        slots[key].file = { name: file.name, data };
        fillSelects();
        $(`#${ID}_${key}`).val(FILE_OPT);
        $(`#${ID}_result`).empty();
        lastAnalysis = null;
        toastr.success(`已读取 ${file.name}`);
    } catch (err) {
        toastr.error(String(err.message || err), '读取失败');
    } finally {
        e.target.value = ''; // 允许再次选择同一个文件
    }
}

function itemHtml(kind, x, extra = '') {
    const preview = String(x.content ?? '').trim();
    const where = kind === 'added'
        ? (x.inOrder ? (x.prevName ? `原来接在「${esc(x.prevName)}」后面` : '原来在最前面') : '不在排序里（只保留条目）')
        : '';
    const state = x.inOrder || kind !== 'added' ? `<span class="pm-tag ${x.enabled ? 'on' : 'off'}">${x.enabled ? '开' : '关'}</span>` : '';
    return `
    <div class="pm-item">
      <label class="checkbox_label">
        <input type="checkbox" data-kind="${kind}" data-id="${esc(x.id ?? x.key)}" ${x.checked ? 'checked' : ''}>
        <span class="pm-name">${esc(x.name)}</span> ${state}
      </label>
      <div class="pm-meta">${[where, extra].filter(Boolean).join(' · ')}</div>
      ${x.note ? `<div class="pm-note">${esc(x.note)}</div>` : ''}
      ${preview ? `<details><summary>查看内容</summary><pre>${esc(preview)}</pre></details>` : ''}
    </div>`;
}

function renderResult(a) {
    const $r = $(`#${ID}_result`).empty();
    const mode = a.threeWay
        ? '已对照原版旧预设，三方比较。'
        : '没有提供原版旧预设，只能和新版比较：作者在新版删掉的条目也会被列出来，请自己看一下。';
    const baseName = $(`#${ID}_base`).val() === NONE_OPT ? '（不使用）' : slotName('base');
    let html = `<div class="pm-mode">${mode}<br>我的：${esc(slotName('mine'))}<br>新版：${esc(slotName('newer'))}<br>原版：${esc(baseName)}</div>`;
    if (a.threeWay && !a.added.length) {
        html += '<div class="pm-note">没有找到你新加的条目。如果你确定加过，看看“原版旧预设”是不是选成了已经加过条目的那个——原版要选作者发布的、你没动过的旧版。</div>';
    }

    const group = (title, list, kind) => list.length
        ? `<div class="pm-group"><div class="pm-group-title">${title}（${list.length}）</div>${list.map(x => itemHtml(kind, x, kind === 'regex' ? esc(x.findRegex) : '')).join('')}</div>`
        : '';

    html += group('你新加的条目', a.added, 'added');
    html += group('你改过的原有条目', a.modified, 'modified');
    html += group('预设里的正则', a.regex, 'regex');
    if (a.skipped.length) {
        html += `<details class="pm-group"><summary>已跳过（${a.skipped.length}）</summary>${a.skipped.map(x => `<div class="pm-meta">「${esc(x.name)}」：${esc(x.reason)}</div>`).join('')}</details>`;
    }

    if (!a.added.length && !a.modified.length && !a.regex.length) {
        html += '<div class="pm-empty">没有找到需要搬过去的东西。</div>';
        $r.html(html);
        return;
    }

    const defName = `${slotName('newer')}（含我的条目）`;
    html += `
    <div class="pm-group">
      <label class="checkbox_label"><input type="checkbox" id="${ID}_toggles"> 沿用我对作者条目的开关</label>
      <label class="checkbox_label"><input type="checkbox" id="${ID}_sampling"> 保留我的采样参数（温度、上下文长度等）</label>
      <label for="${ID}_outname"><b>保存为</b> <small>同名会覆盖，覆盖前会确认</small></label>
      <input id="${ID}_outname" class="text_pole" value="${esc(defName)}">
      <div class="pm-row">
        <div id="${ID}_save" class="menu_button pm-grow"><i class="fa-solid fa-floppy-disk"></i> 保存为预设</div>
        <div id="${ID}_download" class="menu_button" title="下载 JSON 文件"><i class="fa-solid fa-download"></i></div>
      </div>
    </div>`;
    $r.html(html);
}

function onAnalyze() {
    if (!pm()) {
        toastr.error('没有找到对话补全的预设管理器');
        return;
    }
    const mine = getSlotPreset('mine');
    const newer = getSlotPreset('newer');
    const base = getSlotPreset('base');
    if (!mine || !newer) {
        toastr.warning('请先选好“我的预设”和“新版预设”');
        return;
    }
    if (slotName('mine') === slotName('newer') && $(`#${ID}_mine`).val() !== FILE_OPT) {
        toastr.warning('“我的预设”和“新版预设”选成同一个了');
        return;
    }
    lastInput = { mine, newer, base };
    lastAnalysis = analyze(lastInput);
    renderResult(lastAnalysis);
}

function buildMerged() {
    const sel = { added: [], modified: [], regex: [] };
    $(`#${ID}_result input[type=checkbox][data-kind]:checked`).each((_, el) => {
        sel[$(el).data('kind')].push(String($(el).attr('data-id')));
    });
    return merge(lastInput, sel, {
        keepToggles: $(`#${ID}_toggles`).prop('checked'),
        keepSampling: $(`#${ID}_sampling`).prop('checked'),
        uuid: ctx().uuidv4,
    });
}

async function onSave() {
    if (!lastAnalysis) return;
    const name = String($(`#${ID}_outname`).val() ?? '').trim();
    if (!name) {
        toastr.warning('请填一个预设名');
        return;
    }
    const manager = pm();
    if (manager.getAllPresets().includes(name)) {
        const { callGenericPopup, POPUP_TYPE, POPUP_RESULT } = ctx();
        const ok = await callGenericPopup(`预设「${esc(name)}」已存在，要覆盖它吗？`, POPUP_TYPE.CONFIRM);
        if (ok !== POPUP_RESULT.AFFIRMATIVE && ok !== true) return;
    }
    try {
        const merged = buildMerged();
        const before = new Set((lastInput.newer.prompts ?? []).map(p => p.identifier));
        const addedCount = (merged.prompts ?? []).filter(p => !before.has(p.identifier)).length;
        await manager.savePreset(name, merged);
        toastr.success(`已保存并切换到「${name}」，加入了 ${addedCount} 条新条目`, '迁移完成');
        fillSelects();
    } catch (err) {
        console.error('[预设迁移助手]', err);
        toastr.error(String(err.message || err), '保存失败');
    }
}

function onDownload() {
    if (!lastAnalysis) return;
    const name = String($(`#${ID}_outname`).val() ?? 'preset').trim() || 'preset';
    const blob = new Blob([JSON.stringify(buildMerged(), null, 4)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: `${name}.json` });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

jQuery(() => {
    const $host = $('#extensions_settings2').length ? $('#extensions_settings2') : $('#extensions_settings');
    $host.append(panelHtml());
    fillSelects();

    const $root = $(`#${ID}`);
    $root.on('change', 'select[data-slot]', onSelectChange);
    $root.on('change', 'input[type=file][data-slot]', onFilePicked);
    $root.on('click', `#${ID}_refresh`, () => { fillSelects(); toastr.info('预设列表已刷新'); });
    $root.on('click', `#${ID}_analyze`, onAnalyze);
    $root.on('click', `#${ID}_save`, onSave);
    $root.on('click', `#${ID}_download`, onDownload);
    $root.on('click', '.inline-drawer-toggle', () => setTimeout(fillSelects, 0));

    // 预设被保存/删除/重命名后刷新列表
    const { eventSource, eventTypes } = ctx();
    for (const ev of ['PRESET_CHANGED', 'PRESET_DELETED', 'PRESET_RENAMED', 'OAI_PRESET_CHANGED_AFTER']) {
        if (eventTypes?.[ev]) eventSource.on(eventTypes[ev], () => {
            // 不打断正在查看的识别结果
            if (!lastAnalysis) fillSelects();
        });
    }
});
