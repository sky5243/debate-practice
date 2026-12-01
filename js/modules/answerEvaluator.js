import { evaluateExampleWithKB, classificationFromCategory, KB_UNCLASSIFIABLE } from '../data/sautrantikaKB.js';
import { EVALUATE_URL } from './backendConfig.js';

// 使用者等待 AI 的上限：超過就提示 AI 忙碌（不計為答錯），但背景繼續等候並記下結果
const AI_WAIT_MS = 3000;
// 背景請求的最長保留時間（避免連線永遠掛著）
const AI_BACKGROUND_TIMEOUT_MS = 60000;

const AI_QUOTA_MESSAGE = "AI 使用量暫時達上限，請稍候約一分鐘再送出";
const AI_BUSY_MESSAGE = "AI 目前忙碌，建議改舉法相表上的例子，再試一次";
const AI_OFFLINE_MESSAGE = "暫時無法連線到 AI 服務，建議改舉法相表上的例子，再試一次";

// ===== 表外名詞的 AI 歸類快取：記憶體 + 瀏覽器 localStorage（同一台裝置永久記住）=====
const CATEGORY_STORAGE_KEY = "aiCategoryCache_v1";
const aiCategoryCache = new Map();
const pendingClassify = new Map(); // 進行中的歸類請求（逾時後仍在背景等候）

function loadCategoryCache() {
    try {
        if (typeof localStorage === "undefined") return;
        const saved = JSON.parse(localStorage.getItem(CATEGORY_STORAGE_KEY) || "{}");
        for (const [noun, value] of Object.entries(saved)) {
            if (value && typeof value.category === "string") aiCategoryCache.set(noun, value);
        }
    } catch { /* 無法讀取時只用記憶體快取 */ }
}

function saveCategory(noun, value) {
    aiCategoryCache.set(noun, value);
    try {
        if (typeof localStorage === "undefined") return;
        localStorage.setItem(CATEGORY_STORAGE_KEY, JSON.stringify(Object.fromEntries(aiCategoryCache)));
    } catch { /* 儲存失敗不影響判定 */ }
}

loadCategoryCache();

/**
 * 呼叫後端 AI 評估端點（含逾時）
 * @returns {Promise<{ok: true, data: object} | {ok: false, reason: "timeout"|"http"|"network", status?: number, detail?: string}>}
 */
async function postToEvaluator(payload, timeoutMs = AI_BACKGROUND_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(EVALUATE_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: controller.signal
        });

        if (!response.ok) {
            const detail = await response.text().catch(() => "");
            console.error(`❌ [AI 評估端點錯誤] HTTP ${response.status}:`, detail);
            return { ok: false, reason: "http", status: response.status, detail };
        }

        const data = await response.json();
        return { ok: true, data };
    } catch (e) {
        if (e.name === "AbortError") {
            console.error(`⏱️ [AI 評估逾時] 超過 ${timeoutMs / 1000} 秒未回應:`, EVALUATE_URL);
            return { ok: false, reason: "timeout" };
        }
        console.error("❌ [AI 評估連線失敗]:", e);
        return { ok: false, reason: "network", detail: e.message };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 取得表外名詞的 AI 歸類：先查快取；沒有就送出請求，最多讓使用者等 AI_WAIT_MS。
 * 逾時後請求仍在背景進行，回來的結果會存入快取，使用者「再試一次」時即可立即判定。
 * @returns {Promise<{ok: true, value: {category, reason}} | {ok: false, reason: "busy"|"quota"|"offline"}>}
 */
async function getAiCategory(noun, onAiCall) {
    const cached = aiCategoryCache.get(noun);
    if (cached) {
        console.log(`📦 [使用快取的 AI 歸類]: ${noun} → ${cached.category}`);
        return { ok: true, value: cached };
    }

    let request = pendingClassify.get(noun);
    if (!request) {
        console.log(`🤖 [調用後端 AI 歸類表外事例]: ${noun}`);
        if (onAiCall) onAiCall();
        request = postToEvaluator({ noun, evalGoal: "classify" }).then((res) => {
            if (res.ok && res.data && typeof res.data.category === "string") {
                const value = { category: res.data.category, reason: res.data.reason || "" };
                saveCategory(noun, value);
                console.log(`💾 [AI 歸類已記住]: ${noun} → ${value.category}`);
                return { ok: true, value };
            }
            if (isQuotaExceeded(res)) return { ok: false, reason: "quota" };
            return { ok: false, reason: res.reason === "timeout" ? "busy" : "offline" };
        }).finally(() => pendingClassify.delete(noun));
        pendingClassify.set(noun, request);
    } else {
        console.log(`⏳ [歸類請求仍在背景進行]: ${noun}`);
        if (onAiCall) onAiCall();
    }

    let timer = null;
    const waitLimit = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, reason: "busy" }), AI_WAIT_MS);
    });
    try {
        return await Promise.race([request, waitLimit]);
    } finally {
        clearTimeout(timer);
    }
}

