'use strict';
const { config } = require('./db');

/**
 * channel string -> peer/extension name (same rules as bin/etl.js)
 *
 *   PJSIP/151-0000c157            -> 151
 *   PJSIP/trunk1-0000c156        -> trunk1
 *   Local/151@from-queue-62cc;1   -> 151
 *
 * Written without REGEXP_REPLACE so it also runs on MariaDB 5.5 (FreePBX/SNG7):
 * everything after the last "-" is the Asterisk instance suffix.
 */
const peerExpr = (col) => `
  CASE WHEN ${col} LIKE 'Local/%'
       THEN SUBSTRING_INDEX(SUBSTRING_INDEX(SUBSTRING_INDEX(${col},'/',-1),';',1),'@',1)
       ELSE LEFT(SUBSTRING_INDEX(${col},'/',-1),
                 CHAR_LENGTH(SUBSTRING_INDEX(${col},'/',-1))
                 - LOCATE('-', REVERSE(SUBSTRING_INDEX(${col},'/',-1))))
  END`;

const EXT_RE = config.dialplan.internalExtensionPattern || '^[0-9]{2,6}$';

/** Q.850 hangup causes, short labels (en/ru rendered client-side by code) */
const CAUSES = {
  0: 'unknown', 1: 'unallocated number', 16: 'normal clearing', 17: 'user busy',
  18: 'no user responding', 19: 'no answer from user', 20: 'subscriber absent',
  21: 'call rejected', 22: 'number changed', 27: 'destination out of order',
  28: 'invalid number format', 29: 'facility rejected', 31: 'normal, unspecified',
  34: 'no circuit available', 38: 'network out of order', 41: 'temporary failure',
  42: 'switching equipment congestion', 44: 'requested channel unavailable',
  50: 'facility not subscribed', 57: 'bearer capability not authorised',
  58: 'bearer capability not available', 65: 'bearer capability not implemented',
  88: 'incompatible destination', 95: 'invalid message', 102: 'recovery on timer expiry',
  111: 'protocol error', 127: 'interworking, unspecified',
};

/**
 * Стандартная таблица cdr во FreePBX не имеет индекса по linkedid, зато всегда
 * индексирована по calldate. Поэтому любой запрос «плечи этого звонка» мы
 * дополнительно ограничиваем окном по дате — иначе на большой базе это полное
 * сканирование в десятки гигабайт.
 */
const pad = (n) => String(n).padStart(2, '0');
/** «YYYY-MM-DD HH:MM:SS» в локальном времени — в БД лежит именно оно, не UTC */
const fmtLocal = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
  `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

function callWindow(call, marginHours = 6) {
  const start = new Date(String(call.calldate).replace(' ', 'T'));
  const end = call.enddate ? new Date(String(call.enddate).replace(' ', 'T')) : new Date(start);
  return [
    fmtLocal(new Date(start.getTime() - 60 * 60 * 1000)),
    fmtLocal(new Date(end.getTime() + marginHours * 60 * 60 * 1000)),
  ];
}

/**
 * Сводка cdr_calls создаётся в utf8mb4_unicode_ci, а таблицы Asterisk бывают
 * в latin1 или utf8mb4_general_ci — join по linkedid тогда падает с
 * «Illegal mix of collations». Идентификаторы звонков всегда ASCII, поэтому
 * приводим сырую сторону к коллации сводки.
 */
const SUMMARY_COLLATION = 'utf8mb4_unicode_ci';
const idJoin = (expr) => `CONVERT(${expr} USING utf8mb4) COLLATE ${SUMMARY_COLLATION}`;

module.exports = { peerExpr, EXT_RE, CAUSES, callWindow, fmtLocal, idJoin, SUMMARY_COLLATION };
