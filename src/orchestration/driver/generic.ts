import type { HarnessSpec } from "../../governance/config/index.js";
import { HarnessDriver, parseErrorShape, type ErrorShape } from "./base.js";

export class Generic extends HarnessDriver {
  constructor(private readonly name: string, private readonly spec: HarnessSpec | null) { super(); }
  harness(): string { return this.name; }
  herdrKind(): string { return this.spec?.herdr_kind ?? this.name; }
  override driver(): "generic" { return "generic"; }
  launchArgs(model: string, effort?: string | null): string[] {
    const out: string[] = [];
    let flagLast = false;
    for (const token of this.spec?.args ?? []) {
      if (token.includes("{effort}")) {
        if (effort == null) {
          if (flagLast) out.pop();
        } else {
          out.push(token.replaceAll("{effort}", () => effort).replaceAll("{model}", () => model));
        }
        flagLast = false;
      } else {
        flagLast = token.startsWith("-") && !token.includes("{");
        out.push(token.replaceAll("{model}", () => model));
      }
    }
    return out;
  }
  override stopSequences(): string[][] {
    return this.spec?.stop_keys.length ? [[...this.spec.stop_keys]] : [];
  }
  override errorShape(): ErrorShape | null { return parseErrorShape(this.spec?.error_shape ?? null); }
}
