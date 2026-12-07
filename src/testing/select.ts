import { act } from "react";

const SELECT = "select[data-select-native], select[data-look=\"select\"]";

/** The real `<select>` behind a Select, found from its trigger, its wrapper or the select itself. */
export function selectBehind(element: Element | null | undefined): HTMLSelectElement | null {
  if (!element) return null;
  if (element.tagName === "SELECT") return element as HTMLSelectElement;
  const wrapper = element.matches("[data-select-trigger]") ? element.parentElement : element;
  return wrapper?.querySelector<HTMLSelectElement>(SELECT) ?? null;
}

/** The button that opens a Select's menu, found from the select behind it, its wrapper or the button itself. */
export function selectTrigger(element: Element | null | undefined): HTMLButtonElement | null {
  if (!element) return null;
  if (element.matches("[data-select-trigger]")) return element as HTMLButtonElement;
  const wrapper = element.tagName === "SELECT" ? element.parentElement : element;
  return wrapper?.querySelector<HTMLButtonElement>("[data-select-trigger]") ?? null;
}

const resolve = (target: Element | string, root: ParentNode) => {
  const element = typeof target === "string" ? root.querySelector(target) : target;
  const trigger = selectTrigger(element);
  if (!trigger) throw new Error(`No Select at ${typeof target === "string" ? target : target.outerHTML.slice(0, 80)}`);
  return trigger;
};

/** The open menu's options, as the person sees them. */
export function menuOptions(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("[data-select-menu] [role=\"option\"]")];
}

/** Opens a Select's menu with a click, as a person would. */
export async function openSelect(target: Element | string, root: ParentNode = document): Promise<HTMLElement> {
  const trigger = resolve(target, root);
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => { trigger.click(); });
  const menu = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  if (!menu) throw new Error("The Select's menu did not open");
  return menu;
}

/** Opens a Select's menu with a click and clicks the option with this value. */
export async function pickOption(target: Element | string, value: string, root: ParentNode = document): Promise<void> {
  const menu = await openSelect(target, root);
  const option = [...menu.querySelectorAll<HTMLElement>("[role=\"option\"]")].find((row) => row.dataset.value === value);
  if (!option) throw new Error(`No option "${value}" in the menu`);
  await act(async () => { option.click(); });
}
