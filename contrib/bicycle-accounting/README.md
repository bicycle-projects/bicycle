# Bicycle Accounting

Bicycle Accounting is the institution dashboard and API in the Bicycle Monero fork. Run it for a single company or provision separate institutions on one server. Each institution has a scoped chart of accounts, general journal, balance sheet, profit and loss, trial balance, team access, audit history, and native Bicycle settlement reconciliation. The service uses Node.js 24 and SQLite in WAL mode with no Node package installation. [Node.js SQLite documentation](https://nodejs.org/docs/latest-v24.x/api/sqlite.html)

## Start a local installation

Run from `contrib/bicycle-accounting` with Node.js 24.18 or newer. This creates a private local data directory and a provisioning credential, then runs the dashboard on loopback. Keep the credential in a password manager or on the server. Enter it under **Provision a new institution** to create the first owner. The browser shows the owner access credential after provisioning. Create a separate reviewer in **Team** before approving an entry.

```sh
umask 077
mkdir -p data
if [ ! -e data/provision-key ]; then
  { printf 'bap_'; openssl rand -hex 32; } > data/provision-key
fi
BICYCLE_ACCOUNTING_PROVISION_KEY_FILE="$PWD/data/provision-key" node server.mjs
```

Open `http://127.0.0.1:43530/` on the server or forward port `43530` over SSH from your workstation. Existing credentials remain valid across service restarts. Rotate or revoke a member’s credential from **Team** to end their browser sessions. Use a separate credential for each integration and grant the role it needs. Owner, bookkeeper, reviewer, and auditor roles support different workflows.

### Post entries and review the books

1. Use the starter chart or add institution-specific accounts, including an income or expense account in BICYCLE for Bicycle settlements.
2. Save a balanced journal from an owner or bookkeeper account. Each entry uses one currency. In the API pass minor units as strings, such as `"1250"` for USD 12.50 or `"2500000000000"` for 2.5 BICYCLE.
3. A different owner or reviewer approves or rejects the entry. Posted entries are immutable through the application. Correct a posting by drafting a reversal for an open date and having it reviewed.
4. Run reports per currency. The trial balance and balance sheet are cumulative through the report end date. Profit and loss and period movement use the selected date range. Download JSON or CSV from **Reports**.
5. After reviewing all drafts through a date, an owner can close the books through that date. The close creates a private audit snapshot under **Seals**. Future postings use later dates.

The database stores private books, members, and audit events. The Bicycle chain independently records confirmed payments. Reports have a deterministic SHA-256 digest for comparison with an exported copy. The dashboard covers the general ledger and settlement evidence. Payroll, tax filings, automatic currency conversion, and custodial transfers are outside this release.

## Anchor a closed period on Bicycle

Each close captures the period dates, posted journal lines, referenced accounts, approvals, reversals, recorded settlement evidence, and reports for each ledger currency. The service encrypts the snapshot with AES-256-GCM. Owners and auditors can export the complete snapshot or a proof that discloses a single journal with its approval and period context. Store exported JSON as confidential financial data. Periods closed before installing this version keep their existing close dates. Sealing starts with the next close.

1. Open **Seals** as the owner, select a period, and expand **Prepare the anchor in your Bicycle wallet**. Enter a maximum fee in BICYCLE and download the request JSON.
2. Submit the request to an authenticated, updated `monero-wallet-rpc` instance that has the institution's single-signer spending wallet open. The RPC prepares a self-transfer of one atomic BICYCLE unit from the selected account and returns the fee in atomic units. Review the fee. Retain the transaction ID before relaying the signed transaction once. Keep `tx_metadata` private.
3. Paste the broadcast transaction ID into **Verify and attach transaction**. Use **Recheck transaction** to update the block and confirmations. If the saved transaction disappears from the chain and pool, refresh its status before attaching a replacement. The snapshot and digest stay fixed.

Here is a loopback example using a private curl configuration for the spending wallet. Set the RPC URL to the spending wallet's port and save the downloaded request as `bicycle-seal-wallet-request.json`. Run the prepare request first.

```sh
umask 077
wallet_rpc=http://127.0.0.1:18083/json_rpc
curl --disable --config ./treasury-curl.conf --digest --noproxy '*' \
  --fail --silent --show-error --header 'Content-Type: application/json' \
  --data-binary @bicycle-seal-wallet-request.json "$wallet_rpc" > seal-prepared.json
jq -e '.result | {root, tx_hash, fee}' seal-prepared.json
```

After reviewing the transaction, relay it with the same wallet. If the relay response is lost, look up `tx_hash` before preparing another transaction.

```sh
jq -ec '.result | select(.tx_metadata | length > 0) |
  {jsonrpc:"2.0", id:"seal", method:"relay_tx", params:{hex:.tx_metadata}}' seal-prepared.json |
  curl --disable --config ./treasury-curl.conf --digest --noproxy '*' \
    --fail --silent --show-error --header 'Content-Type: application/json' \
    --data-binary @- "$wallet_rpc"
```

The public marker is `BicycleAccountingSealV1:` in a transaction-extra nonce followed by the raw 32-byte root. The commitment proves the disclosed bytes match data sealed by the anchor's block. Establish the institution's identity and the accuracy of its records through normal audit procedures. The network requires its normal transaction fee and uses the existing transaction format. The server can verify seals with just `BICYCLE_ACCOUNTING_NETWORK` and `BICYCLE_ACCOUNTING_DAEMON_RPC`. Add the watch-only RPC and curl configuration for invoice and settlement verification.

### Verify a disclosure independently

Run the verifier on the downloaded JSON with an independently obtained transaction ID and your synchronized Bicycle daemon. Choose your organization's required confirmation depth. The example below uses two confirmations. With a root already obtained over a trusted channel, use `--root "$trusted_root"` in place of the transaction, network and daemon options. Verification with `--root` checks the commitment offline.

```sh
node verify-seal.mjs bicycle-period-seal.json --transaction "$anchor_txid" \
  --daemon http://127.0.0.1:18081/json_rpc --network mainnet --confirmations 2
```

The `bicycle-accounting-seal-v1` format hashes each record as SHA-256 over byte `00`, a random 32-byte salt, and the UTF-8 canonical JSON. Object keys are sorted by JavaScript UTF-16 order with no extra whitespace. Adjacent nodes hash as SHA-256 over byte `01` and the two raw child hashes. An odd final node advances unchanged. The digest hashes byte `02`, the format name followed by a NUL byte, an 8-byte big-endian leaf count, and the raw tree root. The first leaf is the period manifest, followed by journals in date and ID order and reports in currency order. Journal proofs supply the two disclosed leaves with their zero-based indices and sibling hashes from bottom to top. Confirmation fields in an export record the latest check and can be reverified independently.

## Configure native Bicycle verification

Use the Bicycle fork’s `bicycled` daemon and a dedicated authenticated `monero-wallet-rpc` instance on loopback. Open a dedicated **watch-only** wallet for that instance and connect it to the same Bicycle daemon. Keep this wallet separate from company treasury wallets. The native `verify` method requires an open wallet and is unavailable with `--restricted-rpc`. The accounting service calls only `validate_address`, `verify`, and `check_tx_proof` on the wallet. Protect the verifier behind local RPC authentication and keep signing keys in the company wallet. [Monero wallet RPC reference](https://docs.getmonero.org/rpc-library/wallet-rpc/)

Set these environment variables, adapting the RPC ports to the installation. Use `mainnet`, `testnet`, or `fakechain` for the network. The verifier checks both the configured genesis and the daemon’s sync status.

```sh
BICYCLE_ACCOUNTING_NETWORK=mainnet
BICYCLE_ACCOUNTING_DAEMON_RPC=http://127.0.0.1:18081/json_rpc
BICYCLE_ACCOUNTING_WALLET_RPC=http://127.0.0.1:18083/json_rpc
BICYCLE_ACCOUNTING_WALLET_CURL_FILE=/path/to/private/verifier-curl.conf
```

Make the curl credential readable only by the service user. Its configuration contains the verifier’s HTTP Digest login.

```text
digest
user = "accounting:replace-with-verifier-password"
```

In **Settlements**, an owner generates a challenge for the institution’s receiving address. Download the challenge and run `sign --spend bicycle-challenge.txt` inside the Bicycle CLI wallet, then paste the signature. A second address replaces the active receiving address once verified. [Monero CLI signing reference](https://docs.getmonero.org/interacting/monero-wallet-cli-reference/)

Import a version 1 `bicycle-payment-receipt` from the Settlement Desk, or open **Import a native wallet proof** in **Settlements**. With the Bicycle CLI, run `get_tx_proof <txid> <address> <message>` using the invoice message shown in the form, then paste `monero_tx_proof`. API clients can use the wallet’s `get_tx_proof` RPC and send its signature in the same receipt format. The invoice message is `bicycle-invoice-v1-` followed by a lowercase version 4 UUID. Use the selected network’s genesis from the institution overview as `network`.

The API takes the exact amount from the native proof and verifies the transaction’s presence in a canonical block and its required confirmations. Use a treasury debit for an incoming payment to the institution’s verified address, or use a treasury credit for an outgoing settlement reviewed against the company’s own records. A recipient proof identifies the recipient and amount. The reviewer is responsible for establishing that an outgoing payment came from the institution. Post network fees separately. Attached receipts are checked again when a reviewer posts the journal. Use **Recheck** after a suspected reorg. Posted entries remain part of the audit trail, so use a reversal after confirming a discrepancy.

## Use the API

Read [openapi.yaml](openapi.yaml) for the endpoint and field reference. Authenticate each API request using `Authorization: Bearer <credential>`. Use the `bap_` credential only for `POST /api/v1/institutions`. All book operations require a `bac_` member credential. Client-generated credentials use 32 bytes of secure randomness encoded as lowercase hex. Store the owner credential returned by your own generator before sending the request. The API returns member records without their credentials.

Example using `jq`, `curl`, and `openssl`. Supply `PROVISION_KEY_FILE` and optionally `BASE_URL` through your environment. In production use your HTTPS accounting origin.

```sh
base_url=${BASE_URL:-http://127.0.0.1:43530}
umask 077
test ! -e owner.key || { printf 'owner.key already exists\n' >&2; exit 1; }
{ printf 'bac_'; openssl rand -hex 32; } > owner.key
provision=$(cat "$PROVISION_KEY_FILE")
owner=$(cat owner.key)

# Keep this key with the request to safely retry provisioning after a timeout.
request_key=$(openssl rand -hex 16)
jq -n --rawfile token owner.key \
  '{name:"Example Institution",owner:"Morgan",currency:"USD",confirmations:10,token:($token|rtrimstr("\n"))}' |
  curl --fail-with-body -sS "$base_url/api/v1/institutions" \
    --header @<(printf 'Authorization: Bearer %s\n' "$provision") \
    --header "Idempotency-Key: $request_key" --header 'Content-Type: application/json' --data-binary @-

# Set INSTITUTION_ID from the provisioning response before requesting the report.
curl --fail-with-body -sS "$base_url/api/v1/institutions/$INSTITUTION_ID/reports?currency=USD" \
  --header @<(printf 'Authorization: Bearer %s\n' "$owner")
```

Use Bash for the process substitution in this example. Use a unique `Idempotency-Key` for each operation and reuse the same key and body when retrying a write. Journal, settlement, and audit lists return a `next` cursor when older results are available. Supply it as the `before` query parameter.

## Operate a company deployment

Serve the application on a dedicated HTTPS hostname. Set `BICYCLE_ACCOUNTING_MODE=production` and `BICYCLE_ACCOUNTING_ORIGIN` to the exact origin such as `https://books.example.com`. Keep the application on loopback. Generate a distinct 64-character lowercase hex proxy key and pass its file via `BICYCLE_ACCOUNTING_PROXY_KEY_FILE`. Set `X-Bicycle-Accounting-Proxy` from a protected server-only Nginx include with `proxy_set_header X-Bicycle-Accounting-Proxy "…";`. The configured proxy overwrites incoming proxy headers. Use [the sample Nginx location](deploy/nginx.conf.example) inside the TLS virtual host. The production app requires the trusted proxy on both frontend and API routes, applies secure session cookies, and checks browser origins. [OWASP REST Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html)

The [systemd unit](deploy/bicycle-accounting.service) runs the service as a dedicated dynamic user and limits network access to loopback. Install the app under `/opt/bicycle-accounting`, install Node.js 24 on the service’s PATH, set private options in `/etc/bicycle-accounting/service.env`, and store the root-owned provisioning key at `/etc/bicycle-accounting/provision-key` with mode `0600`. When using systemd credentials for the verifier and HTTPS proxy, set their environment paths under `/run/credentials/bicycle-accounting.service/` and add matching `LoadCredential=` entries to a service drop-in. Use the provisioning key only to open institutions. Disable provisioning by removing its environment setting and credential mount after enrollment.

The ledger contains financial records and payment evidence. Restrict access to the data directory and use encrypted storage and backups. Use SQLite’s online backup API or SQLite CLI `.backup` while the service is running. Test restores using a separate service instance and copy back only after checking `PRAGMA integrity_check` on the restored database. For example, from a maintenance account with filesystem access run the following. Protect the destination with access controls and encryption.

Back up the seal key separately under equivalent access controls. By default the service creates a mode `0600` file named `seal-key` in the accounting data directory. For production you can set `BICYCLE_ACCOUNTING_SEAL_KEY_FILE` to a private 64-hex-digit credential file, including a systemd `LoadCredential` path. Use the same 32-byte key when restoring or moving an existing database. Losing the key makes its sealed snapshots unreadable.

```sh
umask 077
sqlite3 /var/lib/bicycle-accounting/ledger.sqlite '.backup /path/to/private/backups/bicycle-ledger.sqlite'
sqlite3 /path/to/private/backups/bicycle-ledger.sqlite 'PRAGMA integrity_check;'
```

## Run the checks

```sh
node --test test/accounting.test.mjs
python3 test/native.py
```

The native test uses `build/fork-source/bin` from this fork by default. Set `BICYCLE_NATIVE_BIN` to change it. It starts an isolated, fixed-difficulty local regtest, uses disposable wallets, mines test funds, and posts a confirmed payment in a temporary ledger. Use `python3 test/native.py --network all` to also verify isolated mainnet and testnet genesis, wallet, and block-template behavior.
