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

## Bicycle settlement on the development branch

The `bicycle-development` branch uses a separate genesis, address prefixes, and network identifier. It supports `--regtest --offline` and a private loopback peer configuration. Its node and wallet RPC listeners are for loopback development. The site and institutional workspace live in the separate `~/bicycle` repository.

Build the native tools from this source tree.

```sh
cmake -S . -B build/fork-source -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTS=OFF -DUSE_DEVICE_TREZOR=OFF
cmake --build build/fork-source --target daemon wallet_rpc_server simplewallet --parallel 2
```

### Settlement RPCs

| Method | Endpoint | Inputs and result |
| --- | --- | --- |
| `bicycle_tx_status` | Daemon JSON-RPC | Pass the expected genesis as `network` and a transaction ID as `txid`. A missing `txid` returns the current chain anchor. A mined transaction includes its canonical block hash and height, observed tip, and confirmation count. Pool observations have zero confirmations. |
| `bicycle_make_receipt` | Authenticated wallet JSON-RPC | Pass `network`, `txid`, `address`, and the `bicycle-invoice-v1-<invoice UUID>` message from the Settlement Desk. The wallet returns shareable receipt JSON using its existing transaction proof. |
| `bicycle_verify_receipt` | Authenticated wallet JSON-RPC | Pass the receipt JSON fields. The result contains `good`, the received amount in atomic units, and the daemon's current `anchor`. |
| `bicycle_prepare_payment` | Authenticated watch-only wallet JSON-RPC | Pass `network`, `payment`, `address`, and `amount` from the approved instruction, a decimal `max_fee`, and optionally `account_index`. The wallet returns the amount and fee in atomic units and an `unsigned_txset`. |

Canonical inclusion is observed against a pinned development chain. Check confirmation depth against your policy and use the receiving wallet to assess spendability. Coinbase, conflicts observed in the pool, and transactions with an explicit unlock time are outside the settlement receipt eligibility rules. A receipt can be rechecked against updated chain state.

### Offline treasury workflow

Use a watch-only wallet to prepare the approved instruction with your maximum fee. On the offline signer, run `describe_transfer` on the returned unsigned data and independently compare the destination, amount, fee, and change to your approved payment. Then use the existing `sign_transfer` workflow and relay the signed set from the online wallet using `submit_transfer`. Spending keys stay with the offline signer. Use the original invoice message to create a receipt after relay.

Maker-checker decisions, counterparty records, and recovery drill evidence live in the Settlement Desk workspace. The chain tracks transactions and confirmations. The browser preview and native services use test funds.

The pilot integration check in `~/bicycle/scripts/check-institutions.py` covers native proof generation, separate approval, offline signing, and reconciliation against previously attached proofs.


### Private peer mode

Run the local producer with `--regtest --bicycle-peers producer --in-peers 2 --out-peers 0`. A follower uses `--regtest --bicycle-peers follower --restricted-rpc --in-peers 0 --out-peers 1` with one `--add-exclusive-node 127.0.0.1:<port>` endpoint reached through an SSH tunnel. Both profiles require loopback binds and disabled ZMQ. Use the same fixed test difficulty and keep the fakechain database across restarts.

Restricted Bicycle followers validate and sync blocks. Mining and block-production RPCs are available only on the producer service. The development genesis and block validation rules apply across both modes. Lifecycle commands and bundle instructions are in the Bicycle app’s README.
