#!/usr/bin/env bash
set -euo pipefail

if (( $# > 1 )); then
    printf 'Usage: %s [path/to/bicycled]\n' "$0" >&2
    exit 2
fi

repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
daemon=${1:-"$repo_dir/build/fork-source/bin/bicycled"}
data_dir=${BICYCLE_DEVNET_DATA_DIR:-"$repo_dir/build/bicycle-devnet"}
p2p_port=${BICYCLE_DEVNET_P2P_PORT:-48080}
rpc_port=${BICYCLE_DEVNET_RPC_PORT:-48081}

if [[ ! -f "$daemon" || ! -x "$daemon" ]]; then
    printf 'Pass the path to an executable bicycled. Could not run %s\n' "$daemon" >&2
    exit 1
fi

for port in "$p2p_port" "$rpc_port"; do
    if [[ ! "$port" =~ ^[1-9][0-9]{3,4}$ ]] || (( port < 1024 || port > 65535 )); then
        printf 'Development ports must be decimal numbers from 1024 to 65535.\n' >&2
        exit 2
    fi
done
if (( p2p_port == rpc_port )); then
    printf 'Choose distinct development P2P and RPC ports.\n' >&2
    exit 2
fi

umask 077
mkdir -p -- "$data_dir"
exec "$daemon" \
    --config-file /dev/null \
    --regtest --keep-fakechain --fixed-difficulty 1 \
    --offline --disable-dns-checkpoints --check-updates disabled \
    --no-igd --no-zmq --non-interactive \
    --p2p-bind-ip 127.0.0.1 --p2p-bind-port "$p2p_port" \
    --rpc-bind-ip 127.0.0.1 --rpc-bind-port "$rpc_port" --rpc-ssl disabled \
    --data-dir "$data_dir"
