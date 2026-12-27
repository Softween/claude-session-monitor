/** The restart guard (restartGuard.ts) as a kernel feature: ask before an extension restart stops every session in this window. */
import { focusTabGroup } from "../kernel/editorTabs";
import type { Kernel, SwitchableFeature } from "../kernel/features";
import { activateRestartGuard, type GuardDeps, type RestartGuardState } from "../restartGuard";

export interface RestartGuardFeature extends SwitchableFeature<unknown> {
  armed(): boolean; // a restart asks first
}

/** `idleMs`: the computer's own, also in a remote window: the window's own stays 0 while it has the focus, and the guard would wait for that to end. */
export function restartGuardFeature(kernel: Kernel, deps: Pick<GuardDeps, "idleMs" | "register">): RestartGuardFeature {
  let guard: RestartGuardState | undefined;
  return {
    name: "restart guard",
    enabled: () => kernel.allowed("restartGuard") && kernel.config.restartGuard(),
    start() {
      guard = activateRestartGuard(kernel.ctx, { log: kernel.log, focusGroup: focusTabGroup, idleMs: deps.idleMs, register: deps.register });
    },
    armed: () => guard?.armed() === true,
  };
}
