import { t } from "@/lib/i18n";
import { emptyQuote, money, type Quote, type Ranking, compare, importQuotes } from "./stays";

export function describe(result: ReturnType<typeof compare>) {
  if (!result.ok) return { headline: t("comparison.missing"), subtitle: t("comparison.problem", { number: result.index + 1, reason: t(`comparison.issue.${result.issue}`) }), summary: "" };
  const price = (value: number) => money(result.currency, value);
  const best = result.sorted[0]!;
  const headline = result.winners.length > 1
    ? t("comparison.tie", { number: result.winners.length, price: price(best.total) })
    : t("comparison.win", { name: best.name, price: price(best.total) });
  const subtitle = result.splitRemainder ? t("comparison.remainder", {
    more: result.splitRemainder, high: price(best.each + 1), fewer: result.guests - result.splitRemainder, low: price(best.each),
  }) : t("comparison.split", { price: price(best.each) });
  const summary = [headline, subtitle, t("comparison.details", { dates: result.dates, guests: result.guests }),
    result.saving ? t("comparison.saving", { amount: price(result.saving) }) : "", t("comparison.summary"),
    ...result.sorted.map((option) => option.name + " · " + price(option.total))].filter(Boolean).join("\n\n");
  return { headline, subtitle, summary };
}

export function showSaving(result: Ranking) {
  return result.saving ? t("comparison.saving", { amount: money(result.currency, result.saving) }) : "";
}

export function another(first: Quote): Quote {
  const { arrival, departure, guests, currency } = first;
  return { ...emptyQuote(), arrival, departure, guests, currency };
}

export function reviewText(text: string) {
  if (!text.includes("|") || !/check-in/i.test(text) || !/source/i.test(text)) return text;
  const input = importQuotes(text);
  if (!input) return text;
  return input.kind === "imported" ? describe(compare(input.quotes, true)).summary : "";
}
