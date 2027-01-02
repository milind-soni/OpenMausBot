import type { AskQuestion } from "../../shared/ask-question";
import { holdsCredential } from "../../shared/redact";
import type { Message } from "@/state/store";

const ASKS_A_SECRET = new RegExp([
  "passw(?:or[dt]|d)", "pass ?(?:code|phrase|key)s?", "secret", "credential", "(?:api|access|private|secret|licen[cs]e|recovery)[-_ ]?keys?", "(?:api|access|auth\\w*|bearer|refresh|bot|session)[-_ ]tokens?",
  "\\b(?:2fa|otp|totp|cvv|cvc)\\b", "two[- ]factor", "card (?:number|details)",
  "(?:one[- ]time|verification|security|sign[- ]?in|log[- ]?in|auth\\w*|confirmation|recovery|backup|pairing|sms|digit)[- ]codes?",
  "kennwort", "zugangsdaten", "contraseña", "mot de passe", "senha", "wachtwoord", "hasł", "parola", "kata sandi", "mật khẩu", "şifre",
  "парол", "密码", "密碼", "验证码", "驗證碼", "パスワード", "認証コード", "비밀번호", "인증", "كلمة (?:ال)?(?:مرور|سر)", "رمز", "पासवर्ड", "รหัส",
].join("|"), "iu");

/** Words a password, code or key is asked for with, and that plain questions use as well ("Which code style?"). */
const MAY_ASK_A_SECRET = new RegExp([
  "\\b(?:codes?|keys?|pin|tokens?|sign(?:ing)?[- ]?in|log(?:ging)?[- ]?in|usernames?|accounts?)\\b",
  "schlüssel", "anmeld", "einlogg", "(?<!\\p{L})clés?(?!\\p{L})", "código", "\\bcodice", "\\bkode\\b", "\\bclaves?\\b", "\\bchiav[ei]\\b", "\\bchaves?\\b", "ключ", "(?<!\\p{L})код", "密钥", "密鑰", "登录", "登入", "キー", "コード", "ログイン", "키", "코드", "로그인",
].join("|"), "iu");
const readsAsWords = (text: string) => !/\d/.test(text) && text.trim().split(/\s+/).length > 3;

/** Security: whether what a person is typing may be a password, a code, a key or a sign-in, by what was asked and by
 * what it looks like. When in doubt it is. An MCP form says what it is for above its fields. */
export function maySecretAnswer(question: Pick<AskQuestion, "question" | "header">, card: Message["card"], text: string): boolean {
  if (!text) return false;
  const words = [question.header, question.question, card?.tool ? card.subtitle : ""].join("\n");
  return ASKS_A_SECRET.test(words) || holdsCredential(text) || MAY_ASK_A_SECRET.test(words) && !readsAsWords(text);
}
