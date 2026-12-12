import collections
import json
import pathlib
import sys
import time


def summarize(directory, start, end):
    spans = {}
    requests = {}
    turns = set()
    pauses = set()
    earliest = end
    for path in directory.glob('server.trace.ndjson*'):
        with path.open('rb') as stream:
            for line in stream:
                try:
                    span = json.loads(line)
                except ValueError:
                    continue
                timestamp = int(span.get('endTimeUnixNano', 0)) // 1_000_000_000
                if not start <= timestamp < end or not span.get('spanId'):
                    continue
                earliest = min(earliest, timestamp)
                key = span['spanId']
                name = span['name']
                spans[key] = (name, span.get('parentSpanId'))
                if name == 'ProviderTurnAnalytics.runStarted':
                    turns.add(key)
                if name in ('GitHubQuota.admit', 'SourceControlRateLimit.check') and b'PausedError' in line:
                    pauses.add(key)
                if name in ('GitHubRest.send', 'GitHubGraphQlAuth.execute'):
                    requests[key] = (timestamp, span.get('attributes', {}))

    counts = collections.Counter()
    windows = {}
    for key, (timestamp, attrs) in sorted(requests.items(), key=lambda item: item[1][0]):
        status = attrs.get('http.response.status_code')
        if not status:
            counts['no_response_status'] += 1
            continue
        counts['responses'] += 1
        counts['status:' + str(status)] += 1
        counts['operation:' + attrs.get('github.operation', 'unknown')] += 1
        if attrs.get('github.rate_limited'):
            counts['limited'] += 1
        for _ in range(64):
            name, key = spans.get(key, ('', None))
            if name.startswith(('ws.rpc.', 'PullRequestWatchReactor.', 'PullRequestSyncReactor.',
                                'ThreadPullRequestService', 'ThreadSettlementService', 'StorageCleanup.')):
                counts['source:' + name.split('.')[0]] += 1
                break
            if not key:
                counts['source:other'] += 1
                break
        reset = attrs.get('github.ratelimit.reset')
        remaining = attrs.get('github.ratelimit.remaining')
        if reset is None or remaining is None:
            continue
        resource = attrs['github.ratelimit.resource']
        window = windows.setdefault(f'{resource}:{reset}', dict(responses=0, minimum=remaining))
        window.update(responses=window['responses'] + 1, minimum=min(window['minimum'], remaining),
                      remaining=remaining, used=attrs.get('github.ratelimit.used'), observed=timestamp)
    return dict(first=earliest, end=end, turns=len(turns), paused_spans=len(pauses),
                counts=counts, windows=windows)


if __name__ == '__main__':
    stop = int(sys.argv[2]) if len(sys.argv) > 2 else int(time.time())
    seconds = int(sys.argv[1]) if len(sys.argv) > 1 else 600
    print(json.dumps(summarize(pathlib.Path.home() / '.t3/userdata/logs', stop - seconds, stop)))
