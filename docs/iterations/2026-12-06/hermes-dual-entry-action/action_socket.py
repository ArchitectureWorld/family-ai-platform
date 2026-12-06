"""Local-only framed JSON transport for the typed operation service."""
import json
import os
import socket
import stat
import struct
import time

_MAX=4096

def _map(pairs):
    result={}
    for key,value in pairs:
        if key in result: raise ValueError("duplicate field")
        result[key]=value
    return result

def _read(sock,n):
    parts=[]
    while n:
        part=sock.recv(n)
        if not part: raise ValueError("incomplete frame")
        parts.append(part)
        n-=len(part)
    return b"".join(parts)

def _recv(sock):
    n=int.from_bytes(_read(sock,4),"big")
    if not 0<n<=_MAX: raise ValueError("invalid frame length")
    return json.loads(_read(sock,n).decode("utf-8"),object_pairs_hook=_map,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError("invalid constant")))

def _send(sock,obj):
    data=json.dumps(obj,ensure_ascii=True,separators=(",",":"),allow_nan=False).encode()
    if not 0<len(data)<=_MAX: raise ValueError("invalid frame length")
    sock.sendall(len(data).to_bytes(4,"big")+data)

def serve_connection(sock,service,allowed_uids,clock=time.time):
    with sock:
        sock.settimeout(2)
        _,uid,_=struct.unpack("3i",sock.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize("3i")))
        if uid not in allowed_uids: return
        try: frame=_recv(sock)
        except (OSError,ValueError,RecursionError): return
        result=service.run(frame,int(clock()))
        try: _send(sock,result)
        except (OSError,ValueError,RecursionError,TypeError): return

def listen(path):
    # Requires deployment-owned 0700 directory. Existing sockets are never unlinked implicitly.
    directory=os.path.dirname(path)
    s=os.stat(directory,follow_symlinks=False)
    if not stat.S_ISDIR(s.st_mode) or s.st_uid!=os.geteuid() or s.st_mode&0o077:
        raise PermissionError("private socket directory required")
    listener=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
    try:
        listener.bind(path)
        os.chmod(path,0o600,follow_symlinks=False)
        listener.listen(8)
        return listener
    except BaseException:
        listener.close()
        raise

def submit(path,frame):
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as sock:
        sock.settimeout(3)
        sock.connect(path)
        _send(sock,frame)
        # Missing receipt is uncertain, never retry an action automatically here.
        return _recv(sock)