// 429：使用量達上限，屬於「稍後重送即可」的情況
function isQuotaExceeded(result) {
    return !result.ok && result.reason === "http" && result.status === 429;
}

// AI 無法及時判定時，給使用者的「不計為答錯」訊息
function aiUnavailableMessage(reason) {
    if (reason === "quota") return AI_QUOTA_MESSAGE;
    if (reason === "offline") return AI_OFFLINE_MESSAGE;
    return AI_BUSY_MESSAGE;
}

export class AnswerEvaluator {
    // 💡 建立 OpenCC 轉換器快取（單例模式，確保只初始化一次以節省效能）
    static _converter = null;

    /**
     * 呼叫外部 OpenCC 庫將簡體字轉為繁體字
     */
    static convertToTraditional(text) {
        if (!text) return "";
        
        if (!this._converter) {
            if (typeof OpenCC !== 'undefined') {
                this._converter = OpenCC.Converter({ from: 'cn', to: 'tw' });
            } else {
                return text; 
            }
        }
        return this._converter(text);
    }

    /**
     * 語音辨識近音字與句型自動校正邏輯
     * @param {string} text 原始輸入文字
     * @returns {string} 校正後的標準化文字
     */
    static normalizeSTTText(text) {
        if (!text) return "";
        let cleanText = text.trim();

        // 1. 常用句型與關鍵專有名詞 (採用字符集組合 Regex 歸納)
        const regexRules = [
            // 核心句型與連接詞
            { pattern: /[的得]+[話畫]?[不步][遍便變片邊騙]+/g, replace: "的話不遍" },
            { pattern: /[的得]+[話畫]?[遍便變片邊騙]+/g, replace: "的話遍" },
            { pattern: /[所鎖索][作做座著]/g, replace: "所作" },
            { pattern: /[合可和][一以衣][顧故]/g, replace: "何以故" },
            { pattern: /[不步][是適市視]/g, replace: "不是" },

            // 核心法相
            { pattern: /[五吾舞]常|無場/g, replace: "無常" },
            { pattern: /[誠承乘]實|誠石/g, replace: "成實" },
            { pattern: /[變便扁騙]智|變質/g, replace: "遍智" },
            { pattern: /[鎖索]知|所[支隻]/g, replace: "所知" },
            { pattern: /[決爵絕]知|覺之/g, replace: "覺知" },
            { pattern: /[名鳴]了|[名明]聊|明瞭/g, replace: "明了" },
            { pattern: /[設瑟]法|色[發罰髮]/g, replace: "色法" },
            { pattern: /[時史石十]事|實是|44|14/g, replace: "實事" },
            { pattern: /霧質|物資/g, replace: "物質" },
            { pattern: /[新心][事視適市室式]/g, replace: "心識" },
            // 「心識」常被聽成「心是」：只在明確句型中校正，避免誤改「心是無常」等一般句子
            { pattern: /心是有法/g, replace: "心識有法" },
            { pattern: /心是(?=不?是)/g, replace: "心識" },
            { pattern: /[場唱]法|長[法髮]/g, replace: "常法" },
            { pattern: /[吾五]我|無窩/g, replace: "無我" },
            { pattern: /[所鎖][真爭正諍證診針][是事式氏]/g, replace: "所諍事" },
            { pattern: /[所鎖][先前銓現線顯]法/g, replace: "所顯法" },
            { pattern: /[成程誠陳呈]許/g, replace: "承許" },

            // 補特伽羅 (全方位近音字攔截)
            { pattern: /[補普不布步部][特得德][伽迦茄家加甲][羅落螺了樂]|普特伽羅|布特伽羅|不特伽羅|補特加羅|不得加羅|不得加了|不得家了|不特家了/g, replace: "補特伽羅" },
            { pattern: /心不相應[刑形型]法/g, replace: "心不相應行法" },

            // 格式與關係用語
            { pattern: /[照舟州週周][遍變片]/g, replace: "周遍" },
            { pattern: /無法[按昂]立/g, replace: "無法安立" },
            { pattern: /[抖豆]有/g, replace: "都有" },
            { pattern: /不[騙變便片]/g, replace: "不遍" },
            { pattern: /因不[成誠承][立歷力]/g, replace: "因不成立" },
            { pattern: /因[不步][成誠承]/g, replace: "因不成" },

            // 舉例名詞
            { pattern: /形[狀狀壯]|型[狀狀壯]/g, replace: "形狀" },
            { pattern: /[雙生聲深]音|聲陰/g, replace: "聲音" },
            { pattern: /[平坪屏]子|瓶自/g, replace: "瓶子" },
            { pattern: /[朱住祝]子|住址/g, replace: "柱子" },
            { pattern: /[許續]空/g, replace: "虛空" },
            { pattern: /自[動費]筆/g, replace: "自動筆" },
            { pattern: /兔[子仔]?腳/g, replace: "兔子角" }
        ];

        for (const rule of regexRules) {
            cleanText = cleanText.replace(rule.pattern, rule.replace);
        }
    
        return cleanText;
    }

