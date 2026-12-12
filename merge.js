// 预设迁移核心逻辑：不依赖 SillyTavern，可以单独测试。

/** SillyTavern 内置条目（标记位、主提示词等），永远不算“你新加的” */
export const BUILTIN_IDS = new Set([
    'main', 'nsfw', 'jailbreak', 'enhanceDefinitions',
    'worldInfoBefore', 'worldInfoAfter', 'charDescription', 'charPersonality',
    'scenario', 'personaDescription', 'dialogueExamples', 'chatHistory',
]);

/** 勾选“保留我的采样参数”时，从你的预设带过去的字段 */
export const SAMPLING_KEYS = [
    'temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k', 'top_a',
    'min_p', 'repetition_penalty', 'openai_max_context', 'openai_max_tokens',
    'max_context_unlocked', 'seed', 'n', 'reasoning_effort', 'stream_openai',
];

const GLOBAL_CHAR_ID = 100001;

export const clone = (o) => JSON.parse(JSON.stringify(o ?? null));

/** 内容比较时忽略换行符差异、行尾空格和首尾空白 */
export function norm(s) {
    return String(s ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n').map(l => l.replace(/[ \t　]+$/g, '')).join('\n')
        .trim();
}

function promptSig(p) {
    return JSON.stringify([
        norm(p?.content), p?.role ?? 'system',
        Number(p?.injection_position ?? 0), Number(p?.injection_depth ?? 4),
        Number(p?.injection_order ?? 100),
    ]);
}

const samePrompt = (a, b) => promptSig(a) === promptSig(b);

function promptsOf(preset) {
    return Array.isArray(preset?.prompts) ? preset.prompts.filter(p => p && p.identifier) : [];
}

function ordersOf(preset) {
    return Array.isArray(preset?.prompt_order) ? preset.prompt_order.filter(o => o && Array.isArray(o.order)) : [];
}

/** 找“全局”那份排序（character_id 100001），没有就用第一份 */
function globalOrder(preset) {
    const orders = ordersOf(preset);
    return (orders.find(o => Number(o.character_id) === GLOBAL_CHAR_ID) ?? orders[0])?.order ?? [];
}

function regexOf(preset) {
    const list = preset?.extensions?.regex_scripts;
    return Array.isArray(list) ? list.filter(Boolean) : [];
}

const regexSig = (r) => JSON.stringify([r?.findRegex ?? '', r?.replaceString ?? '']);

const nameKey = (n) => String(n ?? '').replace(/\s+/g, '').trim();

/** 内容相似度（字符二元组 Dice 系数，0~1）。只看前 4000 字，够判断了 */
function bigrams(text) {
    const t = text.slice(0, 4000);
    const set = new Set();
    for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
    return set;
}

function dice(a, b) {
    if (!a.size || !b.size) return 0;
    let hit = 0;
    const [small, big] = a.size < b.size ? [a, b] : [b, a];
    for (const x of small) if (big.has(x)) hit++;
    return (2 * hit) / (a.size + b.size);
}

export const SIMILAR_THRESHOLD = 0.85;
const SIMILAR_MIN_LEN = 50;

/**
 * 条目索引：按编号（identifier）→ 名字 → 内容相似度 依次找。
 * 有的作者更新时会重新生成编号、改名字前的表情，只有内容基本没变；
 * 重名的条目（如分隔线）不参与名字匹配，太短的条目不参与相似度匹配。
 */
function indexOf(preset) {
    const list = promptsOf(preset);
    const byId = new Map(list.map(p => [p.identifier, p]));
    const count = new Map();
    for (const p of list) {
        const k = nameKey(p.name);
        if (k) count.set(k, (count.get(k) ?? 0) + 1);
    }
    const byName = new Map(list.filter(p => count.get(nameKey(p.name)) === 1).map(p => [nameKey(p.name), p]));
    const candidates = list
        .filter(p => !BUILTIN_IDS.has(p.identifier))
        .map(p => ({ p, text: norm(p.content) }))
        .filter(x => x.text.length >= SIMILAR_MIN_LEN);
    const gramCache = new Map();
    const gramsOf = (x) => {
        if (!gramCache.has(x.p.identifier)) gramCache.set(x.p.identifier, bigrams(x.text));
        return gramCache.get(x.p.identifier);
    };
    const memo = new Map();
    const findSimilar = (p) => {
        const text = norm(p?.content);
        if (text.length < SIMILAR_MIN_LEN) return undefined;
        const g = bigrams(text);
        let best, bestScore = SIMILAR_THRESHOLD;
        for (const x of candidates) {
            const ratio = x.text.length / text.length;
            if (ratio < 0.6 || ratio > 1.65) continue;
            const score = dice(g, gramsOf(x));
            if (score >= bestScore) { best = x.p; bestScore = score; }
        }
        return best;
    };
    const find = (p) => {
        if (!p) return undefined;
        const hit = byId.get(p.identifier);
        if (hit) return hit;
        if (BUILTIN_IDS.has(p.identifier)) return undefined;
        const k = nameKey(p.name);
        const byN = k ? byName.get(k) : undefined;
        if (byN) return byN;
        const key = `${p.identifier}\u0000${p.name}`;
        if (!memo.has(key)) memo.set(key, findSimilar(p));
        return memo.get(key);
    };
    const allNames = new Set(list.map(p => nameKey(p.name)).filter(Boolean));
    return { byId, byName, find, hasName: (p) => allNames.has(nameKey(p?.name)) };
}

/**
 * 识别你在旧预设里加/改的东西。
 * @param {{mine: object, newer: object, base?: object|null}} input
 *   mine  = 你正在用的旧预设（加了自己的条目）
 *   newer = 作者发布的新版
 *   base  = 可选，没动过的旧版原件。提供后识别更准（三方对比）
 */
export function analyze({ mine, newer, base = null }) {
    const threeWay = !!base;
    const newIdx = indexOf(newer);
    const baseIdx = indexOf(base);
    const newContents = new Set(promptsOf(newer).map(p => norm(p.content)).filter(Boolean));
    const baseContents = new Set(promptsOf(base).map(p => norm(p.content)).filter(Boolean));
    const nameById = new Map(promptsOf(mine).map(p => [p.identifier, p.name || p.identifier]));

    // 你的排序里每个条目的开关状态和“前一个条目”
    const myOrder = globalOrder(mine);
    const orderInfo = new Map();
    myOrder.forEach((item, i) => {
        orderInfo.set(item.identifier, {
            enabled: !!item.enabled,
            prevName: i > 0 ? (nameById.get(myOrder[i - 1].identifier) ?? myOrder[i - 1].identifier) : null,
        });
    });

    const added = [];
    const modified = [];
    const skipped = [];

    for (const p of promptsOf(mine)) {
        const id = p.identifier;
        const c = norm(p.content);
        const inNew = newIdx.find(p);
        const inBase = base ? baseIdx.find(p) : undefined;
        const info = orderInfo.get(id) ?? { enabled: false, prevName: null, unlisted: true };
        const entry = {
            id,
            name: p.name || id,
            role: p.role || 'system',
            content: p.content ?? '',
            enabled: info.enabled,
            prevName: info.prevName,
            inOrder: orderInfo.has(id),
        };

        const isBuiltin = BUILTIN_IDS.has(id);
        let isUserEntry;
        if (threeWay) {
            isUserEntry = !isBuiltin && !inBase && !(c && baseContents.has(c));
        } else {
            isUserEntry = !isBuiltin && !inNew;
        }

        if (isUserEntry) {
            if (inNew) {
                const sameName = nameKey(inNew.name) === nameKey(p.name);
                skipped.push({ ...entry, reason: samePrompt(inNew, p)
                    ? '新版已经自带这一条'
                    : (sameName ? '新版里有同名条目（作者更新过内容）' : `新版里有内容几乎一样的「${inNew.name || inNew.identifier}」`) });
            } else if (c && newContents.has(c)) {
                skipped.push({ ...entry, reason: '新版里已有内容相同的条目' });
            } else if (newIdx.hasName(p)) {
                skipped.push({ ...entry, reason: '新版里有同名条目' });
            } else {
                added.push({ ...entry, status: 'new', checked: true,
                    note: threeWay ? '' : '没有原版对照：也可能是作者在新版删掉的条目，不需要就取消勾选' });
            }
            continue;
        }

        // 不是新加的：看看你有没有改过它
        if (threeWay) {
            if (inBase && !samePrompt(inBase, p)) {
                if (!inNew) {
                    added.push({ ...entry, status: 'new', checked: false,
                        note: '原版里有这条但内容不一样，新版里没有它' });
                } else if (!samePrompt(inNew, p)) {
                    const authorChanged = !samePrompt(inBase, inNew);
                    modified.push({ ...entry, authorChanged, checked: !authorChanged,
                        note: authorChanged ? '作者在新版也改了这条，勾选会覆盖作者的更新' : '' });
                }
            }
        } else if (inNew && !samePrompt(inNew, p) && (c || norm(inNew.content))) {
            modified.push({ ...entry, authorChanged: null, checked: false,
                note: '没有原版对照，分不清是你改的还是作者更新的。勾选会用你的版本' });
        }
    }

    // 预设绑定的正则
    const newRegex = regexOf(newer);
    const baseRegex = regexOf(base);
    const newRegexIds = new Set(newRegex.map(r => r.id).filter(Boolean));
    const newRegexSigs = new Set(newRegex.map(regexSig));
    const baseRegexIds = new Set(baseRegex.map(r => r.id).filter(Boolean));
    const baseRegexSigs = new Set(baseRegex.map(regexSig));
    const regex = [];
    regexOf(mine).forEach((r, index) => {
        const key = r.id || `#${index}`;
        const fromBase = threeWay && ((r.id && baseRegexIds.has(r.id)) || baseRegexSigs.has(regexSig(r)));
        const inNew = (r.id && newRegexIds.has(r.id)) || newRegexSigs.has(regexSig(r));
        if (fromBase || inNew) return;
        regex.push({ key, index, name: r.scriptName || '(未命名正则)', findRegex: r.findRegex ?? '', checked: true });
    });

    return { threeWay, added, modified, skipped, regex };
}

/**
 * 按勾选结果生成合并后的新预设（不会改动传入的对象）。
 * @param {{mine: object, newer: object}} input
 * @param {{added?: Iterable<string>, modified?: Iterable<string>, regex?: Iterable<string>}} selection 勾选的 id / key
 * @param {{keepSampling?: boolean, keepToggles?: boolean, uuid?: () => string}} [options]
 */
export function merge({ mine, newer }, selection, options = {}) {
    const result = clone(newer);
    const pick = (x) => new Set(x ?? []);
    const addedSel = pick(selection.added);
    const modSel = pick(selection.modified);
    const regexSel = pick(selection.regex);
    const uuid = options.uuid ?? (() => `pm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

    if (!Array.isArray(result.prompts)) result.prompts = [];
    const minePrompts = new Map(promptsOf(mine).map(p => [p.identifier, p]));
    const newIdx = indexOf(newer);

    // 1) 条目内容
    const toPlace = new Set();
    for (const id of [...addedSel, ...modSel]) {
        const src = minePrompts.get(id);
        if (!src) continue;
        const target = newIdx.find(src);
        const idx = target ? result.prompts.findIndex(p => p?.identifier === target.identifier) : -1;
        if (idx === -1) {
            result.prompts.push(clone(src));
            toPlace.add(id);
        } else {
            // 替换为你的版本，编号和位置沿用新版
            result.prompts[idx] = { ...clone(src), identifier: target.identifier };
        }
    }

    // 你的条目编号 → 新版里对应的编号（编号相同，或名字相同）
    const toResultId = (mineId) => {
        if (toPlace.has(mineId)) return mineId;
        const src = minePrompts.get(mineId) ?? { identifier: mineId };
        return newIdx.find(src)?.identifier;
    };

    // 2) 排序：每条放回你原来的位置——接在原来前一个条目后面
    const mineOrders = ordersOf(mine);
    // 同一个角色 id 的排序对应；新版的全局排序（100001）找不到对应时用你的全局排序
    const findMineOrder = (charId) => {
        const exact = mineOrders.find(o => Number(o.character_id) === Number(charId));
        if (exact) return exact.order;
        if (Number(charId) === GLOBAL_CHAR_ID) return globalOrder(mine);
        return null;
    };

    for (const target of ordersOf(result)) {
        const src = findMineOrder(target.character_id);
        if (!src) continue;
        const order = target.order;
        if (options.keepToggles) {
            const mineEnabled = new Map();
            for (const x of src) {
                const rid = toResultId(x.identifier);
                if (rid) mineEnabled.set(rid, !!x.enabled);
            }
            for (const x of order) {
                if (mineEnabled.has(x.identifier)) x.enabled = mineEnabled.get(x.identifier);
            }
        }
        const posOf = (mineId) => {
            const rid = toResultId(mineId);
            return rid ? order.findIndex(x => x.identifier === rid) : -1;
        };
        src.forEach((item, i) => {
            if (!toPlace.has(item.identifier) || order.some(x => x.identifier === item.identifier)) return;
            const newItem = { identifier: item.identifier, enabled: !!item.enabled };
            // 从近到远找原来的邻居：前一个、后一个、前两个、后两个……
            for (let d = 1; d < src.length; d++) {
                if (i - d >= 0) {
                    const at = posOf(src[i - d].identifier);
                    if (at !== -1) { order.splice(at + 1, 0, newItem); return; }
                }
                if (i + d < src.length) {
                    const at = posOf(src[i + d].identifier);
                    if (at !== -1) { order.splice(at, 0, newItem); return; }
                }
            }
            order.push(newItem);
        });
    }

    // 3) 预设绑定的正则
    const mineRegex = regexOf(mine);
    if (regexSel.size) {
        result.extensions = (result.extensions && typeof result.extensions === 'object') ? result.extensions : {};
        const list = Array.isArray(result.extensions.regex_scripts) ? result.extensions.regex_scripts : [];
        const ids = new Set(list.map(r => r.id));
        mineRegex.forEach((r, index) => {
            const key = r.id || `#${index}`;
            if (!regexSel.has(key)) return;
            const copy = clone(r);
            if (!copy.id || ids.has(copy.id)) copy.id = uuid();
            ids.add(copy.id);
            list.push(copy);
        });
        result.extensions.regex_scripts = list;
    }

    // 4) 采样参数
    if (options.keepSampling) {
        for (const k of SAMPLING_KEYS) {
            if (mine && Object.prototype.hasOwnProperty.call(mine, k)) result[k] = clone(mine[k]);
        }
    }

    return result;
}
