CREATE TABLE ExtensionFiles (
    ServerId TEXT NOT NULL, Folder TEXT NOT NULL, FileName TEXT NOT NULL,
    Size INTEGER NOT NULL, ModifiedAt INTEGER NOT NULL, Sha512 TEXT NOT NULL,
    IndexedAt INTEGER NOT NULL, IdentifiedAt INTEGER NULL,
    ProjectId TEXT NULL, VersionId TEXT NULL, VersionNumber TEXT NULL,
    VersionType TEXT NULL, VersionPublishedAt INTEGER NULL,
    CheckedAt INTEGER NULL, CheckedFor TEXT NULL, LatestVersionId TEXT NULL, LatestVersionNumber TEXT NULL,
    LatestVersionName TEXT NULL, LatestPublishedAt INTEGER NULL, SeenVersionId TEXT NULL,
    CONSTRAINT PK_ExtensionFiles PRIMARY KEY (ServerId, Folder, FileName)
);
