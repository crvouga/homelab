"""Keep the explicit snapshot examples with the policy a pin update writes."""

HEADER = ['release', 'package', 'version', 'library', 'libraryVersion']


def cells(line):
    return [value.strip() for value in line.strip().strip('|').split('|')]


def synchronize_snapshot_examples(text, policy):
    lines = text.split('\n')
    headers = [index for index, line in enumerate(lines)
               if line.strip().startswith('|') and cells(line) == HEADER]
    if len(headers) != 1:
        raise ValueError('Expected one snapshot example table')
    start = headers[0]
    end = start + 1
    rows = [HEADER]
    releases = {release['release']: release for release in policy['releases']}
    while end < len(lines) and lines[end].strip().startswith('|'):
        row = cells(lines[end])
        if len(row) != len(HEADER) or row[0] not in releases:
            raise ValueError('Snapshot example does not name a supported release')
        release = releases[row[0]]
        packages = {**policy['packages'], **release.get('packages', {})}
        libraries = {**policy['browser']['packages'], **release.get('browserPackages', {})}
        try:
            row[2] = packages[row[1]]
            row[4] = libraries[row[3]]
        except KeyError as error:
            raise ValueError('Snapshot example names an unpinned package') from error
        rows.append(row)
        end += 1
    if len(rows) == 1:
        raise ValueError('Snapshot example table has no cases')
    widths = [max(len(row[column]) for row in rows) for column in range(len(HEADER))]
    indent = lines[start][:len(lines[start]) - len(lines[start].lstrip())]
    rendered = [indent + '| ' + ' | '.join(
        value.ljust(widths[index]) for index, value in enumerate(row)) + ' |' for row in rows]
    return '\n'.join(lines[:start] + rendered + lines[end:])
