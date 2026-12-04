"""Deterministic orchestration checks; no native qualification or provider calls."""
import errno
import importlib.util
import json
from pathlib import Path
import shlex
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('packet', Path(__file__).with_name('native-packet.py'))
packet = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packet)


class PacketTests(unittest.TestCase):
    def test_six_distinct_hosts(self):
        jobs = json.loads((packet.HERE / 'native-jobs.json').read_text())
        self.assertFalse(jobs['automatic_provisioning'])
        self.assertEqual(len({j['id'] for j in jobs['jobs']}), 6)

    def test_shims_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with patch.object(sys, 'platform', 'win32'):
                for name in ('vendor.cmd', 'vendor.BAT', 'vendor'):
                    with self.subTest(name=name):
                        shim = root / name
                        shim.touch()
                        with self.assertRaises(ValueError):
                            packet.executable(shim)
                native = root / 'vendor.exe'
                native.touch()
                self.assertEqual(packet.executable(native), native.resolve())

    def test_network_probe_accepts_windows_permission_denial_only(self):
        with patch.object(errno, 'WSAEACCES', 10013, create=True), patch.object(socket, 'socket') as create:
            stream = create.return_value.__enter__.return_value
            stream.connect_ex.side_effect = [10013, 10013]
            exec(packet.NETWORK_PROBE, {})
            self.assertEqual([call.args[0] for call in create.call_args_list], [socket.AF_INET, socket.AF_INET6])
            stream.connect_ex.side_effect = None
            stream.connect_ex.return_value = errno.ECONNREFUSED
            with self.assertRaises(AssertionError):
                exec(packet.NETWORK_PROBE, {})

    def test_packet_and_failure_receipts(self):
        for execution, fail, expected in [('native', False, 0), ('emulated', False, 0),
                                           ('native', True, 1), ('unavailable', False, 1)]:
            with self.subTest(execution=execution, fail=fail), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                binary = root / 'prepared.exe'
                binary.touch()
                identity = root / 'sdk.json'
                identity.write_text(json.dumps({'sdk_revision': 'd12065d63d9dd327b2e42f14ada155822f31702e'}))
                receipt = root / 'results' / 'packet.json'
                argv = ['packet', '--job', 'macos-arm64', '--execution', execution,
                        '--ordinary', str(binary), '--sdk-fixture', str(binary),
                        '--vault-fixture', str(binary), '--sdk-identity', str(identity),
                        '--scratch', str(root / 'scratch'), '--receipt', str(receipt)]
                wrapper = root / 'network wrapper.exe'
                wrapper.touch()
                prefix = [str(wrapper.resolve()), r'C:\Program Files\fixture policy']
                if execution == 'emulated':
                    argv.extend(['--deny-network', json.dumps(prefix)])
                calls = []
                def run(command, **kwargs):
                    calls.append((command, kwargs))
                    self.assertNotIn('ASSIGN_TOKEN', kwargs['env'])
                    if fail:
                        raise subprocess.CalledProcessError(1, command)
                    if execution == 'emulated' and '--candidate-only' not in command:
                        self.assertEqual(command[:len(prefix)], prefix)
                    if '--candidate-only' in command:
                        if execution == 'emulated':
                            self.assertEqual(shlex.split(command[command.index('--deny-network') + 1]), prefix)
                        Path(command[command.index('--receipt') + 1]).write_text(json.dumps(
                            {'network_denied': True, 'cases': [{'case': 'prepared'}]}))
                    if 'version' in command and command[-1] != 'version':
                        diagnostic = 'assign: unknown argument ' + json.dumps(command[-1], ensure_ascii=False) + ' for "assign version"\n'
                        return subprocess.CompletedProcess(command, 2, '', diagnostic)
                    output = 'credential adapter compiled fixture passed\n' if command[-1] == str(binary.resolve()) else 'prepared\n'
                    return subprocess.CompletedProcess(command, 0, output, '')
                with patch.object(sys, 'argv', argv), patch.object(packet.platform, 'system', return_value='Darwin'), \
                     patch.object(packet.platform, 'machine', return_value='arm64'), \
                     patch.object(sys, 'platform', 'darwin'), patch.object(packet.subprocess, 'run', side_effect=run):
                    self.assertEqual(packet.main(), expected, receipt.read_text())
                result = json.loads(receipt.read_text())
                self.assertFalse(result['native_qualification'])
                self.assertEqual(result['packet_passed'], expected == 0)
                if expected == 0:
                    self.assertEqual(len(result['assertions']), 10)
                    self.assertEqual(len(calls), 10)


if __name__ == '__main__':
    unittest.main()
