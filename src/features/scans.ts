/**
 * What a refresh reads from the transcripts before it collects the sessions: the recent
 * files (every 25 s) and the tokens of the last seven days (every minute). Every ten
 * minutes it also clears stale status files.
 */
import { cleanupMonitorFiles, findRecentTranscripts, pruneLimitsHistory, scanTokenUsage, type RecentTranscript, type TokenUsage } from "../core";
import type { Kernel } from "../kernel/features";
import type { Cycle } from "../kernel/scheduler";
import { CODEX_MONITOR_DIR } from "../providers/codex";
import { readOwners } from "../remoteTabs";

export interface TranscriptScans {
  run(cycle: Cycle): Promise<void>;
  recent(): RecentTranscript[];
  tokens(): TokenUsage | null; // null until the first token scan
}

export function transcriptScans(kernel: Kernel): TranscriptScans {
  const { allowed } = kernel;
  const { claudeEnabled } = kernel.config;
  let recentCache: RecentTranscript[] = [];
  let tokenUsage: TokenUsage | null = null;
  let lastRecentScan = 0;
  let lastCleanup = 0;
  let lastTokenScan = Date.now() / 1000; // the first token scan waits a minute: activation is when Claude Code restores its tabs

  return {
    recent: () => recentCache,
    tokens: () => tokenUsage,
    async run({ now, clock, disposed }) {
      const maxAgeHours = kernel.host.configuration().get<number>("recentScanMaxAgeHours", 6);
      if (claudeEnabled() && now - lastRecentScan > 25) {
        try {
          recentCache = await clock.wait(findRecentTranscripts(maxAgeHours * 3600 * 1000, 120, now));
        } catch {
          /* ignore */
        }
        if (disposed()) return;
        lastRecentScan = now;
      }

      if (now - lastCleanup > 600 && allowed("sharedFiles")) {
        try {
          cleanupMonitorFiles(12 * 3600 * 1000, now);
          cleanupMonitorFiles(12 * 3600 * 1000, now, CODEX_MONITOR_DIR);
          pruneLimitsHistory(3000);
        } catch {
          /* ignore */
        }
        lastCleanup = now;
      }

      if (claudeEnabled() && now - lastTokenScan > 60) {
        lastTokenScan = now;
        try {
          const tx7 = await clock.wait(findRecentTranscripts(7 * 86400 * 1000, 400, now));
          if (disposed()) return;
          const copies = await clock.wait(readOwners(tx7.map((t) => t.sessionId))); // tokens of another Mac
          if (disposed()) return;
          tokenUsage = scanTokenUsage(tx7.filter((t) => !copies.has(t.sessionId)), now, { persist: allowed("sharedFiles") }); // observer mode reads the shared token-count cache, never writes it
        } catch {
          /* ignore */
        }
      }

    },
  };
}
