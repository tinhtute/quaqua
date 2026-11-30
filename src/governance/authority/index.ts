import type { Install } from "../../cli/index.js";
import { command as gateCommand } from "./gate.js";
import { command as pushCommand, register as registerPush } from "./push.js";

export * from "./policy.js";
export {
  type Caller, type GateEnv, type Verdict as GateVerdict,
  askJson as gateAskJson, check as gateCheck, evaluate as gateEvaluate,
  evaluateIn as gateEvaluateIn, evaluateReader as gateEvaluateReader,
} from "./gate.js";
export * as protocol from "./protocol.js";
export * as push from "./push.js";
export * as tier from "./tier.js";

export const install: Install = (registry, daemon) => {
  registry.register(gateCommand);
  registry.register(pushCommand);
  if (daemon) registerPush(daemon);
};

export const INSTALL = install;
