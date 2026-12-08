import ctypes
import os
import select
import signal
import subprocess
import sys
import time


# A subreaper keeps even setsid()/double-fork descendants attributable after
# their original parent exits. Only this process reads the control pipe.
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
    raise OSError(ctypes.get_errno(), "PR_SET_CHILD_SUBREAPER")


def report(fd, line):
    try:
        os.write(fd, line)
        return True
    except BrokenPipeError:
        return False


child = None
control_lost = not report(1, b"ready\n")
while True:
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            empty = True
            break
        empty = False
        if pid == 0:
            break
        if pid == child:
            child = 0  # The status pipe is single-use, even if the PID is later reused.
            code = os.waitstatus_to_exitcode(status)
            try:
                if not report(4, f"{code if code >= 0 else 1}\n".encode()):
                    control_lost = True
            finally:
                os.close(4)

    if not control_lost:
        if not select.select([0], [], [], 0.1)[0]:
            continue
        command = sys.stdin.buffer.raw.readline()
        if command == b"go\n" and child is None:
            worker = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=3)
            child = worker.pid
        elif command == b"check\n":
            control_lost = not report(1, b"empty\n" if empty else b"busy\n")
        elif command == b"":
            control_lost = True
        else:
            raise RuntimeError("Test worker received an invalid control command")

    if control_lost:
        if empty:
            break
        # The Node scheduler normally reconciles these identities first.
        # On control loss, unreaped direct children cannot have recycled PIDs.
        with open(f"/proc/self/task/{os.getpid()}/children", encoding="ascii") as children:
            for child_pid in children.read().split():
                try:
                    fd = os.pidfd_open(int(child_pid))
                    try:
                        signal.pidfd_send_signal(fd, signal.SIGKILL)
                    finally:
                        os.close(fd)
                except ProcessLookupError:
                    pass
        time.sleep(0.1)
