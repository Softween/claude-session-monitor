import type { StageGuard } from "../safeStage";

type StartReason = "activation" | "configuration";

/** A feature's name is its refresh stage in the error registry and health file. */
export interface Feature<Input> {
  readonly name: string;
  start?(reason: StartReason): void | PromiseLike<void>;
  refresh?(input: Input): void | PromiseLike<void>;
  dispose?(): void | PromiseLike<void>;
}

/**
 * One registry per activation. Register in refresh order. Start and dispose in
 * host order, which can differ (continuity observes rows before the tab waker).
 * No feature waits for another feature's background work.
 */
export class FeatureRegistry<Input> {
  private readonly entries = new Set<Feature<Input>>();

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

  private run(stage: string, fn: () => void | PromiseLike<void>): void {
    this.stages.safe(stage, () => {
      const pending = fn();
      if (pending) void Promise.resolve(pending).catch((error: unknown) => this.stages.fail(stage, error));
    });
  }
}
