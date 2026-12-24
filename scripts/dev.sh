#!/usr/bin/env bash
# One entry point for the local dev loop, the same commands in every Sabeel
# app (Kanban's and the Time Tracker's scripts/dev.sh):
#
#   scripts/dev.sh status     what holds this checkout's ports and Metro's
#   scripts/dev.sh stop       stop what this script started; report anything
#                             else holding this checkout's ports
#   scripts/dev.sh web        stop, start the emulators + the web dev server, seed
#   scripts/dev.sh android    stop, start the emulators + Metro for the debug build, seed
#   scripts/dev.sh ios        stop, start the emulators + Metro, seed. On Linux it
#                             checks the machine first (`sabeel-ci iphone-linux
#                             doctor`); the phone is x86Sim's
#   scripts/dev.sh e2e        stop, then the browser walkthrough (it runs its own stack)
#
# Each job runs in a process group of its own, recorded in .dev-pids, and
# `stop` stops exactly those (ci-tools' procs.sh, its README, "Shell helpers
# for an app's scripts"); its log is shots/dev-<job>.log. A stale emulator or
# dev server on a port fails in ways that look like application bugs: "port
# taken", or a dev server answering on the web port with another checkout's
# code.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

# This checkout's block, from ci-tools: what `stop` verifies. No port is
# stated here; `sabeel-ci check-app` fails a script that states one.
PORTS=()
while read -r port _; do PORTS+=("$port"); done < <(npx --no sabeel-ci ports)
if [ "${#PORTS[@]}" -eq 0 ]; then
  echo "dev.sh: sabeel-ci ports gave no ports (npm ci first?)" >&2
  exit 1
fi
FIRESTORE_PORT=$(npx --no sabeel-ci ports firestore)
WEB_PORT=$(npx --no sabeel-ci ports web)
# Machine-wide, shared by every React Native checkout: the Android emulator
# reaches the host's Metro at 10.0.2.2 on this port, so it cannot move.
# Nothing here frees it: the holder may be another repo's session.
METRO_PORT=$(npx --no sabeel-ci ports metro)

# shellcheck source=/dev/null
. node_modules/@sabeel-institute/ci-tools/scripts/lib/procs.sh
if [ -z "$PORT_TOOL" ]; then
  echo "dev.sh: neither ss nor lsof found; cannot inspect ports" >&2
  exit 1
fi
ROOT=$(pwd -P)
PIDS=.dev-pids
LOGS=shots
launch() { dev_launch "$PIDS" "$LOGS/dev-$1.log" "${@:2}"; }
stop() { dev_stop "$PIDS" "$ROOT" "${PORTS[@]}"; }

# The emulators, then the seed: the world the screens sweep uses, with staff
# signed in as the dev row does, once onUserCreate is loaded (an account
# signed in before it is never provisioned). It prints the student's
# credentials.
emulators_seeded() {
  launch emulators npm run emulators
  dev_wait_url "http://127.0.0.1:${FIRESTORE_PORT}/" firestore || return 1
  dev_wait_auth_trigger "$LOGS/dev-emulators.log" || return 1
  npm run seed:emulators
}

# Metro for a debug build on a phone, refused while another checkout's holds
# its port: whoever holds it serves this app.
metro() {
  launch metro bash -c "cd app && exec env EXPO_PUBLIC_USE_EMULATORS=1 npx expo start --port $METRO_PORT"
  for _ in $(seq 1 40); do [ -n "$(port_pids "$METRO_PORT")" ] && return 0; sleep 3; done
  echo "  Metro never came up (log: $LOGS/dev-metro.log)" >&2
  return 1
}

case "${1:-status}" in
  status) npx --no sabeel-ci listeners ;;
  stop) echo "Stopping:"; stop ;;
  web)
    echo "Stopping:"; stop || exit 1
    npm run build -w @sabeel/shared >/dev/null || exit 1
    emulators_seeded || exit 1
    # The DEV server, never an export: a production export reports to the live
    # Sentry project and draws no staff sign-in row.
    launch web bash -c "cd app && exec env EXPO_PUBLIC_USE_EMULATORS=1 npx expo start --web --port $WEB_PORT"
    dev_wait_url "http://127.0.0.1:${WEB_PORT}/" web || exit 1
    echo "Ready: http://127.0.0.1:${WEB_PORT}  (logs: $LOGS/dev-emulators.log $LOGS/dev-web.log)"
    ;;
  android | ios)
    echo "Stopping:"; stop || exit 1
    # Before anything starts: a low inotify limit kills the emulators and Metro
    # with EMFILE once the phone boots, each naming its own file.
    if [ "$1" = ios ] && [ "$(uname)" = Linux ]; then npx --no sabeel-ci iphone-linux doctor || exit 1; fi
    npx --no sabeel-ci preflight-metro || exit 1
    npm run build -w @sabeel/shared >/dev/null || exit 1
    emulators_seeded || exit 1
    metro || exit 1
    if [ "$1" = ios ] && [ "$(uname)" = Linux ]; then
      # The seed emptied Auth, and an app still signed in from before waits on
      # a spinner for an account that is gone.
      npx --no sabeel-ci iphone-linux as-new || echo "  Nothing to sign out: the phone is off, or the app is not on it."
    fi
    echo "Emulators, seed and Metro ($METRO_PORT) are up (logs: $LOGS/dev-emulators.log $LOGS/dev-metro.log)."
    if [ "$1" = android ]; then
      echo "  The emulator: npx sabeel-ci emulator headless; the debug build: npx sabeel-ci native-build android <dir>, then adb install."
    elif [ "$(uname)" = Linux ]; then
      echo "  The phone: npx sabeel-ci iphone-linux start, then iphone-linux build or app (docs/DEV-TOOLING.md, \"An iPhone on Linux\")."
    else
      echo "  The simulator: npx sabeel-ci native-build ios <dir>, then xcrun simctl install booted <dir>/<App>.app."
    fi
    ;;
  e2e)
    echo "Stopping:"; stop || exit 1
    exec bash scripts/e2e-stack.sh web
    ;;
  *) sed -n '2,13p' "$0"; exit 1 ;;
esac
