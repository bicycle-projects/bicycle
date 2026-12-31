# Bicycle fork workspace

The `bicycle-development` branch starts from Monero `v0.18.5.5` at commit
`618450bc6b3c9fc87f82156c9b6153f6af00b814`. The official repository is available
as `upstream`, and the checkout includes its pinned submodules. The upstream
license and build instructions are in [LICENSE](LICENSE) and [README.monero.md](README.monero.md). Start with the [Bicycle README](README.md) for Bicycle-specific setup.

## Run the local development chain

```sh
./utils/fork-devnet.sh
```

The default executable is the native `build/fork-source/bin/bicycled` from this branch.
Pass an explicit path to test another Bicycle build.

```sh
./utils/fork-devnet.sh ./path/to/bicycled
curl -fsS http://127.0.0.1:48081/get_info
```

The launcher starts a persistent regression-test chain in `build/bicycle-devnet`.
It binds to loopback and runs offline. Stop it with Ctrl+C. Use
`BICYCLE_DEVNET_DATA_DIR` to start with a separate test database and
`BICYCLE_DEVNET_RPC_PORT` and `BICYCLE_DEVNET_P2P_PORT` to choose other local ports.

## Bicycle Accounting

The [Bicycle Accounting dashboard and API](contrib/bicycle-accounting/README.md) provide institution provisioning, double-entry journals, approval and audit controls, financial reports, native Bicycle payment reconciliation, and private period snapshots with on-chain seals. Run it alongside the fork’s daemon and a watch-only RPC wallet.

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

The native settlement RPCs support Bicycle mainnet, testnet, and regtest. Open the wallet on the same network as the daemon and pass that network’s genesis hash. Mainnet and testnet observations require a synchronized daemon. Check confirmation depth against your policy and use the receiving wallet to assess spendability. Receipts cover regular transactions with no deferred unlock. The daemon checks the chain again when verifying an existing receipt.

### Offline treasury workflow

Use a watch-only wallet to prepare the approved instruction with your maximum fee. On the offline signer, run `describe_transfer` on the returned unsigned data and independently compare the destination, amount, fee, and change to your approved payment. Then use the existing `sign_transfer` workflow and relay the signed set from the online wallet using `submit_transfer`. Spending keys stay with the offline signer. Use the original invoice message to create a receipt after relay.

Maker-checker decisions, counterparty records, and recovery drill evidence live in the Settlement Desk workspace. The chain tracks transactions and confirmations. The browser preview and native services use test funds.

The pilot integration check in `~/bicycle/scripts/check-institutions.py` covers native proof generation, separate approval, offline signing, and reconciliation against previously attached proofs.


### Private peer mode

Run the local producer with `--regtest --bicycle-peers producer --in-peers 2 --out-peers 0`. A follower uses `--regtest --bicycle-peers follower --restricted-rpc --in-peers 0 --out-peers 1` with one `--add-exclusive-node 127.0.0.1:<port>` endpoint reached through an SSH tunnel. Both profiles require loopback binds and disabled ZMQ. Use the same fixed test difficulty and keep the fakechain database across restarts.

Restricted Bicycle followers validate and sync blocks. Mining and block-production RPCs are available only on the producer service. The development genesis and block validation rules apply across both modes. Lifecycle commands and bundle instructions are in the Bicycle app’s README.

## Pedders block reward

Bicycle mainnet pays Pedders from block 1. Its genesis block is `9f14730a39d911edf3870ddbe8d666bb7e54f64f3c68249efe87cf27facf78ba`. The genesis coinbase records the public payout address in its extra field. At startup, the daemon checks the address commitment, the pinned genesis hash, and the genesis in the selected database.

The mainnet recipient is `V5785VRpg4RjZge1gxgx5MdXcm7K5yz9WfibbRusqg2qFPbLUbicdnTFmWvhSLog88HPX8YpDFoPhPPQKx7pN9Mj9v2ZhXRcrj`. It encodes the same public spend and view keys as the supplied Monero-format address.

Use a fresh mainnet data directory and mainnet peers. The existing private pilot keeps its genesis and peer identifier. When upgrading a private pilot wallet to this source, use `--regtest` in the wallet CLI or set `regtest=1` in the wallet RPC configuration.

From the configured height, Pedders receives 5% of the block subsidy rounded down to the nearest atomic unit. The outputs use the normal coinbase maturity. The Pedders output is identifiable on chain so validators can check both the amount and the recipient. Mining clients using the daemon's block template receive the correct coinbase automatically. Clients that construct coinbase transactions themselves need to implement the same output rule.

Use `--testnet` with a new data directory to exercise the independent Bicycle testnet. Its P2P and RPC defaults are `44432` and `44433`, and its wallets use a testnet address prefix. The Bicycle daemon can connect to Bicycle peers supplied with `--add-peer`.

