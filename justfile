set shell := ["bash", "-euo", "pipefail", "-c"]

export PATH := env('HOME', '') + "/.local/bin:" + env('HOME', '') + "/.cargo/bin:" + env('PATH')

default:
    @just --list

# Run lint, typecheck, build, unit tests, E2E tests, and workflow lints
check: lint typecheck build test ci-lint

lint:
    npm run lint

typecheck:
    npm run typecheck

build:
    npm run build

test:
    npm test

test-unit:
    npm run test:unit

test-e2e:
    npm run test:e2e

ci-lint:
    actionlint
    zizmor .github/workflows
