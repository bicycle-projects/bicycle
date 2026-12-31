#!/usr/bin/env python3
"""Verify native Bicycle settlement on isolated nodes and post a regtest payment."""

import argparse
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
from secrets import token_hex
import socket
import subprocess
from tempfile import TemporaryDirectory
import time
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4


APP = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get('BICYCLE_NATIVE_BIN', APP.parents[1] / 'build/fork-source/bin')).resolve()
NETWORKS = {
    'mainnet': ('9f14730a39d911edf3870ddbe8d666bb7e54f64f3c68249efe87cf27facf78ba', []),
    'testnet': ('3058cc734b46130971964fd85ecc9992895bbab65a4f1f06a0f3ee296aa67fbe', ['--testnet']),
    'fakechain': ('0d750233eac29b1a44f33c402affabb92f3a84757b6d36537f477d24a8e4e454', ['--regtest']),
}
AMOUNT = 2_500_000_000_001
HTTP = build_opener(ProxyHandler({}))


def unused_ports(count):
    with ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(count)]
        for listener in sockets:
            listener.bind(('127.0.0.1', 0))
        return [listener.getsockname()[1] for listener in sockets]


@contextmanager
def run(command, directory, label, env=None):
    with (directory / f'{label}.log').open('w+') as log:
        process = subprocess.Popen(command, cwd=directory, stdin=subprocess.DEVNULL, stdout=log, stderr=log, env=env)
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def payload(method, params):
    return {'jsonrpc': '2.0', 'id': 'native-accounting-test', 'method': method, 'params': params or {}}


def http(url, data=None, headers=None):
    request = Request(url, data=json.dumps(data).encode() if data is not None else None,
                      headers={'Content-Type': 'application/json', **(headers or {})})
    with HTTP.open(request, timeout=45) as response:
        return json.load(response)


def ready(callback, process):
    for _ in range(80):
        if process.poll() is not None:
            break
        try:
            return callback()
        except (OSError, RuntimeError):
            time.sleep(0.25)
    raise RuntimeError('A temporary Bicycle test service did not become ready.')


def expect(status, callback):
    try:
        callback()
    except HTTPError as error:
        if error.code == status:
            return
        raise RuntimeError(f'Expected HTTP {status}, got HTTP {error.code}: {error.read().decode()}') from None
    raise RuntimeError(f'Expected HTTP {status}.')


