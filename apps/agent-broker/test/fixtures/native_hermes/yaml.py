"""TEST ONLY: strict JSON subset of YAML for portable synthetic configuration.

This is not a YAML parser and must never be imported by production.
"""
import json


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate test configuration key')
        result[key] = value
    return result


def safe_load(source):
    text = source.read() if hasattr(source, 'read') else source
    return json.loads(text, object_pairs_hook=_unique,
                      parse_constant=lambda value: (_ for _ in ()).throw(ValueError('non-JSON constant')))
