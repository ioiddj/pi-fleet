# pi-fleet

Recursive subagent fleets for Pi. The agent delegates independent work to isolated, in-process Pi sessions; each child can delegate again when a sub-problem needs its own context.

## Install

From the local Verdaccio registry:

```bash
npm_config_registry=http://127.0.0.1:4873/ pi install npm:@local/pi-fleet
# or
npm install -g --registry http://127.0.0.1:4873/ @local/pi-fleet
```

`pi install` has no `--registry` flag; it reads the npm registry from npm config or the `npm_config_registry` environment variable.

For local development, link this checkout:

```bash
npm install --ignore-scripts
ln -s "$PWD" ~/.pi/agent/extensions/pi-fleet
```

Or try it for one session:

```bash
pi -e /path/to/pi-fleet/src/index.ts
```

Publish an update from this directory with `npm publish` (the registry is pinned in `publishConfig`).

## Use

Use `/fleet <goal>` to force a parallel run. The command injects a brief that tells the agent to decompose the goal and dispatch 4–12 independent tasks in one `fleet_delegate` call.

Use `/fleet-prompts` in the TUI to edit the child system prompt, `/fleet` brief, and `fleet_delegate` description/guidelines. Overrides are stored in `<agent dir>/fleet-prompts.json`; clearing a prompt restores its built-in default. The child prompt supports `{role}`, `{traceId}`, `{taskId}`, `{depth}`, and `{delegation}` placeholders. Tool description/guideline edits refresh the `fleet_delegate` tool immediately; a malformed overrides file is reported as a warning and ignored.

The extension also registers the underlying tool, `fleet_delegate`:

```json
{
  "tasks": [
    { "role": "scout", "label": "auth", "task": "Find auth entry points. Return file paths and a 5-line summary. Don't edit anything." },
    { "role": "worker", "label": "tests", "task": "Add the missing tests in src/auth.test.ts. Return files changed and test result." }
  ]
}
```

- `worker`: gets the allowlisted shell/edit tools plus `read`, `grep`, `find`, `ls`.
- `scout` / `reviewer`: read-only (`read`, `grep`, `find`, `ls`).
- Each task is an isolated session with a fresh context; only the brief and system role instructions cross the boundary.
- Independent tasks run concurrently; put all of them in one call — swarms of 4–12 tasks are normal. The caller synthesizes the returned summaries.
- Children own code changes and self-review their diffs with batched tool calls. They do not run typecheck/lint/format/autofix/build or full-suite gates: `fleet_delegate` blocks those `bash` commands. The orchestrator runs the gates once over all merged changes, ideally as one bounded background job, because concurrent gates on low-RAM machines can force a logout or crash.
- Briefs carry memory/output limits and the 60fps low-spec hotpath budget. Expensive ML/inference, indexing, embedding, ranking and bulk work stay server/cloud. Be a polyglot coder for performance: profile first, then use C/C++/Rust behind narrow Python/TypeScript bindings (Assembly/Fortran only as measured last resorts), or bounded client WASM for unavoidable local hotpaths; record toolchain cost and keep boundaries typed and bounded.
- In the TUI, the tool row coalesces child updates every 100ms and shows live per-child status, the current tool, and streaming text or thinking (styled like Pi's thinking blocks); expand it for the full output, error, and token/cost totals. Children never write logs of their own.

## Delegation policy

| Guard | Default | Why |
|---|---|---|
| `PI_FLEET_MAX_DEPTH` | 1 | Children are leaves by default. Set `2`+ to opt into recursion, `0` to disable delegation entirely. |
| `PI_FLEET_MAX_AGENTS` | 64 | Whole-tree spawn budget. A parent splits the remainder across its children. |
| `PI_FLEET_CONCURRENCY` | 6 | Bounded fan-out; at most 12 tasks per call. |
| Tool allowlist | `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` | Built-ins are taken from all registered tools, not just active ones, so codemode-only tools are usable in children. `scout`/`reviewer` drop write tools; no child ever receives a tool the parent lacks. |
| Quality gates | Orchestrator-only | Children are blocked from running typecheck/lint/format/autofix/build/full-suite commands in `bash`; the parent runs them once over merged work. |

Env vars are read once from the root session; children carry state explicitly, so they cannot reset their depth or budget. Each task gets `root.1.2`-style IDs under a shared trace ID, and child model usage (including nested fleets) is reported on the tool result.

## Design notes

- **In-process, not subprocesses.** `createAgentSession()` with `SessionManager.inMemory()` gives context isolation without JSONL plumbing. The child reuses the parent's `ModelRuntime`, so provider auth registered by other extensions still works. Tradeoff: no process-level crash, memory, or CPU isolation — use a subprocess harness if you need a hard kill switch.
- **Context scoping:** pass only the minimum brief a child needs and state what it must return. Don't re-delegate the same brief; nest only when a sub-problem is genuinely hierarchical.
- **Authority attenuation:** role tool sets and the subtree budget only shrink down the tree. Session transcripts are in memory and never persisted.
- **File coordination:** parallel workers must own disjoint files; briefs should name the files each child may touch.

Grounding: [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md), [Pi extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md), [recursive delegation depth tradeoffs](https://agentpatterns.ai/patterns/multi-agent/recursive-sub-agent-delegation-depth/), [delegation patterns field guide](https://kasra-hosseini.com/posts/2026/delegation-patterns-field-guide/).

## Knowledge mining

At the end of each delegation, `fleet_delegate` emits a bounded `pi-fleet:run` event on Pi's shared extension event bus (task id/role/status, up to 8KB of output and 1KB of error text per child). When `pi-mnemonic` is installed, it mines `CODIFY:` / `Root cause:` / `Fix:` lines from those outputs into `fleet-mined` facts and records one episode per run. Children need no mnemonic extension — they have extensions disabled — and a fleet still works normally when pi-mnemonic is absent.

Nested fleets emit on their own child event bus, so their knowledge reaches the root only if the child synthesizes it into its answer; child prompts ask for `CODIFY:` lines for exactly that reason. Disable mining with `PiMnemonicSet Key=fleet.mine Value=false`.

## Verify

```bash
npm run check   # tsc --noEmit + oxlint --deny-warnings src
npm run test    # vitest run
```

TypeScript enables `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noUnusedLocals` and `noUnusedParameters`; Oxlint runs with warnings denied so new dead code or suspicious patterns fail locally before review.
