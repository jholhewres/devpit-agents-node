#!/usr/bin/env bun
import { VERSION } from "./version.ts";

const USAGE = `Usage: devpit-node <command> [options]

Commands:
  --version   Print the version
  help        Show this help
`;

export async function main(argv: string[]): Promise<number> {
  const [command] = argv;
  switch (command) {
    case "--version":
    case "-v":
    case "version":
      console.log(VERSION);
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return 0;
    default:
      console.error(`Unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
