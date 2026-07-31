-- cdrisk: per-call summary table derived from cdr + cel
-- One row per linkedid (a real call), rebuilt by bin/etl.js

CREATE TABLE IF NOT EXISTS `cdr_calls` (
  `linkedid`      varchar(32)  NOT NULL,
  `calldate`      datetime     NOT NULL,
  `enddate`       datetime     DEFAULT NULL,
  `direction`     enum('in','out','internal','unknown') NOT NULL DEFAULT 'unknown',
  `src`           varchar(80)  NOT NULL DEFAULT '',
  `src_name`      varchar(80)  NOT NULL DEFAULT '',
  `dst`           varchar(80)  NOT NULL DEFAULT '',
  `did`           varchar(50)  NOT NULL DEFAULT '',
  `trunk`         varchar(80)  NOT NULL DEFAULT '',
  `queue`         varchar(20)  NOT NULL DEFAULT '',
  `agent`         varchar(40)  NOT NULL DEFAULT '',
  `disposition`   varchar(16)  NOT NULL DEFAULT '',
  `duration`      int(11)      NOT NULL DEFAULT 0,
  `billsec`       int(11)      NOT NULL DEFAULT 0,
  `waitsec`       int(11)      NOT NULL DEFAULT 0,
  `legs`          smallint(6)  NOT NULL DEFAULT 0,
  `attempts`      smallint(6)  NOT NULL DEFAULT 0,
  `hangupcause`   smallint(6)  NOT NULL DEFAULT 0,
  `hangup_by`     varchar(10)  NOT NULL DEFAULT '',
  `transfers`     tinyint(4)   NOT NULL DEFAULT 0,
  `recordingfile` varchar(255) NOT NULL DEFAULT '',
  -- перезвон по пропущенному входящему: когда и кто закрыл вопрос
  `callback_at`   datetime     DEFAULT NULL,
  `callback_type` varchar(8)   NOT NULL DEFAULT '',  -- out = мы перезвонили, in = клиент дозвонился
  PRIMARY KEY (`linkedid`),
  KEY `calldate` (`calldate`),
  KEY `direction_calldate` (`direction`,`calldate`),
  KEY `agent_calldate` (`agent`,`calldate`),
  KEY `queue_calldate` (`queue`,`calldate`),
  KEY `disposition` (`disposition`),
  KEY `src` (`src`),
  KEY `dst` (`dst`),
  KEY `did` (`did`),
  KEY `trunk` (`trunk`),
  KEY `missed` (`direction`,`disposition`,`calldate`),
  KEY `callback_at` (`callback_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- bookkeeping for incremental ETL runs
CREATE TABLE IF NOT EXISTS `cdr_calls_state` (
  `k` varchar(32) NOT NULL,
  `v` varchar(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`k`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- helper indexes on the raw tables (created only if missing; see bin/etl.js)
