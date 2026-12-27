# Branch 08 — Impact and verification

## Trigger

Use when a change affects more than an isolated presentation detail, or touches APIs, schemas, persistence, permissions, asynchronous behavior, integrations, or shared components.

## Impact dimensions

- UI/components/routes;
- domain logic/services;
- state management/events;
- API request/response contracts;
- database/schema/indexes/migrations;
- files, caches, queues, or background jobs;
- authentication/authorization/privacy;
- external integrations;
- platform/version compatibility;
- performance/reliability/observability;
- tests, fixtures, mocks, CI, and release process.

## Verification planning

Identify the smallest useful test layers:
- unit tests for isolated domain logic;
- component tests for interaction/state;
- integration tests for module boundaries;
- API/contract tests for external behavior;
- E2E tests for critical user journeys;
- migration/compatibility tests for persisted data and versions;
- manual verification only where automation is unsuitable.

For each proposed check, name the public entry point, observable result and failure it would detect. State any material blind spot: if the defect could survive a passing check (for example, a mock supplies correct routing), add the smallest check exercising the missing boundary or record the residual risk. Distinguish proposed checks from inspected tests and actual runs.

## Risk register

For each material risk record:
- risk;
- likelihood (low/medium/high);
- impact (low/medium/high);
- mitigation or validation;
- owner/decision if applicable.

## Rollout and migration

Consider feature flags, staged rollout, backfill, rollback, dual-read/write, and versioning only when relevant. Do not invent a deployment strategy for a local UI change.
