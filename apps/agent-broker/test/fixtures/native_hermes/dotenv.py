"""TEST ONLY: literal unquoted dotenv fixture subset, no expansion or shell syntax.

Production must use upstream python-dotenv, never this module.
"""
from pathlib import Path
import re


def dotenv_values(path):
    path = Path(path)
    if not path.exists():
        return {}
    values = {}
    for line in path.read_text().splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        match = re.fullmatch(r'([A-Z][A-Z0-9_]*)=([A-Za-z0-9_./:-]*)', line)
        if not match or match[1] in values:
            raise ValueError('unsupported test dotenv syntax')
        values[match[1]] = match[2]
    return values
