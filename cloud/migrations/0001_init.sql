CREATE TABLE tokens (
  digest TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'personal',
  expires INTEGER, challenge TEXT
);
CREATE TABLE spaces (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, slug TEXT UNIQUE, name TEXT, plan TEXT NOT NULL
);
INSERT INTO spaces VALUES ('personal','personal','personal','Personal','free');
CREATE TABLE machines (hostId TEXT PRIMARY KEY, publicKey TEXT NOT NULL);
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY, space TEXT NOT NULL REFERENCES spaces(id),
  type TEXT NOT NULL, slug TEXT, project TEXT, title TEXT,
  visibility TEXT NOT NULL CHECK(visibility IN ('private','public')),
  onProfile INTEGER NOT NULL DEFAULT 0, updatedAt TEXT NOT NULL, expiresAt TEXT,
  version INTEGER, sourceHash TEXT, modules TEXT NOT NULL DEFAULT '[]',
  epoch TEXT NOT NULL
);
CREATE INDEX library ON artifacts(updatedAt DESC,id);
CREATE TABLE blobs (hash TEXT PRIMARY KEY, created INTEGER NOT NULL);
CREATE TABLE garbage (hash TEXT PRIMARY KEY, lease INTEGER NOT NULL);
CREATE TABLE versions (
  artifact TEXT REFERENCES artifacts(id) ON DELETE CASCADE,
  number INTEGER NOT NULL, created TEXT NOT NULL, payload TEXT NOT NULL REFERENCES blobs(hash),
  metadata TEXT NOT NULL, PRIMARY KEY (artifact,number)
);
CREATE INDEX payload_hash ON versions(payload);
CREATE TABLE files (
  artifact TEXT NOT NULL, version INTEGER NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL REFERENCES blobs(hash),
  PRIMARY KEY (artifact,version,path),
  FOREIGN KEY (artifact,version) REFERENCES versions(artifact,number) ON DELETE CASCADE
);
CREATE INDEX by_hash ON files(hash);
CREATE TABLE refs (
  artifact TEXT REFERENCES artifacts(id) ON DELETE CASCADE, target TEXT NOT NULL,
  PRIMARY KEY (artifact,target)
);
CREATE TABLE share_keys (
  artifact TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
  key TEXT NOT NULL, expiresAt TEXT
);
CREATE TABLE comments (
  artifact TEXT REFERENCES artifacts(id) ON DELETE CASCADE,
  thread TEXT NOT NULL, id TEXT PRIMARY KEY, anchor TEXT, body TEXT NOT NULL, at TEXT NOT NULL
);
CREATE INDEX messages ON comments(artifact,thread);