Testnet pays Pedders from block 1 to `R4aZf45hMWs4RZYUB5oajz2rhwbUkskeB8Zu3Jh7YuWGWd3EqZHVaPA2qwoSwzaXYz6sVe7iRRo93VYC4LjFJnJb18kZxy9uaW`. Its payout settings are in [`src/cryptonote_core/pedders_reward.cpp`](src/cryptonote_core/pedders_reward.cpp).

## Wheel node operator rewards

On mainnet and testnet from block 1, an eligible Wheel receives 20% of the block subsidy, Pedders receives 5%, and the miner receives the remaining 75% plus all transaction fees. The coinbase contains an output for each recipient. When the miner has no valid Wheel certificate, the Wheel share stays unissued and mining can continue. Payout amounts are rounded down to atomic units, with rounding remainder included in the miner's share.

- Wheel opens a free session when `bicycled` starts with `--wheel-address` and `--wheel-coordinator`. It uses one observed public IP per session. A second daemon sharing the same IP receives an already-running message. The daemon shows its queue position and estimated payout height.
- The coordinator uses recent accepted check-ins to choose a recipient and signs certificates with the authority pinned to that network. Validators check the signature, genesis, block height, parent, validity window, amount, and recipient independently.
- The oldest eligible daemon is selected first. When a daemon leaves or its check expires, the next certificate goes to the next eligible daemon. An issued certificate remains valid for its signed block time window. Operators who reconnect after losing eligibility rejoin at the end after passing a new check.
- Order eligible daemons by the height they joined, last received a reward, or requalified, whichever is most recent. Use the confirmed registration ID to break ties. Recompute the estimate after each accepted block and roll queue updates back if the chain reorganizes.

Wheel leases expire 90 seconds after the last accepted check. A graceful shutdown releases the IP immediately. The private development chain uses the queue preview. Mainnet and testnet use separate Ed25519 authorities. Changing the mainnet authority after launch requires a coordinated consensus upgrade.

```sh
bicycled --testnet --wheel-address YOUR_TESTNET_ADDRESS --wheel-coordinator https://wheel.example.org
```

Mainnet and testnet miners can set `--wheel-coordinator` without a payout address to fetch certificates for block templates.

For a mainnet daemon, use a fresh data directory and a reachable Bicycle bootstrap peer supplied with `--add-peer` or `--seed-node`. Verify the genesis hash above before opening wallets or enabling mining. Public network peers and coordinator URLs are part of the deployment configuration.

## Mainnet checkpoints

The daemon enforces the Bicycle genesis checkpoint at height 0. The embedded [`checkpoints.dat`](src/blocks/checkpoints.dat) uses a four-byte little-endian count followed by fast-sync records covering complete groups of 512 mainnet blocks. Bicycle currently ships a zero-group file, so the node validates blocks through full sync.

For a future release with complete groups, use `monero-blockchain-export --blocksdat` against an independently verified Bicycle mainnet database. Choose a canonical export height and update `expected_block_hashes_hash` in [`blockchain.cpp`](src/cryptonote_core/blockchain.cpp) to the SHA-256 of the exported file. Keep the genesis pin in the hard-coded checkpoint list.

## Prepare a mainnet source release

Build from a clean Bicycle revision with pinned submodules. For an x86-64 Linux build set `ARCH=x86-64` so the build targets the platform independently of the build machine’s CPU model.

```sh
git submodule update --init --recursive
cmake -S . -B build/bicycle-mainnet-candidate -DCMAKE_BUILD_TYPE=Release \
  -DARCH=x86-64 -DBUILD_TESTS=OFF -DUSE_DEVICE_TREZOR=OFF -DUSE_LTO=OFF
cmake --build build/bicycle-mainnet-candidate --parallel 2 --target daemon wallet_rpc_server simplewallet
BICYCLE_NATIVE_BIN="$PWD/build/bicycle-mainnet-candidate/bin" \
  python3 contrib/bicycle-accounting/test/native.py --network all
```

The local check uses temporary directories and loopback RPC. It checks the genesis pins, native wallet settlement RPCs, and the first block template on isolated mainnet and testnet nodes. On a development chain it mines and posts a payment, then confirms a period seal and verifies both audit export formats. The daemon and wallets report their Bicycle source revision in `--version`. Native daemon updates are distributed through signed Bicycle releases.

From the clean release revision, export a source bundle with the pinned dependencies included. The archive records the Git revision and each submodule revision in `SOURCE-REVISIONS`. Its CMake build can run from the extracted tree.

```sh
bash utils/package-bicycle-source.sh build/bicycle-source.tar.gz
```

The production daemon templates are [bicycled-mainnet.conf](utils/conf/bicycled-mainnet.conf) and [bicycled-mainnet.service](utils/systemd/bicycled-mainnet.service). The example uses P2P port `45432`, loopback RPC port `45433`, and a dedicated data directory. Configure the actual peers and Wheel HTTPS origin before enabling the service. Followers can set `restricted-rpc=1`. Start the producer and followers at normal difficulty and compare the genesis and tip through `get_block_header_by_height` and `get_last_block_header` before opening the pool. Reserve the existing `utils/conf/bicycled.conf` and `utils/systemd/bicycled.service` for the development chain.
