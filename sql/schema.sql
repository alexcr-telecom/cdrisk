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

-- ---------------------------------------------------------------- конференции
-- Одна строка на сессию ConfBridge/MeetMe: комната живёт, пока в ней есть
-- участники; когда последний вышел — сессия закрыта, следующий вход открывает
-- новую. Собирается bin/etl.js (проход 5) из плеч cdr и событий cel.
CREATE TABLE IF NOT EXISTS `cdr_conferences` (
  `id`            varchar(64)  NOT NULL,   -- bridge_id из CEL либо «комната-время»
  `room`          varchar(80)  NOT NULL DEFAULT '',
  `exten`         varchar(40)  NOT NULL DEFAULT '',   -- набранный номер (555)
  `started`       datetime     NOT NULL,
  `ended`         datetime     DEFAULT NULL,
  `duration`      int(11)      NOT NULL DEFAULT 0,    -- длительность сессии, сек
  `members`       smallint(6)  NOT NULL DEFAULT 0,    -- участников за сессию
  `peak`          smallint(6)  NOT NULL DEFAULT 0,    -- максимум одновременно
  `talksec`       int(11)      NOT NULL DEFAULT 0,    -- человеко-секунды
  `internal`      smallint(6)  NOT NULL DEFAULT 0,    -- участников с внутренних
  `external`      smallint(6)  NOT NULL DEFAULT 0,    -- участников извне
  `recordingfile` varchar(255) NOT NULL DEFAULT '',
  `source`        varchar(8)   NOT NULL DEFAULT '',   -- cel | cdr — откуда времена
  PRIMARY KEY (`id`),
  KEY `started` (`started`),
  KEY `room_started` (`room`,`started`),
  KEY `exten` (`exten`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `cdr_conf_members` (
  `id`       bigint(20)  NOT NULL AUTO_INCREMENT,
  `conf_id`  varchar(64) NOT NULL,
  `linkedid` varchar(32) NOT NULL DEFAULT '',
  `channel`  varchar(80) NOT NULL DEFAULT '',
  `peer`     varchar(80) NOT NULL DEFAULT '',   -- 101 / trunk1
  `num`      varchar(80) NOT NULL DEFAULT '',   -- callerid номер
  `name`     varchar(80) NOT NULL DEFAULT '',   -- callerid имя
  `joined`   datetime    NOT NULL,
  `leftat`   datetime    DEFAULT NULL,          -- LEFT — зарезервированное слово
  `seconds`  int(11)     NOT NULL DEFAULT 0,
  `internal` tinyint(1)  NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  KEY `conf_id` (`conf_id`),
  KEY `peer` (`peer`),
  KEY `joined` (`joined`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
