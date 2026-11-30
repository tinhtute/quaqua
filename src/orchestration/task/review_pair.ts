import type { DatabaseSync } from "../../core/db/sqlite.js";
import { refuse } from "../../governance/authority/policy.js";
import { resolveSpawn } from "../../governance/config/store.js";

function model(db: DatabaseSync, kind: string, role: string): string {
  try {
    return resolveSpawn(db, kind).model.trim();
  } catch (error) {
    throw new Error(`${role} kind '${kind}': ${error instanceof Error ? error.message : String(error)}`);
  }
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function checkReviewPair(db: DatabaseSync, builderKind: string, reviewerKind: string): void {
  const builder = model(db, builderKind, "builder");
  const reviewer = model(db, reviewerKind, "reviewer");
  if (asciiLower(builder) !== asciiLower(reviewer)) return;

  const reason = `review refused: builder kind '${builderKind}' and reviewer kind '${reviewerKind}' share model '${builder}'`;
  try {
    refuse(db, "pipeline", "review", reviewerKind, reason);
  } catch (error) {
    throw new Error(`${reason} (not journaled: ${error instanceof Error ? error.message : String(error)})`);
  }
  throw new Error(reason);
}
