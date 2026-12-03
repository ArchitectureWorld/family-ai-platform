#!/usr/bin/env python3
"""Bounded read-only provider billing collector; never runs in the chat path."""
import argparse
from contextlib import contextmanager
import fcntl
import signal
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import json
import os
from pathlib import Path
import re
import stat
import sys
import secrets
import time
import unicodedata
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import build_opener, HTTPRedirectHandler, Request

MAX_BYTES = 1024 * 1024
ENDPOINTS = {
    'openai': 'https://api.openai.com/v1/organization/costs',
    'deepseek': 'https://api.deepseek.com/user/balance',
    'openrouter': 'https://openrouter.ai/api/v1/credits',
}

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def remaining(deadline, clock):
    budget = deadline - clock()
    if budget <= 0:
        raise TimeoutError('collection_budget_exhausted')
    return min(15, budget)


def request_json(url, key, *, deadline=None, clock=time.monotonic):
    deadline = clock() + 30 if deadline is None else deadline
    # URLs are built exclusively from constants above, never from configuration.
    request = Request(url, headers={'Authorization': 'Bearer ' + key, 'Accept': 'application/json'})
    with build_opener(NoRedirect()).open(request, timeout=remaining(deadline, clock)) as response:
        raw = bytearray()
        while True:
            timeout = remaining(deadline, clock)
            # urllib HTTPResponse exposes its socket through the buffered reader.
            # Tighten the timeout before each single raw read, not a read(n) that
            # can wait indefinitely for n slowly-dripping bytes.
            socket = getattr(getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None)
            if socket is not None:
                socket.settimeout(timeout)
            chunk = response.read1(min(16384, MAX_BYTES + 1 - len(raw)))
            remaining(deadline, clock)
            if not chunk:
                break
            raw.extend(chunk)
            if len(raw) > MAX_BYTES:
                raise ValueError('invalid_response')
    return json.loads(raw)


