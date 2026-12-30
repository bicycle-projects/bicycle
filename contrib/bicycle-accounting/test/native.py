#!/usr/bin/env python3
"""Exercise the accounting API with native wallets on an isolated Bicycle regtest."""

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
GENESIS = '0d750233eac29b1a44f33c402affabb92f3a84757b6d36537f477d24a8e4e454'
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


def main():
    os.umask(0o077)
    p2p, daemon_port, wallet_port, verifier_port, api_port = unused_ports(5)
    daemon_url = f'http://127.0.0.1:{daemon_port}/json_rpc'
    api_url = f'http://127.0.0.1:{api_port}/api/v1'
    provision, owner, reviewer = (prefix + token_hex(32) for prefix in ('bap_', 'bac_', 'bac_'))
    password = token_hex(32)

    with TemporaryDirectory(prefix='bicycle-native-accounting-') as temporary, ExitStack() as stack:
        root = Path(temporary)
        node = stack.enter_context(run([str(BIN / 'bicycled'), '--config-file', '/dev/null', '--regtest', '--keep-fakechain',
            '--fixed-difficulty', '1', '--offline', '--disable-dns-checkpoints', '--no-zmq', '--no-igd',
            '--non-interactive', '--check-updates', 'disabled',
            '--p2p-bind-ip', '127.0.0.1', '--p2p-bind-port', str(p2p), '--rpc-bind-ip', '127.0.0.1', '--rpc-bind-port',
            str(daemon_port), '--rpc-ssl', 'disabled', '--data-dir', str(root / 'chain')], root, 'daemon'))

        def daemon(method, params=None):
            result = http(daemon_url, payload(method, params)).get('result')
            if not result or result.get('status') != 'OK':
                raise RuntimeError(f'Bicycle daemon rejected {method}.')
            return result

        info = ready(lambda: daemon('get_info'), node)
        assert info['nettype'] == 'fakechain'
        assert daemon('get_block_header_by_height', {'height': 0})['block_header']['hash'] == GENESIS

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
            process = stack.enter_context(run([str(BIN / 'monero-wallet-rpc'), '--regtest', '--config-file', str(config)], directory, name))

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
        verifier('generate_from_keys', {'filename': 'verifier', 'address': recipient, 'password': password,
            'viewkey': wallet('query_key', {'key_type': 'view_key'})['key'], 'restore_height': 0})
        secret = root / 'provision'
        secret.write_text(provision)
        env = {**os.environ, 'BICYCLE_ACCOUNTING_MODE': 'local', 'BICYCLE_ACCOUNTING_NETWORK': 'fakechain',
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
        proof = wallet('get_tx_proof', {'txid': txid, 'address': recipient, 'message': message})
        receipt = {'kind': 'bicycle-payment-receipt', 'version': 1, 'network': GENESIS,
                   'txid': txid, 'address': recipient, 'message': message, 'signature': proof['signature']}
        expect(409, lambda: api(book + '/settlements', receipt))
        daemon('generateblocks', {'wallet_address': sender, 'amount_of_blocks': 2})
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


if __name__ == '__main__':
    main()
