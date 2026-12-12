import type {
  AgentCliProxyMode,
  AgentCliProxySettings,
  AgentCliProxyStatusResult,
  EnvironmentId,
  SettingsSecretValue,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function AgentCliProxySettingsCard({
  environmentId,
  environmentLabel,
  settings,
  readOnly = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly settings: AgentCliProxySettings;
  readonly readOnly?: boolean;
}) {
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const secretSources = useSecretSources(environmentId);
  const checkStatus = useAtomCommand(serverEnvironment.checkAgentCliProxyStatus, {
    reportFailure: false,
  });

  const [urlDraft, setUrlDraft] = useState(settings.url);
  const [tokenDraft, setTokenDraft] = useState<SettingsSecretValue>(settings.token);
  const [tokenValid, setTokenValid] = useState(true);
  const [status, setStatus] = useState<AgentCliProxyStatusResult | null>(null);
  const [checking, setChecking] = useState(false);

  const modeLabels: Record<AgentCliProxyMode, string> = {
    off: gt`Off`,
    auto: gt`Use host proxy config`,
    manual: gt`Enter URL and token`,
  };

  async function runStatusCheck(fresh: boolean) {
    setChecking(true);
    const result = await checkStatus({ environmentId, input: { fresh } });
    if (result._tag === "Success") {
      setStatus(result.value);
    }
    setChecking(false);
  }

  async function handleModeChange(nextMode: AgentCliProxyMode) {
    if (readOnly || nextMode === settings.mode) return;
    await updateSettings({ agentCliProxy: { mode: nextMode } });
    if (nextMode === "off") {
      setStatus(null);
      return;
    }
    await runStatusCheck(true);
  }

  async function handleSaveManual() {
    if (readOnly || !tokenValid) return;
    const trimmedUrl = urlDraft.trim();
    const tokenValue = typeof tokenDraft === "string" ? tokenDraft.trim() : tokenDraft;
    await updateSettings({
      agentCliProxy: {
        mode: "manual",
        url: trimmedUrl,
        token: tokenValue,
      },
    });
    await runStatusCheck(true);
  }

  const hasUnsavedManualChanges = urlDraft.trim() !== settings.url || tokenDraft !== settings.token;
  const canSaveManual =
    !readOnly &&
    tokenValid &&
    urlDraft.trim().length > 0 &&
    (typeof tokenDraft === "string" ? tokenDraft.trim().length > 0 : true);

  return (
    <SettingsSection
      title={gt`Agent CLI Proxy`}
      description={gt`Lease short-lived provider credentials from a central agent-cli-proxy broker on ${{ environment: environmentLabel }}.`}
      headerAction={
        settings.mode !== "off" ? (
          <Button
            size="xs"
            variant="outline"
            disabled={checking || readOnly}
            aria-busy={checking}
            onClick={() => void runStatusCheck(true)}
          >
            {checking ? <T>Checking…</T> : <T>Check broker</T>}
          </Button>
        ) : undefined
      }
    >
      <SettingsGroup>
        <SettingsRow
          title={gt`Proxy mode`}
          description={gt`Use the host's existing client.json / environment variables or configure a broker URL and bearer token directly.`}
        >
          <div className="w-56">
            <Select
              value={settings.mode}
              disabled={readOnly}
              onValueChange={(value) => {
                if (value === "off" || value === "auto" || value === "manual") {
                  void handleModeChange(value);
                }
              }}
            >
              <SelectTrigger aria-label={gt`Proxy mode`}>
                <SelectValue>{modeLabels[settings.mode]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="off">{modeLabels.off}</SelectItem>
                <SelectItem value="auto">{modeLabels.auto}</SelectItem>
                <SelectItem value="manual">{modeLabels.manual}</SelectItem>
              </SelectPopup>
            </Select>
          </div>
        </SettingsRow>

        {settings.mode === "manual" ? (
          <>
            <SettingsRow
              title={gt`Broker URL`}
              description={gt`HTTPS or Tailscale URL of your agent-cli-proxy server.`}
            >
              <div className="w-full max-w-sm">
                <Input
                  aria-label={gt`Broker URL`}
                  placeholder="https://auth-box.tailnet.ts.net"
                  value={urlDraft}
                  disabled={readOnly}
                  onChange={(event) => setUrlDraft(event.target.value)}
                />
              </div>
            </SettingsRow>
            <SettingsRow
              title={gt`Bearer token`}
              description={gt`Stored separately in this environment's secret store.`}
            >
              <div className="flex w-full max-w-sm items-center gap-2">
                <div className="min-w-0 flex-1">
                  <SecretSourceInput
                    aria-label={gt`Bearer token`}
                    value={tokenDraft}
                    sources={secretSources}
                    environmentId={environmentId}
                    disabled={readOnly}
                    onChange={(event) => setTokenDraft(event.target.value)}
                    onSecretChange={(secret) => setTokenDraft(secret ?? "")}
                    onValidityChange={setTokenValid}
                  />
                </div>
                <Button
                  size="sm"
                  disabled={!canSaveManual || !hasUnsavedManualChanges}
                  onClick={() => void handleSaveManual()}
                >
                  <T>Save</T>
                </Button>
              </div>
            </SettingsRow>
          </>
        ) : null}

        {settings.mode !== "off" && status !== null ? (
          <SettingsRow
            title={gt`Broker status`}
            description={
              status.state === "connected" && status.origin
                ? gt`Connected to ${{ origin: status.origin }}.`
                : (status.error ?? gt`Unable to reach broker.`)
            }
          >
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {status.state === "connected" ? (
                status.providers.length > 0 ? (
                  status.providers.map((provider) => (
                    <Badge
                      key={provider.provider}
                      variant={provider.healthy ? "success" : "warning"}
                    >
                      <Var>{provider.provider}</Var>
                    </Badge>
                  ))
                ) : (
                  <Badge variant="outline">
                    <T>No providers advertised</T>
                  </Badge>
                )
              ) : (
                <Badge variant="error">
                  <T>Unavailable</T>
                </Badge>
              )}
            </div>
          </SettingsRow>
        ) : null}
      </SettingsGroup>
    </SettingsSection>
  );
}