    /**
     * 第一階段：傳統字串/規則比對 (包含多立宗無序比對、留空/無法安立支援等)
     */
    static checkAnswer(userAns, stdAns) {
        if (Array.isArray(stdAns)) {
            return stdAns.some(ans => this.checkAnswer(userAns, ans));
        }
        const safeStd = String(stdAns ?? "").trim();
        let rawVal = String(userAns ?? "").trim().toLowerCase();
        let rawStd = safeStd.toLowerCase();

        rawVal = this.convertToTraditional(rawVal);
        rawStd = this.convertToTraditional(rawStd);

        // 💡 同義答案：「因不成」與「因不成立」視為相同（雙方統一成「因不成立」再比對）
        const unifySynonyms = (str) => str.replace(/因不成(?!立)/g, "因不成立");
        rawVal = unifySynonyms(rawVal);
        rawStd = unifySynonyms(rawStd);

        // 終極字串淨化函式（清除所有空格與標點符號）
        const stripSymbols = (str) => {
            if (!str) return "";
            return str
                .toString()
                .replace(/[\s\t\n\r\u00A0\u200B\uFEFF,，、。！？；：;:~～]/g, "")
                .trim();
        };

        const cleanVal = stripSymbols(rawVal);
        const cleanStd = stripSymbols(rawStd);

        let isMatch = false;

        // 1. 空字串判定（嚴格規定：僅能送出空白或「無法安立」，不可回答「因不成」或「因不成立」）
        if (rawStd === "") {
            const checkVal = rawVal.replace(/^應該/, '').trim();
            const validEmptyAnswers = [
                "", "無法安立", "不可安立", "應該無法安立", "應該沒有", "沒有安立"
            ];
            isMatch = validEmptyAnswers.includes(rawVal) || validEmptyAnswers.includes(checkVal);
        } 
        // 2. 對/錯判斷
        else if (rawStd === "對" || rawStd === "錯") {
            const trueSynonyms = ["對", "o", "圈", "正確", "是", "對的", "正確的"];
            const falseSynonyms = ["錯", "x", "叉", "叉叉", "錯誤", "不對", "錯的", "錯誤的"];
            isMatch = rawStd === "對" ? trueSynonyms.includes(rawVal) : falseSynonyms.includes(rawVal);
        } 
        // 3. 多立宗比對（當標準答案包含分號「；」時，順序不拘，只要把全部立宗講出來即可）
        // 允許練習者連著唸無空格、包含口語連接詞、語助詞（如「嗯」）、或思考過程（如「論式的宗是」、「諍因結合的宗是」、「不遍的立宗是」）
        else if (rawStd.includes("；") || rawStd.includes(";")) {
            const stdTheses = rawStd.split(/[；;]/).map(s => stripSymbols(s)).filter(s => s.length > 0);
            
            let userRemaining = stripSymbols(rawVal);

            // 由長到短排序標準子立宗，避免短項貪婪消除
            const sortedTheses = [...stdTheses].sort((a, b) => b.length - a.length);
            let allThesesFound = true;

            for (const thesis of sortedTheses) {
                const idx = userRemaining.indexOf(thesis);
                if (idx !== -1) {
                    // 消除已講出的一宗
                    userRemaining = userRemaining.slice(0, idx) + userRemaining.slice(idx + thesis.length);
                } else {
                    allThesesFound = false;
                    break;
                }
            }

            // 只要練習者把全部的立宗都講出來（allThesesFound === true），即判定答對！
            if (allThesesFound) {
                isMatch = true;
            }
        }
        // 4. 一般完全比對 / 淨化後比對
        else if (rawVal === rawStd || cleanVal === cleanStd) {
            isMatch = true;
        } 
        // 5. 單元 A 比對
        else if (rawStd.includes("所諍事") || rawStd.includes("所顯法") || rawStd.includes("因")) {
            const cleanUnitA = (str) => str.replace(/[與和及、，,\s]/g, "");
            if (cleanUnitA(rawVal) === cleanUnitA(rawStd)) isMatch = true;
        } 
        // 6. 數字比對
        else if (/^\d+$/.test(rawStd)) {
            let normalized = rawVal.replace(/一/g, '1').replace(/二|兩|雙/g, '2').replace(/三/g, '3').replace(/四/g, '4').replace(/五/g, '5');
            const foundDigits = normalized.match(/\d+/g);
            if (foundDigits && foundDigits.includes(rawStd)) isMatch = true;
        }

        if (!isMatch) {
            console.group("❌ [AnswerEvaluator 除錯分析]");
            console.log("【使用者輸入原始值】:", JSON.stringify(userAns));
            console.log("【標準答案原始值】:", JSON.stringify(stdAns));
            console.log("【淨化後使用者輸入】:", JSON.stringify(cleanVal));
            console.log("【淨化後標準答案】:", JSON.stringify(cleanStd));
            console.groupEnd();
        }

        return isMatch;
    }
    
