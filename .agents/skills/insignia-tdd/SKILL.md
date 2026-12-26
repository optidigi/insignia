---
name: insignia-tdd
description: Test-driven development. Use when the user wants to build features or fix bugs test-first, mentions "red-green-refactor", or wants integration tests.
---

# Test-driven development

Choose the seam and the refactoring yourself; no approval is needed when the requirements already say what should happen.

## The loop

1. Write one failing test for one behaviour, and see it fail for the right reason.
2. Write only the code that makes it pass.
3. Repeat. Each test uses what the last one taught you, so don't write all tests first.
4. Refactor whenever passing tests protect you.

## What to test

Test at a **seam**: the public boundary where a caller sees the result. Choose the smallest one that can still show the failure. A race, a lock or a grant needs the real database and the real role; a pure rule needs only its function.

A good test survives a rewrite of the code behind it. These don't:

- **Coupled to the implementation**: it mocks our own modules, calls private functions, counts calls or asserts on source text.
- **Tautological**: it computes the expected value the way the code does. Take it from the specification or a worked example: `expect(total).toBe(15)`, not a second sum.
- **Through a side door**: it queries a table when the interface can answer. Look in the database only when the stored row is what matters, such as an erasure.

## Mocks

Replace only what we don't control: Shopify, Cloudflare, object storage, time and randomness. Pass it in as a port with one function per operation, so a fake returns one shape. Use a real PostgreSQL ([how](../../../packages/database/README.md#run-the-database-tests)).

Database and browser tests have their own rules in CI: see the [qualification reference](../PROJECT-QUALIFICATION.md).
