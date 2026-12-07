#!/usr/bin/env bash
set -euo pipefail

# The ordinary compatibility entrypoint still runs the read-only checker.
script_directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec node --import tsx "$script_directory/check-production-datastores.mjs" "$@"