    /**
     * 第二階段：動態判定 (專門處理舉例與立宗)
     * - 優先查驗本地經部宗法相邊界資料庫 (Sautrantika KB)，毫秒級判定，節省 API 額度
     * - 遇生僻詞彙再安全調用後端代理伺服器 AI 端點
     * @param {string} userAns 使用者輸入
     * @param {object} logicParams 題目邏輯條件
     * @param {string} evalGoal "example" 或是 "thesis"
     * @param {string} previousExample 當 evalGoal 是 thesis 時帶入前一題提取出的事例名詞
     * @param {object} hooks { onAiCall: () => void } 真正要呼叫後端 AI 前觸發（用來更新畫面提示）
     * @returns 結果物件含 source："local"（本地法相表 / 字串比對）或 "ai"（後端 AI 判定）
     */
    static async evaluateWithAI(userAns, logicParams, evalGoal, previousExample = "", hooks = {}) {
        const notifyAiCall = () => { try { if (hooks.onAiCall) hooks.onAiCall(); } catch { /* ignore */ } };
        const cleanUserAns = this.normalizeSTTText(this.convertToTraditional(userAns));
        // 後端網址由 backendConfig.js 自動判斷（localhost 開啟時連本機後端）

        if (evalGoal === "example") {
            // 💡 規則 1：必須依格式回答「某某有法」（例如：「瓶子有法」、「形狀有法」）
            const match = cleanUserAns.match(/^(.+?)\s*(?:有法)$/);
            if (!match) {
                return {
                    isCorrect: false,
                    extractedExample: "",
                    source: "local",
                    feedback: "格式錯誤：依規定必須回答「某某有法」（例如：「瓶子有法」）！"
                };
            }

            const rawNoun = match[1].trim();

            // 💡 規則 2：優先透過本地經部宗法相表資料庫進行判定
            const localResult = evaluateExampleWithKB(rawNoun, logicParams, logicParams.subject);
            if (localResult.matched) {
                return {
                    isCorrect: localResult.isCorrect,
                    extractedExample: rawNoun,
                    source: "local",
                    feedback: localResult.feedback
                };
            }

            // 💡 規則 3：表外名詞 → 請 AI 只做「歸類」，再用同一套本地法相表規則判定對錯
            //    最多等 3 秒；逾時 / 連線失敗 / 使用量上限皆「不計為答錯」，停在本題讓使用者再試一次
            const cls = await getAiCategory(rawNoun, notifyAiCall);
            if (!cls.ok) {
                return {
                    isCorrect: false,
                    retryable: true,
                    extractedExample: "",
                    source: "ai",
                    feedback: aiUnavailableMessage(cls.reason)
                };
            }
            const cached = cls.value;
            const reasonText = cached.reason ? `（${cached.reason}）` : "";

            if (cached.category === KB_UNCLASSIFIABLE) {
                // 無法明確歸類：不判對錯，停在本題讓使用者改舉其他事例
                return {
                    isCorrect: false,
                    retryable: true,
                    extractedExample: "",
                    source: "ai",
                    feedback: `「${rawNoun}」無法明確歸入法相表的類別${reasonText}，建議改舉其他事例。`
                };
            }

            const aiClassification = classificationFromCategory(rawNoun, cached.category);
            const ruleResult = aiClassification
                ? evaluateExampleWithKB(rawNoun, logicParams, logicParams.subject, aiClassification)
                : { matched: false };
            if (ruleResult.matched) {
                return {
                    isCorrect: ruleResult.isCorrect,
                    extractedExample: rawNoun,
                    source: "ai",
                    feedback: `AI 歸類：${rawNoun} → ${cached.category}${reasonText}；依法相表規則判定：${ruleResult.feedback}`
                };
            }

            // 備援：本題沒有對應的本地規則時（目前 K1、K2 無此情況），才請 AI 逐一查核命題，同樣最多等 3 秒
            console.log(`🤖 [本題無本地規則，改請 AI 查核命題]: ${rawNoun}`);
            notifyAiCall();
            const aiRes = await postToEvaluator({ noun: rawNoun, logicParams, evalGoal: "example" }, AI_WAIT_MS);
            if (aiRes.ok) {
                const data = aiRes.data;
                return {
                    isCorrect: !!data.isCorrect,
                    extractedExample: rawNoun,
                    source: "ai",
                    feedback: data.feedback || (data.isCorrect ? "AI 判定正確！" : "AI 判定不符合要求。")
                };
            }
            return {
                isCorrect: false,
                retryable: true,
                extractedExample: "",
                source: "ai",
                feedback: aiUnavailableMessage(isQuotaExceeded(aiRes) ? "quota" : (aiRes.reason === "timeout" ? "busy" : "offline"))
            };
        } 
        else if (evalGoal === "thesis") {
            // 建立標準立宗：將 {E} 替換為 Q2 使用者舉的例子
            let templates = [];
            if (logicParams.thesisTemplate) {
                templates = logicParams.thesisTemplate.map(t => t.replace(/\{E\}/g, previousExample));
            } else {
                templates = [
                    `${previousExample}不是${logicParams.P}`,
                    `是${logicParams.R}的話不遍是${logicParams.P}`
                ];
            }

            const expectedTheses = templates.join("；");

            // 💡 Q3 只用本地比對：把例子正確套入全部立宗即算對（順序不拘），不再呼叫 AI
            const isMatch = this.checkAnswer(cleanUserAns, expectedTheses);
            return {
                isCorrect: isMatch,
                expectedTheses,
                source: "local",
                feedback: isMatch ? "立宗正確！" : `立宗不符，標準立宗應為：「${expectedTheses}」（順序不拘）`
            };
        }

        return { isCorrect: false, source: "local", feedback: "未知的評估模式" };
    }
}
