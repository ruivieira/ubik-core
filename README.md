# ubik-core

Core utilities shared across ubik projects, published to npm as
`@rui/ubik-core` for Node and Bun.

## Process execution

- `run(runner, command, args, options)` — execute a command through an injected
  `CommandRunner`, normalizing failures into a thrown error.
- `commandDetail(result)` and `commandFailureMessage(command, args, result)` —
  format failed command output and default failure messages.
- `nodeCommandRunner(options)` — a `CommandRunner` backed by Node's
  `child_process.spawn`, with bounded output capture, `AbortSignal` termination,
  and optional stdin input.

```ts
import { nodeCommandRunner, run } from "@rui/ubik-core";
// or narrowly:
import { run } from "@rui/ubik-core/process/run";

const runner = nodeCommandRunner();
const { stdout } = await run(runner, "git", ["status", "--short"]);
```

## Installation

```sh
npm install @rui/ubik-core
# or
bun add @rui/ubik-core
```

## Development

```sh
npm install
npm test
npm run typecheck
```

`npm test` builds `dist/` with `tsc` and runs the tests against the built
JavaScript. `npm publish` rebuilds automatically through `prepublishOnly`.
