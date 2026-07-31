-- cdrisk: accounts, sessions, audit trail
-- (TIMESTAMP rather than DATETIME defaults: MariaDB 5.5 on FreePBX/SNG7)

CREATE TABLE IF NOT EXISTS `cdrisk_users` (
  `id`            int(11)      NOT NULL AUTO_INCREMENT,
  `username`      varchar(64)  NOT NULL,
  `password_hash` varchar(120) NOT NULL,
  `display_name`  varchar(80)  NOT NULL DEFAULT '',
  `role`          enum('admin','supervisor','agent') NOT NULL DEFAULT 'agent',
  -- '*' = every extension, otherwise a comma separated list, e.g. '151,152,153'
  `ext_scope`     varchar(512) NOT NULL DEFAULT '*',
  -- '*' = every queue, otherwise a comma separated list, e.g. '1003,1004'.
  -- Both scopes narrow independently: a call must satisfy each non-'*' scope.
  `queue_scope`   varchar(512) NOT NULL DEFAULT '*',
  `can_play`      tinyint(1)   NOT NULL DEFAULT 1,   -- listen to recordings
  `can_download`  tinyint(1)   NOT NULL DEFAULT 0,   -- save the audio file
  `can_delete`    tinyint(1)   NOT NULL DEFAULT 0,   -- delete a single recording
  `can_export`    tinyint(1)   NOT NULL DEFAULT 1,   -- CSV export
  `restrict_calls` tinyint(1)  NOT NULL DEFAULT 0,   -- apply ext_scope to the call list too
  `active`        tinyint(1)   NOT NULL DEFAULT 1,
  `created_at`    timestamp    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `last_login`    datetime     DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `cdrisk_sessions` (
  `id`         char(64)    NOT NULL,
  `user_id`    int(11)     NOT NULL,
  `created_at` timestamp   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` datetime    NOT NULL,
  `ip`         varchar(45) NOT NULL DEFAULT '',
  `ua`         varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  KEY `user_id` (`user_id`),
  KEY `expires_at` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `cdrisk_audit` (
  `id`       bigint(20)   NOT NULL AUTO_INCREMENT,
  `at`       timestamp    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `user_id`  int(11)      DEFAULT NULL,
  `username` varchar(64)  NOT NULL DEFAULT '',
  `action`   varchar(32)  NOT NULL,
  `target`   varchar(255) NOT NULL DEFAULT '',
  `detail`   text         DEFAULT NULL,
  `ip`       varchar(45)  NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  KEY `at` (`at`),
  KEY `action` (`action`),
  KEY `username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
