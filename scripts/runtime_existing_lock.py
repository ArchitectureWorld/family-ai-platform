"""Existing Gateway DB flock protocol only; not a release executor or global fence.

No creation, repair, CLI, commands or database-content access. Leases exclude only
cooperative Gateway DB protocol writers. Callers must revalidate path bindings
at each side-effect boundary; same-UID/privileged path mutation is not fenced.
"""
import fcntl
import os
import stat

LOCK_NAME = '.family-ai-gateway.lock'


class Failure(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _identity(info):
    return info.st_dev, info.st_ino


def _protected(info, directory=False):
    return (info.st_uid == 1000 and info.st_gid == 1000
            and stat.S_IMODE(info.st_mode) == (0o700 if directory else 0o600)
            and (stat.S_ISDIR(info.st_mode) if directory else
                 stat.S_ISREG(info.st_mode) and info.st_nlink == 1))


def _parent(path):
    if (not isinstance(path, str) or not path or '\x00' in path
            or not os.path.isabs(path) or os.path.normpath(path) != path
            or path == '/' or path.startswith('//')):
        raise Failure('INVALID')
    parent = os.path.dirname(path)
    if os.path.realpath(parent) != parent:
        raise Failure('INVALID')
    return parent


def _open(path):
    parent_fd = lock_fd = -1
    try:
        parent = _parent(path)
        parent_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        if not _protected(os.fstat(parent_fd), True):
            raise Failure('INVALID')
        # NONBLOCK avoids blocking on a malicious FIFO; validation rejects it.
        lock_fd = os.open(LOCK_NAME, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
                          dir_fd=parent_fd)
        lease = Lease(path, parent_fd, lock_fd)
        lease._validate_binding(path)
        return lease
    except (OSError, ValueError, Failure):
        if lock_fd >= 0:
            os.close(lock_fd)
        if parent_fd >= 0:
            os.close(parent_fd)
        raise Failure('INVALID') from None


class Lease:
    """Descriptor owner; do not treat construction or fields as authorization."""
    def __init__(self, path, parent_fd, lock_fd):
        self.path = path
        self.parent_fd = parent_fd
        self.lock_fd = lock_fd
        self.identity = _identity(os.fstat(parent_fd))
        self.lock_identity = _identity(os.fstat(lock_fd))
        self.closed = False

    def _validate_binding(self, path):
        if self.closed:
            raise Failure('INVALID')
        parent = _parent(path)
        directory = os.fstat(self.parent_fd)
        pathname = os.stat(parent, follow_symlinks=False)
        descriptor = os.fstat(self.lock_fd)
        anchored = os.stat(LOCK_NAME, dir_fd=self.parent_fd, follow_symlinks=False)
        if (not _protected(directory, True) or not _protected(pathname, True)
                or _identity(directory) != self.identity or _identity(pathname) != self.identity
                or not _protected(descriptor) or not _protected(anchored)
                or _identity(descriptor) != self.lock_identity
                or _identity(anchored) != self.lock_identity):
            raise Failure('INVALID')

    def validate(self, path=None):
        probe = -1
        try:
            self._validate_binding(self.path if path is None else path)
            probe = os.open(LOCK_NAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
                            dir_fd=self.parent_fd)
            if _identity(os.fstat(probe)) != self.lock_identity or not _protected(os.fstat(probe)):
                raise Failure('INVALID')
            # Independent SH must conflict. EX alone would upgrade forged SH.
            try:
                fcntl.flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                raise Failure('INVALID')
            # Prove this descriptor owns the EX, not some other holder.
            fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self._validate_binding(self.path if path is None else path)
        except (OSError, ValueError):
            raise Failure('INVALID') from None
        finally:
            if probe >= 0:
                os.close(probe)

    def _acquire(self):
        try:
            fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Failure('BUSY') from None
        except OSError:
            raise Failure('INVALID') from None
        self.validate()

    def close(self):
        if not self.closed:
            self.closed = True
            # Closing only: LOCK_UN would unlock other inherited OFD holders.
            os.close(self.lock_fd)
            os.close(self.parent_fd)


def claim_existing(path):
    lease = _open(path)
    try:
        lease._acquire()
        return lease
    except Exception:
        lease.close()
        raise


class Pair:
    def __init__(self, paths, original):
        self.paths = tuple(paths)
        self._original = tuple(original)
        self.leases = tuple(sorted(original, key=lambda lease: lease.identity))

    def validate(self, paths=None):
        paths = self.paths if paths is None else paths
        if (not isinstance(paths, (tuple, list)) or len(paths) != 2
                or any(not isinstance(path, str) for path in paths)
                or set(paths) != set(self.paths)):
            raise Failure('INVALID')
        for lease, path in zip(self._original, paths):
            lease.validate(path)

    def close(self):
        for lease in reversed(self.leases):
            lease.close()


def claim_pair(paths):
    if not isinstance(paths, (tuple, list)) or len(paths) != 2:
        raise Failure('INVALID')
    opened = []
    try:
        for path in paths:
            opened.append(_open(path))
        if (opened[0].identity == opened[1].identity
                or opened[0].lock_identity == opened[1].lock_identity):
            raise Failure('INVALID')
        pair = Pair(paths, opened)
        for lease in pair.leases:
            lease._acquire()
        pair.validate()
        return pair
    except Exception:
        for lease in reversed(opened):
            lease.close()
        raise
