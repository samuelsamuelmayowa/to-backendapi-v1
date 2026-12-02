"""Read-only inspection inside the learner's container, never on the runner host."""
import json
import os
import stat
import sys

HOME = '/home/student'
try:
    path = os.path.realpath(sys.argv[1])
    if os.path.commonpath([HOME, path]) != HOME:
        raise ValueError('Only files inside your saved home folder can be browsed.')
    if os.path.isdir(path):
        entries = []
        with os.scandir(path) as listing:
            for entry in listing:
                if len(entries) >= 500:
                    break
                info = entry.stat(follow_symlinks=False)
                entries.append({'name': entry.name, 'path': os.path.join(path, entry.name),
                                'type': 'link' if entry.is_symlink() else 'directory' if entry.is_dir(follow_symlinks=False) else 'file',
                                'mode': stat.filemode(info.st_mode), 'size': info.st_size})
        print(json.dumps({'path': path, 'type': 'directory', 'entries': sorted(entries, key=lambda e: (e['type'] != 'directory', e['name']))}))
    elif os.path.isfile(path):
        with open(path, 'rb') as source:
            data = source.read(65537)
        print(json.dumps({'path': path, 'type': 'file', 'text': data[:65536].decode('utf-8', errors='replace'), 'truncated': len(data) > 65536}))
    else:
        raise ValueError('Only regular files and directories can be previewed.')
except (OSError, ValueError) as error:
    print(json.dumps({'error': str(error)}))
