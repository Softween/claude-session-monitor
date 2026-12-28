import type * as vscode from "vscode";
import type { ObserverFeature } from "../observerMode";
import type { StageGuard } from "../safeStage";
import type { hostGateway } from "./host";
import type { settings } from "./settings";

/** What every feature module gets from runtime.ts. */
export interface Kernel {
  readonly ctx: vscode.ExtensionContext;
  readonly host: ReturnType<typeof hostGateway>;
  readonly config: ReturnType<typeof settings>;
  allowed(id: ObserverFeature): boolean; // false: observer mode keeps the feature off
  log(msg: string, feature?: string): void;
}

/** "configuration" is a second start in the same activation: only for a feature that handles it (tab wake), the others would register twice. */
type StartReason = "activation" | "configuration";

/** A feature's name is its refresh stage in the error registry and health file. */
export interface Feature<Input> {
  readonly name: string;
  start?(reason: StartReason): void | PromiseLike<void>;
  refresh?(input: Input): void | PromiseLike<void>;
  dispose?(): void | PromiseLike<void>;
}

/**
 * A feature with its own switch. `enabled` is what the health file shows (health.ts): the settings as they are now,
 * for the remote bridge whether it runs. It does not say whether to call start.
 */
export interface SwitchableFeature<Input> extends Feature<Input> {
  enabled(): boolean;
}

/**
 * One registry per activation. Register in refresh order. Start and dispose in
 * host order, which can differ (continuity observes rows before the tab waker).
 * No feature waits for another feature's background work.
 */
export class FeatureRegistry<Input> {
  private readonly entries = new Set<Feature<Input>>();
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly stages: StageGuard) {}

  register(feature: Feature<Input>) {
    this.entries.add(feature);
    return {
      start: (reason: StartReason = "activation") => {
        if (this.entries.has(feature)) this.run(`${feature.name} start`, () => feature.start?.(reason));
      },
      dispose: () => {
        if (this.entries.delete(feature)) this.run(`${feature.name} dispose`, () => feature.dispose?.());
      },
    };
  }

  refresh(input: Input): void {
    for (const feature of this.entries) this.run(feature.name, () => feature.refresh?.(input));
  }

  /** Resolves once what the features have under way is over, failed or not. */
  async settled(): Promise<void> {
    await Promise.all(this.pending);
  }

  private run(stage: string, fn: () => void | PromiseLike<void>): void {
    this.stages.safe(stage, () => {
      const under = fn();
      if (!under) return;
      const pending: Promise<void> = Promise.resolve(under)
        .catch((error: unknown) => this.stages.fail(stage, error))
        .finally(() => this.pending.delete(pending));
      this.pending.add(pending);
    });
  }
}
