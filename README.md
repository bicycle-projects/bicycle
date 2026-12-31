# Bicycle

Bicycle is a RandomX proof-of-work blockchain built from the Monero source tree. This repository contains the `bicycled` node, CLI and RPC wallets, native payment verification, and a self-hosted accounting dashboard. Bicycle has its own network IDs, genesis blocks, and consensus rules.

[Bicycle website](http://51.81.211.5:43431/) · [Watch Meet Bicycle](http://51.81.211.5:43431/#introduction) · [Mainnet genesis preview](http://51.81.211.5:51515/explorer/mainnet) · [Bicycle Accounting guide](http://51.81.211.5:43431/accounting)

## Build Bicycle

Install a C and C++ toolchain, CMake, and the native dependencies for your platform. The upstream dependency guide is preserved in this repository. [Build dependencies](README.monero.md#dependencies)

On x86-64 Linux, clone the repository with its pinned submodules and build the node and wallet targets.

```sh
git clone --recurse-submodules https://github.com/bicycle-projects/bicycle.git
cd bicycle
cmake -S . -B build/bicycle-native -DCMAKE_BUILD_TYPE=Release \
  -DARCH=x86-64 -DBUILD_TESTS=OFF -DUSE_DEVICE_TREZOR=OFF -DUSE_LTO=OFF
cmake --build build/bicycle-native --parallel 2 --target daemon wallet_rpc_server simplewallet
```

For an existing clone, run `git submodule update --init --recursive` before configuring. Select an appropriate architecture when building for another platform.

| Built executable | Purpose |
| --- | --- |
| `build/bicycle-native/bin/bicycled` | Synchronize, validate blocks, and serve node RPC |
| `build/bicycle-native/bin/monero-wallet-cli` | Open, back up, and use a Bicycle wallet from the terminal |
| `build/bicycle-native/bin/monero-wallet-rpc` | Provide an authenticated wallet API |

## Run a local development chain

Start an isolated Bicycle regtest node from the repository root.

```sh
./utils/fork-devnet.sh ./build/bicycle-native/bin/bicycled
```

The launcher starts an offline node and binds RPC to `127.0.0.1:48081`. In another terminal, check its status and create a test wallet.

```sh
curl -fsS http://127.0.0.1:48081/get_info
./build/bicycle-native/bin/monero-wallet-cli --regtest \
  --daemon-address http://127.0.0.1:48081 \
  --generate-new-wallet "$HOME/bicycle-dev-wallet"
```

Keep the wallet’s recovery phrase private. Use a new wallet filename for each test wallet and use separate data directories for each network.

## Mainnet and testnet

| Network | Start the node with | Open the wallet with |
| --- | --- | --- |
| Mainnet | Mainnet configuration | Mainnet daemon endpoint and the default network mode |
| Testnet | `--testnet` | `--testnet` and the testnet daemon endpoint |
| Development | The regtest launcher | `--regtest` and the regtest daemon endpoint |

The pinned mainnet genesis is `9f14730a39d911edf3870ddbe8d666bb7e54f64f3c68249efe87cf27facf78ba`. The mainnet service example uses P2P port `45432` and loopback RPC port `45433`. Configure the actual Bicycle peers and Wheel HTTPS coordinator before enabling production mining. [Node and release instructions](FORK.md#prepare-a-mainnet-source-release) · [Mainnet configuration](utils/conf/bicycled-mainnet.conf) · [systemd unit](utils/systemd/bicycled-mainnet.service)

Bicycle targets two-minute blocks. On mainnet and testnet, a block with a valid Wheel certificate allocates 75% of its subsidy to the miner, 20% to the eligible Wheel operator, and 5% to Pedders. The miner also receives the transaction fees. Without a valid Wheel certificate, the Wheel share stays unissued and mining continues. [Pedders and Wheel consensus rules](FORK.md#pedders-block-reward)

## Bicycle Accounting

Run the institution dashboard and API from `contrib/bicycle-accounting`. It supports a chart of accounts, double-entry journals, separate approvals, financial reports, and audit history. Closing a period saves an encrypted snapshot. An owner can anchor its digest on Bicycle, and auditors can verify the full snapshot or a single disclosed journal. A configured Bicycle node and watch-only wallet verify on-chain receipts. [Self-hosting instructions](contrib/bicycle-accounting/README.md) · [OpenAPI specification](contrib/bicycle-accounting/openapi.yaml)

## Verify the build

Run the native checks against temporary mainnet, testnet, and regtest nodes. The mainnet and testnet checks verify the genesis and first mining template. The regtest check confirms and posts a test payment in Bicycle Accounting.

```sh
BICYCLE_NATIVE_BIN="$PWD/build/bicycle-native/bin" \
  python3 contrib/bicycle-accounting/test/native.py --network all
node --test contrib/bicycle-accounting/test/accounting.test.mjs
```

Use Node.js 24 and Python 3 for these checks. From a clean committed tree, create a source archive with the pinned dependencies included.

```sh
bash utils/package-bicycle-source.sh build/bicycle-source.tar.gz
```

## Upstream and license

Bicycle is based on Monero v0.18.5.5 at commit `618450bc6b3c9fc87f82156c9b6153f6af00b814`. It retains the upstream copyright and license notices. [Fork notes](FORK.md) · [Original Monero README](README.monero.md) · [License](LICENSE)