def iso(value):
    return value.astimezone(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def number(value):
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError('invalid_response')
    try:
        result = Decimal(str(value))
    except InvalidOperation:
        raise ValueError('invalid_response') from None
    if not result.is_finite() or abs(result) > Decimal('1000000000000'):
        raise ValueError('invalid_response')
    return result


def read_key(path):
    if not isinstance(path, str) or not os.path.isabs(path):
        raise PermissionError('credentials_unavailable')
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise PermissionError('credentials_unavailable') from None
    with os.fdopen(fd, 'rb') as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise PermissionError('credentials_unavailable')
        data = file.read(8193)
    if len(data) > 8192:
        raise PermissionError('credentials_unavailable')
    key = data.decode('ascii').strip()
    if not key or any(c.isspace() or ord(c) < 33 or ord(c) > 126 for c in key):
        raise PermissionError('credentials_unavailable')
    return key


def openai_costs(key, now, request):
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    query = {'start_time': int(start.timestamp()), 'end_time': int(now.timestamp()), 'bucket_width': '1d', 'limit': 31}
    if query['end_time'] <= query['start_time']:
        raise ValueError('invalid_response')
    total = Decimal(0)
    seen = set()
    intervals = []
    for _ in range(64):
        data = request(ENDPOINTS['openai'] + '?' + urlencode(query), key)
        if not isinstance(data, dict) or not isinstance(data.get('data'), list) or type(data.get('has_more')) is not bool:
            raise ValueError('invalid_response')
        for bucket in data['data']:
            if not isinstance(bucket, dict) or not isinstance(bucket.get('results'), list):
                raise ValueError('invalid_response')
            lower, upper = bucket.get('start_time'), bucket.get('end_time')
            # Daily buckets may describe the full current UTC day even though
            # the query itself ends at the collection instant.
            day_ceiling = ((query['end_time'] + 86399) // 86400) * 86400
            if (type(lower) is not int or type(upper) is not int or
                    not query['start_time'] <= lower < query['end_time'] or
                    not lower < upper <= day_ceiling or upper - lower > 86400 or
                    any(lower < prior_end and upper > prior_start for prior_start, prior_end in intervals)):
                raise ValueError('invalid_response')
            intervals.append((lower, upper))
            for row in bucket['results']:
                amount = row['amount']
                if amount['currency'] != 'usd':
                    raise ValueError('invalid_response')
                total += number(amount['value'])
        if not data['has_more']:
            return {'value': float(number(str(total))), 'currency': 'USD', 'periodStart': iso(start), 'periodEnd': iso(now)}
        cursor = data.get('next_page')
        if not isinstance(cursor, str) or not cursor or len(cursor) > 2048 or cursor in seen:
            raise ValueError('invalid_response')
        seen.add(cursor)
        query['page'] = cursor
    raise ValueError('invalid_response')


def collect_account(account, now, request=None, *, deadline=None, clock=time.monotonic):
    row = {key: account[key] for key in ('accountId', 'displayName', 'provider')}
    row.update(status='not_configured', remainingCredit=None, monthlySpend=None, collectedAt=None, problemCode='credentials_missing')
    deadline = min(deadline, clock() + 30) if deadline is not None else clock() + 30
    transport = request
    def bounded_request(url, key):
        remaining(deadline, clock)
        result = (transport(url, key) if transport is not None else
                  request_json(url, key, deadline=deadline, clock=clock))
        remaining(deadline, clock)
        return result
    request = bounded_request
    try:
        remaining(deadline, clock)
        if not account.get('credentialFile'):
            return row
        key = read_key(account['credentialFile'])
        provider = account['provider']
        if provider == 'openai':
            row['monthlySpend'] = openai_costs(key, now, request)
        elif provider == 'deepseek':
            data = request(ENDPOINTS[provider], key)
            currency = account.get('currency', 'USD')
            matches = [entry for entry in data['balance_infos'] if entry['currency'] == currency]
            if len(matches) != 1:
                raise ValueError('invalid_response')
            row['remainingCredit'] = {'value': float(number(matches[0]['total_balance'])), 'currency': currency}
        else:
            data = request(ENDPOINTS[provider], key)['data']
            balance = number(data['total_credits']) - number(data['total_usage'])
            row['remainingCredit'] = {'value': float(number(str(balance))), 'currency': 'USD'}
        row.update(status='ready', collectedAt=iso(now), problemCode=None)
    except HTTPError as error:
        code = 'permission_required' if error.code in (401, 403) else 'upstream_unavailable'
        row.update(status='permission_required' if code == 'permission_required' else 'unavailable', problemCode=code)
    except (PermissionError, FileNotFoundError, UnicodeError):
        row.update(status='permission_required', problemCode='permission_required')
    except (ValueError, KeyError, TypeError, IndexError, InvalidOperation):
        row.update(status='unavailable', problemCode='invalid_response')
    except Exception:
        # Never serialize exception text, request URLs, paths or provider bodies.
        row.update(status='unavailable', problemCode='upstream_unavailable')
    if row['status'] != 'ready':
        row.update(remainingCredit=None, monthlySpend=None)
    return row


def validate_config(config):
    if not isinstance(config, dict) or set(config) != {'accounts'} or not isinstance(config['accounts'], list) or len(config['accounts']) > 32:
        raise ValueError('invalid_configuration')
    seen = set()
    for account in config['accounts']:
        if not isinstance(account, dict) or set(account) - {'accountId', 'displayName', 'provider', 'credentialFile', 'currency'}:
            raise ValueError('invalid_configuration')
        account_id, label = account.get('accountId'), account.get('displayName')
        if not isinstance(account_id, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', account_id) or account_id in seen:
            raise ValueError('invalid_configuration')
        if not isinstance(label, str) or not 1 <= len(label) <= 80 or not all(unicodedata.category(c)[0] in 'LN' or c in ' _().+-' for c in label):
            raise ValueError('invalid_configuration')
        if account.get('provider') not in ENDPOINTS or account.get('currency', 'USD') not in ('USD', 'CNY'):
            raise ValueError('invalid_configuration')
        if account.get('provider') != 'deepseek' and account.get('currency', 'USD') != 'USD':
            raise ValueError('invalid_configuration')
        if 'credentialFile' in account and (not isinstance(account['credentialFile'], str) or not os.path.isabs(account['credentialFile'])):
            raise ValueError('invalid_configuration')
        seen.add(account_id)


def collect(config, now=None, request=None, *, clock=time.monotonic):
    validate_config(config)
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    deadline = clock() + 180
    return {'protocolVersion': 1, 'sampledAt': iso(now),
            'accounts': [collect_account(account, now, request, deadline=deadline, clock=clock)
                         for account in config['accounts']]}


def check_directory(info, *, output=False):
    uid = os.geteuid()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, uid):
        raise PermissionError('directory_unavailable')
    if output:
        if info.st_uid != uid or info.st_mode & 0o022:
            raise PermissionError('directory_unavailable')
    elif info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX:
        # A trusted-owner sticky ancestor (e.g. root-owned /tmp) prevents
        # other users from replacing the next root/current-user-owned child.
        raise PermissionError('directory_unavailable')


@contextmanager
def trusted_output_directory(path):
    path = Path(path)
    if '..' in path.parts:
        raise PermissionError('directory_unavailable')
    path = Path(os.path.abspath(path))
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open('/', flags)
    try:
        for component in path.parent.parts[1:]:
            check_directory(os.fstat(directory))
            child = os.open(component, flags, dir_fd=directory)
            os.close(directory)
            directory = child
        check_directory(os.fstat(directory), output=True)
        yield directory, path.name
    finally:
        os.close(directory)


def write_snapshot(path, snapshot):
    # All file operations remain relative to the validated directory inode,
    # never reopening a string path after checking its owner/mode.
    with trusted_output_directory(path) as (directory, name):
        temporary = '.provider-costs-' + secrets.token_hex(16)
        fd = None
        created = False
        try:
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            created = True
            file = os.fdopen(fd, 'w', encoding='utf-8')
            fd = None
            with file:
                json.dump(snapshot, file, ensure_ascii=False, allow_nan=False)
                file.write('\n')
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
        finally:
            if fd is not None:
                os.close(fd)
            if created:
                try:
                    os.unlink(temporary, dir_fd=directory)
                except FileNotFoundError:
                    pass


def read_config(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise PermissionError('configuration_unavailable')
        if info.st_size > MAX_BYTES:
            raise ValueError('invalid_configuration')
        raw = file.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError('invalid_configuration')
    return json.loads(raw)


@contextmanager
def output_lock(path):
    # The containing directory is protected as well as the lock inode:
    # another UID must not be able to unlink a held lock and recreate it.
    with trusted_output_directory(path) as (directory, name):
        fd = os.open(name + '.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise PermissionError('lock_unavailable')
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            # Never unlink: future collectors must lock this same inode.
            os.close(fd)


def run_once(config_path, output_path):
    try:
        snapshot = collect(read_config(config_path))
        write_snapshot(output_path, snapshot)
        return 0 if all(a['status'] in ('ready', 'not_configured') for a in snapshot['accounts']) else 2
    except Exception:
        print('Provider costs collection failed; check protected configuration and output access.', file=sys.stderr)
        return 1


def run_watch(config_path, output_path, interval_seconds=300, *, sleep=None):
    if type(interval_seconds) is not int or not 60 <= interval_seconds <= 600:
        raise ValueError('invalid_interval')
    sleep = time.sleep if sleep is None else sleep
    with output_lock(output_path):
        while True:
            run_once(config_path, output_path)
            # Delay after completion: long collections never overlap, create
            # catch-up bursts, or reduce the upstream request spacing.
            sleep(interval_seconds)


def stop_collection(_signum, _frame):
    # BaseException propagates through the collector's sanitized error handling.
    # Context managers/finally blocks still close responses, files and the lock.
    raise KeyboardInterrupt()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--watch', action='store_true', help='Collect repeatedly until SIGINT/SIGTERM; no service is installed.')
    parser.add_argument('--interval-seconds', type=int, default=300, help='Watch delay after each cycle, 60..600 seconds (default 300).')
    args = parser.parse_args()
    if not 60 <= args.interval_seconds <= 600:
        parser.error('interval must be between 60 and 600 seconds')
    previous_term = signal.signal(signal.SIGTERM, stop_collection)
    previous_int = signal.signal(signal.SIGINT, stop_collection)
    try:
        if args.watch:
            run_watch(args.config, args.output, args.interval_seconds)
            return 0
        with output_lock(args.output):
            return run_once(args.config, args.output)
    except KeyboardInterrupt:
        return 0
    except Exception:
        print('Provider costs collection failed; check protected configuration and output access.', file=sys.stderr)
        return 1
    finally:
        signal.signal(signal.SIGTERM, previous_term)
        signal.signal(signal.SIGINT, previous_int)


if __name__ == '__main__':
    sys.exit(main())
