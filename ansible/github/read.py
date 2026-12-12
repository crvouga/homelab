import email.parser
import fcntl
import hashlib
import json
import pathlib
import random
import re
import subprocess
import sys
import time


def endpoint(args):
    if len(args) not in (2, 3) or not re.fullmatch(r'[\w-]+/[\w.-]+', args[0], re.ASCII):
        raise ValueError('Expected OWNER/REPO and PR number or full SHA and workflow filename')
    repo, target = args[:2]
    if repo.split('/')[1] in ('.', '..'):
        raise ValueError('Invalid repository')
    if len(args) == 2 and re.fullmatch(r'[1-9][0-9]*', target):
        return f'repos/{repo}/pulls/{target}'
    if (len(args) == 3 and re.fullmatch('[0-9a-f]{40}', target)
            and re.fullmatch(r'[\w.-]+\.ya?ml', args[2], re.ASCII)):
        return f'repos/{repo}/actions/workflows/{args[2]}/runs?head_sha={target}&per_page=1'
    raise ValueError('Invalid PR number, commit or workflow')


def cooldown(status, headers, body, now, failures):
    remaining = headers.get('X-RateLimit-Remaining')
    reset = int(headers.get('X-RateLimit-Reset', 0))
    retry = int(headers.get('Retry-After', 0))
    if remaining is not None and int(remaining) < int(headers.get('X-RateLimit-Limit', 0)) / 10:
        return max(reset, now + retry, now + 60)
    if retry or status == 429 or (status == 403 and 'rate limit' in body.lower()):
        return now + max(retry, 60 * 2 ** min(failures, 5))
    if status >= 500 or not status:
        return now + 30 * 2 ** min(failures, 5)
    return 0


def read(path):
    directory = pathlib.Path.home() / '.cache/homelab/github'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / 'reads.lock').open('a+') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        lock.seek(0)
        state = json.loads(lock.read() or '{}')
        if state.get('until', 0) > time.time():
            return {'retryAt': state['until']}
        try:
            result = subprocess.run(['gh', 'api', '--hostname', 'github.com', '--include',
                                     '--cache', '30s', path], capture_output=True, text=True, timeout=25)
            head, _, body = result.stdout.partition('\n\n')
            line, _, fields = head.partition('\n')
            status = int(line.split()[1]) if line.startswith('HTTP/') else 0
            headers = email.parser.Parser().parsestr(fields)
        except subprocess.TimeoutExpired:
            status, headers, body = 0, {}, ''
        failures = state.get('failures', 0)
        until = cooldown(status, headers, body, time.time(), failures)
        if until:
            until = int(until) + random.randint(2, 10)
        lock.seek(0)
        lock.truncate()
        json.dump({'until': until, 'failures': failures + 1 if until else 0}, lock)
        if status != 200:
            if until:
                return {'retryAt': until}
            raise RuntimeError(f'GitHub read failed (HTTP {status})')
        value = json.loads(body)
        if 'workflow_runs' in value:
            value = next(iter(value['workflow_runs']), {})
        summary = {key: value.get(key) for key in ('id', 'status', 'conclusion', 'state', 'merged', 'html_url')}
        request_id = headers.get('X-GitHub-Request-Id', '')
        summary['sample'] = hashlib.sha256(request_id.encode()).hexdigest()[:16] if request_id else None
        return summary


if __name__ == '__main__':
    reply = read(endpoint(sys.argv[1:]))
    print(json.dumps(reply))
    sys.exit(75 if 'retryAt' in reply else 0)
