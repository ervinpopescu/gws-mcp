# Agent token benchmark

Measures tool list, written arguments, read results, calls, turns, processes,
and wall time across 16 synthetic Google Workspace tasks using a strict fake
`gws` script. No real account or network is used.

## Run

```bash
npm install --no-save gpt-tokenizer
git show 6f34cbb:index.js > tmp/index-1.0.0.js
node bench/run.js --baseline tmp/index-1.0.0.js --runs 3 --latency 250
```

Use `--flow before` to measure only the 1.0.0 call sequence on the current
server.
