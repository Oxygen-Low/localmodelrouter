# Agent Guidelines

Guidelines for AI coding agents working in this repository.

## Writing style

- **Do not use em dashes anywhere**: the character is U+2014, a horizontal rule
  roughly the width of the capital letter "D". This is a hard rule: no source
  code, comments, strings, tests, docs, or commit messages.
  - Instead of an em dash to join clauses, use a period, semicolon, colon, or a
    comma, or split into two sentences.
  - For a missing-value placeholder in the UI, use `n/a` (never the em dash glyph).
  - If you must reference the character itself, spell it out ("em dash") rather
    than typing it.
- Keep prose plain and direct. Prefer short sentences over punctuation gymnastics.

## Project overview

- Node.js npm workspaces monorepo: `packages/shared`, `packages/server`,
  `packages/client`, plus scripts in `test/`.
- The router proxies and converts requests between Anthropic and OpenAI formats;
  it never generates.

## Commands

- Install: `npm install`
- Run server/client: `npm run server` / `npm run client`
- Tests: `node test/integration.js`, `node test/unit.js`, `node test/media.js`,
  `node test/e2e-extra.js`

## Conventions

- Match the surrounding code style; touch only what the task requires.
- Verify changes with the relevant command (`node --check`, the test runner)
  before claiming the work is done.
