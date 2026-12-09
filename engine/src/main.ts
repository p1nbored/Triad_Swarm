import { main } from "./cli";

main(process.argv.slice(2)).then(
  (code) => {
    // Set the code and let the loop drain, so piped stdout is flushed before exit.
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`triad-engine: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  }
);
