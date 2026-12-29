"""Filter one Mac USB UART. Only the private parent pipe receives session IDs."""
import fcntl
import os
import re
import select
import stat
import sys
import termios as tty

ANSI = re.compile(rb'\x1b\[[0-9;]*[mK]')
SESSION = re.compile(rb'I \(\d+\) WS: Session ID: ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})')


def event(line):
    line = ANSI.sub(b'', line).strip()
    match = SESSION.fullmatch(line)
    if match:
        return 'session ' + match[1].decode('ascii')
    if re.fullmatch(rb'I \(\d+\) Application: STATE: starting', line):
        return 'restart'
    if re.fullmatch(rb'I \(\d+\) Application: STATE: idle', line):
        return 'idle'


def monitor(path):
    if not re.fullmatch(r'/dev/cu\.usbserial-[a-zA-Z0-9_-]+', path):
        raise ValueError()
    fd = os.open(path, os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK | os.O_NOFOLLOW)
    before = None
    try:
        info = os.fstat(fd)
        if not stat.S_ISCHR(info.st_mode) or not os.isatty(fd):
            raise ValueError()
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.ioctl(fd, tty.TIOCEXCL)
        before = tty.tcgetattr(fd)
        attrs = tty.tcgetattr(fd)
        attrs[0] = attrs[1] = attrs[3] = 0
        attrs[2] = (attrs[2] & ~(tty.CSIZE | tty.CSTOPB | tty.PARENB | tty.CRTSCTS)) | tty.CS8 | tty.CLOCAL | tty.CREAD
        attrs[4] = attrs[5] = tty.B115200
        attrs[6][tty.VMIN], attrs[6][tty.VTIME] = 1, 0
        tty.tcsetattr(fd, tty.TCSAFLUSH, attrs)
        print('ready', flush=True)
        buf = b''
        while True:
            readable = select.select([fd, sys.stdin], [], [], 0.25)[0]
            if sys.stdin in readable or not os.path.samestat(info, os.stat(path)):
                return
            if fd not in readable:
                continue
            try:
                data = os.read(fd, 4096)
            except BlockingIOError:
                continue
            if not data:
                return
            buf += data
            while b'\n' in buf:
                line, buf = buf.split(b'\n', 1)
                tag = event(line)
                if tag:
                    print(tag, flush=True)
            if len(buf) > 4096:
                buf = b'!'
    finally:
        try:
            if before is not None:
                tty.tcsetattr(fd, tty.TCSANOW, before)
                fcntl.ioctl(fd, tty.TIOCNXCL)
        finally:
            os.close(fd)


if __name__ == '__main__':
    try:
        # Never echo a live session to a terminal or a file.
        if not stat.S_ISSOCK(os.fstat(sys.stdout.fileno()).st_mode):
            sys.exit(1)
        monitor(sys.argv[1])
    except Exception:
        sys.exit(1)
