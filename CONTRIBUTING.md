# Contributing

## Setup

1. Node 24 or newer and pnpm 10 (`corepack enable` gives you the pinned pnpm).
2. `pnpm install`
3. `pnpm ci:check && pnpm typecheck && pnpm test` must pass before a pull request.

## Code rules

- TypeScript runs directly on Node: import local files with the `.ts` extension
  and use only erasable syntax (no enums, no namespaces, no parameter properties).
- Validate every external input with zod (env, HTTP bodies, RPC responses).
- Pure logic (ranking, deadlines, validation) goes in plain functions with unit
  tests; side effects stay at the edges.
- Never log secrets, keys or anything that could identify a patient.
- Values in `packages/shared/src/domain.ts` mirror the contracts. Change them
  only together with `scanbridge-contracts`.

## Commits and pull requests

- Conventional Commits: `feat: add router ranking`, `fix: retry rpc on 502`.
- One topic per pull request. Fill in the template.
- Never commit `.env` files or real patient data.
