"""2026-11-29 外部评审对应的回归测试：父进程看门狗、流式中断、models 精确放行。"""

import importlib
import os
import sys
import tempfile
import unittest
from pathlib import Path

SIDECAR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SIDECAR))

MODULES = (
    'config', 'crypto', 'util', 'admin', 'clients', 'memory', 'migrations',
    'outbox', 'persona', 'prompt', 'patch_manager', 'scope', 'selftest',
    'sync', 'turns', 'telemetry', 'memories', 'mcp_register', 'hub',
)


class _FakeWfile:
    """第一次写成功、第二次抛 BrokenPipe，模拟客户端看到半截就断开。"""

    def __init__(self, fail_at: int = 2):
        self.calls = 0
        self.fail_at = fail_at

    def write(self, line):
        self.calls += 1
        if self.calls >= self.fail_at:
            raise BrokenPipeError()

    def flush(self):
        pass


class _FakeResp:
    def __init__(self, lines):
        self.lines = lines
        self.closed = False

    def __iter__(self):
        return iter(self.lines)

    def close(self):
        self.closed = True


class ReviewFixTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='hub_review_'))
        os.environ['HUB_DATA_DIR'] = str(self.tmp)
        for name in MODULES:
            sys.modules.pop(name, None)
        self.hub = importlib.import_module('hub')
        self.scheduled = []
        self._old_schedule = self.hub.memory.schedule_memory_job
        self.hub.memory.schedule_memory_job = lambda *a, **k: self.scheduled.append((a, k))

    def tearDown(self):
        self.hub.memory.schedule_memory_job = self._old_schedule

    def test_pid_alive(self):
        self.assertTrue(self.hub._pid_alive(os.getpid()))
        self.assertFalse(self.hub._pid_alive(999999))

    def test_models_are_exempt_only_exact_path(self):
        h = object.__new__(self.hub.Handler)
        h.headers = {}
        h.path = '/v1/models?x=1'
        self.assertTrue(h._admin_ok())
        h.path = '/v1/models/evil'
        self.assertFalse(h._admin_ok())

    def _handler(self):
        h = object.__new__(self.hub.Handler)
        h.wfile = _FakeWfile()
        h.close_connection = False
        h._trace = ''
        h.send_response = lambda *a: None
        h.send_header = lambda *a: None
        h.end_headers = lambda: None
        return h

    def test_stream_disconnect_does_not_write_memory(self):
        resp = _FakeResp([
            b'data: {"choices":[{"delta":{"content":"\\u7b2c\\u4e00\\u6bb5"}}]}\n\n',
            b'data: {"choices":[{"delta":{"content":"\\u7b2c\\u4e8c\\u6bb5"}}]}\n\n',
        ])
        h = self._handler()
        h._handle_stream(resp, '用户问', {})
        self.assertTrue(resp.closed)
        self.assertEqual(self.scheduled, [])

    def test_stream_complete_writes_memory_once(self):
        resp = _FakeResp([
            b'data: {"choices":[{"delta":{"content":"\\u5b8c\\u6574"}}]}\n\n',
        ])
        h = self._handler()
        h._handle_stream(resp, '用户问', {})
        self.assertEqual(len(self.scheduled), 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
