import { blankCode } from "../../shared/skill-command.ts";

const QUOTED_TEXT = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu;
const CHINESE_WAIT = /(?:确认|確認|授权|授權|批准|同意|许可|許可)之?[后後]|(?:等(?:待)?|待)[你您]|(?:需要|请|請|须|須)[你您]先?(?:确认|確認|授权|授權|批准|同意)/u;

const VERB = "打[开開]|開啟|核查|[检檢]查|查[询詢看找]?|[读讀]取|核[对對实實]|[确確]認|确认|[执執]行|[运運]行|[创創]建|新建|生成|整理|保存|[写寫][入明]?|搜[索尋]|[获獲]取|[调調]用|[处處]理|[制製]作|建立|更新|拉取|同步|导出|匯出|汇总|彙總|[发發]送|分析|瀏覽|浏览|访问|添加|列出|挑选|選擇|选择|对比|比較|评估|排查|诊断|部署|安装|配置|测试|验证|备份|恢复|抓取|收集|統計|统计|記錄|记录|提交|邀請|邀请|翻譯|翻译|總結|总结|提煉|提炼|录制|剪辑|发布|下载|上传";

/** A plan may address the person first ("小克，我先核对现有成员…") and says who does it or when ("我…", "这次…", "接下来…"). */
const VOCATIVE = "(?:[^\\s，,。！？?：:]{1,6}[，,：:]\\s*)?";
const SPEAKER = "(?:我|我们|我們|让我|讓我)";
const PLAN_LEAD = new RegExp(`^${VOCATIVE}(?:(?:接下[来來]|下一步|這次|这次|這輪|这轮)(?:[，,]?\\s*${SPEAKER})?|(?:然后|稍后|稍後|马上|馬上|这就|今天|现在|現在|先|再)[，,]?\\s*${SPEAKER}|${SPEAKER})`, "u");
const PLAN_ACTION = new RegExp(`^[^。！？?\\n]{0,60}?(${VERB})`, "u");
const EXPLAINING = /(?:如何|怎麼|怎么|怎样|怎樣)/u;
const CONDITIONAL = /(?:如果|假如|要是|若是|只要|一旦)/u;
const NARRATIVE = /(?:的过程中|的過程|的时候|的時候|期间|期間|以后|以後|之后|之後|时，|時，)/u;
const COMPLETED_BEFORE = /(?:已经|已經|已|刚刚|剛剛|刚|刚才|剛才)\s*$/u;
const COMPLETED_AFTER = /^[了过過完到出]/u;
const RECOMMENDING = /(?:建议|建議|推荐|推薦|认为|認為|觉得|覺得|主张|主張|最好|不如|应该|應該)[^。！？?，、]{0,6}?$/u;
const REPORTS_DONE = /已(?!有)|完成|完毕|完畢|了[。！]?$/u;

function promisesAction(sentence: string): boolean {
  if (sentence.length < 8 || sentence.length > 220 || NARRATIVE.test(sentence) || CONDITIONAL.test(sentence)) return false;
  const lead = PLAN_LEAD.exec(sentence);
  if (!lead) return false;
  const promise = sentence.slice(lead[0].length);
  if (!promise || EXPLAINING.test(promise)) return false;
  const verb = PLAN_ACTION.exec(promise);
  if (!verb) return false;
  // Only the words right before or after the verb say it already happened: "读取到" is done, while "读取已保存的配置" is not.
  const before = promise.slice(0, verb[0].length - verb[1].length);
  if (COMPLETED_BEFORE.test(before) || RECOMMENDING.test(before)) return false;
  return !COMPLETED_AFTER.test(promise.slice(verb[0].length));
}

/** The plan is the last sentence, or the one before it when the reply closes on a short aside that reports nothing done:
 * "…把它们拉进同一个群。已有的视频流会优先复用。" */
function endsWithPlan(unquoted: string): boolean {
  const [last, previous] = unquoted.split(/(?<=[。！])/u).map((part) => part.trim()).filter(Boolean).slice(-2).reverse();
  if (!last) return false;
  return promisesAction(last) || (previous !== undefined && !REPORTS_DONE.test(last) && promisesAction(previous));
}

