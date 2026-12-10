import { Component, type ReactNode } from "react";

/** Shows `fallback` in place of a viewer whose code failed to load or threw: React 19 keeps a rejected lazy import
 * until the page reloads. */
export class ViewerBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
