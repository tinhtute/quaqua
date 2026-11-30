import { readFileSync } from "node:fs";

const templateRoot = new URL("../../../templates/workspace/", import.meta.url);

export function workspaceAsset(relative: string): Buffer {
  return readFileSync(new URL(relative, templateRoot));
}
