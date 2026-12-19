# Contributing

Thanks for your interest in agent-readback.

## Setup

```bash
git clone https://github.com/jbone1985/agent-readback.git
cd agent-readback
npm install
npm run typecheck
npm run build
npm test
```

Requires Node 20 or newer. Tests mock fetch and never need real credentials.

## Guidelines

- Keep dependencies minimal. Prefer built-in fetch and node:crypto.
- Never commit credentials, .env files, or real customer data. Use obvious placeholders in tests and docs.
- Verification must fail closed: if a read-back cannot be completed, the result is UNVERIFIABLE, never VERIFIED.
- Keep the library read-only. Adapters must only issue GET requests.
- Add or update tests for every behavior change, and update README.md when public behavior changes.
- To add a provider, follow "Adding a new adapter" in docs/architecture.md.

## Pull requests

1. Fork and create a branch.
2. Make your change with tests.
3. Run npm run typecheck && npm run build && npm test.
4. Open a pull request describing the change and why.

## Reporting issues

Open an issue with the provider, action, expected fields, the result status, and a redacted copy of the result. Remove tokens and customer data first.
