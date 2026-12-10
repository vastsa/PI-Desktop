"""Bounded background worker for the Pi Jarvis listener. No desktop input or TTS."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import time


class ControlUnavailable(RuntimeError):
    """Fixed, non-secret diagnostics; never echo endpoint credentials or replies."""
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def transport():
    spec = importlib.util.spec_from_file_location('jarvis_transport', Path(__file__).parents[1]/'mcp/stdio.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Client:
    def __init__(self):
        try:
            metadata = json.loads((Path.home()/'.pi-desktop/mcp-control.json').read_text())
        except FileNotFoundError:
            raise ControlUnavailable('PI_CONTROL_NOT_STARTED', 'Pi Desktop has not started Jarvis control. Open Pi through the Jarvis launcher.') from None
        if metadata.get('active') is False:
            raise ControlUnavailable('PI_CONTROL_INACTIVE', 'Pi Desktop Jarvis control is inactive. Finish any Pi work, then close and reopen Pi through the Jarvis launcher.')
        self.connection = transport().DesktopConnection(metadata)
        self.sequence = 0
        self.rpc('initialize', {'protocolVersion':'2025-03-26', 'capabilities':{},
                               'clientInfo':{'name':'jarvis-pi-wake', 'version':'1.0.0'}})

    def rpc(self, method, params):
        self.sequence += 1
        result = self.connection.forward({'jsonrpc':'2.0', 'id':self.sequence, 'method':method, 'params':params})
        if 'error' in result:
            raise RuntimeError('Pi Desktop rejected the control request.')
        return result['result']

    def invoke(self, operation, args=None, confirm=False):
        result = self.rpc('tools/call', {'name':'pi_desktop_invoke', 'arguments':{
            'operation':operation, 'args':args or [], 'confirm':confirm}})
        if result.get('isError'):
            # Do not echo endpoint headers, conversations or arbitrary tool errors.
            raise RuntimeError('Pi Desktop could not complete '+operation+'. Check native settings/status.')
        payload = result.get('structuredContent') or json.loads(result['content'][0]['text'])
        return payload['result']

    def close(self):
        self.connection.close()


def queue_poll(root):
    config = json.loads((root/'inbox-runtime.json').read_text(encoding='utf-8-sig'))
    node = Path(config['node'])
    cli = root/'Inbox/cli.mjs'
    if not node.is_file() or not cli.is_file():
        raise RuntimeError('The existing shared Jarvis queue runtime is unavailable.')
    creationflags = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
    poll = Path(__file__).with_name('queue-poll.mjs')
    if not poll.is_file():
        raise RuntimeError('Bounded queue poll adapter is unavailable.')
    done = subprocess.run([str(node), '--disable-warning=ExperimentalWarning', str(poll), str(root)],
                          capture_output=True, timeout=8, creationflags=creationflags, check=True)
    if len(done.stdout) > 2*1024*1024:
        raise RuntimeError('Shared queue response exceeds the local limit.')
    packet = json.loads(done.stdout)
    count, fingerprint = packet.get('pendingCount'), packet.get('pendingFingerprint')
    if (not isinstance(count, int) or count < 0 or (count and
            (not isinstance(fingerprint,str) or len(fingerprint)!=64 or any(c not in '0123456789abcdef' for c in fingerprint)))):
        raise RuntimeError('Queue identity is unconfirmed.')
    return {'pendingCount':count, 'pendingFingerprint':fingerprint, 'lastInvitation':packet.get('lastInvitation'),
            'monitor':packet.get('monitor')}


def notify_call_sound(root, result, receipt=False):
    try:
        spec = importlib.util.spec_from_file_location('jarvis_call_sounds', Path(__file__).with_name('call_sounds.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        call = {'callId':result.get('callId'), 'phase':result.get('state')} if receipt else result.get('call')
        result['callSound'] = module.observe(root, call)
    except (OSError, ImportError, ValueError, RuntimeError):
        result['callSound'] = {'error':'Call sound unavailable.'}
    return result


def execute(client, request, root):
    operation = request.get('operation')
    if operation == 'captured-task':
        from captured_task import execute as captured_execute
        return captured_execute(client, request, root, execute)
    if operation == 'poll':
        status = notify_call_sound(root, client.invoke('voice/status'))
        try:
            status.update(queue_poll(root))
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            status.update(pendingCount=0, queueError='Shared queue monitoring is unavailable.')
        try:
            from captured_task import poll as capture_poll
            status['captureReports'] = capture_poll(client,root)
        except (OSError,ValueError,RuntimeError):
            status['captureError'] = 'Captured text task status is unavailable.'
        return status
    if operation == 'settings':
        return client.invoke('settings/openJarvis')
    if operation == 'status':
        return client.invoke('voice/status')
    if operation != 'voice':
        raise ValueError('Unknown listener operation.')
    action = request.get('action')
    if action not in ('wake', 'end', 'new-chat'):
        raise ValueError('Unknown voice action.')
    if request.get('capturedResultRequestId'):
        if action!='wake':raise ValueError('Invalid result action.')
        from captured_task import brief
        return brief(client,request,root)
    payload = {key:request[key] for key in ('requestId', 'action', 'intentId', 'intentSequence')}
    if action != 'end':
        payload.update(freshCoordinator=True, initialMuted=request.get('initialMuted', False),
                       presenceGreeting=request.get('presenceGreeting', False))
    if action != 'end' and request.get('presenceGreeting') and 'presenceTimeoutSeconds' in request:
        payload['presenceTimeoutSeconds'] = request['presenceTimeoutSeconds']
    if request.get('cleanupUnanswered') is True and action == 'end':
        payload['cleanupUnanswered'] = True
    if request.get('expectedCallId'):
        payload['expectedCallId'] = request['expectedCallId']
    return notify_call_sound(root, client.invoke('voice/control', [payload], True), receipt=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True, type=Path)
    parser.add_argument('--request', required=True, type=Path)
    parser.add_argument('--result', required=True, type=Path)
    args = parser.parse_args()
    client = None
    began = time.monotonic()
    try:
        if args.request.stat().st_size > 16384:
            raise ValueError('Oversized listener request.')
        request = json.loads(args.request.read_text(encoding='utf-8-sig'))
        client = Client()
        result = {'ok':True, 'result':execute(client, request, args.root)}
    except ControlUnavailable as error:
        result = {'ok':False, 'error':str(error), 'errorCode':error.code}
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        result = {'ok':False, 'error':'Pi Desktop or the shared queue is unavailable, or the native action was refused. Check Pi Desktop and Jarvis status.'}
    finally:
        if client:
            client.close()
    result['milliseconds'] = round((time.monotonic()-began)*1000)
    temporary = args.result.with_suffix('.tmp')
    temporary.write_text(json.dumps(result), encoding='utf-8')
    os.replace(temporary, args.result)


if __name__ == '__main__':
    main()
