-- NULL follows enabled schedules. Zero explicitly disables overdue warnings only.
ALTER TABLE Servers ADD COLUMN BackupTargetMinutes INTEGER NULL;
ALTER TABLE Servers ADD COLUMN BackupGraceMinutes INTEGER NULL;
ALTER TABLE Incidents ADD COLUMN NoticeFailures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE Incidents ADD COLUMN NextNoticeAt INTEGER NULL;
ALTER TABLE Incidents ADD COLUMN NoticeError TEXT NULL;
ALTER TABLE Jobs ADD COLUMN ResultBackupId TEXT NULL;
ALTER TABLE Jobs ADD COLUMN ErrorCode TEXT NULL;
ALTER TABLE Jobs ADD COLUMN ReplacementsJson TEXT NULL;

CREATE TABLE ExtensionBatches (
    Id TEXT NOT NULL PRIMARY KEY, ServerId TEXT NOT NULL, Folder TEXT NOT NULL, CreatedAt INTEGER NOT NULL,
    RequestHash TEXT NOT NULL, EntriesJson TEXT NOT NULL
);
CREATE INDEX IX_ExtensionBatches_ServerId_Folder_CreatedAt ON ExtensionBatches (ServerId, Folder, CreatedAt);
