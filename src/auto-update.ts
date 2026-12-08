// 4.8.0: Opt-In Auto-Update Policy (Default OFF).
// Only triggers an automatic update when the user explicitly opts in, an update is
// verified available, and the server is idle (no active streaming turn, job, or call).

export interface AutoUpdateConfig {
  enabled: boolean;
  backupBeforeUpdate: boolean;
}

export const DEFAULT_AUTO_UPDATE: AutoUpdateConfig = {
  enabled: false,
  backupBeforeUpdate: true,
};

export function cleanAutoUpdateConfig(raw: unknown): AutoUpdateConfig {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    enabled: o.enabled === true,
    backupBeforeUpdate: o.backupBeforeUpdate !== false,
  };
}

export function shouldTriggerAutoUpdate(input: {
  config: AutoUpdateConfig;
  updateAvailable: boolean;
  activeTurns: number;
  activeJobs: number;
  activeCalls: number;
}): { trigger: boolean; action?: 'update' | 'update-nobackup'; reason?: string } {
  if (!input.config.enabled) return { trigger: false, reason: 'disabled' };
  if (!input.updateAvailable) return { trigger: false, reason: 'up-to-date' };
  if (input.activeTurns > 0 || input.activeJobs > 0 || input.activeCalls > 0) {
    return { trigger: false, reason: 'busy' };
  }
  return {
    trigger: true,
    action: input.config.backupBeforeUpdate ? 'update' : 'update-nobackup',
  };
}