def check_network(network):
    os.umask(0o077)
    genesis, network_args = NETWORKS[network]
    development = network == 'fakechain'
    p2p, daemon_port, wallet_port, verifier_port, api_port = unused_ports(5)
    daemon_url = f'http://127.0.0.1:{daemon_port}/json_rpc'
    api_url = f'http://127.0.0.1:{api_port}/api/v1'
    provision, owner, reviewer = (prefix + token_hex(32) for prefix in ('bap_', 'bac_', 'bac_'))
    password = token_hex(32)

    with TemporaryDirectory(prefix='bicycle-native-accounting-') as temporary, ExitStack() as stack:
        root = Path(temporary)
        mining_args = ['--keep-fakechain', '--fixed-difficulty', '1'] if development else []
        node = stack.enter_context(run([str(BIN / 'bicycled'), *network_args, *mining_args, '--config-file', '/dev/null',
            '--offline', '--disable-dns-checkpoints', '--no-zmq', '--no-igd', '--non-interactive',
            '--p2p-bind-ip', '127.0.0.1', '--p2p-bind-port', str(p2p), '--rpc-bind-ip', '127.0.0.1', '--rpc-bind-port',
            str(daemon_port), '--rpc-ssl', 'disabled', '--data-dir', str(root / 'chain')], root, 'daemon'))

        def daemon(method, params=None):
            result = http(daemon_url, payload(method, params)).get('result')
            if result is None or result.get('status', 'OK') != 'OK':
                raise RuntimeError(f'Bicycle daemon rejected {method}.')
            return result

        info = ready(lambda: daemon('get_info'), node)
        assert info['nettype'] == network and info['offline'] and not info['update_available']
        assert daemon('get_block_header_by_height', {'height': 0})['block_header']['hash'] == genesis
        anchor = daemon('bicycle_tx_status', {'network': genesis})
        assert anchor['state'] == 'ready' and anchor['tip_hash'] == genesis
        foreign = NETWORKS['testnet' if network == 'mainnet' else 'mainnet'][0]
        assert 'error' in http(daemon_url, payload('bicycle_tx_status', {'network': foreign}))
        updated = http(f'http://127.0.0.1:{daemon_port}/update', {'command': 'check', 'path': ''})
        assert updated['update'] is False and 'signed Bicycle release' in updated['status']

        def wallet_service(port, name):
            directory = root / name
            directory.mkdir()
            login = name + ':' + token_hex(32)
            config = directory / 'wallet.conf'
            config.write_text(f'rpc-bind-ip=127.0.0.1\nrpc-bind-port={port}\nrpc-login={login}\n'
                              f'rpc-ssl=disabled\ndaemon-address=http://127.0.0.1:{daemon_port}\ndaemon-ssl=disabled\n'
                              f'wallet-dir={directory}\nshared-ringdb-dir={directory / "ringdb"}\n')
            curl = directory / 'curl.conf'
            curl.write_text(f'digest\nuser = "{login}"\n')
            process = stack.enter_context(run([str(BIN / 'monero-wallet-rpc'), *network_args, '--config-file', str(config)], directory, name))

            def wallet(method, params=None):
                invocation = subprocess.run(['curl', '-q', '--config', str(curl), '--noproxy', '*', '--fail', '--silent',
                    '--max-time', '40', '--header', 'Content-Type: application/json', '--data-binary', '@-',
                    f'http://127.0.0.1:{port}/json_rpc'], input=json.dumps(payload(method, params)), capture_output=True, text=True)
                if invocation.returncode:
                    raise RuntimeError(f'Native wallet call {method} failed.')
                response = json.loads(invocation.stdout)
                if 'error' in response:
                    raise RuntimeError(f'Native wallet rejected {method}: {response["error"]["message"]}')
                return response['result']

            ready(lambda: wallet('get_version'), process)
            return wallet, curl

        wallet, _ = wallet_service(wallet_port, 'test-wallet')
        verifier, curl = wallet_service(verifier_port, 'test-verifier')
        wallet('create_wallet', {'filename': 'treasury', 'password': password, 'language': 'English'})
        recipient = wallet('get_address', {'account_index': 0})['address']
        assert wallet('validate_address', {'address': recipient})['nettype'] == network
        unknown = {'network': genesis, 'txid': 'd' * 64, 'address': recipient,
            'message': f'bicycle-invoice-v1-{uuid4()}', 'signature': 'X' * 100}
        checked = wallet('bicycle_verify_receipt', unknown)
        assert not checked['good'] and checked['anchor']['state'] == 'missing'
        try:
            wallet('bicycle_verify_receipt', {**unknown, 'network': foreign})
        except RuntimeError as error:
            assert "does not match the wallet's chain" in str(error)
        else:
            raise AssertionError('The Bicycle wallet accepted a foreign genesis.')

        if not development:
            template = daemon('get_block_template', {'wallet_address': recipient, 'reserve_size': 8})
            assert template['height'] == 1 and template['prev_hash'] == genesis and template['expected_reward'] > 0
            print(f'{network}: genesis, native wallet settlement, and a height-one mining template passed.')
            return

        verifier('generate_from_keys', {'filename': 'verifier', 'address': recipient, 'password': password,
            'viewkey': wallet('query_key', {'key_type': 'view_key'})['key'], 'restore_height': 0})
        secret = root / 'provision'
        secret.write_text(provision)
        env = {**os.environ, 'BICYCLE_ACCOUNTING_MODE': 'local', 'BICYCLE_ACCOUNTING_NETWORK': network,
            'BICYCLE_ACCOUNTING_PORT': str(api_port), 'BICYCLE_ACCOUNTING_DATA': str(root / 'books'),
            'BICYCLE_ACCOUNTING_PROVISION_KEY_FILE': str(secret), 'BICYCLE_ACCOUNTING_DAEMON_RPC': daemon_url,
            'BICYCLE_ACCOUNTING_WALLET_RPC': f'http://127.0.0.1:{verifier_port}/json_rpc', 'BICYCLE_ACCOUNTING_WALLET_CURL_FILE': str(curl)}
        app = stack.enter_context(run(['node', str(APP / 'server.mjs')], root, 'accounting', env))
        ready(lambda: http(f'http://127.0.0.1:{api_port}/healthz'), app)

        def api(path, data=None, token=owner):
            return http(api_url + path, data, {'Authorization': 'Bearer ' + token, 'Idempotency-Key': token_hex(16)})

        institution = api('/institutions', {'name': 'Native Books', 'owner': 'Maker', 'currency': 'BICYCLE',
            'token': owner, 'confirmations': 2}, provision)['institution']['id']
        book = '/institutions/' + institution
        api(book + '/members', {'name': 'Checker', 'role': 'reviewer', 'token': reviewer})
        challenge = api(book + '/wallet/challenge', {'address': recipient})['challenge']
        view_signature = wallet('sign', {'data': challenge, 'signature_type': 'view'})['signature']
        expect(422, lambda: api(book + '/wallet/verify', {'signature': view_signature}))
        signature = wallet('sign', {'data': challenge, 'signature_type': 'spend'})['signature']
        assert api(book + '/wallet/verify', {'signature': signature})['address'] == recipient
        wallet('close_wallet')
        wallet('create_wallet', {'filename': 'sender', 'password': password, 'language': 'English'})
        sender = wallet('get_address', {'account_index': 0})['address']
        daemon('generateblocks', {'wallet_address': sender, 'amount_of_blocks': 82})
        wallet('refresh', {'start_height': 0})
        txid = wallet('transfer', {'destinations': [{'address': recipient, 'amount': AMOUNT}], 'account_index': 0})['tx_hash']
        message = f'bicycle-invoice-v1-{uuid4()}'
        receipt = wallet('bicycle_make_receipt', {'network': genesis, 'txid': txid, 'address': recipient, 'message': message})
        expect(409, lambda: api(book + '/settlements', receipt))
        daemon('generateblocks', {'wallet_address': sender, 'amount_of_blocks': 2})
        verified = verifier('bicycle_verify_receipt', receipt)
        assert verified['good'] and verified['received'] == AMOUNT and verified['anchor']['confirmations'] >= 2
        expect(422, lambda: api(book + '/settlements', {**receipt, 'message': f'bicycle-invoice-v1-{uuid4()}'}))
        result = api(book + '/settlements', receipt)
        assert result['amount'] == str(AMOUNT) and result['state'] == 'confirmed' and result['confirmations'] >= 2
        accounts = api(book + '/accounts')['accounts']
        debit = next(account['id'] for account in accounts if account['wallet'])
        credit = next(account['id'] for account in accounts if account['type'] == 'income')
        entry = api(book + '/journals', {'currency': 'BICYCLE', 'date': '2020-01-01', 'memo': 'Native payment', 'receipt': result['id'],
            'lines': [{'account': debit, 'debit': str(AMOUNT), 'credit': '0'}, {'account': credit, 'debit': '0', 'credit': str(AMOUNT)}]})
        posted = api(book + '/journals/' + entry['id'] + '/approve', {'note': 'Verified chain receipt'}, reviewer)
        assert posted['status'] == 'posted' and posted['settlement']['blockHash'] == result['blockHash']
        report = api(book + '/reports?currency=BICYCLE&through=2020-01-01')
        assert report['balanced'] and report['totals']['income'] == str(AMOUNT)
        print('Native spend-key verification, watch-only receipt validation, transaction confirmation, and accounting posting passed.')
        seal = api(book + '/periods/close', {'through': '2020-01-01'})['seal']
        path = book + '/seals/' + seal['id']
        expect(422, lambda: api(path + '/anchor', {'txid': txid}))
        wallet('refresh', {'start_height': 0})
        params = {'network': genesis, 'root': seal['root'], 'max_fee': '0.000000000001'}
        try:
            wallet('bicycle_prepare_accounting_seal', params)
        except RuntimeError as error:
            assert 'exceeds the fee ceiling' in str(error)
        else:
            raise AssertionError('Bicycle accepted an accounting seal above its fee ceiling.')
        prepared = wallet('bicycle_prepare_accounting_seal', {**params, 'max_fee': '0.1'})
        seal_txid = prepared['tx_hash']
        assert prepared['root'] == seal['root'] and prepared['fee'] > 0
        expect(409, lambda: api(path + '/anchor', {'txid': seal_txid}))
        assert wallet('relay_tx', {'hex': prepared['tx_metadata']})['tx_hash'] == seal_txid
        pending = api(path + '/anchor', {'txid': seal_txid})['anchor']
        assert pending['state'] == 'pending' and pending['blockHeight'] is None
        daemon('generateblocks', {'wallet_address': sender, 'amount_of_blocks': 2})
        anchored = api(path + '/refresh', {})['anchor']
        assert anchored['state'] == 'confirmed' and anchored['confirmations'] >= 2
        for kind in ['export', 'proof?journal=' + entry['id']]:
            bundle = api(path + '/' + kind)
            assert bundle['anchor']['blockHash'] == anchored['blockHash'] and bundle['root'] == seal['root']
            bundle_file = root / 'bundle.json'
            bundle_file.write_text(json.dumps(bundle))
            subprocess.run(['node', str(APP / 'verify-seal.mjs'), str(bundle_file), '--transaction', seal_txid,
                            '--network', network, '--daemon', daemon_url], check=True, capture_output=True, text=True)
        print('Native accounting seal fee limit, explicit relay, mempool, confirmation and independent audit verification passed.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--network', choices=[*NETWORKS, 'all'], default='fakechain')
    selected = parser.parse_args().network
    for profile in NETWORKS if selected == 'all' else [selected]:
        check_network(profile)
