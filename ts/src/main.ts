#!/usr/bin/env node
import { runCli } from "./cli/modules.js";

const code = await runCli(process.argv.slice(2));
process.exit(code);
