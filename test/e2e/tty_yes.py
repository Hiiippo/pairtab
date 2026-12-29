"""Runs a command in a terminal of its own and answers its yes/no question, as a person would.
    python3 test/e2e/tty_yes.py <command> [args...]
"""
import os
import pty
import select
import signal
import sys
import time

# Hermes prints the question through Rich, which swallows its "[y/N]": match the words only.
# An empty answer takes the installer's default.
ANSWERS = {b"Grant these capabilities?": b"y\n", b"Type yes to go on": b"yes\n",
           b"Add it to which?": b"\n", b"Turn on side panel chat for them?": b"\n"}

pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
seen, answered, deadline = b"", {}, time.monotonic() + 600
while True:
    if not select.select([fd], [], [], 1)[0]:
        if time.monotonic() > deadline:
            os.killpg(pid, signal.SIGKILL)
            sys.exit("timed out waiting for the command")
        continue
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    sys.stdout.buffer.write(data)
    sys.stdout.flush()
    seen += data
    for question, answer in ANSWERS.items():
        if seen.count(question) > answered.get(question, 0):  # once for each time it is asked
            os.write(fd, answer)
            answered[question] = seen.count(question)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