function announcesChineseAction(prose: string): boolean {
  const paragraph = prose.trim().split(/\n\s*\n/).at(-1)!.trim();
  if (paragraph.length > 400) return false;
  if (/^\s*>/mu.test(paragraph)) return false;
  const unquoted = paragraph.replace(/\s*\n\s*/gu, "").replace(QUOTED_TEXT, "…");
  const tail = unquoted.replace(/[。！]+$/u, "").split(/[。！]/u).at(-1)!.trim();
  const opening = /^(?:(?:好的|收到)[，,。]\s*)?(?:(?:接下[来來]|下一步)[，,]?\s*)?(?:我(?:[会會将將]|先|去|[现現]在|[马馬]上|立刻|切(?:[换換])?到[^，,。！？\n]{1,40}[，,]\s*先)|[让讓]我)(?:[会會将將]|先|立即|直接|就|去|[来來]|[开開]始){0,3}\s*/u.exec(tail);
  if (!opening) return endsWithPlan(unquoted);
  const action = tail.slice(opening[0].length).replace(/^按[^，,。！？\n]{1,80}[，,]\s*/u, "");
  if (/^[确確][认認]\s*[:：].*(?:已|完毕|完畢|无需|無需)/u.test(action)) return false;
  const match = /^(?:在[^。！？?，、\n]{1,40}?(?:里|裡|中|上))?(?:打[开開]|開啟|[读讀]取|查[询詢看找]|看看|[确確][认認]|[检檢]查|[执執]行|[运運]行|[创創]建|生成|整理|保存|[写寫]入|搜[索尋]|[获獲]取|[调調]用|[处處]理|核[对對实實]|[制製]作|建立|更新|拉取|同步|导出|匯出|汇总|彙總|[发發]送|把[^。！？?\n]{1,160}?(?:放[到进進入]|做成|整理|清[点點]|保存|[写寫]入|[制製]作|生成|汇总|彙總))/u.exec(action);
  return Boolean(match && !/^[了过過完]/u.test(action.slice(match[0].length))) || endsWithPlan(unquoted);
}

const ACTION_VERBS = "execute|send|type|press|launch|open|check|inspect|read|fetch|run|create|write|verify|pull|look|search|navigate|load";
const ANNOUNCING_SENTENCE = new RegExp(`^(?:now,?\\s+)?(?:let me|i['\\u2019]ll|i will|i(?:['\\u2019]m| am) going to)\\s+(?:now\\s+)?(?:${ACTION_VERBS})\\b`, "i");

const WAITS_FOR_USER = /\b(?:after|once|when|if|until|before)\s+you\b|\bwait(?:ing)?\s+for\s+you\b/i;

function endsWithAnnouncingSentence(reply: string): boolean {
  const sentences = blankCode(reply).trim().split(/(?<=[.!])\s+/);
  if (sentences.length < 2) return false;
  const last = sentences.at(-1)!.replace(/^[*_]+/, "");
  return ANNOUNCING_SENTENCE.test(last) && !WAITS_FOR_USER.test(last);
}

export function shouldNudge(policy: boolean | ((reply: string, guidance?: string) => boolean) | undefined, reply: string, guidance?: string): boolean {
  return typeof policy === "function" ? policy(reply, guidance) : !!policy && announcesAction(reply);
}

export function announcesAction(text: string): boolean {
  const reply = text.trim().replace(/’/g, "'");
  if (!reply || reply.length > 4_000 || reply.includes("?")) return false;
  if (/[？\p{Script=Han}]/u.test(reply)) {
    const prose = blankCode(text);
    if (prose.includes("？") || CHINESE_WAIT.test(prose.replace(QUOTED_TEXT, "…"))) return false;
    if (announcesChineseAction(prose)) return true;
  }
  if (reply.length > 400) {
    const tail = reply.split(/\n\s*\n/).at(-1)!.trim();
    return tail.length <= 400 && /^(?:let me|i['\u2019]ll|i will|i(?:['\u2019]m| am) going to)\s+(?:now\s+)?(?:execute|send|type|press|launch|open|check|inspect|read|fetch|run|create|write|verify)\b/i.test(tail);
  }
  return /(?:[:\u2014\u2013]|\.\.\.|\u2026)$/.test(reply) || endsWithAnnouncingSentence(reply) ||
    /^(?:checking|let me(?! know\b)|i'll|i will|i'm going to|i am going to|opening|pulling|looking|searching|navigating|reading|fetching|loading|now (?:i'll|let me|opening|checking|pulling|reading))\b/i.test(reply) ||
    /^i(?:['\u2019]m| am)\b[^.!?\n]*\band (?:i )?will\s+(?:launch|open|check|pull|look|search|navigate|read|fetch|load|run|inspect)\b/i.test(reply);
}
