import { Component, type ErrorInfo, type ReactNode } from "react";

import { initAnalytics, track } from "@/lib/analytics";
import { crashArea, crashComponent } from "@/lib/crash-area";
import { t } from "@/lib/i18n";

// React unmounts everything below a root that has no error boundary when a render or an effect throws (react.dev,
// "Catching rendering errors with an error boundary"), which left a page showing only the body's background.
export class PageBoundary extends Component<{ children: ReactNode; frameError?: (page: ReactNode) => ReactNode }, { error: Error | null; where: string | null }> {
  state: { error: Error | null; where: string | null } = { error: null, where: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(_error: unknown, info: ErrorInfo) {
    void initAnalytics();
    // The area the failing component came from, from a fixed list (crash-area.ts); never the error's text.
    const area = crashArea(info.componentStack);
    track("app_load", { stage: "error", component: area });
    // For a report: the same fixed area, and the failing component's own name. No message, data or address.
    const component = crashComponent(info.componentStack);
    this.setState({ where: component ? t("page.broken.where", { area, component }) : t("page.broken.whereArea", { area }) });
  }

  render() {
    if (!this.state.error) return this.props.children;
    const page = (
      <div role="alert" className="flex min-h-screen items-center justify-center p-6 text-center">
        <div className="max-w-md space-y-3">
          <h1 className="text-lg font-semibold">{t("page.broken.title")}</h1>
          <p className="text-sm opacity-75">{t("page.broken.body")}</p>
          <p className="break-words text-xs opacity-60">{this.state.error.message}</p>
          {this.state.where && <p data-crash-where="" className="break-words text-xs opacity-60">{this.state.where}</p>}
          <button type="button" className="rounded-md border px-3 py-1.5 text-sm" onClick={() => location.reload()}>
            {t("page.broken.reload")}
          </button>
        </div>
      </div>
    );
    return this.props.frameError ? this.props.frameError(page) : page;
  }
}
