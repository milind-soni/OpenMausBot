import type { AskQuestion } from "../../shared/ask-question";
import { holdsCredential } from "../../shared/redact";
import type { Message } from "@/state/store";

const ASKS_A_SECRET = new RegExp([
  "passw(?:or[dt]|d)", "pass ?(?:code|phrase|key)s?", "secret(?!ar)", "credential", "(?:api|access|private|secret|recovery)[-_ ]?keys?(?![a-z])", "(?:product|activation|serial|licen[cs]e)[-_ ]?(?:keys?|codes?|numbers?)(?![a-z])", "(?:api|access|auth\\w*|bearer|refresh|bot|session)[-_ ]tokens?",
  "\\b(?:2fa|otp|totp|cvv|cvc|pins?|ssn|cpf)\\b", "two[- ]factor", "card (?:number|details)",
  "(?:one[- ]time|verification|security|sign[- ]?in|log[- ]?in|auth\\w*|confirmation|recovery|backup|pairing|sms|digit)[- ]codes?", "codes? (?:\\S+ ){0,3}(?:sent|texted|e-?mailed)\\b", "codes? from (?:your |the )?(?:phone|sms|text|e-?mail|authenticator)",
  "(?:seed|recovery|backup|wallet|restore)[- ](?:\\w+[- ])?(?:phrases?|words?|word ?lists?)\\b", "(?:12|24|twelve|twenty[- ]four)[- ]words?\\b", "mn[eé]m[oó]ni", "social security",
  "(?:seed|wiederherstellungs)[- ]?(?:phrase|wörter)", "frase (?:de |di )?(?:recuperación|recuperação|recupero|semilla|semente|seed)", "phrase (?:de )?(?:récupération|secrète)", "herstel(?:zin|woorden)", "fraz\\S* (?:odzyskiwania|seed)",
  "kurtarma (?:ifade|kelime)", "cụm từ (?:khôi phục|hạt giống)", "frasa (?:pemulihan|benih|seed)", "фраз\\S* (?:восстановления|відновлення)", "(?:сид|seed)[- ]?фраз", "мнемон", "助记词", "助記詞", "(?:リカバリー|シード|復元)・?フレーズ", "ニーモニック",
  "(?:복구|시드) ?(?:구문|문구)", "니모닉", "عبارة (?:ال)?(?:استرداد|استعادة)", "(?:रिकवरी|सीड) ?(?:फ़्रेज़|फ्रेज)", "วลี(?:กู้คืน|ช่วยจำ)",
  "sozialversicherungsnummer", "seguridad social", "sécurité sociale", "codice fiscale", "身份证", "身分證", "マイナンバー", "주민등록번호",
  "kartennummer", "numéro de (?:la |ta |votre )?carte", "numero (?:della |di )?carta", "número d[aeo] (?:la |tu |su |seu )?(?:tarjeta|cartão)", "номер\\S* (?:\\S+ )?карт", "卡号", "卡號", "カード番号", "카드 ?번호",
  "kennwort", "zugangsdaten", "contraseña", "mot de passe", "senha", "wachtwoord", "hasł", "parola", "kata sandi", "mật khẩu", "şifre",
  "парол", "密码", "密碼", "验证码", "驗證碼", "パスワード", "認証コード", "비밀번호", "인증", "كلمة (?:ال)?(?:مرور|سر)", "رمز", "पासवर्ड", "รหัส",
].join("|"), "iu");

/** Words a password, code or key is asked for with, and that plain questions use as well ("Which code style?"). */
const MAY_ASK_A_SECRET = new RegExp([
  "\\b(?:codes?|keys?|tokens?|sign(?:ing)?[- ]?in|log(?:ging)?[- ]?in|usernames?|accounts?)\\b",
  "schlüssel", "anmeld", "einlogg", "(?<!\\p{L})clés?(?!\\p{L})", "código", "\\bcodice", "\\bkode\\b", "\\bclaves?\\b", "\\bchiav[ei]\\b", "\\bchaves?\\b", "ключ", "(?<!\\p{L})код", "密钥", "密鑰", "登录", "登入", "キー", "コード", "ログイン", "키", "코드", "로그인",
].join("|"), "iu");
const readsAsWords = (text: string) => !/\p{Nd}/u.test(text) && text.trim().split(/\s+/).length > 3;

/** Security: a best effort to tell whether what a person is typing may be a password, a code, a key or a sign-in, by the
 * wording of the question and by what the text looks like. A secret asked for in other words passes. An MCP form says what it is for above its fields. */
export function maySecretAnswer(question: Pick<AskQuestion, "question" | "header">, card: Message["card"], text: string): boolean {
  if (!text) return false;
  const words = [question.header, question.question, card?.tool ? card.subtitle : ""].join("\n");
  return ASKS_A_SECRET.test(words) || holdsCredential(text) || MAY_ASK_A_SECRET.test(words) && !readsAsWords(text);
}
