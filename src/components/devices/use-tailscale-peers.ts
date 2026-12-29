import { useCallback, useEffect, useRef, useState } from "react";
import type { ServerProbe } from "../../../electron/server-probe.mjs";

export interface DiscoveredTailscalePeer {
  id: string;
  hostName: string;
  address: string;
  os: string | null;
  found: Extract<ServerProbe, { outcome: "found" }> | null;
  probing: boolean;
}

const MAX_PEERS = 8;
const MAX_PROBES = 6;

const normalizeHost = (value: string): string => {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return value.trim().toLowerCase().replace(/\.$/, "");
  }
};

/**
 * Discovers online Tailscale peers and probes them in parallel to surface machines already running OpenMausBot
 * first, so adding another computer on the same tailnet takes one click.
 */
export function useTailscalePeers({ enabled = true, excludeAddresses = [] }: { enabled?: boolean; excludeAddresses?: readonly string[] } = {}) {
  const [tailnet, setTailnet] = useState<string | null>(null);
  const [peers, setPeers] = useState<DiscoveredTailscalePeer[]>([]);
  const [loading, setLoading] = useState(false);
  const excludeKey = excludeAddresses.map(normalizeHost).filter(Boolean).sort().join(",");
  const runId = useRef(0);

  const load = useCallback(() => {
    const workspaces = window.ogb?.workspaces;
    if (!enabled || typeof workspaces?.tailscalePeers !== "function") {
      setPeers([]);
      setTailnet(null);
      setLoading(false);
      return;
    }
    const id = ++runId.current;
    const excluded = new Set(excludeKey ? excludeKey.split(",") : []);
    setLoading(true);
    void workspaces.tailscalePeers().then((result) => {
      if (runId.current !== id) return;
      setTailnet(result?.tailnet?.name ?? result?.tailnet?.magicDnsSuffix ?? null);
      const list: DiscoveredTailscalePeer[] = (result?.peers ?? [])
        .filter((peer) => peer.online && peer.os !== "ios" && peer.os !== "android" && (peer.dnsName || peer.addresses[0]))
        .map((peer) => ({
          id: peer.id,
          hostName: peer.hostName,
          address: peer.dnsName ?? peer.addresses[0]!,
          os: peer.os ?? null,
          found: null,
          probing: false,
        }))
        .filter((peer) => !excluded.has(normalizeHost(peer.address)))
        .slice(0, MAX_PEERS);
      setPeers(list);
      setLoading(false);

      const probe = workspaces.probe;
      if (typeof probe !== "function" || list.length === 0) return;
      const toProbe = list.slice(0, MAX_PROBES);
      const probingIds = new Set(toProbe.map((peer) => peer.id));
      setPeers((current) => current.map((peer) => (probingIds.has(peer.id) ? { ...peer, probing: true } : peer)));

      for (const peer of toProbe) {
        void probe(peer.address, "")
          .then((outcome) => {
            if (runId.current !== id) return;
            const found = outcome?.outcome === "found" ? outcome : null;
            setPeers((current) => {
              const updated = current.map((item) => (item.id === peer.id ? { ...item, found, probing: false } : item));
              return [...updated].sort((a, b) => Number(Boolean(b.found)) - Number(Boolean(a.found)));
            });
          })
          .catch(() => {
            if (runId.current !== id) return;
            setPeers((current) => current.map((item) => (item.id === peer.id ? { ...item, probing: false } : item)));
          });
      }
    }).catch(() => {
      if (runId.current !== id) return;
      setPeers([]);
      setLoading(false);
    });
  }, [enabled, excludeKey]);

  useEffect(() => {
    load();
    return () => { runId.current++; };
  }, [load]);

  const probing = peers.some((peer) => peer.probing);
  return { tailnet, peers, loading, probing, refresh: load };
}
