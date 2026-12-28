/**
 * Stand-in for verifier/main.ts in tests/ablation_r8_gateway.test.ts (not a test): says hello with the names of the
 * environment variables it was started with, then waits for stdin to end, as the verifier does.
 */
process.stdout.write(JSON.stringify({ hello: JSON.stringify(Object.keys(process.env).sort()) }) + '\n');
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
