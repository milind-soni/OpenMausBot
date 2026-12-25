import { span, type Line, type Style } from "./style.ts";
import type { Theme } from "./theme.ts";

const words = (list: string) => new Set(list.split(" "));
const C_LIKE = words("abstract as async await break case catch class const continue default defer delete do else enum export extends extern false final finally fn for from func function get go if impl implements import in instanceof interface is let loop match mod mut namespace new nil null of override package private protected public pub readonly return self set static struct super switch this throw throws trait true try type typeof undefined use var void where while with yield");
const PYTHON = words("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return self True try while with yield");
const SHELL = words("if then else elif fi for in do done while until case esac function return export local set unset source echo cd exit sudo true false");
const SQL = words("select from where and or not insert into values update set delete join left right inner outer on group by order having limit offset as distinct union all create table alter drop index view with case when then else end null is in like between asc desc count sum avg min max");

const HASH_COMMENTS = /^(?:py|python|sh|bash|zsh|shell|console|fish|ruby|rb|yaml|yml|toml|ini|dockerfile|make|makefile|r|perl|conf|env)$/;
const NO_KEYWORDS = /^(?:json|jsonc|yaml|yml|toml|ini|csv|text|txt|markdown|md|log|conf|env)?$/;

function keywordsFor(language: string): { has(word: string): boolean } {
  if (/^(?:py|python)$/.test(language)) return PYTHON;
  if (/^(?:sh|bash|zsh|shell|console|fish|dockerfile)$/.test(language)) return SHELL;
  if (language === "sql") return { has: (word) => SQL.has(word.toLowerCase()) };
  return NO_KEYWORDS.test(language) ? new Set() : C_LIKE;
}

const TOKEN = /(\/\*.*?(?:\*\/|$)|\/\/.*$|--\s.*$|#.*$)|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`?)|(\b\d[\d_.]*(?:[eE][+-]?\d+)?\b)|([A-Za-z_$][\w$]*)/g;

function isComment(token: string, language: string, before: string): boolean {
  if (token.startsWith("#")) return HASH_COMMENTS.test(language) && /(?:^|\s)$/.test(before);
  if (token.startsWith("--")) return language === "sql" || language === "lua" || language === "haskell";
  return !HASH_COMMENTS.test(language) && !(token.startsWith("//") && before.endsWith(":"));
}

function diffLine(text: string, theme: Theme): Line {
  if (/^(?:\+\+\+|---|diff |index )/.test(text)) return [span(text, theme.muted)];
  if (text.startsWith("+")) return [span(text, theme.syntax.added)];
  if (text.startsWith("-")) return [span(text, theme.syntax.removed)];
  return [span(text, text.startsWith("@@") ? theme.accent : undefined)];
}

/** One line of code, coloured by a tokenizer that knows no grammar: comments, strings, numbers and common keywords. */
export function highlight(text: string, language: string, theme: Theme): Line {
  if (language === "diff" || language === "patch") return diffLine(text, theme);
  const keywords = keywordsFor(language);
  const line: Line = [];
  let from = 0;
  const push = (part: string, style?: Style) => { if (part) line.push(span(part, style)); };
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(text); match; match = TOKEN.exec(text)) {
    const [token, comment, string, number, word] = match;
    const before = text.slice(0, match.index);
    let style: Style | undefined;
    if (comment !== undefined) {
      if (!isComment(token, language, before)) {
        TOKEN.lastIndex = match.index + 1;
        continue;
      }
      style = theme.syntax.comment;
    } else if (string !== undefined) style = theme.syntax.string;
    else if (number !== undefined) style = theme.syntax.number;
    else if (word !== undefined && keywords.has(word)) style = theme.syntax.keyword;
    if (!style) continue;
    push(text.slice(from, match.index));
    push(token, style);
    from = match.index + token.length;
  }
  push(text.slice(from));
  return line.length ? line : [span("")];
}
