import type {
  BrowserNavigationTarget,
  EnvironmentId,
  PreviewUrlResolution,
  WorkspaceServerAddress,
  WorkspaceServerAddressScope,
} from "@t3tools/contracts";
import { isLoopbackHost, normalizePreviewUrl } from "@t3tools/shared/preview";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";

import type { ConnectionTarget, PreparedConnection } from "@t3tools/client-runtime/connection";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { readPreparedConnection } from "~/state/session";

export { normalizeHostname, isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

const readEnvironmentUrl = (environmentId: EnvironmentId): URL => {
  const connection = readPreparedConnection(environmentId);
  if (!connection) throw new Error(`Environment ${environmentId} is not connected.`);
  return new URL(connection.httpBaseUrl);
};

const resolveEnvironmentPortTarget = (
  environmentId: EnvironmentId,
  target: Extract<BrowserNavigationTarget, { readonly kind: "environment-port" }>,
  environmentUrl: URL,
  requestedUrl?: string,
  sourceUrl?: URL,
): PreviewUrlResolution => {
  if (!isPrivateNetworkHost(environmentUrl.hostname)) {
    throw new Error(
      "This environment port needs the planned authenticated preview gateway; its server address is not directly private-network reachable.",
    );
  }
  const protocol = target.protocol ?? "http";
  const path = target.path?.startsWith("/") ? target.path : `/${target.path ?? ""}`;
  const normalizedEnvironmentHost = environmentUrl.hostname.replace(/^\[|\]$/g, "");
  // localhost lets Chromium reach loopback servers bound to either IPv4 or IPv6.
  const resolvedHost = isLocalLoopbackHost(normalizedEnvironmentHost)
    ? "localhost"
    : normalizedEnvironmentHost.includes(":")
      ? `[${normalizedEnvironmentHost}]`
      : normalizedEnvironmentHost;
  const resolved = sourceUrl
    ? new URL(sourceUrl)
    : new URL(path, `${protocol}://${resolvedHost}:${target.port}`);
  if (sourceUrl) {
    resolved.hostname = resolvedHost;
    resolved.port = String(target.port);
  }
  return {
    requestedUrl: requestedUrl ?? `${protocol}://localhost:${target.port}${path}`,
    resolvedUrl: resolved.toString(),
    resolutionKind: isLocalLoopbackHost(normalizedEnvironmentHost)
      ? "direct"
      : "direct-private-network",
    environmentId,
  };
};

// Loopback servers on the desktop's own primary and WSL backends answer on this machine's localhost.
const reachesEnvironmentLoopback = (target: ConnectionTarget): boolean =>
  isElectron &&
  (target._tag === "PrimaryConnectionTarget" || isDesktopLocalConnectionTarget(target));

const ALL_SCOPES: ReadonlySet<WorkspaceServerAddressScope> = new Set([
  "loopback",
  "lan",
  "tailnet",
]);
const NO_SCOPES: ReadonlySet<WorkspaceServerAddressScope> = new Set();

const addressHost = (url: string): string | null => {
  try {
    return new URL(url.includes("://") ? url : `tcp://${url}`).hostname;
  } catch {
    return null;
  }
};

/**
 * Judged by the host name the client uses for the environment (the SSH host, else
 * the URL host): one of the host's addresses, or its short MagicDNS name, puts the
 * client on that address's network. T3 Connect tunnels only to T3.
 */
export function reachableServerScopes(
  connection: Pick<PreparedConnection, "httpBaseUrl" | "target"> | null,
  sshHostname: string | null,
  addresses: ReadonlyArray<WorkspaceServerAddress>,
): ReadonlySet<WorkspaceServerAddressScope> {
  if (connection === null) return NO_SCOPES;
  if (reachesEnvironmentLoopback(connection.target)) return ALL_SCOPES;
  if (connection.target._tag === "RelayConnectionTarget") return NO_SCOPES;
  const routeHost =
    connection.target._tag === "SshConnectionTarget"
      ? sshHostname?.toLowerCase()
      : addressHost(connection.httpBaseUrl);
  if (!routeHost) return NO_SCOPES;
  if (isLocalLoopbackHost(routeHost)) return ALL_SCOPES;
  const matched = new Set(
    addresses
      .filter((address) => {
        const host = addressHost(address.url);
        return host === routeHost || host?.startsWith(`${routeHost}.`);
      })
      .map((address) => address.scope),
  );
  if (matched.size > 0) return matched;
  if (isTailnetHost(routeHost) || isSharedAddressSpaceHost(routeHost)) return new Set(["tailnet"]);
  return isPrivateNetworkHost(routeHost) ? new Set(["lan"]) : NO_SCOPES;
}

/** Desktop carries every other environment's loopback traffic through the preview tunnel. */
export const tunnelsEnvironmentLoopback = (target: ConnectionTarget | undefined): boolean =>
  isElectron && !(target !== undefined && reachesEnvironmentLoopback(target));

const resolveLoopbackUrlOrThrow = (
  environmentId: EnvironmentId,
  rawUrl: string,
  tunnelled: boolean,
): string => {
  const normalizedUrl = normalizePreviewUrl(rawUrl);
  const parsed = new URL(normalizedUrl);
  if (tunnelled || !isLoopbackHost(parsed.hostname)) return normalizedUrl;
  const target = readPreparedConnection(environmentId)?.target;
  if (target && reachesEnvironmentLoopback(target)) return normalizedUrl;
  return resolveEnvironmentPortTarget(
    environmentId,
    {
      kind: "environment-port",
      port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
      protocol: parsed.protocol === "https:" ? "https" : "http",
      path: `${parsed.pathname}${parsed.search}${parsed.hash}`,
    },
    readEnvironmentUrl(environmentId),
    rawUrl,
    parsed,
  ).resolvedUrl;
};

const resolveLoopbackUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
  tunnelled: boolean,
): string => {
  try {
    return resolveLoopbackUrlOrThrow(environmentId, rawUrl, tunnelled);
  } catch {
    return rawUrl;
  }
};

/** The URL an in-app tab loads. A desktop webview keeps localhost; its partition reaches the environment. */
export const resolveDiscoveredServerUrl = (environmentId: EnvironmentId, rawUrl: string): string =>
  resolveLoopbackUrl(environmentId, rawUrl, isElectron);

/** The URL for the system browser, which has no tunnel and needs an address it can reach itself. */
export const resolveExternalServerUrl = (environmentId: EnvironmentId, rawUrl: string): string =>
  resolveLoopbackUrl(environmentId, rawUrl, false);

/** Like `resolveExternalServerUrl`, but throws when this machine has no route to the environment's loopback. */
export const resolveReachableExternalServerUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
): string => resolveLoopbackUrlOrThrow(environmentId, rawUrl, false);
