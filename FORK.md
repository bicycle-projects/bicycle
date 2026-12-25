# Monero fork workspace

The local `fork-development` branch starts from Monero `v0.18.5.5` at commit
`618450bc6b3c9fc87f82156c9b6153f6af00b814`. The official repository is available
as `upstream`, and the checkout includes its pinned submodules. The upstream
license and build instructions are in [LICENSE](LICENSE) and [README.md](README.md).

## Run the local development chain

```sh
./utils/fork-devnet.sh
```

The default executable is the matching upstream daemon under
`build/upstream-v0.18.5.5/monerod`. Pass a path to test a daemon built from this
working tree.

```sh
./utils/fork-devnet.sh ./path/to/monerod
curl -fsS http://127.0.0.1:48081/get_info
```

The launcher starts a persistent regression-test chain in `build/fork-devnet`.
It binds to loopback and runs offline. Stop it with Ctrl+C. Use
`MONERO_DEVNET_DATA_DIR` to start with a separate test database and
`MONERO_DEVNET_RPC_PORT` and `MONERO_DEVNET_P2P_PORT` to choose other local ports.
