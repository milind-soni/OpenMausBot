/** The words and lengths the local turn heuristics read, for English and for Chinese, Japanese and Korean.
 * CJK text has no spaces, so `\b` never falls between its words: those lists match as substrings. */

const DEEP_LATIN = /\b(debug(?:s|ged|ging)?|research(?:es|ed|ing)?|security|migrat(?:e[sd]?|ing|ions?)|prove[sd]?|proving|audit(?:s|ed|ing)?|architect(?:s|ure[sd]?|ural)?|root.?cause[sd]?|refactor(?:s|ed|ing)?)\b/i;
// Narrow on purpose: 迁移, 安全 and 证明 alone are everyday words (在职证明, 注意安全), and 研究生 is a student.
const DEEP_CJK = /调试|調試|重构|重構|排查|架构|架構|审计|審計|调研|調研|研究(?![生所竟])|根因|根本原因|安全漏洞|安全审查|安全審查|(?:数据|数据库|系统|服务)迁移|(?:資料|資料庫|系統|服務)遷移|迁移方案|遷移方案|请证明|請證明|证明一下|證明一下|デバッグ|リファクタ|アーキテクチャ|脆弱性|監査|디버그|디버깅|리팩터|리팩토링|아키텍처|취약점/;

const ACTION_CJK = /写|寫|修复|修復|修改|创建|創建|生成|部署|安装|安裝|运行|運行|测试|測試|搜索|搜尋|查找|查一下|打开|打開|编辑|編輯|更新|删除|刪除|移除|重命名|分析|审查|審查|比较|比較|对比|對比|总结|總結|翻译|翻譯|起草|发送|發送|发给|發給|安排|预订|預訂|下载|下載|上传|上傳|提交|合并|合併|规划|規劃|设计|設計|计算|計算|转换|轉換|实现|實現|开发|開發|整理|迁移|遷移|(?:发|發)(?:个|個|一?封)?(?:邮件|郵件|消息|訊息)|(?:帮我|幫我)(?:订|訂|查|改|算)|(?:订|訂)(?:机票|機票|酒店|餐厅|餐廳|座位)|改一下|(?<!打)算一下|提醒我|書いて|作って|直して|修正|調べ|検索|削除|送って|翻訳|要約|작성|만들어|고쳐|수정|검색|삭제|보내|번역|요약/;

const CONTINUE_CJK = /^(?:请|請)?(?:继续(?!教育)|繼續(?!教育)|接着做|接著做|开始吧|開始吧|做吧|好的?[，,]?\s*(?:做|开始|開始)|重试|重試|再试|再試|続けて|계속)/;
// A bare yes counts only as the whole message, as "ok" and "sure" do in English.
const YES_CJK = /^(?:好(?:的|啊|吧)?|可以|行|嗯+|是的|没问题|沒問題|はい|네)[\s!！。.~～]*$/;
const ACK_CJK = /^(谢谢你?|謝謝你?|多谢|多謝|感谢|感謝|收到|明白了|好棒|ありがとう(?:ございます)?|감사합니다|고마워요?)[\s!！。.~～]*$/;

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

export const isDeepAsk = (text: string): boolean => DEEP_LATIN.test(text) || DEEP_CJK.test(text);
export const hasCjkAction = (text: string): boolean => ACTION_CJK.test(text) || DEEP_CJK.test(text);
export const isCjkContinue = (text: string): boolean => CONTINUE_CJK.test(text) || YES_CJK.test(text);
export const isCjkAck = (text: string): boolean => ACK_CJK.test(text);

/** Length in Latin-letter terms. A CJK character says about as much as two or more, so it counts twice. */
export const weightedLength = (text: string): number => text.length + (text.match(CJK_CHAR)?.length ?? 0);
