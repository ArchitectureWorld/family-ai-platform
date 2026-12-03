"""Fixture-only original-location barriers for the two existing admin issuers.

Path-existence protocol, not flock. Journal hash is a label, not authorization.
No CLI, credential access, copied-lock adoption, swap mapping or crash cleanup.
Same-UID/privileged mutation is outside this cooperative barrier's protection.
"""
import json
import os
from pathlib import PurePosixPath
import re
import secrets
import stat


class Failure(Exception):
    def __init__(self, code='ADMIN_BARRIER_INVALID', created_count=0):
        super().__init__(code)
        self.created_count = created_count


def _identity(info):
    return (info.st_dev, info.st_ino)


def _protected(info, directory=False):
    return (info.st_uid == 1000 and info.st_gid == 1000
            and stat.S_IMODE(info.st_mode) == (0o700 if directory else 0o600)
            and (stat.S_ISDIR(info.st_mode) if directory else
                 stat.S_ISREG(info.st_mode) and info.st_nlink == 1))


def _request(value):
    fields = {'scope', 'runtimeRoot', 'activationRelativePath', 'rootIdentity',
              'parentIdentity', 'releaseId', 'journalSha256'}
    if type(value) is not dict or set(value) != fields:
        raise Failure()
    if value['scope'] != 'fixture-rehearsal':
        raise Failure('ADMIN_BARRIER_FORMAL_UNSUPPORTED')
    root, relative = value['runtimeRoot'], value['activationRelativePath']
    if (not isinstance(root, str) or '\0' in root or not root.startswith('/')
            or root.startswith('//') or root == '/' or os.path.normpath(root) != root):
        raise Failure()
    if (not isinstance(relative, str) or len(relative) > 512 or '\0' in relative
            or str(PurePosixPath(relative)) != relative or relative.startswith('/')
            or any(p in ('', '.', '..') for p in relative.split('/'))
            or relative.endswith('.lock')):
        raise Failure()
    for field in ('rootIdentity', 'parentIdentity'):
        pair = value[field]
        if type(pair) is not list or len(pair) != 2 or any(type(n) is not int or n < 0 for n in pair):
            raise Failure()
    if (not isinstance(value['releaseId'], str)
            or not re.fullmatch(r'[a-z0-9][a-z0-9._-]{2,63}', value['releaseId'])
            or not isinstance(value['journalSha256'], str)
            or not re.fullmatch(r'[0-9a-f]{64}', value['journalSha256'])):
        raise Failure()
    return root, os.path.join(root, relative)


class Lease:
    def __init__(self, request, root, activation):
        self._pid = os.getpid()
        self._root, self._activation = root, activation
        self._parent = os.path.dirname(activation)
        self._root_identity = tuple(request['rootIdentity'])
        self._parent_identity = tuple(request['parentIdentity'])
        self._root_fd = self._parent_fd = -1
        self._records = []
        self._complete = False
        self._closed = False
        self._failed = False

    def _dirs(self):
        if self._closed or self._failed or os.getpid() != self._pid:
            raise Failure()
        for path, fd, expected in ((self._root, self._root_fd, self._root_identity),
                                   (self._parent, self._parent_fd, self._parent_identity)):
            if os.path.realpath(path) != path:
                raise Failure()
            opened, current = os.fstat(fd), os.stat(path, follow_symlinks=False)
            if not _protected(opened, True) or not _protected(current, True) or _identity(opened) != expected or _identity(current) != expected:
                raise Failure()
        # Validate every directory beneath the root, including intermediate ones.
        path = self._parent
        while path != self._root:
            if not _protected(os.stat(path, follow_symlinks=False), True):
                raise Failure()
            path = os.path.dirname(path)

    def _record(self, record):
        name, fd, identity, content = record
        opened = os.fstat(fd)
        current = os.stat(name, dir_fd=self._parent_fd, follow_symlinks=False)
        if (not _protected(opened) or not _protected(current)
                or _identity(opened) != identity or _identity(current) != identity
                or opened.st_size != len(content) or os.pread(fd, len(content) + 1, 0) != content):
            raise Failure()

    def validate(self):
        try:
            if not self._complete or len(self._records) != 2:
                raise Failure()
            self._dirs()
            for record in self._records:
                self._record(record)
            self._dirs()
        except (OSError, ValueError):
            raise Failure() from None

    def close(self):
        if self._closed:
            return
        self._closed = True
        for fd in [r[1] for r in self._records] + [self._parent_fd, self._root_fd]:
            if fd >= 0:
                os.close(fd)

    def release(self):
        try:
            # Validate BOTH before unlinking either; never remove a replacement.
            self.validate()
            for record in self._records:
                self._dirs()
                self._record(record)
                os.unlink(record[0], dir_fd=self._parent_fd)
                os.fsync(self._parent_fd)
            self.close()
        except (OSError, ValueError, Failure):
            self._failed = True
            raise Failure('ADMIN_BARRIER_RELEASE_UNCERTAIN') from None


def acquire_barrier(request):
    lease = None
    created = 0
    try:
        root, activation = _request(request)
        lease = Lease(request, root, activation)
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        lease._root_fd = os.open(root, flags)
        lease._parent_fd = os.open(os.path.dirname(activation), flags)
        lease._dirs()
        nonce = secrets.token_hex(32)
        for role, suffix in [('activation', '.lock'), ('first-setup', '.first-setup.json.lock')]:
            lease._dirs()
            name = os.path.basename(activation) + suffix
            content = (json.dumps({'version': 1, 'purpose': 'release-admin-barrier',
                        'role': role, 'releaseId': request['releaseId'],
                        'journalSha256': request['journalSha256'], 'nonce': nonce},
                        sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
            fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC,
                         0o600, dir_fd=lease._parent_fd)
            created += 1
            record = (name, fd, _identity(os.fstat(fd)), content)
            lease._records.append(record)
            if not _protected(os.fstat(fd)):
                raise Failure()
            offset = 0
            while offset < len(content):
                written = os.write(fd, content[offset:])
                if written <= 0:
                    raise Failure()
                offset += written
            os.fsync(fd)
            lease._dirs()
            lease._record(record)
            os.fsync(lease._parent_fd)
        lease._complete = True
        lease.validate()
        return lease
    except (OSError, ValueError, TypeError, Failure):
        if lease is not None:
            lease.close()
        # Retain partial/unknown files. No acquisition error authorizes unlink.
        raise Failure('ADMIN_BARRIER_ACQUIRE_FAILED', created) from None
