"""TEST ONLY: SQLite adapter contract double, not upstream Hermes integration.

Only tests explicitly add this directory to sys.path. Production must never do so.
"""
import json
import os
from pathlib import Path
import sqlite3
from uuid import uuid4

DEFAULT_DB_PATH = None


class SessionDB:
    def __init__(self, db_path, read_only=False):
        self.db_path = Path(db_path)
        if read_only:
            self.conn = sqlite3.connect(self.db_path.resolve().as_uri() + '?mode=ro', uri=True)
        else:
            fd = os.open(self.db_path, os.O_CREAT | os.O_RDWR, 0o600)
            os.close(fd)
            self.conn = sqlite3.connect(str(self.db_path))
            self.conn.executescript('''
                CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL REFERENCES sessions(id), payload TEXT NOT NULL);
            ''')
        self.conn.execute('PRAGMA foreign_keys=ON')

    def create_session(self, session_id, **metadata):
        with self.conn:
            self.conn.execute('INSERT INTO sessions VALUES (?,?)', (session_id, json.dumps({**metadata, 'id': session_id})))

    def get_session(self, session_id):
        row = self.conn.execute('SELECT payload FROM sessions WHERE id=?', (session_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def append_message(self, session_id, role, content, **metadata):
        message = {'is_active': 1, **metadata, 'id': uuid4().hex, 'session_id': session_id, 'role': role, 'content': content}
        with self.conn:
            self.conn.execute('INSERT INTO messages(session_id,payload) VALUES (?,?)', (session_id, json.dumps(message)))
        return message['id']

    def get_messages(self, session_id, include_inactive=False):
        rows = self.conn.execute('SELECT payload FROM messages WHERE session_id=? ORDER BY seq', (session_id,))
        messages = [json.loads(row[0]) for row in rows]
        return messages if include_inactive else [row for row in messages if row.get('is_active', 1) == 1]

    def get_messages_as_conversation(self, session_id):
        return [{key: value for key, value in row.items() if key not in {'id', 'session_id', 'timestamp', 'is_active'}}
                for row in self.get_messages(session_id)]

    def export_session(self, session_id):
        session = self.get_session(session_id)
        return {**session, 'messages': self.get_messages(session_id, include_inactive=True)} if session else None

    def import_sessions(self, sessions):
        # One transaction: an invalid import cannot leave a partial session/history.
        with self.conn:
            for session in sessions:
                metadata = {key: value for key, value in session.items() if key != 'messages'}
                self.conn.execute('INSERT INTO sessions VALUES (?,?)', (metadata['id'], json.dumps(metadata)))
                for message in session['messages']:
                    self.conn.execute('INSERT INTO messages(session_id,payload) VALUES (?,?)',
                                      (metadata['id'], json.dumps({**message, 'session_id': metadata['id']})))
        return {'ok': True}

    def close(self):
        self.conn.close()
