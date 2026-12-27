import type { AgentProvider } from "../providers/types";

/** Read through the host on each call so an open window follows configuration changes. */
export interface SettingsHost {
  configuration(): {
    get<T>(key: string, fallback: T): T;
    inspect<T>(key: string): { globalValue?: T } | undefined;
  };
  trusted(): boolean;
}

export function settings(host: SettingsHost) {
  const cfg = host.configuration;
  const claudeEnabled = () => cfg().get<boolean>("enableClaude", true);
  const codexEnabled = () => cfg().get<boolean>("enableCodex", true);
  const enabledProviders = (): AgentProvider[] => [
    ...(claudeEnabled() ? (["claude"] as const) : []),
    ...(codexEnabled() ? (["codex"] as const) : []),
  ];

  // Manual plan labels on usage cards, keyed by login or provider (case-insensitive).
  const planLabels = (): Record<string, string> => {
    const raw = cfg().get<Record<string, unknown>>("planLabels", {}) ?? {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && v.trim()) out[k.trim().toLowerCase()] = v.trim();
    return out;
  };

  return {
    claudeEnabled,
    codexEnabled,
    enabledProviders,
    planLabels,
    planLabelFor: (key: string): string | null => planLabels()[key.toLowerCase()] ?? null,
    showTokenStats: () => cfg().get<boolean>("showTokenStats", false),
    trackAllAccounts: () => cfg().get<boolean>("trackAllAccounts", true),
    autoResumeAll: () => cfg().get<boolean>("autoResumeAfterReset", false),
    devFeatures: () => cfg().get<unknown>("dev.enableFeatures", []),
    pollMs: () => Math.max(500, cfg().get<number>("pollIntervalMs", 1500)),
    codexExtraHomes: () => host.trusted() ? cfg().inspect<string[]>("codexExtraHomes")?.globalValue : undefined,
    wake: () => cfg().get<boolean>("wakeDeadTabs", false) === true,
    continuity: () => cfg().get<boolean>("continuityChannel", false) === true,
    tabAutomation: () => cfg().get<boolean>("tabAutomation", true) !== false,
    restartGuard: () => cfg().get<boolean>("restartGuard", false) === true,
    dailyReload: () => cfg().get<boolean>("dailyReload", false) === true,
  };
}
